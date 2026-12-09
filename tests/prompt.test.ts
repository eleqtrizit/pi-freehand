import { describe, expect, it } from "vitest";
import { buildRuntimePrompt } from "../src/prompt.ts";

const FACTS = {
  cwd: "/Users/test/project",
  date: "2026-12-09",
  platform: "darwin",
};

describe("buildRuntimePrompt", () => {
  it("states the runtime facts: cwd, date, platform", () => {
    const prompt = buildRuntimePrompt(FACTS);
    expect(prompt).toContain("/Users/test/project");
    expect(prompt).toContain("2026-12-09");
    expect(prompt).toContain("darwin");
  });

  it("describes the bash tool, the meter, and the compact tool", () => {
    const prompt = buildRuntimePrompt(FACTS);
    expect(prompt).toContain("bash tool");
    expect(prompt).toContain("timeout");
    expect(prompt).toContain("meter");
    expect(prompt).toContain("compact tool");
  });

  it("states that compaction instructions are never stored", () => {
    const prompt = buildRuntimePrompt(FACTS);
    expect(prompt).toContain("never those instructions");
  });

  it("stays a short prompt, in the Freehand 200-word ballpark", () => {
    const words = buildRuntimePrompt(FACTS).split(/\s+/).length;
    expect(words).toBeGreaterThan(120);
    expect(words).toBeLessThan(280);
  });
});
