import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  createJsonLogger,
  sha256Hex,
  type JsonLogger,
} from "@linger/service-kit/node";

import {
  assertSafeLocalForgePath,
  validateForgeIdentifier,
  type DatasetFormat,
} from "./types.js";

export type ScrubCategory =
  | "private_key"
  | "jwt"
  | "api_key"
  | "credential"
  | "email"
  | "phone";

export interface ScrubCounts {
  readonly private_key: number;
  readonly jwt: number;
  readonly api_key: number;
  readonly credential: number;
  readonly email: number;
  readonly phone: number;
}

export interface ScrubResult {
  readonly text: string;
  readonly totalRedactions: number;
  readonly byCategory: ScrubCounts;
}

export interface WikiExcerptSource {
  readonly id: string;
  readonly title: string;
  readonly content: string;
  readonly tags?: readonly string[];
}

export interface PocketNoteSource {
  readonly id: string;
  readonly date: string;
  readonly content: string;
}

export interface MyRulesCorrectionSource {
  readonly id: string;
  readonly ruleText: string;
  readonly prompt: string;
  readonly originalReply: string;
  readonly correctedReply: string;
}

/**
 * Structurally compatible with `BattlePreferencePair` exported by `local-arena`
 * so both roles stay cleanly decoupled with zero cross-role runtime imports.
 */
export interface BattlePairSource {
  readonly battleId?: string;
  readonly prompt: string;
  readonly chosen: string;
  readonly rejected: string;
  readonly category?: string;
  readonly chosenModelId?: string;
  readonly rejectedModelId?: string;
  readonly votedAt?: string;
}

export interface PersonalDatasetSources {
  readonly wikiExcerpts?: readonly WikiExcerptSource[];
  readonly pocketNotes?: readonly PocketNoteSource[];
  readonly myRulesCorrections?: readonly MyRulesCorrectionSource[];
  readonly battlePairs?: readonly BattlePairSource[];
}

export interface SftChatMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface SftRecord {
  readonly format: "sft";
  readonly source: "wiki" | "pocket_note" | "my_rules" | "blind_battle";
  readonly sourceId: string;
  readonly messages: readonly SftChatMessage[];
}

export interface DpoRecord {
  readonly format: "dpo";
  readonly source: "my_rules" | "blind_battle";
  readonly sourceId: string;
  readonly prompt: string;
  readonly chosen: string;
  readonly rejected: string;
}

export type DatasetRecord = SftRecord | DpoRecord;

export interface BuildDatasetOptions {
  readonly outputDir: string;
  readonly allowedRootDir?: string;
  readonly format: DatasetFormat;
  readonly sources: PersonalDatasetSources;
  /** Fraction of records held out for valid.jsonl (default 0.1, range 0..0.5). */
  readonly evalRatio?: number;
  /** Deterministic seed used to shuffle records prior to splitting. */
  readonly splitSeed?: string;
  readonly datasetId?: string;
  /** Maximum number of input records accepted per dataset build (default 50,000). */
  readonly maxRecords?: number;
  /** Maximum total serialized output bytes written to disk (default 64 MiB). */
  readonly maxOutputBytes?: number;
  readonly logger?: JsonLogger;
  readonly now?: () => Date;
}

export interface DatasetSourceCounts {
  readonly wiki: number;
  readonly pocket_note: number;
  readonly my_rules: number;
  readonly blind_battle: number;
}

export interface DatasetManifest {
  readonly version: 1;
  readonly datasetId: string;
  readonly format: DatasetFormat;
  readonly createdAt: string;
  readonly trainPath: string;
  readonly validPath: string;
  readonly manifestPath: string;
  readonly totalInputRecords: number;
  readonly duplicatesRemoved: number;
  readonly trainCount: number;
  readonly evalCount: number;
  readonly sourceCounts: DatasetSourceCounts;
  readonly scrubSummary: {
    readonly totalRedactions: number;
    readonly redactedRecords: number;
    readonly byCategory: ScrubCounts;
  };
  readonly trainSha256: string;
  readonly validSha256: string;
  readonly manifestSha256: string;
}

export interface BuiltDatasetResult {
  readonly manifest: DatasetManifest;
  readonly trainRecords: readonly DatasetRecord[];
  readonly evalRecords: readonly DatasetRecord[];
}

interface ScrubRule {
  readonly category: ScrubCategory;
  readonly pattern: RegExp;
  readonly replacement: string;
}

const DEFAULT_MAX_DATASET_RECORDS = 50_000;
const DEFAULT_MAX_DATASET_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_FIELD_CHARS = 65_536;
const MAX_SCRUB_INPUT_CHARS = 512 * 1024;

// Strip zero-width, directional-override, and soft-hyphen characters so
// attackers cannot bypass secret/PII scrubbing by splitting tokens invisibly.
const INVISIBLE_EVASION_CHARS =
  /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu;

// Order matters: strip multi-line PEM blocks and structured tokens before
// generic key=value credentials or email/phone matchers. Every quantifier is
// tightly bounded to prevent catastrophic regex backtracking (ReDoS).
const SCRUB_RULES: readonly ScrubRule[] = [
  {
    category: "private_key",
    pattern:
      /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----(?:[\s\S]{0,16384}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|[\r\n]+[A-Za-z0-9+/=\r\n]{16,16384})/gu,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    category: "jwt",
    pattern:
      /\beyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,1024}\.[A-Za-z0-9_-]{8,512}\b/gu,
    replacement: "[REDACTED_JWT]",
  },
  {
    category: "api_key",
    pattern:
      /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,256}|gh[pousr]_[A-Za-z0-9]{20,256}|github_pat_[A-Za-z0-9_]{20,256}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,128}|xox[baprs]-[0-9A-Za-z-]{16,256}|hf_[A-Za-z0-9]{20,256}|pk_(?:live|test)_[A-Za-z0-9]{16,256})\b/gu,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    category: "credential",
    pattern:
      /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|https?):\/\/[^\s:/@]{1,128}:[^\s/@]{1,256}@[^\s]{1,256}/giu,
    replacement: "[REDACTED_CREDENTIAL]",
  },
  {
    category: "credential",
    pattern:
      /(?:"(?:proxy[_-])?authorization"|'(?:proxy[_-])?authorization'|\b(?:proxy[_-])?authorization\b["']?)[ \t]*[:=][ \t]*(?:"(?:bearer|token|basic|api[_-]?key)[ \t]+(?!\[REDACTED_[A-Z_]+\]")(?:\\[^\r\n]|[^"\\\r\n]){6,512}"|'(?:bearer|token|basic|api[_-]?key)[ \t]+(?!\[REDACTED_[A-Z_]+\]')(?:\\[^\r\n]|[^'\\\r\n]){6,512}'|(?:bearer|token|basic|api[_-]?key)[ \t]+(?!\[REDACTED_[A-Z_]+\](?:$|[\s"',;]))[^\s"',;]{6,512})/giu,
    replacement: "[REDACTED_CREDENTIAL]",
  },
  {
    category: "credential",
    pattern:
      /(?:"(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|password|passwd|secret[_-]?key)"|'(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|password|passwd|secret[_-]?key)'|(?<![A-Za-z0-9])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|password|passwd|secret[_-]?key)(?![A-Za-z0-9])["']?)[ \t]*[:=][ \t]*(?:"(?!\[REDACTED_[A-Z_]+\]")(?:\\[^\r\n]|[^"\\\r\n]){6,256}"|'(?!\[REDACTED_[A-Z_]+\]')(?:\\[^\r\n]|[^'\\\r\n]){6,256}'|(?!\[REDACTED_[A-Z_]+\](?:$|[\s"',;]))[^\s"',;]{6,256})/giu,
    replacement: "[REDACTED_CREDENTIAL]",
  },
  {
    category: "email",
    pattern:
      /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}\b/gu,
    replacement: "[REDACTED_EMAIL]",
  },
  {
    category: "phone",
    pattern:
      /(?<![\w.-])(?:\+\d{1,3}[\s.-]?(?:\(\d{2,4}\)|\d{2,4})[\s.-]?\d{3,4}[\s.-]?\d{4}|\(\d{3}\)\s?\d{3}[\s.-]\d{4}|\b\d{3}[-.]\d{3}[-.]\d{4}\b|\b1[3-9]\d{9}\b)(?![\w.-])/gu,
    replacement: "[REDACTED_PHONE]",
  },
];

function emptyScrubCounts(): Record<ScrubCategory, number> {
  return {
    private_key: 0,
    jwt: 0,
    api_key: 0,
    credential: 0,
    email: 0,
    phone: 0,
  };
}

/**
 * Mandatory secret and PII scrubber applied to all personal data before any
 * training JSONL file is written to disk.
 */
export function scrubSensitiveText(input: string): ScrubResult {
  const counts = emptyScrubCounts();
  const normalized = input
    .slice(0, MAX_SCRUB_INPUT_CHARS)
    .replaceAll(INVISIBLE_EVASION_CHARS, "");
  let current = normalized;

  for (const rule of SCRUB_RULES) {
    let ruleHits = 0;
    current = current.replace(rule.pattern, () => {
      ruleHits += 1;
      return rule.replacement;
    });
    counts[rule.category] += ruleHits;
  }

  const totalRedactions =
    counts.private_key +
    counts.jwt +
    counts.api_key +
    counts.credential +
    counts.email +
    counts.phone;

  return {
    text: current,
    totalRedactions,
    byCategory: { ...counts },
  };
}

function mergeScrubCounts(
  target: Record<ScrubCategory, number>,
  delta: ScrubCounts,
): void {
  target.private_key += delta.private_key;
  target.jwt += delta.jwt;
  target.api_key += delta.api_key;
  target.credential += delta.credential;
  target.email += delta.email;
  target.phone += delta.phone;
}

function normalizeForDedupe(value: string): string {
  return value.trim().replaceAll(/\s+/gu, " ").toLowerCase();
}

function recordSignature(record: DatasetRecord): string {
  if (record.format === "sft") {
    const body = record.messages
      .map((msg) => `${msg.role}:${normalizeForDedupe(msg.content)}`)
      .join("\n");
    return sha256Hex(`sft\n${body}`);
  }
  return sha256Hex(
    `dpo\n${normalizeForDedupe(record.prompt)}\n${normalizeForDedupe(record.chosen)}\n${normalizeForDedupe(record.rejected)}`,
  );
}

function deterministicOrder<T>(
  records: readonly T[],
  keyFor: (item: T) => string,
  seed: string,
): T[] {
  return [...records]
    .map((item) => ({
      item,
      rank: sha256Hex(`${seed}:${keyFor(item)}`),
    }))
    .sort((left, right) => left.rank.localeCompare(right.rank))
    .map((entry) => entry.item);
}

function serializeRecordForJsonl(record: DatasetRecord): string {
  if (record.format === "sft") {
    return JSON.stringify({
      messages: record.messages,
      metadata: { source: record.source, source_id: record.sourceId },
    });
  }
  return JSON.stringify({
    prompt: record.prompt,
    chosen: record.chosen,
    rejected: record.rejected,
    metadata: { source: record.source, source_id: record.sourceId },
  });
}

async function writeAtomicFile(
  targetPath: string,
  content: string,
  allowedRootDir?: string,
): Promise<void> {
  await assertSafeLocalForgePath(targetPath, "datasetFile", allowedRootDir);
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function clampFiniteInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * Builds sanitized, deduplicated JSONL SFT or DPO datasets with deterministic
 * train/eval split and SHA-256 provenance manifest.
 */
export async function buildPersonalDataset(
  options: BuildDatasetOptions,
): Promise<BuiltDatasetResult> {
  if (options.format !== "sft" && options.format !== "dpo") {
    throw new Error(`Unsupported dataset format "${String(options.format)}"`);
  }
  const outputDir = await assertSafeLocalForgePath(
    options.outputDir,
    "outputDir",
    options.allowedRootDir,
  );
  const logger: JsonLogger =
    options.logger ??
    createJsonLogger({ service: "node-services" }).child({
      role: "lora-forge",
      component: "dataset-builder",
    });
  const now = options.now ?? (() => new Date());
  const datasetId =
    options.datasetId !== undefined && options.datasetId.trim().length > 0
      ? validateForgeIdentifier(options.datasetId, "datasetId", {
          maxLength: 128,
        })
      : `ds_${randomUUID().slice(0, 12)}`;
  const evalRatio = Math.min(
    0.5,
    Math.max(
      0,
      Number.isFinite(options.evalRatio) ? (options.evalRatio ?? 0.1) : 0.1,
    ),
  );
  const maxRecords = clampFiniteInt(
    options.maxRecords,
    DEFAULT_MAX_DATASET_RECORDS,
    1,
    200_000,
  );
  const maxOutputBytes = clampFiniteInt(
    options.maxOutputBytes,
    DEFAULT_MAX_DATASET_OUTPUT_BYTES,
    1024,
    256 * 1024 * 1024,
  );
  const splitSeed = options.splitSeed ?? datasetId;

  const totalScrubCounts = emptyScrubCounts();
  let redactedRecords = 0;
  const scrubField = (
    raw: string,
  ): { readonly text: string; readonly hit: boolean } => {
    const bounded =
      raw.length > MAX_FIELD_CHARS ? raw.slice(0, MAX_FIELD_CHARS) : raw;
    const result = scrubSensitiveText(bounded);
    mergeScrubCounts(totalScrubCounts, result.byCategory);
    return { text: result.text.trim(), hit: result.totalRedactions > 0 };
  };

  const candidates: DatasetRecord[] = [];
  const pushCandidate = (record: DatasetRecord): void => {
    if (candidates.length >= maxRecords) {
      throw new Error(
        `Personal dataset exceeds maximum record limit of ${String(maxRecords)}`,
      );
    }
    candidates.push(record);
  };

  if (options.format === "sft") {
    for (const wiki of options.sources.wikiExcerpts ?? []) {
      const title = scrubField(wiki.title);
      const content = scrubField(wiki.content);
      if (title.text.length === 0 || content.text.length === 0) continue;
      let tagsHit = false;
      const scrubbedTags: string[] = [];
      for (const rawTag of (wiki.tags ?? []).slice(0, 20)) {
        const tag = scrubField(rawTag);
        if (tag.hit) tagsHit = true;
        if (tag.text.length > 0) scrubbedTags.push(tag.text);
      }
      const sourceId = scrubField(wiki.id);
      if (title.hit || content.hit || tagsHit || sourceId.hit) {
        redactedRecords += 1;
      }
      const tagNote =
        scrubbedTags.length > 0 ? ` (tags: ${scrubbedTags.join(", ")})` : "";
      pushCandidate({
        format: "sft",
        source: "wiki",
        sourceId: sourceId.text || "wiki_item",
        messages: [
          {
            role: "system",
            content:
              "Answer concisely and accurately using the owner's personal knowledge style.",
          },
          {
            role: "user",
            content: `Summarize personal knowledge about "${title.text}"${tagNote}.`,
          },
          { role: "assistant", content: content.text },
        ],
      });
    }

    for (const note of options.sources.pocketNotes ?? []) {
      const content = scrubField(note.content);
      if (content.text.length === 0) continue;
      const date = scrubField(note.date);
      const sourceId = scrubField(note.id);
      if (content.hit || date.hit || sourceId.hit) redactedRecords += 1;
      pushCandidate({
        format: "sft",
        source: "pocket_note",
        sourceId: sourceId.text || "pocket_note_item",
        messages: [
          {
            role: "system",
            content:
              "Reflect the owner's personal note-taking tone, preferences, and priorities.",
          },
          {
            role: "user",
            content: `Capture the owner's key takeaway from pocket note (${date.text || "undated"}).`,
          },
          { role: "assistant", content: content.text },
        ],
      });
    }

    for (const correction of options.sources.myRulesCorrections ?? []) {
      const rule = scrubField(correction.ruleText);
      const prompt = scrubField(correction.prompt);
      const corrected = scrubField(correction.correctedReply);
      if (prompt.text.length === 0 || corrected.text.length === 0) continue;
      const sourceId = scrubField(correction.id);
      if (rule.hit || prompt.hit || corrected.hit || sourceId.hit) {
        redactedRecords += 1;
      }
      pushCandidate({
        format: "sft",
        source: "my_rules",
        sourceId: sourceId.text || "rule_item",
        messages: [
          {
            role: "system",
            content:
              rule.text.length > 0
                ? `Follow the owner's preference rule: ${rule.text}`
                : "Follow the owner's preferred response style.",
          },
          { role: "user", content: prompt.text },
          { role: "assistant", content: corrected.text },
        ],
      });
    }

    for (
      let index = 0;
      index < (options.sources.battlePairs ?? []).length;
      index += 1
    ) {
      const pair = options.sources.battlePairs?.[index];
      if (!pair) continue;
      const prompt = scrubField(pair.prompt);
      const chosen = scrubField(pair.chosen);
      if (prompt.text.length === 0 || chosen.text.length === 0) continue;
      const sourceId = pair.battleId
        ? scrubField(pair.battleId)
        : { text: `battle_${String(index + 1)}`, hit: false };
      if (prompt.hit || chosen.hit || sourceId.hit) redactedRecords += 1;
      pushCandidate({
        format: "sft",
        source: "blind_battle",
        sourceId: sourceId.text || `battle_${String(index + 1)}`,
        messages: [
          {
            role: "system",
            content:
              "Respond in the style preferred by the owner in blind local model evaluations.",
          },
          { role: "user", content: prompt.text },
          { role: "assistant", content: chosen.text },
        ],
      });
    }
  } else {
    for (const correction of options.sources.myRulesCorrections ?? []) {
      const prompt = scrubField(correction.prompt);
      const chosen = scrubField(correction.correctedReply);
      const rejected = scrubField(correction.originalReply);
      if (
        prompt.text.length === 0 ||
        chosen.text.length === 0 ||
        rejected.text.length === 0 ||
        chosen.text === rejected.text
      ) {
        continue;
      }
      const sourceId = scrubField(correction.id);
      if (prompt.hit || chosen.hit || rejected.hit || sourceId.hit) {
        redactedRecords += 1;
      }
      pushCandidate({
        format: "dpo",
        source: "my_rules",
        sourceId: sourceId.text || "rule_item",
        prompt: prompt.text,
        chosen: chosen.text,
        rejected: rejected.text,
      });
    }

    for (
      let index = 0;
      index < (options.sources.battlePairs ?? []).length;
      index += 1
    ) {
      const pair = options.sources.battlePairs?.[index];
      if (!pair) continue;
      const prompt = scrubField(pair.prompt);
      const chosen = scrubField(pair.chosen);
      const rejected = scrubField(pair.rejected);
      if (
        prompt.text.length === 0 ||
        chosen.text.length === 0 ||
        rejected.text.length === 0 ||
        chosen.text === rejected.text
      ) {
        continue;
      }
      const sourceId = pair.battleId
        ? scrubField(pair.battleId)
        : { text: `battle_${String(index + 1)}`, hit: false };
      if (prompt.hit || chosen.hit || rejected.hit || sourceId.hit) {
        redactedRecords += 1;
      }
      pushCandidate({
        format: "dpo",
        source: "blind_battle",
        sourceId: sourceId.text || `battle_${String(index + 1)}`,
        prompt: prompt.text,
        chosen: chosen.text,
        rejected: rejected.text,
      });
    }
  }

  if (candidates.length === 0) {
    throw new Error(
      `Cannot build ${options.format.toUpperCase()} personal dataset: no valid records after sanitization`,
    );
  }

  // Deduplicate on sanitized content hashes.
  const seenHashes = new Set<string>();
  const uniqueRecords: {
    readonly record: DatasetRecord;
    readonly hash: string;
  }[] = [];
  let duplicatesRemoved = 0;
  for (const record of candidates) {
    const hash = recordSignature(record);
    if (seenHashes.has(hash)) {
      duplicatesRemoved += 1;
      continue;
    }
    seenHashes.add(hash);
    uniqueRecords.push({ record, hash });
  }

  const ordered = deterministicOrder(
    uniqueRecords,
    (entry) => entry.hash,
    splitSeed,
  ).map((entry) => entry.record);

  let evalCount =
    evalRatio === 0 || ordered.length < 2
      ? 0
      : Math.max(1, Math.round(ordered.length * evalRatio));
  if (evalCount >= ordered.length) {
    evalCount = ordered.length - 1;
  }

  const evalRecords = ordered.slice(0, evalCount);
  const trainRecords = ordered.slice(evalCount);

  const sourceCounts = {
    wiki: 0,
    pocket_note: 0,
    my_rules: 0,
    blind_battle: 0,
  };
  for (const record of ordered) {
    sourceCounts[record.source] += 1;
  }

  const trainJsonl =
    trainRecords.length > 0
      ? `${trainRecords.map(serializeRecordForJsonl).join("\n")}\n`
      : "";
  const validJsonl =
    evalRecords.length > 0
      ? `${evalRecords.map(serializeRecordForJsonl).join("\n")}\n`
      : "";

  const totalBytes =
    Buffer.byteLength(trainJsonl, "utf8") +
    Buffer.byteLength(validJsonl, "utf8");
  if (totalBytes > maxOutputBytes) {
    throw new Error(
      `Serialized dataset size (${String(totalBytes)} bytes) exceeds limit of ${String(maxOutputBytes)} bytes`,
    );
  }

  await fs.mkdir(outputDir, { recursive: true, mode: 0o700 });
  const trainPath = path.join(outputDir, "train.jsonl");
  const validPath = path.join(outputDir, "valid.jsonl");
  const manifestPath = path.join(outputDir, "manifest.json");

  await writeAtomicFile(trainPath, trainJsonl, options.allowedRootDir);
  await writeAtomicFile(validPath, validJsonl, options.allowedRootDir);

  const totalRedactions =
    totalScrubCounts.private_key +
    totalScrubCounts.jwt +
    totalScrubCounts.api_key +
    totalScrubCounts.credential +
    totalScrubCounts.email +
    totalScrubCounts.phone;

  const trainSha256 = sha256Hex(trainJsonl);
  const validSha256 = sha256Hex(validJsonl);

  const manifestWithoutSelfHash = {
    version: 1 as const,
    datasetId,
    format: options.format,
    createdAt: now().toISOString(),
    trainPath,
    validPath,
    manifestPath,
    totalInputRecords: candidates.length,
    duplicatesRemoved,
    trainCount: trainRecords.length,
    evalCount: evalRecords.length,
    sourceCounts,
    scrubSummary: {
      totalRedactions,
      redactedRecords,
      byCategory: { ...totalScrubCounts },
    },
    trainSha256,
    validSha256,
  };
  const manifestSha256 = sha256Hex(JSON.stringify(manifestWithoutSelfHash));
  const manifest: DatasetManifest = {
    ...manifestWithoutSelfHash,
    manifestSha256,
  };

  await writeAtomicFile(
    manifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
    options.allowedRootDir,
  );

  logger.log("info", "lora_forge.dataset_built", {
    dataset_id: datasetId,
    format: options.format,
    train_count: trainRecords.length,
    eval_count: evalRecords.length,
    duplicates_removed: duplicatesRemoved,
    total_redactions: totalRedactions,
  });

  return {
    manifest,
    trainRecords,
    evalRecords,
  };
}
