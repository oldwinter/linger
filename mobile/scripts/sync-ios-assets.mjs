#!/usr/bin/env node
/**
 * Repeatable iOS resource & localization generator for LingerX Native Swift.
 *
 * Syncs directly from canonical repo sources (zero npm dependencies required):
 *   1. 81 curated music SVG agent avatars     -> LingerDesignSystem Assets.xcassets/Avatars/
 *   2. All Town & Graphite vector icons       -> LingerDesignSystem Assets.xcassets/Icons/ (template SVGs)
 *   3. Brand mark, cover image & AppIcon      -> Assets.xcassets/Brand/ & LingerXApp AppIcon.appiconset
 *   4. Geist Variable font & radio catalog    -> LingerDesignSystem Resources/Fonts & Resources/Data
 *   5. All EN & zh-rCN string catalogs        -> LingerDesignSystem Resources/{en,zh-Hans}.lproj/Localizable.strings
 *   6. Generated Swift asset index            -> TownAssetCatalog.generated.swift
 *
 * Usage:
 *   node mobile/scripts/sync-ios-assets.mjs
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../..");

const avatarsSrcDir = path.join(repoRoot, "apps/web/public/agent-avatars");
const androidResDir = path.join(repoRoot, "mobile/android/app/src/main/res");
const androidDrawableDir = path.join(androidResDir, "drawable");
const androidNodpiDir = path.join(androidResDir, "drawable-nodpi");
const appIconSrc = path.join(repoRoot, "mobile/resources/icon.png");
const geistFontSrc = path.join(androidResDir, "font/geist_variable.ttf");
const radioCatalogSrc = path.join(androidResDir, "raw/world_radio_catalog.gz");

const dsRoot = path.join(
  repoRoot,
  "mobile/ios/Packages/LingerDesignSystem/Sources/LingerDesignSystem",
);
const dsResRoot = path.join(dsRoot, "Resources");
const dsAssetsRoot = path.join(dsResRoot, "Assets.xcassets");
const dsGeneratedDir = path.join(dsRoot, "Generated");
const appAssetsRoot = path.join(
  repoRoot,
  "mobile/ios/LingerXApp/Assets.xcassets",
);

const AVATAR_FAMILIES = ["note", "beat", "band"];
const AVATAR_COUNT_PER_FAMILY = 27;

/**
 * Exact canonical 81-character music gallery order matching:
 * - apps/web/src/features/rooms/members/agent-avatar.ts
 * - mobile/corebridge/avatars.go
 */
const CANONICAL_AVATAR_KEYS = [
  "figure:note_01:DA785A",
  "figure:beat_01:DA785A",
  "figure:band_01:DA785A",
  "figure:note_02:C5AFDC",
  "figure:beat_02:C5AFDC",
  "figure:band_02:C5AFDC",
  "figure:note_03:2B476F",
  "figure:beat_03:2B476F",
  "figure:band_03:5673B0",
  "figure:note_04:698470",
  "figure:beat_04:698470",
  "figure:band_04:698470",
  "figure:note_05:FAEAD7",
  "figure:beat_05:FAEAD7",
  "figure:band_05:FAEAD7",
  "figure:note_06:97A593",
  "figure:beat_06:6C86AF",
  "figure:band_06:6C86AF",
  "figure:note_07:5673B0",
  "figure:beat_07:5673B0",
  "figure:band_07:5673B0",
  "figure:note_08:393A45",
  "figure:beat_08:393A45",
  "figure:band_08:393A45",
  "figure:note_09:F8BA4F",
  "figure:beat_09:F8BA4F",
  "figure:band_09:F8BA4F",
  "figure:note_10:6C86AF",
  "figure:beat_10:6C86AF",
  "figure:band_10:FAEAD7",
  "figure:note_11:DA775A",
  "figure:beat_11:DA785A",
  "figure:band_11:DA785A",
  "figure:note_12:C5AFDC",
  "figure:beat_12:C5AFDC",
  "figure:band_12:C5AFDC",
  "figure:note_13:FAD183",
  "figure:beat_13:F8BA4F",
  "figure:band_13:F8BA4F",
  "figure:note_14:393A44",
  "figure:beat_14:5673B0",
  "figure:band_14:2B476F",
  "figure:note_15:C4AEDB",
  "figure:beat_15:C5AFDC",
  "figure:band_15:C5AFDC",
  "figure:note_16:6B8572",
  "figure:beat_16:97A593",
  "figure:band_16:97A593",
  "figure:note_17:6E89B1",
  "figure:beat_17:6C86AF",
  "figure:band_17:6C86AF",
  "figure:note_18:DC785B",
  "figure:beat_18:DA785A",
  "figure:band_18:DA785A",
  "figure:note_19:C4AEDB",
  "figure:beat_19:C5AFDC",
  "figure:band_19:C5AFDC",
  "figure:note_20:2C4870",
  "figure:beat_20:2B476F",
  "figure:band_20:5673B0",
  "figure:note_21:6A8571",
  "figure:beat_21:698470",
  "figure:band_21:698470",
  "figure:note_22:FBEBD7",
  "figure:beat_22:FAEAD7",
  "figure:band_22:FAEAD7",
  "figure:note_23:96A492",
  "figure:beat_23:97A593",
  "figure:band_23:DA785A",
  "figure:note_24:5573B1",
  "figure:beat_24:5673B0",
  "figure:band_24:6C86AF",
  "figure:note_25:C6AFDD",
  "figure:beat_25:2B476F",
  "figure:band_25:698470",
  "figure:note_26:373943",
  "figure:beat_26:DA785A",
  "figure:band_26:DA785A",
  "figure:note_27:F7BA50",
  "figure:beat_27:698470",
  "figure:band_27:5673B0",
];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeJson(filePath, obj) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
}

function catalogRootContents() {
  return {
    info: {
      author: "xcode",
      version: 1,
    },
  };
}

function vectorImagesetContents(filename, isTemplate) {
  const properties = {
    "preserves-vector-representation": true,
  };
  if (isTemplate) {
    properties["template-rendering-intent"] = "template";
  }
  return {
    images: [
      {
        filename,
        idiom: "universal",
      },
    ],
    info: {
      author: "xcode",
      version: 1,
    },
    properties,
  };
}

function rasterImagesetContents(filename) {
  return {
    images: [
      {
        filename,
        idiom: "universal",
      },
    ],
    info: {
      author: "xcode",
      version: 1,
    },
  };
}

function parseXmlAttrs(attrText) {
  const attrs = {};
  for (const match of attrText.matchAll(/([a-zA-Z0-9:_-]+)="([^"]*)"/g)) {
    const key = match[1].includes(":") ? match[1].split(":").pop() : match[1];
    attrs[key] = match[2];
  }
  return attrs;
}

function normalizeAndroidColor(raw) {
  if (!raw || raw === "@android:color/transparent" || raw === "none") {
    return "none";
  }
  const hex8 = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{6})$/.exec(raw.trim());
  if (hex8) {
    if (hex8[1].toUpperCase() === "00") return "none";
    return `#${hex8[2].toUpperCase()}`;
  }
  const hex6 = /^#([0-9a-fA-F]{6})$/.exec(raw.trim());
  if (hex6) {
    return `#${hex6[1].toUpperCase()}`;
  }
  return "#000000";
}

function vectorDrawableXmlToSvg(xmlText, sourceName) {
  const vectorMatch = /<vector\b([^>]*)>/s.exec(xmlText);
  if (!vectorMatch) {
    throw new Error(`Missing <vector> root in ${sourceName}`);
  }
  const vAttrs = parseXmlAttrs(vectorMatch[1]);
  const vw = vAttrs.viewportWidth ?? "24";
  const vh = vAttrs.viewportHeight ?? "24";

  const paths = [];
  for (const match of xmlText.matchAll(/<path\b([^>]*)\/>/gs)) {
    const attrs = parseXmlAttrs(match[1]);
    if (!attrs.pathData) {
      throw new Error(`Missing android:pathData in ${sourceName}`);
    }
    const svgAttrs = [`d="${attrs.pathData}"`];
    const fill = normalizeAndroidColor(attrs.fillColor);
    const stroke = normalizeAndroidColor(attrs.strokeColor);
    svgAttrs.push(`fill="${fill}"`);
    if (attrs.fillType === "evenOdd") {
      svgAttrs.push('fill-rule="evenodd"');
    }
    if (stroke !== "none") {
      svgAttrs.push(`stroke="${stroke}"`);
      if (attrs.strokeWidth) {
        svgAttrs.push(`stroke-width="${attrs.strokeWidth}"`);
      }
      if (attrs.strokeLineCap) {
        svgAttrs.push(`stroke-linecap="${attrs.strokeLineCap}"`);
      }
      if (attrs.strokeLineJoin) {
        svgAttrs.push(`stroke-linejoin="${attrs.strokeLineJoin}"`);
      }
    }
    if (attrs.fillAlpha) {
      svgAttrs.push(`fill-opacity="${attrs.fillAlpha}"`);
    }
    if (attrs.strokeAlpha) {
      svgAttrs.push(`stroke-opacity="${attrs.strokeAlpha}"`);
    }
    paths.push(`  <path ${svgAttrs.join(" ")} />`);
  }

  if (paths.length === 0) {
    throw new Error(`No <path> elements found in ${sourceName}`);
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${vw}" height="${vh}" viewBox="0 0 ${vw} ${vh}">`,
    ...paths,
    "</svg>",
    "",
  ].join("\n");
}

function decodeXmlEntities(raw) {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#([0-9]+);/g, (_, dec) =>
      String.fromCodePoint(Number.parseInt(dec, 10)),
    )
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function unescapeAndroidString(raw) {
  let value = decodeXmlEntities(raw);
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1);
  }
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "\\" && i + 1 < value.length) {
      const next = value[i + 1];
      if (next === "n") {
        out += "\n";
        i += 1;
        continue;
      }
      if (next === "t") {
        out += "\t";
        i += 1;
        continue;
      }
      if (
        next === "u" &&
        i + 5 < value.length &&
        /^[0-9a-fA-F]{4}$/.test(value.slice(i + 2, i + 6))
      ) {
        out += String.fromCodePoint(
          Number.parseInt(value.slice(i + 2, i + 6), 16),
        );
        i += 5;
        continue;
      }
      if (next === "'" || next === '"' || next === "\\") {
        out += next;
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function androidPrintfToApple(value) {
  return value.replace(
    /%(?:(\d+)\$)?([-+# 0,(]*\d*(?:\.\d+)?)([sd%])/g,
    (full, pos, flags, conv) => {
      if (conv === "%") return "%%";
      const prefix = pos ? `%${pos}$${flags}` : `%${flags}`;
      if (conv === "s") return `${prefix}@`;
      if (conv === "d") return `${prefix}lld`;
      return full;
    },
  );
}

function escapeAppleStringsValue(value, escapeCjk = false) {
  let out = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\t", "\\t")
    .replaceAll("\r", "\\r");
  if (escapeCjk) {
    out = out.replace(
      /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g,
      (ch) =>
        `\\U${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`,
    );
  }
  return out;
}

function loadAndroidStringsDir(dirPath) {
  const files = fs
    .readdirSync(dirPath)
    .filter((name) => /^strings.*\.xml$/.test(name))
    .sort();
  const entries = new Map();
  for (const fileName of files) {
    const xml = fs.readFileSync(path.join(dirPath, fileName), "utf8");
    for (const match of xml.matchAll(
      /<string\b[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/string>/g,
    )) {
      const key = match[1];
      const rawValue = match[2];
      if (entries.has(key)) {
        throw new Error(`Duplicate Android string key ${key} in ${fileName}`);
      }
      entries.set(key, androidPrintfToApple(unescapeAndroidString(rawValue)));
    }
  }
  return { files, entries };
}

function writeAppleStringsFile(targetPath, entries, escapeCjk = false) {
  ensureDir(path.dirname(targetPath));
  const lines = [
    "/* Auto-generated by mobile/scripts/sync-ios-assets.mjs from Android string catalogs. */",
  ];
  for (const key of [...entries.keys()].sort()) {
    const val = escapeAppleStringsValue(entries.get(key), escapeCjk);
    lines.push(`"${key}" = "${val}";`);
  }
  fs.writeFileSync(targetPath, `${lines.join("\n")}\n`, "utf8");
}

function syncAvatars() {
  const avatarsDest = path.join(dsAssetsRoot, "Avatars");
  fs.rmSync(avatarsDest, { recursive: true, force: true });
  ensureDir(avatarsDest);
  writeJson(path.join(avatarsDest, "Contents.json"), catalogRootContents());

  const expected = [];
  for (
    let i = 0;
    i < AVATAR_FAMILIES.length * AVATAR_COUNT_PER_FAMILY;
    i += 1
  ) {
    const family = AVATAR_FAMILIES[i % AVATAR_FAMILIES.length];
    const num = String(Math.floor(i / AVATAR_FAMILIES.length) + 1).padStart(
      2,
      "0",
    );
    expected.push(`${family}_${num}`);
  }

  for (const name of expected) {
    const srcSvg = path.join(avatarsSrcDir, `${name}.svg`);
    if (!fs.existsSync(srcSvg)) {
      throw new Error(`Missing source avatar SVG: ${srcSvg}`);
    }
    const assetName = `avatar_${name}`;
    const imagesetDir = path.join(avatarsDest, `${assetName}.imageset`);
    ensureDir(imagesetDir);
    fs.copyFileSync(srcSvg, path.join(imagesetDir, `${assetName}.svg`));
    writeJson(
      path.join(imagesetDir, "Contents.json"),
      vectorImagesetContents(`${assetName}.svg`, false),
    );
  }
  return expected.length;
}

function syncIcons() {
  const iconsDest = path.join(dsAssetsRoot, "Icons");
  fs.rmSync(iconsDest, { recursive: true, force: true });
  ensureDir(iconsDest);
  writeJson(path.join(iconsDest, "Contents.json"), catalogRootContents());

  const iconFiles = fs
    .readdirSync(androidDrawableDir)
    .filter((name) => /^ic_(town|graphite)_.*\.xml$/.test(name))
    .sort();

  const iconNames = [];
  for (const fileName of iconFiles) {
    const stem = fileName.replace(/\.xml$/, "");
    const xml = fs.readFileSync(
      path.join(androidDrawableDir, fileName),
      "utf8",
    );
    const svg = vectorDrawableXmlToSvg(xml, fileName);
    const imagesetDir = path.join(iconsDest, `${stem}.imageset`);
    ensureDir(imagesetDir);
    fs.writeFileSync(path.join(imagesetDir, `${stem}.svg`), svg, "utf8");
    writeJson(
      path.join(imagesetDir, "Contents.json"),
      vectorImagesetContents(`${stem}.svg`, true),
    );
    iconNames.push(stem);
  }
  return iconNames;
}

function syncBrandAndData() {
  const brandDest = path.join(dsAssetsRoot, "Brand");
  fs.rmSync(brandDest, { recursive: true, force: true });
  ensureDir(brandDest);
  writeJson(path.join(brandDest, "Contents.json"), catalogRootContents());

  for (const stem of ["profile_background", "linger_brand_mark"]) {
    const srcPng = path.join(androidNodpiDir, `${stem}.png`);
    if (!fs.existsSync(srcPng)) {
      throw new Error(`Missing raster brand asset: ${srcPng}`);
    }
    const imagesetDir = path.join(brandDest, `${stem}.imageset`);
    ensureDir(imagesetDir);
    fs.copyFileSync(srcPng, path.join(imagesetDir, `${stem}.png`));
    writeJson(
      path.join(imagesetDir, "Contents.json"),
      rasterImagesetContents(`${stem}.png`),
    );
  }

  // AppIcon for main iOS app bundle (single 1024x1024 universal iOS 17+ icon).
  ensureDir(appAssetsRoot);
  writeJson(path.join(appAssetsRoot, "Contents.json"), catalogRootContents());
  const appIconSet = path.join(appAssetsRoot, "AppIcon.appiconset");
  ensureDir(appIconSet);
  fs.copyFileSync(appIconSrc, path.join(appIconSet, "AppIcon-1024.png"));
  writeJson(path.join(appIconSet, "Contents.json"), {
    images: [
      {
        filename: "AppIcon-1024.png",
        idiom: "universal",
        platform: "ios",
        size: "1024x1024",
      },
    ],
    info: {
      author: "xcode",
      version: 1,
    },
  });

  // Geist Variable TTF & compressed World Radio catalog.
  const fontsDir = path.join(dsResRoot, "Fonts");
  ensureDir(fontsDir);
  fs.copyFileSync(geistFontSrc, path.join(fontsDir, "geist_variable.ttf"));

  const dataDir = path.join(dsResRoot, "Data");
  ensureDir(dataDir);
  fs.copyFileSync(
    radioCatalogSrc,
    path.join(dataDir, "world_radio_catalog.gz"),
  );
}

function loadAppleExtras(filePath) {
  const entries = new Map();
  if (!fs.existsSync(filePath)) return entries;
  const raw = fs.readFileSync(filePath, "utf8");
  for (const [idx, rawLine] of raw.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("/*") || line.startsWith("//")) continue;
    const match = /^"([^"]+)"\s*=\s*"((?:[^"\\]|\\.)*)";$/.exec(line);
    if (!match) {
      throw new Error(`Malformed iOS extra string at ${filePath}:${idx + 1}`);
    }
    const key = match[1];
    const value = match[2]
      .replaceAll("\\n", "\n")
      .replaceAll("\\t", "\t")
      .replaceAll("\\r", "\r")
      .replaceAll('\\"', '"')
      .replaceAll("\\\\", "\\");
    if (entries.has(key)) {
      throw new Error(`Duplicate iOS extra string key ${key} in ${filePath}`);
    }
    entries.set(key, value);
  }
  return entries;
}

function syncStrings() {
  const en = loadAndroidStringsDir(path.join(androidResDir, "values"));
  const zh = loadAndroidStringsDir(path.join(androidResDir, "values-zh-rCN"));

  if (en.files.join(",") !== zh.files.join(",")) {
    throw new Error(
      `Android string file drift: en=[${en.files}] vs zh=[${zh.files}]`,
    );
  }
  const missingInZh = [...en.entries.keys()].filter((k) => !zh.entries.has(k));
  const extraInZh = [...zh.entries.keys()].filter((k) => !en.entries.has(k));
  if (missingInZh.length > 0 || extraInZh.length > 0) {
    throw new Error(
      `String key drift: missingInZh=${missingInZh.length}, extraInZh=${extraInZh.length}`,
    );
  }

  const extraEn = loadAppleExtras(
    path.join(dsResRoot, "en.lproj/iOSExtras.strings"),
  );
  const extraZh = loadAppleExtras(
    path.join(dsResRoot, "zh-Hans.lproj/iOSExtras.strings"),
  );
  const missingExtraZh = [...extraEn.keys()].filter((k) => !extraZh.has(k));
  const missingExtraEn = [...extraZh.keys()].filter((k) => !extraEn.has(k));
  if (missingExtraZh.length > 0 || missingExtraEn.length > 0) {
    throw new Error(
      `iOS extra string drift: missingExtraZh=${missingExtraZh}, missingExtraEn=${missingExtraEn}`,
    );
  }
  for (const [k, v] of extraEn.entries()) {
    en.entries.set(k, v);
  }
  for (const [k, v] of extraZh.entries()) {
    zh.entries.set(k, v);
  }

  writeAppleStringsFile(
    path.join(dsResRoot, "en.lproj/Localizable.strings"),
    en.entries,
    true,
  );
  writeAppleStringsFile(
    path.join(dsResRoot, "zh-Hans.lproj/Localizable.strings"),
    zh.entries,
    false,
  );
  return { fileCount: en.files.length, keyCount: en.entries.size };
}

function toSwiftCaseName(stem) {
  const raw = stem.replace(/^ic_/, "");
  return raw
    .split("_")
    .map((part, idx) =>
      idx === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join("");
}

function generateSwiftCatalog(iconNames) {
  ensureDir(dsGeneratedDir);
  const avatarRows = CANONICAL_AVATAR_KEYS.map((entry) => {
    const [, figure, hex] = entry.split(":");
    const family = figure.split("_")[0];
    return `        CanonicalAvatarEntry(key: "${entry}", figure: "${figure}", family: .${family}, assetName: "avatar_${figure}", defaultBgHex: "#${hex}"),`;
  }).join("\n");

  const iconCases = iconNames
    .map((stem) => `    case ${toSwiftCaseName(stem)} = "${stem}"`)
    .join("\n");

  const swiftSource = `// Auto-generated by mobile/scripts/sync-ios-assets.mjs. Do not edit manually.
import Foundation

public enum AvatarFamily: String, CaseIterable, Sendable {
    case note
    case beat
    case band
}

public struct CanonicalAvatarEntry: Identifiable, Hashable, Sendable {
    public var id: String { figure }
    public let key: String
    public let figure: String
    public let family: AvatarFamily
    public let assetName: String
    public let defaultBgHex: String

    public init(
        key: String,
        figure: String,
        family: AvatarFamily,
        assetName: String,
        defaultBgHex: String
    ) {
        self.key = key
        self.figure = figure
        self.family = family
        self.assetName = assetName
        self.defaultBgHex = defaultBgHex
    }
}

public enum CanonicalAvatarCatalog {
    public static let entries: [CanonicalAvatarEntry] = [
${avatarRows}
    ]

    public static let byFigure: [String: CanonicalAvatarEntry] = Dictionary(
        uniqueKeysWithValues: entries.map { ($0.figure, $0) }
    )

    public static let starterFigures: Set<String> = ["beat_27", "note_14"]

    /// Deterministic hash matching web agent-avatar.ts and mobile/corebridge/avatars.go.
    public static func entry(forSeed seed: String) -> CanonicalAvatarEntry {
        var hash: UInt32 = 0
        for scalar in seed.unicodeScalars {
            hash = hash &* 31 &+ scalar.value
        }
        var idx = Int(hash % UInt32(entries.count))
        for _ in 0 ..< entries.count {
            let candidate = entries[idx]
            if !starterFigures.contains(candidate.figure) {
                return candidate
            }
            idx = (idx + 1) % entries.count
        }
        return entries[0]
    }
}

public enum TownIconName: String, CaseIterable, Sendable {
${iconCases}
}
`;

  fs.writeFileSync(
    path.join(dsGeneratedDir, "TownAssetCatalog.generated.swift"),
    swiftSource,
    "utf8",
  );
}

ensureDir(dsAssetsRoot);
writeJson(path.join(dsAssetsRoot, "Contents.json"), catalogRootContents());

const avatarCount = syncAvatars();
const iconNames = syncIcons();
syncBrandAndData();
const stringsInfo = syncStrings();
generateSwiftCatalog(iconNames);

process.stdout.write(
  `Synced iOS assets: ${avatarCount} avatars, ${iconNames.length} icons, 2 brand images, AppIcon, Geist font, radio catalog, and ${stringsInfo.keyCount} EN/zh-Hans strings (${stringsInfo.fileCount} catalogs).\n`,
);
