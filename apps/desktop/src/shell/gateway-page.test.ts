import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import {
  composeProject,
  instanceRoot,
} from "@linger/local-installation/instance";
import {
  atomicPrivate,
  privateDirectory,
} from "@linger/local-installation/private-files";
import { describe, expect, it, vi } from "vitest";

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { LANGUAGES } from "../i18n/language.js";
import {
  localizePage,
  resolvePageMessages,
  type ResolvedPageMessages,
} from "../i18n/page.js";
import { ConfigStore } from "../main/config.js";
import { registerGatewayModeIpcHandlers } from "../main/desktop-ipc-gateway-mode.js";
import { registerResourceManagerIpcHandlers } from "../main/desktop-ipc-resource-manager.js";
import { GatewayModeController } from "../main/gateway-mode-controller.js";
import { EventBus, type ModuleContext } from "../main/modules.js";
import type { LingerGatewayConsoleApi } from "../preload/gateway.js";
import { ResourceManagerBridge } from "../main/resource-manager.js";
import { IPC } from "../shared/api.js";
import { UnifiedGatewayBridge } from "../main/unified-gateway.js";
import { gatewayMessages } from "./gateway.messages.js";

const shellDir = import.meta.dirname;
const gatewayHtml = readFileSync(path.join(shellDir, "gateway.html"), "utf8");
const messagesHtml = readFileSync(path.join(shellDir, "messages.html"), "utf8");

async function writePrivateTestInstance(home: string): Promise<string> {
  const instRoot = instanceRoot({ name: "desktop", home });
  await privateDirectory(instRoot);
  await privateDirectory(path.join(instRoot, "native", "processes"));
  await atomicPrivate(
    path.join(instRoot, "instance.json"),
    JSON.stringify({
      schemaVersion: 1,
      name: "desktop",
      mode: "source-native",
      root: instRoot,
      project: composeProject(instRoot, "desktop"),
      origin: "http://localhost:3000",
      port: 3000,
      releaseDir: "/source",
      computerConfig: path.join(instRoot, "computer", "config.json"),
      computerExecutable: "linger-computer",
    }),
  );
  await atomicPrivate(path.join(instRoot, "native.env"), "");
  return instRoot;
}

interface FakeElement {
  id: string;
  tagName: string;
  className: string;
  textContent: string;
  value: string;
  disabled: boolean;
  isConnected: boolean;
  parentElement: FakeElement | null;
  role: string;
  dataset: Record<string, string>;
  style: Record<string, string>;
  children: FakeElement[];
  attrs: Map<string, string>;
  listeners: Map<string, Array<(e?: unknown) => unknown>>;
  classList: {
    add: (...names: string[]) => void;
    remove: (...names: string[]) => void;
    toggle: (name: string, force?: boolean) => boolean;
    contains: (name: string) => boolean;
  };
  setAttribute: (name: string, value: string) => void;
  getAttribute: (name: string) => string | null;
  removeAttribute: (name: string) => void;
  focus: () => void;
  appendChild: (child: FakeElement) => FakeElement;
  append: (...nodes: Array<FakeElement | string>) => void;
  replaceChildren: (...nodes: FakeElement[]) => void;
  addEventListener: (event: string, fn: (e?: unknown) => unknown) => void;
  dispatch: (event: string, payload?: unknown) => Promise<void>;
}

function setSubtreeConnected(node: FakeElement, connected: boolean): void {
  node.isConnected = connected;
  for (const child of node.children) {
    setSubtreeConnected(child, connected);
  }
}

function createFakeElement(
  tagName: string,
  id = "",
  onFocus?: (el: FakeElement) => void,
  connected = false,
): FakeElement {
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  const listeners = new Map<string, Array<(e?: unknown) => unknown>>();
  const el: FakeElement = {
    id,
    tagName: tagName.toUpperCase(),
    get className() {
      return [...classes].join(" ");
    },
    set className(val: string) {
      classes.clear();
      for (const part of String(val).split(/\s+/).filter(Boolean)) {
        classes.add(part);
      }
    },
    textContent: "",
    value: "",
    disabled: false,
    isConnected: connected,
    parentElement: null,
    role: "",
    dataset: {},
    style: {},
    children: [],
    attrs,
    listeners,
    classList: {
      add: (...names) => {
        for (const n of names) classes.add(n);
      },
      remove: (...names) => {
        for (const n of names) classes.delete(n);
      },
      toggle: (name, force) => {
        const next = force !== undefined ? force : !classes.has(name);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
      contains: (name) => classes.has(name),
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    getAttribute(name) {
      return attrs.get(name) ?? null;
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    focus() {
      if (!this.disabled && this.isConnected) {
        onFocus?.(this);
      }
    },
    appendChild(child) {
      if (child.parentElement) {
        const idx = child.parentElement.children.indexOf(child);
        if (idx >= 0) child.parentElement.children.splice(idx, 1);
      }
      child.parentElement = this;
      this.children.push(child);
      setSubtreeConnected(child, this.isConnected);
      return child;
    },
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === "string") {
          this.textContent += n;
        } else {
          this.appendChild(n);
        }
      }
    },
    replaceChildren(...nodes) {
      for (const prev of this.children) {
        prev.parentElement = null;
        setSubtreeConnected(prev, false);
      }
      this.children.length = 0;
      for (const n of nodes) {
        this.appendChild(n);
      }
    },
    addEventListener(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    async dispatch(event, payload) {
      for (const fn of listeners.get(event) ?? []) {
        await fn(payload);
      }
    },
  };
  return el;
}

function collectText(el: FakeElement): string {
  return [el.textContent, ...el.children.map(collectText)]
    .filter(Boolean)
    .join(" ");
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function mountGatewayConsoleScript(options: {
  language?: "en" | "zh-CN";
  waitForBootstrap?: boolean;
  gatewayModeState?: Record<string, unknown>;
  gatewayModeGetState?: () => Promise<unknown>;
  networkSnapshot?: () => Promise<unknown[]>;
  resourcesSnapshot?: () => Promise<unknown>;
  exitGateway?: () => Promise<unknown>;
  upgradeStandaloneToFull?: () => Promise<unknown>;
  catalogSnapshot?: () => Promise<unknown>;
  downloadModel?: (modelId: string) => Promise<unknown>;
  cancelModelDownload?: (modelId: string) => Promise<unknown>;
  removeModel?: (modelId: string) => Promise<unknown>;
  powerAwakeState?: Record<string, unknown>;
  powerAwakeSetTemporaryPause?: (paused: boolean) => Promise<unknown>;
  unifiedGatewayOverrides?: Partial<{
    getStatus: () => Promise<unknown>;
    listModels: () => Promise<unknown>;
    getMetrics: () => Promise<unknown>;
    start: () => Promise<unknown>;
    stop: () => Promise<unknown>;
    updateConfig: (patch: unknown) => Promise<unknown>;
    getSecret: () => Promise<unknown>;
    rotateKey: () => Promise<unknown>;
  }>;
  airgapGetState?: () => Promise<unknown>;
  airgapSetEnabled?: (enabled: boolean, source?: string) => Promise<unknown>;
  settingsGet?: () => Promise<unknown>;
  clipboardWriteText?: ((text: string) => Promise<boolean>) | null;
}) {
  const lang = options.language ?? "en";
  const localizedHtml = localizePage(
    gatewayHtml,
    messagesHtml,
    gatewayMessages,
    lang,
  );
  const scriptMatches = [
    ...localizedHtml.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g),
  ];
  const byId = new Map<string, FakeElement>();
  let activeElement: FakeElement | null = null;
  const setActiveElement = (el: FakeElement) => {
    activeElement = el;
  };
  const getOrCreate = (id: string): FakeElement => {
    let el = byId.get(id);
    if (!el) {
      el = createFakeElement("div", id, setActiveElement, true);
      byId.set(id, el);
    }
    return el;
  };
  for (const m of localizedHtml.matchAll(/\bid="([^"]+)"/g)) {
    if (m[1]) getOrCreate(m[1]);
  }
  for (const hiddenId of [
    "docs-modal",
    "reset-key-modal",
    "upgrade-full-modal",
    "remove-model-modal",
    "toast",
  ]) {
    getOrCreate(hiddenId).classList.add("hidden");
  }
  const executableScripts: string[] = [];
  for (const match of scriptMatches) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    if (/type\s*=\s*["']application\/json["']/i.test(attrs)) {
      const idMatch = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i);
      if (idMatch?.[1]) {
        getOrCreate(idMatch[1]).textContent = body;
      }
      continue;
    }
    if (body.trim()) executableScripts.push(body);
  }
  const navItems: FakeElement[] = [
    "gateway",
    "models",
    "network",
    "resources",
    "settings",
  ].map((tab) => {
    const btn = createFakeElement(
      "button",
      `nav-${tab}`,
      setActiveElement,
      true,
    );
    btn.classList.add("nav-item");
    btn.setAttribute("data-tab", tab);
    return btn;
  });
  const sectionPanels: FakeElement[] = [
    "gateway",
    "models",
    "network",
    "resources",
    "settings",
  ].map((tab) => {
    const panel = getOrCreate(`panel-${tab}`);
    panel.classList.add("section-panel");
    if (tab === "gateway") panel.classList.add("active");
    return panel;
  });
  const powerAwakeModeButtons: FakeElement[] = [
    "prevent-app-suspension",
    "prevent-display-sleep",
    "off",
  ].map((mode) => {
    const btn = createFakeElement(
      "button",
      `power-awake-mode-${mode}`,
      setActiveElement,
      true,
    );
    btn.classList.add("seg-btn");
    btn.setAttribute("role", "radio");
    btn.setAttribute("data-power-awake-mode", mode);
    return btn;
  });
  const presetButtons: FakeElement[] = [
    "claude-code",
    "codex",
    "cursor",
    "sdk",
    "curl",
  ].map((preset) => {
    const btn = createFakeElement(
      "button",
      `docs-preset-${preset}`,
      setActiveElement,
      true,
    );
    btn.classList.add("seg-btn");
    btn.setAttribute("data-preset", preset);
    return btn;
  });
  const documentElement = createFakeElement("html", "", setActiveElement, true);
  const bodyElement = createFakeElement("body", "", setActiveElement, true);
  const documentListeners = new Map<string, Array<(e?: unknown) => unknown>>();
  const document = {
    documentElement,
    body: bodyElement,
    visibilityState: "visible",
    get activeElement() {
      return activeElement;
    },
    set activeElement(el: FakeElement | null) {
      activeElement = el;
    },
    addEventListener: (event: string, fn: (e?: unknown) => unknown) => {
      const list = documentListeners.get(event) ?? [];
      list.push(fn);
      documentListeners.set(event, list);
    },
    getElementById: (id: string) => getOrCreate(id),
    querySelector: (selector: string) => {
      if (selector === '[data-power-awake-mode][aria-checked="true"]') {
        return (
          powerAwakeModeButtons.find(
            (b) => b.getAttribute("aria-checked") === "true",
          ) ?? null
        );
      }
      if (selector === "[data-power-awake-mode]") {
        return powerAwakeModeButtons[0] ?? null;
      }
      return null;
    },
    querySelectorAll: (selector: string) => {
      if (selector === ".nav-item") return navItems;
      if (selector === ".section-panel") return sectionPanels;
      if (selector === "[data-power-awake-mode]") return powerAwakeModeButtons;
      if (selector === "[data-preset]") return presetButtons;
      return [];
    },
    createElement: (tag: string) =>
      createFakeElement(tag, "", setActiveElement),
  };

  let onGatewayModeStateListener:
    | ((next: Record<string, unknown>) => void)
    | undefined;
  let onLanguageChangedListener:
    | ((payload: ResolvedPageMessages) => void)
    | undefined;
  const api = {
    gatewayMode: {
      getState: vi.fn(
        options.gatewayModeGetState ??
          (async () => ({
            appMode: "gateway",
            phase: "gateway",
            stoppedServicesCount: 6,
            stoppedServices: [
              "postgres",
              "teamhub",
              "node-services",
              "web",
              "livekit",
              "rustxng",
            ],
            estimatedSavedBytes: 720 * 1024 * 1024,
            updatedAt: "2026-12-21T00:00:00Z",
            ...options.gatewayModeState,
          })),
      ),
      exit: vi.fn(
        options.exitGateway ??
          (async () => ({
            ok: true,
            state: { appMode: "full", phase: "full" },
          })),
      ),
      upgradeStandaloneToFull: vi.fn(
        options.upgradeStandaloneToFull ??
          (async () => ({
            ok: true,
            state: { appMode: "gateway", phase: "gateway" },
          })),
      ),
      onState: vi.fn((cb: (next: Record<string, unknown>) => void) => {
        onGatewayModeStateListener = cb;
        return () => {};
      }),
    },
    unifiedGateway: {
      getStatus: vi.fn(
        options.unifiedGatewayOverrides?.getStatus ??
          (async () => ({
            daemonReachable: true,
            running: true,
            enabled: true,
            port: 23333,
            boundPort: 23333,
            baseUrl: "http://127.0.0.1:23333/v1",
            endpoints: {
              base: "http://127.0.0.1:23333/v1",
              openaiChat: "http://127.0.0.1:23333/v1/chat/completions",
              openaiResponses: "http://127.0.0.1:23333/v1/responses",
              anthropicMessages: "http://127.0.0.1:23333/v1/messages",
              openaiEmbeddings: "http://127.0.0.1:23333/v1/embeddings",
              audioTranscriptions:
                "http://127.0.0.1:23333/v1/audio/transcriptions",
              audioSpeech: "http://127.0.0.1:23333/v1/audio/speech",
              models: "http://127.0.0.1:23333/v1/models",
            },
            lanEnabled: false,
            lanEffective: false,
            lanAddresses: [],
            lanBaseUrls: [],
            airgapEnabled: false,
            airgapLanSuspended: false,
            allowUnauthenticatedLocalhost: false,
            authRequiredEffective: true,
            autoLoadIdle: true,
            idleUnloadTtlSec: 0,
            activeRequests: 0,
            hasApiKey: true,
            maskedApiKey: "sk-lx-****1234",
            modelCount: 0,
            exposedModelCount: 0,
            loadedModelCount: 0,
            modelExposure: {},
          })),
      ),
      listModels: vi.fn(
        options.unifiedGatewayOverrides?.listModels ?? (async () => []),
      ),
      getMetrics: vi.fn(
        options.unifiedGatewayOverrides?.getMetrics ??
          (async () => ({
            totalRequests: 0,
            errorRequests: 0,
            blockedRequests: 0,
            activeRequests: 0,
            totalPromptTokens: 0,
            totalCompletionTokens: 0,
            recent: [],
          })),
      ),
      start: vi.fn(options.unifiedGatewayOverrides?.start),
      stop: vi.fn(options.unifiedGatewayOverrides?.stop),
      updateConfig: vi.fn(options.unifiedGatewayOverrides?.updateConfig),
      getSecret: vi.fn(options.unifiedGatewayOverrides?.getSecret),
      rotateKey: vi.fn(options.unifiedGatewayOverrides?.rotateKey),
      loadModel: vi.fn(),
      unloadModel: vi.fn(),
      ...(options.catalogSnapshot
        ? { getCatalog: vi.fn(options.catalogSnapshot) }
        : {}),
      ...(options.downloadModel
        ? { downloadModel: vi.fn(options.downloadModel) }
        : {}),
      ...(options.cancelModelDownload
        ? { cancelModelDownload: vi.fn(options.cancelModelDownload) }
        : {}),
      ...(options.removeModel
        ? { removeModel: vi.fn(options.removeModel) }
        : {}),
    },
    networkActivity: {
      getSnapshot: vi.fn(options.networkSnapshot ?? (async () => [])),
      clear: vi.fn(async () => undefined),
    },
    resources: {
      getSnapshot: vi.fn(
        options.resourcesSnapshot ??
          (async () => ({
            host: {
              ramUsedBytes: 8 * 1024 ** 3,
              ramTotalBytes: 32 * 1024 ** 3,
              loadAvg: [1.25],
              cpuCores: 10,
              memoryPressure: "normal",
            },
            summary: {
              totalLingerXMemoryBytes: 350 * 1024 ** 2,
              totalProcessCount: 5,
            },
            coreServices: [
              { id: "postgres", running: false, memoryBytes: 0 },
              { id: "teamhub", running: false, memoryBytes: 0 },
              { id: "node-services", running: false, memoryBytes: 0 },
              { id: "web", running: false, memoryBytes: 0 },
              { id: "livekit", running: false, memoryBytes: 0 },
              { id: "rustxng", running: false, memoryBytes: 0 },
            ],
            processes: [],
          })),
      ),
      exportDiagnostics: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true,
      })),
    },
    airgap: {
      getState: vi.fn(
        options.airgapGetState ??
          (async () => ({ enabled: false, blockedCount: 0 })),
      ),
      setEnabled: vi.fn(
        options.airgapSetEnabled ??
          (async (enabled: boolean) => ({
            enabled,
            blockedCount: 0,
          })),
      ),
      onState: vi.fn(() => () => {}),
    },
    settings: {
      get: vi.fn(
        options.settingsGet ??
          (async () => ({
            theme: "system",
            language: lang,
            autoStartGateway: true,
            idleUnloadTtlSec: 0,
            airgapEnabled: false,
            airgapBlockedCount: 0,
            appVersion: "1.0.0",
            platform: "darwin",
          })),
      ),
      update: vi.fn(),
      saveDiagnostics: vi.fn(),
      onLanguageChanged: vi.fn(
        (cb: (payload: ResolvedPageMessages) => void) => {
          onLanguageChangedListener = cb;
          return () => {
            onLanguageChangedListener = undefined;
          };
        },
      ),
    },
    ...(options.clipboardWriteText === null
      ? {}
      : {
          clipboard: {
            writeText: vi.fn(options.clipboardWriteText ?? (async () => true)),
          },
        }),
    ...(options.powerAwakeState
      ? (() => {
          let navListener:
            | ((target: { tab: string; focusSection?: string }) => void)
            | undefined;
          let stateListener: ((s: Record<string, unknown>) => void) | undefined;
          let current = { ...options.powerAwakeState };
          return {
            powerAwake: {
              getState: vi.fn(async () => current),
              update: vi.fn(async (patch: Record<string, unknown>) => {
                current = { ...current, ...patch };
                return current;
              }),
              setTemporaryPause: vi.fn(
                options.powerAwakeSetTemporaryPause ??
                  (async (paused: boolean) => {
                    current = {
                      ...current,
                      temporarilyPaused: paused,
                      effectiveState: paused ? "paused_manual" : "blocking",
                      blocking: !paused,
                    };
                    return current;
                  }),
              ),
              onState: vi.fn((cb: (s: Record<string, unknown>) => void) => {
                stateListener = cb;
                return () => {
                  stateListener = undefined;
                };
              }),
              onNavigate: vi.fn(
                (
                  cb: (target: { tab: string; focusSection?: string }) => void,
                ) => {
                  navListener = cb;
                  return () => {
                    navListener = undefined;
                  };
                },
              ),
              __triggerNavigate: (target: {
                tab: string;
                focusSection?: string;
              }) => navListener?.(target),
              __pushState: (next: Record<string, unknown>) => {
                current = next;
                stateListener?.(next);
              },
            },
          };
        })()
      : {}),
  };

  const bootstrapPending = new Set<Promise<unknown>>();
  let trackingBootstrap = options.waitForBootstrap === true;
  const wrapBootstrap = (source: Record<string, unknown>) => {
    const tracked: Record<string, unknown> = {};
    for (const [section, methods] of Object.entries(source)) {
      if (!methods || typeof methods !== "object") {
        tracked[section] = methods;
        continue;
      }
      const wrappedSection: Record<string, unknown> = { ...methods };
      for (const [name, value] of Object.entries(wrappedSection)) {
        if (typeof value !== "function" || name.startsWith("on")) continue;
        wrappedSection[name] = (...args: unknown[]) => {
          if (!trackingBootstrap) return value(...args);
          let pending: Promise<unknown>;
          try {
            pending = Promise.resolve(value(...args));
          } catch (error) {
            return Promise.reject(error);
          }
          bootstrapPending.add(pending);
          const cleanup = () => {
            bootstrapPending.delete(pending);
          };
          pending.then(cleanup, cleanup);
          return pending;
        };
      }
      tracked[section] = wrappedSection;
    }
    return tracked;
  };

  const sandboxWindow: Record<string, unknown> = {
    lingerGatewayConsole: options.waitForBootstrap ? wrapBootstrap(api) : api,
  };
  const intervalCallbacks = new Map<number, () => unknown>();
  let nextIntervalId = 1;
  const context = vm.createContext({
    window: sandboxWindow,
    document,
    console,
    setTimeout,
    clearTimeout,
    setInterval: (fn: () => unknown) => {
      const id = nextIntervalId++;
      intervalCallbacks.set(id, fn);
      return id;
    },
    clearInterval: (id: number) => {
      intervalCallbacks.delete(id);
    },
    JSON,
    Map,
    Set,
    WeakSet,
    Array,
    Number,
    String,
    Boolean,
    Promise,
    Date,
    Error,
  });
  for (const script of executableScripts) {
    vm.runInContext(script, context);
  }
  if (options.waitForBootstrap) {
    await flushMicrotasks();
    while (bootstrapPending.size > 0) {
      await Promise.allSettled([...bootstrapPending]);
      await flushMicrotasks();
    }
    trackingBootstrap = false;
  } else {
    // Allow async bootstrap() promises to settle.
    await new Promise((r) => setTimeout(r, 20));
  }
  return {
    byId,
    document,
    presetButtons,
    navItems: new Map(navItems.map((el) => [el.getAttribute("data-tab")!, el])),
    powerAwakeModeButtons,
    api,
    dispatchDocumentEvent: async (event: string, payload?: unknown) => {
      for (const fn of documentListeners.get(event) ?? []) {
        await fn(payload);
      }
    },
    triggerPollTick: async () => {
      for (const cb of [...intervalCallbacks.values()]) {
        cb();
      }
      await new Promise((r) => setTimeout(r, 20));
    },
    emitGatewayModeState: (next: Record<string, unknown>) =>
      onGatewayModeStateListener?.(next),
    emitLanguageChanged: (next: "en" | "zh-CN") =>
      onLanguageChangedListener?.(resolvePageMessages(gatewayMessages, next)),
  };
}

describe("Gateway Console shell page (app://shell/gateway.html)", () => {
  it("waits for each mode before accepting actions and keeps a newer controller update", async () => {
    let resolveMode!: (value: unknown) => void;
    let resolveAirgap!: (value: unknown) => void;
    const mode = new Promise((resolve) => {
      resolveMode = resolve;
    });
    const airgap = new Promise((resolve) => {
      resolveAirgap = resolve;
    });
    const mounted = await mountGatewayConsoleScript({
      gatewayModeGetState: () => mode,
      airgapGetState: () => airgap,
    });
    const exit = mounted.byId.get("btn-return-full")!;
    const label = mounted.byId.get("btn-return-full-label")!;
    const pill = mounted.byId.get("btn-airgap-top")!;
    const toggle = mounted.byId.get("switch-settings-airgap")!;
    for (const control of [exit, pill, toggle]) {
      expect(control.disabled).toBe(true);
      await control.dispatch("click");
    }
    expect(label.textContent).toBe("Checking…");
    expect(mounted.api.gatewayMode.exit).not.toHaveBeenCalled();
    expect(mounted.api.airgap.setEnabled).not.toHaveBeenCalled();
    await mounted.triggerPollTick();
    expect(mounted.api.gatewayMode.getState).toHaveBeenCalledTimes(1);
    expect(mounted.api.airgap.getState).toHaveBeenCalledTimes(1);

    mounted.emitGatewayModeState({
      appMode: "gateway",
      phase: "gateway",
      installKind: "standalone",
    });
    expect(exit.disabled).toBe(false);
    expect(label.textContent).toBe("Set up full LingerX");
    expect(pill.disabled).toBe(true);
    resolveMode({ appMode: "gateway", phase: "gateway" });
    resolveAirgap({ enabled: true, blockedCount: 0 });
    await flushMicrotasks();
    expect(label.textContent).toBe("Set up full LingerX");
    await exit.dispatch("click");
    expect(mounted.document.activeElement?.id).toBe("btn-cancel-upgrade-full");
    expect(mounted.api.gatewayMode.exit).not.toHaveBeenCalled();
    expect(pill.disabled).toBe(false);
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(pill.textContent).toBe("Air-Gapped On");
  });

  it("retries only missing settings and supports a managed gateway without installKind", async () => {
    const mounted = await mountGatewayConsoleScript({
      language: "zh-CN",
      gatewayModeGetState: vi
        .fn()
        .mockRejectedValueOnce(new Error("unavailable"))
        .mockResolvedValue({ appMode: "gateway", phase: "gateway" }),
      airgapGetState: vi
        .fn()
        .mockResolvedValueOnce({})
        .mockResolvedValue({ enabled: false }),
    });
    const exit = mounted.byId.get("btn-return-full")!;
    const pill = mounted.byId.get("btn-airgap-top")!;
    expect(exit.disabled).toBe(true);
    expect(pill.disabled).toBe(true);
    await mounted.triggerPollTick();
    expect(mounted.byId.get("btn-return-full-label")!.textContent).toBe(
      zhCN.gatewayConsole.returnToFull,
    );
    expect(exit.disabled).toBe(false);
    expect(pill.disabled).toBe(false);
    await mounted.triggerPollTick();
    expect(mounted.api.gatewayMode.getState).toHaveBeenCalledTimes(2);
    expect(mounted.api.airgap.getState).toHaveBeenCalledTimes(2);
    await exit.dispatch("click");
    expect(mounted.api.gatewayMode.exit).toHaveBeenCalledTimes(1);
  });

  it.each([
    { appMode: "full", phase: "full" },
    {
      appMode: "gateway",
      phase: "entering_gateway",
      installKind: "standalone",
    },
  ])(
    "recovers from $phase if the final gateway notification is missed",
    async (initial) => {
      const mounted = await mountGatewayConsoleScript({
        gatewayModeGetState: vi
          .fn()
          .mockResolvedValueOnce(initial)
          .mockResolvedValue({
            appMode: "gateway",
            installKind: "standalone",
            phase: "gateway",
          }),
      });
      const exit = mounted.byId.get("btn-return-full")!;
      expect(exit.disabled).toBe(true);
      await mounted.triggerPollTick();
      expect(exit.disabled).toBe(false);
      expect(mounted.byId.get("btn-return-full-label")!.textContent).toBe(
        "Set up full LingerX",
      );
      await mounted.triggerPollTick();
      expect(mounted.api.gatewayMode.getState).toHaveBeenCalledTimes(2);
      expect(mounted.api.airgap.getState).toHaveBeenCalledTimes(1);
      expect(mounted.api.gatewayMode.exit).not.toHaveBeenCalled();
    },
  );

  it("waits for a real gateway status before offering Start or Stop", async () => {
    let resolveStatus!: (value: unknown) => void;
    const status = new Promise((resolve) => {
      resolveStatus = resolve;
    });
    const mounted = await mountGatewayConsoleScript({
      unifiedGatewayOverrides: { getStatus: () => status },
    });
    const toggle = mounted.byId.get("btn-gw-toggle")!;
    const label = mounted.byId.get("gw-status-label")!;
    const badge = mounted.byId.get("gw-status-badge")!;
    expect(label.textContent).toBe("Checking…");
    expect(badge.getAttribute("aria-busy")).toBe("true");
    expect(toggle.disabled).toBe(true);
    expect(toggle.classList.contains("hidden")).toBe(true);
    await toggle.dispatch("click");
    expect(mounted.api.unifiedGateway.start).not.toHaveBeenCalled();
    resolveStatus({ running: true, daemonReachable: true });
    await flushMicrotasks();
    expect(badge.getAttribute("aria-busy")).toBe("false");
    expect(label.textContent).toBe("Running");
    expect(toggle.textContent).toBe("Stop");
    expect(toggle.disabled).toBe(false);
    expect(toggle.classList.contains("hidden")).toBe(false);
  });

  it("recovers from an unavailable gateway without suggesting a premature start", async () => {
    const getStatus = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ running: false, daemonReachable: true });
    const mounted = await mountGatewayConsoleScript({
      language: "zh-CN",
      unifiedGatewayOverrides: { getStatus, listModels: async () => [] },
    });
    const toggle = mounted.byId.get("btn-gw-toggle")!;
    expect(mounted.byId.get("gw-status-label")!.textContent).toBe(
      zhCN.gatewayConsole.statusOffline,
    );
    expect(toggle.disabled).toBe(true);
    expect(
      mounted.byId.get("gw-model-search")!.classList.contains("hidden"),
    ).toBe(true);
    await mounted.triggerPollTick();
    expect(toggle.disabled).toBe(false);
    expect(toggle.textContent).toBe(zhCN.gatewayConsole.actionStart);
    expect(mounted.api.unifiedGateway.start).not.toHaveBeenCalled();
  });

  it("keeps the focused Copy button across a metrics poll", async () => {
    const mounted = await mountGatewayConsoleScript({});
    const endpoints = mounted.byId.get("endpoint-list")!;
    const copy = endpoints.children[0]!.children[3]!;
    copy.focus();
    await mounted.triggerPollTick();
    expect(endpoints.children[0]!.children[3]).toBe(copy);
    expect(mounted.document.activeElement).toBe(copy);
  });

  it("keeps the last LAN settings and focus while polling recovers", async () => {
    const status = {
      running: true,
      daemonReachable: true,
      lanEnabled: true,
      lanBaseUrls: ["http://192.0.2.1:23333/v1"],
      autoLoadIdle: false,
    };
    const getStatus = vi.fn().mockResolvedValue(status);
    const mounted = await mountGatewayConsoleScript({
      unifiedGatewayOverrides: { getStatus },
    });
    const lan = mounted.byId.get("switch-lan")!;
    const auth = mounted.byId.get("switch-loopback-unauth")!;
    const autoload = mounted.byId.get("switch-autoload")!;
    const addresses = mounted.byId.get("lan-urls-box")!;
    const copy = addresses.children[1]!.children[1]!;
    copy.focus();
    getStatus.mockRejectedValueOnce(new Error("connection lost"));
    await mounted.triggerPollTick();
    expect(lan.getAttribute("aria-checked")).toBe("true");
    expect(autoload.getAttribute("aria-checked")).toBe("false");
    for (const control of [lan, auth, autoload]) {
      expect(control.disabled).toBe(true);
      await control.dispatch("click");
    }
    expect(mounted.api.unifiedGateway.updateConfig).not.toHaveBeenCalled();
    await mounted.triggerPollTick();
    expect(lan.disabled).toBe(false);
    expect(autoload.disabled).toBe(false);
    expect(auth.disabled).toBe(true);
    expect(addresses.children[1]!.children[1]).toBe(copy);
    expect(mounted.document.activeElement).toBe(copy);
    getStatus.mockResolvedValueOnce({ ...status, lanBaseUrls: [] });
    await mounted.triggerPollTick();
    expect(copy.isConnected).toBe(false);
  });

  it("localizes cleanly in English and zh-CN without leaving unresolved data-t keys", () => {
    const enDoc = localizePage(
      gatewayHtml,
      messagesHtml,
      gatewayMessages,
      "en",
    );
    const zhDoc = localizePage(
      gatewayHtml,
      messagesHtml,
      gatewayMessages,
      "zh-CN",
    );
    expect(enDoc).toContain("Gateway Mode");
    expect(enDoc).toContain("Return to Full LingerX");
    expect(zhDoc).toContain(zhCN.gatewayConsole.brandBadge);
    expect(zhDoc).toContain(zhCN.gatewayConsole.returnToFull);
    expect(zhDoc).toContain(zhCN.gatewayConsole.gatewayHeroTitle);
    expect(zhDoc).toContain(zhCN.gatewayConsole.resourcesStoppedServicesTitle);
  });

  it("enforces strict Content-Security-Policy and avoids unsafe innerHTML sinks", () => {
    expect(gatewayHtml).toContain("Content-Security-Policy");
    expect(gatewayHtml).toContain("default-src 'none'");
    expect(gatewayHtml).not.toMatch(/\.innerHTML\s*=/);
    expect(gatewayHtml).not.toMatch(/\beval\s*\(/);
    expect(gatewayHtml).not.toMatch(/new Function\s*\(/);
  });

  it("wires all 5 focused sections, Light/Dark/Pure Black themes, and zero external web assets", () => {
    for (const tab of [
      "gateway",
      "models",
      "network",
      "resources",
      "settings",
    ]) {
      expect(gatewayHtml).toContain(`data-tab="${tab}"`);
      expect(gatewayHtml).toContain(`id="panel-${tab}"`);
    }
    for (const theme of ["dark", "black"]) {
      expect(gatewayHtml).toContain(`html[data-theme="${theme}"]`);
    }
    expect(gatewayHtml).toContain(`data-theme-val="light"`);
    expect(gatewayHtml).toContain(`data-theme-val="dark"`);
    expect(gatewayHtml).toContain(`data-theme-val="black"`);
    expect(gatewayHtml).toContain("app://shell/geist.woff2");
    expect(gatewayHtml).toContain("app://shell/logo.png");
    expect(gatewayHtml).toContain("window.lingerGatewayConsole");
    expect(gatewayHtml).not.toMatch(/https?:\/\/cdn\./i);
  });

  it("exposes all 7 multimodal & LLM gateway endpoints and client presets", () => {
    for (const key of [
      "endpointBase",
      "endpointChat",
      "endpointResponses",
      "endpointAnthropic",
      "endpointEmbeddings",
      "endpointTranscriptions",
      "endpointSpeech",
      "endpointModels",
    ]) {
      expect(gatewayHtml).toContain(`"${key}"`);
    }
    for (const preset of ["claude-code", "codex", "cursor", "sdk", "curl"]) {
      expect(gatewayHtml).toContain(`data-preset="${preset}"`);
    }
  });

  it("accurately classifies internet (sent only), proxy, unknown, and fetch-failure network activity states", async () => {
    // 1. Real internet egress: sent=4096, received=1024 -> MUST show 4.0 KB (sent only), NEVER green 0 B or 5.0 KB.
    const internetCase = await mountGatewayConsoleScript({
      networkSnapshot: async () => [
        {
          id: "ev-1",
          at: 1700000000000,
          source: "daemon",
          kind: "http",
          target: "api.example.com",
          boundary: "internet",
          sent: 4096,
          received: 1024,
          state: "complete",
        },
      ],
    });
    const internetBadge = internetCase.byId.get("network-cloud-badge")!;
    expect(internetBadge.className).toBe("chip danger");
    expect(internetBadge.textContent).toBe("4.0 KB internet egress");

    // 2. Proxy traffic -> MUST warn and flag proxy, NEVER green 0 B.
    const proxyCase = await mountGatewayConsoleScript({
      networkSnapshot: async () => [
        {
          id: "ev-2",
          at: 1700000000000,
          source: "daemon",
          kind: "http",
          target: "127.0.0.1:7890",
          boundary: "proxy",
          sent: 512,
          received: 256,
          state: "complete",
        },
      ],
    });
    const proxyBadge = proxyCase.byId.get("network-cloud-badge")!;
    expect(proxyBadge.className).toBe("chip warn");
    expect(proxyBadge.textContent).toContain("1 proxy");

    // 3. Fetch failure -> MUST show unavailable danger badge & error row, NEVER green 0 B!
    const failedCase = await mountGatewayConsoleScript({
      networkSnapshot: async () => {
        throw new Error("daemon socket offline");
      },
    });
    const failedBadge = failedCase.byId.get("network-cloud-badge")!;
    expect(failedBadge.className).toBe("chip danger");
    expect(failedBadge.textContent).toBe("Traffic unavailable");
    expect(collectText(failedCase.byId.get("network-tbody")!)).toContain(
      "Request failed.",
    );
  });

  it("never hardcodes 6 stopped services when resources snapshot is unavailable or services are still running", async () => {
    // 1. Unavailable resource snapshot
    const unavailable = await mountGatewayConsoleScript({
      resourcesSnapshot: async () => {
        throw new Error("snapshot unavailable");
      },
    });
    expect(unavailable.byId.get("res-stopped-sub")!.textContent).toBe(
      "Service status unavailable",
    );
    expect(
      collectText(unavailable.byId.get("stopped-services-grid")!),
    ).toContain("Status unknown");
    expect(
      collectText(unavailable.byId.get("stopped-services-grid")!),
    ).not.toContain("Stopped · 0 MB");

    // 2. Partial running (2 still running, 4 stopped)
    const partial = await mountGatewayConsoleScript({
      resourcesSnapshot: async () => ({
        host: {
          ramUsedBytes: 8 * 1024 ** 3,
          ramTotalBytes: 32 * 1024 ** 3,
          loadAvg: [1.0],
          cpuCores: 8,
          memoryPressure: "normal",
        },
        summary: {
          totalLingerXMemoryBytes: 500 * 1024 ** 2,
          totalProcessCount: 7,
        },
        coreServices: [
          { id: "postgres", running: true, memoryBytes: 80 * 1024 ** 2 },
          { id: "teamhub", running: true, memoryBytes: 90 * 1024 ** 2 },
          { id: "node-services", running: false, memoryBytes: 0 },
          { id: "web", running: false, memoryBytes: 0 },
          { id: "livekit", running: false, memoryBytes: 0 },
          { id: "rustxng", running: false, memoryBytes: 0 },
        ],
        processes: [],
      }),
    });
    expect(partial.byId.get("res-stopped-sub")!.textContent).toBe(
      "4 / 6 services stopped (2 running)",
    );

    // 3. Missing rows in coreServices (e.g. livekit & rustxng omitted) MUST show
    // "Status unknown" on those tiles and NEVER falsely claim "6 services stopped"!
    const missingRows = await mountGatewayConsoleScript({
      resourcesSnapshot: async () => ({
        host: {
          ramUsedBytes: 8 * 1024 ** 3,
          ramTotalBytes: 32 * 1024 ** 3,
          loadAvg: [1.0],
          cpuCores: 8,
          memoryPressure: "normal",
        },
        summary: {
          totalLingerXMemoryBytes: 320 * 1024 ** 2,
          totalProcessCount: 4,
        },
        coreServices: [
          { id: "postgres", running: false, memoryBytes: 0 },
          { id: "teamhub", running: false, memoryBytes: 0 },
          { id: "node-services", running: false, memoryBytes: 0 },
          { id: "web", running: false, memoryBytes: 0 },
        ],
        processes: [],
      }),
    });
    expect(missingRows.byId.get("res-stopped-sub")!.textContent).toBe(
      "4 / 6 services stopped (2 unknown)",
    );
    expect(missingRows.byId.get("memory-capsule-text")!.textContent).toContain(
      "4/6",
    );
    const tiles = missingRows.byId.get("stopped-services-grid")!.children;
    const livekitTile = tiles.find((el) =>
      collectText(el).includes("LiveKit Voice"),
    );
    const rustxngTile = tiles.find((el) =>
      collectText(el).includes("RustXNG Search"),
    );
    expect(collectText(livekitTile!)).toContain("Status unknown");
    expect(collectText(livekitTile!)).not.toContain("Stopped · 0 MB");
    expect(collectText(rustxngTile!)).toContain("Status unknown");
    expect(collectText(rustxngTile!)).not.toContain("Stopped · 0 MB");

    // 4. Cold-boot reconcile failure with no verified service rows surfaces banner
    // and never displays bogus "6 services stopped".
    const coldBootFailed = await mountGatewayConsoleScript({
      gatewayModeState: {
        stoppedServicesCount: 0,
        stoppedServices: [],
        estimatedSavedBytes: 0,
        lastError: "Service reconciliation failed: missing record",
      },
      resourcesSnapshot: async () => ({
        host: {
          ramUsedBytes: 8 * 1024 ** 3,
          ramTotalBytes: 32 * 1024 ** 3,
          loadAvg: [0.5],
          cpuCores: 8,
          memoryPressure: "normal",
        },
        summary: {
          totalLingerXMemoryBytes: 240 * 1024 ** 2,
          totalProcessCount: 3,
        },
        coreServices: [],
        processes: [],
      }),
    });
    expect(coldBootFailed.byId.get("global-banner")!.className).toBe(
      "banner danger",
    );
    expect(coldBootFailed.byId.get("global-banner")!.textContent).toContain(
      "Request failed.",
    );
    expect(coldBootFailed.byId.get("res-stopped-sub")!.textContent).toBe(
      "Service status unavailable",
    );
    expect(
      collectText(coldBootFailed.byId.get("stopped-services-grid")!),
    ).not.toContain("Stopped · 0 MB");

    // 5. Corrupt native process inspection (e.g. invalid teamhub.json -> status="unknown"
    // with inspectionError) MUST NOT be counted as stopped or render "6 services stopped".
    const corruptSingle = await mountGatewayConsoleScript({
      resourcesSnapshot: async () => ({
        host: {
          ramUsedBytes: 8 * 1024 ** 3,
          ramTotalBytes: 32 * 1024 ** 3,
          loadAvg: [0.6],
          cpuCores: 8,
          memoryPressure: "normal",
        },
        summary: {
          totalLingerXMemoryBytes: 300 * 1024 ** 2,
          totalProcessCount: 4,
        },
        coreServices: [
          { id: "postgres", running: false, status: "stopped", memoryBytes: 0 },
          {
            id: "teamhub",
            running: false,
            status: "unknown",
            inspectionError: "Unexpected token in teamhub.json",
            memoryBytes: null,
          },
          {
            id: "node-services",
            running: false,
            status: "stopped",
            memoryBytes: 0,
          },
          { id: "web", running: false, status: "stopped", memoryBytes: 0 },
          { id: "livekit", running: false, status: "stopped", memoryBytes: 0 },
          { id: "rustxng", running: false, status: "stopped", memoryBytes: 0 },
        ],
        processes: [],
      }),
    });
    expect(corruptSingle.byId.get("res-stopped-sub")!.textContent).toBe(
      "5 / 6 services stopped (1 unknown)",
    );
    expect(corruptSingle.byId.get("res-stopped-sub")!.textContent).not.toBe(
      "6 services stopped",
    );
    const corruptTeamhubTile = corruptSingle.byId
      .get("stopped-services-grid")!
      .children.find((el) => collectText(el).includes("TeamHub API"));
    expect(collectText(corruptTeamhubTile!)).toContain("Status unknown");
    expect(collectText(corruptTeamhubTile!)).not.toContain("Stopped · 0 MB");

    // 6. All-6 unknown inspection failure -> "Service status unavailable" & zero stopped tiles.
    const allUnknown = await mountGatewayConsoleScript({
      resourcesSnapshot: async () => ({
        host: {
          ramUsedBytes: 8 * 1024 ** 3,
          ramTotalBytes: 32 * 1024 ** 3,
          loadAvg: [0.6],
          cpuCores: 8,
          memoryPressure: "normal",
        },
        summary: {
          totalLingerXMemoryBytes: 300 * 1024 ** 2,
          totalProcessCount: 4,
        },
        coreServices: [
          "postgres",
          "teamhub",
          "node-services",
          "web",
          "livekit",
          "rustxng",
        ].map((id) => ({
          id,
          running: false,
          status: "unknown",
          inspectionError: "corrupt instance",
          memoryBytes: null,
        })),
        processes: [],
      }),
    });
    expect(allUnknown.byId.get("res-stopped-sub")!.textContent).toBe(
      "Service status unavailable",
    );
    expect(
      collectText(allUnknown.byId.get("stopped-services-grid")!),
    ).not.toContain("Stopped · 0 MB");

    // 7. Cold-boot missing-record reconcile failure (serviceReconcileVerified=false)
    // EVEN IF a fallback snapshot returned 6 running=false rows MUST NEVER
    // display "6 services stopped" (localized) in top bar OR resources panel!
    const unverifiedZh = await mountGatewayConsoleScript({
      language: "zh-CN",
      gatewayModeState: {
        serviceReconcileVerified: false,
        stoppedServicesCount: 0,
        stoppedServices: [],
        estimatedSavedBytes: 0,
        lastError: "Service reconciliation failed: missing installation record",
      },
      resourcesSnapshot: async () => ({
        host: {
          ramUsedBytes: 8 * 1024 ** 3,
          ramTotalBytes: 32 * 1024 ** 3,
          loadAvg: [0.6],
          cpuCores: 8,
          memoryPressure: "normal",
        },
        summary: {
          totalLingerXMemoryBytes: 300 * 1024 ** 2,
          totalProcessCount: 4,
        },
        coreServices: [
          "postgres",
          "teamhub",
          "node-services",
          "web",
          "livekit",
          "rustxng",
        ].map((id) => ({
          id,
          running: false,
          status: "stopped",
          memoryBytes: 0,
        })),
        processes: [],
      }),
    });
    expect(unverifiedZh.byId.get("memory-capsule-text")!.textContent).toBe(
      zhCN.gatewayConsole.memoryCapsuleUnknown.replace("{used}", "300 MB"),
    );
    expect(unverifiedZh.byId.get("res-stopped-sub")!.textContent).toBe(
      zhCN.gatewayConsole.resourcesStoppedUnknown,
    );
    expect(
      collectText(unverifiedZh.byId.get("stopped-services-grid")!),
    ).not.toContain(zhCN.gatewayConsole.resourcesStoppedBadge);
    expect(
      collectText(unverifiedZh.byId.get("stopped-services-grid")!),
    ).toContain(zhCN.gatewayConsole.resourcesUnknownBadge);
  });

  it("re-enables the Return to Full LingerX button and shows a danger toast when exit() throws", async () => {
    const mounted = await mountGatewayConsoleScript({
      exitGateway: async () => {
        throw new Error("IPC bridge disconnected");
      },
    });
    const exitBtn = mounted.byId.get("btn-return-full")!;
    const exitLabel = mounted.byId.get("btn-return-full-label")!;
    const toast = mounted.byId.get("toast")!;

    await exitBtn.dispatch("click");
    expect(exitBtn.disabled).toBe(false);
    expect(exitLabel.textContent).toBe("Return to Full LingerX");
    expect(toast.textContent).toContain("Could not restore Full LingerX.");
    expect(toast.classList.contains("danger")).toBe(true);
  });

  it("renders zh-CN dynamic resource, network, service, preset, and sidebar strings with zero residual English fragments (P2-8)", async () => {
    const zhDoc = localizePage(
      gatewayHtml,
      messagesHtml,
      gatewayMessages,
      "zh-CN",
    );
    expect(zhDoc).toContain('data-t="docsPresetCurlAll"');
    expect(zhDoc).toContain(zhCN.gatewayConsole.docsPresetCurlAll);

    const zhMounted = await mountGatewayConsoleScript({
      language: "zh-CN",
      networkSnapshot: async () => [
        {
          id: "ev-zh-1",
          at: 1700000000000,
          source: "daemon",
          kind: "http",
          target: "api.example.com",
          boundary: "internet",
          sent: 2048,
          received: 1024,
          state: "complete",
        },
        {
          id: "ev-zh-2",
          at: 1700000001000,
          source: "unified_gateway",
          kind: "prompt",
          target: "qwen3-8b:q4",
          boundary: "local",
          sent: 512,
          received: 1024,
          state: "complete",
        },
        {
          id: "ev-zh-3",
          at: 1700000002000,
          source: "unified_gateway",
          kind: "metadata",
          target: "models",
          boundary: "lan",
          sent: 256,
          received: 64,
          state: "complete",
        },
        {
          id: "ev-zh-4",
          at: 1700000003000,
          source: "unified_gateway",
          kind: "audio_transcription",
          target: "sensevoice-small",
          boundary: "local",
          sent: 128,
          received: 4096,
          state: "complete",
        },
        {
          id: "ev-zh-5",
          at: 1700000004000,
          source: "unified_gateway",
          kind: "audio_speech",
          target: "kokoro-v1.0",
          boundary: "blocked",
          sent: 0,
          received: 0,
          state: "blocked",
        },
        {
          id: "ev-zh-6",
          at: 1700000005000,
          source: "model",
          kind: "count_tokens",
          target: "qwen3-8b:q4",
          boundary: "local",
          sent: 64,
          received: 64,
          state: "receiving",
        },
        {
          id: "ev-zh-7",
          at: 1700000006000,
          source: "media",
          kind: "probe",
          target: "127.0.0.1",
          boundary: "local",
          sent: 32,
          received: 32,
          state: "sent",
        },
        {
          id: "ev-zh-8",
          at: 1700000007000,
          source: "browser",
          kind: "url",
          target: "example.com",
          boundary: "local",
          sent: 16,
          received: 16,
          state: "unknown",
        },
        {
          id: "ev-zh-9",
          at: 1700000008000,
          source: "search",
          kind: "query",
          target: "local-search",
          boundary: "local",
          sent: 16,
          received: 16,
          state: "complete",
        },
        {
          id: "ev-zh-10",
          at: 1700000009000,
          source: "daemon",
          kind: "download",
          target: "model-file",
          boundary: "local",
          sent: 0,
          received: 1024,
          state: "complete",
        },
        {
          id: "ev-zh-11",
          at: 1700000010000,
          source: "daemon",
          kind: "update",
          target: "release",
          boundary: "local",
          sent: 0,
          received: 128,
          state: "complete",
        },
        {
          id: "ev-zh-12",
          at: 1700000011000,
          source: "daemon",
          kind: "catalog",
          target: "registry-item",
          boundary: "local",
          sent: 0,
          received: 128,
          state: "complete",
        },
        {
          id: "ev-zh-13",
          at: 1700000012000,
          source: "atlas_video",
          kind: "video",
          target: "clip-1",
          boundary: "local",
          sent: 0,
          received: 512,
          state: "complete",
        },
        {
          id: "ev-zh-14",
          at: 1700000013000,
          source: "media",
          kind: "image",
          target: "frame-1",
          boundary: "local",
          sent: 0,
          received: 512,
          state: "complete",
        },
        {
          id: "ev-zh-15",
          at: 1700000014000,
          source: "media",
          kind: "unknown",
          target: "opaque-target",
          boundary: "local",
          sent: 0,
          received: 64,
          state: "complete",
        },
        {
          id: "ev-zh-16",
          at: 1700000015000,
          source: "custom_future_source",
          kind: "custom_future_kind",
          target: "future-target",
          boundary: "local",
          sent: 0,
          received: 64,
          state: "custom_future_state",
        },
      ],
      resourcesSnapshot: async () => ({
        host: {
          ramUsedBytes: 8 * 1024 ** 3,
          ramTotalBytes: 32 * 1024 ** 3,
          loadAvg: [1.25],
          cpuCores: 10,
          memoryPressure: "normal",
        },
        summary: {
          totalLingerXMemoryBytes: 350 * 1024 ** 2,
          totalProcessCount: 5,
        },
        coreServices: [
          { id: "postgres", running: false, memoryBytes: 0 },
          { id: "teamhub", running: false, memoryBytes: 0 },
          { id: "node-services", running: false, memoryBytes: 0 },
          { id: "web", running: false, memoryBytes: 0 },
          { id: "livekit", running: false, memoryBytes: 0 },
          { id: "rustxng", running: false, memoryBytes: 0 },
        ],
        processes: [
          {
            name: "linger-computer-daemon",
            role: "core",
            pid: 1234,
            memoryBytes: 64 * 1024 ** 2,
            cpuPct: 0.4,
          },
        ],
      }),
    });
    expect(zhMounted.byId.get("res-stopped-sub")!.textContent).toBe(
      zhCN.gatewayConsole.resourcesStoppedSummary.replace("{count}", "6"),
    );
    expect(zhMounted.byId.get("res-proc-count")!.textContent).toBe(
      zhCN.gatewayConsole.resourcesProcessCount.replace("{count}", "5"),
    );
    expect(zhMounted.byId.get("sidebar-version")!.textContent).toBe(
      zhCN.gatewayConsole.sidebarVersion.replace("{version}", "1.0.0"),
    );
    expect(zhMounted.byId.get("res-host-cpu")!.textContent).toBe(
      zhCN.gatewayConsole.resourcesHostCpu
        .replace("{load}", "1.25")
        .replace("{cores}", "10")
        .replace("{pressure}", zhCN.gatewayConsole.pressureNormal),
    );
    const servicesText = collectText(
      zhMounted.byId.get("stopped-services-grid")!,
    );
    expect(servicesText).toContain(zhCN.gatewayConsole.serviceWebStaticHost);
    expect(servicesText).toContain(zhCN.gatewayConsole.serviceLivekit);
    expect(servicesText).toContain(zhCN.gatewayConsole.serviceRustxng);
    expect(servicesText).not.toContain("Web Static Host");

    const networkText = collectText(zhMounted.byId.get("network-tbody")!);
    expect(networkText).toContain(zhCN.gatewayConsole.networkBoundaryInternet);
    expect(networkText).toContain(zhCN.gatewayConsole.networkBoundaryBlocked);
    expect(networkText).toContain(zhCN.gatewayConsole.networkStateComplete);
    expect(networkText).toContain(zhCN.gatewayConsole.networkStateBlocked);
    expect(networkText).toContain(zhCN.gatewayConsole.networkStateReceiving);
    expect(networkText).toContain(zhCN.gatewayConsole.networkSourceDaemon);
    expect(networkText).toContain(zhCN.gatewayConsole.networkSourceGateway);
    expect(networkText).toContain(zhCN.gatewayConsole.networkSourceModel);
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindHttp);
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindPrompt);
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindMetadata);
    expect(networkText).toContain(
      zhCN.gatewayConsole.networkKindTranscriptions,
    );
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindSpeech);
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindCountTokens);
    expect(networkText).toContain(zhCN.gatewayConsole.networkSourceMedia);
    expect(networkText).toContain(zhCN.gatewayConsole.networkSourceOther);
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindProbe);
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindDownload);
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindUpdate);
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindCatalog);
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindQuery);
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindUrl);
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindImage);
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindVideo);
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindUnknown);
    expect(networkText).toContain(zhCN.gatewayConsole.networkKindOther);
    expect(networkText).toContain(zhCN.gatewayConsole.networkStateUnknown);
    expect(networkText).toContain(zhCN.gatewayConsole.networkStateOther);
    expect(networkText).not.toMatch(
      /\b(internet|complete|prompt|metadata|audio_transcription|audio_speech|count_tokens|blocked|receiving|media|probe|download|update|catalog|query|unknown|url|image|video|custom_future_source|custom_future_kind|custom_future_state)\b/i,
    );

    const procText = collectText(zhMounted.byId.get("resources-tbody")!);
    expect(procText).toContain(zhCN.gatewayConsole.processRoleCore);
  });

  it("recomputes saved bytes and unconditionally updates topbar capsule (even at rss=0) when teamhub.json is dynamically truncated to 0 bytes (P1-2)", async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "linger-gw-page-p1-2-"));
    try {
      const home = path.join(tmpRoot, "home");
      const instRoot = await writePrivateTestInstance(home);

      let reportedRssKb = 350 * 1024;
      const resourceManager = new ResourceManagerBridge({
        requestDaemon: async () => ({ status: 200, body: {} }),
        getAppMetrics: () =>
          reportedRssKb > 0
            ? [
                {
                  pid: 4242,
                  type: "Browser",
                  cpu: { percentCPUUsage: 0.5 },
                  memory: { workingSetSize: reportedRssKb },
                },
              ]
            : [],
        resolveLocalServerHome: () => home,
        homeDir: home,
      });

      const mounted = await mountGatewayConsoleScript({
        language: "zh-CN",
        gatewayModeState: {
          stoppedServicesCount: 6,
          stoppedServices: [
            "postgres",
            "teamhub",
            "node-services",
            "web",
            "livekit",
            "rustxng",
          ],
          serviceReconcileVerified: true,
          estimatedSavedBytes: 720 * 1024 * 1024,
        },
        resourcesSnapshot: () => resourceManager.getSnapshot(),
      });

      // 1. Healthy startup: 6/6 stopped, 720 MB saved in both resources page & topbar pill.
      await vi.waitFor(() => {
        expect(mounted.byId.get("res-saved-mem")!.textContent).toBe("720 MB");
      });
      expect(mounted.byId.get("res-stopped-sub")!.textContent).toBe(
        zhCN.gatewayConsole.resourcesStoppedSummary.replace("{count}", "6"),
      );
      expect(mounted.byId.get("memory-capsule-text")!.textContent).toBe(
        zhCN.gatewayConsole.memoryCapsule
          .replace("{used}", "350 MB")
          .replace("{saved}", "720 MB")
          .replace("{count}", "6"),
      );

      // 2. Dynamically truncate teamhub.json to 0 bytes AND drop RSS to 0, then click Refresh.
      // Even while cached gatewayMode still holds cold-boot 6 / 720 MiB and rss === 0,
      // both resources panel and topbar capsule MUST recompute to 5 stopped + 1 unknown (600 MB)!
      await atomicPrivate(
        path.join(instRoot, "native", "processes", "teamhub.json"),
        "",
      );
      reportedRssKb = 0;

      await mounted.byId.get("btn-refresh-resources")!.dispatch("click");
      await vi.waitFor(() => {
        expect(mounted.byId.get("res-saved-mem")!.textContent).toBe("600 MB");
      });

      const savedText = mounted.byId.get("res-saved-mem")!.textContent;
      const stoppedSubText = mounted.byId.get("res-stopped-sub")!.textContent;
      const capsuleText = mounted.byId.get("memory-capsule-text")!.textContent;

      expect(savedText).toBe("600 MB");
      expect(savedText).not.toContain("720 MB");
      expect(stoppedSubText).toBe(
        zhCN.gatewayConsole.resourcesStoppedWithUnknown
          .replace("{stopped}", "5")
          .replace("{total}", "6")
          .replace("{unknown}", "1"),
      );
      expect(capsuleText).toBe(
        zhCN.gatewayConsole.memoryCapsulePartial
          .replace("{used}", "0 B")
          .replace("{saved}", "600 MB")
          .replace("{stopped}", "5")
          .replace("{total}", "6"),
      );
      expect(capsuleText).not.toContain("720 MB");
      expect(capsuleText).not.toContain(
        zhCN.gatewayConsole.resourcesStoppedSummary.replace("{count}", "6"),
      );

      // 3. When controller also pushes the reconciled 5-service / 600 MiB state
      // via onState, saved bytes MUST stay 600 MB with zero double-scaling!
      mounted.emitGatewayModeState({
        appMode: "gateway",
        phase: "gateway",
        stoppedServicesCount: 5,
        stoppedServices: [
          "postgres",
          "node-services",
          "web",
          "livekit",
          "rustxng",
        ],
        serviceReconcileVerified: true,
        estimatedSavedBytes: 600 * 1024 * 1024,
        updatedAt: "2026-12-22T00:01:00Z",
      });
      expect(mounted.byId.get("res-saved-mem")!.textContent).toBe("600 MB");
      expect(mounted.byId.get("memory-capsule-text")!.textContent).toBe(
        zhCN.gatewayConsole.memoryCapsulePartial
          .replace("{used}", "0 B")
          .replace("{saved}", "600 MB")
          .replace("{stopped}", "5")
          .replace("{total}", "6"),
      );

      const teamhubTile = mounted.byId
        .get("stopped-services-grid")!
        .children.find((el) =>
          collectText(el).includes(zhCN.gatewayConsole.serviceTeamhub),
        );
      expect(collectText(teamhubTile!)).toContain(
        zhCN.gatewayConsole.resourcesUnknownBadge,
      );
      expect(collectText(teamhubTile!)).not.toContain(
        zhCN.gatewayConsole.resourcesStoppedBadge,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("localizes all process roles and unknown role fallback in zh-CN with zero raw English role tags (P2-1)", async () => {
    const roles = [
      "core",
      "agent",
      "harness",
      "shell",
      "build",
      "browser",
      "model",
      "helper",
      "resident",
      "orphan",
      "electron_main",
      "electron_gpu",
      "electron_renderer",
      "electron_utility",
      "local_model",
      "active_task",
      "custom_unknown_role",
    ];
    const zhMounted = await mountGatewayConsoleScript({
      language: "zh-CN",
      resourcesSnapshot: async () => ({
        host: {
          ramUsedBytes: 8 * 1024 ** 3,
          ramTotalBytes: 32 * 1024 ** 3,
          loadAvg: [1.0],
          cpuCores: 8,
          memoryPressure: "normal",
        },
        summary: {
          totalLingerXMemoryBytes: 320 * 1024 ** 2,
          totalProcessCount: roles.length,
        },
        coreServices: [
          { id: "postgres", running: false, status: "stopped", memoryBytes: 0 },
          { id: "teamhub", running: false, status: "stopped", memoryBytes: 0 },
          {
            id: "node-services",
            running: false,
            status: "stopped",
            memoryBytes: 0,
          },
          { id: "web", running: false, status: "stopped", memoryBytes: 0 },
          { id: "livekit", running: false, status: "stopped", memoryBytes: 0 },
          { id: "rustxng", running: false, status: "stopped", memoryBytes: 0 },
        ],
        processes: roles.map((role, idx) => ({
          name: `proc-${idx + 1}`,
          role,
          pid: 2000 + idx,
          memoryBytes: (roles.length - idx) * 1024 * 1024,
          cpuPct: 0.2,
        })),
      }),
    });

    const rows = zhMounted.byId.get("resources-tbody")!.children;
    expect(rows).toHaveLength(roles.length);
    const renderedRoleCells = rows.map((tr) => tr.children[1]!.textContent);

    expect(renderedRoleCells).toEqual([
      zhCN.gatewayConsole.processRoleCore,
      zhCN.gatewayConsole.processRoleAgent,
      zhCN.gatewayConsole.processRoleHarness,
      zhCN.gatewayConsole.processRoleShell,
      zhCN.gatewayConsole.processRoleBuild,
      zhCN.gatewayConsole.processRoleBrowser,
      zhCN.gatewayConsole.processRoleModel,
      zhCN.gatewayConsole.processRoleHelper,
      zhCN.gatewayConsole.processRoleResident,
      zhCN.gatewayConsole.processRoleOrphan,
      zhCN.gatewayConsole.processRoleElectronMain,
      zhCN.gatewayConsole.processRoleElectronGpu,
      zhCN.gatewayConsole.processRoleElectronRenderer,
      zhCN.gatewayConsole.processRoleElectronUtility,
      zhCN.gatewayConsole.processRoleLocalModel,
      zhCN.gatewayConsole.processRoleActiveTask,
      zhCN.gatewayConsole.processRoleOther,
    ]);
    const joinedRoles = renderedRoleCells.join(" ");
    expect(joinedRoles).not.toMatch(
      /\b(agent|harness|shell|build|browser|model|helper|resident|orphan|core|local_model|active_task|custom_unknown_role)\b/i,
    );
  });

  it("never reverts controller, topbar capsule, or resources panel when delayed healthy snapshot A resolves after 0-byte refresh B and tab switch back to gateway (Round-6 P1)", async () => {
    const tmpRoot = mkdtempSync(
      path.join(os.tmpdir(), "linger-gw-page-r6-race-"),
    );
    let ctrl: GatewayModeController | undefined;
    let releaseDelayedA: (() => void) | undefined;
    let delayedAPromise: Promise<unknown> | undefined;
    try {
      const home = path.join(tmpRoot, "home");
      const instRoot = await writePrivateTestInstance(home);

      let reportedRssKb = 350 * 1024;
      const realBridge = new ResourceManagerBridge({
        requestDaemon: async () => ({ status: 200, body: {} }),
        getAppMetrics: () =>
          reportedRssKb > 0
            ? [
                {
                  pid: 5151,
                  type: "Browser",
                  cpu: { percentCPUUsage: 0.4 },
                  memory: { workingSetSize: reportedRssKb },
                },
              ]
            : [],
        resolveLocalServerHome: () => home,
        homeDir: home,
      });

      const config = new ConfigStore(path.join(tmpRoot, "config.json"), {
        appMode: "gateway",
      });
      const bus = new EventBus();
      const ctx: ModuleContext = {
        config,
        bus,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("unused");
        },
      };
      ctrl = new GatewayModeController({
        resourceManager: realBridge,
        resolveTargets: () => ({}),
        now: () => "2026-12-22T02:00:00.000Z",
      });
      await ctrl.start(ctx);
      expect(ctrl.getState().stoppedServicesCount).toBe(6);
      expect(ctrl.getState().estimatedSavedBytes).toBe(720 * 1024 * 1024);

      // Gate request #2 (delayed healthy snapshot A, triggered by opening Resources tab).
      let callCount = 0;
      let enteredDelayedA!: () => void;
      const waitDelayedAReady = new Promise<void>((resolve) => {
        enteredDelayedA = resolve;
      });
      const delayedAGate = new Promise<void>((resolve) => {
        releaseDelayedA = resolve;
      });
      const gatedBridge = {
        getHealth: () => realBridge.getHealth(),
        getSnapshot: async () => {
          callCount += 1;
          const myCall = callCount;
          const snap = await realBridge.getSnapshot();
          if (myCall === 2) {
            enteredDelayedA();
            await delayedAGate;
          }
          return snap;
        },
        runAction: realBridge.runAction.bind(realBridge),
        getPolicy: realBridge.getPolicy.bind(realBridge),
        setPolicy: realBridge.setPolicy.bind(realBridge),
        exportSnapshot: realBridge.exportSnapshot.bind(realBridge),
      } as unknown as ResourceManagerBridge;

      const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
      registerResourceManagerIpcHandlers(
        (channel, handler) => {
          ipcHandlers.set(channel, handler);
        },
        (v) => v,
        gatedBridge,
        {
          begin: () => ctrl!.beginResourceSnapshotSync(),
          apply: (snapshot, seq) => {
            ctrl!.syncResourceSnapshot(snapshot, seq);
          },
        },
      );
      const invokeGetSnapshot = ipcHandlers.get(IPC.resourcesGetSnapshot)!;

      let snapshotRequestCount = 0;
      let refreshBPromise: Promise<unknown> | undefined;
      let resolveRefreshBStarted!: () => void;
      const waitRefreshBStarted = new Promise<void>((resolve) => {
        resolveRefreshBStarted = resolve;
      });

      const mounted = await mountGatewayConsoleScript({
        language: "zh-CN",
        waitForBootstrap: true,
        gatewayModeState: ctrl.getState() as unknown as Record<string, unknown>,
        resourcesSnapshot: () => {
          snapshotRequestCount += 1;
          const reqNum = snapshotRequestCount;
          const pending = Promise.resolve(invokeGetSnapshot());
          if (reqNum === 2) {
            delayedAPromise = pending;
          } else if (reqNum === 3) {
            refreshBPromise = pending;
            resolveRefreshBStarted();
          }
          return pending;
        },
      });
      bus.on("gateway-mode.changed", () => {
        mounted.emitGatewayModeState(
          ctrl!.getState() as unknown as Record<string, unknown>,
        );
      });

      // 1. Initial healthy mount: 6/6, 720 MB, 350 MB RSS.
      expect(mounted.byId.get("res-saved-mem")!.textContent).toBe("720 MB");
      expect(mounted.byId.get("memory-capsule-text")!.textContent).toBe(
        zhCN.gatewayConsole.memoryCapsule
          .replace("{used}", "350 MB")
          .replace("{saved}", "720 MB")
          .replace("{count}", "6"),
      );

      // 2. Click Resources tab -> fires delayed healthy snapshot A (call #2).
      await mounted.navItems.get("resources")!.dispatch("click");
      await waitDelayedAReady;
      expect(callCount).toBe(2);

      // 3. Truncate teamhub.json to 0 bytes & drop RSS to 0 -> click Refresh (snapshot B, call #3).
      await atomicPrivate(
        path.join(instRoot, "native", "processes", "teamhub.json"),
        "",
      );
      reportedRssKb = 0;
      await mounted.byId.get("btn-refresh-resources")!.dispatch("click");
      await waitRefreshBStarted;
      await refreshBPromise;
      await flushMicrotasks();

      const expectedPartialCapsule = zhCN.gatewayConsole.memoryCapsulePartial
        .replace("{used}", "0 B")
        .replace("{saved}", "600 MB")
        .replace("{stopped}", "5")
        .replace("{total}", "6");
      const expectedStoppedSub = zhCN.gatewayConsole.resourcesStoppedWithUnknown
        .replace("{stopped}", "5")
        .replace("{total}", "6")
        .replace("{unknown}", "1");

      expect(mounted.byId.get("res-saved-mem")!.textContent).toBe("600 MB");
      expect(mounted.byId.get("memory-capsule-text")!.textContent).toBe(
        expectedPartialCapsule,
      );
      expect(ctrl.getState().stoppedServicesCount).toBe(5);
      expect(ctrl.getState().estimatedSavedBytes).toBe(600 * 1024 * 1024);

      // 4. Switch back to Gateway tab, THEN release delayed healthy snapshot A!
      await mounted.navItems.get("gateway")!.dispatch("click");
      releaseDelayedA!();
      await delayedAPromise;
      await flushMicrotasks();

      // 5. Controller, topbar capsule, AND resources panel MUST all remain locked
      // on B (5/6 + 1 unknown, 600 MB, 0 B RSS) — NEVER reverting to A (6/6, 720 MB, 350 MB)!
      expect(ctrl.getState().stoppedServicesCount).toBe(5);
      expect(ctrl.getState().stoppedServices).not.toContain("teamhub");
      expect(ctrl.getState().estimatedSavedBytes).toBe(600 * 1024 * 1024);

      expect(mounted.byId.get("memory-capsule-text")!.textContent).toBe(
        expectedPartialCapsule,
      );
      expect(
        mounted.byId.get("memory-capsule-text")!.textContent,
      ).not.toContain("720 MB");
      expect(
        mounted.byId.get("memory-capsule-text")!.textContent,
      ).not.toContain("350 MB");
      expect(mounted.byId.get("res-saved-mem")!.textContent).toBe("600 MB");
      expect(mounted.byId.get("res-stopped-sub")!.textContent).toBe(
        expectedStoppedSub,
      );
      const teamhubTile = mounted.byId
        .get("stopped-services-grid")!
        .children.find((el) =>
          collectText(el).includes(zhCN.gatewayConsole.serviceTeamhub),
        );
      expect(collectText(teamhubTile!)).toContain(
        zhCN.gatewayConsole.resourcesUnknownBadge,
      );
      expect(collectText(teamhubTile!)).not.toContain(
        zhCN.gatewayConsole.resourcesStoppedBadge,
      );
    } finally {
      releaseDelayedA?.();
      await delayedAPromise?.catch(() => undefined);
      await ctrl?.stop();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("propagates controller resourceSnapshotSeq from direct refreshResourceState() so stale in-flight IPC A cannot revert topbar or resources page (Round-7 P1)", async () => {
    const tmpRoot = mkdtempSync(
      path.join(os.tmpdir(), "linger-gw-page-r7-seq-"),
    );
    try {
      const home = path.join(tmpRoot, "home");
      const instRoot = await writePrivateTestInstance(home);

      const realBridge = new ResourceManagerBridge({
        requestDaemon: async () => ({ status: 200, body: {} }),
        getAppMetrics: () => [
          {
            pid: 6161,
            type: "Browser",
            cpu: { percentCPUUsage: 0.4 },
            memory: { workingSetSize: 350 * 1024 },
          },
        ],
        resolveLocalServerHome: () => home,
        homeDir: home,
      });

      const config = new ConfigStore(path.join(tmpRoot, "config.json"), {
        appMode: "gateway",
      });
      const bus = new EventBus();
      const ctx: ModuleContext = {
        config,
        bus,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("unused");
        },
      };
      const ctrl = new GatewayModeController({
        resourceManager: realBridge,
        resolveTargets: () => ({}),
        now: () => "2026-12-22T02:15:00.000Z",
      });
      await ctrl.start(ctx);

      let ipcCallCount = 0;
      let releaseDelayedIpcA!: () => void;
      const delayedIpcAGate = new Promise<void>((resolve) => {
        releaseDelayedIpcA = resolve;
      });
      const gatedBridge = {
        getHealth: () => realBridge.getHealth(),
        getSnapshot: async () => {
          ipcCallCount += 1;
          const myCall = ipcCallCount;
          const snap = await realBridge.getSnapshot();
          if (myCall === 2) {
            await delayedIpcAGate;
          }
          return snap;
        },
        runAction: realBridge.runAction.bind(realBridge),
        getPolicy: realBridge.getPolicy.bind(realBridge),
        setPolicy: realBridge.setPolicy.bind(realBridge),
        exportSnapshot: realBridge.exportSnapshot.bind(realBridge),
      } as unknown as ResourceManagerBridge;

      const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
      registerResourceManagerIpcHandlers(
        (channel, handler) => {
          ipcHandlers.set(channel, handler);
        },
        (v) => v,
        gatedBridge,
        {
          begin: () => ctrl.beginResourceSnapshotSync(),
          apply: (snapshot, seq) => {
            ctrl.syncResourceSnapshot(snapshot, seq);
          },
        },
      );
      const invokeGetSnapshot = ipcHandlers.get(IPC.resourcesGetSnapshot)!;

      const mounted = await mountGatewayConsoleScript({
        language: "zh-CN",
        gatewayModeState: ctrl.getState() as unknown as Record<string, unknown>,
        resourcesSnapshot: async () => invokeGetSnapshot(),
      });
      bus.on("gateway-mode.changed", () => {
        mounted.emitGatewayModeState(
          ctrl.getState() as unknown as Record<string, unknown>,
        );
      });

      // 1. Healthy startup: 6/6, 720 MB.
      expect(mounted.byId.get("res-saved-mem")!.textContent).toBe("720 MB");

      // 2. Renderer initiates IPC snapshot A (healthy 6/6) which delays.
      await mounted.navItems.get("resources")!.dispatch("click");
      await vi.waitFor(() => expect(ipcCallCount).toBe(2));
      await new Promise((r) => setTimeout(r, 20));

      // 3. Truncate teamhub.json to 0 bytes and run DIRECT controller refreshResourceState()
      // (bypassing IPC!) -> controller advances resourceSnapshotSeq and broadcasts state!
      await atomicPrivate(
        path.join(instRoot, "native", "processes", "teamhub.json"),
        "",
      );
      const refreshedState = await ctrl.refreshResourceState();
      expect(refreshedState.stoppedServicesCount).toBe(5);
      expect(refreshedState.estimatedSavedBytes).toBe(600 * 1024 * 1024);
      expect(refreshedState.resourceSnapshotSeq).toBeGreaterThan(0);

      // Page immediately reflects controller's newer 5/6 + 1 unknown (600 MB).
      expect(mounted.byId.get("res-saved-mem")!.textContent).toBe("600 MB");
      expect(mounted.byId.get("memory-capsule-text")!.textContent).toBe(
        zhCN.gatewayConsole.memoryCapsulePartial
          .replace("{used}", "350 MB")
          .replace("{saved}", "600 MB")
          .replace("{stopped}", "5")
          .replace("{total}", "6"),
      );

      // 4. Release stale delayed IPC A (lower snapshotSeq < controller's resourceSnapshotSeq) ->
      // MUST be dropped by BOTH controller AND gateway.html!
      releaseDelayedIpcA();
      await new Promise((r) => setTimeout(r, 40));

      expect(ctrl.getState().stoppedServicesCount).toBe(5);
      expect(ctrl.getState().estimatedSavedBytes).toBe(600 * 1024 * 1024);
      expect(mounted.byId.get("res-saved-mem")!.textContent).toBe("600 MB");
      expect(mounted.byId.get("res-saved-mem")!.textContent).not.toContain(
        "720 MB",
      );
      expect(mounted.byId.get("memory-capsule-text")!.textContent).toBe(
        zhCN.gatewayConsole.memoryCapsulePartial
          .replace("{used}", "350 MB")
          .replace("{saved}", "600 MB")
          .replace("{stopped}", "5")
          .replace("{total}", "6"),
      );
      expect(
        mounted.byId.get("memory-capsule-text")!.textContent,
      ).not.toContain("720 MB");
      const teamhubTile = mounted.byId
        .get("stopped-services-grid")!
        .children.find((el) =>
          collectText(el).includes(zhCN.gatewayConsole.serviceTeamhub),
        );
      expect(collectText(teamhubTile!)).toContain(
        zhCN.gatewayConsole.resourcesUnknownBadge,
      );
      expect(collectText(teamhubTile!)).not.toContain(
        zhCN.gatewayConsole.resourcesStoppedBadge,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("uses verified broadcast stats immediately before first IPC resolves and triggers single-shot backfill when stale initial IPC A is dropped while state.resources is empty (Round-8 P2)", async () => {
    let callCount = 0;
    let releaseFirstIpcA!: () => void;
    const firstIpcAGate = new Promise<void>((resolve) => {
      releaseFirstIpcA = resolve;
    });

    const mounted = await mountGatewayConsoleScript({
      language: "zh-CN",
      gatewayModeState: {
        appMode: "gateway",
        phase: "gateway",
        stoppedServicesCount: 6,
        stoppedServices: [
          "postgres",
          "teamhub",
          "node-services",
          "web",
          "livekit",
          "rustxng",
        ],
        serviceReconcileVerified: true,
        estimatedSavedBytes: 720 * 1024 * 1024,
      },
      resourcesSnapshot: async () => {
        callCount += 1;
        if (callCount === 1) {
          // Hold initial IPC A (seq=1, stale healthy 6/6) until after broadcast B (seq=2).
          await firstIpcAGate;
          return {
            snapshotSeq: 1,
            host: {
              ramUsedBytes: 8 * 1024 ** 3,
              ramTotalBytes: 32 * 1024 ** 3,
              loadAvg: [1.0],
              cpuCores: 8,
              memoryPressure: "normal",
            },
            summary: {
              totalLingerXMemoryBytes: 350 * 1024 ** 2,
              totalProcessCount: 6,
            },
            coreServices: [
              {
                id: "postgres",
                running: false,
                status: "stopped",
                memoryBytes: 0,
              },
              {
                id: "teamhub",
                running: false,
                status: "stopped",
                memoryBytes: 0,
              },
              {
                id: "node-services",
                running: false,
                status: "stopped",
                memoryBytes: 0,
              },
              { id: "web", running: false, status: "stopped", memoryBytes: 0 },
              {
                id: "livekit",
                running: false,
                status: "stopped",
                memoryBytes: 0,
              },
              {
                id: "rustxng",
                running: false,
                status: "stopped",
                memoryBytes: 0,
              },
            ],
            processes: [],
          };
        }
        // Single-shot backfill snapshot (seq=3) returns live 5/6 + 1 unknown & non-zero RSS/RAM.
        return {
          snapshotSeq: 3,
          host: {
            ramUsedBytes: 9 * 1024 ** 3,
            ramTotalBytes: 32 * 1024 ** 3,
            loadAvg: [0.8],
            cpuCores: 8,
            memoryPressure: "normal",
          },
          summary: {
            totalLingerXMemoryBytes: 280 * 1024 ** 2,
            totalProcessCount: 4,
          },
          coreServices: [
            {
              id: "postgres",
              running: false,
              status: "stopped",
              memoryBytes: 0,
            },
            {
              id: "teamhub",
              running: false,
              status: "unknown",
              inspectionError: "Invalid native process identity record",
              memoryBytes: null,
            },
            {
              id: "node-services",
              running: false,
              status: "stopped",
              memoryBytes: 0,
            },
            { id: "web", running: false, status: "stopped", memoryBytes: 0 },
            {
              id: "livekit",
              running: false,
              status: "stopped",
              memoryBytes: 0,
            },
            {
              id: "rustxng",
              running: false,
              status: "stopped",
              memoryBytes: 0,
            },
          ],
          processes: [],
        };
      },
    });

    // 1. Initial IPC A is still pending (state.resources === null), so topbar is still loading.
    expect(callCount).toBe(1);
    expect(mounted.byId.get("memory-capsule-text")!.textContent).toBe(
      zhCN.gatewayConsole.memoryCapsuleLoading,
    );

    // 2. Controller pushes newer verified state broadcast B (seq=2, 5/6, 600 MB) BEFORE IPC A returns.
    // Topbar capsule MUST immediately stop showing "loading" and display verified 5/6 + 600 MB!
    mounted.emitGatewayModeState({
      appMode: "gateway",
      phase: "gateway",
      stoppedServicesCount: 5,
      stoppedServices: [
        "postgres",
        "node-services",
        "web",
        "livekit",
        "rustxng",
      ],
      serviceReconcileVerified: true,
      resourceSnapshotSeq: 2,
      estimatedSavedBytes: 600 * 1024 * 1024,
      updatedAt: "2026-12-22T02:25:00Z",
    });

    expect(mounted.byId.get("memory-capsule-text")!.textContent).not.toBe(
      zhCN.gatewayConsole.memoryCapsuleLoading,
    );
    expect(mounted.byId.get("memory-capsule-text")!.textContent).toBe(
      zhCN.gatewayConsole.memoryCapsulePartial
        .replace("{used}", "0 B")
        .replace("{saved}", "600 MB")
        .replace("{stopped}", "5")
        .replace("{total}", "6"),
    );
    expect(mounted.byId.get("res-saved-mem")!.textContent).toBe("600 MB");

    // 3. Release stale IPC A (seq=1 < 2): A is dropped, AND because state.resources
    // was still empty, a single-shot backfill (call #2, seq=3) fires and fills live
    // non-0 B RSS / Host RAM while keeping 5/6 + 600 MB!
    releaseFirstIpcA();
    await vi.waitFor(() => {
      expect(callCount).toBe(2);
      expect(mounted.byId.get("res-app-rss")!.textContent).toBe("280 MB");
    });

    expect(mounted.byId.get("res-host-ram")!.textContent).toBe(
      "9.0 GB / 32.0 GB",
    );
    expect(mounted.byId.get("res-saved-mem")!.textContent).toBe("600 MB");
    expect(mounted.byId.get("memory-capsule-text")!.textContent).toBe(
      zhCN.gatewayConsole.memoryCapsulePartial
        .replace("{used}", "280 MB")
        .replace("{saved}", "600 MB")
        .replace("{stopped}", "5")
        .replace("{total}", "6"),
    );
    expect(mounted.byId.get("memory-capsule-text")!.textContent).not.toContain(
      "720 MB",
    );
  });

  it("renders quiet awake guard pill in Gateway Console topbar, hides it on pause while offering Quick Settings resume, navigates on tray deep-link, and exposes full ARIA semantics (P2-2, P2-6, P2-7, P2-9)", async () => {
    // P2-9: Verify static HTML accessibility markup in gateway.html directly.
    expect(gatewayHtml).toMatch(
      /id="power-awake-segmented"[\s\S]*?role="radiogroup"[\s\S]*?aria-labelledby="label-power-awake-mode"/,
    );
    expect(gatewayHtml).toMatch(
      /role="radio"[\s\S]*?aria-checked="true"[\s\S]*?data-power-awake-mode="prevent-app-suspension"/,
    );
    expect(gatewayHtml).toMatch(
      /role="switch"[\s\S]*?aria-labelledby="label-power-awake-low-battery"[\s\S]*?aria-describedby="desc-power-awake-low-battery"[\s\S]*?id="switch-power-awake-low-battery"/,
    );

    const mounted = await mountGatewayConsoleScript({
      language: "zh-CN",
      powerAwakeState: {
        mode: "prevent-app-suspension",
        pauseOnLowBattery: true,
        lowBatteryThresholdPercent: 20,
        effectiveState: "blocking",
        blocking: true,
        blockingMode: "prevent-app-suspension",
        activeRunCount: 1,
        temporarilyPaused: false,
        battery: {
          supported: true,
          onBattery: false,
          percent: 80,
          isLow: false,
        },
        debouncingRelease: false,
        keepOnlineActive: false,
      },
    });

    const topBtn = mounted.byId.get("btn-power-awake-top")!;
    expect(topBtn.classList.contains("hidden")).toBe(false);
    expect(mounted.byId.get("power-awake-top-label")!.textContent).toBe(
      zhCN.gatewayConsole.powerAwakePillActive,
    );

    // P2-9: Verify live radio aria-checked syncing on click & keyboard ArrowRight.
    const [sleepRadio, displayRadio] = mounted.powerAwakeModeButtons;
    expect(sleepRadio!.getAttribute("aria-checked")).toBe("true");
    expect(displayRadio!.getAttribute("aria-checked")).toBe("false");
    await sleepRadio!.dispatch("keydown", {
      key: "ArrowRight",
      preventDefault: () => {},
    });
    expect(sleepRadio!.getAttribute("aria-checked")).toBe("false");
    expect(displayRadio!.getAttribute("aria-checked")).toBe("true");

    const lowBatt = mounted.byId.get("switch-power-awake-low-battery")!;
    expect(lowBatt.getAttribute("aria-checked")).toBe("true");
    await lowBatt.dispatch("click");
    expect(lowBatt.getAttribute("aria-checked")).toBe("false");

    // P2-7: Clicking topbar pill pauses stay-awake AND immediately hides topbar pill;
    // Quick Settings status row remains visible with one-click Resume button.
    await topBtn.dispatch("click");
    expect(topBtn.classList.contains("hidden")).toBe(true);
    const statusRow = mounted.byId.get("row-power-awake-status")!;
    expect(statusRow.classList.contains("hidden")).toBe(false);
    const resumeBtn = mounted.byId.get("btn-power-awake-settings-pause")!;
    expect(resumeBtn.classList.contains("hidden")).toBe(false);
    expect(resumeBtn.textContent).toBe(
      zhCN.gatewayConsole.powerAwakeActionResume,
    );

    // Clicking Resume in Quick Settings restores active topbar pill.
    await resumeBtn.dispatch("click");
    expect(topBtn.classList.contains("hidden")).toBe(false);

    // P2-2: Keep Online active while paused shows honest Keep Online note in Quick Settings.
    const gwPowerAwake = mounted.api.powerAwake as unknown as {
      __pushState: (next: Record<string, unknown>) => void;
      __triggerNavigate: (target: {
        tab: string;
        focusSection?: string;
      }) => void;
    };
    gwPowerAwake.__pushState({
      mode: "prevent-app-suspension",
      pauseOnLowBattery: true,
      lowBatteryThresholdPercent: 20,
      effectiveState: "paused_manual",
      blocking: false,
      blockingMode: null,
      activeRunCount: 1,
      temporarilyPaused: true,
      battery: { supported: true, onBattery: false, percent: 80, isLow: false },
      debouncingRelease: false,
      keepOnlineActive: true,
    });
    expect(topBtn.classList.contains("hidden")).toBe(true);
    expect(mounted.byId.get("power-awake-status-detail")!.textContent).toBe(
      zhCN.gatewayConsole.powerAwakeStatusPausedKeepOnline,
    );

    // P2-D: Off mode while Keep Online is still enabled shows honest Keep Online note in Quick Settings.
    gwPowerAwake.__pushState({
      mode: "off",
      pauseOnLowBattery: true,
      lowBatteryThresholdPercent: 20,
      effectiveState: "off",
      blocking: false,
      blockingMode: null,
      activeRunCount: 0,
      temporarilyPaused: false,
      battery: { supported: true, onBattery: false, percent: 80, isLow: false },
      debouncingRelease: false,
      keepOnlineActive: true,
    });
    expect(topBtn.classList.contains("hidden")).toBe(true);
    expect(statusRow.classList.contains("hidden")).toBe(false);
    expect(resumeBtn.classList.contains("hidden")).toBe(true);
    expect(mounted.byId.get("power-awake-status-detail")!.textContent).toBe(
      zhCN.gatewayConsole.powerAwakeStatusOffKeepOnlineDetail,
    );

    // P2-6: Tray navigate event switches console directly to Quick Settings panel.
    gwPowerAwake.__triggerNavigate({
      tab: "settings",
      focusSection: "power-awake",
    });
    expect(
      mounted.byId.get("panel-settings")!.classList.contains("active"),
    ).toBe(true);
  });

  it("renders gracefully without throwing when resources snapshot fields and model list are null or bootstrap/poll IPCs reject", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const mounted = await mountGatewayConsoleScript({
        resourcesSnapshot: async () => ({
          host: null,
          summary: null,
          processes: null,
          coreServices: null,
        }),
        unifiedGatewayOverrides: {
          listModels: async () => null,
          getMetrics: async () => {
            throw new Error("metrics unavailable");
          },
        },
        catalogSnapshot: async () => ({
          available: true,
          airgapBlocked: false,
          models: null,
        }),
        airgapGetState: async () => null,
      });

      await mounted.navItems.get("resources")!.dispatch("click");
      await mounted.navItems.get("models")!.dispatch("click");
      await mounted.triggerPollTick();

      expect(mounted.byId.get("res-host-ram")!.textContent).toBe("—");
      expect(mounted.byId.get("res-host-cpu")!.textContent).toBe("—");
      expect(mounted.byId.get("res-app-rss")!.textContent).toBe("—");
      expect(mounted.byId.get("res-proc-count")!.textContent).toBe(
        "0 processes",
      );
      expect(mounted.byId.get("res-stopped-sub")!.textContent).toBe(
        "Service status unavailable",
      );
      expect(mounted.byId.get("stopped-services-grid")!.children).toHaveLength(
        6,
      );
      expect(collectText(mounted.byId.get("stopped-services-grid")!)).toContain(
        "Status unknown",
      );
      expect(mounted.byId.get("gw-models-heading")!.textContent).toBe(
        "Exposed Models (0)",
      );
      expect(mounted.byId.get("local-models-summary")!.textContent).toBe(
        "0 loaded · 0 installed",
      );
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("serializes concurrent double-clicks on rotateKey, LAN switch, gateway toggle, airgap, and powerAwake pause to exactly one IPC call", async () => {
    let releaseRotate!: (value: unknown) => void;
    let releaseLan!: (value: unknown) => void;
    let releasePause!: (value: unknown) => void;
    let releaseStop!: (value: unknown) => void;
    let releaseAirgap!: (value: unknown) => void;

    const mounted = await mountGatewayConsoleScript({
      unifiedGatewayOverrides: {
        rotateKey: () =>
          new Promise((resolve) => {
            releaseRotate = resolve;
          }),
        updateConfig: () =>
          new Promise((resolve) => {
            releaseLan = resolve;
          }),
        stop: () =>
          new Promise((resolve) => {
            releaseStop = resolve;
          }),
      },
      airgapSetEnabled: () =>
        new Promise((resolve) => {
          releaseAirgap = resolve;
        }),
      powerAwakeState: {
        mode: "prevent-app-suspension",
        pauseOnLowBattery: true,
        lowBatteryThresholdPercent: 20,
        effectiveState: "blocking",
        blocking: true,
        blockingMode: "prevent-app-suspension",
        activeRunCount: 1,
        temporarilyPaused: false,
        battery: {
          supported: true,
          onBattery: false,
          percent: 80,
          isLow: false,
        },
        debouncingRelease: false,
        keepOnlineActive: false,
      },
      powerAwakeSetTemporaryPause: () =>
        new Promise((resolve) => {
          releasePause = resolve;
        }),
    });

    // 1. Concurrent double-click on rotateKey confirm button
    await mounted.byId.get("btn-reset-key")!.dispatch("click");
    const confirmBtn = mounted.byId.get("btn-confirm-reset-key")!;
    const rotateClicks = Promise.all([
      confirmBtn.dispatch("click"),
      confirmBtn.dispatch("click"),
    ]);
    expect(mounted.api.unifiedGateway.rotateKey).toHaveBeenCalledTimes(1);
    expect(confirmBtn.disabled).toBe(true);
    expect(mounted.byId.get("btn-reset-key")!.disabled).toBe(true);
    releaseRotate({ ok: true, data: { apiKey: "sk-lx-rotated-once" } });
    await rotateClicks;
    expect(mounted.api.unifiedGateway.rotateKey).toHaveBeenCalledTimes(1);
    expect(confirmBtn.disabled).toBe(false);
    expect(mounted.byId.get("btn-reset-key")!.disabled).toBe(false);
    expect(mounted.byId.get("api-key-display")!.textContent).toBe(
      "sk-lx-rotated-once",
    );

    // 2. Concurrent double-click on LAN switch
    const lanSwitch = mounted.byId.get("switch-lan")!;
    const lanClicks = Promise.all([
      lanSwitch.dispatch("click"),
      lanSwitch.dispatch("click"),
    ]);
    expect(mounted.api.unifiedGateway.updateConfig).toHaveBeenCalledTimes(1);
    expect(lanSwitch.disabled).toBe(true);
    releaseLan({ ok: true, data: { lanEnabled: true, running: true } });
    await lanClicks;
    expect(mounted.api.unifiedGateway.updateConfig).toHaveBeenCalledTimes(1);
    expect(lanSwitch.disabled).toBe(false);

    // 3. Concurrent double-click on topbar powerAwake pause pill
    const awakeTopBtn = mounted.byId.get("btn-power-awake-top")!;
    const pauseClicks = Promise.all([
      awakeTopBtn.dispatch("click"),
      awakeTopBtn.dispatch("click"),
    ]);
    expect(mounted.api.powerAwake!.setTemporaryPause).toHaveBeenCalledTimes(1);
    releasePause({
      mode: "prevent-app-suspension",
      pauseOnLowBattery: true,
      effectiveState: "paused_manual",
      blocking: false,
      temporarilyPaused: true,
    });
    await pauseClicks;
    expect(mounted.api.powerAwake!.setTemporaryPause).toHaveBeenCalledTimes(1);

    // 4. Concurrent double-click on gateway start/stop button
    const gwToggle = mounted.byId.get("btn-gw-toggle")!;
    const toggleClicks = Promise.all([
      gwToggle.dispatch("click"),
      gwToggle.dispatch("click"),
    ]);
    expect(mounted.api.unifiedGateway.stop).toHaveBeenCalledTimes(1);
    expect(gwToggle.disabled).toBe(true);
    releaseStop({ ok: true, data: { running: false, daemonReachable: true } });
    await toggleClicks;
    expect(mounted.api.unifiedGateway.stop).toHaveBeenCalledTimes(1);
    expect(gwToggle.disabled).toBe(false);

    // 5. Concurrent click on topbar airgap pill + settings airgap switch
    const airgapClicks = Promise.all([
      mounted.byId.get("btn-airgap-top")!.dispatch("click"),
      mounted.byId.get("switch-settings-airgap")!.dispatch("click"),
    ]);
    expect(mounted.api.airgap.setEnabled).toHaveBeenCalledTimes(1);
    releaseAirgap({ enabled: true, blockedCount: 0 });
    await airgapClicks;
    expect(mounted.api.airgap.setEnabled).toHaveBeenCalledTimes(1);
  });

  it("catches rejected IPC calls on gateway toggle, rotateKey, LAN switch, and powerAwake pause, surfaces error toast, and releases locks", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const mounted = await mountGatewayConsoleScript({
        unifiedGatewayOverrides: {
          stop: async () => {
            throw new Error("IPC stop timeout");
          },
          rotateKey: async () => {
            throw new Error("Keystore write failed");
          },
          updateConfig: async () => {
            throw new Error("LAN bind rejected");
          },
        },
        powerAwakeState: {
          mode: "prevent-app-suspension",
          pauseOnLowBattery: true,
          lowBatteryThresholdPercent: 20,
          effectiveState: "blocking",
          blocking: true,
          blockingMode: "prevent-app-suspension",
          activeRunCount: 1,
          temporarilyPaused: false,
          battery: {
            supported: true,
            onBattery: false,
            percent: 80,
            isLow: false,
          },
          debouncingRelease: false,
          keepOnlineActive: false,
        },
        powerAwakeSetTemporaryPause: async () => {
          throw new Error("Power guard IPC timeout");
        },
      });
      const toast = mounted.byId.get("toast")!;

      const gwToggle = mounted.byId.get("btn-gw-toggle")!;
      await gwToggle.dispatch("click");
      expect(toast.textContent).toBe("Request failed.");
      expect(toast.classList.contains("danger")).toBe(true);
      expect(gwToggle.disabled).toBe(false);

      await mounted.byId.get("btn-reset-key")!.dispatch("click");
      await mounted.byId.get("btn-confirm-reset-key")!.dispatch("click");
      expect(toast.textContent).toBe("Request failed.");
      expect(toast.classList.contains("danger")).toBe(true);
      expect(mounted.byId.get("btn-reset-key")!.disabled).toBe(false);

      await mounted.byId.get("switch-lan")!.dispatch("click");
      expect(toast.textContent).toBe("Request failed.");
      expect(mounted.byId.get("switch-lan")!.disabled).toBe(false);

      await mounted.byId.get("btn-power-awake-top")!.dispatch("click");
      expect(toast.textContent).toBe("Request failed.");
      expect(mounted.byId.get("btn-power-awake-top")!.disabled).toBe(false);

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("closes #docs-modal and #reset-key-modal on Escape and backdrop click while restoring focus to the opener", async () => {
    const mounted = await mountGatewayConsoleScript({
      unifiedGatewayOverrides: {
        getSecret: async () => ({
          ok: true,
          data: { apiKey: "sk-lx-live-secret" },
        }),
      },
    });

    const openDocsBtn = mounted.byId.get("btn-open-docs")!;
    const closeDocsBtn = mounted.byId.get("btn-close-docs")!;
    const docsModal = mounted.byId.get("docs-modal")!;
    openDocsBtn.focus();
    await openDocsBtn.dispatch("click");
    expect(docsModal.classList.contains("hidden")).toBe(false);
    expect(mounted.document.activeElement).toBe(closeDocsBtn);

    await mounted.byId.get("btn-docs-reveal-key")!.dispatch("click");
    expect(mounted.byId.get("docs-code")!.textContent).toContain(
      "sk-lx-live-secret",
    );

    const preventDefault = vi.fn();
    await mounted.dispatchDocumentEvent("keydown", {
      key: "Escape",
      preventDefault,
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(docsModal.classList.contains("hidden")).toBe(true);
    expect(mounted.document.activeElement).toBe(openDocsBtn);

    // Reopening docs modal must not retain previously revealed secret
    await openDocsBtn.dispatch("click");
    expect(mounted.byId.get("docs-code")!.textContent).not.toContain(
      "sk-lx-live-secret",
    );
    await docsModal.dispatch("pointerdown", { target: docsModal });
    await docsModal.dispatch("click", { target: docsModal });
    expect(docsModal.classList.contains("hidden")).toBe(true);
    expect(mounted.document.activeElement).toBe(openDocsBtn);

    // Reset key modal Escape closes dialog without calling rotateKey and restores focus
    const openResetBtn = mounted.byId.get("btn-reset-key")!;
    const cancelResetBtn = mounted.byId.get("btn-cancel-reset-key")!;
    const resetModal = mounted.byId.get("reset-key-modal")!;
    openResetBtn.focus();
    await openResetBtn.dispatch("click");
    expect(resetModal.classList.contains("hidden")).toBe(false);
    expect(mounted.document.activeElement).toBe(cancelResetBtn);

    await mounted.dispatchDocumentEvent("keydown", {
      key: "Escape",
      preventDefault: vi.fn(),
    });
    expect(resetModal.classList.contains("hidden")).toBe(true);
    expect(mounted.document.activeElement).toBe(openResetBtn);
    expect(mounted.api.unifiedGateway.rotateKey).not.toHaveBeenCalled();
  });

  it("hardens Phase 3 standalone upgrade and catalog controls with synchronous IPC locks, Escape/backdrop modal focus restore, and reject error toasts", async () => {
    let releaseUpgrade!: (value: unknown) => void;
    let releaseDownload!: (value: unknown) => void;
    let releaseRemove!: (value: unknown) => void;

    const upgradeStandaloneToFull = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseUpgrade = resolve;
        }),
    );
    const downloadModel = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseDownload = resolve;
        }),
    );
    const removeModel = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseRemove = resolve;
        }),
    );

    const mounted = await mountGatewayConsoleScript({
      gatewayModeState: {
        appMode: "gateway",
        installKind: "standalone",
        phase: "gateway",
        stoppedServicesCount: 0,
        stoppedServices: [],
        estimatedSavedBytes: 0,
      },
      upgradeStandaloneToFull,
      unifiedGatewayOverrides: {
        listModels: async () => [
          {
            id: "qwen3.5-9b:4bit",
            name: "Qwen 3.5 9B",
            kind: "chat",
            capabilities: ["chat"],
            state: "idle",
            exposed: true,
          },
        ],
      },
      catalogSnapshot: async () => ({
        available: true,
        airgapBlocked: false,
        models: [
          {
            id: "llama3.2-3b:4bit",
            name: "Llama 3.2 3B",
            engine: "omlx",
            quant: "4bit",
            fits: true,
            installed: false,
            state: "available",
          },
        ],
      }),
      downloadModel,
      removeModel,
    });

    // 1. Escape closes #upgrade-full-modal and restores focus without invoking IPC
    const returnBtn = mounted.byId.get("btn-return-full")!;
    const upgradeModal = mounted.byId.get("upgrade-full-modal")!;
    returnBtn.focus();
    await returnBtn.dispatch("click");
    expect(upgradeModal.classList.contains("hidden")).toBe(false);
    expect(mounted.document.activeElement).toBe(
      mounted.byId.get("btn-cancel-upgrade-full"),
    );
    await mounted.dispatchDocumentEvent("keydown", {
      key: "Escape",
      preventDefault: vi.fn(),
    });
    expect(upgradeModal.classList.contains("hidden")).toBe(true);
    expect(mounted.document.activeElement).toBe(returnBtn);
    expect(upgradeStandaloneToFull).not.toHaveBeenCalled();

    // 2. Concurrent double-click on upgrade confirm invokes upgradeStandaloneToFull exactly once
    await returnBtn.dispatch("click");
    const confirmUpgradeBtn = mounted.byId.get("btn-confirm-upgrade-full")!;
    const upgradeClicks = Promise.all([
      confirmUpgradeBtn.dispatch("click"),
      confirmUpgradeBtn.dispatch("click"),
    ]);
    expect(upgradeStandaloneToFull).toHaveBeenCalledTimes(1);
    expect(confirmUpgradeBtn.disabled).toBe(true);
    expect(returnBtn.disabled).toBe(true);
    releaseUpgrade({
      ok: true,
      state: { appMode: "gateway", phase: "gateway" },
    });
    await upgradeClicks;
    expect(upgradeStandaloneToFull).toHaveBeenCalledTimes(1);
    expect(confirmUpgradeBtn.disabled).toBe(false);
    expect(returnBtn.disabled).toBe(false);

    // 3. Concurrent double-click on catalog install invokes downloadModel once
    await mounted.navItems.get("models")!.dispatch("click");
    const findByTestId = (
      root: FakeElement,
      target: string,
    ): FakeElement | undefined => {
      if (root.dataset.testid === target) return root;
      for (const child of root.children) {
        const found = findByTestId(child, target);
        if (found) return found;
      }
      return undefined;
    };
    const installBtn = findByTestId(
      mounted.byId.get("catalog-models-list")!,
      "install-catalog-model-llama3.2-3b:4bit",
    )!;
    const downloadClicks = Promise.all([
      installBtn.dispatch("click"),
      installBtn.dispatch("click"),
    ]);
    expect(downloadModel).toHaveBeenCalledTimes(1);
    releaseDownload({ ok: false, message: "Mirror busy" });
    await downloadClicks;
    expect(downloadModel).toHaveBeenCalledTimes(1);
    expect(mounted.byId.get("toast")!.textContent).toBe("Request failed.");

    // 4. Remove-model modal Escape restores focus; confirm double-click invokes removeModel once
    const findButtonByText = (
      root: FakeElement,
      label: string,
    ): FakeElement | undefined => {
      if (root.tagName === "BUTTON" && root.textContent === label) return root;
      for (const child of root.children) {
        const found = findButtonByText(child, label);
        if (found) return found;
      }
      return undefined;
    };
    const removeBtn = findButtonByText(
      mounted.byId.get("local-models-card")!,
      "Remove",
    )!;
    expect(removeBtn).toBeDefined();
    removeBtn.focus();
    await removeBtn.dispatch("click");
    const removeModal = mounted.byId.get("remove-model-modal")!;
    expect(removeModal.classList.contains("hidden")).toBe(false);
    expect(mounted.document.activeElement).toBe(
      mounted.byId.get("btn-cancel-remove-model"),
    );
    await mounted.dispatchDocumentEvent("keydown", {
      key: "Escape",
      preventDefault: vi.fn(),
    });
    expect(removeModal.classList.contains("hidden")).toBe(true);
    expect(mounted.document.activeElement).toBe(removeBtn);
    expect(removeModel).not.toHaveBeenCalled();

    await removeBtn.dispatch("click");
    const confirmRemoveBtn = mounted.byId.get("btn-confirm-remove-model")!;
    const removeClicks = Promise.all([
      confirmRemoveBtn.dispatch("click"),
      confirmRemoveBtn.dispatch("click"),
    ]);
    expect(removeModel).toHaveBeenCalledTimes(1);
    releaseRemove({
      ok: true,
      data: {
        catalog: { available: true, airgapBlocked: false, models: [] },
        models: [],
        status: { running: true, port: 23333 },
      },
    });
    await removeClicks;
    expect(removeModel).toHaveBeenCalledTimes(1);
  });

  it("renders honest Zero-DB standalone mode UI, direct catalog downloads, upgrade modal, and /v1/images/generations docs", async () => {
    const upgradeStandaloneToFull = vi.fn(async () => ({
      ok: true,
      state: {
        appMode: "gateway",
        installKind: "standalone",
        phase: "gateway",
        stoppedServicesCount: 0,
        stoppedServices: [],
        estimatedSavedBytes: 0,
        updatedAt: "2026-12-27T01:00:00Z",
      },
    }));
    const downloadModel = vi.fn(async () => ({
      ok: true,
      data: {
        available: true,
        airgapBlocked: false,
        models: [
          {
            id: "qwen3.5-9b:4bit",
            name: "Qwen 3.5 9B",
            engine: "omlx",
            quant: "4bit",
            downloadBytes: 5_800_000_000,
            memoryBytes: 7_400_000_000,
            fits: true,
            recommended: true,
            installed: false,
            state: "downloading",
            downloadPercent: 42,
            speedBps: 52_000_000,
          },
        ],
      },
    }));
    const cancelModelDownload = vi.fn(async () => ({
      ok: true,
      data: {
        available: true,
        airgapBlocked: false,
        models: [
          {
            id: "qwen3.5-9b:4bit",
            name: "Qwen 3.5 9B",
            engine: "omlx",
            quant: "4bit",
            downloadBytes: 5_800_000_000,
            memoryBytes: 7_400_000_000,
            fits: true,
            recommended: true,
            installed: false,
            state: "available",
          },
        ],
      },
    }));

    const mounted = await mountGatewayConsoleScript({
      language: "zh-CN",
      gatewayModeState: {
        appMode: "gateway",
        installKind: "standalone",
        phase: "gateway",
        stoppedServicesCount: 0,
        stoppedServices: [],
        estimatedSavedBytes: 0,
      },
      upgradeStandaloneToFull,
      catalogSnapshot: async () => ({
        available: true,
        airgapBlocked: false,
        models: [
          {
            id: "qwen3.5-9b:4bit",
            name: "Qwen 3.5 9B",
            engine: "omlx",
            quant: "4bit",
            downloadBytes: 5_800_000_000,
            memoryBytes: 7_400_000_000,
            fits: true,
            recommended: true,
            installed: false,
            state: "available",
          },
        ],
      }),
      downloadModel,
      cancelModelDownload,
      removeModel: async () => ({ ok: true }),
      resourcesSnapshot: async () => ({
        host: {
          ramUsedBytes: 12 * 1024 ** 3,
          ramTotalBytes: 64 * 1024 ** 3,
          loadAvg: [0.85],
          cpuCores: 16,
          memoryPressure: "normal",
        },
        summary: {
          totalLingerXMemoryBytes: 145 * 1024 ** 2,
          totalProcessCount: 3,
        },
        coreServices: [],
        processes: [],
      }),
    });

    // Honest Zero-DB topbar & resources (no fake "6 services stopped" or "720 MB saved").
    expect(mounted.byId.get("brand-badge-label")!.textContent).toBe(
      zhCN.gatewayConsole.brandBadgeStandalone,
    );
    expect(mounted.byId.get("memory-capsule-text")!.textContent).toBe(
      zhCN.gatewayConsole.memoryCapsuleStandalone.replace("{used}", "145 MB"),
    );
    expect(mounted.byId.get("memory-capsule-text")!.textContent).not.toBe(
      zhCN.gatewayConsole.memoryCapsule
        .replace("{used}", "145 MB")
        .replace("{saved}", "720 MB")
        .replace("{count}", "6"),
    );
    expect(mounted.byId.get("btn-return-full-label")!.textContent).toBe(
      zhCN.gatewayConsole.upgradeToFull,
    );
    expect(
      mounted.byId.get("stopped-services-card")!.classList.contains("hidden"),
    ).toBe(true);
    expect(
      mounted.byId.get("standalone-runtime-card")!.classList.contains("hidden"),
    ).toBe(false);
    expect(mounted.byId.get("res-saved-mem")!.textContent).toBe(
      zhCN.gatewayConsole.resourcesStandaloneModeValue,
    );

    // Endpoints list includes /v1/images/generations.
    const endpointsText = collectText(mounted.byId.get("endpoint-list")!);
    expect(endpointsText).toContain("/v1/images/generations");

    // Docs modal includes previous_response_id and /v1/images/generations in curl preset.
    await mounted.byId.get("btn-open-docs")!.dispatch("click");
    const curlTab = mounted.presetButtons.find(
      (el) => el.getAttribute("data-preset") === "curl",
    )!;
    await curlTab.dispatch("click");
    const docsCode = mounted.byId.get("docs-code")!.textContent;
    expect(docsCode).toContain("previous_response_id");
    expect(docsCode).toContain("/images/generations");
    await mounted.byId.get("btn-close-docs")!.dispatch("click");

    // Local Models tab fetches installable catalog and starts download.
    const modelsNav = mounted.navItems.get("models")!;
    await modelsNav.dispatch("click");
    await new Promise((r) => setTimeout(r, 10));
    const catalogList = mounted.byId.get("catalog-models-list")!;
    const catalogText = collectText(catalogList);
    expect(catalogText).toContain("Qwen 3.5 9B");
    expect(catalogText).toContain(zhCN.gatewayConsole.catalogRecommended);
    const findByTestId = (
      root: FakeElement,
      target: string,
    ): FakeElement | undefined => {
      if (root.dataset.testid === target) return root;
      for (const child of root.children) {
        const found = findByTestId(child, target);
        if (found) return found;
      }
      return undefined;
    };
    const installBtn = findByTestId(
      catalogList,
      "install-catalog-model-qwen3.5-9b:4bit",
    )!;
    expect(installBtn).toBeDefined();
    await installBtn.dispatch("click");
    await new Promise((r) => setTimeout(r, 10));
    expect(downloadModel).toHaveBeenCalledWith("qwen3.5-9b:4bit");
    // Catalog must remain populated with downloading progress after clicking Install (P1-1).
    const afterInstallText = collectText(catalogList);
    expect(afterInstallText).toContain("Qwen 3.5 9B");
    expect(afterInstallText).toContain("42%");
    expect(afterInstallText).toContain(zhCN.gatewayConsole.catalogFits);
    expect(afterInstallText).not.toContain(
      zhCN.gatewayConsole.catalogUnavailable,
    );

    // Topbar button opens upgrade confirmation modal; confirming invokes upgradeStandaloneToFull.
    await mounted.byId.get("btn-return-full")!.dispatch("click");
    expect(
      mounted.byId.get("upgrade-full-modal")!.classList.contains("hidden"),
    ).toBe(false);
    await mounted.byId.get("btn-confirm-upgrade-full")!.dispatch("click");
    expect(upgradeStandaloneToFull).toHaveBeenCalledTimes(1);
    expect(
      mounted.byId.get("upgrade-full-modal")!.classList.contains("hidden"),
    ).toBe(true);
  });

  it("renders real Go control.sock catalog JSON through UnifiedGatewayBridge across install and cancel without clearing catalog (P1-1)", async () => {
    const goCatalogIdle = {
      available: true,
      airgap_blocked: false,
      models: [
        {
          id: "qwen3.5-9b:4bit",
          name: "Qwen 3.5 9B",
          kind: "llm",
          capabilities: ["chat", "reasoning"],
          state: "absent",
          installed: false,
          engine: "omlx",
          quant: "4bit",
          context_tokens: 32768,
          download_bytes: 5_800_000_000,
          memory_bytes: 7_400_000_000,
          fit: "unified",
          downloadable: true,
          recommended: true,
          best_for_host: true,
          exposed: true,
        },
        {
          id: "giant-72b:4bit",
          name: "Giant 72B",
          kind: "llm",
          capabilities: ["chat"],
          state: "failed",
          installed: false,
          engine: "omlx",
          quant: "4bit",
          fit: "none",
          downloadable: true,
          recommended: false,
          best_for_host: false,
          exposed: true,
          error: {
            code: "DOWNLOAD_FAILED",
            detail: "Mirror timeout during weight download",
          },
        },
      ],
    };
    const goCatalogDownloading = {
      available: true,
      airgap_blocked: false,
      models: [
        {
          ...goCatalogIdle.models[0],
          state: "downloading",
          download: {
            step: "downloading",
            done_bytes: 2_900_000_000,
            total_bytes: 5_800_000_000,
            bytes_per_second: 84_000_000,
            percent: 50,
          },
        },
        goCatalogIdle.models[1],
      ],
    };

    let catalog: unknown = goCatalogIdle;
    const bridge = new UnifiedGatewayBridge({
      requestDaemon: async (method, reqPath) => {
        if (
          method === "GET" &&
          reqPath.startsWith("/v1/unified-gateway/catalog")
        ) {
          return { status: 200, body: { ok: true, data: catalog } };
        }
        if (
          method === "POST" &&
          reqPath === "/v1/unified-gateway/models/download"
        ) {
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                catalog: goCatalogDownloading,
                models: [],
                status: { running: true, port: 23333 },
              },
            },
          };
        }
        if (
          method === "POST" &&
          reqPath === "/v1/unified-gateway/models/cancel-download"
        ) {
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                catalog: goCatalogIdle,
                models: [],
                status: { running: true, port: 23333 },
              },
            },
          };
        }
        throw new Error(`unexpected daemon request ${method} ${reqPath}`);
      },
    });

    const mounted = await mountGatewayConsoleScript({
      language: "zh-CN",
      gatewayModeState: {
        appMode: "gateway",
        installKind: "standalone",
        phase: "gateway",
        stoppedServicesCount: 0,
        stoppedServices: [],
        estimatedSavedBytes: 0,
      },
      catalogSnapshot: () => bridge.getCatalog(false),
      downloadModel: (id) => bridge.downloadModel(id),
      cancelModelDownload: (id) => bridge.cancelModelDownload(id),
    });

    await mounted.navItems.get("models")!.dispatch("click");
    await new Promise((r) => setTimeout(r, 15));

    const catalogList = mounted.byId.get("catalog-models-list")!;
    const initialText = collectText(catalogList);
    expect(initialText).toContain("Qwen 3.5 9B");
    expect(initialText).toContain(zhCN.gatewayConsole.catalogFits);
    expect(initialText).toContain("Giant 72B");
    expect(initialText).toContain(zhCN.gatewayConsole.catalogTight);
    expect(initialText).toContain(zhCN.gatewayConsole.errUnknownAction);
    expect(initialText).not.toContain("[object Object]");

    const findByTestId = (
      root: FakeElement,
      target: string,
    ): FakeElement | undefined => {
      if (root.dataset.testid === target) return root;
      for (const child of root.children) {
        const found = findByTestId(child, target);
        if (found) return found;
      }
      return undefined;
    };
    const findButtonByText = (
      root: FakeElement,
      label: string,
    ): FakeElement | undefined => {
      if (root.tagName === "BUTTON" && root.textContent === label) return root;
      for (const child of root.children) {
        const found = findButtonByText(child, label);
        if (found) return found;
      }
      return undefined;
    };

    const installBtn = findByTestId(
      catalogList,
      "install-catalog-model-qwen3.5-9b:4bit",
    )!;
    await installBtn.dispatch("click");
    await new Promise((r) => setTimeout(r, 15));

    const downloadingText = collectText(catalogList);
    expect(downloadingText).toContain("Qwen 3.5 9B");
    expect(downloadingText).toContain("50%");
    expect(downloadingText).toContain(zhCN.gatewayConsole.actionCancelDownload);
    expect(downloadingText).not.toContain(
      zhCN.gatewayConsole.catalogUnavailable,
    );

    const cancelBtn = findButtonByText(
      catalogList,
      zhCN.gatewayConsole.actionCancelDownload,
    )!;
    expect(cancelBtn).toBeDefined();
    catalog = goCatalogDownloading;
    for (const percent of [60, 77]) {
      const model = goCatalogDownloading.models[0]!;
      if (!("download" in model)) throw new Error("Missing progress");
      model.download.percent = percent;
      await mounted.triggerPollTick();
      expect(collectText(catalogList)).toContain(`${percent}%`);
      expect(
        findButtonByText(catalogList, zhCN.gatewayConsole.actionCancelDownload),
      ).toBe(cancelBtn);
    }
    await cancelBtn.dispatch("click");
    await new Promise((r) => setTimeout(r, 15));

    const cancelledText = collectText(catalogList);
    expect(cancelledText).toContain("Qwen 3.5 9B");
    expect(cancelledText).toContain(zhCN.gatewayConsole.actionInstallModel);
    expect(cancelledText).not.toContain(zhCN.gatewayConsole.catalogUnavailable);
  });

  it("restores modal focus to a connected control when replaceChildren() detaches the opener on Confirm Remove or background poll re-render (P2-1)", async () => {
    let modelsList = [
      {
        id: "qwen3.5-9b:4bit",
        name: "Qwen 3.5 9B",
        kind: "chat",
        capabilities: ["chat"],
        state: "idle",
        exposed: true,
      },
    ];
    const removeModel = vi.fn(async () => {
      modelsList = [];
      return {
        ok: true,
        data: {
          catalog: { available: true, airgapBlocked: false, models: [] },
          models: [],
          status: { running: true, port: 23333 },
        },
      };
    });

    const mounted = await mountGatewayConsoleScript({
      unifiedGatewayOverrides: {
        listModels: async () => modelsList,
      },
      catalogSnapshot: async () => ({
        available: true,
        airgapBlocked: false,
        models: [],
      }),
      removeModel,
    });

    const findButtonByText = (
      root: FakeElement,
      label: string,
    ): FakeElement | undefined => {
      if (root.tagName === "BUTTON" && root.textContent === label) return root;
      for (const child of root.children) {
        const found = findButtonByText(child, label);
        if (found) return found;
      }
      return undefined;
    };

    const modelsCard = mounted.byId.get("local-models-card")!;
    const removeModal = mounted.byId.get("remove-model-modal")!;
    const refreshModelsBtn = mounted.byId.get("btn-refresh-models")!;

    await mounted.navItems.get("models")!.dispatch("click");

    // 1. Background 5s poll detaches original Remove button while modal is open -> Escape restores focus to refreshed connected Remove button
    const initialRemoveBtn = findButtonByText(modelsCard, "Remove")!;
    expect(initialRemoveBtn.isConnected).toBe(true);
    initialRemoveBtn.focus();
    await initialRemoveBtn.dispatch("click");
    expect(removeModal.classList.contains("hidden")).toBe(false);

    await mounted.triggerPollTick();
    expect(initialRemoveBtn.isConnected).toBe(false);
    const refreshedRemoveBtn = findButtonByText(modelsCard, "Remove")!;
    expect(refreshedRemoveBtn).toBeDefined();
    expect(refreshedRemoveBtn).not.toBe(initialRemoveBtn);
    expect(refreshedRemoveBtn.isConnected).toBe(true);

    await mounted.dispatchDocumentEvent("keydown", {
      key: "Escape",
      preventDefault: vi.fn(),
    });
    expect(removeModal.classList.contains("hidden")).toBe(true);
    expect(mounted.document.activeElement).toBe(refreshedRemoveBtn);
    expect(mounted.document.activeElement?.isConnected).toBe(true);

    // 2. Background poll detaches original Remove button while modal is open -> Cancel also restores focus to connected Remove button
    refreshedRemoveBtn.focus();
    await refreshedRemoveBtn.dispatch("click");
    await mounted.triggerPollTick();
    expect(refreshedRemoveBtn.isConnected).toBe(false);
    const thirdRemoveBtn = findButtonByText(modelsCard, "Remove")!;
    expect(thirdRemoveBtn.isConnected).toBe(true);

    await mounted.byId.get("btn-cancel-remove-model")!.dispatch("click");
    expect(removeModal.classList.contains("hidden")).toBe(true);
    expect(mounted.document.activeElement).toBe(thirdRemoveBtn);
    expect(mounted.document.activeElement?.isConnected).toBe(true);

    // 3. Confirm Remove deletes model and detaches trigger via replaceChildren() -> focus lands on connected fallback (#btn-refresh-models)
    thirdRemoveBtn.focus();
    await thirdRemoveBtn.dispatch("click");
    expect(removeModal.classList.contains("hidden")).toBe(false);
    await mounted.byId.get("btn-confirm-remove-model")!.dispatch("click");
    expect(removeModel).toHaveBeenCalledWith("qwen3.5-9b:4bit");
    expect(thirdRemoveBtn.isConnected).toBe(false);
    expect(removeModal.classList.contains("hidden")).toBe(true);
    expect(mounted.document.activeElement).toBe(refreshModelsBtn);
    expect(mounted.document.activeElement?.isConnected).toBe(true);

    // 4. Other modal close handlers (#docs-modal, #reset-key-modal, #upgrade-full-modal) guard detached triggers via isConnected
    await mounted.navItems.get("gateway")!.dispatch("click");
    const transientTrigger = mounted.document.createElement("button");
    mounted.byId.get("panel-gateway")!.appendChild(transientTrigger);
    expect(transientTrigger.isConnected).toBe(true);

    transientTrigger.focus();
    await mounted.byId.get("btn-open-docs")!.dispatch("click");
    mounted.byId.get("panel-gateway")!.replaceChildren();
    expect(transientTrigger.isConnected).toBe(false);
    await mounted.byId.get("btn-close-docs")!.dispatch("click");
    expect(mounted.document.activeElement).toBe(
      mounted.byId.get("btn-open-docs"),
    );
    expect(mounted.document.activeElement?.isConnected).toBe(true);

    const transientResetTrigger = mounted.document.createElement("button");
    mounted.byId.get("panel-gateway")!.appendChild(transientResetTrigger);
    transientResetTrigger.focus();
    await mounted.byId.get("btn-reset-key")!.dispatch("click");
    mounted.byId.get("panel-gateway")!.replaceChildren();
    expect(transientResetTrigger.isConnected).toBe(false);
    await mounted.byId.get("btn-cancel-reset-key")!.dispatch("click");
    expect(mounted.document.activeElement).toBe(
      mounted.byId.get("btn-reset-key"),
    );
    expect(mounted.document.activeElement?.isConnected).toBe(true);

    await mounted.navItems.get("resources")!.dispatch("click");
    const transientUpgradeTrigger = mounted.document.createElement("button");
    mounted.byId.get("panel-resources")!.appendChild(transientUpgradeTrigger);
    transientUpgradeTrigger.focus();
    await mounted.byId.get("btn-resources-upgrade-full")!.dispatch("click");
    mounted.byId.get("panel-resources")!.replaceChildren();
    expect(transientUpgradeTrigger.isConnected).toBe(false);
    await mounted.byId.get("btn-cancel-upgrade-full")!.dispatch("click");
    expect(mounted.document.activeElement).toBe(
      mounted.byId.get("btn-return-full"),
    );
    expect(mounted.document.activeElement?.isConnected).toBe(true);
  });

  it("handles self-cyclic and mutual-cyclic process trees in renderResourcesSection() without throwing RangeError (P2-2)", async () => {
    const selfCycle: Record<string, unknown> = {
      name: "linger-daemon",
      role: "daemon",
      pid: 101,
      memoryBytes: 200 * 1024 * 1024,
      cpuPct: 3.2,
    };
    selfCycle.children = [selfCycle];

    const mutualA: Record<string, unknown> = {
      name: "omlx-worker-a",
      role: "inference",
      pid: 202,
      memoryBytes: 512 * 1024 * 1024,
      cpuPct: 14.5,
    };
    const leafChild: Record<string, unknown> = {
      name: "omlx-leaf",
      role: "inference",
      pid: 204,
      memoryBytes: 64 * 1024 * 1024,
      cpuPct: 1.0,
      children: [],
    };
    const mutualB: Record<string, unknown> = {
      name: "omlx-worker-b",
      role: "inference",
      pid: 203,
      memoryBytes: 256 * 1024 * 1024,
      cpuPct: 8.1,
      children: [mutualA, leafChild],
    };
    mutualA.children = [mutualB];

    const mounted = await mountGatewayConsoleScript({
      resourcesSnapshot: async () => ({
        host: {
          ramUsedBytes: 12 * 1024 ** 3,
          ramTotalBytes: 32 * 1024 ** 3,
          loadAvg: [1.1],
          cpuCores: 10,
          memoryPressure: "normal",
        },
        summary: {
          totalLingerXMemoryBytes: 1032 * 1024 * 1024,
          totalProcessCount: 4,
        },
        coreServices: [],
        processes: [selfCycle, mutualA],
      }),
    });

    const tbody = mounted.byId.get("resources-tbody")!;
    expect(tbody.children).toHaveLength(4);
    const renderedText = collectText(tbody);
    expect(renderedText).toContain("linger-daemon");
    expect(renderedText).toContain("omlx-worker-a");
    expect(renderedText).toContain("omlx-worker-b");
    expect(renderedText).toContain("omlx-leaf");
  });

  it("ignores Escape keydown while IME composition is active (isComposing or keyCode 229) (P3-1)", async () => {
    const mounted = await mountGatewayConsoleScript({});
    const openDocsBtn = mounted.byId.get("btn-open-docs")!;
    const docsModal = mounted.byId.get("docs-modal")!;

    openDocsBtn.focus();
    await openDocsBtn.dispatch("click");
    expect(docsModal.classList.contains("hidden")).toBe(false);

    const preventComposing = vi.fn();
    await mounted.dispatchDocumentEvent("keydown", {
      key: "Escape",
      isComposing: true,
      keyCode: 27,
      preventDefault: preventComposing,
    });
    expect(docsModal.classList.contains("hidden")).toBe(false);
    expect(preventComposing).not.toHaveBeenCalled();

    const preventIme229 = vi.fn();
    await mounted.dispatchDocumentEvent("keydown", {
      key: "Escape",
      isComposing: false,
      keyCode: 229,
      preventDefault: preventIme229,
    });
    expect(docsModal.classList.contains("hidden")).toBe(false);
    expect(preventIme229).not.toHaveBeenCalled();

    const preventNormal = vi.fn();
    await mounted.dispatchDocumentEvent("keydown", {
      key: "Escape",
      isComposing: false,
      keyCode: 27,
      preventDefault: preventNormal,
    });
    expect(docsModal.classList.contains("hidden")).toBe(true);
    expect(preventNormal).toHaveBeenCalledTimes(1);
    expect(mounted.document.activeElement).toBe(openDocsBtn);
  });

  it("does not dismiss modals on drag-selection release onto backdrop, and closes only on genuine backdrop click (P3-2)", async () => {
    const mounted = await mountGatewayConsoleScript({
      gatewayModeState: {
        appMode: "gateway",
        installKind: "standalone",
        phase: "gateway",
        stoppedServicesCount: 0,
        stoppedServices: [],
        estimatedSavedBytes: 0,
      },
      unifiedGatewayOverrides: {
        listModels: async () => [
          {
            id: "qwen3.5-9b:4bit",
            name: "Qwen 3.5 9B",
            kind: "chat",
            capabilities: ["chat"],
            state: "idle",
            exposed: true,
          },
        ],
      },
      removeModel: async () => ({ ok: true }),
    });

    const findButtonByText = (
      root: FakeElement,
      label: string,
    ): FakeElement | undefined => {
      if (root.tagName === "BUTTON" && root.textContent === label) return root;
      for (const child of root.children) {
        const found = findButtonByText(child, label);
        if (found) return found;
      }
      return undefined;
    };

    const modalCases: Array<{
      modalId: string;
      open: () => Promise<void>;
      panelChild: FakeElement;
    }> = [
      {
        modalId: "docs-modal",
        open: async () => {
          mounted.byId.get("btn-open-docs")!.focus();
          await mounted.byId.get("btn-open-docs")!.dispatch("click");
        },
        panelChild: mounted.byId.get("docs-code")!,
      },
      {
        modalId: "reset-key-modal",
        open: async () => {
          mounted.byId.get("btn-reset-key")!.focus();
          await mounted.byId.get("btn-reset-key")!.dispatch("click");
        },
        panelChild: mounted.byId.get("reset-key-modal-title")!,
      },
      {
        modalId: "upgrade-full-modal",
        open: async () => {
          mounted.byId.get("btn-return-full")!.focus();
          await mounted.byId.get("btn-return-full")!.dispatch("click");
        },
        panelChild: mounted.byId.get("upgrade-full-modal-title")!,
      },
      {
        modalId: "remove-model-modal",
        open: async () => {
          const rmBtn = findButtonByText(
            mounted.byId.get("local-models-card")!,
            "Remove",
          )!;
          rmBtn.focus();
          await rmBtn.dispatch("click");
        },
        panelChild: mounted.byId.get("remove-model-body")!,
      },
    ];

    for (const tc of modalCases) {
      const modal = mounted.byId.get(tc.modalId)!;
      await tc.open();
      expect(modal.classList.contains("hidden")).toBe(false);

      // Drag-selection release: press starts inside panel, mouse released on backdrop
      await modal.dispatch("pointerdown", { target: tc.panelChild });
      await modal.dispatch("mousedown", { target: tc.panelChild });
      await modal.dispatch("click", { target: modal });
      expect(modal.classList.contains("hidden")).toBe(false);

      // Bare click without backdrop press also stays open
      await modal.dispatch("click", { target: modal });
      expect(modal.classList.contains("hidden")).toBe(false);

      // Genuine backdrop click: press starts on backdrop and clicks backdrop
      await modal.dispatch("pointerdown", { target: modal });
      await modal.dispatch("mousedown", { target: modal });
      await modal.dispatch("click", { target: modal });
      expect(modal.classList.contains("hidden")).toBe(true);
      expect(mounted.document.activeElement?.isConnected).toBe(true);
    }
  });

  describe("Chaos QA R12 P1 #3139 regressions (API key rotation clipboard & IPC error formatting)", () => {
    it("writes the rotated API key to the clipboard before showing toastCopied and never double-toasts", async () => {
      const toastHistory: Array<{ text: string; danger: boolean }> = [];
      const mounted = await mountGatewayConsoleScript({
        waitForBootstrap: true,
        unifiedGatewayOverrides: {
          rotateKey: async () => ({
            ok: true,
            data: {
              apiKey: "sk-lx-rotated-demo-9999",
              maskedKey: "sk-lx-****9999",
            },
          }),
        },
      });
      const toast = mounted.byId.get("toast")!;
      let prevText = toast.textContent;
      Object.defineProperty(toast, "textContent", {
        get: () => prevText,
        set: (val: string) => {
          prevText = val;
          toastHistory.push({
            text: val,
            danger: toast.classList.contains("danger"),
          });
        },
      });

      await mounted.byId.get("btn-reset-key")!.dispatch("click");
      await mounted.byId.get("btn-confirm-reset-key")!.dispatch("click");

      expect(mounted.api.clipboard?.writeText).toHaveBeenCalledTimes(1);
      expect(mounted.api.clipboard?.writeText).toHaveBeenCalledWith(
        "sk-lx-rotated-demo-9999",
      );
      expect(mounted.byId.get("api-key-display")!.textContent).toBe(
        "sk-lx-rotated-demo-9999",
      );
      expect(toast.textContent).toBe("Copied to clipboard.");
      expect(toast.classList.contains("hidden")).toBe(false);
      expect(toast.classList.contains("danger")).toBe(false);
      expect(toastHistory).toHaveLength(1);
    });

    it.each([
      {
        label: "clipboard write rejects",
        clipboardWriteText: async () => {
          throw new Error("Clipboard locked");
        },
        rotateResult: {
          ok: true,
          data: { apiKey: "sk-lx-rotated-demo-9999" },
        },
        expectedCalls: 1,
        expectedDisplay: "sk-lx-rotated-demo-9999",
      },
      {
        label: "clipboard write returns false",
        clipboardWriteText: async () => false,
        rotateResult: {
          ok: true,
          data: { apiKey: "sk-lx-rotated-demo-9999" },
        },
        expectedCalls: 1,
        expectedDisplay: "sk-lx-rotated-demo-9999",
      },
      {
        label: "clipboard bridge is unavailable",
        clipboardWriteText: null,
        rotateResult: {
          ok: true,
          data: { apiKey: "sk-lx-rotated-demo-9999" },
        },
        expectedCalls: 0,
        expectedDisplay: "sk-lx-rotated-demo-9999",
      },
      {
        label: "rotateKey succeeds without returning an apiKey string",
        clipboardWriteText: async () => true,
        rotateResult: {
          ok: true,
          data: {},
        },
        expectedCalls: 0,
        expectedDisplay: "sk-lx-****1234",
      },
    ])(
      "shows honest rotated toast (never toastCopied) when $label",
      async ({
        clipboardWriteText,
        rotateResult,
        expectedCalls,
        expectedDisplay,
      }) => {
        for (const language of ["en", "zh-CN"] as const) {
          const mounted = await mountGatewayConsoleScript({
            language,
            waitForBootstrap: true,
            clipboardWriteText,
            unifiedGatewayOverrides: {
              rotateKey: async () => rotateResult,
            },
          });
          const toast = mounted.byId.get("toast")!;
          let toastWrites = 0;
          let currentText = toast.textContent;
          Object.defineProperty(toast, "textContent", {
            get: () => currentText,
            set: (val: string) => {
              currentText = val;
              toastWrites += 1;
            },
          });

          await mounted.byId.get("btn-reset-key")!.dispatch("click");
          await mounted.byId.get("btn-confirm-reset-key")!.dispatch("click");

          if (mounted.api.clipboard?.writeText) {
            expect(mounted.api.clipboard.writeText).toHaveBeenCalledTimes(
              expectedCalls,
            );
          }
          expect(mounted.byId.get("api-key-display")!.textContent).toBe(
            expectedDisplay,
          );
          expect(toastWrites).toBe(1);
          expect(toast.textContent).not.toBe("Copied to clipboard.");
          expect(toast.textContent).not.toBe(zhCN.gatewayConsole.toastCopied);
          expect(toast.textContent).toBe(
            language === "zh-CN"
              ? (zhCN.gatewayConsole as Record<string, string>).toastKeyRotated
              : "API key rotated.",
          );
          expect(toast.classList.contains("danger")).toBe(false);
        }
      },
    );

    it("formats structured IPC errors, empty/whitespace responses, cyclic objects, and primitives across gateway actions without ever rendering [object Object]", async () => {
      const cyclicError: Record<string, unknown> = { ok: false };
      cyclicError.error = cyclicError;
      const cyclicMessage: Record<string, unknown> = { ok: false };
      cyclicMessage.message = cyclicMessage;
      const nullProto = Object.create(null) as Record<string, unknown>;
      nullProto.ok = false;

      const cases: Array<{
        name: string;
        payload: unknown;
        mode: "return" | "throw";
        expectedEn: string;
      }> = [
        {
          name: "bare { ok: false }",
          payload: { ok: false },
          mode: "return",
          expectedEn: "Request failed.",
        },
        {
          name: "code-only { ok: false, code }",
          payload: { ok: false, code: "DAEMON_UNREACHABLE" },
          mode: "return",
          expectedEn: "Gateway unavailable",
        },
        {
          name: "string error field",
          payload: { ok: false, error: "Port busy" },
          mode: "return",
          expectedEn: "Request failed.",
        },
        {
          name: "nested error.message object",
          payload: { ok: false, error: { message: "Nested" } },
          mode: "return",
          expectedEn: "Request failed.",
        },
        {
          name: "detail field",
          payload: { ok: false, detail: "Socket closed" },
          mode: "return",
          expectedEn: "Request failed.",
        },
        {
          name: "reason field",
          payload: { ok: false, reason: "Airgap active" },
          mode: "return",
          expectedEn: "Request failed.",
        },
        {
          name: "whitespace-only message falls back cleanly",
          payload: { ok: false, message: "   " },
          mode: "return",
          expectedEn: "Request failed.",
        },
        {
          name: "whitespace message with code uses code",
          payload: { ok: false, message: "   ", code: "PORT_IN_USE" },
          mode: "return",
          expectedEn: "Port must be an integer between 1024 and 65535.",
        },
        {
          name: "literal [object Object] message string is sanitized",
          payload: { ok: false, message: "[object Object]" },
          mode: "return",
          expectedEn: "Request failed.",
        },
        {
          name: "prefixed [object Object] message string is sanitized",
          payload: {
            ok: false,
            message: "Standalone daemon failed: [object Object]",
          },
          mode: "return",
          expectedEn: "Request failed.",
        },
        {
          name: "Error message ending in [object Object] is sanitized",
          payload: new Error("Error: [object Object]"),
          mode: "throw",
          expectedEn: "Request failed.",
        },
        {
          name: "contaminated multi-error message falls through to valid error field",
          payload: {
            ok: false,
            message: "First: [object Object]; Second: [object Object]",
            error: "Port 23333 already bound",
          },
          mode: "return",
          expectedEn: "Request failed.",
        },
        {
          name: "contaminated message and error fall through to valid code",
          payload: {
            ok: false,
            message: "Outer: [object Object]",
            error: "Inner: [object Object]",
            code: "DAEMON_UNREACHABLE",
          },
          mode: "return",
          expectedEn: "Gateway unavailable",
        },
        {
          name: "cyclic error object",
          payload: cyclicError,
          mode: "return",
          expectedEn: "Request failed.",
        },
        {
          name: "cyclic message object",
          payload: cyclicMessage,
          mode: "throw",
          expectedEn: "Request failed.",
        },
        {
          name: "null-prototype object",
          payload: nullProto,
          mode: "throw",
          expectedEn: "Request failed.",
        },
        {
          name: "Error instance",
          payload: new Error("boom"),
          mode: "throw",
          expectedEn: "Request failed.",
        },
        {
          name: "thrown array",
          payload: ["unexpected"],
          mode: "throw",
          expectedEn: "Request failed.",
        },
        {
          name: "thrown function",
          payload: () => "noop",
          mode: "throw",
          expectedEn: "Request failed.",
        },
        {
          name: "null response",
          payload: null,
          mode: "return",
          expectedEn: "Request failed.",
        },
        {
          name: "undefined rejection",
          payload: undefined,
          mode: "throw",
          expectedEn: "Request failed.",
        },
      ];

      let currentCase = cases[0]!;
      const respond = async () => {
        if (currentCase.mode === "throw") {
          return Promise.reject(currentCase.payload);
        }
        return currentCase.payload;
      };

      const mounted = await mountGatewayConsoleScript({
        waitForBootstrap: true,
        exitGateway: respond,
        networkSnapshot: async () => [],
        unifiedGatewayOverrides: {
          stop: respond,
          updateConfig: respond,
          getSecret: respond,
          rotateKey: respond,
        },
      });
      const toast = mounted.byId.get("toast")!;
      let toastWrites = 0;
      let currentToastText = toast.textContent;
      Object.defineProperty(toast, "textContent", {
        get: () => currentToastText,
        set: (val: string) => {
          currentToastText = val;
          toastWrites += 1;
        },
      });

      for (const tc of cases) {
        currentCase = tc;
        const writesBefore = toastWrites;
        const stopCallsBefore =
          mounted.api.unifiedGateway.stop.mock.calls.length;
        toast.classList.add("hidden");
        toast.classList.remove("danger");
        await mounted.byId.get("btn-gw-toggle")!.dispatch("click");
        expect(
          mounted.api.unifiedGateway.stop.mock.calls.length,
          `stop ipc count: ${tc.name}`,
        ).toBe(stopCallsBefore + 1);
        expect(toastWrites, `stop toast delta: ${tc.name}`).toBe(
          writesBefore + 1,
        );
        expect(toast.textContent, `stop: ${tc.name}`).toBe(tc.expectedEn);
        expect(toast.textContent).not.toContain("[object Object]");
        expect(toast.classList.contains("danger")).toBe(true);
        expect(toast.classList.contains("hidden")).toBe(false);
      }

      // Exercise remaining gateway action sites with bare { ok: false } & whitespace message
      currentCase = {
        name: "bare { ok: false }",
        payload: { ok: false },
        mode: "return",
        expectedEn: "Request failed.",
      };
      mounted.byId.get("input-port")!.value = "18790";
      for (const step of [
        {
          label: "switch-lan",
          spy: () => mounted.api.unifiedGateway.updateConfig.mock.calls.length,
          trigger: () => mounted.byId.get("switch-lan")!.dispatch("click"),
        },
        {
          label: "btn-save-port",
          spy: () => mounted.api.unifiedGateway.updateConfig.mock.calls.length,
          trigger: () => mounted.byId.get("btn-save-port")!.dispatch("click"),
        },
        {
          label: "btn-reveal-key",
          spy: () => mounted.api.unifiedGateway.getSecret.mock.calls.length,
          trigger: () => mounted.byId.get("btn-reveal-key")!.dispatch("click"),
        },
        {
          label: "btn-copy-key",
          spy: () => mounted.api.unifiedGateway.getSecret.mock.calls.length,
          trigger: () => mounted.byId.get("btn-copy-key")!.dispatch("click"),
        },
        {
          label: "rotate-key",
          spy: () => mounted.api.unifiedGateway.rotateKey.mock.calls.length,
          trigger: async () => {
            await mounted.byId.get("btn-reset-key")!.dispatch("click");
            await mounted.byId.get("btn-confirm-reset-key")!.dispatch("click");
          },
        },
        {
          label: "switch-loopback-unauth",
          spy: () => mounted.api.unifiedGateway.updateConfig.mock.calls.length,
          trigger: () =>
            mounted.byId.get("switch-loopback-unauth")!.dispatch("click"),
        },
        {
          label: "switch-autoload",
          spy: () => mounted.api.unifiedGateway.updateConfig.mock.calls.length,
          trigger: () => mounted.byId.get("switch-autoload")!.dispatch("click"),
        },
        {
          label: "docs-reveal-key",
          spy: () => mounted.api.unifiedGateway.getSecret.mock.calls.length,
          trigger: async () => {
            await mounted.byId.get("btn-open-docs")!.dispatch("click");
            await mounted.byId.get("btn-docs-reveal-key")!.dispatch("click");
            await mounted.byId.get("btn-close-docs")!.dispatch("click");
          },
        },
      ]) {
        const writesBefore = toastWrites;
        const callsBefore = step.spy();
        toast.classList.add("hidden");
        toast.classList.remove("danger");
        await step.trigger();
        expect(step.spy(), `${step.label} ipc count`).toBe(callsBefore + 1);
        expect(toastWrites, `${step.label} toast delta`).toBe(writesBefore + 1);
        expect(toast.textContent, `${step.label} toast text`).toBe(
          "Request failed.",
        );
        expect(toast.textContent).not.toContain("[object Object]");
        expect(toast.classList.contains("danger")).toBe(true);
        expect(toast.classList.contains("hidden")).toBe(false);
      }

      // Return to Full LingerX exit() throwing plain { ok: false } object uses exitFailedFallback
      currentCase = {
        name: "thrown non-Error object on exit()",
        payload: { ok: false },
        mode: "throw",
        expectedEn: "Could not restore Full LingerX.",
      };
      const exitWritesBefore = toastWrites;
      const exitCallsBefore = mounted.api.gatewayMode.exit.mock.calls.length;
      toast.classList.add("hidden");
      toast.classList.remove("danger");
      await mounted.byId.get("btn-return-full")!.dispatch("click");
      expect(mounted.api.gatewayMode.exit).toHaveBeenCalledTimes(
        exitCallsBefore + 1,
      );
      expect(toastWrites).toBe(exitWritesBefore + 1);
      expect(toast.textContent).toBe("Could not restore Full LingerX.");
      expect(toast.classList.contains("danger")).toBe(true);
      expect(toast.textContent).not.toContain("[object Object]");

      // Standalone upgrade, model exposure, model load/unload/remove, catalog download/cancel,
      // exportDiagnostics, and networkSnapshot rejection with bare { ok: false } & wrapped [object Object]
      const findButton = (
        root: FakeElement,
        predicate: (el: FakeElement) => boolean,
      ): FakeElement | undefined => {
        if (predicate(root)) return root;
        for (const child of root.children) {
          const hit = findButton(child, predicate);
          if (hit) return hit;
        }
        return undefined;
      };

      const bareFailure: unknown = { ok: false };
      const wrappedFailure = "Standalone daemon failed: [object Object]";
      const extraMounted = await mountGatewayConsoleScript({
        waitForBootstrap: true,
        gatewayModeState: {
          appMode: "gateway",
          installKind: "standalone",
          phase: "gateway",
          lastError: wrappedFailure,
        },
        upgradeStandaloneToFull: async () => ({ ok: false }),
        networkSnapshot: () =>
          Promise.reject(new Error("Error: [object Object]")),
        catalogSnapshot: async () => ({
          available: true,
          airgapBlocked: false,
          models: [
            {
              id: "cat-dl-demo",
              name: "Catalog Demo",
              installed: false,
              state: "available",
              fits: true,
              recommended: true,
              error: "Download failed: [object Object]",
            },
            {
              id: "cat-active-demo",
              name: "Downloading Demo",
              installed: false,
              state: "downloading",
              downloadPercent: 40,
              fits: true,
              recommended: false,
            },
          ],
        }),
        downloadModel: async () => ({ ok: false }),
        cancelModelDownload: async () => ({ ok: false }),
        removeModel: async () => ({ ok: false }),
        unifiedGatewayOverrides: {
          getStatus: async () => ({
            daemonReachable: true,
            running: true,
            enabled: true,
            port: 23333,
            boundPort: 23333,
            baseUrl: "http://127.0.0.1:23333/v1",
            lanEnabled: false,
            lanEffective: false,
            lanAddresses: [],
            lanBaseUrls: [],
            airgapEnabled: false,
            airgapLanSuspended: false,
            allowUnauthenticatedLocalhost: false,
            authRequiredEffective: true,
            autoLoadIdle: true,
            idleUnloadTtlSec: 0,
            activeRequests: 0,
            hasApiKey: true,
            maskedApiKey: "sk-lx-****1234",
            modelCount: 2,
            exposedModelCount: 1,
            loadedModelCount: 1,
            modelExposure: {},
            lastError: "Gateway listen failed: [object Object]",
          }),
          listModels: async () => [
            {
              id: "installed-demo:q4",
              name: "Installed Demo",
              kind: "chat",
              capabilities: ["chat"],
              state: "idle",
              exposed: true,
            },
            {
              id: "loaded-demo:q4",
              name: "Loaded Demo",
              kind: "chat",
              capabilities: ["chat"],
              state: "loaded",
              exposed: true,
            },
          ],
          updateConfig: async () => ({ ok: false, message: "   " }),
        },
      });
      extraMounted.api.unifiedGateway.loadModel.mockResolvedValue(bareFailure);
      extraMounted.api.unifiedGateway.unloadModel.mockResolvedValue(
        bareFailure,
      );
      extraMounted.api.resources.exportDiagnostics.mockResolvedValue({
        ok: false,
        message: "   ",
      });

      const globalBanner = extraMounted.byId.get("global-banner")!;
      expect(globalBanner.classList.contains("hidden")).toBe(false);
      expect(globalBanner.classList.contains("danger")).toBe(true);
      expect(globalBanner.textContent).toBe(
        "Gateway Mode warning: Request failed.",
      );

      const gwErrorBanner = extraMounted.byId.get("gw-error-banner")!;
      expect(gwErrorBanner.classList.contains("hidden")).toBe(false);
      expect(gwErrorBanner.textContent).toBe("Request failed.");

      expect(collectText(extraMounted.byId.get("network-tbody")!)).toBe(
        "Could not load network activity: Request failed.",
      );

      const catalogListText = collectText(
        extraMounted.byId.get("catalog-models-list")!,
      );
      expect(catalogListText).toContain("Request failed.");
      expect(catalogListText).not.toContain("[object Object]");

      const extraToast = extraMounted.byId.get("toast")!;
      let extraToastWrites = 0;
      let extraToastText = extraToast.textContent;
      Object.defineProperty(extraToast, "textContent", {
        get: () => extraToastText,
        set: (val: string) => {
          extraToastText = val;
          extraToastWrites += 1;
        },
      });

      const assertActionErrorToast = async (
        label: string,
        getCalls: () => number,
        trigger: () => Promise<void>,
        expectedMessage: string,
      ) => {
        const beforeWrites = extraToastWrites;
        const beforeCalls = getCalls();
        extraToast.classList.add("hidden");
        extraToast.classList.remove("danger");
        await trigger();
        await flushMicrotasks();
        expect(getCalls(), `${label} ipc count`).toBe(beforeCalls + 1);
        expect(extraToastWrites, `${label} toast write delta`).toBe(
          beforeWrites + 1,
        );
        expect(extraToast.textContent, `${label} toast text`).toBe(
          expectedMessage,
        );
        expect(extraToast.classList.contains("danger")).toBe(true);
        expect(extraToast.classList.contains("hidden")).toBe(false);
      };

      const exposeSwitch = findButton(
        extraMounted.byId.get("gw-models-list")!,
        (el) => el.role === "switch",
      )!;
      await assertActionErrorToast(
        "expose-model",
        () => extraMounted.api.unifiedGateway.updateConfig.mock.calls.length,
        () => exposeSwitch.dispatch("click"),
        "Request failed.",
      );

      const loadBtn = findButton(
        extraMounted.byId.get("local-models-card")!,
        (el) => el.tagName === "BUTTON" && el.textContent === "Load",
      )!;
      await assertActionErrorToast(
        "load-model",
        () => extraMounted.api.unifiedGateway.loadModel.mock.calls.length,
        () => loadBtn.dispatch("click"),
        "Request failed.",
      );

      const unloadBtn = findButton(
        extraMounted.byId.get("local-models-card")!,
        (el) => el.tagName === "BUTTON" && el.textContent === "Unload",
      )!;
      await assertActionErrorToast(
        "unload-model",
        () => extraMounted.api.unifiedGateway.unloadModel.mock.calls.length,
        () => unloadBtn.dispatch("click"),
        "Request failed.",
      );

      const rmBtn = findButton(
        extraMounted.byId.get("local-models-card")!,
        (el) => el.tagName === "BUTTON" && el.textContent === "Remove",
      )!;
      await assertActionErrorToast(
        "remove-model",
        () => extraMounted.api.unifiedGateway.removeModel!.mock.calls.length,
        async () => {
          await rmBtn.dispatch("click");
          await extraMounted.byId
            .get("btn-confirm-remove-model")!
            .dispatch("click");
        },
        "Request failed.",
      );

      const installBtn = findButton(
        extraMounted.byId.get("catalog-models-list")!,
        (el) => el.tagName === "BUTTON" && el.textContent === "Install",
      )!;
      await assertActionErrorToast(
        "download-model",
        () => extraMounted.api.unifiedGateway.downloadModel!.mock.calls.length,
        () => installBtn.dispatch("click"),
        "Request failed.",
      );

      const cancelDlBtn = findButton(
        extraMounted.byId.get("catalog-models-list")!,
        (el) => el.tagName === "BUTTON" && el.textContent === "Cancel",
      )!;
      await assertActionErrorToast(
        "cancel-download",
        () =>
          extraMounted.api.unifiedGateway.cancelModelDownload!.mock.calls
            .length,
        () => cancelDlBtn.dispatch("click"),
        "Request failed.",
      );

      await assertActionErrorToast(
        "upgrade-standalone",
        () =>
          extraMounted.api.gatewayMode.upgradeStandaloneToFull.mock.calls
            .length,
        async () => {
          await extraMounted.byId.get("btn-return-full")!.dispatch("click");
          await extraMounted.byId
            .get("btn-confirm-upgrade-full")!
            .dispatch("click");
        },
        "Could not open full LingerX setup.",
      );

      await assertActionErrorToast(
        "export-diagnostics",
        () => extraMounted.api.resources.exportDiagnostics.mock.calls.length,
        () => extraMounted.byId.get("btn-export-resources")!.dispatch("click"),
        "Could not export resource snapshot.",
      );

      // Unavailable catalog with wrapped [object Object] reason falls back to catalogUnavailable
      const unavailableCatalogMounted = await mountGatewayConsoleScript({
        waitForBootstrap: true,
        catalogSnapshot: async () => ({
          available: false,
          airgapBlocked: false,
          reason: "Catalog failure: [object Object]",
          models: [],
        }),
      });
      expect(
        collectText(unavailableCatalogMounted.byId.get("catalog-models-list")!),
      ).toBe(gatewayMessages.catalogUnavailable.source);

      // zh-CN localized generic fallback on { ok: false }
      const zhMounted = await mountGatewayConsoleScript({
        language: "zh-CN",
        waitForBootstrap: true,
        unifiedGatewayOverrides: {
          stop: async () => ({ ok: false }),
        },
      });
      await zhMounted.byId.get("btn-gw-toggle")!.dispatch("click");
      expect(zhMounted.byId.get("toast")!.textContent).toBe(
        zhCN.gatewayConsole.errUnknownAction,
      );
      expect(zhMounted.byId.get("toast")!.textContent).not.toContain(
        "[object Object]",
      );
    });

    it("maintains locale key parity across all gateway locales for new toast and error fallback keys", () => {
      const msgKeys = gatewayMessages as Record<string, unknown>;
      const zhKeys = zhCN.gatewayConsole as Record<string, string>;
      for (const requiredKey of [
        "toastCopied",
        "toastCopyFailed",
        "toastKeyRotated",
        "errUnknownAction",
      ]) {
        expect(msgKeys[requiredKey], `en key ${requiredKey}`).toBeDefined();
        expect(typeof zhKeys[requiredKey], `zh-CN key ${requiredKey}`).toBe(
          "string",
        );
        expect(zhKeys[requiredKey]?.trim().length).toBeGreaterThan(0);
      }
      for (const lang of LANGUAGES) {
        const resolved = resolvePageMessages(gatewayMessages, lang);
        for (const key of Object.keys(gatewayMessages)) {
          const entry = resolved.messages[key];
          expect(entry?.[0], `${lang}:${key} resolved language`).toBe(lang);
          const text = entry?.[1];
          expect(typeof text, `${lang}:${key} resolved text`).toBe("string");
          if (typeof text === "string") {
            expect(text.trim().length).toBeGreaterThan(0);
          }
        }
      }
    });

    const createDeferred = <T = void>() => {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    it("awaits deferred native clipboard.writeText across registerGatewayModeIpcHandlers and gateway preload without early toasts or unhandled rejections (F1)", async () => {
      const nativeWrites: string[] = [];
      let pendingWrite = createDeferred();
      let throwSynchronously = false;
      const nativeClipboard = {
        writeText: (text: string): Promise<void> => {
          nativeWrites.push(text);
          if (throwSynchronously) {
            throw new Error("synchronous native clipboard throw");
          }
          return pendingWrite.promise;
        },
      };

      const gatewayOnlyHandlers = new Map<
        string,
        (...args: unknown[]) => unknown
      >();
      registerGatewayModeIpcHandlers({
        handleMainOrGateway: () => {},
        handleGatewayOnly: (channel, handler) => {
          gatewayOnlyHandlers.set(channel, handler);
        },
        rejectForbiddenKeys: (val) => val,
        controller: undefined,
        unifiedGateway: undefined,
        getConsoleSettings: async () => ({
          theme: "system",
          language: "en",
          autoStartGateway: true,
          idleUnloadTtlSec: 0,
          airgapEnabled: false,
          airgapBlockedCount: 0,
          appVersion: "1.0.0",
          platform: "darwin",
        }),
        updateConsoleSettings: async () => ({
          theme: "system",
          language: "en",
          autoStartGateway: true,
          idleUnloadTtlSec: 0,
          airgapEnabled: false,
          airgapBlockedCount: 0,
          appVersion: "1.0.0",
          platform: "darwin",
        }),
        copyClipboard: async (text) => {
          try {
            await nativeClipboard.writeText(text);
            return true;
          } catch {
            return false;
          }
        },
        saveDiagnostics: async () => {},
      });

      let exposedBridge: LingerGatewayConsoleApi | undefined;
      vi.resetModules();
      vi.doMock("electron", () => ({
        contextBridge: {
          exposeInMainWorld: (
            _name: string,
            value: LingerGatewayConsoleApi,
          ) => {
            exposedBridge = value;
          },
        },
        ipcRenderer: {
          invoke: async (channel: string, ...args: unknown[]) => {
            const handler = gatewayOnlyHandlers.get(channel);
            if (!handler) throw new Error(`Missing handler for ${channel}`);
            return await handler(...args);
          },
          on: vi.fn(),
          off: vi.fn(),
        },
      }));
      try {
        await import("../preload/gateway.js");
      } finally {
        vi.doUnmock("electron");
        vi.resetModules();
      }
      expect(exposedBridge).toBeDefined();

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        let keyCounter = 0;
        const mounted = await mountGatewayConsoleScript({
          waitForBootstrap: true,
          clipboardWriteText: (text) =>
            exposedBridge!.clipboard.writeText(text),
          unifiedGatewayOverrides: {
            rotateKey: async () => {
              keyCounter += 1;
              return {
                ok: true,
                data: { apiKey: `sk-lx-deferred-${String(keyCounter)}` },
              };
            },
          },
        });
        const toast = mounted.byId.get("toast")!;
        const resetBtn = mounted.byId.get("btn-reset-key")!;
        const toastLog: Array<{ text: string; danger: boolean }> = [];
        let toastText = toast.textContent;
        Object.defineProperty(toast, "textContent", {
          get: () => toastText,
          set: (val: string) => {
            toastText = val;
            toastLog.push({
              text: val,
              danger: toast.classList.contains("danger"),
            });
          },
        });

        // 1. Deferred resolve: while pending, toast MUST NOT appear and Reset stays disabled.
        await resetBtn.dispatch("click");
        const firstConfirm = mounted.byId
          .get("btn-confirm-reset-key")!
          .dispatch("click");
        await flushMicrotasks();
        expect(nativeWrites).toEqual(["sk-lx-deferred-1"]);
        expect(toastLog).toEqual([]);
        expect(toast.classList.contains("hidden")).toBe(true);
        expect(resetBtn.disabled).toBe(true);

        pendingWrite.resolve();
        await firstConfirm;
        expect(toastLog).toEqual([
          { text: "Copied to clipboard.", danger: false },
        ]);
        expect(resetBtn.disabled).toBe(false);

        // 2. Deferred reject: while pending, no new toast; on reject, single rotated toast & 0 unhandled rejections.
        pendingWrite = createDeferred();
        toast.classList.add("hidden");
        await resetBtn.dispatch("click");
        const secondConfirm = mounted.byId
          .get("btn-confirm-reset-key")!
          .dispatch("click");
        await flushMicrotasks();
        expect(nativeWrites).toEqual(["sk-lx-deferred-1", "sk-lx-deferred-2"]);
        expect(toastLog).toHaveLength(1);
        expect(toast.classList.contains("hidden")).toBe(true);
        expect(resetBtn.disabled).toBe(true);

        pendingWrite.reject(new Error("native pasteboard rejected"));
        await secondConfirm;
        await new Promise((resolve) => setImmediate(resolve));
        expect(toastLog).toEqual([
          { text: "Copied to clipboard.", danger: false },
          { text: "API key rotated.", danger: false },
        ]);
        expect(resetBtn.disabled).toBe(false);
        expect(unhandled).toEqual([]);

        // 3. Synchronous native throw: single rotated toast & 0 unhandled rejections.
        throwSynchronously = true;
        await resetBtn.dispatch("click");
        await mounted.byId.get("btn-confirm-reset-key")!.dispatch("click");
        await new Promise((resolve) => setImmediate(resolve));
        expect(toastLog).toEqual([
          { text: "Copied to clipboard.", danger: false },
          { text: "API key rotated.", danger: false },
          { text: "API key rotated.", danger: false },
        ]);
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });

    it("discards stale getSecret() completions across Copy, Reveal, and Docs Reveal in both completion orders and keeps pending rotation masked across language switches (F2)", async () => {
      for (const action of ["copy", "reveal"] as const) {
        for (const order of [
          "old-after-rotate",
          "old-during-rotate",
        ] as const) {
          const oldRead = createDeferred<unknown>();
          const rotateCall = createDeferred<unknown>();
          const writes: string[] = [];
          const mounted = await mountGatewayConsoleScript({
            waitForBootstrap: true,
            clipboardWriteText: async (text) => {
              writes.push(text);
              return true;
            },
            unifiedGatewayOverrides: {
              getSecret: () => oldRead.promise,
              rotateKey: () => rotateCall.promise,
            },
          });
          const toast = mounted.byId.get("toast")!;
          const toasts: string[] = [];
          let curToast = toast.textContent;
          Object.defineProperty(toast, "textContent", {
            get: () => curToast,
            set: (val: string) => {
              curToast = val;
              toasts.push(val);
            },
          });

          const initialPromise =
            action === "copy"
              ? mounted.byId.get("btn-copy-key")!.dispatch("click")
              : mounted.byId.get("btn-reveal-key")!.dispatch("click");
          await flushMicrotasks();

          await mounted.byId.get("btn-reset-key")!.dispatch("click");
          const rotatePromise = mounted.byId
            .get("btn-confirm-reset-key")!
            .dispatch("click");
          await flushMicrotasks();

          if (order === "old-during-rotate") {
            oldRead.resolve({ ok: true, data: { apiKey: "sk-lx-stale-old" } });
            await initialPromise;
            expect(writes).toEqual([]);
            expect(toasts).toEqual([]);
            rotateCall.resolve({
              ok: true,
              data: { apiKey: "sk-lx-fresh-new" },
            });
            await rotatePromise;
          } else {
            rotateCall.resolve({
              ok: true,
              data: { apiKey: "sk-lx-fresh-new" },
            });
            await rotatePromise;
            oldRead.resolve({ ok: true, data: { apiKey: "sk-lx-stale-old" } });
            await initialPromise;
          }

          expect(writes, `${action} ${order} writes`).toEqual([
            "sk-lx-fresh-new",
          ]);
          expect(toasts, `${action} ${order} toasts`).toEqual([
            "Copied to clipboard.",
          ]);
          expect(
            mounted.byId.get("api-key-display")!.textContent,
            `${action} ${order} display`,
          ).toBe("sk-lx-fresh-new");
        }
      }

      // Pending rotation + language switch remask: returning to Gateway keeps key masked.
      const pendingRotate = createDeferred<unknown>();
      let maskedAfterRotate = "sk-lx-****1234";
      const remaskWrites: string[] = [];
      const langMounted = await mountGatewayConsoleScript({
        waitForBootstrap: true,
        clipboardWriteText: async (text) => {
          remaskWrites.push(text);
          return true;
        },
        unifiedGatewayOverrides: {
          getStatus: async () => ({
            daemonReachable: true,
            running: true,
            enabled: true,
            port: 23333,
            boundPort: 23333,
            baseUrl: "http://127.0.0.1:23333/v1",
            lanEnabled: false,
            lanEffective: false,
            lanAddresses: [],
            lanBaseUrls: [],
            airgapEnabled: false,
            airgapLanSuspended: false,
            allowUnauthenticatedLocalhost: false,
            authRequiredEffective: true,
            autoLoadIdle: true,
            idleUnloadTtlSec: 0,
            activeRequests: 0,
            hasApiKey: true,
            maskedApiKey: maskedAfterRotate,
            modelCount: 0,
            exposedModelCount: 0,
            loadedModelCount: 0,
            modelExposure: {},
          }),
          rotateKey: () => pendingRotate.promise,
        },
      });
      await langMounted.byId.get("btn-reset-key")!.dispatch("click");
      const inflightRotate = langMounted.byId
        .get("btn-confirm-reset-key")!
        .dispatch("click");
      await flushMicrotasks();

      await langMounted.navItems.get("settings")!.dispatch("click");
      langMounted.emitLanguageChanged("zh-CN");
      maskedAfterRotate = "sk-lx-****9999";
      pendingRotate.resolve({
        ok: true,
        data: { apiKey: "sk-lx-should-stay-masked-9999" },
      });
      await inflightRotate;
      await langMounted.navItems.get("gateway")!.dispatch("click");

      expect(langMounted.byId.get("api-key-display")!.textContent).toBe(
        "sk-lx-****9999",
      );
      expect(langMounted.byId.get("btn-reveal-key")!.textContent).toBe(
        zhCN.gatewayConsole.actionReveal,
      );
      expect(remaskWrites).toEqual([]);

      // Preserves an already revealed key when rotateKey fails.
      const preserveMounted = await mountGatewayConsoleScript({
        waitForBootstrap: true,
        unifiedGatewayOverrides: {
          getSecret: async () => ({
            ok: true,
            data: { apiKey: "sk-lx-existing-visible" },
          }),
          rotateKey: async () => ({ ok: false, error: "Daemon busy" }),
        },
      });
      await preserveMounted.byId.get("btn-reveal-key")!.dispatch("click");
      expect(preserveMounted.byId.get("api-key-display")!.textContent).toBe(
        "sk-lx-existing-visible",
      );
      await preserveMounted.byId.get("btn-reset-key")!.dispatch("click");
      await preserveMounted.byId
        .get("btn-confirm-reset-key")!
        .dispatch("click");
      expect(preserveMounted.byId.get("api-key-display")!.textContent).toBe(
        "sk-lx-existing-visible",
      );
      expect(preserveMounted.byId.get("toast")!.textContent).toBe(
        "Request failed.",
      );
      expect(
        preserveMounted.byId.get("toast")!.classList.contains("danger"),
      ).toBe(true);
    });

    it("normalizes cyclic catalog item errors across tab switches, language changes, and key rotation without circular JSON exceptions (F5)", async () => {
      const cyclicErr: Record<string, unknown> = {};
      cyclicErr.error = cyclicErr;

      const mounted = await mountGatewayConsoleScript({
        waitForBootstrap: true,
        catalogSnapshot: async () => ({
          available: true,
          airgapBlocked: false,
          models: [
            {
              id: "cyclic-model",
              name: "Cyclic Model",
              installed: false,
              state: "available",
              fits: true,
              recommended: false,
              error: cyclicErr,
            },
          ],
        }),
        unifiedGatewayOverrides: {
          rotateKey: async () => ({
            ok: true,
            data: { apiKey: "sk-lx-after-cyclic-catalog" },
          }),
        },
      });

      await mounted.navItems.get("models")!.dispatch("click");
      await flushMicrotasks();
      expect(collectText(mounted.byId.get("catalog-models-list")!)).toContain(
        "Request failed.",
      );

      await mounted.navItems.get("settings")!.dispatch("click");
      mounted.emitLanguageChanged("zh-CN");
      await mounted.navItems.get("models")!.dispatch("click");
      await flushMicrotasks();
      expect(collectText(mounted.byId.get("catalog-models-list")!)).toContain(
        zhCN.gatewayConsole.errUnknownAction,
      );

      await mounted.navItems.get("settings")!.dispatch("click");
      mounted.emitLanguageChanged("en");
      await mounted.navItems.get("gateway")!.dispatch("click");
      await flushMicrotasks();

      await mounted.byId.get("btn-reset-key")!.dispatch("click");
      await mounted.byId.get("btn-confirm-reset-key")!.dispatch("click");
      expect(mounted.byId.get("toast")!.textContent).toBe(
        "Copied to clipboard.",
      );
      expect(mounted.byId.get("toast")!.classList.contains("danger")).toBe(
        false,
      );
    });

    it("enforces exclusive key rotation across both start orders and completion orders, serializes native clipboard writes, and redraws open Docs snippets (R2 P2-A)", async () => {
      const actions: Array<"copy" | "reveal" | "docs"> = [
        "copy",
        "reveal",
        "docs",
      ];
      const startOrders: Array<"read-before-rotate" | "read-during-rotate"> = [
        "read-before-rotate",
        "read-during-rotate",
      ];
      const completionOrders: Array<"old-before-rotate" | "old-after-rotate"> =
        ["old-before-rotate", "old-after-rotate"];

      for (const action of actions) {
        for (const startOrder of startOrders) {
          for (const completionOrder of completionOrders) {
            const oldRead = createDeferred<unknown>();
            const rotateCall = createDeferred<unknown>();
            const secretCalls: number[] = [];
            const writes: string[] = [];
            const mounted = await mountGatewayConsoleScript({
              waitForBootstrap: true,
              clipboardWriteText: async (text) => {
                writes.push(text);
                return true;
              },
              unifiedGatewayOverrides: {
                getSecret: () => {
                  secretCalls.push(1);
                  return oldRead.promise;
                },
                rotateKey: () => rotateCall.promise,
              },
            });
            const toast = mounted.byId.get("toast")!;
            const toasts: string[] = [];
            let curToast = toast.textContent;
            Object.defineProperty(toast, "textContent", {
              get: () => curToast,
              set: (val: string) => {
                curToast = val;
                toasts.push(val);
              },
            });

            let readPromise: Promise<void> = Promise.resolve();
            if (startOrder === "read-before-rotate") {
              if (action === "copy") {
                readPromise = mounted.byId
                  .get("btn-copy-key")!
                  .dispatch("click");
              } else if (action === "reveal") {
                readPromise = mounted.byId
                  .get("btn-reveal-key")!
                  .dispatch("click");
              } else {
                await mounted.byId.get("btn-open-docs")!.dispatch("click");
                readPromise = mounted.byId
                  .get("btn-docs-reveal-key")!
                  .dispatch("click");
                await flushMicrotasks();
                await mounted.byId.get("btn-close-docs")!.dispatch("click");
              }
              await flushMicrotasks();
              expect(secretCalls).toHaveLength(1);
            }

            await mounted.byId.get("btn-reset-key")!.dispatch("click");
            const rotatePromise = mounted.byId
              .get("btn-confirm-reset-key")!
              .dispatch("click");
            await flushMicrotasks();

            expect(mounted.byId.get("btn-copy-key")!.disabled).toBe(true);
            expect(mounted.byId.get("btn-reveal-key")!.disabled).toBe(true);

            if (startOrder === "read-during-rotate") {
              if (action === "copy") {
                readPromise = mounted.byId
                  .get("btn-copy-key")!
                  .dispatch("click");
              } else if (action === "reveal") {
                readPromise = mounted.byId
                  .get("btn-reveal-key")!
                  .dispatch("click");
              } else {
                await mounted.byId.get("btn-open-docs")!.dispatch("click");
                expect(mounted.byId.get("btn-docs-reveal-key")!.disabled).toBe(
                  true,
                );
                readPromise = mounted.byId
                  .get("btn-docs-reveal-key")!
                  .dispatch("click");
              }
              await flushMicrotasks();
              expect(secretCalls).toHaveLength(0);
            } else if (action === "docs") {
              await mounted.byId.get("btn-open-docs")!.dispatch("click");
              expect(mounted.byId.get("btn-docs-reveal-key")!.disabled).toBe(
                true,
              );
            }

            const label = `${action} ${startOrder} ${completionOrder}`;
            if (completionOrder === "old-before-rotate") {
              oldRead.resolve({
                ok: true,
                data: { apiKey: "sk-lx-stale-old", keyVersion: 1 },
              });
              await readPromise;
              await flushMicrotasks();
              expect(writes, `${label} pre-rotate writes`).toEqual([]);
              expect(toasts, `${label} pre-rotate toasts`).toEqual([]);
              rotateCall.resolve({
                ok: true,
                data: { apiKey: "sk-lx-fresh-new", keyVersion: 2 },
              });
              await rotatePromise;
            } else {
              rotateCall.resolve({
                ok: true,
                data: { apiKey: "sk-lx-fresh-new" },
              });
              await rotatePromise;
              oldRead.resolve({
                ok: true,
                data: { apiKey: "sk-lx-stale-old" },
              });
              await readPromise;
              await flushMicrotasks();
            }

            expect(writes, `${label} final writes`).toEqual([
              "sk-lx-fresh-new",
            ]);
            expect(toasts, `${label} final toasts`).toEqual([
              "Copied to clipboard.",
            ]);
            expect(
              mounted.byId.get("api-key-display")!.textContent,
              `${label} display`,
            ).toBe("sk-lx-fresh-new");
            expect(
              mounted.byId
                .get("docs-code")!
                .textContent.includes("sk-lx-stale-old"),
              `${label} docs-code stale leak`,
            ).toBe(false);
            expect(mounted.byId.get("btn-copy-key")!.disabled).toBe(false);
            expect(mounted.byId.get("btn-reveal-key")!.disabled).toBe(false);
            expect(mounted.byId.get("btn-docs-reveal-key")!.disabled).toBe(
              false,
            );
          }
        }
      }

      // Open Docs modal with an already revealed old key must redraw to placeholder on rotation.
      const docsClipboardWrites: string[] = [];
      const docsMounted = await mountGatewayConsoleScript({
        waitForBootstrap: true,
        clipboardWriteText: async (text) => {
          docsClipboardWrites.push(text);
          return true;
        },
        unifiedGatewayOverrides: {
          getSecret: async () => ({
            ok: true,
            data: { apiKey: "sk-lx-open-docs-old" },
          }),
          rotateKey: async () => ({
            ok: true,
            data: { apiKey: "sk-lx-open-docs-new" },
          }),
        },
      });
      await docsMounted.byId.get("btn-open-docs")!.dispatch("click");
      await docsMounted.byId.get("btn-docs-reveal-key")!.dispatch("click");
      expect(docsMounted.byId.get("docs-code")!.textContent).toContain(
        "sk-lx-open-docs-old",
      );
      expect(docsMounted.byId.get("btn-docs-reveal-key")!.textContent).toBe(
        "Hide Key",
      );
      await docsMounted.byId.get("btn-reset-key")!.dispatch("click");
      await docsMounted.byId.get("btn-confirm-reset-key")!.dispatch("click");
      const redrawnDocsSnippet = docsMounted.byId.get("docs-code")!.textContent;
      expect(redrawnDocsSnippet).not.toContain("sk-lx-open-docs-old");
      expect(redrawnDocsSnippet).toContain("sk-lx-YOUR_API_KEY");
      expect(docsMounted.byId.get("btn-docs-reveal-key")!.textContent).toBe(
        "Reveal Key in Snippets",
      );
      await docsMounted.byId.get("btn-docs-copy")!.dispatch("click");
      expect(docsClipboardWrites.at(-1)).toBe(redrawnDocsSnippet);

      // Serialized native clipboard writes: pending old write settles before rotated new write commits,
      // and a failed prior write never poisons subsequent writes.
      for (const oldOutcome of ["resolve", "reject"] as const) {
        const oldNative = createDeferred<boolean>();
        const rotatePending = createDeferred<unknown>();
        const submitted: string[] = [];
        const committed: string[] = [];
        const queueMounted = await mountGatewayConsoleScript({
          waitForBootstrap: true,
          clipboardWriteText: async (text) => {
            submitted.push(text);
            if (text === "sk-lx-queued-old") {
              const ok = await oldNative.promise;
              if (ok) committed.push(text);
              return ok;
            }
            committed.push(text);
            return true;
          },
          unifiedGatewayOverrides: {
            getSecret: async () => ({
              ok: true,
              data: { apiKey: "sk-lx-queued-old" },
            }),
            rotateKey: () => rotatePending.promise,
          },
        });
        const queueToast = queueMounted.byId.get("toast")!;
        const queueToasts: string[] = [];
        let curQueueToast = queueToast.textContent;
        Object.defineProperty(queueToast, "textContent", {
          get: () => curQueueToast,
          set: (val: string) => {
            curQueueToast = val;
            queueToasts.push(val);
          },
        });

        const copyOldPromise = queueMounted.byId
          .get("btn-copy-key")!
          .dispatch("click");
        await flushMicrotasks();
        expect(submitted).toEqual(["sk-lx-queued-old"]);
        expect(committed).toEqual([]);

        await queueMounted.byId.get("btn-reset-key")!.dispatch("click");
        const rotateNewPromise = queueMounted.byId
          .get("btn-confirm-reset-key")!
          .dispatch("click");
        await flushMicrotasks();
        rotatePending.resolve({
          ok: true,
          data: { apiKey: "sk-lx-queued-new" },
        });
        await flushMicrotasks();

        // While old native write is still pending, new write waits in queue rather than committing ahead of old.
        expect(submitted).toEqual(["sk-lx-queued-old"]);
        expect(committed).toEqual([]);
        expect(queueToasts).toEqual([]);

        if (oldOutcome === "resolve") {
          oldNative.resolve(true);
        } else {
          oldNative.reject(new Error("pasteboard busy"));
        }
        await copyOldPromise;
        await rotateNewPromise;
        expect(submitted).toEqual(["sk-lx-queued-old", "sk-lx-queued-new"]);
        expect(committed).toEqual(
          oldOutcome === "resolve"
            ? ["sk-lx-queued-old", "sk-lx-queued-new"]
            : ["sk-lx-queued-new"],
        );
        expect(committed.at(-1)).toBe("sk-lx-queued-new");
        expect(queueToasts).toEqual(["Copied to clipboard."]);
      }
    });

    it("routes revealed-key Copy through the copy-key lock, avoids stealing focus on late Reset completion, and preserves status/catalog diagnostics through UnifiedGatewayBridge (R2 P3-B/C/D)", async () => {
      // P3-B: Double-clicking Copy on a revealed key disables Copy and issues 1 write and 1 toast.
      const deferredCopy = createDeferred<boolean>();
      const copyWrites: string[] = [];
      const copyMounted = await mountGatewayConsoleScript({
        waitForBootstrap: true,
        clipboardWriteText: async (text) => {
          copyWrites.push(text);
          return await deferredCopy.promise;
        },
        unifiedGatewayOverrides: {
          getSecret: async () => ({
            ok: true,
            data: { apiKey: "sk-lx-revealed-copy" },
          }),
        },
      });
      const copyToast = copyMounted.byId.get("toast")!;
      const copyToasts: string[] = [];
      let curCopyToast = copyToast.textContent;
      Object.defineProperty(copyToast, "textContent", {
        get: () => curCopyToast,
        set: (val: string) => {
          curCopyToast = val;
          copyToasts.push(val);
        },
      });

      await copyMounted.byId.get("btn-reveal-key")!.dispatch("click");
      expect(copyMounted.byId.get("api-key-display")!.textContent).toBe(
        "sk-lx-revealed-copy",
      );

      const firstClick = copyMounted.byId
        .get("btn-copy-key")!
        .dispatch("click");
      await flushMicrotasks();
      expect(copyMounted.byId.get("btn-copy-key")!.disabled).toBe(true);
      expect(copyWrites).toEqual(["sk-lx-revealed-copy"]);
      expect(copyToasts).toEqual([]);

      await copyMounted.byId.get("btn-copy-key")!.dispatch("click");
      await flushMicrotasks();
      expect(copyWrites).toEqual(["sk-lx-revealed-copy"]);
      expect(copyToasts).toEqual([]);

      deferredCopy.resolve(true);
      await firstClick;
      expect(copyMounted.byId.get("btn-copy-key")!.disabled).toBe(false);
      expect(copyWrites).toEqual(["sk-lx-revealed-copy"]);
      expect(copyToasts).toEqual(["Copied to clipboard."]);

      // P3-C: Late Reset completion preserves focus when Docs modal is open or user switched to Settings.
      const pendingDocsRotate = createDeferred<unknown>();
      const docsFocusMounted = await mountGatewayConsoleScript({
        waitForBootstrap: true,
        unifiedGatewayOverrides: {
          rotateKey: () => pendingDocsRotate.promise,
        },
      });
      docsFocusMounted.byId.get("btn-reset-key")!.focus();
      await docsFocusMounted.byId.get("btn-reset-key")!.dispatch("click");
      const docsRotateTask = docsFocusMounted.byId
        .get("btn-confirm-reset-key")!
        .dispatch("click");
      await flushMicrotasks();
      await docsFocusMounted.byId.get("btn-open-docs")!.dispatch("click");
      expect(docsFocusMounted.document.activeElement).toBe(
        docsFocusMounted.byId.get("btn-close-docs"),
      );
      pendingDocsRotate.resolve({
        ok: true,
        data: { apiKey: "sk-lx-docs-focus-new" },
      });
      await docsRotateTask;
      expect(docsFocusMounted.document.activeElement).toBe(
        docsFocusMounted.byId.get("btn-close-docs"),
      );

      // P3-D: Usable diagnostics survive contaminated status lastError, code-only status, and contaminated catalog detail through real UnifiedGatewayBridge.
      let statusPayload: Record<string, unknown> = {
        running: true,
        port: 23333,
        masked_api_key: "sk-lx-****1234",
        last_error: "Error: [object Object]",
        last_error_code: "PORT_IN_USE",
      };
      const realBridge = new UnifiedGatewayBridge({
        requestDaemon: async (_method, reqPath) => {
          if (reqPath === "/v1/unified-gateway/status") {
            return { status: 200, body: { ok: true, data: statusPayload } };
          }
          if (reqPath.startsWith("/v1/unified-gateway/catalog")) {
            return {
              status: 200,
              body: {
                ok: true,
                data: {
                  available: true,
                  models: [
                    {
                      id: "one",
                      name: "One",
                      installed: false,
                      error: {
                        detail: "Error: [object Object]",
                        message: "Model busy",
                        code: "MODEL_BUSY",
                      },
                    },
                    {
                      id: "two",
                      name: "Two",
                      installed: false,
                      error: {
                        detail: "Error: [object Object]",
                        message: "   ",
                        code: "MODEL_CODE_ONLY",
                      },
                    },
                  ],
                },
              },
            };
          }
          if (reqPath === "/v1/unified-gateway/models") {
            return { status: 200, body: { ok: true, data: { models: [] } } };
          }
          return { status: 200, body: { ok: true, data: {} } };
        },
      });

      const diagMounted = await mountGatewayConsoleScript({
        waitForBootstrap: true,
        catalogSnapshot: () => realBridge.getCatalog(false),
        unifiedGatewayOverrides: {
          getStatus: () => realBridge.getStatus(),
        },
      });
      const gwBanner = diagMounted.byId.get("gw-error-banner")!;
      expect(gwBanner.classList.contains("hidden")).toBe(false);
      expect(gwBanner.textContent).toBe(
        "Port must be an integer between 1024 and 65535.",
      );

      const catalogText = collectText(
        diagMounted.byId.get("catalog-models-list")!,
      );
      expect(catalogText).not.toContain("[object Object]");

      // Code-only status (without last_error) also displays lastErrorCode in gw-error-banner.
      statusPayload = {
        running: true,
        port: 23333,
        masked_api_key: "sk-lx-****1234",
        last_error_code: "PORT_IN_USE",
      };
      await diagMounted.byId.get("btn-refresh-models")!.dispatch("click");
      await flushMicrotasks();
      expect(gwBanner.classList.contains("hidden")).toBe(false);
      expect(gwBanner.textContent).toBe(
        "Port must be an integer between 1024 and 65535.",
      );
      realBridge.dispose();
    });

    it("revalidates secret generation inside the clipboard queue across all 8 3-operation R3 queue modes while keeping placeholder snippets independent (R3 P2-A)", async () => {
      type R4QueueMode =
        | "language"
        | "reject-first"
        | "hide"
        | "no-value"
        | "snippet"
        | "control"
        | "reject-new"
        | "hide-new";

      const clickUserButton = async (btn: FakeElement): Promise<void> => {
        if (btn.disabled) return;
        await btn.dispatch("click");
      };

      const expectedByMode: Record<
        R4QueueMode,
        {
          preView: [string, string, boolean, boolean];
          submitted: string[];
          committed: string[];
          toasts: string[];
          postView: [string, string, boolean, boolean];
        }
      > = {
        language: {
          preView: [
            "sk-lx-****1234",
            zhCN.gatewayConsole.actionReveal,
            false,
            false,
          ],
          submitted: ["url"],
          committed: ["url"],
          toasts: [zhCN.gatewayConsole.toastCopied],
          postView: [
            "sk-lx-****1234",
            zhCN.gatewayConsole.actionReveal,
            false,
            false,
          ],
        },
        "reject-first": {
          preView: [
            "sk-lx-****1234",
            zhCN.gatewayConsole.actionReveal,
            false,
            false,
          ],
          submitted: ["url"],
          committed: [],
          toasts: [zhCN.gatewayConsole.toastCopyFailed],
          postView: [
            "sk-lx-****1234",
            zhCN.gatewayConsole.actionReveal,
            false,
            false,
          ],
        },
        hide: {
          preView: ["sk-lx-****1234", "Reveal", false, false],
          submitted: ["url"],
          committed: ["url"],
          toasts: ["Copied to clipboard."],
          postView: ["sk-lx-****1234", "Reveal", false, false],
        },
        "no-value": {
          preView: ["sk-lx-****1234", "Reveal", false, false],
          submitted: ["url"],
          committed: ["url"],
          toasts: ["API key rotated.", "Copied to clipboard."],
          postView: ["sk-lx-****1234", "Reveal", false, false],
        },
        snippet: {
          preView: [
            "sk-lx-****1234",
            zhCN.gatewayConsole.actionReveal,
            false,
            false,
          ],
          submitted: ["url"],
          committed: ["url"],
          toasts: [zhCN.gatewayConsole.toastCopied],
          postView: [
            "sk-lx-****1234",
            zhCN.gatewayConsole.actionReveal,
            false,
            false,
          ],
        },
        control: {
          preView: ["sk-lx-fresh-new", "Hide", false, true],
          submitted: ["url", "new"],
          committed: ["url", "new"],
          toasts: ["Copied to clipboard.", "Copied to clipboard."],
          postView: ["sk-lx-fresh-new", "Hide", false, false],
        },
        "reject-new": {
          preView: ["sk-lx-fresh-new", "Hide", false, true],
          submitted: ["url", "new"],
          committed: ["url"],
          toasts: ["Copied to clipboard.", "API key rotated."],
          postView: ["sk-lx-fresh-new", "Hide", false, false],
        },
        "hide-new": {
          preView: ["sk-lx-****1234", "Reveal", true, true],
          submitted: ["url"],
          committed: ["url"],
          toasts: ["Copied to clipboard."],
          postView: ["sk-lx-****1234", "Reveal", false, false],
        },
      };

      const modes: R4QueueMode[] = [
        "language",
        "reject-first",
        "hide",
        "no-value",
        "snippet",
        "control",
        "reject-new",
        "hide-new",
      ];

      for (const mode of modes) {
        const urlWrite = createDeferred<boolean>();
        const readOld = createDeferred<unknown>();
        const rotateCall = createDeferred<unknown>();
        const submitted: string[] = [];
        const committed: string[] = [];

        const mounted = await mountGatewayConsoleScript({
          waitForBootstrap: true,
          clipboardWriteText: async (text) => {
            const tag = text.startsWith("http://")
              ? "url"
              : text.includes('="sk-lx-stale-old"')
                ? "snippet-old"
                : text === "sk-lx-stale-old"
                  ? "old"
                  : text === "sk-lx-fresh-new"
                    ? "new"
                    : text;
            submitted.push(tag);
            if (tag === "url") {
              const ok = await urlWrite.promise;
              if (ok) committed.push(tag);
              return ok;
            }
            if (mode === "reject-new" && tag === "new") {
              throw new Error("busy");
            }
            committed.push(tag);
            return true;
          },
          unifiedGatewayOverrides: {
            getSecret: () => readOld.promise,
            rotateKey: () => rotateCall.promise,
          },
        });

        const toast = mounted.byId.get("toast")!;
        const toasts: string[] = [];
        let curToast = toast.textContent;
        Object.defineProperty(toast, "textContent", {
          get: () => curToast,
          set: (val: string) => {
            curToast = val;
            toasts.push(val);
          },
        });

        const displayEl = mounted.byId.get("api-key-display")!;
        const revealBtn = mounted.byId.get("btn-reveal-key")!;
        const resetBtn = mounted.byId.get("btn-reset-key")!;
        const view = (): [string, string, boolean, boolean] => [
          displayEl.textContent,
          revealBtn.textContent,
          revealBtn.disabled,
          resetBtn.disabled,
        ];

        const endpointCopyBtn = mounted.byId
          .get("endpoint-list")!
          .children[0]?.children.find((child) => child.tagName === "BUTTON");
        expect(endpointCopyBtn, `${mode} endpoint copy button`).toBeDefined();

        const endpointCopyTask = clickUserButton(endpointCopyBtn!);
        await flushMicrotasks();
        expect(submitted, `${mode} initial url submit`).toEqual(["url"]);

        readOld.resolve({
          ok: true,
          data: { apiKey: "sk-lx-stale-old", keyVersion: 1 },
        });

        let queuedSecretTask: Promise<void> = Promise.resolve();
        if (mode === "hide") {
          await clickUserButton(revealBtn);
          await flushMicrotasks();
        }
        if (mode === "snippet") {
          await clickUserButton(mounted.byId.get("btn-open-docs")!);
          await clickUserButton(mounted.byId.get("btn-docs-reveal-key")!);
          await flushMicrotasks();
          queuedSecretTask = clickUserButton(
            mounted.byId.get("btn-docs-copy")!,
          );
          await flushMicrotasks();
          await clickUserButton(mounted.byId.get("btn-close-docs")!);
        } else if (mode !== "hide-new") {
          queuedSecretTask = clickUserButton(mounted.byId.get("btn-copy-key")!);
          await flushMicrotasks();
        }

        await clickUserButton(resetBtn);
        const rotateTask = clickUserButton(
          mounted.byId.get("btn-confirm-reset-key")!,
        );
        await flushMicrotasks();

        if (mode === "hide") {
          expect(
            revealBtn.disabled,
            "hide mode Hide enabled during reset",
          ).toBe(false);
          await clickUserButton(revealBtn);
          await flushMicrotasks();
        }
        if (
          mode === "language" ||
          mode === "reject-first" ||
          mode === "snippet"
        ) {
          await mounted.navItems.get("settings")!.dispatch("click");
          mounted.emitLanguageChanged("zh-CN");
          await flushMicrotasks();
        }

        rotateCall.resolve(
          mode === "no-value"
            ? { ok: true, data: {} }
            : {
                ok: true,
                data: { apiKey: "sk-lx-fresh-new", keyVersion: 2 },
              },
        );
        await flushMicrotasks(12);

        if (mode === "hide-new") {
          expect(
            [revealBtn.textContent, revealBtn.disabled],
            "hide-new Hide enabled while new key is queued",
          ).toEqual(["Hide", false]);
          await clickUserButton(revealBtn);
          await flushMicrotasks();
        }

        const expected = expectedByMode[mode];
        const preView = view();
        const atRelease = [...submitted];
        expect(preView, `${mode} pre-release view`).toEqual(expected.preView);
        expect(atRelease, `${mode} submitted before url release`).toEqual([
          "url",
        ]);

        if (mode === "reject-first") {
          urlWrite.reject(new Error("busy"));
        } else {
          urlWrite.resolve(true);
        }

        await Promise.allSettled([
          endpointCopyTask,
          queuedSecretTask,
          rotateTask,
        ]);
        await flushMicrotasks(16);

        expect(resetBtn.disabled, `${mode} reset unlocked`).toBe(false);
        expect(submitted, `${mode} submitted after drain`).toEqual(
          expected.submitted,
        );
        expect(committed, `${mode} committed after drain`).toEqual(
          expected.committed,
        );
        expect(toasts, `${mode} toasts`).toEqual(expected.toasts);
        expect(toasts.length, `${mode} toast count`).toBe(
          expected.toasts.length,
        );
        expect(view(), `${mode} post-drain view`).toEqual(expected.postView);
      }

      // Placeholder-only Docs snippet remains independent of secretEpoch / docsModalEpoch across rotation.
      const placeholderUrlWrite = createDeferred<boolean>();
      const placeholderSubmitted: string[] = [];
      const placeholderCommitted: string[] = [];
      const placeholderMounted = await mountGatewayConsoleScript({
        waitForBootstrap: true,
        clipboardWriteText: async (text) => {
          const tag = text.startsWith("http://")
            ? "url"
            : text.includes("sk-lx-YOUR_API_KEY")
              ? "snippet-placeholder"
              : text === "sk-lx-rotated-after-placeholder"
                ? "new"
                : text;
          placeholderSubmitted.push(tag);
          if (tag === "url") {
            const ok = await placeholderUrlWrite.promise;
            if (ok) placeholderCommitted.push(tag);
            return ok;
          }
          placeholderCommitted.push(tag);
          return true;
        },
        unifiedGatewayOverrides: {
          rotateKey: async () => ({
            ok: true,
            data: { apiKey: "sk-lx-rotated-after-placeholder" },
          }),
        },
      });
      const placeholderEndpointBtn = placeholderMounted.byId
        .get("endpoint-list")!
        .children[0]?.children.find((child) => child.tagName === "BUTTON");
      const placeholderUrlTask = clickUserButton(placeholderEndpointBtn!);
      await flushMicrotasks();

      await clickUserButton(placeholderMounted.byId.get("btn-open-docs")!);
      const placeholderDocsCopyTask = clickUserButton(
        placeholderMounted.byId.get("btn-docs-copy")!,
      );
      await flushMicrotasks();
      await clickUserButton(placeholderMounted.byId.get("btn-close-docs")!);

      await clickUserButton(placeholderMounted.byId.get("btn-reset-key")!);
      const placeholderRotateTask = clickUserButton(
        placeholderMounted.byId.get("btn-confirm-reset-key")!,
      );
      await flushMicrotasks(12);
      expect(placeholderSubmitted).toEqual(["url"]);

      placeholderUrlWrite.resolve(true);
      await Promise.allSettled([
        placeholderUrlTask,
        placeholderDocsCopyTask,
        placeholderRotateTask,
      ]);
      await flushMicrotasks(16);
      expect(placeholderSubmitted).toEqual([
        "url",
        "snippet-placeholder",
        "new",
      ]);
      expect(placeholderCommitted).toEqual([
        "url",
        "snippet-placeholder",
        "new",
      ]);
    });

    it("keeps Hide enabled when a key is visible even while an obsolete reveal-key read is pending (R3 P3)", async () => {
      const readOld = createDeferred<unknown>();
      const rotateCall = createDeferred<unknown>();
      let secretCallCount = 0;
      const committed: string[] = [];

      const clickUserButton = async (btn: FakeElement): Promise<void> => {
        if (btn.disabled) return;
        await btn.dispatch("click");
      };

      const mounted = await mountGatewayConsoleScript({
        waitForBootstrap: true,
        clipboardWriteText: async (text) => {
          committed.push(text);
          return true;
        },
        unifiedGatewayOverrides: {
          getSecret: () => {
            secretCallCount += 1;
            if (secretCallCount === 1) {
              return readOld.promise;
            }
            return Promise.resolve({
              ok: true,
              data: { apiKey: "sk-lx-fresh-new", keyVersion: 2 },
            });
          },
          rotateKey: () => rotateCall.promise,
        },
      });

      const displayEl = mounted.byId.get("api-key-display")!;
      const revealBtn = mounted.byId.get("btn-reveal-key")!;
      const resetBtn = mounted.byId.get("btn-reset-key")!;
      const view = (): [string, string, boolean, boolean] => [
        displayEl.textContent,
        revealBtn.textContent,
        revealBtn.disabled,
        resetBtn.disabled,
      ];

      const staleRevealTask = clickUserButton(revealBtn);
      await flushMicrotasks();
      expect(secretCallCount).toBe(1);
      expect(revealBtn.disabled).toBe(true);

      await clickUserButton(resetBtn);
      const rotateTask = clickUserButton(
        mounted.byId.get("btn-confirm-reset-key")!,
      );
      await flushMicrotasks();
      rotateCall.resolve({
        ok: true,
        data: { apiKey: "sk-lx-fresh-new", keyVersion: 2 },
      });
      await rotateTask;
      await flushMicrotasks();

      // Rotation completed while readOld is still pending: Hide MUST be enabled.
      expect(view()).toEqual(["sk-lx-fresh-new", "Hide", false, false]);
      expect(committed).toEqual(["sk-lx-fresh-new"]);

      // First click on Hide immediately masks the visible key even before readOld settles.
      await clickUserButton(revealBtn);
      await flushMicrotasks();
      expect(view()).toEqual(["sk-lx-****1234", "Reveal", false, false]);

      // Settling obsolete readOld keeps the key masked and Reveal enabled.
      readOld.resolve({
        ok: true,
        data: { apiKey: "sk-lx-stale-old", keyVersion: 1 },
      });
      await staleRevealTask;
      await flushMicrotasks();
      expect(view()).toEqual(["sk-lx-****1234", "Reveal", false, false]);

      // Subsequent Reveal click works normally.
      await clickUserButton(revealBtn);
      await flushMicrotasks();
      expect(secretCallCount).toBe(2);
      expect(view()).toEqual(["sk-lx-fresh-new", "Hide", false, false]);
    });
  });
});

describe("#3600 gateway error surface sanitization", () => {
  it.each(["en", "zh-CN"] as const)(
    "keeps IPC paths, sockets, URLs, credentials, and stacks out of every surface (%s)",
    async (language) => {
      const leak = String.raw`127.0.0.1:18789 [::1]:18789 ws://127.0.0.1 http://0.0.0.0 http://10.0.0.5:8080 file:///home/demo/x /opt/secret/bin sk_live_synthetic token=secret_val api_key=secret_val SQLITE_CORRUPT DAEMON_UNREACHABLE C:\Users\demo\AppData\daemon.sock at ipc.js:142 Bearer sk_synthetic_placeholder`;
      const mounted = await mountGatewayConsoleScript({
        language,
        waitForBootstrap: true,
        gatewayModeState: {
          lastError: { code: "INTERNAL_ERROR", message: leak },
        },
        exitGateway: async () => {
          throw new Error(leak);
        },
        networkSnapshot: async () => {
          throw new Error(leak);
        },
        catalogSnapshot: async () => ({
          available: false,
          airgapBlocked: false,
          reason: leak,
          models: [],
        }),
        unifiedGatewayOverrides: {
          getStatus: async () => ({
            daemonReachable: true,
            running: true,
            port: 23333,
            lastError: { code: "INTERNAL_ERROR", message: leak },
          }),
        },
      });
      await mounted.navItems.get("models")!.dispatch("click");
      await mounted.navItems.get("network")!.dispatch("click");
      await flushMicrotasks();
      await mounted.byId.get("btn-return-full")!.dispatch("click");
      await flushMicrotasks();
      const text = [
        mounted.byId.get("global-banner"),
        mounted.byId.get("gw-error-banner"),
        mounted.byId.get("toast"),
        mounted.byId.get("catalog-models-list"),
        mounted.byId.get("panel-network"),
      ]
        .map((el) => (el ? collectText(el) : ""))
        .join(" ");
      expect(text).not.toMatch(
        /127\.0\.0\.1:18789|\[::1\]:18789|ws:\/\/127\.0\.0\.1|http:\/\/0\.0\.0\.0|10\.0\.0\.5:8080|file:\/\/\/home\/demo|\/opt\/secret\/bin|sk_live_synthetic|token=secret_val|api_key=secret_val|SQLITE_CORRUPT|DAEMON_UNREACHABLE|C:\\Users|file:\/\/\/etc|ipc\.js|Bearer|sk_synthetic_placeholder/,
      );
      expect(text).toContain(
        language === "zh-CN"
          ? zhCN.gatewayConsole.errUnknownAction
          : "Request failed",
      );

      const known = await mountGatewayConsoleScript({
        language,
        waitForBootstrap: true,
        unifiedGatewayOverrides: {
          getStatus: async () => ({
            running: false,
            daemonReachable: true,
            lastError: { code: "PORT_IN_USE" },
          }),
        },
      });
      expect(known.byId.get("gw-error-banner")?.textContent).toBe(
        language === "zh-CN"
          ? zhCN.gatewayConsole.portValidationError
          : "Port must be an integer between 1024 and 65535.",
      );
      expect(known.byId.get("gw-error-banner")?.textContent).not.toMatch(
        /127\.0\.0\.1:18789|\[::1\]:18789|ws:\/\/127\.0\.0\.1|http:\/\/0\.0\.0\.0|10\.0\.0\.5:8080|file:\/\/\/home\/demo|\/opt\/secret\/bin|sk_live_synthetic|token=secret_val|api_key=secret_val|SQLITE_CORRUPT|DAEMON_UNREACHABLE|C:\\Users|file:\/\/\/etc|ipc\.js|Bearer|sk_synthetic_placeholder/,
      );
    },
  );
});
