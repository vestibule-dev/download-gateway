# Repository Guidelines for Agents

## 1. Directory Structure Conventions

Keep the repository root clean. Do not scatter source code, SQL schemas, tests, scripts, or service config templates directly in the root directory.

Place files strictly in their designated directories:

| Directory | Purpose |
|---|---|
| `server/src/` | Cloudflare Worker source modules (`*.mjs`) |
| `server/public/` | Static web assets for `/download` and `/admin` (`*.html`, `*.css`, `*.mjs`) |
| `server/sql/` | D1 base schema, incremental migrations, and read-only verification SQL (`*.sql`) |
| `server/scripts/` | Worker maintenance utilities (e.g., `maintenance.mjs`) |
| `server/test/` | Server-side Node.js unit tests (`*.test.mjs`) |
| `server/` | Worker infrastructure templates (`wrangler.example.toml`, `.dev.vars.example`) |
| `node/` | Standalone Go download node module (`go.mod`, `go.sum`, `*.go`, `.env.example`) |
| `tests/` | Cross-component integration and smoke tests (e.g., `cloud-smoke.cjs`) |
| `scripts/` | Build and packaging scripts (e.g., `build.ps1`) |
| `.github/workflows/` | GitHub Actions CI and release workflows |

Only top-level repository files (such as `README.md`, `CONTRIBUTING.md`, `AGENTS.md`, and `.gitignore`) belong in the root directory.

## 2. Commit Message Convention

Every commit message MUST follow this format:

```text
<type>(<what changes>): <reason>
```

Allowed `<type>` values:
- `feat`: Add a new feature or capability
- `fix`: Fix a bug or unintended behavior
- `refactor`: Restructure code or files without changing external behavior
- `ci`: Add or update GitHub Actions / CI / release automation
- `docs`: Update documentation (`README.md`, `AGENTS.md`, comments)

Rules:
- `<what changes>` describes the specific area or component changed (concise, lowercase).
- `<reason>` explains *why* the change is made (not just repeating the diff).

Examples:
- `refactor(repo layout): separate server, node, tests, and scripts out of root`
- `docs(readme): merge deploy guide and explain mainland acceleration purpose`
- `ci(release): build Worker and Go node archives automatically on v* tags`
- `fix(node region): reject empty CIDR prefixes before enabling listener`
- `feat(node build): add linux/arm64 release archive for ARM servers`

## 3. Coding, Security & Verification Guidelines

- **Secrets & generated files**: Never commit `.env`, `.dev.vars`, `wrangler.toml`, `data/`, `packages/`, `dist/`, `*.private.*`, `*.backup.*`, real tokens, SQLite databases, or signed download URLs.
- **Worker config**: Keep business parameters out of `server/wrangler.example.toml` `[vars]`; runtime settings live in D1 and are managed via `/admin`.
- **Packaging**: If you move, add, or rename files inside `server/` or `node/`, update both `scripts/build.ps1` and `.github/workflows/release.yml` so local and CI artifacts stay identical.
- **Documentation**: Keep `README.md` focused on end users and operators (what the project does, deployment, configuration, and usage). Put developer architecture details, local test/build instructions, and GitHub Actions CI/Release documentation in `CONTRIBUTING.md`. Update the relevant doc whenever changing layout, deployment steps, APIs, or workflows.
- **Verification before finishing**:
  - Server unit tests: `node --test`
  - Go checks and tests: `cd node && go vet ./... && go test -count=1 ./...`
  - Cross-component smoke tests (when touching Worker/node/SQL/protocol code): `node tests/cloud-smoke.cjs` and `node tests/cloud-smoke.cjs --migration`
  - Packaging check (when touching layout or build scripts): `./scripts/build.ps1` (use `-OutDir` to avoid overwriting local `dist/` if needed)
