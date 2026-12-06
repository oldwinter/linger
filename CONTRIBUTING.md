# Contributing

Repository conventions and automated gates live in [AGENTS.md](AGENTS.md).

## Prerequisites

- Node.js (see `.node-version`), pnpm (see `package.json`), Go (see `apps/teamhub/go.mod`)
- PostgreSQL 17 with `pgvector` (see [Local PostgreSQL](docs/local-postgresql.md))
- `livekit-server` and `ffmpeg`/`ffprobe` on `PATH` for voice work; Docker only for Compose ([Self-hosting](docs/self-hosting.md#build-from-source)) and TeamHub integration tests

## Local Workflow

```bash
pnpm install --frozen-lockfile
cp .env.example .env
pnpm dev
```

Before opening a pull request, run focused tests for what you changed plus:

- `make check BASE=origin/<target-branch>` (`ALL=1` for all fast checks)
- `make check-repository-gate BASE=origin/<target-branch>`
- `pnpm contracts:generate && pnpm contracts:verify` after editing `contracts/openapi/`

## Pull Requests & License

- Use [Conventional Commits](https://www.conventionalcommits.org/) (enforced by commitlint).
- Keep one PR to one change; `main` merges via merge queue.
- By contributing, you agree to the contributor terms in [LICENSE](LICENSE).
