import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin, type ProxyOptions } from "vite";

import { panelUrlPreviewPlugin } from "./panel-url-preview.mjs";
import { probeTeamHubHealth } from "./static-host.mjs";
import { hugeiconsPerIconImports } from "./vitest.hugeicons-imports";

const appRoot = fileURLToPath(new URL(".", import.meta.url));
const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const defaultAllowedDevHosts = ["127.0.0.1"];

const roomChatEntrySuffix = "/src/features/rooms/chat/room-chat.tsx";
const roomTaskSidebarEntrySuffix =
  "/src/features/rooms/task-sidebar/room-task-sidebar.tsx";
const roomSurfaceEntrySuffixes = [
  "/src/features/rooms/room-shell.tsx",
  "/src/features/rooms/room-surface.tsx",
];
const liveStudioEntrySuffixes = [
  "/src/features/live-studio/live-studio-page.tsx",
  "/src/features/live-studio/studio-cards-view.tsx",
  "/src/features/agent-tower-lingerx/agent-tower-view.tsx",
  "/src/features/agent-ops-canvas-lingerx/ops-canvas-view.tsx",
];

interface ModuleGraphContext {
  getModuleInfo(moduleId: string): {
    readonly dynamicImporters?: readonly string[];
    readonly importers: readonly string[];
  } | null;
}

function normalizeModuleId(id: string): string {
  return id.split("\\").join("/");
}

/**
 * Memoized static-importer reachability test against one or more entry
 * suffixes. Walking only `info.importers` (never `dynamicImporters`)
 * guarantees that only modules genuinely required to render those entries
 * are grouped into their chunks.
 */
function createEntryReachabilityChecker(entrySuffixes: readonly string[]) {
  const cache = new Map<string, boolean>();
  const visiting = new Set<string>();

  const isInClosure = (moduleId: string, ctx: ModuleGraphContext): boolean => {
    const cached = cache.get(moduleId);
    if (cached !== undefined) return cached;
    const normalized = normalizeModuleId(moduleId);
    if (entrySuffixes.some((suffix) => normalized.endsWith(suffix))) {
      cache.set(moduleId, true);
      return true;
    }
    if (visiting.has(moduleId)) return false;
    visiting.add(moduleId);
    const info = ctx.getModuleInfo(moduleId);
    let reached = false;
    if (info) {
      for (const importer of info.importers) {
        if (isInClosure(importer, ctx)) {
          reached = true;
          break;
        }
      }
    }
    visiting.delete(moduleId);
    cache.set(moduleId, reached);
    return reached;
  };

  return {
    isInClosure,
    reset() {
      cache.clear();
      visiting.clear();
    },
  };
}

/**
 * Memoized static-importer reachability test against modules directly
 * dynamically imported by `roomChatReachability`. Excluding this static
 * closure from `room-task-sidebar-core` guarantees that dynamic `import()`
 * sites inside Room Chat never inherit sidebar preload edges (keeping Room
 * Chat static JS Brotli untouched) while preserving a strictly acyclic graph.
 */
function createDynamicTargetReachabilityChecker(
  parentReachability: ReturnType<typeof createEntryReachabilityChecker>,
) {
  const cache = new Map<string, boolean>();
  const visiting = new Set<string>();

  const isInClosure = (moduleId: string, ctx: ModuleGraphContext): boolean => {
    const cached = cache.get(moduleId);
    if (cached !== undefined) return cached;
    if (visiting.has(moduleId)) return false;
    visiting.add(moduleId);
    const info = ctx.getModuleInfo(moduleId);
    let reached = false;
    if (info) {
      for (const dynamicImporter of info.dynamicImporters ?? []) {
        if (parentReachability.isInClosure(dynamicImporter, ctx)) {
          reached = true;
          break;
        }
      }
      if (!reached) {
        for (const importer of info.importers) {
          if (isInClosure(importer, ctx)) {
            reached = true;
            break;
          }
        }
      }
    }
    visiting.delete(moduleId);
    cache.set(moduleId, reached);
    return reached;
  };

  return {
    isInClosure,
    reset() {
      cache.clear();
      visiting.clear();
    },
  };
}

export function resolveAllowedDevHosts(configuredHosts?: string) {
  const configured = configuredHosts
    ? configuredHosts
        .split(",")
        .map((host) => host.trim())
        .filter(Boolean)
    : [];

  return [...new Set([...defaultAllowedDevHosts, ...configured])];
}

export function resolveDevelopmentProxy(
  teamHubBaseUrl: string,
  documentRuntimeUrl: string,
  agentServiceUrl: string,
): Record<string, ProxyOptions> {
  return {
    // X-Forwarded-For lets TeamHub, which trusts loopback proxies, count failed
    // logins per browser instead of per dev server.
    "/v0": {
      changeOrigin: true,
      target: teamHubBaseUrl,
      ws: true,
      xfwd: true,
    },
    // Computers call the Agent CLI API on the Web origin, as on the
    // production host; without this it would answer with the SPA page.
    "/api/agent/": { changeOrigin: true, target: teamHubBaseUrl, xfwd: true },
    "/internal/v1/agent-run-tokens/exchange": {
      changeOrigin: true,
      target: teamHubBaseUrl,
      xfwd: true,
    },
    // Product v1 APIs (including herdr-core control plane HTTP and binary PTY
    // attach WebSockets) are served by TeamHub on the same origin.
    "/api/v1": {
      changeOrigin: true,
      target: teamHubBaseUrl,
      ws: true,
      xfwd: true,
    },
    // External channel callbacks and inbound webhooks are served by TeamHub.
    "/channels/v1": {
      changeOrigin: true,
      target: teamHubBaseUrl,
      xfwd: true,
    },
    "/hooks/v1": {
      changeOrigin: true,
      target: teamHubBaseUrl,
      xfwd: true,
    },
    // Enterprise OpenAI-compatible inference and L2 Restart-Resume v1 routes.
    "/v1/enterprise": {
      changeOrigin: true,
      target: teamHubBaseUrl,
      xfwd: true,
    },
    "/v1/rooms": {
      changeOrigin: true,
      target: teamHubBaseUrl,
      xfwd: true,
    },
    "/v1/tenants": {
      changeOrigin: true,
      target: teamHubBaseUrl,
      xfwd: true,
    },
    // Offline Local Voice Companion HTTP endpoints are served by TeamHub on
    // the same origin.
    "/v1/voice-companion": {
      changeOrigin: true,
      target: teamHubBaseUrl,
      xfwd: true,
    },
    "/document-collaboration": {
      changeOrigin: true,
      target: documentRuntimeUrl,
      ws: true,
    },
    // The Agent Service serves the Computer release and Runner endpoints.
    "/install/": { changeOrigin: true, target: agentServiceUrl },
    "/v1/runner-gateway": {
      changeOrigin: true,
      target: agentServiceUrl,
      ws: true,
      xfwd: true,
    },
    "/v1/local-mcp-relay": {
      changeOrigin: true,
      target: agentServiceUrl,
      xfwd: true,
    },
    "/v1/context-content": {
      changeOrigin: true,
      target: agentServiceUrl,
      xfwd: true,
    },
  };
}

export function webNoticeAssets(root: string) {
  const notice = readFileSync(join(root, "NOTICE"), "utf8");
  const assets = [{ fileName: "NOTICE", source: notice }];
  // NOTICE covers all products. Only ship these Web licenses when referenced.
  const references = new Set(notice.split(/[\s,`]+/));
  for (const fileName of [
    "third_party/licenses/alma-MIT.txt",
    "third_party/licenses/antv-infographic-MIT.txt",
  ]) {
    if (references.has(fileName)) {
      assets.push({
        fileName,
        source: readFileSync(join(root, fileName), "utf8"),
      });
    }
  }
  return assets;
}

export default defineConfig(({ command, mode }) => {
  const environment = loadEnv(mode, repositoryRoot, "");
  const configuredPort = Number(process.env.PORT ?? environment.PORT ?? 3000);
  const teamhubUrl = environment.TEAMHUB_BASE_URL || "http://127.0.0.1:8080";
  const roomChatReachability = createEntryReachabilityChecker([
    roomChatEntrySuffix,
  ]);
  const roomChatDynamicTargetReachability =
    createDynamicTargetReachabilityChecker(roomChatReachability);
  const roomSurfaceReachability = createEntryReachabilityChecker(
    roomSurfaceEntrySuffixes,
  );
  const roomTaskSidebarReachability = createEntryReachabilityChecker([
    roomTaskSidebarEntrySuffix,
  ]);
  const liveStudioReachability = createEntryReachabilityChecker(
    liveStudioEntrySuffixes,
  );

  return {
    build: {
      chunkSizeWarningLimit: 1_000,
      license: { fileName: "third-party-licenses.md" },
      manifest: command === "build",
      rolldownOptions: {
        output: {
          // Coalesce static initial-entry modules into a cacheable vendor chunk
          // plus the entry chunk, and consolidate non-initial shared code into
          // bounded feature/vendor chunks so HTTP/1.1 clients do not stall on
          // hundreds of < 5 kB micro-chunks. The `$initial` tag on the top
          // groups guarantees lazy-only modules stay deferred.
          codeSplitting: {
            minSize: 16_000,
            groups: [
              {
                minSize: 0,
                name: "vendor",
                priority: 100,
                tags: ["$initial"],
                test: /[\\/]node_modules[\\/]/,
              },
              {
                minSize: 0,
                name: "app-runtime",
                priority: 90,
                tags: ["$initial"],
              },
              // Keep heavy lazy-only third-party ecosystems strictly isolated so
              // lightweight routes like room-chat never download editor,
              // terminal, WebRTC, PDF, emoji, motion, or Office bundles.
              {
                name: "agent-tower-3d-vendor",
                priority: 80,
                test: /[\\/]node_modules[\\/]three[\\/]/,
              },
              {
                name: "mantine-vendor",
                priority: 80,
                test: /[\\/]node_modules[\\/]@mantine[\\/]/,
              },
              {
                name: "blocknote-vendor",
                priority: 80,
                test: /[\\/]node_modules[\\/](@blocknote|@tiptap|prosemirror-|@hocuspocus|yjs|y-indexeddb|y-protocols|lib0)/,
              },
              {
                name: "terminal-vendor",
                priority: 80,
                test: /[\\/]node_modules[\\/]@xterm[\\/]/,
              },
              {
                name: "livekit-vendor",
                priority: 80,
                test: /[\\/]node_modules[\\/]livekit-client[\\/]/,
              },
              {
                name: "pdf-vendor",
                priority: 80,
                test: /[\\/]node_modules[\\/]pdfjs-dist[\\/]/,
              },
              {
                name: "emoji-vendor",
                priority: 80,
                test: /[\\/]node_modules[\\/]@emoji-mart[\\/]/,
              },
              {
                name: "emoji-zh-vendor",
                priority: 80,
                test: /[\\/]node_modules[\\/]emojibase-data[\\/]/,
              },
              {
                name: "motion-vendor",
                priority: 80,
                test: /[\\/]node_modules[\\/](motion|motion-dom|motion-utils)[\\/]/,
              },
              {
                name: "office-vendor",
                priority: 80,
                test: /[\\/]node_modules[\\/](@open-file-viewer|xlsx|@e965[\\/]xlsx|papaparse|jszip)[\\/]/,
              },
              {
                name: "lucide-vendor",
                priority: 80,
                test: /[\\/]node_modules[\\/]lucide-react[\\/]/,
              },
              {
                name: "world-radio-globe-vendor",
                priority: 80,
                test: /[\\/]node_modules[\\/](d3-geo|d3-array|topojson-client|world-atlas)[\\/]/,
              },
              {
                includeDependenciesRecursively: false,
                name: "math-vendor",
                priority: 80,
                test: /[\\/]node_modules[\\/](katex|remark-math|rehype-katex|mdast-util-math|micromark-extension-math|hastscript|hast-util-to-text|hast-util-from-dom|hast-util-from-html-isomorphic|hast-util-parse-selector|web-namespaces)[\\/]/,
              },
              {
                name: "markdown-vendor",
                priority: 75,
                test: /[\\/]node_modules[\\/](react-markdown|remark-|rehype-|micromark|mdast-|hast-|unist-|vfile|property-information|comma-separated-tokens|space-separated-tokens|html-url-attributes|devlop|decode-named-character-reference|character-entities|ccount|escape-string-regexp|markdown-table|longest-streak|trim-lines|estree-|zwitch|stringify-entities|bail|is-plain-obj|trough)/,
              },
              // Consolidate lazy HugeIcons while keeping direct-subpath icons
              // used only by deferred routes (such as the lazy side panel) out
              // of the room-chat static closure.
              {
                includeDependenciesRecursively: false,
                minSize: 0,
                name: (moduleId, ctx) => {
                  const normalized = normalizeModuleId(moduleId);
                  if (!normalized.includes("/node_modules/@hugeicons/")) {
                    return null;
                  }
                  const info = ctx.getModuleInfo(moduleId);
                  const directImporters = (info?.importers ?? []).filter(
                    (importer) =>
                      !normalizeModuleId(importer).endsWith(
                        "/node_modules/@hugeicons/core-free-icons/dist/esm/index.js",
                      ),
                  );
                  const inRoomChat =
                    directImporters.length > 0
                      ? directImporters.some((importer) =>
                          roomChatReachability.isInClosure(importer, ctx),
                        )
                      : roomChatReachability.isInClosure(moduleId, ctx);
                  return inRoomChat ? "room-chat-icons" : "icons";
                },
                priority: 74,
              },
              // Exact static-closure groups for room-chat: consolidates all 160+
              // shared micro-chunks imported by room-chat into a handful of
              // cacheable chunks without absorbing any non-chat page code.
              {
                includeDependenciesRecursively: false,
                minSize: 0,
                name: (moduleId, ctx) =>
                  /\.messages\.ts$/.test(moduleId) &&
                  roomChatReachability.isInClosure(moduleId, ctx)
                    ? "room-chat-messages"
                    : null,
                priority: 73,
              },
              {
                minSize: 0,
                name: (moduleId, ctx) =>
                  /[\\/]node_modules[\\/]/.test(moduleId) &&
                  roomChatReachability.isInClosure(moduleId, ctx)
                    ? "room-chat-vendor"
                    : null,
                priority: 72,
              },
              // Coalesce room-chat UI primitives together with lightweight
              // modules shared between Live Studio and Room Chat in ONE single
              // chunk so Live Studio never pulls room-chat-core/rooms/deps or
              // markdown-vendor while Room Chat stays under its Brotli budget.
              {
                includeDependenciesRecursively: false,
                minSize: 0,
                name: (moduleId, ctx) => {
                  if (!roomChatReachability.isInClosure(moduleId, ctx)) {
                    return null;
                  }
                  if (
                    /[\\/]src[\\/](components[\\/]ui|lib|i18n|features[\\/]teamhub)[\\/]/.test(
                      moduleId,
                    )
                  ) {
                    return "room-chat-ui";
                  }
                  const normalized = normalizeModuleId(moduleId);
                  if (
                    normalized.includes("/packages/") &&
                    !normalized.includes("/packages/document-files/")
                  ) {
                    return "room-chat-ui";
                  }
                  if (
                    normalized.includes("/src/") &&
                    !normalized.endsWith(roomChatEntrySuffix) &&
                    !normalized.includes("/src/features/rooms/chat/") &&
                    !/\.messages\.ts$/.test(normalized) &&
                    liveStudioReachability.isInClosure(moduleId, ctx)
                  ) {
                    return "room-chat-ui";
                  }
                  return null;
                },
                priority: 71,
              },
              {
                minSize: 0,
                name: (moduleId, ctx) => {
                  const normalized = normalizeModuleId(moduleId);
                  if (normalized.endsWith(roomChatEntrySuffix)) return null;
                  if (
                    normalized.includes("/src/features/rooms/chat/") ||
                    !roomChatReachability.isInClosure(moduleId, ctx)
                  ) {
                    return null;
                  }
                  return "room-chat-rooms";
                },
                priority: 70,
              },
              {
                minSize: 0,
                name: (moduleId, ctx) => {
                  const normalized = normalizeModuleId(moduleId);
                  if (normalized.endsWith(roomChatEntrySuffix)) return null;
                  if (!roomChatReachability.isInClosure(moduleId, ctx)) {
                    return null;
                  }
                  return "room-chat-core";
                },
                priority: 69,
              },
              // Extract lightweight modules shared between Live Studio and
              // room-shell/room-surface (excluding room-chat) so Live Studio
              // never pulls the 573 kB room-surface-core bundle.
              {
                includeDependenciesRecursively: false,
                minSize: 0,
                name: (moduleId, ctx) => {
                  const normalized = normalizeModuleId(moduleId);
                  if (
                    !normalized.includes("/src/") ||
                    /\.messages\.ts$/.test(normalized) ||
                    roomSurfaceEntrySuffixes.some((suffix) =>
                      normalized.endsWith(suffix),
                    )
                  ) {
                    return null;
                  }
                  if (
                    !liveStudioReachability.isInClosure(moduleId, ctx) ||
                    !roomSurfaceReachability.isInClosure(moduleId, ctx) ||
                    roomChatReachability.isInClosure(moduleId, ctx) ||
                    roomChatDynamicTargetReachability.isInClosure(moduleId, ctx)
                  ) {
                    return null;
                  }
                  return "studio-surface-shared";
                },
                priority: 67,
              },
              // Consolidate lazy room-shell/room-surface modules into one
              // cacheable chunk so cold Room startup and immediate sidebar
              // opens over HTTP/1.1 never stall behind dozens of unbundled
              // micro-chunks, while keeping Room Chat and its dynamic-import
              // targets untouched and strictly acyclic.
              {
                includeDependenciesRecursively: false,
                minSize: 0,
                name: (moduleId, ctx) => {
                  const normalized = normalizeModuleId(moduleId);
                  if (
                    roomSurfaceEntrySuffixes.some((suffix) =>
                      normalized.endsWith(suffix),
                    )
                  ) {
                    return null;
                  }
                  if (
                    !roomSurfaceReachability.isInClosure(moduleId, ctx) ||
                    roomChatReachability.isInClosure(moduleId, ctx) ||
                    roomChatDynamicTargetReachability.isInClosure(moduleId, ctx)
                  ) {
                    return null;
                  }
                  return "room-surface-core";
                },
                priority: 66,
              },
              // Consolidate lazy room-task-sidebar-only modules into one
              // cacheable chunk so opening the sidebar over HTTP/1.1 avoids
              // queueing dozens of unbundled micro-chunks, while excluding
              // Room Chat, Room surface, and Room Chat dynamic-import targets
              // so Room Chat static JS and preload lists stay untouched and acyclic.
              {
                includeDependenciesRecursively: false,
                minSize: 0,
                name: (moduleId, ctx) => {
                  const normalized = normalizeModuleId(moduleId);
                  if (normalized.endsWith(roomTaskSidebarEntrySuffix)) {
                    return null;
                  }
                  if (
                    !roomTaskSidebarReachability.isInClosure(moduleId, ctx) ||
                    roomChatReachability.isInClosure(moduleId, ctx) ||
                    roomSurfaceReachability.isInClosure(moduleId, ctx) ||
                    roomChatDynamicTargetReachability.isInClosure(moduleId, ctx)
                  ) {
                    return null;
                  }
                  return "room-task-sidebar-core";
                },
                priority: 65,
              },
              // Consolidate remaining non-chat shared dictionaries, vendor
              // utilities, UI primitives, and per-feature shared modules.
              {
                entriesAware: true,
                entriesAwareMergeThreshold: 24_000,
                includeDependenciesRecursively: false,
                minShareCount: 2,
                name: "messages",
                priority: 60,
                test: /\.messages\.ts$/,
              },
              {
                includeDependenciesRecursively: false,
                minShareCount: 2,
                minSize: 0,
                name: "document-model",
                priority: 57,
                test: /[\\/]packages[\\/]document-model[\\/]/,
              },
              {
                includeDependenciesRecursively: false,
                minShareCount: 2,
                minSize: 0,
                name: "workspace-shared",
                priority: 56,
                test: /[\\/]packages[\\/](?!document-model[\\/])/,
              },
              {
                minShareCount: 2,
                name: "shared-vendor",
                priority: 55,
                test: /[\\/]node_modules[\\/]/,
              },
              // Keep lazy-feature splitting under Rolldown's native acyclic
              // chunker (manual `feature-*-shared` merging created circular
              // static chunk graphs and top-level TDZ crashes).
              {
                entriesAware: true,
                includeDependenciesRecursively: false,
                minShareCount: 2,
                name: "shared-ui",
                priority: 50,
                test: /[\\/]src[\\/](components[\\/]ui|lib|i18n|features[\\/]teamhub)[\\/]/,
              },
            ],
          },
        },
      },
    },
    envDir: repositoryRoot,
    optimizeDeps: {
      include: [
        "@blocknote/core",
        "@blocknote/core/comments",
        "@blocknote/core/extensions",
        "@blocknote/core/yjs",
        "@blocknote/mantine",
        "@blocknote/react",
        "@hocuspocus/provider",
        // The planner's ICS worker starts on demand. Discovering these then
        // would reload the dev page and discard the user's draft.
        "@js-temporal/polyfill",
        "ical.js",
        "yjs",
      ],
    },
    plugins: [
      react(),
      {
        name: "web-licenses",
        apply: "build",
        generateBundle() {
          for (const asset of webNoticeAssets(repositoryRoot)) {
            this.emitFile({ type: "asset", ...asset });
          }
          for (const fileName of [
            "third_party/licenses/OFL-1.1.txt",
            "third_party/licenses/nerd-fonts-MIT.txt",
            "third_party/licenses/powerline-symbols.txt",
            "third_party/licenses/powerline-extra.txt",
          ]) {
            this.emitFile({
              type: "asset",
              fileName,
              source: readFileSync(
                new URL("../../" + fileName, import.meta.url),
                "utf8",
              ),
            });
          }
        },
      },
      {
        ...hugeiconsPerIconImports(),
        apply: "build",
      },
      {
        name: "commute-editor-url",
        apply: "build",
        transformIndexHtml(_html, { bundle }) {
          // The floating editor owns its retries. Point it at this build's
          // exact chunk without preloading it or guessing a content hash.
          const editor = Object.values(bundle ?? {}).find(
            (chunk) =>
              chunk.type === "chunk" &&
              chunk.facadeModuleId?.endsWith(
                "/pinned-widgets/tear-off-card.tsx",
              ),
          );
          if (!editor) return;
          return [
            {
              tag: "meta",
              attrs: {
                name: "linger-commute-editor",
                content: editor.fileName,
              },
            },
          ];
        },
      },
      {
        buildStart() {
          roomChatReachability.reset();
          roomChatDynamicTargetReachability.reset();
          roomSurfaceReachability.reset();
          roomTaskSidebarReachability.reset();
          liveStudioReachability.reset();
        },
        name: "reset-code-splitting-cache",
      },
      developmentHealthPlugin(teamhubUrl),
      panelUrlPreviewPlugin(),
    ],
    resolve: {
      alias: {
        "@": fileURLToPath(new URL("./src", import.meta.url)),
      },
      dedupe: ["react", "react-dom"],
    },
    root: appRoot,
    server: {
      allowedHosts: resolveAllowedDevHosts(environment.WEB_ALLOWED_DEV_HOSTS),
      headers:
        mode === "development" ? { "Cache-Control": "no-cache" } : undefined,
      // Sandboxed Office modules use an opaque origin, including shared Vite imports.
      cors: true,
      host: "127.0.0.1",
      port: Number.isInteger(configuredPort) ? configuredPort : 3000,
      proxy: resolveDevelopmentProxy(
        teamhubUrl,
        environment.TEAMHUB_DOCUMENT_RUNTIME_URL || "http://127.0.0.1:4321",
        environment.TEAMHUB_NODE_SERVICES_URL || "http://127.0.0.1:4319",
      ),
      strictPort: true,
    },
    worker: {
      format: "es",
      plugins: () => {
        let officeFormat: string | undefined;
        return [
          oneWorkerBuildAtATime(),
          {
            name: "office-preview-single-bundle",
            options(options) {
              const inputs =
                typeof options.input === "string"
                  ? [options.input]
                  : Object.values(options.input ?? {});
              officeFormat =
                inputs.length === 1
                  ? /^(.+)\/src\/features\/rooms\/files\/office-preview-frame-(docx?|pptx?|sheet)\.ts$/.exec(
                      inputs[0] ?? "",
                    )?.[2]
                  : undefined;
            },
            transform(code, id) {
              if (
                !officeFormat ||
                !id.endsWith(
                  "/node_modules/@open-file-viewer/core/dist/index.js",
                )
              )
                return;
              // core 0.1.36 exposes one Office plugin, not per-format exports.
              // Preflight already enforces the declared format. Prune only its
              // unused parser imports; retain the viewer, layout and fallbacks.
              const parsers: Record<string, string[]> = {
                "@aiden0z/pptx-renderer": ["pptx"],
                mammoth: ["docx"],
                xlsx: ["sheet", "ppt"], // Legacy PPT uses its CFB reader.
                "emf-converter": ["ppt"],
                "pdfjs-dist": [], // officePlugin() has no PDF conversion callback.
              };
              for (const [parser, formats] of Object.entries(parsers)) {
                const expression = `import(${JSON.stringify(parser)})`;
                if (!code.includes(expression))
                  this.error(`Office parser import changed: ${parser}`);
                if (!formats.includes(officeFormat)) {
                  code = code.replaceAll(
                    expression,
                    `Promise.reject(new Error("Parser unavailable for this Office format"))`,
                  );
                }
              }
              const docxImport = 'import * as docxPreview from "docx-preview";';
              if (!code.includes(docxImport))
                this.error("Office DOCX parser import changed");
              if (officeFormat !== "docx") {
                code = code.replace(
                  docxImport,
                  'const docxPreview = { renderAsync() { throw new Error("DOCX parser unavailable for this Office format"); } };',
                );
              }
              return { code, map: null };
            },
            outputOptions(options) {
              // The parent caches this code for a nonce-protected srcdoc script.
              // That script cannot fetch late imports from its opaque origin.
              if (officeFormat) return { ...options, codeSplitting: false };
            },
          },
        ];
      },
    },
  };
});

// Vite bundles every `?worker` import at once, each in its own Rolldown build.
// The five Office preview frames each inline the viewer and its parsers, so
// together they took about 2.5 GB more than the app itself. One at a time keeps
// the peak near a single build's.
let workerBuilds: Promise<void> = Promise.resolve();

export function oneWorkerBuildAtATime(): Plugin {
  let release: (() => void) | undefined;
  const done = () => {
    release?.();
    release = undefined;
  };
  return {
    name: "one-worker-build-at-a-time",
    async buildStart() {
      const previous = workerBuilds;
      workerBuilds = new Promise((resolve) => {
        release = resolve;
      });
      await previous;
    },
    // A failed build may never reach closeBundle.
    buildEnd(error) {
      if (error) done();
    },
    closeBundle: done,
  };
}

export function developmentHealthPlugin(teamHubBaseUrl?: string): Plugin {
  return {
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const pathname = new URL(request.url ?? "/", "http://localhost")
          .pathname;
        if (request.method !== "GET" && request.method !== "HEAD") {
          next();
          return;
        }
        if (pathname === "/healthz") {
          const body = JSON.stringify({
            ok: true,
            service: "linger-web-dev",
          });

          response.statusCode = 200;
          response.setHeader("cache-control", "no-store");
          response.setHeader("content-type", "application/json; charset=utf-8");
          response.end(request.method === "HEAD" ? undefined : body);
          return;
        }
        if (pathname !== "/readyz") {
          next();
          return;
        }

        const reply = (
          statusCode: number,
          payload: Record<string, unknown>,
        ) => {
          if (response.destroyed || response.writableEnded) return;
          response.statusCode = statusCode;
          response.setHeader("cache-control", "no-store");
          response.setHeader("content-type", "application/json; charset=utf-8");
          response.end(
            request.method === "HEAD" ? undefined : JSON.stringify(payload),
          );
        };

        if (!teamHubBaseUrl) {
          reply(200, { ok: true, service: "linger-web-dev" });
          return;
        }

        void probeTeamHubHealth(teamHubBaseUrl, response, {
          service: "linger-web-dev",
        }).then((result) => {
          reply(result.statusCode, result.body);
        });
      });
    },
    name: "linger-development-health",
  };
}
