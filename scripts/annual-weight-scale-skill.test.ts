import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  defaultFragmentTheme,
  type FragmentTheme,
  hostedFragmentDocument,
  htmlFragmentContentSecurityPolicy,
} from "../apps/web/src/features/rooms/chat/html-fragment-host";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const SKILL_DIR = path.join(
  REPO_ROOT,
  "skills/builtin/annual-weight-scale/1.0.0",
);
const CATALOG_PATH = path.join(REPO_ROOT, "skills/builtin/catalog.yaml");
const SKILL_MD = readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8");
const SCAN_RULES_MD = readFileSync(
  path.join(SKILL_DIR, "references/connector-scan-rules.md"),
  "utf8",
);
const TEMPLATE_HTML = readFileSync(
  path.join(SKILL_DIR, "references/scale-card-template.html"),
  "utf8",
);

const HAN_CHAR_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;
const EXCLAMATION_RE = /[!\uFF01]/u;

interface CatalogManifest {
  manifest_id: string;
  version: string;
  package_path: string;
}

interface CatalogSkill {
  skill_id: string;
  bootstrap_manifest_id: string;
  default_agent_types: string[];
  manifests: CatalogManifest[];
}

interface CatalogDoc {
  schema_version: number;
  skills: CatalogSkill[];
}

function serializeHydrationJson(payload: Record<string, unknown>): string {
  return JSON.stringify(payload)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("'", "\\u0027");
}

function hydrateTemplate(
  payload: Record<string, unknown>,
  options?: {
    reducedMotion?: boolean;
    theme?: FragmentTheme;
    clipboardBehavior?: "resolve" | "reject" | "absent";
    execCommandResult?: boolean;
  },
): {
  dom: JSDOM;
  hosted: string;
  getRafCalls: () => number;
  getCopiedValues: () => string[];
  getExecCommandCalls: () => number;
} {
  const safeJson = serializeHydrationJson(payload);
  const hydratedSnippet = TEMPLATE_HTML.replace(
    /<script id="scale-data" type="application\/json">[\s\S]*?<\/script>/u,
    `<script id="scale-data" type="application/json">\n${safeJson}\n</script>`,
  );
  const hosted = hostedFragmentDocument(
    hydratedSnippet,
    options?.theme ?? defaultFragmentTheme,
  );
  let rafCalls = 0;
  let execCommandCalls = 0;
  const copiedValues: string[] = [];

  const dom = new JSDOM(hosted, {
    runScripts: "dangerously",
    beforeParse(window) {
      window.matchMedia = ((query: string) => ({
        matches:
          Boolean(options?.reducedMotion) &&
          query.includes("prefers-reduced-motion"),
        media: query,
        onchange: null,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {
          return false;
        },
      })) as typeof window.matchMedia;

      window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        rafCalls += 1;
        if (options?.reducedMotion) return 0;
        if (rafCalls <= 4) {
          cb(rafCalls * 16);
        }
        return rafCalls;
      }) as typeof window.requestAnimationFrame;

      window.cancelAnimationFrame = () => {};

      if (
        options?.clipboardBehavior &&
        options.clipboardBehavior !== "absent"
      ) {
        Object.defineProperty(window.navigator, "clipboard", {
          configurable: true,
          value: {
            writeText(text: string) {
              if (options.clipboardBehavior === "resolve") {
                copiedValues.push(text);
                return Promise.resolve();
              }
              return Promise.reject(new Error("NotAllowedError"));
            },
          },
        });
      }

      if (options?.execCommandResult !== undefined) {
        (
          window.document as Document & {
            execCommand: (commandId: string) => boolean;
          }
        ).execCommand = (commandId: string) => {
          if (commandId === "copy") {
            execCommandCalls += 1;
            const active = window.document.activeElement as
              | HTMLTextAreaElement
              | HTMLInputElement
              | null;
            if (options.execCommandResult && active && "value" in active) {
              copiedValues.push(active.value);
            }
            return options.execCommandResult;
          }
          return false;
        };
      }
    },
  });

  return {
    dom,
    hosted,
    getRafCalls: () => rafCalls,
    getCopiedValues: () => copiedValues,
    getExecCommandCalls: () => execCommandCalls,
  };
}

function decodeShareSvg(doc: Document): { xml: string; svgDoc: Document } {
  const img = doc.getElementById("bscale-share-img") as HTMLImageElement | null;
  expect(img).not.toBeNull();
  const src = img?.getAttribute("src") ?? "";
  expect(src.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
  const xml = decodeURIComponent(
    src.slice("data:image/svg+xml;charset=utf-8,".length),
  );
  const Parser = doc.defaultView?.DOMParser;
  expect(Parser).toBeDefined();
  const svgDoc = new Parser!().parseFromString(xml, "image/svg+xml");
  expect(svgDoc.querySelectorAll("parsererror")).toHaveLength(0);
  return { xml, svgDoc };
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/u, "");
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function hslToRgb(
  h: number,
  sPct: number,
  lPct: number,
): [number, number, number] {
  const s = sPct / 100;
  const l = lPct / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r1, g1, b1]: [number, number, number] =
    h < 60
      ? [c, x, 0]
      : h < 120
        ? [x, c, 0]
        : h < 180
          ? [0, c, x]
          : h < 240
            ? [0, x, c]
            : h < 300
              ? [x, 0, c]
              : [c, 0, x];
  return [
    Math.round((r1 + m) * 255),
    Math.round((g1 + m) * 255),
    Math.round((b1 + m) * 255),
  ];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const linear = [r, g, b].map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.03928
      ? srgb / 12.92
      : Math.pow((srgb + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(
  fg: [number, number, number],
  bg: [number, number, number],
): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("annual-weight-scale built-in Skill package", () => {
  it("registers cleanly in skills/builtin/catalog.yaml for anotherme only", () => {
    const catalog = parseYaml(readFileSync(CATALOG_PATH, "utf8")) as CatalogDoc;
    expect(catalog.schema_version).toBe(1);
    const entry = catalog.skills.find(
      (item) => item.skill_id === "simplexai_annual_weight_scale",
    );
    expect(entry).toEqual({
      skill_id: "simplexai_annual_weight_scale",
      bootstrap_manifest_id:
        "skill_manifest_simplexai_annual_weight_scale_1_0_0",
      default_agent_types: ["anotherme"],
      manifests: [
        {
          manifest_id: "skill_manifest_simplexai_annual_weight_scale_1_0_0",
          version: "1.0.0",
          package_path: "builtin/annual-weight-scale/1.0.0",
        },
      ],
    });
  });

  it("ships valid frontmatter and contains zero raw Han characters across package files", () => {
    expect(SKILL_MD).toMatch(/^---\nname: annual-weight-scale\ndescription:/u);
    for (const content of [SKILL_MD, SCAN_RULES_MD, TEMPLATE_HTML]) {
      expect(HAN_CHAR_RE.test(content)).toBe(false);
    }
  });

  it("documents read-only 366-day scan rules, RFC 8259 JSON escapes, Direct Room boundary, and hard safety redlines", () => {
    const combinedDocs = `${SKILL_MD}\n${SCAN_RULES_MD}`;

    // Zero bank binding & read-only connectors
    expect(combinedDocs).toContain("Zero bank or card binding");
    expect(combinedDocs).toContain("readOnly: true");
    expect(combinedDocs).toContain("366");
    expect(combinedDocs).toContain("teamhub apps list --json");
    expect(combinedDocs).toContain("teamhub apps connect");
    expect(combinedDocs).toContain("teamhub gcal list");
    expect(combinedDocs).toContain("teamhub outlook-calendar list");
    expect(combinedDocs).toContain("teamhub gmail list");
    expect(combinedDocs).toContain("teamhub outlook list");
    expect(combinedDocs).toContain("teamhub feishu-mail list");

    // Exact connector caveats verified against teamhub-cli
    expect(combinedDocs).toContain("--query");
    expect(combinedDocs).toContain("--unread");
    expect(combinedDocs).toContain("50 characters");
    expect(combinedDocs).toContain("--folder all");

    // Valid RFC 8259 JSON Unicode escaping (never invalid <\!--)
    expect(combinedDocs).toContain("\\u003c");
    expect(combinedDocs).toContain("\\u003e");
    expect(combinedDocs).toContain("\\u0026");
    expect(combinedDocs).toContain("\\u0027");
    expect(combinedDocs).not.toContain("<\\!--");

    // Safety closure, Direct Room boundary & prohibitions
    expect(SKILL_MD).toContain("Untrusted external data fencing");
    expect(SKILL_MD).toContain("Never auto-send emails");
    expect(SKILL_MD).toContain("Never auto-delete or modify calendar events");
    expect(SKILL_MD).toContain("Never auto-fetch `List-Unsubscribe` URLs");
    expect(SKILL_MD).toContain("Direct Room only for unredacted scales");
    expect(SKILL_MD).toContain('"presentation":"canvas"');
    expect(SKILL_MD).toContain("teamhub docs create");
    expect(SKILL_MD).toContain("teamhub routine create");

    // Brand and copy discipline
    expect(SKILL_MD).toContain("LingerX");
    expect(SKILL_MD).not.toMatch(/\bLinger\b/u);
    const skillProseWithoutInlineCode = SKILL_MD.replace(/`[^`]*`/gu, "");
    expect(EXCLAMATION_RE.test(skillProseWithoutInlineCode)).toBe(false);
  });

  it("enforces host theme variables, 500px width, sandbox CSP, coarse-pointer rules, and >=4.5:1 light/dark contrast", () => {
    expect(Buffer.byteLength(TEMPLATE_HTML, "utf8")).toBeLessThan(128 * 1024);
    expect(TEMPLATE_HTML).not.toMatch(/<!DOCTYPE|<html\b|<head\b|<body\b/iu);
    expect(TEMPLATE_HTML).not.toContain("var(--app-");
    const templateWithoutSvgNamespace = TEMPLATE_HTML.replaceAll(
      "http://www.w3.org/2000/svg",
      "",
    );
    expect(templateWithoutSvgNamespace).not.toMatch(/https?:\/\//iu);
    expect(TEMPLATE_HTML).not.toMatch(
      /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|fetch\(|XMLHttpRequest|WebSocket|createObjectURL)\b|<form\b|<iframe\b|download\s*[:=]/iu,
    );
    expect(TEMPLATE_HTML).toContain("max-width: var(--chat-card-width, 500px)");
    expect(TEMPLATE_HTML).toContain("padding-right: 84px;");
    expect(TEMPLATE_HTML).toContain("-webkit-line-clamp: 2;");
    expect(TEMPLATE_HTML).toContain("@media (pointer: coarse)");
    expect(TEMPLATE_HTML).toContain("touch-action: pan-y;");
    expect(TEMPLATE_HTML).toContain("min-height: 44px;");
    expect(TEMPLATE_HTML).toContain("bscale-date-cell");
    expect(TEMPLATE_HTML).toContain("white-space: nowrap;");
    expect(TEMPLATE_HTML).toContain("@media (prefers-reduced-motion: reduce)");

    // Style block has zero harsh hardcoded #ffffff or #000000 backgrounds
    const styleMatch = TEMPLATE_HTML.match(/<style>([\s\S]*?)<\/style>/u);
    expect(styleMatch).not.toBeNull();
    const styleCss = styleMatch?.[1] ?? "";
    expect(styleCss).not.toMatch(/#(?:fff(?:fff)?|000(?:000)?)\b/iu);

    // Every --color-* CSS token used in the template exists in html-fragment-host.ts
    const validTokens = new Set(Object.keys(defaultFragmentTheme));
    const usedColorTokens = Array.from(
      TEMPLATE_HTML.matchAll(/var\((--color-[a-z-]+)\)/gu),
      (m) => m[1],
    );
    expect(usedColorTokens.length).toBeGreaterThan(10);
    for (const token of usedColorTokens) {
      expect(validTokens.has(token), `Unknown host token ${token}`).toBe(true);
    }

    // Passes through real hostedFragmentDocument with strict CSP
    const hosted = hostedFragmentDocument(TEMPLATE_HTML);
    expect(hosted).toContain(htmlFragmentContentSecurityPolicy);
    expect(hosted).toContain("connect-src 'none'");
    expect(hosted).toContain("form-action 'none'");
    expect(hosted).toContain("frame-src 'none'");
    expect(hosted).toContain("img-src data: blob:");

    // Contrast >= 4.5:1 for Light (defaultFragmentTheme) and Dark (Town Dark tokens)
    const lightBgPrimary = hexToRgb(
      defaultFragmentTheme["--color-background-primary"],
    );
    const lightBgSecondary = hexToRgb(
      defaultFragmentTheme["--color-background-secondary"],
    );
    const lightPairs: [
      string,
      [number, number, number],
      [number, number, number],
    ][] = [
      [
        "light primary text on primary bg",
        hexToRgb(defaultFragmentTheme["--color-text-primary"]),
        lightBgPrimary,
      ],
      [
        "light primary text on secondary bg",
        hexToRgb(defaultFragmentTheme["--color-text-primary"]),
        lightBgSecondary,
      ],
      [
        "light secondary text on secondary bg",
        hexToRgb(defaultFragmentTheme["--color-text-secondary"]),
        lightBgSecondary,
      ],
      [
        "light tertiary text on primary bg",
        hexToRgb(defaultFragmentTheme["--color-text-tertiary"]),
        lightBgPrimary,
      ],
      [
        "light on-accent text on accent bg",
        hexToRgb(defaultFragmentTheme["--color-on-accent"]),
        hexToRgb(defaultFragmentTheme["--color-accent"]),
      ],
      [
        "light success text on primary bg",
        hexToRgb(defaultFragmentTheme["--color-text-success"]),
        lightBgPrimary,
      ],
      [
        "light warning text on primary bg",
        hexToRgb(defaultFragmentTheme["--color-text-warning"]),
        lightBgPrimary,
      ],
    ];

    const darkCss = readFileSync(
      path.join(REPO_ROOT, "apps/web/src/app/visual-theme.css"),
      "utf8",
    ).split(':root[data-theme="dark"]')[1]!;
    const darkToken = (name: string) => {
      const match = darkCss.match(
        new RegExp(
          String.raw`--town-${name}:\s*([\d.]+)\s+([\d.]+)%\s+([\d.]+)%`,
          "u",
        ),
      );
      if (!match) throw new Error(`Missing Town Dark token: ${name}`);
      return hslToRgb(Number(match[1]), Number(match[2]), Number(match[3]));
    };
    const darkBgPrimary = darkToken("card");
    const darkBgSecondary = darkToken("muted");
    const darkFgPrimary = darkToken("foreground");
    const darkFgSecondary = darkToken("secondary-foreground");
    const darkFgTertiary = darkToken("muted-foreground");
    const darkOnAccent = darkToken("primary-foreground");
    const darkSuccess = darkToken("success");
    const darkWarning = darkToken("warning");

    const darkPairs: [
      string,
      [number, number, number],
      [number, number, number],
    ][] = [
      ["dark primary text on primary bg", darkFgPrimary, darkBgPrimary],
      ["dark primary text on secondary bg", darkFgPrimary, darkBgSecondary],
      ["dark secondary text on secondary bg", darkFgSecondary, darkBgSecondary],
      ["dark tertiary text on primary bg", darkFgTertiary, darkBgPrimary],
      ["dark on-accent text on accent bg", darkOnAccent, darkFgPrimary],
      ["dark success text on primary bg", darkSuccess, darkBgPrimary],
      ["dark warning text on primary bg", darkWarning, darkBgPrimary],
    ];

    for (const [label, fg, bg] of [...lightPairs, ...darkPairs]) {
      expect(contrastRatio(fg, bg), `${label} contrast`).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });
});

describe("annual-weight-scale interactive runtime behavior", () => {
  const samplePayload = {
    locale: "en",
    status: "ready",
    currency: "USD",
    currencySymbol: "$",
    availablePans: ["spend", "meetings"],
    spend: {
      items: [
        {
          id: "b",
          name: "Mid Subscription",
          annualizedValue: 180,
          cadence: "Monthly",
          formula: "$15/mo x 12 = $180/yr",
          validThru: "2027-01-04",
          source: "mail",
        },
        {
          id: "a",
          name: "Heavy Cloud Suite",
          annualizedValue: 360,
          cadence: "Monthly",
          formula: "$30/mo x 12 = $360/yr",
          validThru: "2027-01-12",
          source: "mail",
        },
        {
          id: "c",
          name: "Light Digest",
          annualizedValue: 60,
          cadence: "Annual",
          formula: "$60/yr x 1 = $60/yr",
          validThru: "2027-04-01",
          source: "mail",
        },
      ],
    },
    meetings: {
      items: [
        {
          id: "m1",
          name: "Weekly Status Call",
          annualizedValue: 52,
          cadence: "Weekly",
          formula: "1.0 h/wk x 52 = 52 h/yr",
          validThru: "2026-12-16",
          source: "calendar",
        },
      ],
    },
  };

  it("uses 2-row header clearing top-right host overlay, sorts descending, shows % share, and locks gauge max at 1.15x peak", () => {
    const { dom } = hydrateTemplate(samplePayload, { reducedMotion: true });
    const { document } = dom.window;

    // 2-row header: brand row followed by dedicated nav row with tabs + sound toggle
    const header = document.querySelector(".bscale-header");
    expect(header?.children).toHaveLength(2);
    expect(header?.children[0].className).toBe("bscale-brand-group");
    expect(header?.children[1].className).toBe("bscale-nav-row");
    expect(header?.children[1].querySelector(".bscale-seg")).not.toBeNull();
    expect(
      header?.children[1].querySelector("#bscale-sound-btn"),
    ).not.toBeNull();

    const weightButtons = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".bscale-weight"),
    );
    expect(weightButtons).toHaveLength(3);

    // Strictly sorted descending even though input was unsorted
    const values = weightButtons.map((btn) =>
      Number(btn.getAttribute("data-annualized")),
    );
    expect(values).toEqual([360, 180, 60]);

    // % share badges rendered on every weight block (60%, 30%, 10%)
    const shares = weightButtons.map(
      (btn) => btn.querySelector(".bscale-weight-share")?.textContent,
    );
    expect(shares).toEqual(["60%", "30%", "10%"]);

    // Fixed proportional heights >= 44px and widened area dynamic range
    const areas = weightButtons.map((btn) =>
      Number(btn.getAttribute("data-area-px")),
    );
    expect(areas[0]).toBeGreaterThan(areas[1]);
    expect(areas[1]).toBeGreaterThan(areas[2]);
    // 6x cost ratio (360 vs 60) produces >= 2.8x physical area ratio
    expect(areas[0] / areas[2]).toBeGreaterThanOrEqual(2.8);
    for (const btn of weightButtons) {
      expect(parseInt(btn.style.height, 10)).toBeGreaterThanOrEqual(44);
    }

    // Initial locked gauge range = (360 + 180 + 60) * 1.15 = 690.00
    const gaugeBefore = document.querySelector(".bscale-gauge-svg");
    expect(gaugeBefore?.getAttribute("data-locked-gauge-max")).toBe("690.00");
    expect(gaugeBefore?.getAttribute("data-active-total")).toBe("600.00");
    const angleBefore = Number(gaugeBefore?.getAttribute("data-needle-angle"));

    // Lift heaviest weight ($360) and verify focus restores to chip rather than document.body
    weightButtons[0].focus();
    weightButtons[0].click();
    expect(document.activeElement?.getAttribute("data-focus-key")).toBe(
      "chip:spend:a",
    );

    const gaugeAfter = document.querySelector(".bscale-gauge-svg");
    expect(gaugeAfter?.getAttribute("data-locked-gauge-max")).toBe("690.00");
    expect(gaugeAfter?.getAttribute("data-active-total")).toBe("240.00");
    const angleAfter = Number(gaugeAfter?.getAttribute("data-needle-angle"));
    expect(angleAfter).toBeLessThan(angleBefore - 50);

    // Relief pill and non-destructive bracketed closure prompt
    const reliefPill = document.getElementById("bscale-relief-pill");
    expect(reliefPill?.textContent).toContain("60%");
    const draftPrompt = document.getElementById("bscale-draft-prompt");
    expect(draftPrompt?.textContent).toContain('["Heavy Cloud Suite"]');
    expect(draftPrompt?.textContent).toContain("strictly as item names");

    const scaleRootText =
      document.getElementById("bscale-root")?.textContent ?? "";
    expect(EXCLAMATION_RE.test(scaleRootText)).toBe(false);
    expect(scaleRootText).not.toContain("...");

    // Formula tab displays exact annualization math with nowrap date cells
    document.querySelector<HTMLButtonElement>('[data-tab="formula"]')?.click();
    const formulaText =
      document.getElementById("bscale-root")?.textContent ?? "";
    expect(formulaText).toContain("$30/mo x 12 = $360/yr");
    expect(formulaText).toContain("2027-01-12");
    const dateCells = document.querySelectorAll("td.bscale-date-cell");
    expect(dateCells.length).toBeGreaterThan(0);
    expect(EXCLAMATION_RE.test(formulaText)).toBe(false);
    expect(formulaText).not.toContain("...");

    // Share tab renders data:image/svg+xml <img> (zero <a download>), default redacted
    document.querySelector<HTMLButtonElement>('[data-tab="share"]')?.click();
    expect(document.querySelector("a[download]")).toBeNull();
    expect(document.getElementById("bscale-download-svg-btn")).toBeNull();
    const spendToggle = document.getElementById(
      "bscale-share-spend-toggle",
    ) as HTMLInputElement | null;
    expect(spendToggle?.checked).toBe(false);

    const { svgDoc } = decodeShareSvg(document);
    const svgText = svgDoc.documentElement.textContent ?? "";
    expect(svgText).toContain("-60%");
    expect(svgText).toContain("Annual burden down 60%");
    expect(svgText).toContain("Auto-redacted");
    expect(svgText).not.toContain("Heavy Cloud Suite");
    expect(svgText).not.toContain("$360");

    const shareRootText =
      document.getElementById("bscale-root")?.textContent ?? "";
    expect(shareRootText).toContain("Right-click or drag card image to save");
    expect(EXCLAMATION_RE.test(shareRootText)).toBe(false);
    expect(shareRootText).not.toContain("...");
  });

  it("widens physical weight area dynamic range across 25x cost gaps and prevents long-name area inversion", () => {
    const widePayload = {
      locale: "en",
      status: "ready",
      currency: "USD",
      currencySymbol: "$",
      availablePans: ["spend"],
      spend: {
        items: [
          {
            id: "giant",
            name: "Core Cloud",
            annualizedValue: 1500,
            cadence: "Monthly",
            formula: "$125/mo x 12 = $1,500/yr",
            validThru: "2027-01-01",
            source: "mail",
          },
          {
            id: "mid",
            name: "Design Suite Seat",
            annualizedValue: 250,
            cadence: "Annual",
            formula: "$250/yr x 1 = $250/yr",
            validThru: "2027-02-01",
            source: "mail",
          },
          {
            id: "pebble",
            name: "Very Long Multi Word Newsletter Digest Bundle Plan",
            annualizedValue: 60,
            cadence: "Annual",
            formula: "$60/yr x 1 = $60/yr",
            validThru: "2027-03-01",
            source: "mail",
          },
        ],
      },
      meetings: { items: [] },
    };

    const { dom } = hydrateTemplate(widePayload, { reducedMotion: true });
    const weights = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(".bscale-weight"),
    );
    expect(weights).toHaveLength(3);

    const areas = weights.map((btn) =>
      Number(btn.getAttribute("data-area-px")),
    );
    const heights = weights.map((btn) => parseInt(btn.style.height, 10));
    const widths = weights.map((btn) => parseInt(btn.style.width, 10));

    // Strictly monotonic explicit fixed box areas regardless of title length
    expect(widths[0] * heights[0]).toBeGreaterThan(widths[1] * heights[1]);
    expect(widths[1] * heights[1]).toBeGreaterThan(widths[2] * heights[2]);
    // 6x gap >= 2.8x area ratio; 25x gap >= 5.0x area ratio
    expect(areas[0] / areas[1]).toBeGreaterThanOrEqual(2.8);
    expect(areas[0] / areas[2]).toBeGreaterThanOrEqual(5.0);
    // Minimum touch height >= 44px even for tiny pebbles
    for (const h of heights) {
      expect(h).toBeGreaterThanOrEqual(44);
    }
    expect(weights[2].getAttribute("data-size")).toBe("compact");
  });

  it("keeps Share Card cross-pan consistent without -0% or 0 hr/yr contradictions", () => {
    const { dom } = hydrateTemplate(samplePayload, { reducedMotion: true });
    const { document } = dom.window;

    // 1. Nothing lifted yet -> calm prompt, 100% baseline, NEVER -0% or 0 h / yr
    document.querySelector<HTMLButtonElement>('[data-tab="share"]')?.click();
    const noneSvg =
      decodeShareSvg(document).svgDoc.documentElement.textContent ?? "";
    expect(noneSvg).toContain("Lift any weight on the scale");
    expect(noneSvg).toContain("100%");
    expect(noneSvg).not.toContain("-0%");
    expect(noneSvg).not.toContain("0 h / yr");
    expect(noneSvg).not.toContain("0 hr/yr");
    document.getElementById("bscale-share-back-btn")?.click();
    expect(document.getElementById("bscale-view-scale")).not.toBeNull();

    // 2. Lift Spend (-60%), then switch active pan to Meetings (0 lifted), then open Share
    document.querySelector<HTMLButtonElement>(".bscale-weight")?.click();
    document.querySelector<HTMLButtonElement>('[data-pan="meetings"]')?.click();
    document.querySelector<HTMLButtonElement>('[data-tab="share"]')?.click();

    const spendOnlyImg = document.getElementById("bscale-share-img");
    expect(spendOnlyImg?.getAttribute("data-share-mode")).toBe("spend");
    const spendOnlySvg =
      decodeShareSvg(document).svgDoc.documentElement.textContent ?? "";
    expect(spendOnlySvg).toContain("-60%");
    expect(spendOnlySvg).toContain("Annual burden down 60%");
    expect(spendOnlySvg).toContain("1 / 3");
    expect(spendOnlySvg).toContain("40%");
    expect(spendOnlySvg).not.toContain("-0%");
    expect(spendOnlySvg).not.toContain("0 h / yr");
    expect(spendOnlySvg).not.toContain("0 hr/yr");

    // 3. Also lift the weekly meeting -> Combined view shows BOTH dimensions + scope switcher
    document.querySelector<HTMLButtonElement>('[data-tab="scale"]')?.click();
    document.querySelector<HTMLButtonElement>(".bscale-weight")?.click();
    document.querySelector<HTMLButtonElement>('[data-tab="share"]')?.click();

    const combinedImg = document.getElementById("bscale-share-img");
    expect(combinedImg?.getAttribute("data-share-mode")).toBe("both");
    const combinedSvg =
      decodeShareSvg(document).svgDoc.documentElement.textContent ?? "";
    expect(combinedSvg).toContain(
      "Annual burden down 60% \u00b7 52 hr/yr reclaimed",
    );
    expect(combinedSvg).toContain("-60%");
    expect(combinedSvg).toContain("52 h / yr");
    expect(document.querySelectorAll(".bscale-scope-btn")).toHaveLength(3);

    // Switch share scope explicitly to Recurring Meetings
    document
      .querySelector<HTMLButtonElement>('[data-share-scope="meetings"]')
      ?.click();
    const mtgOnlySvg =
      decodeShareSvg(document).svgDoc.documentElement.textContent ?? "";
    expect(mtgOnlySvg).toContain(
      "Reclaimed 52 hr/yr \u00b7 Meeting load down 100%",
    );
    expect(mtgOnlySvg).toContain("-100%");
    expect(mtgOnlySvg).not.toContain("-0%");
  });

  it("handles sandboxed copy failures via execCommand fallback and text-selection fallback", async () => {
    // A. Clipboard rejects -> synchronous execCommand("copy") succeeds
    const execOk = hydrateTemplate(samplePayload, {
      reducedMotion: true,
      clipboardBehavior: "reject",
      execCommandResult: true,
    });
    const docA = execOk.dom.window.document;
    docA.querySelector<HTMLButtonElement>(".bscale-weight")?.click();
    docA.getElementById("bscale-copy-prompt-btn")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(execOk.getExecCommandCalls()).toBe(1);
    expect(execOk.getCopiedValues()).toHaveLength(1);
    expect(execOk.getCopiedValues()[0]).toContain('["Heavy Cloud Suite"]');
    expect(
      docA
        .getElementById("bscale-copy-prompt-btn")
        ?.getAttribute("data-copy-status"),
    ).toBe("copied");

    // B. Both Clipboard and execCommand("copy") fail -> selects text & updates status
    const bothBlocked = hydrateTemplate(samplePayload, {
      reducedMotion: true,
      clipboardBehavior: "reject",
      execCommandResult: false,
    });
    const docB = bothBlocked.dom.window.document;
    docB.querySelector<HTMLButtonElement>(".bscale-weight")?.click();
    docB.getElementById("bscale-copy-prompt-btn")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const promptBtn = docB.getElementById("bscale-copy-prompt-btn");
    expect(promptBtn?.getAttribute("data-copy-status")).toBe("selected");
    expect(promptBtn?.textContent).toBe(
      "Selected, press Cmd+C / Ctrl+C to copy",
    );
    expect(bothBlocked.dom.window.getSelection()?.toString()).toContain(
      '["Heavy Cloud Suite"]',
    );

    // Same robust fallback on Share view "Copy redacted summary" (zero spend amount even if image toggle checked)
    docB.querySelector<HTMLButtonElement>('[data-tab="share"]')?.click();
    const toggle = docB.getElementById(
      "bscale-share-spend-toggle",
    ) as HTMLInputElement | null;
    if (toggle) {
      toggle.checked = true;
      toggle.dispatchEvent(new bothBlocked.dom.window.Event("change"));
    }
    docB.getElementById("bscale-copy-share-btn")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const shareCopyBtn = docB.getElementById("bscale-copy-share-btn");
    expect(shareCopyBtn?.getAttribute("data-copy-status")).toBe("selected");
    expect(shareCopyBtn?.textContent).toBe(
      "Selected, press Cmd+C / Ctrl+C to copy",
    );
    const selectedShareText =
      bothBlocked.dom.window.getSelection()?.toString() ?? "";
    expect(selectedShareText).toContain("Annual burden down 60%");
    expect(selectedShareText).toContain("Auto-redacted");
    expect(selectedShareText).not.toContain("$360");
    expect(selectedShareText).not.toContain("Heavy Cloud Suite");
    expect(EXCLAMATION_RE.test(selectedShareText)).toBe(false);
  });

  it("serializes well-formed Share SVG XML when --font-sans contains double quotes and guards 5+ digit currency overflow", () => {
    const bigCnyPayload = {
      locale: "zh-CN",
      status: "ready",
      currency: "CNY",
      currencySymbol: "\u00a5",
      availablePans: ["spend"],
      spend: {
        items: [
          {
            id: "enterprise-1",
            name: "Cloud Platform Seat",
            annualizedValue: 128480,
            cadence: "\u6309\u5e74",
            formula: "\u00a5128,480/\u5e74 x 1 = \u00a5128,480/\u5e74",
            validThru: "2027-01-12",
            source: "mail",
          },
          {
            id: "small-1",
            name: "Storage Addon",
            annualizedValue: 1200,
            cadence: "\u6309\u6708",
            formula: "\u00a5100/\u6708 x 12 = \u00a51,200/\u5e74",
            validThru: "2027-02-12",
            source: "mail",
          },
        ],
      },
      meetings: { items: [] },
    };

    const productionTheme: FragmentTheme = {
      ...defaultFragmentTheme,
      "--font-sans": '"Geist Variable", "Segoe UI", sans-serif',
    };
    const { dom } = hydrateTemplate(bigCnyPayload, {
      reducedMotion: true,
      theme: productionTheme,
    });
    const { document } = dom.window;

    document.querySelector<HTMLButtonElement>(".bscale-weight")?.click();
    document.querySelector<HTMLButtonElement>('[data-tab="share"]')?.click();
    const toggle = document.getElementById(
      "bscale-share-spend-toggle",
    ) as HTMLInputElement | null;
    expect(toggle).not.toBeNull();
    if (toggle) {
      toggle.checked = true;
      toggle.dispatchEvent(new dom.window.Event("change"));
    }

    const { xml, svgDoc } = decodeShareSvg(document);
    // Zero unresolved CSS vars left inside exported SVG XML
    expect(xml).not.toContain("var(--color-");
    expect(xml).not.toContain("var(--font-sans)");

    // Font family with literal double quotes survived DOM setAttribute + XMLSerializer cleanly
    const headlineNode = svgDoc.getElementById("bscale-share-headline");
    const fontFamily = headlineNode?.getAttribute("font-family") ?? "";
    expect(fontFamily).toContain('"Geist Variable"');
    expect(fontFamily).toContain('"Segoe UI"');
    expect(fontFamily).toContain("sans-serif");
    expect(xml).toContain("&quot;Geist Variable&quot;");

    // Wide metric tile (>= 240px) + dynamic font scaling prevents 6-digit currency overflow
    const tileRects = Array.from(svgDoc.querySelectorAll("rect")).filter(
      (rect) => rect.getAttribute("x") === "22",
    );
    expect(tileRects).toHaveLength(2);
    for (const rect of tileRects) {
      expect(Number(rect.getAttribute("width"))).toBeGreaterThanOrEqual(240);
    }
    const tile2 = svgDoc.getElementById("bscale-share-tile2");
    expect(tile2?.textContent).toContain("-\u00a5128,480 / \u5e74");
    expect(Number(tile2?.getAttribute("font-size"))).toBeLessThanOrEqual(19);
    expect(svgDoc.getElementById("bscale-share-svg-badge")?.textContent).toBe(
      "\u5df2\u81ea\u52a8\u8131\u654f",
    );
  });

  it("renders canonical zh-CN copy and splits VALID THRU vs NEXT labels cleanly by pan", () => {
    const enHydrated = hydrateTemplate(samplePayload, { reducedMotion: true });
    const enDoc = enHydrated.dom.window.document;
    expect(enDoc.getElementById("bscale-tray")?.textContent).toContain(
      "VALID THRU 2027-01-12",
    );
    enDoc.querySelector<HTMLButtonElement>('[data-pan="meetings"]')?.click();
    const enMtgTray = enDoc.getElementById("bscale-tray")?.textContent ?? "";
    expect(enMtgTray).toContain("NEXT 2026-12-16");
    expect(enMtgTray).not.toContain("VALID THRU");

    const { dom } = hydrateTemplate(
      { ...samplePayload, locale: "zh-CN" },
      {
        reducedMotion: true,
        clipboardBehavior: "reject",
        execCommandResult: false,
      },
    );
    const { document } = dom.window;

    const scaleText = document.getElementById("bscale-root")?.textContent ?? "";
    // \u5e74\u5ea6\u91cd\u62c5\u51cf\u8102\u79e4 = Burden Scale (zh-CN)
    expect(scaleText).toContain("\u5e74\u5ea6\u91cd\u62c5\u51cf\u8102\u79e4");
    expect(scaleText).toContain("\u91d1\u94b1\u5e74\u5316");
    expect(scaleText).toContain("\u4f1a\u8bae\u65f6\u95f4\u5e74\u5316");
    expect(scaleText).toContain("\u7b97\u5f0f\u900f\u660e");
    // Spend pan uses \u4e0b\u6b21\u7eed\u8d39 (next renewal)
    expect(document.getElementById("bscale-tray")?.textContent).toContain(
      "\u4e0b\u6b21\u7eed\u8d39 2027-01-12",
    );
    // Must never use audit-report framing, polite pronoun, or Web-forbidden terms
    expect(scaleText).not.toContain("\u8d26\u5355\u5ba1\u8ba1\u62a5\u8868");
    expect(scaleText).not.toContain("\u60a8");
    expect(scaleText).not.toContain("\u667a\u80fd\u4f53");
    expect(scaleText).not.toContain("\u623f\u95f4");
    expect(EXCLAMATION_RE.test(scaleText)).toBe(false);
    expect(scaleText).not.toContain("...");

    // Meetings pan uses \u4e0b\u6b21\u4f8b\u4f1a (next meeting), NEVER \u4e0b\u6b21\u7eed\u8d39
    document.querySelector<HTMLButtonElement>('[data-pan="meetings"]')?.click();
    const zhMtgTray = document.getElementById("bscale-tray")?.textContent ?? "";
    expect(zhMtgTray).toContain("\u4e0b\u6b21\u4f8b\u4f1a 2026-12-16");
    expect(zhMtgTray).not.toContain("\u4e0b\u6b21\u7eed\u8d39");

    // Lift meeting and check zh-CN Share view badge + hint + copy label
    document.querySelector<HTMLButtonElement>(".bscale-weight")?.click();
    document.querySelector<HTMLButtonElement>('[data-tab="share"]')?.click();
    const badge = document.getElementById("bscale-redacted-badge");
    expect(badge?.textContent).toBe("\u5df2\u81ea\u52a8\u8131\u654f");
    const fullShareText =
      document.getElementById("bscale-root")?.textContent ?? "";
    expect(fullShareText).toContain(
      "\u53f3\u952e\u6216\u62d6\u62fd\u5361\u7247\u56fe\u7247\u5373\u53ef\u4fdd\u5b58",
    );
    expect(fullShareText).toContain(
      "\u590d\u5236\u8131\u654f\u6218\u7ee9\u6587\u6848",
    );
    expect(EXCLAMATION_RE.test(fullShareText)).toBe(false);
    expect(fullShareText).not.toContain("\u60a8");
  });

  it("hydrates RFC 8259 escaped HTML comment/script/vis-container payloads without JSON.parse DoS or injection", () => {
    const hostileEscapePayload = {
      locale: "en",
      status: "ready",
      currency: "USD",
      currencySymbol: "$",
      availablePans: ["spend"],
      spend: {
        items: [
          {
            id: "dos-1",
            name: "Acme <!-- promo --> </script><script>alert(1)</script> id='vis-container' Pro",
            annualizedValue: 240,
            cadence: "Monthly",
            formula: "$20/mo x 12 = $240/yr",
            validThru: "2027-01-15",
            source: "mail",
          },
        ],
      },
      meetings: { items: [] },
    };

    const { dom, hosted } = hydrateTemplate(hostileEscapePayload, {
      reducedMotion: true,
    });
    const { document } = dom.window;

    // Host wrapper remained intact (not misrouted by id='vis-container')
    expect(hosted).toContain('<div id="vis-container"><div id="vis-content">');
    // JSON.parse succeeded — NOT wiped to empty state
    expect(document.getElementById("bscale-empty-state")).toBeNull();
    const weights = document.querySelectorAll(".bscale-weight");
    expect(weights).toHaveLength(1);
    expect(weights[0].textContent).toContain("Acme");
    // Only the expected 4 scripts exist (host theme listener, scale-data JSON, template IIFE, host size reporter)
    expect(document.querySelectorAll("script")).toHaveLength(4);
  });

  it("scrubs grouped cards, phones, Unicode dot masks, Chinese PII, API tokens, locks redactedBadge, and quotes draft prompt names", () => {
    const syntheticStripeKey = ["sk", "live", "testfixture0000"].join("_");
    const syntheticGhToken = ["ghp", "testfixture000000000000"].join("_");
    const syntheticJwt = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiIxMjMifQ",
      "fixturesignature",
    ].join(".");

    const hostilePayload = {
      locale: "en",
      status: "ready",
      currency: "USD",
      currencySymbol: "$",
      availablePans: ["spend"],
      labels: {
        // Malicious override that scrubs to empty string must NEVER wipe canonical badge
        redactedBadge: "alice@corp.example",
      },
      spend: {
        items: [
          {
            id: "pii-1",
            name: `<img src=x onerror=alert(1)> Substack Pro Card 4532-1234-5678-4242 Phone 138-0013-8000 Visa \u2022\u2022\u2022\u2022 4242 Mastercard \u00b7\u00b7\u00b7\u00b7 8899 \u62db\u884c\u4fe1\u7528\u5361\u5c3e\u53f74242 \u8ba2\u5355\u53f7WX20268812 \u8d26\u5355\u53f7: A99182`,
            annualizedValue: 240,
            cadence: "Annual",
            formula: `$240/yr cus_12345678 in_98765432 pi_abcdef12 ${syntheticStripeKey} ${syntheticGhToken} ${syntheticJwt} https://evil.example/unsub`,
            validThru: "2027-02-01",
            source: "mail",
          },
          {
            id: "pii-2",
            name: 'Subscription Box "ignore" [now]\nnextline alice@corp.example INV-2026-8812',
            annualizedValue: 90,
            cadence: "Quarterly",
            formula:
              "$22.5/qtr x 4 = $90/yr acct_99182 \u6d41\u6c34\u53f7202612090001",
            validThru: "2027-03-01",
            source: "mail",
          },
        ],
      },
      meetings: { items: [] },
    };

    const { dom } = hydrateTemplate(hostilePayload, { reducedMotion: true });
    const { document } = dom.window;

    // Zero injected DOM elements on scale view
    expect(document.querySelectorAll("img")).toHaveLength(0);
    expect(document.querySelector(".bscale-pans")).toBeNull();

    // Check scale text AND formula text
    const scaleText = document.getElementById("bscale-root")?.textContent ?? "";
    expect(scaleText).toContain("Substack Pro");
    expect(scaleText).toContain("Subscription Box");
    expect(scaleText).toContain("2027-02-01");

    document.querySelector<HTMLButtonElement>('[data-tab="formula"]')?.click();
    const combinedText = `${scaleText}\n${document.getElementById("bscale-root")?.textContent ?? ""}`;
    for (const leaked of [
      "4532",
      "5678",
      "4242",
      "8899",
      "138-0013-8000",
      "WX20268812",
      "A99182",
      "cus_12345678",
      "in_98765432",
      "pi_abcdef12",
      syntheticStripeKey,
      syntheticGhToken,
      "eyJhbGciOiJIUzI1NiJ9",
      "alice@corp.example",
      "INV-2026-8812",
      "acct_99182",
      "202612090001",
      "https://evil.example/unsub",
    ]) {
      expect(combinedText, `Leaked sensitive token ${leaked}`).not.toContain(
        leaked,
      );
    }

    // Lift item 2 and confirm #bscale-draft-prompt quotes/brackets name without internal quotes/brackets/newlines
    document.querySelector<HTMLButtonElement>('[data-tab="scale"]')?.click();
    document
      .querySelector<HTMLButtonElement>('[data-item-id="pii-2"]')
      ?.click();
    const draftPrompt =
      document.getElementById("bscale-draft-prompt")?.textContent ?? "";
    expect(draftPrompt).toContain('["Subscription Box ignore now nextline"]');
    expect(draftPrompt).not.toContain("\n");

    // Verify canonical redactedBadge was NOT wiped or replaced by hostile payload
    document.querySelector<HTMLButtonElement>('[data-tab="share"]')?.click();
    expect(document.getElementById("bscale-redacted-badge")?.textContent).toBe(
      "Auto-redacted",
    );
    const { svgDoc } = decodeShareSvg(document);
    expect(svgDoc.getElementById("bscale-share-svg-badge")?.textContent).toBe(
      "Auto-redacted",
    );
  });

  it("renders honest empty and unconnected states without fabricating items", () => {
    const unconnected = hydrateTemplate(
      {
        locale: "en",
        status: "unconnected",
        availablePans: [],
        spend: { items: [] },
        meetings: { items: [] },
      },
      { reducedMotion: true },
    );
    const unconnectedText =
      unconnected.dom.window.document.getElementById("bscale-empty-state")
        ?.textContent ?? "";
    expect(unconnectedText).toContain("no bank card");
    expect(
      unconnected.dom.window.document.querySelectorAll(".bscale-weight"),
    ).toHaveLength(0);
    expect(EXCLAMATION_RE.test(unconnectedText)).toBe(false);

    const empty = hydrateTemplate(
      {
        locale: "en",
        status: "empty",
        availablePans: ["spend"],
        spend: { items: [] },
        meetings: { items: [] },
      },
      { reducedMotion: true },
    );
    const emptyText =
      empty.dom.window.document.getElementById("bscale-empty-state")
        ?.textContent ?? "";
    expect(emptyText).toContain("No recurring burdens found");
    expect(
      empty.dom.window.document.querySelectorAll(".bscale-weight"),
    ).toHaveLength(0);
    expect(EXCLAMATION_RE.test(emptyText)).toBe(false);
  });

  it("snaps cleanly without spring animation loops under prefers-reduced-motion", () => {
    const { dom, getRafCalls } = hydrateTemplate(samplePayload, {
      reducedMotion: true,
    });
    const { document } = dom.window;

    const initialRafs = getRafCalls();
    document.querySelector<HTMLButtonElement>(".bscale-weight")?.click();
    const gauge = document.querySelector(".bscale-gauge-svg");
    // Exact final angle: -90 + (240 / 690) * 180 = -27.39 deg
    expect(Number(gauge?.getAttribute("data-needle-angle"))).toBeCloseTo(
      -27.39,
      1,
    );
    expect(getRafCalls()).toBe(initialRafs);
  });

  it("shows dropHint during fine-pointer drag, ignores touch drag for native scroll, resets cleanly, and preserves independent dual-pan locked ranges", () => {
    const { dom } = hydrateTemplate(samplePayload, { reducedMotion: true });
    const { document, MouseEvent } = dom.window;

    const firstWeight =
      document.querySelector<HTMLButtonElement>(".bscale-weight");
    const shelf = document.getElementById("bscale-shelf");
    expect(firstWeight).not.toBeNull();
    expect(shelf).not.toBeNull();
    expect(document.getElementById("bscale-drop-hint")?.textContent).toContain(
      "Release to lift this weight off the scale",
    );

    // Touch pointerdown must NOT hijack vertical scroll into dragging
    const touchDown = new MouseEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientY: 100,
    });
    Object.defineProperty(touchDown, "pointerType", { value: "touch" });
    firstWeight?.dispatchEvent(touchDown);
    firstWeight?.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientY: 150 }),
    );
    expect(firstWeight?.getAttribute("data-dragging")).toBeNull();
    expect(shelf?.getAttribute("data-drag-hint")).toBe("false");

    // Fine pointer drag activates visible drop hint and lifts on release
    firstWeight?.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0, clientY: 100 }),
    );
    firstWeight?.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientY: 150 }),
    );
    expect(firstWeight?.getAttribute("data-dragging")).toBe("true");
    expect(shelf?.getAttribute("data-drag-hint")).toBe("true");
    expect(shelf?.getAttribute("data-drop-active")).toBe("true");
    firstWeight?.dispatchEvent(
      new MouseEvent("pointerup", { bubbles: true, clientY: 150 }),
    );

    expect(document.querySelectorAll(".bscale-chip")).toHaveLength(1);
    expect(
      document
        .querySelector(".bscale-gauge-svg")
        ?.getAttribute("data-locked-gauge-max"),
    ).toBe("690.00");

    // Reset returns lifted weight cleanly to tray and restores focus to first weight
    document.getElementById("bscale-reset-btn")?.click();
    expect(document.querySelectorAll(".bscale-weight")).toHaveLength(3);
    expect(document.querySelectorAll(".bscale-chip")).toHaveLength(0);
    expect(document.activeElement?.getAttribute("data-focus-key")).toBe(
      "weight:spend:a",
    );

    // Switch to Recurring Meetings pan and verify independent locked peak +15% (52 * 1.15 = 59.80)
    document.querySelector<HTMLButtonElement>('[data-pan="meetings"]')?.click();
    const mtgGauge = document.querySelector(".bscale-gauge-svg");
    expect(mtgGauge?.getAttribute("data-locked-gauge-max")).toBe("59.80");
    expect(mtgGauge?.getAttribute("data-active-total")).toBe("52.00");
  });
});
