import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { mediaTypeForExtension } from "../packages/document-files/src/media-type.ts";
import { isLocalModelId } from "../packages/service-kit/src/local-model-id.ts";
import { isForbiddenDiagnosticEntry } from "../.agents/skills/verify-linger/scripts/verify-local-client.mjs";
import {
  EXCLUDED_NAMES,
  excludedFromDiagnostics,
} from "../apps/desktop/src/main/diagnostics.ts";

const repository = path.resolve(import.meta.dirname, "..");

const STATIC_ASSET_EXTENSIONS = new Set([
  ".png",
  ".svg",
  ".jpg",
  ".jpeg",
  ".webp",
  ".ico",
  ".woff",
  ".woff2",
]);

// Test files explicitly exercising another app's standalone script.
const ALLOWED_CROSS_APP_TEST_IMPORTS = new Set([
  "apps/desktop/src/main/static-host-reload.test.ts -> apps/web/static-host.mjs",
]);

function walkSourceFiles(
  rootRel: string,
  extensions: readonly string[],
  out: string[] = [],
): string[] {
  const fullRoot = path.join(repository, rootRel);
  for (const entry of readdirSync(fullRoot, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === ".tools" ||
      entry.name === "coverage"
    ) {
      continue;
    }
    const rel = path.posix.join(rootRel, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(rel, extensions, out);
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      out.push(rel);
    }
  }
  return out;
}

function findCrossAppImports(
  fileRel: string,
  content: string,
  appNames: readonly string[],
): string[] {
  const ownApp = fileRel.split("/")[1]!;
  const violations: string[] = [];
  const pattern = /(?:from\s+|import\s*\(|require\s*\()\s*["']([^"']+)["']/g;
  for (const match of content.matchAll(pattern)) {
    const spec = match[1]!;
    if (spec.startsWith(".")) {
      const resolved = path.posix.normalize(
        path.posix.join(path.posix.dirname(fileRel), spec),
      );
      const parts = resolved.split("/");
      if (parts[0] === "apps" && parts[1] && parts[1] !== ownApp) {
        const ext = path.posix.extname(resolved).toLowerCase();
        if (STATIC_ASSET_EXTENSIONS.has(ext)) continue;
        const key = `${fileRel} -> ${resolved}`;
        if (ALLOWED_CROSS_APP_TEST_IMPORTS.has(key)) continue;
        violations.push(`${key} (use @linger/* packages or wire contracts)`);
      }
    } else if (spec.startsWith("@linger/")) {
      const targetPkg = spec.split("/")[1]!;
      if (appNames.includes(targetPkg) && targetPkg !== ownApp) {
        violations.push(
          `${fileRel} -> ${spec} (do not import another app package)`,
        );
      }
    }
  }
  return violations;
}

function findProcessEnvMutations(fileRel: string, content: string): string[] {
  const violations: string[] = [];
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (/^\s*(?:\/\/|\*)/.test(line)) continue;
    if (
      /\bprocess\.env(?:\.[A-Za-z0-9_]+|\[[^\]]+\])\s*(?:=[^=]|\+=|\|\|=|&&=|\?\?=)/.test(
        line,
      ) ||
      /\bdelete\s+process\.env(?:\.[A-Za-z0-9_]+|\[[^\]]+\])/.test(line)
    ) {
      violations.push(`${fileRel}:${index + 1}: mutates process.env`);
    }
  }
  return violations;
}

function findScriptTestIsolationIssues(
  fileRel: string,
  content: string,
): string[] {
  const violations: string[] = [];
  for (const match of content.matchAll(/\.listen\(\s*([1-9]\d*)\b/g)) {
    violations.push(
      `${fileRel}: fixed port .listen(${match[1]}); bind port 0 instead`,
    );
  }
  if (/\bretry\s*:\s*[1-9]/.test(content)) {
    violations.push(`${fileRel}: test retries are forbidden in scripts/ tests`);
  }
  return violations;
}

describe("repository architecture and parity invariants", () => {
  it("forbids importing source across apps/* boundaries in JS/TS and Go modules", () => {
    const appsDir = path.join(repository, "apps");
    const appNames = readdirSync(appsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    const violations: string[] = [];
    for (const app of appNames) {
      const files = walkSourceFiles(`apps/${app}`, [
        ".ts",
        ".tsx",
        ".mts",
        ".cts",
        ".mjs",
        ".js",
        ".cjs",
      ]);
      for (const file of files) {
        const content = readFileSync(path.join(repository, file), "utf8");
        violations.push(...findCrossAppImports(file, content, appNames));
      }
    }
    expect(violations).toEqual([]);

    // Go modules under apps/* may replace contracts/ or skills/, never another apps/<other>.
    const goMods = walkSourceFiles("apps", ["go.mod"]);
    const goViolations: string[] = [];
    for (const modFile of goMods) {
      const ownApp = modFile.split("/")[1]!;
      const text = readFileSync(path.join(repository, modFile), "utf8");
      for (const match of text.matchAll(/=>\s+(\.\.\/[^\s]+)/g)) {
        const resolved = path.posix.normalize(
          path.posix.join(path.posix.dirname(modFile), match[1]!),
        );
        const parts = resolved.split("/");
        if (parts[0] === "apps" && parts[1] && parts[1] !== ownApp) {
          goViolations.push(`${modFile}: replace points to ${resolved}`);
        }
      }
    }
    expect(goViolations).toEqual([]);

    expect(
      findCrossAppImports(
        "apps/web/src/bad.ts",
        'import { x } from "../../../apps/node-services/src/foo";',
        appNames,
      ),
    ).toHaveLength(1);
  });

  it("forbids mutating process.env in runtime app and package source", () => {
    const violations: string[] = [];
    for (const root of ["apps", "packages"]) {
      const files = walkSourceFiles(root, [".ts", ".tsx", ".mts", ".mjs"]);
      for (const file of files) {
        if (!file.includes("/src/")) continue;
        if (
          file.includes(".test.") ||
          file.includes("/tests/") ||
          file.includes("/test/") ||
          file.includes("/e2e/")
        ) {
          continue;
        }
        const content = readFileSync(path.join(repository, file), "utf8");
        violations.push(...findProcessEnvMutations(file, content));
      }
    }
    expect(violations).toEqual([]);

    expect(
      findProcessEnvMutations(
        "apps/web/src/bad.ts",
        'process.env.FOO = "bar";\n',
      ),
    ).toHaveLength(1);
    expect(
      findProcessEnvMutations(
        "apps/web/src/bad.ts",
        "delete process.env.FOO;\n",
      ),
    ).toHaveLength(1);
  });

  it("retains legacy IsolatedAntiBotBrowserBundleID in TeamHub for older Daemons", () => {
    const daemonText = readFileSync(
      path.join(
        repository,
        "apps/computer/local-daemon/internal/linger/localtools/cua_app_target.go",
      ),
      "utf8",
    );
    const teamHubText = readFileSync(
      path.join(repository, "apps/teamhub/internal/permissionreview/card.go"),
      "utf8",
    );
    const extract = (text: string) =>
      /IsolatedAntiBotBrowserBundleID\s*=\s*"([^"]+)"/.exec(text)?.[1];
    const daemonId = extract(daemonText);
    const teamHubId = extract(teamHubText);
    expect(teamHubId).toBe("com.heylinger.isolated-antibot-browser");
    if (daemonId !== undefined) {
      expect(daemonId).toBe(teamHubId);
    }
  });

  it("keeps TypeScript isLocalModelId in sync with Go ValidModelID regex", () => {
    const statusGo = readFileSync(
      path.join(
        repository,
        "apps/computer/local-daemon/internal/localmodels/status.go",
      ),
      "utf8",
    );
    const match = /modelIDPattern\s*=\s*regexp\.MustCompile\(`([^`]+)`\)/.exec(
      statusGo,
    );
    expect(match).not.toBeNull();
    const goRegex = new RegExp(match![1]!);
    const vectors = [
      "qwen3-4b",
      "gpt-5.4:latest",
      "A_1.2-3:4",
      "a".repeat(160),
      "a".repeat(161),
      "",
      "-leading-dash",
      ".leading-dot",
      "has space",
      "slash/id",
      "../escape",
    ];
    for (const vector of vectors) {
      expect(isLocalModelId(vector), `vector: ${vector}`).toBe(
        goRegex.test(vector),
      );
    }
  });

  it("keeps TeamHub inline immutable media types aligned with @linger/document-files", () => {
    const goFile = readFileSync(
      path.join(
        repository,
        "apps/teamhub/internal/app/handlers_immutable_object_content.go",
      ),
      "utf8",
    );
    const blockMatch =
      /var inlineImmutableMediaTypes = map\[string\]map\[string\]struct\{\}\{([\s\S]*?)\n\}/.exec(
        goFile,
      );
    expect(blockMatch).not.toBeNull();
    const mismatches: string[] = [];
    for (const line of blockMatch![1]!.split("\n")) {
      const row = /"\.([a-z0-9]+)"\s*:\s*\{(.+)\},?\s*$/.exec(line);
      if (!row) continue;
      const ext = row[1]!;
      const allowed = [...row[2]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
      const tsType = mediaTypeForExtension(ext);
      if (tsType && !allowed.includes(tsType)) {
        mismatches.push(
          `.${ext}: @linger/document-files maps to ${tsType}, not in Go allowlist [${allowed.join(", ")}]`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("keeps verify-local-client diagnostic exclusions in sync with Desktop diagnostics", () => {
    const samples = [
      ...[...EXCLUDED_NAMES],
      ".env",
      ".env.local",
      "services.env",
      "job.input.json",
      "tls.key",
      "cert.pem",
      "signing.p12",
      "state.sqlite",
      "state.sqlite-wal",
      "state.sqlite-shm",
      "cache.db",
      "pg.dump",
      "my-credential-file.txt",
      "top-secret.log",
    ];
    for (const sample of samples) {
      expect(excludedFromDiagnostics(sample), `desktop: ${sample}`).toBe(true);
      expect(
        isForbiddenDiagnosticEntry(sample),
        `verify-local-client: ${sample}`,
      ).toBe(true);
    }
  });

  it("enforces ephemeral ports and no retries across scripts/**/*.test.ts", () => {
    const testFiles = walkSourceFiles("scripts", [".test.ts"]);
    const violations: string[] = [];
    for (const file of testFiles) {
      if (file === "scripts/architecture-invariants.test.ts") continue;
      const content = readFileSync(path.join(repository, file), "utf8");
      violations.push(...findScriptTestIsolationIssues(file, content));
    }
    expect(violations).toEqual([]);

    expect(
      findScriptTestIsolationIssues(
        "scripts/bad.test.ts",
        "server.listen(8080);\n",
      ),
    ).toHaveLength(1);
    expect(
      findScriptTestIsolationIssues(
        "scripts/bad.test.ts",
        "it('x', { retry: 2 }, () => {});\n",
      ),
    ).toHaveLength(1);
  });

  it("keeps prompt tier, prefix marker, and universal lazy MCP/skills constants aligned between TS and Go", () => {
    const instructionTierTs = readFileSync(
      path.join(
        repository,
        "apps/node-services/src/agent/prompt/instruction-tier.ts",
      ),
      "utf8",
    );
    const prefixBoundaryTs = readFileSync(
      path.join(
        repository,
        "apps/node-services/src/agent/prompt/prefix-boundary.ts",
      ),
      "utf8",
    );
    const piMcpMjs = readFileSync(
      path.join(repository, "apps/computer/tools/pi-mcp.mjs"),
      "utf8",
    );
    const piSkillsGo = readFileSync(
      path.join(
        repository,
        "apps/computer/local-daemon/internal/provider/native/pi_skills.go",
      ),
      "utf8",
    );
    const resolverGo = readFileSync(
      path.join(
        repository,
        "apps/computer/local-daemon/internal/linger/context/resolver.go",
      ),
      "utf8",
    );
    const codexConfigGo = readFileSync(
      path.join(
        repository,
        "apps/computer/local-daemon/internal/provider/native/codex_home_config.go",
      ),
      "utf8",
    );

    const tsMinWindow =
      /export const MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW = (\d+)\s*\*\s*1024/.exec(
        instructionTierTs,
      )?.[1];
    const goMinWindow =
      /const piMinimalSkillsMaxContextWindow = (\d+)\s*\*\s*1024/.exec(
        piSkillsGo,
      )?.[1];
    expect(tsMinWindow).toBeTruthy();
    expect(tsMinWindow).toBe(goMinWindow);

    const tsDeferByDefault =
      /export const DEFER_EXTERNAL_MCP_BY_DEFAULT = (true|false);/.exec(
        piMcpMjs,
      )?.[1];
    const goCompactSkillsByDefault =
      /const piCompactSkillsByDefault = (true|false)/.exec(piSkillsGo)?.[1];
    expect(tsDeferByDefault).toBe("true");
    expect(goCompactSkillsByDefault).toBe(tsDeferByDefault);

    const tsMarker = /export const STATIC_PREFIX_END_MARKER = "([^"]+)";/.exec(
      prefixBoundaryTs,
    )?.[1];
    const resolverMarker = /const StaticPrefixEndMarker = "([^"]+)"/.exec(
      resolverGo,
    )?.[1];
    const codexMarker = /const codexStaticPrefixEndMarker = "([^"]+)"/.exec(
      codexConfigGo,
    )?.[1];
    expect(tsMarker).toBeTruthy();
    expect(resolverMarker).toBe(tsMarker);
    expect(codexMarker).toBe(tsMarker);
  });
});
