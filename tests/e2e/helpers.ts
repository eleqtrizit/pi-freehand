import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type AgentSession,
  type AgentSessionRuntime,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  type ExtensionError,
  type ExtensionUIContext,
  SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

export const EXTENSION_ENTRY = resolve(process.cwd(), "extensions", "index.ts");

interface RecordedChatMessage {
  role: string;
  content: unknown;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }>;
}

interface RecordedToolSchema {
  type: string;
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

interface RecordedLlmRequest {
  model: string;
  messages: RecordedChatMessage[];
  tools: RecordedToolSchema[];
  stream?: boolean;
  headers: IncomingMessage["headers"];
  rawBody: Record<string, unknown>;
}

interface ScriptedToolCall {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}

interface ScriptedUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
}

type ScriptedLlmReply =
  | {
      type: "message";
      text?: string;
      toolCalls?: ScriptedToolCall[];
      usage?: ScriptedUsage;
      delayMs?: number;
    }
  | {
      type: "error";
      status: number;
      message: string;
    }
  | {
      type: "custom";
      handle: (request: RecordedLlmRequest, req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
    };

export interface FakeLlmServer {
  readonly baseUrl: string;
  readonly requests: RecordedLlmRequest[];
  enqueue(...replies: ScriptedLlmReply[]): void;
  setResponder(fn: (request: RecordedLlmRequest, index: number) => ScriptedLlmReply): void;
  close(): Promise<void>;
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectBody);
  });
}

function writeSseChunk(res: ServerResponse, payload: Record<string, unknown>): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

async function delayWithDisconnect(ms: number, req: IncomingMessage): Promise<boolean> {
  if (ms <= 0) {
    return !req.destroyed;
  }
  return await new Promise((resolveDelay) => {
    const timer = setTimeout(() => {
      req.off("close", onClose);
      resolveDelay(true);
    }, ms);
    const onClose = () => {
      clearTimeout(timer);
      resolveDelay(false);
    };
    req.once("close", onClose);
  });
}

export async function startFakeLlmServer(): Promise<FakeLlmServer> {
  const requests: RecordedLlmRequest[] = [];
  const queue: ScriptedLlmReply[] = [];
  let responder: ((request: RecordedLlmRequest, index: number) => ScriptedLlmReply) | null = null;
  let completionCounter = 0;

  const server: Server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Unexpected ${req.method} ${req.url}` } }));
      return;
    }

    try {
      const rawText = await readRequestBody(req);
      const rawBody = JSON.parse(rawText) as Record<string, unknown>;
      const recorded: RecordedLlmRequest = {
        model: typeof rawBody.model === "string" ? rawBody.model : "",
        messages: Array.isArray(rawBody.messages) ? (rawBody.messages as RecordedChatMessage[]) : [],
        tools: Array.isArray(rawBody.tools) ? (rawBody.tools as RecordedToolSchema[]) : [],
        stream: typeof rawBody.stream === "boolean" ? rawBody.stream : undefined,
        headers: req.headers,
        rawBody,
      };
      const requestIndex = requests.length;
      requests.push(recorded);

      const reply = queue.shift() ?? responder?.(recorded, requestIndex);
      if (!reply) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `No scripted LLM reply for request #${requestIndex + 1}` } }));
        return;
      }

      if (reply.type === "custom") {
        await reply.handle(recorded, req, res);
        return;
      }

      if (reply.type === "error") {
        res.writeHead(reply.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: reply.message, type: "api_error" } }));
        return;
      }

      if (reply.delayMs && reply.delayMs > 0) {
        const stillOpen = await delayWithDisconnect(reply.delayMs, req);
        if (!stillOpen || res.writableEnded) {
          return;
        }
      }

      completionCounter += 1;
      const id = `chatcmpl-e2e-${completionCounter}`;
      const created = Math.floor(Date.now() / 1000);
      const model = recorded.model || "e2e-model";
      const usage = reply.usage ?? { promptTokens: 1200, completionTokens: 100, cachedTokens: 200 };
      const toolCalls = reply.toolCalls ?? [];
      const finishReason = toolCalls.length > 0 ? "tool_calls" : "stop";

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });

      if (reply.text) {
        writeSseChunk(res, {
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: { role: "assistant", content: reply.text }, finish_reason: null }],
        });
      }

      if (toolCalls.length > 0) {
        writeSseChunk(res, {
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: toolCalls.map((call, index) => ({
                  index,
                  id: call.id ?? `call_e2e_${completionCounter}_${index}`,
                  type: "function",
                  function: {
                    name: call.name,
                    arguments: JSON.stringify(call.arguments),
                  },
                })),
              },
              finish_reason: null,
            },
          ],
        });
      }

      writeSseChunk(res, {
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        usage: {
          prompt_tokens: usage.promptTokens,
          completion_tokens: usage.completionTokens,
          total_tokens: usage.promptTokens + usage.completionTokens,
          prompt_tokens_details: {
            cached_tokens: usage.cachedTokens ?? 0,
          },
        },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
      }
      if (!res.writableEnded) {
        const message = error instanceof Error ? error.message : String(error);
        res.end(JSON.stringify({ error: { message } }));
      }
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind loopback LLM server");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    enqueue(...replies: ScriptedLlmReply[]) {
      queue.push(...replies);
    },
    setResponder(fn) {
      responder = fn;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => {
          if (error) {
            rejectClose(error);
            return;
          }
          resolveClose();
        });
      });
    },
  };
}

export function writeAgentConfig(
  agentDir: string,
  baseUrl: string,
  options?: {
    freehandEnabled?: boolean;
    keepRecentTokens?: number;
    systemMd?: string;
  },
): void {
  mkdirSync(agentDir, { recursive: true });
  const modelsJson = {
    providers: {
      "local-e2e": {
        baseUrl,
        api: "openai-completions",
        apiKey: "e2e-test-key",
        models: [
          {
            id: "e2e-model",
            name: "E2E Test Model",
            reasoning: false,
            input: ["text"],
            cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
            contextWindow: 100_000,
            maxTokens: 4096,
          },
        ],
      },
    },
  };
  writeFileSync(join(agentDir, "models.json"), `${JSON.stringify(modelsJson, null, 2)}\n`, "utf8");

  const settings: Record<string, unknown> = {
    defaultProvider: "local-e2e",
    defaultModel: "e2e-model",
    compaction: {
      enabled: true,
      reserveTokens: 1000,
      keepRecentTokens: options?.keepRecentTokens ?? 1,
    },
  };
  if (options?.freehandEnabled !== undefined) {
    settings.freehand = { enabled: options.freehandEnabled };
  }
  writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, "utf8");

  if (options?.systemMd !== undefined) {
    writeFileSync(join(agentDir, "SYSTEM.md"), options.systemMd, "utf8");
  }
}

interface RecordedNotification {
  message: string;
  type: "info" | "warning" | "error" | undefined;
}

interface RealPiHarnessOptions {
  freehandEnabled?: boolean;
  projectFreehandEnabled?: boolean;
  keepRecentTokens?: number;
  systemMd?: string;
  customTools?: ToolDefinition[];
  additionalExtensionPaths?: string[];
  enableCodemodeExtension?: boolean;
  tools?: string[];
  noTools?: "all" | "builtin";
}

export interface RealPiHarness {
  readonly cwd: string;
  readonly agentDir: string;
  readonly sessionDir: string;
  readonly llm: FakeLlmServer;
  readonly runtime: AgentSessionRuntime;
  readonly session: AgentSession;
  readonly notifications: RecordedNotification[];
  readonly extensionErrors: ExtensionError[];
  selectFreehandMenu(choice: string | undefined): Promise<void>;
  readSessionFile(): string;
  dispose(): Promise<void>;
}

function createHarnessUIContext(
  menuChoices: Array<string | undefined>,
  notifications: RecordedNotification[],
): ExtensionUIContext {
  return {
    select: async () => menuChoices.shift(),
    confirm: async () => false,
    input: async () => undefined,
    notify: (message, type) => {
      notifications.push({ message, type });
    },
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    custom: async () => undefined as never,
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    theme: {} as ExtensionUIContext["theme"],
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "UI not available" }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
  };
}

export function extractMessageText(message: RecordedChatMessage): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        if (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

export function systemMessagesText(request: RecordedLlmRequest): string {
  return request.messages
    .filter((msg) => msg.role === "system" || msg.role === "developer")
    .map(extractMessageText)
    .join("\n\n");
}

export function nonSystemMessagesText(request: RecordedLlmRequest): string {
  return request.messages
    .filter((msg) => msg.role !== "system" && msg.role !== "developer")
    .map(extractMessageText)
    .join("\n\n");
}

export function declaredToolNames(request: RecordedLlmRequest): string[] {
  return request.tools.map((tool) => tool.function.name);
}

export async function createRealPiHarness(options?: RealPiHarnessOptions): Promise<RealPiHarness> {
  const rootDir = mkdtempSync(join(tmpdir(), "pi-freehand-e2e-"));
  const cwd = join(rootDir, "workspace");
  const agentDir = join(rootDir, "agent");
  const sessionDir = join(rootDir, "sessions");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });

  const previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const llm = await startFakeLlmServer();
  writeAgentConfig(agentDir, llm.baseUrl, {
    freehandEnabled: options?.freehandEnabled,
    keepRecentTokens: options?.keepRecentTokens,
    systemMd: options?.systemMd,
  });
  if (options?.projectFreehandEnabled !== undefined) {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "settings.json"),
      `${JSON.stringify({ freehand: { enabled: options.projectFreehandEnabled } }, null, 2)}\n`,
      "utf8",
    );
  }

  const menuChoices: Array<string | undefined> = [];
  const notifications: RecordedNotification[] = [];
  const extensionErrors: ExtensionError[] = [];
  const uiContext = createHarnessUIContext(menuChoices, notifications);

  const extensionPaths = [...(options?.additionalExtensionPaths ?? []), EXTENSION_ENTRY];

  const runtime = await createAgentSessionRuntime(
    async ({ cwd: targetCwd, agentDir: targetAgentDir, sessionManager, sessionStartEvent }) => {
      const services = await createAgentSessionServices({
        cwd: targetCwd,
        agentDir: targetAgentDir,
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          additionalExtensionPaths: extensionPaths,
          extensionFactories: options?.enableCodemodeExtension ? [createCodemodeExtension()] : undefined,
        },
      });
      const model = services.modelRuntime.getModel("local-e2e", "e2e-model");
      if (!model) {
        throw new Error(`local-e2e/e2e-model not found. Diagnostics: ${JSON.stringify(services.diagnostics)}`);
      }
      const created = await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
        model,
        thinkingLevel: "off",
        customTools: options?.customTools,
        tools: options?.tools,
        noTools: options?.noTools,
      });
      return {
        ...created,
        services,
        diagnostics: services.diagnostics,
      };
    },
    {
      cwd,
      agentDir,
      sessionManager: SessionManager.create(cwd, sessionDir),
    },
  );

  const bindSession = async (session: AgentSession) => {
    await session.bindExtensions({
      mode: "tui",
      uiContext,
      onError: (error) => {
        extensionErrors.push(error);
      },
    });
  };

  runtime.setRebindSession(bindSession);
  await bindSession(runtime.session);

  return {
    cwd,
    agentDir,
    sessionDir,
    llm,
    runtime,
    get session() {
      return runtime.session;
    },
    notifications,
    extensionErrors,
    async selectFreehandMenu(choice: string | undefined) {
      menuChoices.push(choice);
      await runtime.session.prompt("/freehand");
    },
    readSessionFile() {
      const sessionFile = runtime.session.sessionManager.getSessionFile();
      if (!sessionFile || !existsSync(sessionFile)) {
        return "";
      }
      return readFileSync(sessionFile, "utf8");
    },
    async dispose() {
      try {
        await runtime.dispose();
      } finally {
        await llm.close();
        if (previousAgentDirEnv === undefined) {
          delete process.env.PI_CODING_AGENT_DIR;
        } else {
          process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
        }
        rmSync(rootDir, { recursive: true, force: true });
      }
    },
  };
}
