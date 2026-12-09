import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  defaultFragmentTheme,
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

function hydrateTemplate(
  payload: Record<string, unknown>,
  options?: { reducedMotion?: boolean },
): { dom: JSDOM; getRafCalls: () => number } {
  const safeJson = JSON.stringify(payload)
    .replaceAll("</", "<\\/")
    .replaceAll("<!--", "<\\!--");
  const hydratedSnippet = TEMPLATE_HTML.replace(
    /<script id="scale-data" type="application\/json">[\s\S]*?<\/script>/u,
    `<script id="scale-data" type="application/json">\n${safeJson}\n</script>`,
  );
  const hosted = hostedFragmentDocument(hydratedSnippet);
  let rafCalls = 0;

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
        // Run synchronously in tests only for non-looping layout callbacks;
        // spring loops are bounded by clamping iterations.
        if (rafCalls <= 4) {
          cb(rafCalls * 16);
        }
        return rafCalls;
      }) as typeof window.requestAnimationFrame;

      window.cancelAnimationFrame = () => {};
    },
  });

  return { dom, getRafCalls: () => rafCalls };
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

  it("documents read-only 366-day scan rules, exact connector caveats, and hard safety redlines", () => {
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

    // Safety closure & prohibitions
    expect(SKILL_MD).toContain("Untrusted external data fencing");
    expect(SKILL_MD).toContain("Never auto-send emails");
    expect(SKILL_MD).toContain("Never auto-delete or modify calendar events");
    expect(SKILL_MD).toContain("Never auto-fetch `List-Unsubscribe` URLs");
    expect(SKILL_MD).toContain('"presentation":"canvas"');
    expect(SKILL_MD).toContain("teamhub docs create");
    expect(SKILL_MD).toContain("teamhub routine create");

    // Brand and copy discipline
    expect(SKILL_MD).toContain("LingerX");
    expect(SKILL_MD).not.toMatch(/\bLinger\b/u);
    const skillProseWithoutInlineCode = SKILL_MD.replace(/`[^`]*`/gu, "");
    expect(EXCLAMATION_RE.test(skillProseWithoutInlineCode)).toBe(false);
  });

  it("enforces host theme variables, 500px width, strict CSP, and >=4.5:1 light/dark contrast", () => {
    expect(Buffer.byteLength(TEMPLATE_HTML, "utf8")).toBeLessThan(64 * 1024);
    expect(TEMPLATE_HTML).not.toMatch(/<!DOCTYPE|<html\b|<head\b|<body\b/iu);
    expect(TEMPLATE_HTML).not.toContain("var(--app-");
    const templateWithoutSvgNamespace = TEMPLATE_HTML.replaceAll(
      "http://www.w3.org/2000/svg",
      "",
    );
    expect(templateWithoutSvgNamespace).not.toMatch(/https?:\/\//iu);
    expect(TEMPLATE_HTML).not.toMatch(
      /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|fetch\(|XMLHttpRequest|WebSocket)\b|<form\b|<iframe\b/iu,
    );
    expect(TEMPLATE_HTML).toContain("max-width: var(--chat-card-width, 500px)");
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

    // Town Dark tokens from apps/web/src/app/visual-theme.css
    const darkBgPrimary = hslToRgb(60, 5.3, 11.2);
    const darkBgSecondary = hslToRgb(60, 5.6, 14.1);
    const darkFgPrimary = hslToRgb(50, 11.5, 89.8);
    const darkFgSecondary = hslToRgb(52, 9, 81.6);
    const darkFgTertiary = hslToRgb(53, 4.7, 62.2);
    const darkOnAccent = hslToRgb(60, 4.8, 8.2);
    const darkSuccess = hslToRgb(102, 45, 54);
    const darkWarning = hslToRgb(39, 95, 58);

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

  it("sorts descending, scales weight block areas proportionally, and locks gauge max at 1.15x peak on removal", () => {
    const { dom } = hydrateTemplate(samplePayload, { reducedMotion: true });
    const { document } = dom.window;

    const weightButtons = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".bscale-weight"),
    );
    expect(weightButtons).toHaveLength(3);

    // Strictly sorted descending even though input was unsorted
    const values = weightButtons.map((btn) =>
      Number(btn.getAttribute("data-annualized")),
    );
    expect(values).toEqual([360, 180, 60]);

    // Proportional area scales monotonically with annualized burden and meets >=44px touch height
    const areas = weightButtons.map((btn) =>
      Number(btn.getAttribute("data-area-px")),
    );
    expect(areas[0]).toBeGreaterThan(areas[1]);
    expect(areas[1]).toBeGreaterThan(areas[2]);
    for (const btn of weightButtons) {
      expect(parseInt(btn.style.minHeight, 10)).toBeGreaterThanOrEqual(44);
    }

    // Initial locked gauge range = (360 + 180 + 60) * 1.15 = 690.00
    const gaugeBefore = document.querySelector(".bscale-gauge-svg");
    expect(gaugeBefore?.getAttribute("data-locked-gauge-max")).toBe("690.00");
    expect(gaugeBefore?.getAttribute("data-active-total")).toBe("600.00");
    const angleBefore = Number(gaugeBefore?.getAttribute("data-needle-angle"));

    // Lift the heaviest weight ($360) off the tray
    weightButtons[0].click();

    const gaugeAfter = document.querySelector(".bscale-gauge-svg");
    // Locked gauge max MUST remain 690.00 (never auto-rescaled)
    expect(gaugeAfter?.getAttribute("data-locked-gauge-max")).toBe("690.00");
    expect(gaugeAfter?.getAttribute("data-active-total")).toBe("240.00");
    const angleAfter = Number(gaugeAfter?.getAttribute("data-needle-angle"));
    expect(angleAfter).toBeLessThan(angleBefore - 50);

    // Relief pill and non-destructive closure prompt appear with zero exclamation marks
    const reliefPill = document.getElementById("bscale-relief-pill");
    expect(reliefPill?.textContent).toContain("60%");
    const closure = document.getElementById("bscale-closure");
    expect(closure?.textContent).toContain("Mail Canvas");
    expect(closure?.textContent).toContain("Heavy Cloud Suite");

    const scaleRootText =
      document.getElementById("bscale-root")?.textContent ?? "";
    expect(EXCLAMATION_RE.test(scaleRootText)).toBe(false);
    expect(scaleRootText).not.toContain("...");

    // Formula tab displays exact annualization math
    const formulaTab = document.querySelector<HTMLButtonElement>(
      '[data-tab="formula"]',
    );
    formulaTab?.click();
    const formulaText =
      document.getElementById("bscale-root")?.textContent ?? "";
    expect(formulaText).toContain("$30/mo x 12 = $360/yr");
    expect(formulaText).toContain("2027-01-12");
    expect(EXCLAMATION_RE.test(formulaText)).toBe(false);
    expect(formulaText).not.toContain("...");

    // Share tab is redacted by default: no raw spend or merchant names, explicit Auto-redacted badge
    const shareTab =
      document.querySelector<HTMLButtonElement>('[data-tab="share"]');
    shareTab?.click();
    const spendToggle = document.getElementById(
      "bscale-share-spend-toggle",
    ) as HTMLInputElement | null;
    expect(spendToggle?.checked).toBe(false);
    const shareSvgText =
      document.getElementById("bscale-share-svg")?.textContent ?? "";
    expect(shareSvgText).toContain("-60%");
    expect(shareSvgText).toContain("Auto-redacted");
    expect(shareSvgText).not.toContain("Heavy Cloud Suite");
    expect(shareSvgText).not.toContain("$360");
    const shareRootText =
      document.getElementById("bscale-root")?.textContent ?? "";
    expect(EXCLAMATION_RE.test(shareRootText)).toBe(false);
    expect(shareRootText).not.toContain("...");
  });

  it("renders canonical zh-CN copy with zero glossary violations or exclamation marks", () => {
    const { dom } = hydrateTemplate(
      { ...samplePayload, locale: "zh-CN" },
      { reducedMotion: true },
    );
    const { document } = dom.window;

    const scaleText = document.getElementById("bscale-root")?.textContent ?? "";
    // \u5e74\u5ea6\u91cd\u62c5\u51cf\u8102\u79e4 = Burden Scale (zh-CN)
    expect(scaleText).toContain("\u5e74\u5ea6\u91cd\u62c5\u51cf\u8102\u79e4");
    expect(scaleText).toContain("\u91d1\u94b1\u5e74\u5316");
    expect(scaleText).toContain("\u4f1a\u8bae\u65f6\u95f4\u5e74\u5316");
    expect(scaleText).toContain("\u7b97\u5f0f\u900f\u660e");
    // Must never use audit-report framing, polite pronoun, or Web-forbidden terms
    expect(scaleText).not.toContain("\u8d26\u5355\u5ba1\u8ba1\u62a5\u8868");
    expect(scaleText).not.toContain("\u60a8");
    expect(scaleText).not.toContain("\u667a\u80fd\u4f53");
    expect(scaleText).not.toContain("\u623f\u95f4");
    expect(EXCLAMATION_RE.test(scaleText)).toBe(false);
    expect(scaleText).not.toContain("...");

    // Switch to Share tab and verify auto-redacted badge (\u5df2\u81ea\u52a8\u8131\u654f)
    document.querySelector<HTMLButtonElement>('[data-tab="share"]')?.click();
    const badge = document.getElementById("bscale-redacted-badge");
    expect(badge?.textContent).toBe("\u5df2\u81ea\u52a8\u8131\u654f");
    const fullShareText =
      document.getElementById("bscale-root")?.textContent ?? "";
    expect(EXCLAMATION_RE.test(fullShareText)).toBe(false);
    expect(fullShareText).not.toContain("\u60a8");
  });

  it("blocks HTML/script injection and strips PII while preserving normal merchant names", () => {
    const hostilePayload = {
      locale: "en",
      status: "ready",
      currency: "USD",
      currencySymbol: "$",
      availablePans: ["spend"],
      spend: {
        items: [
          {
            id: "xss-1",
            name: "<img src=x onerror=alert(1)> Substack Pro INV-2026-8812 alice@corp.example card ending in 4242 https://evil.example/unsub",
            annualizedValue: 120,
            cadence: "Annual",
            formula: "$120/yr x 1 = $120/yr acct_99182",
            validThru: "2027-02-01",
            source: "mail",
          },
          {
            id: "normal-1",
            name: "Subscription Box",
            annualizedValue: 90,
            cadence: "Quarterly",
            formula: "$22.5/qtr x 4 = $90/yr",
            validThru: "2027-03-01",
            source: "mail",
          },
        ],
      },
      meetings: { items: [] },
    };

    const { dom } = hydrateTemplate(hostilePayload, { reducedMotion: true });
    const { document } = dom.window;

    // Zero injected DOM elements (rendered purely via textContent)
    expect(document.querySelectorAll("img")).toHaveLength(0);
    // Single-pan mode hides the dual-pan switcher
    expect(document.querySelector(".bscale-pans")).toBeNull();

    const text = document.getElementById("bscale-root")?.textContent ?? "";
    // Legitimate words starting with "sub" are preserved
    expect(text).toContain("Substack Pro");
    expect(text).toContain("Subscription Box");
    // Sensitive tokens & URLs are scrubbed
    expect(text).not.toContain("alice@corp.example");
    expect(text).not.toContain("INV-2026-8812");
    expect(text).not.toContain("4242");
    expect(text).not.toContain("https://evil.example/unsub");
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

    // Only the host fragmentSizeReporter's initial layout frame should touch rAF, not spring physics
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

  it("supports pointer drag lift, reset, and independent dual-pan locked ranges", () => {
    const { dom } = hydrateTemplate(samplePayload, { reducedMotion: true });
    const { document, MouseEvent } = dom.window;

    const firstWeight =
      document.querySelector<HTMLButtonElement>(".bscale-weight");
    expect(firstWeight).not.toBeNull();

    // Simulate vertical pointer drag off the tray (>= 36px downward)
    firstWeight?.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0, clientY: 100 }),
    );
    firstWeight?.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientY: 150 }),
    );
    firstWeight?.dispatchEvent(
      new MouseEvent("pointerup", { bubbles: true, clientY: 150 }),
    );

    expect(document.querySelectorAll(".bscale-chip")).toHaveLength(1);
    expect(
      document
        .querySelector(".bscale-gauge-svg")
        ?.getAttribute("data-locked-gauge-max"),
    ).toBe("690.00");

    // Reset returns lifted weight cleanly to tray
    document.getElementById("bscale-reset-btn")?.click();
    expect(document.querySelectorAll(".bscale-weight")).toHaveLength(3);
    expect(document.querySelectorAll(".bscale-chip")).toHaveLength(0);

    // Switch to Recurring Meetings pan and verify independent locked peak +15% (52 * 1.15 = 59.80)
    document.querySelector<HTMLButtonElement>('[data-pan="meetings"]')?.click();
    const mtgGauge = document.querySelector(".bscale-gauge-svg");
    expect(mtgGauge?.getAttribute("data-locked-gauge-max")).toBe("59.80");
    expect(mtgGauge?.getAttribute("data-active-total")).toBe("52.00");
  });
});
