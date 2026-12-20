// Validates docs/changelog/releases.json, emits the static client-consumable
// changelog.json feed, and renders GitHub Release Markdown notes from the same
// bilingual source of truth.
//
// Usage:
//   node scripts/ci/changelog.mjs validate [--file docs/changelog/releases.json] [--require-version 0.2.1] [--allow-base-version]
//   node scripts/ci/changelog.mjs build [--file docs/changelog/releases.json] --out <path> [--version 0.2.1] [--max-entries 20]
//   node scripts/ci/changelog.mjs render-notes [--file docs/changelog/releases.json] --version 0.2.1 [--format upstream|lingerx] [--repo owner/name] [--tag v0.2.1] [--packs-tag packs-v0.2.1] [--previous-tag v0.2.0] [--pr-list-file <path>] [--out <path>] [--prerelease] [--beta]
//   node scripts/ci/changelog.mjs render-packs-notes --version 0.2.1 [--repo owner/name] [--tag v0.2.1] [--packs-tag packs-v0.2.1] [--sha <sha>] [--out <path>]
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptsCiDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(scriptsCiDir, "../..");
export const DEFAULT_CHANGELOG_SOURCE = path.join(
  defaultRepoRoot,
  "docs/changelog/releases.json",
);

export const CHANGELOG_SCHEMA = 1;
export const CHANGELOG_ICONS = Object.freeze([
  "sparkles",
  "zap",
  "message",
  "cpu",
  "shield",
  "wrench",
  "layout",
  "plug",
]);

export const CHANGELOG_MODULES = Object.freeze([
  "rooms",
  "wiki",
  "studio",
  "briefing",
  "models",
  "voice",
  "shortcuts",
  "settings",
  "apps",
  "computers",
]);

const ICON_SET = new Set(CHANGELOG_ICONS);
const MODULE_SET = new Set(CHANGELOG_MODULES);
const SAFE_ACTION_PATH_RE = /^[a-z0-9][a-z0-9/_-]{0,119}$/i;
const ICON_EMOJI = Object.freeze({
  sparkles: "\u2728",
  zap: "\u26a1",
  message: "\u{1f4ac}",
  cpu: "\u{1f9e0}",
  shield: "\u{1f6e1}\ufe0f",
  wrench: "\u{1f6e0}\ufe0f",
  layout: "\u{1f3a8}",
  plug: "\u{1f50c}",
});
// Simplified Chinese labels for the LingerX hybrid release notes template,
// encoded as ASCII Unicode escapes to satisfy the repo-wide English-only lint.
const ZH_NOTES = Object.freeze({
  prereleaseBanner:
    "\u4ec5\u4f9b\u6d4b\u8bd5\u9a8c\u8bc1\uff0c\u4e0d\u5efa\u8bae\u65e5\u5e38\u4f7f\u7528\u3002",
  fallbackLead:
    "\u73b0\u5df2\u53d1\u5e03\uff0c\u63d0\u4f9b macOS\u3001Windows\u3001Linux \u684c\u9762\u7aef\u4e0e Android \u5ba2\u6237\u7aef\u5b89\u88c5\u5305\u3002",
  colPlatform: "\u5e73\u53f0",
  colDownload: "\u4e0b\u8f7d",
  colNotes: "\u8bf4\u660e",
  macosNote:
    "\u62d6\u5165\u300c\u5e94\u7528\u7a0b\u5e8f\u300d\u5373\u53ef\u4f7f\u7528",
  portableZip: "\u4fbf\u643a\u7248 ZIP",
  windowsNote:
    "\u4e2a\u4eba\u5b89\u88c5\u7248\uff0c\u65e0\u9700\u7ba1\u7406\u5458\u6743\u9650",
  linuxNote: "\u89e3\u538b\u5373\u7528\uff08\u9700 glibc 2.35+\uff09",
  androidNote: "\u624b\u673a\u5ba2\u6237\u7aef\u5b89\u88c5\u5305",
  checksumPrefix: "\u4e0b\u8f7d\u6821\u9a8c\u8bf7\u53c2\u8003 ",
  checksumSuffix:
    "\u3002\u5176\u4f59 `*.app.tar.gz`\u3001`manifest.json`\u3001`manifest.json.sig` \u4e0e `changelog.json` \u4e3a\u5185\u7f6e\u81ea\u52a8\u66f4\u65b0\u4f7f\u7528\uff0c\u65e0\u9700\u624b\u52a8\u4e0b\u8f7d\u3002",
  moreInstallSummary:
    "\u5176\u4ed6\u5b89\u88c5\u65b9\u5f0f\uff1a\u5728\u7ebf\u5f15\u5bfc\u5b89\u88c5\u5668\uff08&lt;10 MB\uff09\u4e0e\u5168\u91cf\u79bb\u7ebf\u5305",
  webInstallerLabel: "\u5728\u7ebf\u5f15\u5bfc\u5b89\u88c5\u5668",
  webInstallerDesc:
    "\uff08\u9996\u6b21\u5728\u7ebf\u5b89\u88c5\u6700\u5feb\uff0c\u652f\u6301\u6309\u9700\u52fe\u9009\u6269\u5c55\uff09\uff1a",
  offlineFullLabel: "\u5168\u91cf\u79bb\u7ebf\u5305",
  offlineFullDesc:
    "\uff08\u9884\u88c5\u8bed\u97f3\u3001Computer Use \u4e0e Windows Shell\uff0c\u9002\u5408\u7eaf\u79bb\u7ebf / \u5185\u7f51\u73af\u5883\uff09\uff1a",
  packsChecksumPrefix:
    "\u914d\u5957\u6269\u5c55\u5305\u4e0e\u79bb\u7ebf\u5305\u6821\u9a8c\u6e05\u5355\u89c1 ",
  sectionHighlights: "\u672c\u7248\u4eae\u70b9",
  sectionFixes: "\u4fee\u590d\u4e0e\u4f18\u5316",
  sectionKnownIssues: "\u5df2\u77e5\u95ee\u9898",
  sectionRecent: "\u6700\u8fd1\u7248\u672c",
  sectionDownloads: "\u4e0b\u8f7d\u5b89\u88c5",
  fullPrSummary: "\u5b8c\u6574\u53d8\u66f4\u8bb0\u5f55 / Full PR List",
  colonZh: "\uff1a",
  openParenZh: "\uff08",
  closeParenZh: "\uff09",
  packsNoticePrefix: "\u672c\u9884\u53d1\u5e03\u9875\u9762\u4ec5\u5f52\u6863 ",
  packsNoticeMid:
    " \u7684\u5728\u7ebf\u5f15\u5bfc\u5b89\u88c5\u5668\u3001\u5168\u91cf\u79bb\u7ebf\u5305\u3001\u6309\u9700\u6269\u5c55\u5305\u3001\u9ad8\u538b\u7f29\u7387\u66f4\u65b0\u5f52\u6863\u53ca Android \u8bed\u97f3\u6269\u5c55\u5305\uff08\u4e0d\u5360\u7528 `Latest`\uff09\u3002\u5e38\u89c4\u7528\u6237\u8bf7\u524d\u5f80\u4e3b\u7248\u672c\u9875 ",
  packsNoticeSuffix: " \u4e0b\u8f7d\u3002",
  packsVerifyPrefix:
    "\u672c\u9875\u5168\u90e8\u914d\u5957\u8d44\u4ea7\u6821\u9a8c\u8bf7\u53c2\u8003 ",
  packsVerifySuffix: "\u3002",
});
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(value) {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value)
  );
}

function isHttpsUrl(value) {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

export function compareSemver(a, b) {
  const ma = VERSION_RE.exec(a);
  const mb = VERSION_RE.exec(b);
  if (!ma || !mb) return a.localeCompare(b);
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (pa === pb) return 0;
  if (pa === undefined) return 1;
  if (pb === undefined) return -1;
  const aParts = pa.split(".");
  const bParts = pb.split(".");
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i += 1) {
    const x = aParts[i];
    const y = bParts[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return diff;
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1;
    } else {
      const diff = x.localeCompare(y);
      if (diff !== 0) return diff;
    }
  }
  return 0;
}

export function baseSemverOf(version) {
  const match = VERSION_RE.exec(version);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : version;
}

function isSafeActionPath(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    SAFE_ACTION_PATH_RE.test(trimmed) &&
    !trimmed.includes("..") &&
    !trimmed.includes("//")
  );
}

function validateLocaleBlock(block, label, errors) {
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    errors.push(`${label} must be an object`);
    return;
  }
  if (
    typeof block.headline !== "string" ||
    block.headline.trim().length === 0
  ) {
    errors.push(`${label}.headline must be a non-empty string`);
  }
  const hasValidHighlightsArray = Array.isArray(block.highlights);
  if (!hasValidHighlightsArray || block.highlights.length > 3) {
    errors.push(`${label}.highlights must be an array of 0 to 3 items`);
  } else {
    block.highlights.forEach((item, index) => {
      const prefix = `${label}.highlights[${index}]`;
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push(`${prefix} must be an object`);
        return;
      }
      if (typeof item.icon !== "string" || !ICON_SET.has(item.icon)) {
        errors.push(
          `${prefix}.icon must be one of: ${CHANGELOG_ICONS.join(", ")}`,
        );
      }
      if (typeof item.title !== "string" || item.title.trim().length === 0) {
        errors.push(`${prefix}.title must be a non-empty string`);
      }
      if (
        typeof item.summary !== "string" ||
        item.summary.trim().length === 0
      ) {
        errors.push(`${prefix}.summary must be a non-empty string`);
      }
      if (item.image !== undefined && !isHttpsUrl(item.image)) {
        errors.push(`${prefix}.image must be a valid https:// URL`);
      }
      if (
        item.module !== undefined &&
        (typeof item.module !== "string" || !MODULE_SET.has(item.module))
      ) {
        errors.push(
          `${prefix}.module must be one of: ${CHANGELOG_MODULES.join(", ")}`,
        );
      }
      if (item.actionPath !== undefined && !isSafeActionPath(item.actionPath)) {
        errors.push(`${prefix}.actionPath must be a safe in-app relative path`);
      }
    });
  }
  if (block.summary !== undefined) {
    if (
      typeof block.summary !== "string" ||
      block.summary.trim().length === 0
    ) {
      errors.push(`${label}.summary must be a non-empty string`);
    }
  }
  let validFixesCount = 0;
  if (block.fixes !== undefined) {
    if (!Array.isArray(block.fixes) || block.fixes.length > 8) {
      errors.push(`${label}.fixes must be an array of at most 8 items`);
    } else {
      block.fixes.forEach((fix, index) => {
        if (typeof fix !== "string" || fix.trim().length === 0) {
          errors.push(`${label}.fixes[${index}] must be a non-empty string`);
        } else {
          validFixesCount += 1;
        }
      });
    }
  }
  if (
    hasValidHighlightsArray &&
    block.highlights.length === 0 &&
    validFixesCount === 0
  ) {
    errors.push(`${label} must include at least 1 highlight or 1 fix`);
  }
  if (block.knownIssues !== undefined) {
    if (!Array.isArray(block.knownIssues) || block.knownIssues.length > 8) {
      errors.push(`${label}.knownIssues must be an array of at most 8 items`);
    } else {
      block.knownIssues.forEach((issue, index) => {
        if (typeof issue !== "string" || issue.trim().length === 0) {
          errors.push(
            `${label}.knownIssues[${index}] must be a non-empty string`,
          );
        }
      });
    }
  }
}

export function validateChangelogData(data, options = {}) {
  const errors = [];
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { valid: false, errors: ["changelog root must be a JSON object"] };
  }
  if (data.schema !== CHANGELOG_SCHEMA) {
    errors.push(`schema must be ${CHANGELOG_SCHEMA}`);
  }
  if (!Array.isArray(data.releases) || data.releases.length === 0) {
    errors.push("releases must be a non-empty array");
    return { valid: false, errors };
  }

  const seenVersions = new Set();
  data.releases.forEach((entry, index) => {
    const prefix = `releases[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`${prefix} must be an object`);
      return;
    }
    if (typeof entry.version !== "string" || !VERSION_RE.test(entry.version)) {
      errors.push(`${prefix}.version must be a valid SemVer string`);
    } else if (seenVersions.has(entry.version)) {
      errors.push(`duplicate version entry: ${entry.version}`);
    } else {
      seenVersions.add(entry.version);
    }
    if (!isValidIsoDate(entry.publishedAt)) {
      errors.push(`${prefix}.publishedAt must be a valid YYYY-MM-DD date`);
    }
    validateLocaleBlock(entry.zh, `${prefix}.zh`, errors);
    validateLocaleBlock(entry.en, `${prefix}.en`, errors);
  });

  if (options.requireVersion) {
    const found = findReleaseEntry(data, options.requireVersion, {
      allowBaseVersion: options.allowBaseVersion === true,
    });
    if (!found) {
      errors.push(
        `missing changelog entry for version ${options.requireVersion} in docs/changelog/releases.json`,
      );
    }
  }

  return { valid: errors.length === 0, errors };
}

export function findReleaseEntry(
  data,
  version,
  { allowBaseVersion = false } = {},
) {
  if (!data || !Array.isArray(data.releases)) return null;
  const exact = data.releases.find((entry) => entry.version === version);
  if (exact) return exact;
  if (allowBaseVersion) {
    const base = baseSemverOf(version);
    if (base !== version) {
      return data.releases.find((entry) => entry.version === base) ?? null;
    }
  }
  return null;
}

export function buildChangelogFeed(
  data,
  {
    version = null,
    maxEntries = 20,
    generatedAt = new Date().toISOString(),
  } = {},
) {
  const check = validateChangelogData(data);
  if (!check.valid) {
    throw new Error(
      `Invalid changelog source:\n- ${check.errors.join("\n- ")}`,
    );
  }
  const sorted = [...data.releases].sort((a, b) =>
    compareSemver(b.version, a.version),
  );
  const filtered = version
    ? sorted.filter((entry) => {
        if (entry.version === version) return true;
        if (compareSemver(entry.version, version) <= 0) return true;
        // Include matching base entry for prerelease versions like 0.2.1-rc.1.
        return entry.version === baseSemverOf(version);
      })
    : sorted;
  const limit =
    Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 20;
  return {
    schema: CHANGELOG_SCHEMA,
    generatedAt,
    releases: filtered.slice(0, limit).map((entry) => ({
      version: entry.version,
      publishedAt: entry.publishedAt,
      zh: {
        headline: entry.zh.headline,
        highlights: entry.zh.highlights.map((h) => ({
          icon: h.icon,
          title: h.title,
          summary: h.summary,
          ...(h.image ? { image: h.image } : {}),
          ...(h.module ? { module: h.module } : {}),
          ...(h.actionPath ? { actionPath: h.actionPath.trim() } : {}),
        })),
        fixes: entry.zh.fixes ?? [],
      },
      en: {
        headline: entry.en.headline,
        highlights: entry.en.highlights.map((h) => ({
          icon: h.icon,
          title: h.title,
          summary: h.summary,
          ...(h.image ? { image: h.image } : {}),
          ...(h.module ? { module: h.module } : {}),
          ...(h.actionPath ? { actionPath: h.actionPath.trim() } : {}),
        })),
        fixes: entry.en.fixes ?? [],
      },
    })),
  };
}

const ZH_FIX_AREA_RE =
  /^([^\u3002\uff0c\uff1b\uff01\uff1f,;.!?()\uff08\uff09]{2,18})\uff1a(.+)$/;
const EN_FIX_AREA_RE = /^([A-Z][^,;.!?()]{1,34}):\s+(.+)$/;

function parseFixArea(rawFix, locale) {
  const trimmed = String(rawFix ?? "").trim();
  const re = locale === "zh" ? ZH_FIX_AREA_RE : EN_FIX_AREA_RE;
  const match = re.exec(trimmed);
  if (!match) return null;
  const area = match[1].trim();
  const detail = match[2].trim();
  if (!area || !detail || area.includes("://")) return null;
  return { area, detail };
}

function renderGroupedFixes(fixes, locale) {
  const sep = locale === "zh" ? ZH_NOTES.colonZh : ": ";
  const orderedGroups = [];
  const labeledByArea = new Map();

  for (const raw of fixes) {
    const parsed = parseFixArea(raw, locale);
    if (!parsed) {
      orderedGroups.push({ area: null, items: [String(raw).trim()] });
      continue;
    }
    let group = labeledByArea.get(parsed.area);
    if (!group) {
      group = { area: parsed.area, items: [] };
      labeledByArea.set(parsed.area, group);
      orderedGroups.push(group);
    }
    group.items.push(parsed.detail);
  }

  const out = [];
  for (const group of orderedGroups) {
    if (!group.area) {
      out.push(`- ${group.items[0]}`);
    } else if (group.items.length === 1) {
      out.push(`- **${group.area}**${sep}${group.items[0]}`);
    } else {
      out.push(`- **${group.area}**`);
      for (const item of group.items) {
        out.push(`  - ${item}`);
      }
    }
  }
  return out;
}

function selectRecentReleases(data, version, count) {
  if (!data || !Array.isArray(data.releases) || count <= 0) return [];
  const targetBase = baseSemverOf(version);
  return [...data.releases]
    .filter(
      (entry) =>
        entry &&
        typeof entry.version === "string" &&
        !entry.version.includes("-") &&
        compareSemver(entry.version, targetBase) < 0,
    )
    .sort((a, b) => compareSemver(b.version, a.version))
    .slice(0, count);
}

export function renderLingerXReleaseNotes(
  data,
  {
    version,
    tag = `v${version}`,
    packsTag = null,
    repo = "oldwinter/linger",
    appName = "LingerX",
    prerelease = false,
    allowBaseVersion = true,
    fallbackSha = null,
    previousTag = null,
    prLines = [],
    includeRecent = true,
    recentCount = 2,
  } = {},
) {
  if (!version || !VERSION_RE.test(version)) {
    throw new Error(`Invalid version: ${version}`);
  }
  if (data) {
    const check = validateChangelogData(data);
    if (!check.valid) {
      throw new Error(
        `Invalid changelog source:\n- ${check.errors.join("\n- ")}`,
      );
    }
  }
  const entry = data
    ? findReleaseEntry(data, version, { allowBaseVersion })
    : null;
  const resolvedPacksTag =
    typeof packsTag === "string" && packsTag.trim().length > 0
      ? packsTag.trim()
      : null;
  const mainDl = `https://github.com/${repo}/releases/download/${tag}`;
  const packsDl = resolvedPacksTag
    ? `https://github.com/${repo}/releases/download/${resolvedPacksTag}`
    : null;
  const packsPage = resolvedPacksTag
    ? `https://github.com/${repo}/releases/tag/${resolvedPacksTag}`
    : null;
  const emoji =
    (entry && ICON_EMOJI[entry.zh.highlights[0]?.icon]) ||
    (entry && entry.zh.highlights.length === 0
      ? ICON_EMOJI.wrench
      : ICON_EMOJI.sparkles);

  const lines = [];
  if (prerelease) {
    lines.push(
      `> **Prerelease**${ZH_NOTES.colonZh}${ZH_NOTES.prereleaseBanner}`,
      "",
    );
  }

  if (entry) {
    lines.push(`## ${emoji} ${entry.zh.headline}`, "");
    const zhIntro = entry.zh.summary?.trim() || "";
    if (zhIntro) {
      lines.push(zhIntro, "");
    }
    if (entry.zh.highlights.length > 0) {
      lines.push(`### ${ZH_NOTES.sectionHighlights}`, "");
      for (const h of entry.zh.highlights) {
        lines.push(`- **${h.title}**${ZH_NOTES.colonZh}${h.summary}`);
      }
      lines.push("");
    }
    if (entry.zh.fixes?.length) {
      lines.push(
        `### ${ZH_NOTES.sectionFixes}`,
        "",
        ...renderGroupedFixes(entry.zh.fixes, "zh"),
        "",
      );
    }
    if (entry.zh.knownIssues?.length) {
      lines.push(`### ${ZH_NOTES.sectionKnownIssues}`, "");
      for (const issue of entry.zh.knownIssues) {
        lines.push(`- ${issue}`);
      }
      lines.push("");
    }
  } else {
    lines.push(`## ${emoji} ${appName} ${version}`, "");
    lines.push(`${appName} ${version} ${ZH_NOTES.fallbackLead}`, "");
  }

  const recentEntries =
    includeRecent && data
      ? selectRecentReleases(data, version, recentCount)
      : [];
  if (recentEntries.length > 0) {
    lines.push(`### ${ZH_NOTES.sectionRecent}`, "");
    for (const prev of recentEntries) {
      const prevTag = `v${prev.version}`;
      const prevUrl = `https://github.com/${repo}/releases/tag/${prevTag}`;
      lines.push(
        `- [\`${prevTag}\`](${prevUrl})${ZH_NOTES.openParenZh}${prev.publishedAt}${ZH_NOTES.closeParenZh}${ZH_NOTES.colonZh}${prev.zh.headline}`,
      );
    }
    lines.push("");
  }

  // Compact 4-platform download table pointing exclusively to core vX.Y.Z assets.
  lines.push(
    `### ${ZH_NOTES.sectionDownloads}`,
    "",
    `| ${ZH_NOTES.colPlatform} | ${ZH_NOTES.colDownload} | ${ZH_NOTES.colNotes} |`,
    "| --- | --- | --- |",
    `| **macOS (Apple silicon)** | [${appName}-${version}-macos-arm64.dmg](${mainDl}/${appName}-${version}-macos-arm64.dmg) | ${ZH_NOTES.macosNote} |`,
    `| **Windows (x64)** | [${appName}-${version}-windows-x64-setup.exe](${mainDl}/${appName}-${version}-windows-x64-setup.exe)${ZH_NOTES.openParenZh}[${ZH_NOTES.portableZip}](${mainDl}/${appName}-${version}-windows-x64-portable.zip)${ZH_NOTES.closeParenZh} | ${ZH_NOTES.windowsNote} |`,
    `| **Linux (x64)** | [${appName}-${version}-linux-x64.tar.gz](${mainDl}/${appName}-${version}-linux-x64.tar.gz) | ${ZH_NOTES.linuxNote} |`,
    `| **Android (ARM64)** | [${appName}-${version}-android-arm64.apk](${mainDl}/${appName}-${version}-android-arm64.apk) | ${ZH_NOTES.androidNote} |`,
    "",
    `${ZH_NOTES.checksumPrefix}[SHA256SUMS.txt](${mainDl}/SHA256SUMS.txt)${ZH_NOTES.checksumSuffix}`,
    "",
  );

  if (resolvedPacksTag && packsDl && packsPage) {
    lines.push(
      "<details>",
      `<summary>${ZH_NOTES.moreInstallSummary}</summary>`,
      "",
      `- **${ZH_NOTES.webInstallerLabel}**${ZH_NOTES.webInstallerDesc}`,
      `  - macOS${ZH_NOTES.colonZh}[${appName}-Installer-${version}-macos-arm64.dmg](${packsDl}/${appName}-Installer-${version}-macos-arm64.dmg)`,
      `  - Windows${ZH_NOTES.colonZh}[${appName}-Installer-${version}-windows-x64.exe](${packsDl}/${appName}-Installer-${version}-windows-x64.exe)`,
      `  - Linux${ZH_NOTES.colonZh}[${appName}-Installer-${version}-linux-x64](${packsDl}/${appName}-Installer-${version}-linux-x64)`,
      `- **${ZH_NOTES.offlineFullLabel}**${ZH_NOTES.offlineFullDesc}`,
      `  - macOS${ZH_NOTES.colonZh}[${appName}-${version}-macos-arm64-offline-full.dmg](${packsDl}/${appName}-${version}-macos-arm64-offline-full.dmg)`,
      `  - Windows${ZH_NOTES.colonZh}[${appName}-${version}-windows-x64-offline-full-setup.exe](${packsDl}/${appName}-${version}-windows-x64-offline-full-setup.exe)`,
      `  - Linux${ZH_NOTES.colonZh}[${appName}-${version}-linux-x64-offline-full.tar.zst](${packsDl}/${appName}-${version}-linux-x64-offline-full.tar.zst)`,
      `  - Android${ZH_NOTES.colonZh}[${appName}-${version}-android-arm64-offline-full.apk](${packsDl}/${appName}-${version}-android-arm64-offline-full.apk)`,
      "",
      `${ZH_NOTES.packsChecksumPrefix}[\`${resolvedPacksTag}\`](${packsPage})${ZH_NOTES.openParenZh}[SHA256SUMS.txt](${packsDl}/SHA256SUMS.txt)${ZH_NOTES.closeParenZh}${ZH_NOTES.packsVerifySuffix}`,
      "",
      "</details>",
      "",
    );
  }

  if (entry) {
    lines.push(
      "<details>",
      "<summary>English Release Notes</summary>",
      "",
      `## ${entry.en.headline}`,
      "",
    );
    if (entry.en.summary?.trim()) {
      lines.push(entry.en.summary.trim(), "");
    }
    if (entry.en.highlights.length > 0) {
      lines.push("### Highlights", "");
      for (const h of entry.en.highlights) {
        lines.push(`- **${h.title}**: ${h.summary}`);
      }
      lines.push("");
    }
    if (entry.en.fixes?.length) {
      lines.push(
        "### Fixes",
        "",
        ...renderGroupedFixes(entry.en.fixes, "en"),
        "",
      );
    }
    if (entry.en.knownIssues?.length) {
      lines.push("### Known Issues", "");
      for (const issue of entry.en.knownIssues) {
        lines.push(`- ${issue}`);
      }
      lines.push("");
    }
    if (recentEntries.length > 0) {
      lines.push("### Recent Releases", "");
      for (const prev of recentEntries) {
        const prevTag = `v${prev.version}`;
        const prevUrl = `https://github.com/${repo}/releases/tag/${prevTag}`;
        lines.push(
          `- [\`${prevTag}\`](${prevUrl}) (${prev.publishedAt}): ${prev.en.headline}`,
        );
      }
      lines.push("");
    }
    lines.push("</details>", "");
  } else {
    const enVerifyLine =
      resolvedPacksTag && packsPage
        ? `Verify downloads against [SHA256SUMS.txt](${mainDl}/SHA256SUMS.txt). Online web installers, offline-full installers, and on-demand optional packs are archived on [\`${resolvedPacksTag}\`](${packsPage}).`
        : `Verify downloads against [SHA256SUMS.txt](${mainDl}/SHA256SUMS.txt).`;
    lines.push(
      "<details>",
      "<summary>English Release Notes</summary>",
      "",
      `${appName} ${version} is now available for macOS (Apple silicon), Windows (x64), Linux (x64), and Android (ARM64).`,
      "",
      enVerifyLine,
      "",
      "</details>",
      "",
    );
  }

  const sanitizedPrLines = (prLines ?? [])
    .map((line) => String(line ?? "").trim())
    .filter(Boolean);
  if (sanitizedPrLines.length > 0) {
    lines.push(
      "<details>",
      `<summary>${ZH_NOTES.fullPrSummary} (${sanitizedPrLines.length})</summary>`,
      "",
      ...sanitizedPrLines.map((line) =>
        line.startsWith("- ") || line.startsWith("* ") || line.startsWith("#")
          ? line
          : `- ${line}`,
      ),
      "",
      "</details>",
      "",
    );
  }

  const footer = [];
  if (previousTag && previousTag !== tag) {
    footer.push(
      `**Full Changelog**: https://github.com/${repo}/compare/${previousTag}...${tag}`,
    );
  }
  if (fallbackSha) {
    const cleanSha = fallbackSha.trim();
    if (/^[0-9a-f]{7,40}$/i.test(cleanSha)) {
      footer.push(
        `Built from commit [\`${cleanSha.slice(0, 8)}\`](https://github.com/${repo}/commit/${cleanSha}).`,
      );
    }
  }
  if (footer.length > 0) {
    lines.push(...footer, "");
  }
  return lines.join("\n");
}

export function renderPacksReleaseNotes({
  version,
  tag = `v${version}`,
  packsTag = `packs-${tag}`,
  repo = "oldwinter/linger",
  appName = "LingerX",
  fallbackSha = null,
} = {}) {
  if (!version || !VERSION_RE.test(version)) {
    throw new Error(`Invalid version: ${version}`);
  }
  const mainPage = `https://github.com/${repo}/releases/tag/${tag}`;
  const packsDl = `https://github.com/${repo}/releases/download/${packsTag}`;
  const lines = [
    `> ${ZH_NOTES.packsNoticePrefix}\`${appName} ${version}\`${ZH_NOTES.packsNoticeMid}[\`${tag}\`](${mainPage})${ZH_NOTES.packsNoticeSuffix}`,
    "",
    `Companion pre-release asset archive for [\`${tag}\`](${mainPage}) (not marked as \`Latest\`).`,
    "",
    `- **${ZH_NOTES.webInstallerLabel} / Online Web Installers (<10 MB)**:`,
    `  - \`${appName}-Installer-${version}-macos-arm64.dmg\``,
    `  - \`${appName}-Installer-${version}-windows-x64.exe\``,
    `  - \`${appName}-Installer-${version}-linux-x64\``,
    `- **${ZH_NOTES.offlineFullLabel} / Offline-Full Installers**:`,
    `  - \`${appName}-${version}-macos-arm64-offline-full.dmg\``,
    `  - \`${appName}-${version}-windows-x64-offline-full-setup.exe\``,
    `  - \`${appName}-${version}-linux-x64-offline-full.tar.zst\``,
    `  - \`${appName}-${version}-android-arm64-offline-full.apk\``,
    "- **On-Demand Optional Packs & Solid `.tar.zst` Archives**:",
    `  - \`${appName}-${version}-optional-{voice,computer-use,windows-shell}-*.tar.zst\``,
    `  - \`${appName}-${version}-macos-arm64.app.tar.zst\`, \`${appName}-${version}-linux-x64.tar.zst\``,
    "- **Android On-Demand Voice Pack**:",
    `  - \`${appName}-${version}-android-arm64-voice-pack.apk\`, \`voice-pack-manifest-arm64-v8a.json\``,
    "",
    `${ZH_NOTES.packsVerifyPrefix}[SHA256SUMS.txt](${packsDl}/SHA256SUMS.txt)${ZH_NOTES.packsVerifySuffix}`,
    "",
  ];
  if (fallbackSha && /^[0-9a-f]{7,40}$/i.test(fallbackSha.trim())) {
    const cleanSha = fallbackSha.trim();
    lines.push(
      `Built from commit [\`${cleanSha.slice(0, 8)}\`](https://github.com/${repo}/commit/${cleanSha}).`,
      "",
    );
  }
  return lines.join("\n");
}

export function renderReleaseNotes(
  data,
  {
    version,
    prerelease = false,
    beta = true,
    allowBaseVersion = true,
    fallbackSha = null,
    format = "upstream",
    repo = "oldwinter/linger",
    tag = undefined,
    packsTag = null,
    appName = "LingerX",
    previousTag = null,
    prLines = [],
    includeRecent = true,
    recentCount = 2,
  } = {},
) {
  if (format === "lingerx") {
    const resolvedTag = tag || `v${version}`;
    return renderLingerXReleaseNotes(data, {
      version,
      tag: resolvedTag,
      packsTag: packsTag || null,
      repo,
      appName,
      prerelease,
      allowBaseVersion,
      fallbackSha,
      previousTag,
      prLines,
      includeRecent,
      recentCount,
    });
  }
  if (!version || !VERSION_RE.test(version)) {
    throw new Error(`Invalid version: ${version}`);
  }
  const check = validateChangelogData(data);
  if (!check.valid) {
    throw new Error(
      `Invalid changelog source:\n- ${check.errors.join("\n- ")}`,
    );
  }
  const entry = findReleaseEntry(data, version, { allowBaseVersion });
  const lines = [];
  if (prerelease) {
    lines.push(`> **Prerelease** for testing, not for general use.`, "");
  } else if (beta) {
    lines.push(
      `> **Beta release**: Linger Desktop ${version} is in active Beta.`,
      "",
    );
  }

  if (!entry) {
    lines.push(
      `Linger ${version}${fallbackSha ? ` (built from \`${fallbackSha.slice(0, 12)}\`)` : ""}.`,
      "",
      "Verify downloads against `SHA256SUMS.txt`.",
      "",
    );
    return lines.join("\n");
  }

  lines.push(`## ${entry.en.headline}`, "");
  if (entry.en.highlights.length > 0) {
    lines.push("### Highlights", "");
    for (const h of entry.en.highlights) {
      lines.push(`- **${h.title}**: ${h.summary}`);
    }
  }
  if (entry.en.fixes?.length) {
    if (entry.en.highlights.length > 0) lines.push("");
    lines.push("### Fixes", "");
    for (const fix of entry.en.fixes) {
      lines.push(`- ${fix}`);
    }
  }

  lines.push("", "---", "", `## ${entry.zh.headline}`, "");
  for (const h of entry.zh.highlights) {
    lines.push(`- **${h.title}**：${h.summary}`);
  }
  if (entry.zh.fixes?.length) {
    if (entry.zh.highlights.length > 0) lines.push("");
    for (const fix of entry.zh.fixes) {
      lines.push(`- ${fix}`);
    }
  }

  lines.push(
    "",
    "---",
    "",
    "### Mobile app (Beta)",
    "",
    "- **iOS (TestFlight)**: [Join TestFlight Beta](https://testflight.apple.com/join/vgz851MA)",
    "- **Android (APK)**: [Linger-android-latest.apk](https://github.com/simplexai-labs/linger/releases/download/mobile-latest/Linger-android-latest.apk) ([SHA256SUMS.txt](https://github.com/simplexai-labs/linger/releases/download/mobile-latest/SHA256SUMS.txt))",
    "",
    "Verify downloads against `SHA256SUMS.txt`.",
    "",
  );
  return lines.join("\n");
}

async function runCli(argv) {
  const [command, ...rest] = argv;
  const flag = (name) => {
    const idx = rest.indexOf(name);
    return idx >= 0 ? rest[idx + 1] : undefined;
  };
  const has = (name) => rest.includes(name);

  if (command === "render-packs-notes") {
    const version = flag("--version");
    if (!version) {
      throw new Error("render-packs-notes requires --version <semver>");
    }
    const resolvedTag = flag("--tag") || `v${version}`;
    const markdown = renderPacksReleaseNotes({
      version,
      tag: resolvedTag,
      packsTag: flag("--packs-tag") || `packs-${resolvedTag}`,
      repo: flag("--repo") || "oldwinter/linger",
      appName: flag("--app-name") || "LingerX",
      fallbackSha: flag("--sha") ?? null,
    });
    const outPath = flag("--out");
    if (outPath) {
      const absOut = path.resolve(outPath);
      await mkdir(path.dirname(absOut), { recursive: true });
      await writeFile(absOut, markdown, "utf8");
      process.stdout.write(`changelog: wrote packs notes to ${absOut}\n`);
    } else {
      process.stdout.write(markdown);
    }
    return;
  }

  const filePath = path.resolve(flag("--file") ?? DEFAULT_CHANGELOG_SOURCE);

  const raw = await readFile(filePath, "utf8");
  const data = JSON.parse(raw);

  if (command === "validate") {
    const requireVersion = flag("--require-version");
    const allowBaseVersion = has("--allow-base-version");
    const result = validateChangelogData(data, {
      ...(requireVersion ? { requireVersion } : {}),
      allowBaseVersion,
    });
    if (!result.valid) {
      process.stderr.write(
        `changelog validation failed (${filePath}):\n- ${result.errors.join("\n- ")}\n`,
      );
      process.exit(1);
    }
    process.stdout.write(
      `changelog: valid (${data.releases.length} release(s)${requireVersion ? `, includes ${requireVersion}` : ""})\n`,
    );
    return;
  }

  if (command === "build") {
    const outPath = flag("--out");
    if (!outPath) throw new Error("build requires --out <path>");
    const version = flag("--version") ?? null;
    const maxEntries = flag("--max-entries")
      ? Number(flag("--max-entries"))
      : 20;
    const feed = buildChangelogFeed(data, { version, maxEntries });
    const absOut = path.resolve(outPath);
    await mkdir(path.dirname(absOut), { recursive: true });
    await writeFile(absOut, `${JSON.stringify(feed, null, 2)}\n`, "utf8");
    process.stdout.write(
      `changelog: wrote ${absOut} (${feed.releases.length} release(s))\n`,
    );
    return;
  }

  if (command === "render-notes") {
    const version = flag("--version");
    if (!version) throw new Error("render-notes requires --version <semver>");
    const prListFile = flag("--pr-list-file");
    let prLines = [];
    if (prListFile) {
      const prRaw = await readFile(path.resolve(prListFile), "utf8");
      prLines = prRaw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
    const markdown = renderReleaseNotes(data, {
      version,
      prerelease: has("--prerelease") || version.includes("-"),
      beta: !has("--no-beta"),
      allowBaseVersion: !has("--exact-version"),
      fallbackSha: flag("--sha") ?? null,
      format: flag("--format") ?? "upstream",
      repo: flag("--repo") ?? "oldwinter/linger",
      tag: flag("--tag"),
      packsTag: flag("--packs-tag") ?? null,
      appName: flag("--app-name") ?? "LingerX",
      previousTag: flag("--previous-tag") ?? null,
      prLines,
      includeRecent: !has("--no-recent"),
    });
    const outPath = flag("--out");
    if (outPath) {
      const absOut = path.resolve(outPath);
      await mkdir(path.dirname(absOut), { recursive: true });
      await writeFile(absOut, markdown, "utf8");
      process.stdout.write(`changelog: wrote notes to ${absOut}\n`);
    } else {
      process.stdout.write(markdown);
    }
    return;
  }

  throw new Error(
    `Unknown command: ${command ?? "(none)"}. Use validate, build, render-notes, or render-packs-notes.`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(
      `changelog: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
