# ADR 0009 · Version built-in Skills and migrate full retirements

## Status

Implemented.

## Context

TeamHub's installer rejects a sealed Skill version if the package file count or total size changes. Removing a catalog entry leaves manifests and agent bindings in the database. The first public release already froze version directories. Rationale unknown for choosing that boundary.

## Decision

Keep each published version directory unchanged. Publish edits as a new version. Retiring a version removes its directory and catalog path together. Removing the entire Skill ID also requires a new SQL migration that references it.

## Consequences

Even a one-file correction needs a new version. A retirement migration can revoke manifests and disable bindings while preserving history. The retirement check verifies the ID reference but cannot prove the migration cleans up those records.

## Evidence

- [`apps/teamhub/scripts/check-builtin-skill-immutability.sh`](../../apps/teamhub/scripts/check-builtin-skill-immutability.sh)
- [`apps/teamhub/internal/skill/builtin_installer.go`](../../apps/teamhub/internal/skill/builtin_installer.go)
- [`skills/builtin/catalog.yaml`](../../skills/builtin/catalog.yaml)
- [`apps/teamhub/migrations/00861_retire_xiaohongshu_browse_skill.sql`](../../apps/teamhub/migrations/00861_retire_xiaohongshu_browse_skill.sql)
- [`ff4bcd6e0`](https://github.com/oldwinter/linger/commit/ff4bcd6e09af796d2edd259fc24f339feb5d732c) included the version check, installer constraints and a retirement migration.
- [`64202395b`](https://github.com/oldwinter/linger/commit/64202395b8cb6e60ff2adda71b8ac257553da68a) required a migration for full retirement.
