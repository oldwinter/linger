import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, type Browser, type Page } from "@playwright/test";

import { startAuditFixtureServer } from "./fixture-server";
import {
  classifyButtonSafety,
  classifyClickOutcome,
  computeEffectiveVisibility,
  formatMarkdownReport,
  toEvolutionFindings,
  type AncestorClipInfo,
  type AuditDefect,
  type AuditRunReport,
  type ButtonDescriptor,
  type ClickProbeResult,
  type RectBox,
  type RevealedElementProbe,
  type RouteAuditSummary,
  type ViewportSize,
} from "./probes";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(SCRIPT_DIR, "../..");
const REPO_ROOT = path.resolve(WEB_DIR, "../..");

export interface UiButtonAuditOptions {
  readonly allowDestructive?: boolean;
  readonly baseUrl?: string;
  readonly email?: string;
  readonly emitFindingsPath?: string;
  readonly includeSharedChromePerRoute?: boolean;
  readonly locale?: string;
  readonly maxButtonsPerRoute?: number;
  readonly outDir: string;
  readonly password?: string;
  readonly routes?: readonly string[];
  readonly settleMs?: number;
  readonly viewport?: ViewportSize;
}

interface RawRevealedCandidate {
  readonly ancestors: readonly AncestorClipInfo[];
  readonly hitTestMatchesSelf: boolean;
  readonly hitTestTopDescriptor: string;
  readonly id: string;
  readonly layoutRect: RectBox;
  readonly opacity: number;
  readonly pointerEvents: string;
  readonly role: string;
  readonly selector: string;
  readonly tag: string;
  readonly testId: string;
  readonly textPreview: string;
}

interface RawBeforeClickCheck {
  readonly ancestors: readonly AncestorClipInfo[];
  readonly hitTestMatchesSelf: boolean;
  readonly hitTestTopDescriptor: string;
  readonly rect: RectBox;
  readonly viewport: ViewportSize;
}

interface RawAfterClickState {
  readonly afterAriaChecked: string | null;
  readonly afterAriaControls: string | null;
  readonly afterAriaExpanded: string | null;
  readonly afterAriaPressed: string | null;
  readonly afterAriaSelected: string | null;
  readonly clipboardAttempted: boolean;
  readonly controlledElementMissing: boolean;
  readonly controlledElementRaw: RawRevealedCandidate | null;
  readonly customEventCount: number;
  readonly domMutationCount: number;
  readonly errorBoundaryDetected: boolean;
  readonly focusChanged: boolean;
  readonly landmarkResized: boolean;
  readonly revealedRaw: readonly RawRevealedCandidate[];
  readonly scrollChanged: boolean;
  readonly viewport: ViewportSize;
}

async function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (!address || typeof address === "string") {
        probe.close(() => reject(new Error("Could not allocate port")));
        return;
      }
      const { port } = address;
      probe.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

async function waitForHttpReady(
  url: string,
  timeoutMs = 45_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "unknown";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `Timed out waiting for ${url} after ${timeoutMs}ms (${lastError})`,
  );
}

async function findCachedChromiumExecutable(): Promise<string | undefined> {
  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), "Library/Caches/ms-playwright"),
    path.join(os.homedir(), ".cache/ms-playwright"),
  ].filter((item): item is string => Boolean(item));
  const relCandidates = [
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    "chrome-headless-shell-mac-arm64/chrome-headless-shell",
    "chrome-headless-shell-mac-x64/chrome-headless-shell",
    "chrome-linux/chrome",
    "chrome-linux64/chrome",
    "chrome-headless-shell-linux64/chrome-headless-shell",
  ];
  for (const root of cacheRoots) {
    if (!existsSync(root)) continue;
    const entries = (await readdir(root).catch(() => []))
      .filter((name) => name.startsWith("chromium"))
      .sort()
      .reverse();
    for (const entry of entries) {
      for (const rel of relCandidates) {
        const full = path.join(root, entry, rel);
        if (existsSync(full)) return full;
      }
    }
  }
  return undefined;
}

async function launchChromium(): Promise<Browser> {
  const attempts: Array<{
    readonly label: string;
    readonly options: Parameters<typeof chromium.launch>[0];
  }> = [];
  const defaultExec = chromium.executablePath();
  if (defaultExec && existsSync(defaultExec)) {
    attempts.push({ label: "bundled chromium", options: { headless: true } });
  }
  const cachedExec = await findCachedChromiumExecutable();
  if (cachedExec && cachedExec !== defaultExec) {
    attempts.push({
      label: "cached chromium",
      options: { executablePath: cachedExec, headless: true },
    });
  }
  attempts.push(
    { label: "system chrome", options: { channel: "chrome", headless: true } },
    { label: "system msedge", options: { channel: "msedge", headless: true } },
  );
  const errors: string[] = [];
  for (const attempt of attempts) {
    try {
      return await chromium.launch({
        ...attempt.options,
        args: [
          "--host-resolver-rules=MAP fonts.googleapis.com ~NOTFOUND, MAP fonts.gstatic.com ~NOTFOUND",
        ],
      });
    } catch (error) {
      errors.push(
        `${attempt.label}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  throw new Error(
    `Could not launch Chromium for UI button audit:\n${errors.join("\n")}`,
  );
}

async function startViteDevServer(
  teamHubBaseUrl: string,
): Promise<{ readonly baseUrl: string; close(): Promise<void> }> {
  const port = await allocateEphemeralPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const viteBin = path.join(WEB_DIR, "node_modules/vite/bin/vite.js");
  const child: ChildProcess = spawn(
    process.execPath,
    [viteBin, "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
    {
      cwd: WEB_DIR,
      env: {
        ...process.env,
        PORT: String(port),
        TEAMHUB_BASE_URL: teamHubBaseUrl,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4_000);
  });

  try {
    await waitForHttpReady(`${baseUrl}/healthz`, 45_000);
  } catch (error) {
    child.kill("SIGTERM");
    throw new Error(
      `Vite dev server failed to start on ${baseUrl}: ${error instanceof Error ? error.message : String(error)}\n${stderrTail}`,
      { cause: error },
    );
  }

  return {
    baseUrl,
    async close() {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 5_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

function hydrateRevealedProbe(
  raw: RawRevealedCandidate,
  viewport: ViewportSize,
): RevealedElementProbe {
  return {
    hitTestMatchesSelf: raw.hitTestMatchesSelf,
    hitTestTopDescriptor: raw.hitTestTopDescriptor,
    id: raw.id,
    layoutRect: raw.layoutRect,
    opacity: raw.opacity,
    pointerEvents: raw.pointerEvents,
    role: raw.role,
    selector: raw.selector,
    tag: raw.tag,
    testId: raw.testId,
    textPreview: raw.textPreview,
    visibility: computeEffectiveVisibility(
      raw.layoutRect,
      raw.ancestors,
      viewport,
    ),
  };
}

async function installPageTelemetry(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const win = window as unknown as Record<string, unknown>;
    // tsx/esbuild keepNames injects `__name(fn, name)` into serialized page.evaluate callbacks.
    if (typeof win.__name !== "function") {
      win.__name = (fn: unknown) => fn;
    }
    if (win.__lingerUiAuditInstalled) return;
    win.__lingerUiAuditInstalled = true;
    win.__lingerUiAuditClipboardCount = 0;
    win.__lingerUiAuditCustomEventCount = 0;

    const originalDispatch = window.dispatchEvent.bind(window);
    window.dispatchEvent = (event: Event) => {
      if (event.type.startsWith("linger:")) {
        win.__lingerUiAuditCustomEventCount =
          Number(win.__lingerUiAuditCustomEventCount ?? 0) + 1;
      }
      return originalDispatch(event);
    };

    try {
      const clip = navigator.clipboard;
      if (clip && typeof clip.writeText === "function") {
        const origWrite = clip.writeText.bind(clip);
        clip.writeText = async (text: string) => {
          win.__lingerUiAuditClipboardCount =
            Number(win.__lingerUiAuditClipboardCount ?? 0) + 1;
          try {
            return await origWrite(text);
          } catch {
            return undefined;
          }
        };
      }
    } catch {
      // Clipboard API may be non-configurable in restricted contexts.
    }
  });
}

async function discoverButtonsOnPage(page: Page): Promise<
  Array<{
    readonly descriptor: ButtonDescriptor;
    readonly inSharedChrome: boolean;
    readonly signatureKey: string;
  }>
> {
  return page.evaluate(() => {
    const INTERACTIVE_SELECTOR = [
      "button",
      '[role="button"]',
      '[role="tab"]',
      '[role="switch"]',
      "summary",
      "[aria-expanded]",
      "[aria-haspopup]",
    ].join(",");

    const describeSelector = (el: Element): string => {
      const testId = el.getAttribute("data-testid");
      if (testId) return `${el.tagName.toLowerCase()}[data-testid="${testId}"]`;
      if (el.id) return `${el.tagName.toLowerCase()}#${el.id}`;
      const ariaLabel = el.getAttribute("aria-label");
      if (ariaLabel) {
        return `${el.tagName.toLowerCase()}[aria-label="${ariaLabel.slice(0, 60)}"]`;
      }
      const text = (el.textContent ?? "")
        .trim()
        .replace(/\s+/g, " ")
        .slice(0, 48);
      if (text) return `${el.tagName.toLowerCase()}:text("${text}")`;
      const cls =
        typeof el.className === "string"
          ? el.className.split(/\s+/).filter(Boolean).slice(0, 3).join(".")
          : "";
      return cls
        ? `${el.tagName.toLowerCase()}.${cls}`
        : el.tagName.toLowerCase();
    };

    const isElementRendered = (el: HTMLElement): boolean => {
      if (!el.isConnected) return false;
      if (el.closest('[aria-hidden="true"], [hidden], [inert]')) return false;
      const style = window.getComputedStyle(el);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        Number(style.opacity) === 0 ||
        style.pointerEvents === "none"
      ) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width >= 4 && rect.height >= 4;
    };

    const allNodes = Array.from(
      document.querySelectorAll<HTMLElement>(INTERACTIVE_SELECTOR),
    );
    const seen = new Set<HTMLElement>();
    const results: Array<{
      readonly descriptor: ButtonDescriptor;
      readonly inSharedChrome: boolean;
      readonly signatureKey: string;
    }> = [];
    const occurrenceBySignature = new Map<string, number>();

    let index = 0;
    for (const el of allNodes) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (!isElementRendered(el)) continue;
      // Avoid auditing a nested clickable span inside a button separately.
      const parentButton = el.parentElement?.closest(
        'button, [role="button"], a[href]',
      );
      if (parentButton && parentButton !== el) continue;

      const tag = el.tagName.toLowerCase();
      const role =
        el.getAttribute("role") ?? (tag === "button" ? "button" : tag);
      const ariaLabel = (el.getAttribute("aria-label") ?? "").trim();
      const title = (el.getAttribute("title") ?? "").trim();
      const text = (el.textContent ?? "").trim().replace(/\s+/g, " ");
      const name = (ariaLabel || text || title).slice(0, 120);
      const testId = (el.getAttribute("data-testid") ?? "").trim();
      const disabled =
        (el as HTMLButtonElement).disabled === true ||
        el.getAttribute("aria-disabled") === "true";

      const baseSig = `${tag}|${role}|${testId}|${name}`;
      const occ = occurrenceBySignature.get(baseSig) ?? 0;
      occurrenceBySignature.set(baseSig, occ + 1);
      const signatureKey = `${baseSig}#${occ}`;

      const inSharedChrome = Boolean(
        el.closest(
          'nav, [data-testid="primary-nav"], [data-testid="room-secondary-nav"], aside[aria-label]',
        ),
      );
      const ariaPressed = el.getAttribute("aria-pressed");
      const inPressedRadioGroup =
        ariaPressed === "true" &&
        Boolean(
          el.parentElement?.querySelector(
            'button[aria-pressed="false"], [role="button"][aria-pressed="false"]',
          ),
        );

      results.push({
        descriptor: {
          ariaChecked: el.getAttribute("aria-checked"),
          ariaControls: el.getAttribute("aria-controls"),
          ariaCurrent: el.getAttribute("aria-current"),
          ariaExpanded: el.getAttribute("aria-expanded"),
          ariaHaspopup: el.getAttribute("aria-haspopup"),
          ariaLabel,
          ariaPressed,
          ariaSelected: el.getAttribute("aria-selected"),
          dataVoiceRisk: el.getAttribute("data-voice-risk"),
          disabled,
          href: el.getAttribute("href"),
          id: el.id,
          inPressedRadioGroup,
          index,
          name,
          role,
          selector: describeSelector(el),
          tag,
          target: el.getAttribute("target"),
          testId,
          title,
          type: el.getAttribute("type"),
        },
        inSharedChrome,
        signatureKey,
      });
      index += 1;
    }

    return results;
  });
}

async function tagButtonBySignature(
  page: Page,
  signatureKey: string,
  token: string,
): Promise<boolean> {
  return page.evaluate(
    ({ sig, tok }) => {
      for (const prev of document.querySelectorAll("[data-ui-audit-target]")) {
        prev.removeAttribute("data-ui-audit-target");
      }
      const INTERACTIVE_SELECTOR = [
        "button",
        '[role="button"]',
        '[role="tab"]',
        '[role="switch"]',
        "summary",
        "[aria-expanded]",
        "[aria-haspopup]",
      ].join(",");
      const allNodes = Array.from(
        document.querySelectorAll<HTMLElement>(INTERACTIVE_SELECTOR),
      );
      const occurrenceBySignature = new Map<string, number>();

      for (const el of allNodes) {
        if (!el.isConnected) continue;
        if (el.closest('[aria-hidden="true"], [hidden], [inert]')) continue;
        const style = window.getComputedStyle(el);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number(style.opacity) === 0 ||
          style.pointerEvents === "none"
        ) {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width < 4 || rect.height < 4) continue;
        const parentButton = el.parentElement?.closest(
          'button, [role="button"], a[href]',
        );
        if (parentButton && parentButton !== el) continue;

        const tag = el.tagName.toLowerCase();
        const role =
          el.getAttribute("role") ?? (tag === "button" ? "button" : tag);
        const ariaLabel = (el.getAttribute("aria-label") ?? "").trim();
        const title = (el.getAttribute("title") ?? "").trim();
        const text = (el.textContent ?? "").trim().replace(/\s+/g, " ");
        const name = (ariaLabel || text || title).slice(0, 120);
        const testId = (el.getAttribute("data-testid") ?? "").trim();
        const baseSig = `${tag}|${role}|${testId}|${name}`;
        const occ = occurrenceBySignature.get(baseSig) ?? 0;
        occurrenceBySignature.set(baseSig, occ + 1);
        if (`${baseSig}#${occ}` === sig) {
          el.setAttribute("data-ui-audit-target", tok);
          return true;
        }
      }
      return false;
    },
    { sig: signatureKey, tok: token },
  );
}

async function prepareBeforeClickProbe(
  page: Page,
  token: string,
): Promise<RawBeforeClickCheck | null> {
  return page.evaluate((tok) => {
    const target = document.querySelector<HTMLElement>(
      `[data-ui-audit-target="${tok}"]`,
    );
    if (!target) return null;

    const toRectBox = (rect: DOMRect): RectBox => ({
      bottom: rect.bottom,
      height: rect.height,
      left: rect.left,
      right: rect.right,
      top: rect.top,
      width: rect.width,
    });

    const collectAncestors = (el: HTMLElement): AncestorClipInfo[] => {
      const chain: AncestorClipInfo[] = [];
      let current = el.parentElement;
      while (current && current !== document.documentElement) {
        const style = window.getComputedStyle(current);
        chain.push({
          className:
            typeof current.className === "string" ? current.className : "",
          id: current.id,
          overflowX: style.overflowX,
          overflowY: style.overflowY,
          rect: toRectBox(current.getBoundingClientRect()),
          tag: current.tagName,
          testId: current.getAttribute("data-testid") ?? "",
        });
        current = current.parentElement;
      }
      return chain;
    };

    const describeEl = (el: Element | null): string => {
      if (!el) return "<none>";
      const testId = el.getAttribute("data-testid");
      if (testId) return `${el.tagName.toLowerCase()}[data-testid="${testId}"]`;
      if (el.id) return `${el.tagName.toLowerCase()}#${el.id}`;
      const cls =
        typeof el.className === "string"
          ? el.className.split(/\s+/).filter(Boolean).slice(0, 3).join(".")
          : "";
      return cls
        ? `${el.tagName.toLowerCase()}.${cls}`
        : el.tagName.toLowerCase();
    };

    const rect = toRectBox(target.getBoundingClientRect());
    const cx = Math.min(
      Math.max(rect.left + rect.width / 2, 1),
      window.innerWidth - 1,
    );
    const cy = Math.min(
      Math.max(rect.top + rect.height / 2, 1),
      window.innerHeight - 1,
    );
    const hitStack = document.elementsFromPoint(cx, cy);
    const topEl = hitStack[0] ?? null;
    const hitMatches =
      topEl !== null && (topEl === target || target.contains(topEl));

    // Record pre-existing overlays so we only inspect newly revealed ones.
    const OVERLAY_SELECTOR = [
      '[role="dialog"]',
      '[role="alertdialog"]',
      '[role="menu"]',
      '[role="listbox"]',
      '[role="region"]',
      '[data-testid*="popover"]',
      '[data-testid*="panel"]',
      '[data-testid*="drawer"]',
      '[data-testid*="menu"]',
      "dialog[open]",
    ].join(",");
    const existingOverlays = new Set<Element>(
      document.querySelectorAll(OVERLAY_SELECTOR),
    );

    const win = window as unknown as Record<string, unknown>;
    const addedElements = new Set<HTMLElement>();
    let domMutationCount = 0;

    const prevObserver = win.__lingerUiAuditObserver as
      | MutationObserver
      | undefined;
    prevObserver?.disconnect();

    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "childList") {
          for (const node of record.addedNodes) {
            if (node instanceof HTMLElement) {
              addedElements.add(node);
              domMutationCount += 1;
            }
          }
          if (record.removedNodes.length > 0) {
            domMutationCount += record.removedNodes.length;
          }
        } else if (record.type === "attributes") {
          const attrName = record.attributeName ?? "";
          if (attrName === "data-ui-audit-target") continue;
          const el = record.target as HTMLElement;
          if (
            attrName === "aria-expanded" ||
            attrName === "aria-pressed" ||
            attrName === "aria-selected" ||
            attrName === "aria-checked" ||
            attrName === "data-state" ||
            attrName === "open" ||
            attrName === "hidden" ||
            attrName === "class" ||
            attrName === "style"
          ) {
            domMutationCount += 1;
            if (
              attrName === "hidden" ||
              attrName === "open" ||
              attrName === "data-state"
            ) {
              addedElements.add(el);
            }
          }
        } else if (record.type === "characterData") {
          domMutationCount += 1;
        }
      }
    });

    observer.observe(document.body, {
      attributeFilter: [
        "aria-checked",
        "aria-controls",
        "aria-expanded",
        "aria-pressed",
        "aria-selected",
        "class",
        "data-state",
        "hidden",
        "open",
        "style",
      ],
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });

    const scrollSnapshot = Array.from(
      document.querySelectorAll<HTMLElement>("*"),
    )
      .filter((el) => el.scrollTop > 0 || el.scrollLeft > 0)
      .slice(0, 20)
      .map((el) => [el, el.scrollTop, el.scrollLeft] as const);

    const landmarkSnapshot: Array<readonly [HTMLElement, number, number]> = [];
    let anc: HTMLElement | null = target.parentElement;
    while (anc && anc !== document.body) {
      const ancTag = anc.tagName.toLowerCase();
      if (
        ancTag === "nav" ||
        ancTag === "aside" ||
        ancTag === "header" ||
        ancTag === "section"
      ) {
        const r = anc.getBoundingClientRect();
        landmarkSnapshot.push([anc, r.width, r.height]);
      }
      anc = anc.parentElement;
    }

    win.__lingerUiAuditObserver = observer;
    win.__lingerUiAuditState = {
      addedElements,
      beforeActiveElement: document.activeElement,
      beforeClipboardCount: Number(win.__lingerUiAuditClipboardCount ?? 0),
      beforeCustomEventCount: Number(win.__lingerUiAuditCustomEventCount ?? 0),
      beforeScrollX: window.scrollX,
      beforeScrollY: window.scrollY,
      existingOverlays,
      getMutationCount: () => domMutationCount,
      landmarkSnapshot,
      scrollSnapshot,
    };

    return {
      ancestors: collectAncestors(target),
      hitTestMatchesSelf: hitMatches,
      hitTestTopDescriptor: describeEl(topEl),
      rect,
      viewport: { height: window.innerHeight, width: window.innerWidth },
    };
  }, token);
}

async function collectAfterClickProbe(
  page: Page,
  token: string,
): Promise<RawAfterClickState> {
  return page.evaluate((tok) => {
    const win = window as unknown as Record<string, unknown>;
    const observer = win.__lingerUiAuditObserver as
      | MutationObserver
      | undefined;
    observer?.disconnect();
    win.__lingerUiAuditObserver = undefined;

    const state = win.__lingerUiAuditState as
      | {
          addedElements: Set<HTMLElement>;
          beforeActiveElement: Element | null;
          beforeClipboardCount: number;
          beforeCustomEventCount: number;
          beforeScrollX: number;
          beforeScrollY: number;
          existingOverlays: Set<Element>;
          getMutationCount: () => number;
          landmarkSnapshot: ReadonlyArray<
            readonly [HTMLElement, number, number]
          >;
          scrollSnapshot: ReadonlyArray<readonly [HTMLElement, number, number]>;
        }
      | undefined;

    const target = document.querySelector<HTMLElement>(
      `[data-ui-audit-target="${tok}"]`,
    );

    const toRectBox = (rect: DOMRect): RectBox => ({
      bottom: rect.bottom,
      height: rect.height,
      left: rect.left,
      right: rect.right,
      top: rect.top,
      width: rect.width,
    });

    const describeEl = (el: Element | null): string => {
      if (!el) return "<none>";
      const testId = el.getAttribute("data-testid");
      if (testId) return `${el.tagName.toLowerCase()}[data-testid="${testId}"]`;
      if (el.id) return `${el.tagName.toLowerCase()}#${el.id}`;
      const role = el.getAttribute("role");
      if (role) return `${el.tagName.toLowerCase()}[role="${role}"]`;
      const cls =
        typeof el.className === "string"
          ? el.className.split(/\s+/).filter(Boolean).slice(0, 3).join(".")
          : "";
      return cls
        ? `${el.tagName.toLowerCase()}.${cls}`
        : el.tagName.toLowerCase();
    };

    const collectAncestors = (el: HTMLElement): AncestorClipInfo[] => {
      const chain: AncestorClipInfo[] = [];
      let current = el.parentElement;
      while (current && current !== document.documentElement) {
        const style = window.getComputedStyle(current);
        chain.push({
          className:
            typeof current.className === "string" ? current.className : "",
          id: current.id,
          overflowX: style.overflowX,
          overflowY: style.overflowY,
          rect: toRectBox(current.getBoundingClientRect()),
          tag: current.tagName,
          testId: current.getAttribute("data-testid") ?? "",
        });
        current = current.parentElement;
      }
      return chain;
    };

    const probeElement = (el: HTMLElement): RawRevealedCandidate | null => {
      if (!el.isConnected) return null;
      // Ignore elements tucked inside closed native <dialog> elements, inert
      // subtrees, or screen-reader-only live regions.
      if (
        el.closest(
          'dialog:not([open]), [hidden], [inert], [aria-hidden="true"]',
        )
      ) {
        return null;
      }
      const clsStr = typeof el.className === "string" ? el.className : "";
      if (/\bsr-only\b/.test(clsStr)) return null;
      const style = window.getComputedStyle(el);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.clip === "rect(0px, 0px, 0px, 0px)" ||
        style.clipPath === "inset(50%)"
      ) {
        return null;
      }
      const layoutRect = toRectBox(el.getBoundingClientRect());
      if (layoutRect.width < 4 || layoutRect.height < 4) return null;
      // If a top-layer modal dialog or scrimmed menu is open, background page
      // elements outside that active overlay are expected to sit beneath it.
      const openOverlays = Array.from(
        document.querySelectorAll<HTMLElement>(
          'dialog[open], [aria-modal="true"], [role="menu"]',
        ),
      ).filter((overlay) => {
        const mStyle = window.getComputedStyle(overlay);
        const mRect = overlay.getBoundingClientRect();
        return (
          mStyle.display !== "none" &&
          mStyle.visibility !== "hidden" &&
          mRect.width >= 40 &&
          mRect.height >= 40
        );
      });
      const activeOverlay = openOverlays.at(-1);
      if (
        activeOverlay &&
        activeOverlay !== el &&
        !activeOverlay.contains(el) &&
        !el.contains(activeOverlay)
      ) {
        return null;
      }
      const ancestors = collectAncestors(el);

      // Compute visible center in-page for hit-test verification.
      let left = layoutRect.left;
      let top = layoutRect.top;
      let right = layoutRect.right;
      let bottom = layoutRect.bottom;
      for (const anc of ancestors) {
        const clipsX = anc.overflowX === "hidden" || anc.overflowX === "clip";
        const clipsY = anc.overflowY === "hidden" || anc.overflowY === "clip";
        if (clipsX) {
          left = Math.max(left, anc.rect.left);
          right = Math.min(right, anc.rect.right);
        }
        if (clipsY) {
          top = Math.max(top, anc.rect.top);
          bottom = Math.min(bottom, anc.rect.bottom);
        }
      }
      left = Math.max(left, 0);
      top = Math.max(top, 0);
      right = Math.min(right, window.innerWidth);
      bottom = Math.min(bottom, window.innerHeight);

      let hitMatches = true;
      let topDescriptor = "<clipped>";
      if (right - left > 4 && bottom - top > 4) {
        const cx = (left + right) / 2;
        const cy = (top + bottom) / 2;
        const hitStack = document.elementsFromPoint(cx, cy);
        const topEl = hitStack[0] ?? null;
        topDescriptor = describeEl(topEl);
        hitMatches =
          topEl !== null &&
          (topEl === el || el.contains(topEl) || topEl.contains(el));
      }

      return {
        ancestors,
        hitTestMatchesSelf: hitMatches,
        hitTestTopDescriptor: topDescriptor,
        id: el.id,
        layoutRect,
        opacity: Number(style.opacity),
        pointerEvents: style.pointerEvents,
        role: el.getAttribute("role") ?? "",
        selector: describeEl(el),
        tag: el.tagName.toLowerCase(),
        testId: el.getAttribute("data-testid") ?? "",
        textPreview: (el.textContent ?? "")
          .trim()
          .replace(/\s+/g, " ")
          .slice(0, 80),
      };
    };

    const afterAriaControls = target?.getAttribute("aria-controls") ?? null;
    const afterAriaExpanded = target?.getAttribute("aria-expanded") ?? null;
    let controlledElementMissing = false;
    let controlledElementRaw: RawRevealedCandidate | null = null;
    if (afterAriaControls) {
      const controlled = document.getElementById(afterAriaControls);
      if (!controlled) {
        controlledElementMissing = true;
      } else {
        controlledElementRaw = probeElement(controlled);
      }
    }

    const OVERLAY_SELECTOR = [
      '[role="dialog"]',
      '[role="alertdialog"]',
      '[role="menu"]',
      '[role="listbox"]',
      '[role="region"]',
      '[data-testid*="popover"]',
      '[data-testid*="panel"]',
      '[data-testid*="drawer"]',
      '[data-testid*="menu"]',
      "dialog[open]",
    ].join(",");

    const candidateEls = new Set<HTMLElement>();
    for (const overlay of document.querySelectorAll<HTMLElement>(
      OVERLAY_SELECTOR,
    )) {
      if (!state?.existingOverlays.has(overlay)) {
        candidateEls.add(overlay);
      }
    }
    if (state) {
      for (const added of state.addedElements) {
        if (!added.isConnected) continue;
        // Skip tiny inline icons/text spans inside the clicked button itself.
        if (target && target.contains(added)) continue;
        const rect = added.getBoundingClientRect();
        if (rect.width >= 24 && rect.height >= 20) {
          candidateEls.add(added);
        }
      }
    }

    // Keep top-level revealed roots rather than redundant nested descendants.
    const rootCandidates = Array.from(candidateEls).filter((el) => {
      for (const other of candidateEls) {
        if (other !== el && other.contains(el)) return false;
      }
      return true;
    });

    const revealedRaw: RawRevealedCandidate[] = [];
    for (const candidate of rootCandidates.slice(0, 8)) {
      const probed = probeElement(candidate);
      if (probed) revealedRaw.push(probed);
    }

    const rootEl = document.getElementById("root");
    const rootEmpty = !rootEl || rootEl.childElementCount === 0;
    const errorBoundaryDetected =
      rootEmpty ||
      Boolean(
        document.querySelector(
          '[data-testid="route-error"], [data-testid="full-page-route-error"]',
        ),
      );

    let scrollChanged =
      window.scrollX !== (state?.beforeScrollX ?? 0) ||
      window.scrollY !== (state?.beforeScrollY ?? 0);
    if (!scrollChanged && state) {
      for (const [el, prevTop, prevLeft] of state.scrollSnapshot) {
        if (
          el.isConnected &&
          (el.scrollTop !== prevTop || el.scrollLeft !== prevLeft)
        ) {
          scrollChanged = true;
          break;
        }
      }
    }

    const activeNow = document.activeElement;
    const focusChanged =
      activeNow !== null &&
      activeNow !== document.body &&
      activeNow !== target &&
      activeNow !== state?.beforeActiveElement;

    let landmarkResized = false;
    if (state) {
      for (const [el, prevW, prevH] of state.landmarkSnapshot) {
        if (!el.isConnected) continue;
        const r = el.getBoundingClientRect();
        if (
          Math.abs(r.width - prevW) >= 20 ||
          Math.abs(r.height - prevH) >= 20
        ) {
          landmarkResized = true;
          break;
        }
      }
    }

    return {
      afterAriaChecked: target?.getAttribute("aria-checked") ?? null,
      afterAriaControls,
      afterAriaExpanded,
      afterAriaPressed: target?.getAttribute("aria-pressed") ?? null,
      afterAriaSelected: target?.getAttribute("aria-selected") ?? null,
      clipboardAttempted:
        Number(win.__lingerUiAuditClipboardCount ?? 0) >
        (state?.beforeClipboardCount ?? 0),
      controlledElementMissing,
      controlledElementRaw,
      customEventCount:
        Number(win.__lingerUiAuditCustomEventCount ?? 0) -
        (state?.beforeCustomEventCount ?? 0),
      domMutationCount: state?.getMutationCount() ?? 0,
      errorBoundaryDetected,
      focusChanged,
      landmarkResized,
      revealedRaw,
      scrollChanged,
      viewport: { height: window.innerHeight, width: window.innerWidth },
    };
  }, token);
}

async function waitForPageSettled(page: Page, settleMs: number): Promise<void> {
  await page.waitForTimeout(settleMs);
  await page
    .evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    )
    .catch(() => undefined);
}

async function navigateToRoute(
  page: Page,
  baseUrl: string,
  route: string,
  settleAfterMs = 400,
): Promise<void> {
  const fullUrl = new URL(route, baseUrl).toString();
  const isRoomChatRoute = /\/rooms\/[^/]+\/chat(?:$|\?)/.test(route);
  await page.goto(fullUrl, { timeout: 30_000, waitUntil: "domcontentloaded" });
  // Wait for both shell chrome and the lazy route content (not just initial
  // nav icons or the route loading skeleton) to mount.
  await page
    .waitForFunction(
      (expectRoomChat) => {
        const root = document.getElementById("root");
        if (!root) return false;
        if (root.querySelector(".route-loading-surface")) return false;
        if (expectRoomChat) {
          return Boolean(
            root.querySelector(
              ".message-composer-input, [data-testid='agent-streaming-status-dock'], .room-timeline",
            ),
          );
        }
        const buttons = root.querySelectorAll("button, [role='button']").length;
        if (buttons === 0) return false;
        const main = root.querySelector("main");
        if (main && (main.textContent ?? "").trim().length > 0) {
          return true;
        }
        return buttons >= 12;
      },
      isRoomChatRoute,
      { timeout: 15_000 },
    )
    .catch(() => undefined);
  await waitForPageSettled(page, settleAfterMs);
}

async function signInLiveSession(
  page: Page,
  baseUrl: string,
  email: string,
  password: string,
): Promise<void> {
  await page.goto(new URL("/login", baseUrl).toString(), {
    timeout: 30_000,
    waitUntil: "domcontentloaded",
  });
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { exact: true, name: "Log in" }).click();
  await page.waitForURL(/\/t\/[^/]+\//, { timeout: 20_000 });
}

function sanitizeFileSegment(raw: string): string {
  return raw
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

export async function runUiButtonAudit(
  options: UiButtonAuditOptions,
): Promise<AuditRunReport> {
  const outDir = path.resolve(options.outDir);
  const screenshotsDir = path.join(outDir, "screenshots");
  await mkdir(screenshotsDir, { recursive: true });

  const settleMs = options.settleMs ?? 280;
  const maxButtonsPerRoute = options.maxButtonsPerRoute ?? 80;
  const viewport = options.viewport ?? { height: 900, width: 1440 };

  let fixtureHandle:
    | Awaited<ReturnType<typeof startAuditFixtureServer>>
    | undefined;
  let viteHandle: Awaited<ReturnType<typeof startViteDevServer>> | undefined;
  let browser: Browser | undefined;

  const mode: "fixture" | "live" = options.baseUrl ? "live" : "fixture";
  let baseUrl = options.baseUrl ?? "";
  let routes = options.routes ?? [];

  try {
    if (!options.baseUrl) {
      fixtureHandle = await startAuditFixtureServer();
      viteHandle = await startViteDevServer(fixtureHandle.baseUrl);
      baseUrl = viteHandle.baseUrl;
      if (routes.length === 0) {
        routes = fixtureHandle.defaultRoutes;
      }
    } else if (routes.length === 0) {
      routes = ["/"];
    }

    browser = await launchChromium();
    const context = await browser.newContext({
      locale: options.locale ?? "en-US",
      permissions: ["clipboard-read", "clipboard-write"],
      viewport,
    });
    const page = await context.newPage();
    await installPageTelemetry(page);

    if (mode === "live" && options.email && options.password) {
      await signInLiveSession(page, baseUrl, options.email, options.password);
    }

    const auditedSharedChromeSignatures = new Set<string>();
    const routeSummaries: RouteAuditSummary[] = [];
    const allDefects: AuditDefect[] = [];
    let totalDiscovered = 0;
    let totalAudited = 0;
    let totalSkipped = 0;
    let screenshotSeq = 0;

    for (const route of routes) {
      const routeStart = Date.now();
      await navigateToRoute(page, baseUrl, route);
      const discovered = await discoverButtonsOnPage(page);

      let buttonsAudited = 0;
      let buttonsSkippedDestructive = 0;
      let buttonsSkippedDisabled = 0;
      let buttonsSkippedExternal = 0;
      const routeDefects: AuditDefect[] = [];

      for (const entry of discovered) {
        if (buttonsAudited >= maxButtonsPerRoute) break;
        if (
          entry.inSharedChrome &&
          !options.includeSharedChromePerRoute &&
          auditedSharedChromeSignatures.has(entry.signatureKey)
        ) {
          continue;
        }

        const safety = classifyButtonSafety(entry.descriptor, {
          allowDestructive: options.allowDestructive,
        });
        if (safety.kind === "skip_disabled") {
          buttonsSkippedDisabled += 1;
          continue;
        }
        if (safety.kind === "skip_destructive") {
          buttonsSkippedDestructive += 1;
          continue;
        }
        if (safety.kind === "skip_external") {
          buttonsSkippedExternal += 1;
          continue;
        }

        if (entry.inSharedChrome) {
          auditedSharedChromeSignatures.add(entry.signatureKey);
        }

        const expectedPath = new URL(route, baseUrl).pathname;
        if (new URL(page.url()).pathname !== expectedPath) {
          await navigateToRoute(page, baseUrl, route);
        }

        const token = `btn-${buttonsAudited}`;
        let tagged = await tagButtonBySignature(
          page,
          entry.signatureKey,
          token,
        );
        if (!tagged) {
          await page.keyboard.press("Escape").catch(() => undefined);
          await waitForPageSettled(page, 120);
          tagged = await tagButtonBySignature(page, entry.signatureKey, token);
        }
        if (!tagged) {
          await navigateToRoute(page, baseUrl, route);
          tagged = await tagButtonBySignature(page, entry.signatureKey, token);
        }
        if (!tagged) continue;

        const locator = page
          .locator(`[data-ui-audit-target="${token}"]`)
          .first();
        await locator.scrollIntoViewIfNeeded().catch(() => undefined);
        const beforeCheck = await prepareBeforeClickProbe(page, token);
        if (!beforeCheck) continue;

        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];
        const httpServerErrors: string[] = [];
        let networkRequestCount = 0;
        let pendingLazyModules = 0;
        let fileChooserOpened = false;

        const onPageError = (error: Error) => {
          pageErrors.push(error.message);
        };
        const onConsole = (msg: { text(): string; type(): string }) => {
          if (msg.type() !== "error") return;
          const text = msg.text();
          // Fixture mode returns 404 for optional endpoints not registered in
          // the unit-test seed; keep real JS/React errors and 5xx responses strict.
          if (
            mode === "fixture" &&
            text.includes("the server responded with a status of 404")
          ) {
            return;
          }
          consoleErrors.push(text);
        };
        const onRequest = (req: { resourceType(): string; url(): string }) => {
          const reqUrl = req.url();
          if (
            reqUrl.includes("/v0/") ||
            reqUrl.includes("/api/") ||
            reqUrl.includes("/v1/")
          ) {
            networkRequestCount += 1;
          }
          if (
            req.resourceType() === "script" ||
            reqUrl.includes("/src/") ||
            reqUrl.includes("/.vite/deps/")
          ) {
            pendingLazyModules += 1;
          }
        };
        const onRequestFinishedOrFailed = (req: {
          resourceType(): string;
          url(): string;
        }) => {
          const reqUrl = req.url();
          if (
            req.resourceType() === "script" ||
            reqUrl.includes("/src/") ||
            reqUrl.includes("/.vite/deps/")
          ) {
            pendingLazyModules = Math.max(0, pendingLazyModules - 1);
          }
        };
        const onResponse = (res: { status(): number; url(): string }) => {
          if (res.status() >= 500) {
            httpServerErrors.push(`${res.status()} ${res.url()}`);
          }
        };
        const onFileChooser = () => {
          fileChooserOpened = true;
        };

        page.on("pageerror", onPageError);
        page.on("console", onConsole);
        page.on("request", onRequest);
        page.on("requestfinished", onRequestFinishedOrFailed);
        page.on("requestfailed", onRequestFinishedOrFailed);
        page.on("response", onResponse);
        page.on("filechooser", onFileChooser);

        const beforeUrl = page.url();
        let clickError: string | null = null;
        try {
          if (beforeCheck.hitTestMatchesSelf) {
            await locator.click({ timeout: 2_500 });
          }
        } catch (error) {
          clickError = error instanceof Error ? error.message : String(error);
        }

        await waitForPageSettled(page, settleMs);
        // Allow lazy React.lazy() popups/dialogs (such as SelectPopup or
        // CustomizeNavigationDialog) to finish compiling & mounting in Vite dev mode.
        const lazyDeadline = Date.now() + 1_500;
        while (Date.now() < lazyDeadline) {
          const waitingForControlled = await page
            .evaluate((tok) => {
              const target = document.querySelector<HTMLElement>(
                `[data-ui-audit-target="${tok}"]`,
              );
              const controlsId = target?.getAttribute("aria-controls");
              return Boolean(
                target?.getAttribute("aria-expanded") === "true" &&
                controlsId &&
                !document.getElementById(controlsId),
              );
            }, token)
            .catch(() => false);
          if (pendingLazyModules === 0 && !waitingForControlled) break;
          await waitForPageSettled(page, 120);
        }
        const afterUrl = page.url();
        const afterState = await collectAfterClickProbe(page, token);

        page.off("pageerror", onPageError);
        page.off("console", onConsole);
        page.off("request", onRequest);
        page.off("requestfinished", onRequestFinishedOrFailed);
        page.off("requestfailed", onRequestFinishedOrFailed);
        page.off("response", onResponse);
        page.off("filechooser", onFileChooser);

        const buttonVisibility = computeEffectiveVisibility(
          beforeCheck.rect,
          beforeCheck.ancestors,
          beforeCheck.viewport,
        );
        const controlledElementProbe = afterState.controlledElementRaw
          ? hydrateRevealedProbe(
              afterState.controlledElementRaw,
              afterState.viewport,
            )
          : null;
        const revealedElements = afterState.revealedRaw.map((raw) =>
          hydrateRevealedProbe(raw, afterState.viewport),
        );

        let revertFailed = false;
        let revertNote: string | null = null;

        // Check toggle reversibility on disclosures before cleaning up.
        const wasExpanded =
          entry.descriptor.ariaExpanded === "false" &&
          afterState.afterAriaExpanded === "true";

        // Preliminary classification before revert so we can screenshot open defect state!
        const preliminaryProbe: ClickProbeResult = {
          afterAriaChecked: afterState.afterAriaChecked,
          afterAriaControls: afterState.afterAriaControls,
          afterAriaExpanded: afterState.afterAriaExpanded,
          afterAriaPressed: afterState.afterAriaPressed,
          afterAriaSelected: afterState.afterAriaSelected,
          afterUrl,
          beforeUrl,
          button: entry.descriptor,
          buttonHitTestMatchesSelf:
            beforeCheck.hitTestMatchesSelf && clickError === null,
          buttonHitTestTopDescriptor:
            clickError ?? beforeCheck.hitTestTopDescriptor,
          buttonVisibility,
          clipboardAttempted: afterState.clipboardAttempted,
          consoleErrors,
          controlledElementMissing: afterState.controlledElementMissing,
          controlledElementProbe,
          customEventCount: afterState.customEventCount,
          domMutationCount: afterState.domMutationCount,
          errorBoundaryDetected: afterState.errorBoundaryDetected,
          fileChooserOpened,
          focusChanged: afterState.focusChanged,
          httpServerErrors,
          landmarkResized: afterState.landmarkResized,
          networkRequestCount,
          pageErrors,
          revertFailed: false,
          revertNote: null,
          revealedElements,
          route,
          scrollChanged: afterState.scrollChanged,
        };

        let screenshotPath: string | undefined;
        const prelimDefects = classifyClickOutcome(preliminaryProbe);
        if (prelimDefects.length > 0) {
          screenshotSeq += 1;
          const fileName = `${String(screenshotSeq).padStart(3, "0")}-${sanitizeFileSegment(route)}-${sanitizeFileSegment(entry.descriptor.name || "button")}.png`;
          const fullShotPath = path.join(screenshotsDir, fileName);
          await page
            .screenshot({ fullPage: false, path: fullShotPath })
            .catch(() => undefined);
          screenshotPath = path.relative(REPO_ROOT, fullShotPath);
        }

        if (wasExpanded && afterUrl === beforeUrl) {
          // Menus that mount a full-viewport backdrop scrim (like ActionMenu)
          // intentionally close via Escape or scrim press rather than re-clicking
          // the covered trigger.
          const hasScrim = await page
            .locator(".app-menu-scrim")
            .first()
            .isVisible()
            .catch(() => false);
          if (hasScrim) {
            await page.keyboard.press("Escape").catch(() => undefined);
            await waitForPageSettled(page, 160);
            const stillHasScrim = await page
              .locator(".app-menu-scrim")
              .first()
              .isVisible()
              .catch(() => false);
            if (stillHasScrim) {
              revertFailed = true;
              revertNote =
                "Pressing Escape failed to dismiss the open menu scrim.";
              await page
                .locator(".app-menu-scrim")
                .first()
                .click({ force: true, position: { x: 4, y: 4 } })
                .catch(() => undefined);
              await waitForPageSettled(page, 140);
            }
          } else {
            try {
              await locator.click({ timeout: 2_000 });
              await waitForPageSettled(page, 180);
              const collapsedExpanded =
                await locator.getAttribute("aria-expanded");
              if (collapsedExpanded === "true") {
                revertFailed = true;
                revertNote =
                  'Second click on expanded toggle left aria-expanded="true".';
              }
            } catch {
              // Some disclosures unmount or replace their trigger when opened (e.g. dialogs).
              await page.keyboard.press("Escape").catch(() => undefined);
              await waitForPageSettled(page, 140);
            }
          }
        } else if (
          afterState.revealedRaw.length > 0 ||
          afterState.afterAriaExpanded === "true"
        ) {
          await page.keyboard.press("Escape").catch(() => undefined);
          await waitForPageSettled(page, 160);
          const remainingDialogClose = page
            .locator(
              'dialog[open] button[aria-label="Close"], [role="dialog"] button[aria-label="Close"]',
            )
            .first();
          if (await remainingDialogClose.isVisible().catch(() => false)) {
            await remainingDialogClose
              .click({ timeout: 1_500 })
              .catch(() => undefined);
            await waitForPageSettled(page, 140);
          }
        }

        if (revertFailed && !screenshotPath) {
          screenshotSeq += 1;
          const fileName = `${String(screenshotSeq).padStart(3, "0")}-${sanitizeFileSegment(route)}-stuck-${sanitizeFileSegment(entry.descriptor.name || "button")}.png`;
          const fullShotPath = path.join(screenshotsDir, fileName);
          await page
            .screenshot({ fullPage: false, path: fullShotPath })
            .catch(() => undefined);
          screenshotPath = path.relative(REPO_ROOT, fullShotPath);
        }

        const finalProbe: ClickProbeResult = {
          ...preliminaryProbe,
          revertFailed,
          revertNote,
          screenshotPath,
        };
        const defects = classifyClickOutcome(finalProbe);
        routeDefects.push(...defects);
        allDefects.push(...defects);
        buttonsAudited += 1;

        if (afterUrl !== beforeUrl) {
          await navigateToRoute(page, baseUrl, route);
        }
      }

      const routeSkipped =
        buttonsSkippedDestructive +
        buttonsSkippedDisabled +
        buttonsSkippedExternal;
      totalDiscovered += discovered.length;
      totalAudited += buttonsAudited;
      totalSkipped += routeSkipped;

      const routeDurationMs = Date.now() - routeStart;
      process.stderr.write(
        `[ui-button-audit] ${route}: discovered=${discovered.length} audited=${buttonsAudited} skipped=${routeSkipped} defects=${routeDefects.length} (${routeDurationMs}ms)\n`,
      );
      routeSummaries.push({
        buttonsAudited,
        buttonsDiscovered: discovered.length,
        buttonsSkippedDestructive,
        buttonsSkippedDisabled,
        buttonsSkippedExternal,
        defects: routeDefects,
        durationMs: routeDurationMs,
        route,
      });
    }

    const report: AuditRunReport = {
      baseUrl,
      defects: allDefects,
      generatedAt: new Date().toISOString(),
      mode,
      routes: routeSummaries,
      totalAudited,
      totalDiscovered,
      totalSkipped,
    };

    await writeFile(
      path.join(outDir, "report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      path.join(outDir, "report.md"),
      formatMarkdownReport(report),
      "utf8",
    );

    if (options.emitFindingsPath) {
      const findings = toEvolutionFindings(report);
      await mkdir(path.dirname(path.resolve(options.emitFindingsPath)), {
        recursive: true,
      });
      await writeFile(
        path.resolve(options.emitFindingsPath),
        `${JSON.stringify(findings, null, 2)}\n`,
        "utf8",
      );
    }

    return report;
  } finally {
    await browser?.close().catch(() => undefined);
    await viteHandle?.close().catch(() => undefined);
    await fixtureHandle?.close().catch(() => undefined);
  }
}
