#!/usr/bin/env node
/**
 * Repeatable Android resource generator for LingerX Mobile (Option B / Hybrid v2).
 *
 * Syncs:
 *   1. All 24 curated 512x512 WebP agent avatars -> res/drawable-nodpi/avatar_<name>.webp
 *   2. Brand mark & adaptive launcher icons       -> res/drawable-nodpi/, res/mipmap-*
 *   3. Curated @hugeicons/core-free-icons SVGs    -> res/drawable/ic_town_*.xml (24dp VectorDrawable)
 *   4. Base window / launcher color resources     -> res/values/colors.xml, res/values-night/colors.xml
 *   5. Optional Geist Variable Latin font         -> res/font/geist_variable.ttf (when woff2 decoder exists)
 *
 * Usage:
 *   node mobile/scripts/sync-android-assets.mjs
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../..");

const resRoot = path.join(repoRoot, "mobile/android/app/src/main/res");
const avatarsSrcDir = path.join(repoRoot, "apps/web/public/agent-avatars");
const brandMarkSrc = path.join(
  repoRoot,
  "apps/assets/logo/linux/256x256/linger.png",
);
const adaptiveFgSrc = path.join(
  repoRoot,
  "mobile/resources/icon-foreground.png",
);
const legacyIconSrc = path.join(repoRoot, "mobile/resources/icon.png");
const hugeiconsPkgPath = path.join(
  repoRoot,
  "apps/web/node_modules/@hugeicons/core-free-icons",
);
const geistWoff2Src = path.join(
  repoRoot,
  "apps/web/node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
);

/**
 * Canonical 24-character gallery order matching:
 * - apps/web/src/features/rooms/members/agent-avatar.ts
 * - apps/teamhub/internal/studio/projection.go
 */
const CANONICAL_AVATARS = [
  "panther",
  "pelican",
  "chameleon",
  "dandelion",
  "hermit_crab",
  "polar_bear",
  "giraffe",
  "fox",
  "stingray",
  "kiwi",
  "lavender",
  "moose",
  "axolotl",
  "crane",
  "narwhal",
  "cotton_boll",
  "octopus",
  "pitcher_plant",
  "zebra",
  "whale",
  "broccoli",
  "meerkat",
  "starfish",
  "frog",
];

/**
 * Curated Town UI icons exported directly from @hugeicons/core-free-icons.
 * All vectors use a 24x24 viewport and #FF000000 stroke so Compose Icon()
 * tints them cleanly. Default stroke width follows Desktop Town's optical rule
 * (1.5 at >= 20dp; apps/web/src/components/ui/icon.tsx).
 */
const TOWN_ICONS = [
  // Primary 5-tab navigation
  ["rooms", "Message01Icon"],
  ["live", "Activity01Icon"],
  ["work", "TaskDaily01Icon"],
  ["library", "BookOpen01Icon"],
  ["more", "DashboardSquare01Icon"],
  // Navigation & chrome
  ["search", "Search01Icon"],
  ["compose", "PencilEdit02Icon"],
  ["back", "ArrowLeft01Icon"],
  ["chevron_right", "ArrowRight01Icon"],
  ["chevron_down", "ArrowDown01Icon"],
  ["more_horiz", "MoreHorizontalIcon"],
  ["close", "Cancel01Icon"],
  ["check", "Tick02Icon"],
  ["refresh", "RefreshIcon"],
  ["settings", "Settings01Icon"],
  // Chat composer & attachments
  ["plus", "PlusSignIcon"],
  ["send_up", "ArrowUp02Icon"],
  ["globe", "Globe02Icon"],
  ["image", "Image01Icon"],
  ["keyboard", "KeyboardIcon"],
  ["copy", "Copy01Icon"],
  // Voice & media
  ["phone", "Call02Icon"],
  ["phone_off", "CallEnd01Icon"],
  ["mic", "Mic01Icon"],
  ["mic_off", "MicOff01Icon"],
  ["speaker", "VolumeHighIcon"],
  ["speaker_off", "VolumeMute02Icon"],
  ["waveform", "AudioWave01Icon"],
  ["subtitles", "SubtitleIcon"],
  ["play", "PlayIcon"],
  ["pause", "PauseIcon"],
  // Rooms & actions
  ["pin", "PinIcon"],
  ["archive", "ArchiveIcon"],
  ["trash", "Delete02Icon"],
  ["sparkles", "SparklesIcon"],
  // Pairing, security & transport
  ["qr", "QrCodeIcon"],
  ["flash", "FlashIcon"],
  ["lock", "SquareLock02Icon"],
  ["wifi", "Wifi01Icon"],
  ["shield", "Shield01Icon"],
  // Workspace, terminals & telemetry
  ["terminal", "CommandLineIcon"],
  ["cpu", "CpuIcon"],
  ["folder", "Folder01Icon"],
  // Status & info
  ["alert", "Alert02Icon"],
  ["info", "InformationCircleIcon"],
];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function fmtNum(n) {
  const rounded = Math.round(n * 10000) / 10000;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function svgPrimitiveToPathData(tag, attrs) {
  if (tag === "path") {
    return attrs.d;
  }
  if (tag === "circle") {
    const cx = Number(attrs.cx ?? 0);
    const cy = Number(attrs.cy ?? 0);
    const r = Number(attrs.r ?? 0);
    return `M${fmtNum(cx - r)},${fmtNum(cy)}a${fmtNum(r)},${fmtNum(r)} 0 1,0 ${fmtNum(r * 2)},0a${fmtNum(r)},${fmtNum(r)} 0 1,0 ${fmtNum(-r * 2)},0`;
  }
  if (tag === "ellipse") {
    const cx = Number(attrs.cx ?? 0);
    const cy = Number(attrs.cy ?? 0);
    const rx = Number(attrs.rx ?? 0);
    const ry = Number(attrs.ry ?? 0);
    return `M${fmtNum(cx - rx)},${fmtNum(cy)}a${fmtNum(rx)},${fmtNum(ry)} 0 1,0 ${fmtNum(rx * 2)},0a${fmtNum(rx)},${fmtNum(ry)} 0 1,0 ${fmtNum(-rx * 2)},0`;
  }
  if (tag === "line") {
    const x1 = Number(attrs.x1 ?? 0);
    const y1 = Number(attrs.y1 ?? 0);
    const x2 = Number(attrs.x2 ?? 0);
    const y2 = Number(attrs.y2 ?? 0);
    return `M${fmtNum(x1)},${fmtNum(y1)}L${fmtNum(x2)},${fmtNum(y2)}`;
  }
  if (tag === "rect") {
    const x = Number(attrs.x ?? 0);
    const y = Number(attrs.y ?? 0);
    const w = Number(attrs.width ?? 0);
    const h = Number(attrs.height ?? 0);
    const rx = Math.min(Number(attrs.rx ?? attrs.ry ?? 0), w / 2);
    const ry = Math.min(Number(attrs.ry ?? attrs.rx ?? 0), h / 2);
    if (rx === 0 && ry === 0) {
      return `M${fmtNum(x)},${fmtNum(y)}h${fmtNum(w)}v${fmtNum(h)}h${fmtNum(-w)}Z`;
    }
    return [
      `M${fmtNum(x + rx)},${fmtNum(y)}`,
      `h${fmtNum(w - 2 * rx)}`,
      `a${fmtNum(rx)},${fmtNum(ry)} 0 0,1 ${fmtNum(rx)},${fmtNum(ry)}`,
      `v${fmtNum(h - 2 * ry)}`,
      `a${fmtNum(rx)},${fmtNum(ry)} 0 0,1 ${fmtNum(-rx)},${fmtNum(ry)}`,
      `h${fmtNum(-(w - 2 * rx))}`,
      `a${fmtNum(rx)},${fmtNum(ry)} 0 0,1 ${fmtNum(-rx)},${fmtNum(-ry)}`,
      `v${fmtNum(-(h - 2 * ry))}`,
      `a${fmtNum(rx)},${fmtNum(ry)} 0 0,1 ${fmtNum(rx)},${fmtNum(-ry)}Z`,
    ].join("");
  }
  if (tag === "polyline" || tag === "polygon") {
    const nums = String(attrs.points ?? "")
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (nums.length < 4) {
      throw new Error(`Invalid ${tag} points: ${attrs.points}`);
    }
    const parts = [`M${fmtNum(nums[0])},${fmtNum(nums[1])}`];
    for (let i = 2; i + 1 < nums.length; i += 2) {
      parts.push(`L${fmtNum(nums[i])},${fmtNum(nums[i + 1])}`);
    }
    if (tag === "polygon") {
      parts.push("Z");
    }
    return parts.join("");
  }
  throw new Error(`Unsupported Hugeicons SVG tag: ${tag}`);
}

function renderVectorDrawable(exportName, nodes) {
  const pathElements = nodes.map(([tag, attrs]) => {
    const pathData = svgPrimitiveToPathData(tag, attrs);
    if (!pathData) {
      throw new Error(`Empty pathData in ${exportName} (${tag})`);
    }
    const xmlAttrs = [`android:pathData="${escapeXml(pathData)}"`];
    const hasFill = attrs.fill && attrs.fill !== "none";
    const hasStroke = !attrs.stroke || attrs.stroke !== "none";

    if (hasFill) {
      xmlAttrs.push('android:fillColor="#FF000000"');
    }
    if (attrs.fillRule === "evenodd") {
      xmlAttrs.push('android:fillType="evenOdd"');
    }
    if (hasStroke && (attrs.stroke || !hasFill)) {
      const strokeWidth = attrs.strokeWidth ?? "1.5";
      xmlAttrs.push('android:strokeColor="#FF000000"');
      xmlAttrs.push(`android:strokeWidth="${escapeXml(strokeWidth)}"`);
      if (attrs.strokeLinecap) {
        xmlAttrs.push(
          `android:strokeLineCap="${escapeXml(attrs.strokeLinecap)}"`,
        );
      }
      if (attrs.strokeLinejoin) {
        xmlAttrs.push(
          `android:strokeLineJoin="${escapeXml(attrs.strokeLinejoin)}"`,
        );
      }
    }
    if (attrs.opacity !== undefined) {
      const op = escapeXml(attrs.opacity);
      if (hasFill) xmlAttrs.push(`android:fillAlpha="${op}"`);
      if (hasStroke && (attrs.stroke || !hasFill)) {
        xmlAttrs.push(`android:strokeAlpha="${op}"`);
      }
    }

    return `    <path\n        ${xmlAttrs.join("\n        ")} />`;
  });

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<!-- Generated from @hugeicons/core-free-icons (${exportName}) by mobile/scripts/sync-android-assets.mjs -->`,
    '<vector xmlns:android="http://schemas.android.com/apk/res/android"',
    '    android:width="24dp"',
    '    android:height="24dp"',
    '    android:viewportWidth="24"',
    '    android:viewportHeight="24">',
    ...pathElements,
    "</vector>",
    "",
  ].join("\n");
}

function syncAvatars() {
  const dstDir = path.join(resRoot, "drawable-nodpi");
  ensureDir(dstDir);
  const diskWebps = fs
    .readdirSync(avatarsSrcDir)
    .filter((f) => f.endsWith(".webp"))
    .map((f) => f.replace(/\.webp$/, ""))
    .sort();
  const expected = [...CANONICAL_AVATARS].sort();
  if (JSON.stringify(diskWebps) !== JSON.stringify(expected)) {
    throw new Error(
      `Avatar catalog drift: expected ${expected.join(",")}, found ${diskWebps.join(",")}`,
    );
  }
  let totalBytes = 0;
  for (const name of CANONICAL_AVATARS) {
    const src = path.join(avatarsSrcDir, `${name}.webp`);
    const dst = path.join(dstDir, `avatar_${name}.webp`);
    fs.copyFileSync(src, dst);
    totalBytes += fs.statSync(dst).size;
  }
  return { count: CANONICAL_AVATARS.length, totalBytes };
}

function syncBrandAndLauncher() {
  const nodpiDir = path.join(resRoot, "drawable-nodpi");
  const anydpiDir = path.join(resRoot, "mipmap-anydpi-v26");
  const xxxhdpiDir = path.join(resRoot, "mipmap-xxxhdpi");
  const valuesDir = path.join(resRoot, "values");
  const valuesNightDir = path.join(resRoot, "values-night");
  for (const dir of [
    nodpiDir,
    anydpiDir,
    xxxhdpiDir,
    valuesDir,
    valuesNightDir,
  ]) {
    ensureDir(dir);
  }

  const brandDst = path.join(nodpiDir, "linger_brand_mark.png");
  const fgDst = path.join(nodpiDir, "ic_launcher_foreground.png");
  const legacyDst = path.join(xxxhdpiDir, "ic_launcher.png");
  const legacyRoundDst = path.join(xxxhdpiDir, "ic_launcher_round.png");

  fs.copyFileSync(brandMarkSrc, brandDst);
  fs.copyFileSync(adaptiveFgSrc, fgDst);
  fs.copyFileSync(legacyIconSrc, legacyDst);
  fs.copyFileSync(legacyIconSrc, legacyRoundDst);

  const adaptiveXml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    "<!-- Generated by mobile/scripts/sync-android-assets.mjs -->",
    '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">',
    '    <background android:drawable="@color/ic_launcher_background" />',
    '    <foreground android:drawable="@drawable/ic_launcher_foreground" />',
    "</adaptive-icon>",
    "",
  ].join("\n");

  const adaptiveMain = path.join(anydpiDir, "ic_launcher.xml");
  const adaptiveRound = path.join(anydpiDir, "ic_launcher_round.xml");
  fs.writeFileSync(adaptiveMain, adaptiveXml, "utf8");
  fs.writeFileSync(adaptiveRound, adaptiveXml, "utf8");

  const lightColors = [
    '<?xml version="1.0" encoding="utf-8"?>',
    "<!-- Generated by mobile/scripts/sync-android-assets.mjs -->",
    "<resources>",
    '    <color name="ic_launcher_background">#102A54</color>',
    '    <color name="town_canvas_flush">#FDFDFC</color>',
    '    <color name="town_canvas">#F7F7F3</color>',
    "</resources>",
    "",
  ].join("\n");

  const darkColors = [
    '<?xml version="1.0" encoding="utf-8"?>',
    "<!-- Generated by mobile/scripts/sync-android-assets.mjs -->",
    "<resources>",
    '    <color name="town_canvas_flush">#161614</color>',
    '    <color name="town_canvas">#161614</color>',
    "</resources>",
    "",
  ].join("\n");

  const lightColorsDst = path.join(valuesDir, "colors.xml");
  const darkColorsDst = path.join(valuesNightDir, "colors.xml");
  fs.writeFileSync(lightColorsDst, lightColors, "utf8");
  fs.writeFileSync(darkColorsDst, darkColors, "utf8");

  const outputs = [
    brandDst,
    fgDst,
    legacyDst,
    legacyRoundDst,
    adaptiveMain,
    adaptiveRound,
    lightColorsDst,
    darkColorsDst,
  ];
  const totalBytes = outputs.reduce((sum, p) => sum + fs.statSync(p).size, 0);
  return { count: outputs.length, totalBytes };
}

function syncIcons() {
  if (!fs.existsSync(hugeiconsPkgPath)) {
    throw new Error(
      `Missing ${hugeiconsPkgPath}. Run pnpm install before syncing Android icons.`,
    );
  }
  const hugeicons = require(hugeiconsPkgPath);
  const dstDir = path.join(resRoot, "drawable");
  ensureDir(dstDir);

  let totalBytes = 0;
  for (const [alias, exportName] of TOWN_ICONS) {
    const nodes = hugeicons[exportName];
    if (!Array.isArray(nodes) || nodes.length === 0) {
      throw new Error(
        `Missing Hugeicons export "${exportName}" for alias "${alias}"`,
      );
    }
    const xml = renderVectorDrawable(exportName, nodes);
    const dst = path.join(dstDir, `ic_town_${alias}.xml`);
    fs.writeFileSync(dst, xml, "utf8");
    totalBytes += fs.statSync(dst).size;
  }
  return { count: TOWN_ICONS.length, totalBytes };
}

function trySyncGeistFont() {
  if (!fs.existsSync(geistWoff2Src)) {
    return {
      status: "skipped",
      reason: `source missing (${path.relative(repoRoot, geistWoff2Src)})`,
    };
  }
  const fontDir = path.join(resRoot, "font");
  const dst = path.join(fontDir, "geist_variable.ttf");

  // Option 1: woff2_decompress binary (writes .ttf alongside input; copy safely via temp dir)
  const woff2Bin = spawnSync("which", ["woff2_decompress"], {
    encoding: "utf8",
  });
  if (woff2Bin.status === 0) {
    ensureDir(fontDir);
    const tmpWoff2 = path.join(fontDir, "geist_variable.woff2");
    fs.copyFileSync(geistWoff2Src, tmpWoff2);
    const res = spawnSync("woff2_decompress", [tmpWoff2], { encoding: "utf8" });
    fs.rmSync(tmpWoff2, { force: true });
    if (res.status === 0 && fs.existsSync(dst)) {
      return {
        status: "generated",
        tool: "woff2_decompress",
        bytes: fs.statSync(dst).size,
      };
    }
  }

  // Option 2: Python fontTools with brotli support
  const pyCheck = spawnSync(
    "python3",
    [
      "-c",
      "import sys; from fontTools.ttLib import TTFont; f = TTFont(sys.argv[1]); f.flavor = None; f.save(sys.argv[2])",
      geistWoff2Src,
      dst + ".tmp",
    ],
    { encoding: "utf8" },
  );
  if (pyCheck.status === 0 && fs.existsSync(dst + ".tmp")) {
    ensureDir(fontDir);
    fs.renameSync(dst + ".tmp", dst);
    return {
      status: "generated",
      tool: "python3 fontTools",
      bytes: fs.statSync(dst).size,
    };
  }
  fs.rmSync(dst + ".tmp", { force: true });

  return {
    status: "skipped",
    reason:
      "no local woff2 decoder (install `brew install woff2` or `pip install fonttools brotli`, then rerun)",
  };
}

function main() {
  const avatars = syncAvatars();
  const brand = syncBrandAndLauncher();
  const icons = syncIcons();
  const font = trySyncGeistFont();

  const summary = [
    `Synced Android resources into ${path.relative(repoRoot, resRoot)}:`,
    `  avatars : ${avatars.count} files (${avatars.totalBytes} B)`,
    `  brand   : ${brand.count} files (${brand.totalBytes} B)`,
    `  icons   : ${icons.count} VectorDrawables (${icons.totalBytes} B)`,
    font.status === "generated"
      ? `  font    : res/font/geist_variable.ttf (${font.bytes} B via ${font.tool})`
      : `  font    : skipped (${font.reason})`,
    "",
  ].join("\n");

  process.stdout.write(summary);
}

main();
