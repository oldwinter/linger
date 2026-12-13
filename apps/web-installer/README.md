# LingerX Web Installer (Signed Online Bootstrapper)

`apps/web-installer` implements the Route C Wave 3 signed online bootstrapper for LingerX Desktop. It reduces the initial user download from 324–641 MB (full monolithic offline packages) down to a single <= 10 MB native bootstrapper per platform, while preserving full Ed25519 signature verification, SHA-256 integrity verification, regional mirror failover, resumable downloads, atomic installation with automatic rollback, and complete network transparency.

## Core Design Principles

- **Zero undeclared network traffic**: Before downloading any payload, the bootstrapper verifies the Ed25519-signed manifest and displays every target domain, full URL, component version, exact byte size, signature verification status (`Ed25519 OK`), and SHA-256 checksum. Mirror probing only contacts endpoints declared in the signed manifest.
- **Simple Mode Core first**: Defaults to `--mode simple` (Core only). Users can opt into `--mode expert` or individual optional extensions via `--components` when offered by the release manifest, while legacy Schema 2 and Schema 3 manifests without `components[]` continue to install seamlessly.
- **No administrator privileges required**:
  - **macOS (`darwin/arm64`)**: Installs atomically to `/Applications/LingerX.app` when writable, otherwise `~/Applications/LingerX.app`. Packaged as a lightweight `.app` inside a compressed `ULMO` `.dmg`.
  - **Windows (`windows/amd64`)**: Installs atomically to `%LOCALAPPDATA%\Programs\LingerX`, registers per-user HKCU Uninstall metadata, and creates a Start Menu shortcut without UAC prompts.
  - **Linux (`linux/amd64`)**: Installs atomically to `~/.local/share/lingerx`, links `~/.local/bin/lingerx`, and writes `~/.local/share/applications/lingerx.desktop`.
- **Safe atomic replacement & rollback**: Payloads download to a private sibling temporary workspace, verify exact byte length and SHA-256, unpack safely into a sibling staging tree (rejecting traversal, escaping symlinks, and archive bombs), and atomically swap into place. Any failure automatically preserves or restores an existing installation untouched.
- **Durable network provenance**: Writes `~/.lingerx/installer/install-audit.json` (`linger.web-installer-audit/v1`) including LingerX Network Activity compatible `networkEvents[]`.

## CLI Usage

```sh
# Interactive installation (Simple Mode Core by default)
lingerx-installer

# Preview the verified transparent network plan without downloading payloads
lingerx-installer --dry-run

# Unattended Simple Mode install with CN mirror preference
lingerx-installer --mode simple --mirror cn --yes

# Unattended Expert Mode install with explicit components and JSON output
lingerx-installer --mode expert --components voice,computer-use --mirror auto --yes --json

# Enterprise / custom feed install
lingerx-installer \
  --manifest-url https://releases.example.com/channels/stable/app-manifest.json \
  --install-dir /opt/lingerx \
  --yes
```

### Supported Flags

| Flag                | Default                                        | Description                                                                            |
| ------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------- |
| `--mode`            | `simple`                                       | Installation profile: `simple` or `expert`.                                            |
| `--components`      | `""`                                           | Comma-separated optional component IDs (required core components are always included). |
| `--mirror`          | `auto`                                         | Mirror preference: `auto`, `global`, or `cn`.                                          |
| `--mirror-url`      | `""`                                           | Optional HTTPS mirror prefix for GitHub release downloads.                             |
| `--manifest-url`    | `""`                                           | Direct URL to signed `manifest.json` or `app-manifest.json`.                           |
| `--signature-url`   | `<manifest-url>.sig`                           | Explicit URL to the detached Ed25519 signature file.                                   |
| `--feed-url`        | `https://github.com/oldwinter/linger/releases` | Release feed root URL.                                                                 |
| `--channel`         | `stable`                                       | Release channel (`stable`, `daily`, `latest`, `beta`, `canary`).                       |
| `--install-dir`     | OS user default                                | Installation destination directory.                                                    |
| `--audit-file`      | `~/.lingerx/installer/install-audit.json`      | Transparent network audit JSON output path.                                            |
| `--public-key-file` | built-in key                                   | Optional Ed25519 SPKI PEM public key override for custom feeds/tests.                  |
| `--dry-run`         | `false`                                        | Verify manifest and print transparent network plan without downloading payloads.       |
| `--yes`, `-y`       | `false`                                        | Non-interactive unattended approval.                                                   |
| `--json`            | `false`                                        | Emit machine-readable JSON output.                                                     |
| `--ui`              | `auto`                                         | Interaction mode: `auto`, `cli`, or `native`.                                          |
| `--launch`          | `false`                                        | Launch LingerX after verified installation completes.                                  |
| `--no-shortcuts`    | `false`                                        | Skip OS shortcut, desktop entry, and HKCU registry integration.                        |
| `--uninstall`       | `false`                                        | Remove installed application files while preserving user data.                         |
| `--version`         | `false`                                        | Print installer version and built-in Ed25519 key fingerprint.                          |

## Build, Verification & Size Gate

```sh
# Run gofmt, go vet, golangci-lint (if installed), go test -race (unit + E2E),
# 3-platform cross-build, and <= 10 MB hard size gate:
bash apps/web-installer/scripts/verify.sh

# Or via Makefile:
make -C apps/web-installer verify
```

See [components-manifest-contract.md](./docs/components-manifest-contract.md) for the Wave 2B modular `components[]` schema specification.
