import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { isNodeError, isRecord } from "@linger/service-kit";
import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import {
  extractJsonObject,
  throwIfAborted,
  type LocalLlmCaller,
  type LocalLlmMessage,
} from "./types.js";

export type SelfRefineDocumentKind = "wiki" | "draft_note";
export type ContradictionSeverity = "low" | "medium" | "high";
export type SelfRefineProposalStatus = "pending" | "accepted" | "dismissed";

export interface SelfRefineDocument {
  readonly id: string;
  readonly kind: SelfRefineDocumentKind;
  readonly title: string;
  readonly content: string;
  readonly existingLinks: readonly string[];
  readonly updatedAt: string;
}

export interface SelfRefineContradiction {
  readonly id: string;
  readonly claim: string;
  readonly conflictingSourceId?: string;
  readonly conflictingExcerpt: string;
  readonly explanation: string;
  readonly severity: ContradictionSeverity;
}

export interface SelfRefineMissingLink {
  readonly anchorText: string;
  readonly targetDocumentId: string;
  readonly targetTitle: string;
  readonly rationale: string;
}

export interface SelfRefineRewriteVariant {
  readonly id: string;
  readonly label: string;
  readonly summary: string;
  readonly rewrittenContent: string;
}

export interface SelfRefineProposal {
  readonly proposalId: string;
  readonly documentId: string;
  readonly documentKind: SelfRefineDocumentKind;
  readonly documentTitle: string;
  readonly originalContent: string;
  readonly modelId: string;
  readonly contradictions: readonly SelfRefineContradiction[];
  readonly missingLinks: readonly SelfRefineMissingLink[];
  /** At most 3 alternative rewrite variants for human review. */
  readonly variants: readonly SelfRefineRewriteVariant[];
  readonly status: SelfRefineProposalStatus;
  readonly createdAt: string;
  readonly decidedAt?: string;
  readonly acceptedVariantId?: string;
  readonly dismissReason?: string;
}

export interface SelfRefineReviewPassOptions {
  readonly documents: readonly SelfRefineDocument[];
  readonly modelId: string;
  readonly maxTokensPerDocument?: number;
  readonly maxDocumentsPerPass?: number;
  readonly signal?: AbortSignal;
}

export interface SelfRefineReviewPassSummary {
  readonly reviewedCount: number;
  readonly proposalsCreated: readonly SelfRefineProposal[];
  readonly skippedCount: number;
}

export interface SelfRefineRunnerOptions {
  readonly llmCaller: LocalLlmCaller;
  readonly queuePath?: string;
  readonly logger?: JsonLogger;
  readonly now?: () => Date;
  readonly createId?: () => string;
}

export interface SelfRefineSchedulerOptions {
  readonly runner: SelfRefineRunner;
  readonly modelId: string;
  readonly loadDocuments: () => Promise<readonly SelfRefineDocument[]>;
  readonly isHostIdle: () => boolean | Promise<boolean>;
  readonly intervalMs: number;
  readonly logger?: JsonLogger;
}

interface PersistedQueueDocument {
  readonly version: 1;
  readonly proposals: readonly SelfRefineProposal[];
}

const MAX_REWRITE_VARIANTS = 3;
const DEFAULT_MAX_TOKENS_PER_DOC = 1024;
const DEFAULT_MAX_DOCS_PER_PASS = 12;

function isSeverity(value: unknown): value is ContradictionSeverity {
  return value === "low" || value === "medium" || value === "high";
}

function isDocumentKind(value: unknown): value is SelfRefineDocumentKind {
  return value === "wiki" || value === "draft_note";
}

function isProposalStatus(value: unknown): value is SelfRefineProposalStatus {
  return value === "pending" || value === "accepted" || value === "dismissed";
}

function buildSelfRefineMessages(
  target: SelfRefineDocument,
  corpus: readonly SelfRefineDocument[],
): readonly LocalLlmMessage[] {
  const peerCatalog = corpus
    .filter((doc) => doc.id !== target.id)
    .slice(0, 20)
    .map(
      (doc) =>
        `- id="${doc.id}" kind="${doc.kind}" title="${doc.title}" excerpt="${doc.content.slice(0, 240).replaceAll(/\s+/gu, " ")}"`,
    )
    .join("\n");

  return [
    {
      role: "system",
      content:
        "You are an offline personal knowledge editor performing a nightly review pass. Inspect the target document against the peer catalog for factual contradictions, missing internal links, and propose up to 3 alternative rewrite variants. Return strict JSON with keys: contradictions (Array<{ claim, conflictingSourceId?, conflictingExcerpt, explanation, severity: 'low'|'medium'|'high' }>), missingLinks (Array<{ anchorText, targetDocumentId, targetTitle, rationale }>), variants (Array<{ id, label, summary, rewrittenContent }>, max 3). Never fabricate links to non-existent document IDs.",
    },
    {
      role: "user",
      content: [
        `Target Document ID: ${target.id}`,
        `Kind: ${target.kind}`,
        `Title: ${target.title}`,
        `Existing Links: ${target.existingLinks.length > 0 ? target.existingLinks.join(", ") : "(none)"}`,
        `Content:\n${target.content}`,
        peerCatalog.length > 0
          ? `Peer Knowledge Catalog:\n${peerCatalog}`
          : "Peer Knowledge Catalog: (none)",
        "Return the review JSON object now.",
      ].join("\n\n"),
    },
  ];
}

function parseReviewPayload(
  rawContent: string,
  validPeerIds: ReadonlySet<string>,
  createId: () => string,
): {
  readonly contradictions: readonly SelfRefineContradiction[];
  readonly missingLinks: readonly SelfRefineMissingLink[];
  readonly variants: readonly SelfRefineRewriteVariant[];
} {
  const parsed = extractJsonObject(rawContent);
  if (!parsed) {
    return { contradictions: [], missingLinks: [], variants: [] };
  }

  const contradictions: SelfRefineContradiction[] = [];
  if (Array.isArray(parsed.contradictions)) {
    for (const item of parsed.contradictions) {
      if (!isRecord(item)) continue;
      const claim = typeof item.claim === "string" ? item.claim.trim() : "";
      const explanation =
        typeof item.explanation === "string" ? item.explanation.trim() : "";
      const conflictingExcerpt =
        typeof item.conflictingExcerpt === "string"
          ? item.conflictingExcerpt.trim()
          : "";
      if (claim.length === 0 || explanation.length === 0) continue;
      const conflictingSourceId =
        typeof item.conflictingSourceId === "string" &&
        item.conflictingSourceId.trim().length > 0
          ? item.conflictingSourceId.trim()
          : undefined;
      contradictions.push({
        id:
          typeof item.id === "string" && item.id.trim().length > 0
            ? item.id.trim()
            : createId(),
        claim,
        ...(conflictingSourceId ? { conflictingSourceId } : {}),
        conflictingExcerpt,
        explanation,
        severity: isSeverity(item.severity) ? item.severity : "medium",
      });
    }
  }

  const missingLinks: SelfRefineMissingLink[] = [];
  if (Array.isArray(parsed.missingLinks)) {
    for (const item of parsed.missingLinks) {
      if (!isRecord(item)) continue;
      const anchorText =
        typeof item.anchorText === "string" ? item.anchorText.trim() : "";
      const targetDocumentId =
        typeof item.targetDocumentId === "string"
          ? item.targetDocumentId.trim()
          : "";
      const targetTitle =
        typeof item.targetTitle === "string" ? item.targetTitle.trim() : "";
      const rationale =
        typeof item.rationale === "string" ? item.rationale.trim() : "";
      if (
        anchorText.length === 0 ||
        targetDocumentId.length === 0 ||
        !validPeerIds.has(targetDocumentId)
      ) {
        continue;
      }
      missingLinks.push({
        anchorText,
        targetDocumentId,
        targetTitle: targetTitle || targetDocumentId,
        rationale,
      });
    }
  }

  const variants: SelfRefineRewriteVariant[] = [];
  if (Array.isArray(parsed.variants)) {
    for (const item of parsed.variants) {
      if (variants.length >= MAX_REWRITE_VARIANTS) break;
      if (!isRecord(item)) continue;
      const label = typeof item.label === "string" ? item.label.trim() : "";
      const summary =
        typeof item.summary === "string" ? item.summary.trim() : "";
      const rewrittenContent =
        typeof item.rewrittenContent === "string"
          ? item.rewrittenContent.trim()
          : "";
      if (label.length === 0 || rewrittenContent.length === 0) continue;
      const id =
        typeof item.id === "string" && item.id.trim().length > 0
          ? item.id.trim()
          : `variant_${String(variants.length + 1)}`;
      variants.push({ id, label, summary, rewrittenContent });
    }
  }

  return { contradictions, missingLinks, variants };
}

function parsePersistedProposal(raw: unknown): SelfRefineProposal | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.proposalId !== "string" ||
    typeof raw.documentId !== "string" ||
    !isDocumentKind(raw.documentKind) ||
    typeof raw.documentTitle !== "string" ||
    typeof raw.originalContent !== "string" ||
    typeof raw.modelId !== "string" ||
    !isProposalStatus(raw.status) ||
    typeof raw.createdAt !== "string" ||
    !Array.isArray(raw.contradictions) ||
    !Array.isArray(raw.missingLinks) ||
    !Array.isArray(raw.variants)
  ) {
    return null;
  }

  const contradictions: SelfRefineContradiction[] = [];
  for (const item of raw.contradictions) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.claim !== "string" ||
      typeof item.conflictingExcerpt !== "string" ||
      typeof item.explanation !== "string" ||
      !isSeverity(item.severity)
    ) {
      continue;
    }
    contradictions.push({
      id: item.id,
      claim: item.claim,
      ...(typeof item.conflictingSourceId === "string"
        ? { conflictingSourceId: item.conflictingSourceId }
        : {}),
      conflictingExcerpt: item.conflictingExcerpt,
      explanation: item.explanation,
      severity: item.severity,
    });
  }

  const missingLinks: SelfRefineMissingLink[] = [];
  for (const item of raw.missingLinks) {
    if (
      !isRecord(item) ||
      typeof item.anchorText !== "string" ||
      typeof item.targetDocumentId !== "string" ||
      typeof item.targetTitle !== "string" ||
      typeof item.rationale !== "string"
    ) {
      continue;
    }
    missingLinks.push({
      anchorText: item.anchorText,
      targetDocumentId: item.targetDocumentId,
      targetTitle: item.targetTitle,
      rationale: item.rationale,
    });
  }

  const variants: SelfRefineRewriteVariant[] = [];
  for (const item of raw.variants) {
    if (variants.length >= MAX_REWRITE_VARIANTS) break;
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.label !== "string" ||
      typeof item.summary !== "string" ||
      typeof item.rewrittenContent !== "string"
    ) {
      continue;
    }
    variants.push({
      id: item.id,
      label: item.label,
      summary: item.summary,
      rewrittenContent: item.rewrittenContent,
    });
  }

  return {
    proposalId: raw.proposalId,
    documentId: raw.documentId,
    documentKind: raw.documentKind,
    documentTitle: raw.documentTitle,
    originalContent: raw.originalContent,
    modelId: raw.modelId,
    contradictions,
    missingLinks,
    variants,
    status: raw.status,
    createdAt: raw.createdAt,
    ...(typeof raw.decidedAt === "string" ? { decidedAt: raw.decidedAt } : {}),
    ...(typeof raw.acceptedVariantId === "string"
      ? { acceptedVariantId: raw.acceptedVariantId }
      : {}),
    ...(typeof raw.dismissReason === "string"
      ? { dismissReason: raw.dismissReason }
      : {}),
  };
}

/**
 * Runs idle-time local-model review passes over Wiki pages and draft notes,
 * queuing contradictions, missing links, and up to 3 rewrite variants for
 * explicit human approval (never auto-overwriting user notes).
 */
export class SelfRefineRunner {
  readonly #llmCaller: LocalLlmCaller;
  readonly #queuePath: string | undefined;
  readonly #logger: JsonLogger;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #proposals: SelfRefineProposal[] = [];
  #loaded = false;

  constructor(options: SelfRefineRunnerOptions) {
    this.#llmCaller = options.llmCaller;
    this.#queuePath = options.queuePath;
    this.#logger =
      options.logger ??
      createJsonLogger({ service: "node-services" }).child({
        role: "local-arena",
        component: "self-refine",
      });
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
  }

  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    if (!this.#queuePath) return;

    let raw: string;
    try {
      raw = await fs.readFile(this.#queuePath, "utf8");
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return;
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.proposals)) {
      throw new Error(`Malformed self-refine queue at ${this.#queuePath}`);
    }
    this.#proposals.length = 0;
    for (const item of parsed.proposals) {
      const proposal = parsePersistedProposal(item);
      if (proposal) this.#proposals.push(proposal);
    }
  }

  async #persist(): Promise<void> {
    if (!this.#queuePath) return;
    await fs.mkdir(path.dirname(this.#queuePath), { recursive: true });
    const payload: PersistedQueueDocument = {
      version: 1,
      proposals: this.#proposals,
    };
    const tempPath = `${this.#queuePath}.${this.#createId()}.tmp`;
    await fs.writeFile(
      tempPath,
      `${JSON.stringify(payload, null, 2)}\n`,
      "utf8",
    );
    await fs.rename(tempPath, this.#queuePath);
  }

  /**
   * Reviews documents sequentially so background self-refine never crowds local
   * inference slots, queuing proposals without mutating user documents.
   */
  async runReviewPass(
    options: SelfRefineReviewPassOptions,
  ): Promise<SelfRefineReviewPassSummary> {
    await this.load();
    throwIfAborted(options.signal);

    const modelId = options.modelId.trim();
    if (modelId.length === 0) {
      throw new Error("Self-refine review pass requires a non-empty modelId");
    }

    const maxDocs = Math.max(
      1,
      Math.trunc(options.maxDocumentsPerPass ?? DEFAULT_MAX_DOCS_PER_PASS),
    );
    const maxTokens = Math.max(
      128,
      Math.trunc(options.maxTokensPerDocument ?? DEFAULT_MAX_TOKENS_PER_DOC),
    );
    const candidates = options.documents.slice(0, maxDocs);
    const allIds = new Set(options.documents.map((doc) => doc.id));

    const created: SelfRefineProposal[] = [];
    let skippedCount = 0;

    for (const document of candidates) {
      throwIfAborted(options.signal);
      if (document.content.trim().length === 0) {
        skippedCount += 1;
        continue;
      }

      const peerIds = new Set(allIds);
      peerIds.delete(document.id);

      const response = await this.#llmCaller(
        {
          modelId,
          messages: buildSelfRefineMessages(document, options.documents),
          maxTokens,
          temperature: 0.25,
          responseFormat: "json_object",
        },
        options.signal,
      );

      const findings = parseReviewPayload(
        response.content,
        peerIds,
        this.#createId,
      );
      if (
        findings.contradictions.length === 0 &&
        findings.missingLinks.length === 0 &&
        findings.variants.length === 0
      ) {
        skippedCount += 1;
        continue;
      }

      const proposal: SelfRefineProposal = {
        proposalId: this.#createId(),
        documentId: document.id,
        documentKind: document.kind,
        documentTitle: document.title,
        originalContent: document.content,
        modelId: response.modelId,
        contradictions: findings.contradictions,
        missingLinks: findings.missingLinks,
        variants: findings.variants.slice(0, MAX_REWRITE_VARIANTS),
        status: "pending",
        createdAt: this.#now().toISOString(),
      };
      this.#proposals.push(proposal);
      created.push(proposal);
    }

    if (created.length > 0) {
      await this.#persist();
    }

    this.#logger.log("info", "local_arena.self_refine_pass_completed", {
      reviewed_count: candidates.length,
      proposals_created: created.length,
      skipped_count: skippedCount,
    });

    return {
      reviewedCount: candidates.length,
      proposalsCreated: created,
      skippedCount,
    };
  }

  async listProposals(
    status?: SelfRefineProposalStatus,
  ): Promise<readonly SelfRefineProposal[]> {
    await this.load();
    return status
      ? this.#proposals.filter((item) => item.status === status)
      : [...this.#proposals];
  }

  /**
   * Explicitly approves one rewrite variant and invokes `applyRewrite` only on
   * direct user acceptance so notes are never overwritten automatically.
   */
  async acceptProposal(
    proposalId: string,
    variantId: string,
    applyRewrite?: (params: {
      readonly documentId: string;
      readonly documentKind: SelfRefineDocumentKind;
      readonly rewrittenContent: string;
      readonly variant: SelfRefineRewriteVariant;
    }) => Promise<void> | void,
  ): Promise<SelfRefineProposal> {
    await this.load();
    const index = this.#proposals.findIndex(
      (item) => item.proposalId === proposalId,
    );
    const existing = index >= 0 ? this.#proposals[index] : undefined;
    if (!existing) {
      throw new Error(`Self-refine proposal "${proposalId}" was not found`);
    }
    if (existing.status !== "pending") {
      throw new Error(
        `Self-refine proposal "${proposalId}" is already ${existing.status}`,
      );
    }
    const variant = existing.variants.find((v) => v.id === variantId);
    if (!variant) {
      throw new Error(
        `Rewrite variant "${variantId}" was not found on proposal "${proposalId}"`,
      );
    }

    if (applyRewrite) {
      await applyRewrite({
        documentId: existing.documentId,
        documentKind: existing.documentKind,
        rewrittenContent: variant.rewrittenContent,
        variant,
      });
    }

    const updated: SelfRefineProposal = {
      ...existing,
      status: "accepted",
      acceptedVariantId: variant.id,
      decidedAt: this.#now().toISOString(),
    };
    this.#proposals[index] = updated;
    await this.#persist();

    this.#logger.log("info", "local_arena.self_refine_accepted", {
      proposal_id: proposalId,
      document_id: existing.documentId,
      variant_id: variant.id,
    });
    return updated;
  }

  /** Dismisses a queued proposal without modifying the underlying note. */
  async dismissProposal(
    proposalId: string,
    reason?: string,
  ): Promise<SelfRefineProposal> {
    await this.load();
    const index = this.#proposals.findIndex(
      (item) => item.proposalId === proposalId,
    );
    const existing = index >= 0 ? this.#proposals[index] : undefined;
    if (!existing) {
      throw new Error(`Self-refine proposal "${proposalId}" was not found`);
    }
    if (existing.status !== "pending") {
      throw new Error(
        `Self-refine proposal "${proposalId}" is already ${existing.status}`,
      );
    }

    const updated: SelfRefineProposal = {
      ...existing,
      status: "dismissed",
      decidedAt: this.#now().toISOString(),
      ...(reason?.trim() ? { dismissReason: reason.trim() } : {}),
    };
    this.#proposals[index] = updated;
    await this.#persist();

    this.#logger.log("info", "local_arena.self_refine_dismissed", {
      proposal_id: proposalId,
      document_id: existing.documentId,
    });
    return updated;
  }
}

/**
 * Coordinates periodic idle-time Self-Refine passes without overlapping runs.
 */
export class SelfRefineScheduler {
  readonly #runner: SelfRefineRunner;
  readonly #modelId: string;
  readonly #loadDocuments: () => Promise<readonly SelfRefineDocument[]>;
  readonly #isHostIdle: () => boolean | Promise<boolean>;
  readonly #intervalMs: number;
  readonly #logger: JsonLogger;
  #timer: ReturnType<typeof setInterval> | undefined;
  #inFlight: AbortController | undefined;

  constructor(options: SelfRefineSchedulerOptions) {
    this.#runner = options.runner;
    this.#modelId = options.modelId;
    this.#loadDocuments = options.loadDocuments;
    this.#isHostIdle = options.isHostIdle;
    this.#intervalMs = Math.max(1_000, Math.trunc(options.intervalMs));
    this.#logger =
      options.logger ??
      createJsonLogger({ service: "node-services" }).child({
        role: "local-arena",
        component: "self-refine-scheduler",
      });
  }

  /** Runs one review pass only when the host is idle and no pass is in flight. */
  async runTick(): Promise<SelfRefineReviewPassSummary | null> {
    if (this.#inFlight) return null;
    const idle = await this.#isHostIdle();
    if (!idle) {
      this.#logger.log("debug", "local_arena.self_refine_skipped_busy");
      return null;
    }

    const controller = new AbortController();
    this.#inFlight = controller;
    try {
      const documents = await this.#loadDocuments();
      return await this.#runner.runReviewPass({
        documents,
        modelId: this.#modelId,
        signal: controller.signal,
      });
    } finally {
      if (this.#inFlight === controller) {
        this.#inFlight = undefined;
      }
    }
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      void this.runTick().catch((error: unknown) => {
        this.#logger.log("warn", "local_arena.self_refine_tick_failed", {
          error,
        });
      });
    }, this.#intervalMs);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    if (this.#inFlight) {
      this.#inFlight.abort(new Error("Self-refine scheduler stopped"));
      this.#inFlight = undefined;
    }
  }
}
