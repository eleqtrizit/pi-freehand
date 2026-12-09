set shell := ["bash", "-euo", "pipefail", "-c"]

default:
    @just --list

# Format and apply lint fixes (pre-commit only)
format:
    npm run format

# Check formatting, lint rules, types, and dead code (pre-commit only)
lint:
    npm run lint

# Run the fast test suite; forwards an optional filter, e.g. `just test bash`
test *args:
    npm test -- {{args}}

# Run lint and test together (the pre-commit and CI gate)
check: lint test
