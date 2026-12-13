# LingerX Modular `components[]` Manifest Contract (Wave 2B & Wave 3)

This document defines the optional, backward-compatible `components[]` extension supported by `apps/web-installer` for both Schema 2 (`manifest.json`) and Schema 3 (`app-manifest.json`) signed manifests.

## Backward Compatibility Guarantee

- **Legacy Schema 2 (`manifest.json` without `components[]`)**: The bootstrapper prefers Wave 2A solid archives (`packages["<target>-zst"]`, such as `darwin-arm64-zst` / `linux-x64-zst`), then `packages["<target>-archive"]` on Windows, falling back to `packages["<target>"]`, and installs the core package into `installDir`.
- **Legacy Schema 3 (`app-manifest.json` without `components[]`)**: The bootstrapper synthesizes a required Simple Mode core plan from `shell.packages[target]` (when present) and the target's `bundles` (`web`, `backend`, `node-native-deps`), extracting seamlessly with zero manifest changes required.
- **Modular Manifest (`components[]` present)**: When a release manifest includes a non-empty `components[]` array, the bootstrapper presents Simple Mode Core by default and lets users opt into Expert Mode extensions (`--mode expert` or `--components ...`).

## JSON Schema Extension

Each entry in `components[]` follows this contract:

```json
{
  "id": "voice",
  "label": "Local Voice Extension",
  "description": "Local speech-to-text, text-to-speech, and LiveKit voice tools.",
  "mode": "expert",
  "required": false,
  "defaultSelected": false,
  "target": "darwin-arm64",
  "format": "tar.zst",
  "url": "bundles/voice/voice-darwin-arm64-a1b2c3d4e5f6.tar.zst",
  "mirrors": [
    "https://cn-mirror.example.cn/linger/bundles/voice/voice-darwin-arm64-a1b2c3d4e5f6.tar.zst"
  ],
  "sizeBytes": 18450000,
  "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "extractTo": "extensions/voice"
}
```

Alternatively, a single component entry may declare per-platform artifacts under `targets`:

```json
{
  "id": "computer-use",
  "label": "Computer-Use Toolkit",
  "description": "Optional browser automation and desktop driver tools for Expert Mode.",
  "mode": "expert",
  "required": false,
  "defaultSelected": false,
  "targets": {
    "darwin-arm64": {
      "url": "bundles/cua/cua-darwin-arm64.tar.zst",
      "mirrors": [
        "https://cn-mirror.example.cn/linger/bundles/cua/cua-darwin-arm64.tar.zst"
      ],
      "sizeBytes": 14200000,
      "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "format": "tar.zst",
      "extractTo": "Contents/Resources/extensions/computer-use"
    },
    "win32-x64": {
      "url": "bundles/cua/cua-win32-x64.tar.zst",
      "sizeBytes": 15100000,
      "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "format": "tar.zst",
      "extractTo": "resources/extensions/computer-use"
    }
  }
}
```

### Field Rules

| Field             | Type                                      | Required   | Rules                                                                                                                         |
| ----------------- | ----------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `id`              | `string`                                  | Yes        | Lowercase identifier matching `^[a-z0-9][a-z0-9._-]{0,63}$`.                                                                  |
| `label`           | `string`                                  | Yes        | Human-readable component name rendered in the transparent network plan.                                                       |
| `description`     | `string`                                  | No         | Concise explanation of what the component installs.                                                                           |
| `mode`            | `"simple" \| "expert"`                    | Yes        | `"simple"` items are included in Simple Mode Core by default; `"expert"` items are optional extensions.                       |
| `required`        | `boolean`                                 | Yes        | When `true`, the component cannot be deselected in any mode.                                                                  |
| `defaultSelected` | `boolean`                                 | No         | Defaults to `true` for required / `simple` components and `false` for optional `expert` components.                           |
| `target`          | `string`                                  | No         | Platform filter (`darwin-arm64`, `win32-x64`, `linux-x64`, `noarch`). Omit when using `targets`.                              |
| `format`          | `"tar.zst" \| "tar.gz" \| "zip" \| "exe"` | No         | Archive format; inferred from URL suffix when omitted.                                                                        |
| `url`             | `string`                                  | Flat only  | Public `https://` URL without credentials, or feed-relative path (no `..` or leading `/`).                                    |
| `mirrors`         | `string[]`                                | No         | Optional failover mirror URLs (same URL rules as `url`).                                                                      |
| `sizeBytes`       | `integer`                                 | Flat only  | Exact positive byte size enforced during streaming download and post-download check.                                          |
| `sha256`          | `string`                                  | Flat only  | Lowercase 64-character hex SHA-256 checksum verified before extraction.                                                       |
| `extractTo`       | `string`                                  | No         | Safe relative extraction path within `installDir` (default `"."`; rejects `..`, absolute paths, backslashes, drive prefixes). |
| `targets`         | `Record<string, ComponentTarget>`         | Per-target | Per-platform payload map (`darwin-arm64`, `win32-x64`, `win32-x64-archive`, `linux-x64`, `noarch`).                           |

## Security & Signing Rules

1. The entire manifest JSON containing `components[]` is signed verbatim as raw bytes with the LingerX Ed25519 release key (`manifest.json.sig` or `app-manifest.json.sig`).
2. The bootstrapper verifies the Ed25519 signature against the built-in `UPDATE_PUBLIC_KEY` before parsing JSON or making any component download requests.
3. Every artifact URL and mirror URL must use HTTPS (plain HTTP is rejected except loopback hosts when explicitly opted in for local testing), and redirects never downgrade to HTTP or target private/loopback/link-local hosts.
4. Every downloaded component is verified against its exact declared `sizeBytes` and `sha256` before extraction into a private sibling staging directory and atomic installation swap.

## Installation Network Audit Record (`install-audit.json`)

After every installation (or failure), the bootstrapper atomically writes `~/.lingerx/installer/install-audit.json` (schema `linger.web-installer-audit/v1`) containing:

- `manifest`: manifest URL, signature URL, domain, schema, version, Ed25519 verification boolean, and public key SHA-256 fingerprint.
- `components[]`: every downloaded component's final URL, domain, declared vs actual SHA-256, `sha256Verified`, resumed byte offset, mirror attempts/failovers, and destination path.
- `networkEvents[]`: LingerX Network Activity compatible event records (`source: "web-installer"`, `target`, `boundary`, `kind`, `state`, `sent`, `received`, `verified`) for display in the app's Network Activity panel.
