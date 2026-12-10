set shell := ["bash", "-euo", "pipefail", "-c"]
set windows-shell := ["powershell.exe", "-NoLogo", "-Command"]

default:
    @just --list

# Format and apply lint fixes (pre-commit only)
format:
    npm run format

# Check formatting, lint rules, types, and dead code (pre-commit only)
lint:
    npm run lint

# Run the fast unit test suite; forwards an optional filter, e.g. `just test shell`
test *args:
    npm test -- {{args}}

# Run the real-runtime and CLI E2E test suite
test-e2e *args:
    npm run test:e2e -- {{args}}

# Run lint, unit tests, and E2E tests together (the CI gate)
check: lint test test-e2e
