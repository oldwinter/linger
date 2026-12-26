import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";

const HTTP_METHOD_MAP: Readonly<Record<string, string>> = {
  "http.MethodGet": "GET",
  "http.MethodPost": "POST",
  "http.MethodPut": "PUT",
  "http.MethodPatch": "PATCH",
  "http.MethodDelete": "DELETE",
};

const OPENAPI_HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;

export interface MountedAgentRoute {
  readonly method: string;
  readonly path: string;
  readonly key: string;
  readonly sourceFile: string;
}

/**
 * Audited allowlist of `/api/agent/v1/*` routes that are intentionally consumed
 * ONLY by the Local Computer Daemon (never by `teamhub-cli`). Every entry MUST
 * carry a concrete 1-line rationale naming the Daemon caller; entries that are
 * removed from TeamHub or wired into `teamhub-cli` fail the stale-entry check.
 */
export const DAEMON_OR_INTERNAL_AGENT_ROUTES: Readonly<Record<string, string>> =
  {
    "POST /api/agent/v1/computer/progress-screenshot":
      "Local Daemon CUA/browser tool uploads progress screenshots via apps/computer/local-daemon/internal/linger/localtools/progress_screenshot.go.",
    "POST /api/agent/v1/run-communication":
      "Local Daemon native run communication wire via apps/computer/local-daemon/internal/runcommunication/client.go.",
    "GET /api/agent/v1/skills/packages/:manifestId":
      "Local Daemon downloads skill package archives during context hydration via apps/computer/local-daemon/internal/daemon/context_view.go.",
    "POST /api/agent/v1/web/site-receipts":
      "Local Daemon browser login window records verified site access receipts via apps/computer/local-daemon/internal/linger/webaccess/login_window.go.",
  };

/**
 * Audited allowlist of `/api/agent/v1/*` routes intentionally mounted directly
 * on the Gin engine outside `contracts/openapi/teamhub-agent-api/openapi.yaml`
 * (for raw multipart/binary Daemon relay). All 5 routes are still verified to
 * be wired into live `teamhub-cli` commands (`connector-local.ts`).
 */
export const NON_OPENAPI_DIRECT_AGENT_ROUTES: Readonly<Record<string, string>> =
  {
    "POST /api/agent/v1/computer/local-media/models":
      "Raw local-daemon multimodal model discovery relay mounted in feature_local_media.go and called by apps/teamhub-cli/src/connector-local.ts.",
    "POST /api/agent/v1/computer/local-media/images/generations":
      "Raw multipart/base64 local image generation relay mounted in feature_local_media.go and called by apps/teamhub-cli/src/connector-local.ts.",
    "POST /api/agent/v1/computer/local-media/videos/generations":
      "Raw local video generation relay mounted in feature_local_media.go and called by apps/teamhub-cli/src/connector-local.ts.",
    "POST /api/agent/v1/computer/local-media/jobs/:jobId":
      "Raw local-media async job status relay mounted in feature_local_media.go and called by apps/teamhub-cli/src/connector-local.ts.",
    "GET /api/agent/v1/computer/local-media/artifacts/:artifactId":
      "Raw binary local-media artifact download relay mounted in feature_local_media.go and called by apps/teamhub-cli/src/connector-local.ts.",
  };

/** Normalizes Gin `:param`, OpenAPI `{param}`, and JS `${...}` placeholders to `{}`. */
export function normalizeAgentRoutePath(rawPath: string): string {
  return rawPath
    .split("?")[0]!
    .replace(/\$\{[^}]+\}/gu, "{}")
    .replace(/:([A-Za-z0-9_]+)/gu, "{}")
    .replace(/\{[^}]+\}/gu, "{}")
    .replace(/\/+$/u, "");
}

/**
 * Scans every non-test Go file under `apps/teamhub/internal/app/` for mounted
 * `/api/agent/v1/*` routes (`route(...)` and direct `engine.<METHOD>(...)`).
 */
export function collectMountedGoAgentRoutes(
  repoRoot: string,
): MountedAgentRoute[] {
  const appDir = path.join(repoRoot, "apps/teamhub/internal/app");
  const files = readdirSync(appDir)
    .filter((name) => name.endsWith(".go") && !name.endsWith("_test.go"))
    .sort();

  const seen = new Map<string, MountedAgentRoute>();
  for (const file of files) {
    const src = readFileSync(path.join(appDir, file), "utf8");
    for (const match of src.matchAll(
      /\broute\(\s*(http\.Method(?:Get|Post|Put|Patch|Delete))\s*,\s*"(\/api\/agent\/v1\/[^"]+)"/gu,
    )) {
      const method = HTTP_METHOD_MAP[match[1]!] ?? match[1]!;
      const routePath = match[2]!;
      const key = `${method} ${routePath}`;
      seen.set(key, { method, path: routePath, key, sourceFile: file });
    }
    for (const match of src.matchAll(
      /\bengine\.(GET|POST|PUT|PATCH|DELETE)\(\s*"(\/api\/agent\/v1\/[^"]+)"/gu,
    )) {
      const method = match[1]!;
      const routePath = match[2]!;
      const key = `${method} ${routePath}`;
      seen.set(key, { method, path: routePath, key, sourceFile: file });
    }
  }
  return [...seen.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Loads every `METHOD /normalized/path` operation declared in
 * `contracts/openapi/teamhub-agent-api/openapi.yaml` (resolving `$ref` files).
 */
export function collectAgentOpenApiNormalizedOps(
  repoRoot: string,
): Set<string> {
  const specPath = path.join(
    repoRoot,
    "contracts/openapi/teamhub-agent-api/openapi.yaml",
  );
  const baseDir = path.dirname(specPath);
  const root = parse(readFileSync(specPath, "utf8")) as {
    paths?: Record<string, Record<string, unknown>>;
  };
  const cache = new Map<string, unknown>();
  const resolveRef = (ref: string, fromDir: string): unknown => {
    const [filePart, fragment] = ref.split("#");
    const targetFile = path.resolve(fromDir, filePart ?? "");
    if (!cache.has(targetFile)) {
      cache.set(targetFile, parse(readFileSync(targetFile, "utf8")));
    }
    let current = cache.get(targetFile);
    if (fragment) {
      for (const segment of fragment.split("/").filter(Boolean)) {
        const key = segment.replace(/~1/gu, "/").replace(/~0/gu, "~");
        current =
          current && typeof current === "object"
            ? (current as Record<string, unknown>)[key]
            : undefined;
      }
    }
    return current;
  };

  const ops = new Set<string>();
  for (const [routePath, rawItem] of Object.entries(root.paths ?? {})) {
    const resolved = (
      typeof rawItem?.$ref === "string"
        ? resolveRef(rawItem.$ref, baseDir)
        : rawItem
    ) as Record<string, unknown> | undefined;
    if (!resolved) continue;
    const normPath = normalizeAgentRoutePath(routePath);
    for (const method of OPENAPI_HTTP_METHODS) {
      if (resolved[method]) {
        ops.add(`${method.toUpperCase()} ${normPath}`);
      }
    }
  }
  return ops;
}

function walkCliSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "test-support" || entry.name === "__snapshots__") {
        continue;
      }
      out.push(...walkCliSourceFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Extracts normalized `/api/agent/v1/*` path patterns referenced by live
 * `apps/teamhub-cli/src/` source modules (excluding tests and snapshots).
 */
export function collectCliReferencedAgentPaths(repoRoot: string): Set<string> {
  const cliSrcRoot = path.join(repoRoot, "apps/teamhub-cli/src");
  const referenced = new Set<string>();

  for (const file of walkCliSourceFiles(cliSrcRoot)) {
    const src = readFileSync(file, "utf8");

    // 1. Direct string/template literals starting with `/api/agent/v1/`.
    for (const match of src.matchAll(
      /["'`](\/api\/agent\/v1\/[^"'`]+)["'`]/gu,
    )) {
      const raw = match[1]!;
      const pathOnly = raw.split("?")[0]!;
      // Prefix guard checks like `artifactPath.startsWith("/api/agent/v1/.../artifacts/")`
      // target the single child path segment beneath that prefix.
      if (pathOnly.endsWith("/")) {
        referenced.add(`${normalizeAgentRoutePath(pathOnly)}/{}`);
        continue;
      }
      // Handle `business-commands.ts`'s `[["list", ...], ["add", ...], ["update", ...], ["done", ...]]`
      // table driving `/api/agent/v1/tracking-items/${action}`.
      if (pathOnly === "/api/agent/v1/tracking-items/${action}") {
        for (const verbMatch of src.matchAll(
          /\[\s*"(list|add|update|done)"\s*,\s*"[a-z_]+_tracking_item[s]?"\s*\]/gu,
        )) {
          referenced.add(`/api/agent/v1/tracking-items/${verbMatch[1]!}`);
        }
        continue;
      }
      referenced.add(normalizeAgentRoutePath(pathOnly));
    }

    // 2. Local `const <var> = "/api/agent/v1/..."` root constants composed in
    //    template literals inside the same file (e.g. `file-backend.ts`).
    for (const rootDecl of src.matchAll(
      /\bconst\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"(\/api\/agent\/v1\/[^"]+)"/gu,
    )) {
      const varName = rootDecl[1]!;
      const basePath = rootDecl[2]!;
      referenced.add(normalizeAgentRoutePath(basePath));
      const tplPattern = new RegExp("`\\$\\{" + varName + "\\}([^`]+)`", "gu");
      for (const tplMatch of src.matchAll(tplPattern)) {
        // Resolve constant string interpolations (e.g. `${"/content"}`) and
        // strip trailing `${query(...)}` helpers before normalizing.
        const resolvedSuffix = tplMatch[1]!
          .replace(/\$\{"(\/[^"]+)"\}/gu, "$1")
          .replace(/\$\{query\([\s\S]*\)\}$/u, "");
        referenced.add(normalizeAgentRoutePath(`${basePath}${resolvedSuffix}`));
      }
    }
  }

  return referenced;
}

export interface AgentApiOrphanAuditInput {
  readonly mountedRoutes: readonly MountedAgentRoute[];
  readonly openApiOps: ReadonlySet<string>;
  readonly cliReferencedPaths: ReadonlySet<string>;
  readonly daemonOrInternalAllowlist: Readonly<Record<string, string>>;
  readonly nonOpenApiAllowlist: Readonly<Record<string, string>>;
}

export interface AgentApiOrphanAuditResult {
  readonly untrackedOrphans: readonly string[];
  readonly staleDaemonAllowlist: readonly string[];
  readonly cliWiredDaemonAllowlist: readonly string[];
  readonly emptyReasons: readonly string[];
  readonly undocumentedNonOpenApi: readonly string[];
  readonly staleNonOpenApiAllowlist: readonly string[];
}

export function auditAgentApiOrphans(
  input: AgentApiOrphanAuditInput,
): AgentApiOrphanAuditResult {
  const mountedByKey = new Map(input.mountedRoutes.map((r) => [r.key, r]));
  const untrackedOrphans: string[] = [];
  const staleDaemonAllowlist: string[] = [];
  const cliWiredDaemonAllowlist: string[] = [];
  const emptyReasons: string[] = [];
  const undocumentedNonOpenApi: string[] = [];
  const staleNonOpenApiAllowlist: string[] = [];

  for (const [key, reason] of Object.entries(input.daemonOrInternalAllowlist)) {
    if (!reason.trim()) emptyReasons.push(`daemon allowlist: ${key}`);
    const route = mountedByKey.get(key);
    if (!route) {
      staleDaemonAllowlist.push(key);
      continue;
    }
    if (input.cliReferencedPaths.has(normalizeAgentRoutePath(route.path))) {
      cliWiredDaemonAllowlist.push(key);
    }
  }

  for (const [key, reason] of Object.entries(input.nonOpenApiAllowlist)) {
    if (!reason.trim()) emptyReasons.push(`non-OpenAPI allowlist: ${key}`);
    const route = mountedByKey.get(key);
    if (!route) {
      staleNonOpenApiAllowlist.push(key);
      continue;
    }
    const normOp = `${route.method} ${normalizeAgentRoutePath(route.path)}`;
    if (input.openApiOps.has(normOp)) {
      staleNonOpenApiAllowlist.push(key);
    }
  }

  for (const route of input.mountedRoutes) {
    const normPath = normalizeAgentRoutePath(route.path);
    const normOp = `${route.method} ${normPath}`;
    const inOpenApi = input.openApiOps.has(normOp);
    const inNonOpenApiAllowlist = Object.hasOwn(
      input.nonOpenApiAllowlist,
      route.key,
    );
    if (!inOpenApi && !inNonOpenApiAllowlist) {
      undocumentedNonOpenApi.push(`${route.key} (${route.sourceFile})`);
    }

    const inCli = input.cliReferencedPaths.has(normPath);
    const inDaemonAllowlist = Object.hasOwn(
      input.daemonOrInternalAllowlist,
      route.key,
    );
    if (!inCli && !inDaemonAllowlist) {
      untrackedOrphans.push(`${route.key} (${route.sourceFile})`);
    }
  }

  return {
    untrackedOrphans,
    staleDaemonAllowlist,
    cliWiredDaemonAllowlist,
    emptyReasons,
    undocumentedNonOpenApi,
    staleNonOpenApiAllowlist,
  };
}
