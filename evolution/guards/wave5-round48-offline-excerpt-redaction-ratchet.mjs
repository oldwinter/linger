#!/usr/bin/env node
// Pure Node.js anti-regression ratchet for the offline Room excerpt boundary
// introduced by #1806. The feature is a security boundary, not just a UI:
// only reviewed conversation text may enter the file, redaction must fail
// closed on incomplete scans, and a stale cached Room must be re-authorized
// immediately before a download.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readTsFunctionBlock as readTsFnG67 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import {
  evaluateMonotonicGaps,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { loadGuardBaseline } from "./wave4-static-analysis-helpers.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");
const GUARD_ID = "round48-offline-excerpt-redaction-ratchet";
const BASELINE_KEY = "round48_offline_excerpt_redaction_legacy_gaps";

const FILES = {
  excerpt: "apps/web/src/features/rooms/sharing/offline-excerpt.ts",
  source: "apps/web/src/features/rooms/sharing/offline-excerpt-source.ts",
  dialog: "apps/web/src/features/rooms/sharing/offline-excerpt-dialog.tsx",
};

function readTs(repoRoot, relativePath) {
  const abs = path.join(repoRoot, relativePath);
  return fs.existsSync(abs)
    ? stripCStyleComments(fs.readFileSync(abs, "utf8"))
    : "";
}

function fn(source, name) {
  return readTsFnG67(source, name) ?? "";
}

function addGap(observedGaps, gapMessages, gap, message) {
  observedGaps.push(gap);
  gapMessages[gap] = `[${GUARD_ID}] ${message}`;
}

export function checkRound48OfflineExcerptRedactionRatchet(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = loadGuardBaseline(),
) {
  const observedGaps = [];
  const gapMessages = {};
  const excerpt = readTs(repoRoot, FILES.excerpt);
  const source = readTs(repoRoot, FILES.source);
  const dialog = readTs(repoRoot, FILES.dialog);

  const excerptLine = fn(excerpt, "excerptLine");
  if (
    !/message\.message_kind\s*!==\s*["']conversation["']/.test(excerptLine) ||
    !/Array\.isArray\(message\.segments\)/.test(excerptLine)
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "excerpt-line:conversation-only",
      `${FILES.excerpt} excerptLine must reject non-conversation messages and require an array of segments (#1806).`,
    );
  }
  if (
    !/stripPointChatEnvelopeFromSegments\(message\.segments\)/.test(excerptLine)
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "excerpt-line:strip-point-chat-envelope",
      `${FILES.excerpt} excerptLine must strip the Point Chat envelope before review (#1806).`,
    );
  }
  if (
    !/segment\?\.type\s*===\s*["']text["']/.test(excerptLine) ||
    !/segment\?\.type\s*===\s*["']reference["']/.test(excerptLine) ||
    !/members\.get\(segment\.target\)/.test(excerptLine)
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "excerpt-line:project-text-and-references-only",
      `${FILES.excerpt} excerptLine must project only text and member references, replacing other segments with a placeholder (#1806).`,
    );
  }
  if (/\b(?:raw_message|document_id|attachments|metadata)\b/.test(excerpt)) {
    addGap(
      observedGaps,
      gapMessages,
      "excerpt-line:no-rich-message-fields",
      `${FILES.excerpt} excerptLine must not read raw_message, document_id, attachments, or metadata into an offline excerpt (#1806).`,
    );
  }

  const findRisks = fn(excerpt, "findRisks") || excerpt;
  if (
    !/previewAirlockRedaction\(text,\s*\{\s*policyMode:\s*["']strict["']\s*\}/.test(
      findRisks,
    )
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "redaction:strict-airlock-policy",
      `${FILES.excerpt} findRisks must use the strict Airlock redaction policy (#1806).`,
    );
  }
  if (
    !/scan\.truncatedScan/.test(findRisks) ||
    !/end:\s*text\.length/.test(findRisks) ||
    !/risk:\s*["']secret["']/.test(findRisks)
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "redaction:truncated-scan-fail-closed",
      `${FILES.excerpt} findRisks must mask the complete body as secret when the Airlock scan is truncated (#1806).`,
    );
  }

  const authorize = fn(source, "authorizeExcerpt");
  const loadPage = fn(source, "loadExcerptPage");
  for (const [gap, pattern, message] of [
    [
      "authorization:no-store-revalidation",
      /cache:\s*["']no-store["']/,
      `${FILES.source} authorizeExcerpt must revalidate against no-store live identity, Room, and membership data (#1806).`,
    ],
    [
      "authorization:account-and-actor-binding",
      /identity\.account\.id\s*!==\s*accountId/,
      `${FILES.source} authorizeExcerpt must bind the live account and actor to the excerpt scope (#1806).`,
    ],
    [
      "authorization:room-membership-binding",
      /room\.tenant_id\s*!==\s*tenantId[\s\S]*room\.kind\s*!==\s*["']room["'][\s\S]*room\.participation\s*!==\s*["']joined["']|room\.participation\s*!==\s*["']joined["'][\s\S]*room\.kind\s*!==\s*["']room["']/,
      `${FILES.source} authorizeExcerpt must require the same tenant, room kind, and joined participation (#1806).`,
    ],
    [
      "authorization:owner-membership-generation",
      /member\.role\s*===\s*["']owner["'][\s\S]*member\.joined_at\s*===\s*joinedAt/,
      `${FILES.source} authorizeExcerpt must bind the actor's owner membership generation via joinedAt (#1806).`,
    ],
  ]) {
    if (!pattern.test(authorize))
      addGap(observedGaps, gapMessages, gap, message);
  }
  if (!/await\s+authorizeExcerpt\(client,\s*scope,\s*signal\)/.test(loadPage)) {
    addGap(
      observedGaps,
      gapMessages,
      "authorization:page-revalidates-before-messages",
      `${FILES.source} loadExcerptPage must authorize the cached scope before loading messages (#1806).`,
    );
  }
  if (
    !/message\?\.room_id\s*!==\s*roomId/.test(loadPage) ||
    !/message\.tenant_id\s*!==\s*tenantId/.test(loadPage) ||
    !/message\.author\?\.tenant_id\s*!==\s*tenantId/.test(loadPage)
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "authorization:message-scope",
      `${FILES.source} loadExcerptPage must reject messages outside the live room and tenant scope (#1806).`,
    );
  }

  const preview = fn(dialog, "PreviewDialog");
  if (
    !/await\s+authorizeExcerpt\(client,\s*scope,\s*controller\.signal\)/.test(
      preview,
    )
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "download:reauthorize-before-save",
      `${FILES.dialog} PreviewDialog must re-authorize immediately before download (#1806).`,
    );
  }
  if (
    !/controller\.signal\.aborted/.test(preview) ||
    !/downloadExcerpt\(text\)/.test(preview)
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "download:abort-and-reviewed-bytes",
      `${FILES.dialog} PreviewDialog must abort stale saves and download only the reviewed text (#1806).`,
    );
  }

  const download = fn(source, "downloadExcerpt");
  if (
    !/new\s+Blob\(\[text\],\s*\{\s*type:\s*["']text\/plain;charset=utf-8["']\s*\}\)/.test(
      download,
    ) ||
    !/URL\.revokeObjectURL\(url\)/.test(download)
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "download:plain-text-revoke",
      `${FILES.source} downloadExcerpt must create a plain-text Blob from reviewed text and revoke it after use (#1806).`,
    );
  }

  const allowedLegacyGaps = baseline?.[BASELINE_KEY] ?? [];
  const evaluated = evaluateMonotonicGaps({
    guardId: GUARD_ID,
    baselineKey: BASELINE_KEY,
    observedGaps,
    allowedLegacyGaps,
    violationMessages: gapMessages,
    ratchetReason: (gap) =>
      `Offline Room excerpt security invariant must remain locked: ${gap}.`,
  });
  return {
    id: GUARD_ID,
    ok: evaluated.violations.length === 0,
    measured: {
      checkedFiles: Object.values(FILES),
      gapCount: observedGaps.length,
      observedGaps: [...new Set(observedGaps)].sort(),
      violationCount: evaluated.violations.length,
    },
    violations: evaluated.violations,
    ratchetDownCandidates: evaluated.ratchetDownCandidates,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = checkRound48OfflineExcerptRedactionRatchet();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
