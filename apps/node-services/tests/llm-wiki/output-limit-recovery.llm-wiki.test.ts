import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { JsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentWikiBackend } from "../../src/llm-wiki/agent-wiki-backend.js";
import type { WikiInput } from "../../src/llm-wiki/backend.js";
import { setWikiLogger, wikiLogger } from "../../src/llm-wiki/log.js";
import { PERSONAL_WIKI_NODE_TYPES } from "../../src/llm-wiki/personal-wiki-node-types.js";
import { rawSourceReference } from "../../src/llm-wiki/personal-wiki-policy.js";
import {
  BASE_BATCH_PAGE_OUTPUT_CAP_CHARS,
  computeBatchOutputCapChars,
  escalatedOutputCapChars,
  HARD_BATCH_STEP_OUTPUT_CAP_CHARS,
  HARD_SINGLE_PAGE_OUTPUT_CAP_CHARS,
  isBlankRunawayOutput,
  MAX_BATCH_PAGE_OUTPUT_CAP_CHARS,
} from "../../src/llm-wiki/wiki-output-budget.js";
import {
  renderWikiPage,
  wikiPageFromStrictPayload,
} from "../../src/llm-wiki/wiki-page-template.js";
import { renderSessionSource } from "../../src/llm-wiki/wiki-session-source.js";
import {
  ModelCallError,
  type ModelChainCallRequest,
} from "../../src/runtime-model-call.js";
import { stubModelCall } from "../model-call-stub.js";

const temporaryDirectories: string[] = [];
const generator = { tenantId: "tenant_1", agentActorId: "another_me_1" };

/** Escaped CJK sentence fragment so tests cover UTF-8 multi-byte text while
 * keeping source files strictly ASCII per repository lint rules. */
const CJK_PHRASE =
  "\u6027\u80fd\u4e0e\u7a33\u5b9a\u6027\u4f18\u5316\u65b9\u6848\u4e0e\u56de\u5f52\u9a8c\u8bc1\u8bb0\u5f55";
const CJK_PROJECT_TITLE =
  "LingerX \u6027\u80fd\u4e0e\u7a33\u5b9a\u6027\u4e13\u9879";

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporary(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "wiki-output-limit-"));
  temporaryDirectories.push(directory);
  return directory;
}

interface CapturedLogEntry {
  readonly level: string;
  readonly event: string;
  readonly fields: Record<string, unknown>;
}

function captureWikiLogs(): {
  readonly entries: CapturedLogEntry[];
  restore(): void;
} {
  const previous = wikiLogger();
  const entries: CapturedLogEntry[] = [];
  const mockLogger: JsonLogger = {
    log(level, event, fields = {}) {
      entries.push({ level, event, fields });
    },
    child() {
      return mockLogger;
    },
  };
  setWikiLogger(mockLogger);
  return {
    entries,
    restore() {
      setWikiLogger(previous);
    },
  };
}

async function documentInput(
  inputsDirectory: string,
  id: string,
  title: string,
  body: string,
): Promise<{ readonly input: WikiInput; readonly ref: string }> {
  const sourceUrl = `document://${id}/versions/v1`;
  const ref = rawSourceReference(sourceUrl);
  await mkdir(join(inputsDirectory, id), { recursive: true });
  await writeFile(join(inputsDirectory, id, "document.md"), body);
  return {
    ref,
    input: {
      assetKey: `${id}_v1`,
      contentPath: `${id}/document.md`,
      contentSha256: "a".repeat(64),
      sourceUrl,
      title,
    },
  };
}

function buildLongExistingProjectPage(
  priorRef: string,
  priorResource: string,
  canaryText?: string,
): string {
  const project = PERSONAL_WIKI_NODE_TYPES.get("project")!;
  const itemText = (prefix: string, index: number) =>
    `${prefix} ${index}: ${CJK_PHRASE.repeat(22)}${canaryText ? ` ${canaryText}` : ""} [[source:${priorRef}]]`;
  return renderWikiPage(
    "projects/lingerx-performance-stability.md",
    wikiPageFromStrictPayload(project, {
      language: "zh-CN",
      title: CJK_PROJECT_TITLE,
      description: `${CJK_PHRASE} overview.`,
      fields: {
        project_name: CJK_PROJECT_TITLE,
        project_slug: "lingerx-performance-stability",
        aliases: ["Performance Stability"],
      },
      sections: {
        "Project Summary": {
          text: `${CJK_PHRASE.repeat(120)}${canaryText ? ` ${canaryText}` : ""} [[source:${priorRef}]]`,
          reason: "Initial baseline summary.",
        },
        "Project Directions": {
          reason: "Initial baseline directions.",
          removed_refs: [],
          directions: Array.from({ length: 4 }, (_, index) => ({
            goal: `${CJK_PHRASE} goal ${index + 1}`,
            owner: `Owner ${index + 1}`,
            outcome: `${CJK_PHRASE} outcome ${index + 1}`,
            last_updated: "2026-12-20",
            name: `Workstream ${index + 1}`,
            current_state: `${CJK_PHRASE.repeat(24)} [[source:${priorRef}]]`,
            source_refs: [priorRef],
          })),
        },
        Related: Array.from({ length: 20 }, (_, index) => ({
          text: itemText("Related", index + 1),
        })),
        "Open Items": Array.from({ length: 20 }, (_, index) => ({
          text: itemText("Open", index + 1),
        })),
        "Closed Items": Array.from({ length: 20 }, (_, index) => ({
          text: itemText("Closed", index + 1),
        })),
      },
      source_refs: [priorRef],
      relations: [],
    }),
    new Map([[priorRef, priorResource]]),
    undefined,
    new Date("2026-12-20T00:00:00.000Z"),
    "zh-CN",
  );
}

function buildLargeProjectUpdatePayload(
  priorRef: string,
  newRef: string,
  options: {
    readonly placeholderIssue?: boolean;
  } = {},
): Record<string, unknown> {
  const issueSuffix = options.placeholderIssue ? " <placeholder>" : "";
  // Every entry stays within the 500-char entryLimit while the full 60-item +
  // summary + directions structured JSON reaches ~45k-50k chars.
  const makeEntry = (prefix: string, index: number) =>
    `${prefix} ${index}: ${CJK_PHRASE.repeat(24)} [[source:${priorRef}]] [[source:${newRef}]]`;
  return {
    language: "zh-CN",
    title: CJK_PROJECT_TITLE,
    description: `${CJK_PHRASE} updated.`,
    fields: {
      project_name: CJK_PROJECT_TITLE,
      project_slug: "lingerx-performance-stability",
      aliases: ["Performance Stability"],
    },
    sections: {
      "Project Summary": {
        text: `${CJK_PHRASE.repeat(140)}${issueSuffix} [[source:${priorRef}]] [[source:${newRef}]]`,
        reason: "Merged latest stability findings across all workstreams.",
      },
      "Project Directions": {
        reason: "Updated all four active stability workstreams.",
        removed_refs: [],
        directions: Array.from({ length: 4 }, (_, index) => ({
          goal: `${CJK_PHRASE.repeat(3)} goal ${index + 1}`,
          owner: `Owner ${index + 1}`,
          outcome: `${CJK_PHRASE.repeat(3)} outcome ${index + 1}`,
          last_updated: "2026-12-26",
          name: `Workstream ${index + 1}`,
          current_state: `${CJK_PHRASE.repeat(26)} [[source:${priorRef}]] [[source:${newRef}]]`,
          source_refs: [priorRef, newRef],
        })),
      },
      Related: Array.from({ length: 20 }, (_, index) => ({
        id: `i${index + 1}`,
        text: makeEntry("Related", index + 1),
      })),
      "Open Items": Array.from({ length: 20 }, (_, index) => ({
        id: `i${index + 21}`,
        text: makeEntry("Open", index + 1),
      })),
      "Closed Items": [
        ...Array.from({ length: 18 }, (_, index) => ({
          id: `i${index + 41}`,
          text: makeEntry("Closed", index + 1),
        })),
        {
          merge: ["i59", "i60"],
          text: `Merged milestone summary: ${CJK_PHRASE.repeat(22)} [[source:${priorRef}]] [[source:${newRef}]]`,
        },
        {
          text: `2026-12-26: Verified stability patch ${CJK_PHRASE.repeat(22)} [[source:${newRef}]]`,
        },
      ],
    },
    source_refs: [priorRef, newRef],
    relations: [],
  };
}

function buildCompactTopicPayload(
  title: string,
  ref: string,
  extraProse = "",
): Record<string, unknown> {
  return {
    language: "en",
    title,
    description: `${title} summary.`,
    fields: { topic_name: title, aliases: [] },
    sections: {
      Overview: {
        text: `${title} overview.${extraProse} [[source:${ref}]]`,
        reason: "Initial synthesis.",
      },
      "Current Understanding": {
        text: `${title} durable understanding. [[source:${ref}]]`,
        reason: "Initial synthesis.",
      },
      Related: [],
    },
    source_refs: [ref],
    relations: [],
  };
}

describe("wiki-output-budget invariants", () => {
  it("keeps 36,000 floor on tiny new pages, scales for long multi-byte pages, and enforces hard anti-runaway ceilings", () => {
    const tiny = computeBatchOutputCapChars({
      pages: [{ currentText: "", issueText: "" }],
      evidenceText: "Short note.",
    });
    expect(tiny).toBe(BASE_BATCH_PAGE_OUTPUT_CAP_CHARS);

    const longCjkExisting = CJK_PHRASE.repeat(800); // 14,400 chars, 43,200 UTF-8 bytes
    const longCjkEvidence = CJK_PHRASE.repeat(500); // 9,000 chars, 27,000 UTF-8 bytes
    const longWriteCap = computeBatchOutputCapChars({
      pages: [{ currentText: longCjkExisting, issueText: "" }],
      evidenceText: longCjkEvidence,
    });
    expect(longWriteCap).toBeGreaterThanOrEqual(60_000);
    expect(longWriteCap).toBeLessThanOrEqual(MAX_BATCH_PAGE_OUTPUT_CAP_CHARS);

    const mediumCjkExisting = CJK_PHRASE.repeat(400); // 7,200 chars, 21,600 UTF-8 bytes
    const writeCap = computeBatchOutputCapChars({
      pages: [{ currentText: mediumCjkExisting, issueText: "" }],
      evidenceText: "Compact evidence",
    });
    const fixCap = computeBatchOutputCapChars({
      pages: [
        {
          currentText: mediumCjkExisting,
          issueText: "- broken_internal_link: fix link",
        },
      ],
      evidenceText: "Compact evidence",
    });
    expect(fixCap).toBeGreaterThan(writeCap);

    // Extreme single page must still be bounded by MAX_BATCH_PAGE_OUTPUT_CAP_CHARS
    // normally and HARD_SINGLE_PAGE_OUTPUT_CAP_CHARS even when escalated.
    const hugeText = CJK_PHRASE.repeat(10_000);
    expect(
      computeBatchOutputCapChars({
        pages: [{ currentText: hugeText, issueText: hugeText }],
        evidenceText: hugeText,
      }),
    ).toBe(MAX_BATCH_PAGE_OUTPUT_CAP_CHARS);
    expect(
      computeBatchOutputCapChars({
        pages: [{ currentText: hugeText, issueText: hugeText }],
        evidenceText: hugeText,
        minOutputCapChars: 500_000,
      }),
    ).toBe(HARD_SINGLE_PAGE_OUTPUT_CAP_CHARS);

    // Multi-page batches stay strictly capped by HARD_BATCH_STEP_OUTPUT_CAP_CHARS.
    expect(
      computeBatchOutputCapChars({
        pages: [
          { currentText: hugeText, issueText: "" },
          { currentText: hugeText, issueText: "" },
          { currentText: hugeText, issueText: "" },
        ],
        evidenceText: hugeText,
      }),
    ).toBe(HARD_BATCH_STEP_OUTPUT_CAP_CHARS);

    // Blank runaway never receives a higher cap on recovery.
    expect(isBlankRunawayOutput('{"actions":[' + " ".repeat(128))).toBe(true);
    expect(isBlankRunawayOutput('{"actions":[{"tool":"propose"}')).toBe(false);
    expect(
      escalatedOutputCapChars(48_000, HARD_SINGLE_PAGE_OUTPUT_CAP_CHARS, true),
    ).toBe(48_000);
    expect(
      escalatedOutputCapChars(48_000, HARD_SINGLE_PAGE_OUTPUT_CAP_CHARS, false),
    ).toBe(72_000);
    expect(
      escalatedOutputCapChars(
        110_000,
        HARD_SINGLE_PAGE_OUTPUT_CAP_CHARS,
        false,
      ),
    ).toBe(HARD_SINGLE_PAGE_OUTPUT_CAP_CHARS);
  });
});

describe("AgentWikiBackend long-page output limit and recovery", () => {
  it("handles 40k-55k char structured JSON output for a long CJK project page on both write and fix passes without 36,000 truncation", async () => {
    const root = await temporary();
    const inputsDirectory = join(root, "inputs");
    const existingDirectory = join(root, "existing");
    const outputDirectory = join(root, "output");

    const priorResource = "teamhub://documents/doc_prior/versions/v0";
    const priorRef = rawSourceReference(priorResource);
    const existingPage = buildLongExistingProjectPage(priorRef, priorResource);
    await mkdir(join(existingDirectory, "projects"), { recursive: true });
    await writeFile(join(existingDirectory, "index.md"), "# Files\n");
    await writeFile(
      join(existingDirectory, "projects/lingerx-performance-stability.md"),
      existingPage,
    );

    const { input, ref: newRef } = await documentInput(
      inputsDirectory,
      "doc_new",
      "Stability report",
      `${CJK_PHRASE.repeat(300)}`,
    );

    const seenCalls: Array<{
      readonly step: string;
      readonly maxOutputChars: number | undefined;
      readonly serializedChars: number;
    }> = [];
    let batchWriteCount = 0;

    const call = vi.fn(async (request: ModelChainCallRequest) => {
      if (request.step.startsWith("route:")) {
        return {
          model: "gemini-helium",
          output: {
            actions: [
              {
                tool: "add_todo",
                arguments: {
                  type: "project",
                  page: "projects/lingerx-performance-stability.md",
                  name: CJK_PROJECT_TITLE,
                  slug: null,
                  refs: [newRef],
                  note: "Update stability findings.",
                },
              },
              { tool: "finish", summary: "routed" },
            ],
          },
        };
      }
      const isFix = request.step.startsWith("fix:");
      if (!isFix) batchWriteCount += 1;
      // Inject a placeholder marker on the initial write so #finish() also
      // exercises a real 1-page fix pass returning a >40k char JSON payload.
      const payload = buildLargeProjectUpdatePayload(priorRef, newRef, {
        placeholderIssue: !isFix && batchWriteCount === 1,
      });
      const actionsEnvelope = {
        actions: [
          {
            tool: "propose",
            object: "wiki.project",
            target: "projects/lingerx-performance-stability.md",
            payload,
          },
          { tool: "finish", summary: "updated" },
        ],
      };
      // Pretty-printed structured output reaches ~44k-50k chars (reproducing the
      // 39k-44k+ char production payload that used to fail at 36,000).
      const serialized = JSON.stringify(actionsEnvelope, null, 2);
      seenCalls.push({
        step: request.step,
        maxOutputChars: request.maxOutputChars,
        serializedChars: serialized.length,
      });
      if (
        request.maxOutputChars !== undefined &&
        serialized.length > request.maxOutputChars
      ) {
        throw new ModelCallError(
          "output_limited",
          "Antigravity background reply exceeds output limit",
          { output: serialized.slice(0, request.maxOutputChars) },
        );
      }
      return { model: "gemini-helium", output: actionsEnvelope };
    });

    const modelCall = stubModelCall({
      chain: (_spec, body) =>
        body({
          signal: new AbortController().signal,
          call,
          text: () => Promise.reject(new Error("unused")),
          workspace: () => Promise.reject(new Error("unused")),
        }),
    });

    const backend = new AgentWikiBackend({ modelCall: () => modelCall });
    const result = await backend.generate({
      mode: "update",
      generator,
      outputLanguage: "zh-CN",
      inputsDirectory,
      existingOutputDirectory: existingDirectory,
      outputDirectory,
      changes: { added: [input], modified: [], removed: [] },
    });

    expect(result.unsettled).toEqual([]);
    expect(result.deferred).toEqual([]);

    const writeCall = seenCalls.find((entry) =>
      entry.step.startsWith("batch:"),
    )!;
    const fixCall = seenCalls.find((entry) => entry.step.startsWith("fix:"))!;
    expect(writeCall.serializedChars).toBeGreaterThan(40_000);
    expect(writeCall.serializedChars).toBeLessThan(60_000);
    expect(writeCall.maxOutputChars).toBeGreaterThan(writeCall.serializedChars);
    expect(writeCall.maxOutputChars).toBeLessThanOrEqual(
      MAX_BATCH_PAGE_OUTPUT_CAP_CHARS,
    );
    expect(fixCall.serializedChars).toBeGreaterThan(40_000);
    expect(fixCall.maxOutputChars).toBeGreaterThan(fixCall.serializedChars);
    expect(fixCall.maxOutputChars).toBeLessThanOrEqual(
      MAX_BATCH_PAGE_OUTPUT_CAP_CHARS,
    );

    const finalPage = await readFile(
      join(outputDirectory, "projects/lingerx-performance-stability.md"),
      "utf8",
    );
    expect(finalPage).toContain("teamhub://documents/doc_new/versions/v1");
    expect(finalPage).not.toContain("<placeholder>");
  });

  it("still enforces the hard single-page anti-runaway ceiling when a reply exceeds 128,000 chars", async () => {
    const root = await temporary();
    const inputsDirectory = join(root, "inputs");
    const existingDirectory = join(root, "existing");
    const outputDirectory = join(root, "output");

    const priorResource = "teamhub://documents/doc_prior/versions/v0";
    const priorRef = rawSourceReference(priorResource);
    await mkdir(join(existingDirectory, "projects"), { recursive: true });
    await writeFile(join(existingDirectory, "index.md"), "# Files\n");
    await writeFile(
      join(existingDirectory, "projects/lingerx-performance-stability.md"),
      buildLongExistingProjectPage(priorRef, priorResource),
    );
    const { input, ref: newRef } = await documentInput(
      inputsDirectory,
      "doc_runaway",
      "Huge doc",
      CJK_PHRASE.repeat(200),
    );

    const caps: number[] = [];
    const call = vi.fn(async (request: ModelChainCallRequest) => {
      if (request.step.startsWith("route:")) {
        return {
          model: "gemini-helium",
          output: {
            actions: [
              {
                tool: "add_todo",
                arguments: {
                  type: "project",
                  page: "projects/lingerx-performance-stability.md",
                  name: CJK_PROJECT_TITLE,
                  slug: null,
                  refs: [newRef],
                  note: "Update.",
                },
              },
              { tool: "finish", summary: "routed" },
            ],
          },
        };
      }
      caps.push(request.maxOutputChars ?? 0);
      // Simulated runaway reply of 200,000 chars always exceeds hard cap.
      const simulatedLen = 200_000;
      if (
        request.maxOutputChars !== undefined &&
        simulatedLen > request.maxOutputChars
      ) {
        throw new ModelCallError("output_limited", "reply exceeds limit", {
          output: '{"actions":[{"tool":"propose","partial":"truncated"}',
        });
      }
      throw new Error("expected output_limited enforcement");
    });

    const modelCall = stubModelCall({
      chain: (_spec, body) =>
        body({
          signal: new AbortController().signal,
          call,
          text: () => Promise.reject(new Error("unused")),
          workspace: () => Promise.reject(new Error("unused")),
        }),
    });

    const result = await new AgentWikiBackend({
      modelCall: () => modelCall,
    }).generate({
      mode: "update",
      generator,
      inputsDirectory,
      existingOutputDirectory: existingDirectory,
      outputDirectory,
      changes: { added: [input], modified: [], removed: [] },
    });

    // Exactly 2 attempts (initial + 1 bounded compact recovery), never exceeding hard ceiling.
    expect(caps).toHaveLength(2);
    expect(caps[0]!).toBeLessThanOrEqual(MAX_BATCH_PAGE_OUTPUT_CAP_CHARS);
    expect(caps[1]!).toBeLessThanOrEqual(HARD_SINGLE_PAGE_OUTPUT_CAP_CHARS);
    expect(caps[1]!).toBeGreaterThan(caps[0]!);
    // Non-blank output_limited is deferred instead of burning permanent-skip tries.
    expect(result.unsettled).toEqual([]);
    expect(result.deferred).toEqual([input.assetKey]);
  });

  it("splits a multi-page batch on output_limited and converges via single-page compact recovery without repeating identical requests", async () => {
    const root = await temporary();
    const inputsDirectory = join(root, "inputs");
    const existingDirectory = join(root, "existing");
    const outputDirectory = join(root, "output");
    await mkdir(existingDirectory, { recursive: true });
    await writeFile(join(existingDirectory, "index.md"), "# Files\n");

    const { input, ref } = await documentInput(
      inputsDirectory,
      "doc_split",
      "Multi-topic notes",
      `Topic Alpha and Topic Beta notes.\n\n${"Detailed engineering notes about Alpha and Beta. ".repeat(400)}`,
    );

    const batchCalls: Array<{
      readonly step: string;
      readonly maxOutputChars: number | undefined;
      readonly compact: boolean;
      readonly inputLength: number;
    }> = [];

    const call = vi.fn(async (request: ModelChainCallRequest) => {
      if (request.step.startsWith("route:")) {
        return {
          model: "test",
          output: {
            actions: [
              {
                tool: "add_todo",
                arguments: {
                  type: "topic",
                  page: null,
                  name: "Topic Alpha",
                  slug: "topic-alpha",
                  refs: [ref],
                  note: "alpha",
                },
              },
              {
                tool: "add_todo",
                arguments: {
                  type: "topic",
                  page: null,
                  name: "Topic Beta",
                  slug: "topic-beta",
                  refs: [ref],
                  note: "beta",
                },
              },
              { tool: "finish", summary: "routed" },
            ],
          },
        };
      }
      if (request.step.startsWith("consolidate:")) {
        return {
          model: "test",
          output: { actions: [{ tool: "finish", summary: "distinct" }] },
        };
      }
      const compact =
        request.instructions?.includes("Output size limit recovery") ?? false;
      batchCalls.push({
        step: request.step,
        maxOutputChars: request.maxOutputChars,
        compact,
        inputLength: request.input.length,
      });

      const hasAlpha = request.input.includes("Path: topics/topic-alpha.md");
      const hasBeta = request.input.includes("Path: topics/topic-beta.md");
      // 1. Combined 2-page batch hits output_limited -> must split into 1a / 1b.
      if (hasAlpha && hasBeta) {
        throw new ModelCallError("output_limited", "combined reply too long", {
          output: '{"actions":[{"tool":"propose","target":"topics/topic-alpha',
        });
      }
      // 2. Single-page Alpha hits output_limited once -> must degrade to compact
      //    recovery with higher cap and compact instructions, then succeed.
      if (hasAlpha && !compact) {
        throw new ModelCallError(
          "output_limited",
          "single page verbose reply",
          {
            output:
              '{"actions":[{"tool":"propose","target":"topics/topic-alpha',
          },
        );
      }
      const target = hasAlpha
        ? { path: "topics/topic-alpha.md", title: "Topic Alpha" }
        : { path: "topics/topic-beta.md", title: "Topic Beta" };
      return {
        model: "test",
        output: {
          actions: [
            {
              tool: "propose",
              object: "wiki.topic.new",
              target: target.path,
              payload: buildCompactTopicPayload(target.title, ref),
            },
            { tool: "finish", summary: "written" },
          ],
        },
      };
    });

    const modelCall = stubModelCall({
      chain: (_spec, body) =>
        body({
          signal: new AbortController().signal,
          call,
          text: () => Promise.reject(new Error("unused")),
          workspace: () => Promise.reject(new Error("unused")),
        }),
    });

    const result = await new AgentWikiBackend({
      modelCall: () => modelCall,
    }).generate({
      mode: "initialize",
      generator,
      inputsDirectory,
      existingOutputDirectory: existingDirectory,
      outputDirectory,
      changes: { added: [input], modified: [], removed: [] },
    });

    expect(result.unsettled).toEqual([]);
    expect(result.deferred).toEqual([]);
    expect(batchCalls.map((entry) => entry.step)).toEqual([
      "batch:1:write:0/1",
      "batch:1a:write:0/1",
      "batch:1a:write:compact:0/1",
      "batch:1b:write:0/1",
    ]);
    // Compact recovery raised the cap and changed instructions (no identical retry).
    expect(batchCalls[2]!.compact).toBe(true);
    expect(batchCalls[2]!.maxOutputChars!).toBeGreaterThan(
      batchCalls[1]!.maxOutputChars!,
    );
    expect(
      await readFile(join(outputDirectory, "topics/topic-alpha.md"), "utf8"),
    ).toContain("# Topic Alpha");
    expect(
      await readFile(join(outputDirectory, "topics/topic-beta.md"), "utf8"),
    ).toContain("# Topic Beta");
  });

  it("preserves already-accepted pages in a multi-page batch when a later step hits output_limited", async () => {
    const root = await temporary();
    const inputsDirectory = join(root, "inputs");
    const existingDirectory = join(root, "existing");
    const outputDirectory = join(root, "output");
    await mkdir(existingDirectory, { recursive: true });
    await writeFile(join(existingDirectory, "index.md"), "# Files\n");

    const { input, ref } = await documentInput(
      inputsDirectory,
      "doc_partial",
      "Partial progress notes",
      "Topic Delta and Topic Epsilon shared notes.",
    );

    const steps: string[] = [];
    const call = vi.fn(async (request: ModelChainCallRequest) => {
      if (request.step.startsWith("route:")) {
        return {
          model: "test",
          output: {
            actions: [
              {
                tool: "add_todo",
                arguments: {
                  type: "topic",
                  page: null,
                  name: "Topic Delta",
                  slug: "topic-delta",
                  refs: [ref],
                  note: "delta",
                },
              },
              {
                tool: "add_todo",
                arguments: {
                  type: "topic",
                  page: null,
                  name: "Topic Epsilon",
                  slug: "topic-epsilon",
                  refs: [ref],
                  note: "epsilon",
                },
              },
              { tool: "finish", summary: "routed" },
            ],
          },
        };
      }
      if (request.step.startsWith("consolidate:")) {
        return {
          model: "test",
          output: { actions: [{ tool: "finish", summary: "distinct" }] },
        };
      }
      steps.push(request.step);
      if (request.step === "batch:1:write:0/1") {
        // Step 1 accepts Delta only; Epsilon remains owed.
        return {
          model: "test",
          output: {
            actions: [
              {
                tool: "propose",
                object: "wiki.topic.new",
                target: "topics/topic-delta.md",
                payload: buildCompactTopicPayload("Topic Delta", ref),
              },
              { tool: "finish", summary: "delta done" },
            ],
          },
        };
      }
      if (request.step === "batch:1:write:0/2") {
        throw new ModelCallError("output_limited", "epsilon step limited", {
          output:
            '{"actions":[{"tool":"propose","target":"topics/topic-epsilon',
        });
      }
      // Single-page compact recovery must target ONLY Epsilon (never re-run Delta).
      expect(request.input).toContain("Path: topics/topic-epsilon.md");
      expect(request.input).not.toContain("Path: topics/topic-delta.md");
      expect(request.instructions).toContain("Output size limit recovery");
      return {
        model: "test",
        output: {
          actions: [
            {
              tool: "propose",
              object: "wiki.topic.new",
              target: "topics/topic-epsilon.md",
              payload: buildCompactTopicPayload("Topic Epsilon", ref),
            },
            { tool: "finish", summary: "epsilon done" },
          ],
        },
      };
    });

    const modelCall = stubModelCall({
      chain: (_spec, body) =>
        body({
          signal: new AbortController().signal,
          call,
          text: () => Promise.reject(new Error("unused")),
          workspace: () => Promise.reject(new Error("unused")),
        }),
    });

    const result = await new AgentWikiBackend({
      modelCall: () => modelCall,
    }).generate({
      mode: "initialize",
      generator,
      inputsDirectory,
      existingOutputDirectory: existingDirectory,
      outputDirectory,
      changes: { added: [input], modified: [], removed: [] },
    });

    expect(result.unsettled).toEqual([]);
    expect(result.deferred).toEqual([]);
    expect(steps).toEqual([
      "batch:1:write:0/1",
      "batch:1:write:0/2",
      "batch:1:write:compact:0/1",
    ]);
    expect(
      await readFile(join(outputDirectory, "topics/topic-delta.md"), "utf8"),
    ).toContain("# Topic Delta");
    expect(
      await readFile(join(outputDirectory, "topics/topic-epsilon.md"), "utf8"),
    ).toContain("# Topic Epsilon");
  });

  it("keeps blank/whitespace runaways unsettled without escalating maxOutputChars", async () => {
    const root = await temporary();
    const inputsDirectory = join(root, "inputs");
    const existingDirectory = join(root, "existing");
    const outputDirectory = join(root, "output");
    await mkdir(existingDirectory, { recursive: true });
    await writeFile(join(existingDirectory, "index.md"), "# Files\n");

    const { input, ref } = await documentInput(
      inputsDirectory,
      "doc_blank",
      "Blank test",
      "Topic Gamma notes.",
    );

    const caps: number[] = [];
    const call = vi.fn(async (request: ModelChainCallRequest) => {
      if (request.step.startsWith("route:")) {
        return {
          model: "test",
          output: {
            actions: [
              {
                tool: "add_todo",
                arguments: {
                  type: "topic",
                  page: null,
                  name: "Topic Gamma",
                  slug: "topic-gamma",
                  refs: [ref],
                  note: "gamma",
                },
              },
              { tool: "finish", summary: "routed" },
            ],
          },
        };
      }
      caps.push(request.maxOutputChars ?? 0);
      throw new ModelCallError("output_limited", "blank runaway", {
        output: '{"actions":[' + " ".repeat(200),
      });
    });

    const modelCall = stubModelCall({
      chain: (_spec, body) =>
        body({
          signal: new AbortController().signal,
          call,
          text: () => Promise.reject(new Error("unused")),
          workspace: () => Promise.reject(new Error("unused")),
        }),
    });

    const logs = captureWikiLogs();
    try {
      const result = await new AgentWikiBackend({
        modelCall: () => modelCall,
      }).generate({
        mode: "initialize",
        generator,
        inputsDirectory,
        existingOutputDirectory: existingDirectory,
        outputDirectory,
        changes: { added: [input], modified: [], removed: [] },
      });

      expect(caps).toEqual([36_000, 36_000]);
      expect(result.unsettled).toEqual([input.assetKey]);
      expect(result.deferred).toEqual([]);
      const skipped = logs.entries.find(
        (entry) => entry.event === "wiki_batch_skipped",
      );
      expect(skipped?.fields).toMatchObject({
        reason: "output_limited",
        reason_code: "output_limited_blank_runaway",
        error_kind: "output_limited",
        disposition: "unsettled",
        blank_runaway: true,
        output_cap_chars: 36_000,
      });
    } finally {
      logs.restore();
    }
  });

  it("preserves deferred disposition when candidate recovery follows a fix-pass output_limited", async () => {
    const root = await temporary();
    const inputsDirectory = join(root, "inputs");
    const existingDirectory = join(root, "existing");
    const outputDirectory = join(root, "output");

    const priorResource = "teamhub://documents/doc_prior/versions/v0";
    const priorRef = rawSourceReference(priorResource);
    const canaryExisting = "CANARY_EXISTING_PAGE_SECRET_44910";
    await mkdir(join(existingDirectory, "projects"), { recursive: true });
    await writeFile(join(existingDirectory, "index.md"), "# Files\n");
    await writeFile(
      join(existingDirectory, "projects/lingerx-performance-stability.md"),
      buildLongExistingProjectPage(priorRef, priorResource, canaryExisting),
    );

    const canarySource = "CANARY_SOURCE_SECRET_88123";
    const { input, ref: newRef } = await documentInput(
      inputsDirectory,
      "doc_fix_limit",
      "Stability update",
      `Notes containing ${canarySource}.`,
    );

    const call = vi.fn(async (request: ModelChainCallRequest) => {
      if (request.step.startsWith("route:")) {
        return {
          model: "test",
          output: {
            actions: [
              {
                tool: "add_todo",
                arguments: {
                  type: "project",
                  page: "projects/lingerx-performance-stability.md",
                  name: CJK_PROJECT_TITLE,
                  slug: null,
                  refs: [newRef],
                  note: "Update stability project.",
                },
              },
              { tool: "finish", summary: "routed" },
            ],
          },
        };
      }
      if (request.step.startsWith("fix:")) {
        throw new ModelCallError(
          "output_limited",
          "fix reply passed output limit",
          {
            output: '{"actions":[{"tool":"propose","partial":"json"}',
          },
        );
      }
      // Initial write stages a page with a placeholder marker so #finish()
      // triggers fix:1, which then exhausts non-blank output_limited.
      return {
        model: "test",
        output: {
          actions: [
            {
              tool: "propose",
              object: "wiki.project",
              target: "projects/lingerx-performance-stability.md",
              payload: buildLargeProjectUpdatePayload(priorRef, newRef, {
                placeholderIssue: true,
              }),
            },
            { tool: "finish", summary: "written" },
          ],
        },
      };
    });

    const modelCall = stubModelCall({
      chain: (_spec, body) =>
        body({
          signal: new AbortController().signal,
          call,
          text: () => Promise.reject(new Error("unused")),
          workspace: () => Promise.reject(new Error("unused")),
        }),
    });

    const logs = captureWikiLogs();
    try {
      const result = await new AgentWikiBackend({
        modelCall: () => modelCall,
      }).generate({
        mode: "update",
        generator,
        outputLanguage: "zh-CN",
        inputsDirectory,
        existingOutputDirectory: existingDirectory,
        outputDirectory,
        changes: { added: [input], modified: [], removed: [] },
      });

      // Because fix failed only on non-blank output_limited, recovery keeps
      // the source deferred rather than burning TeamHub's permanent-skip tries.
      expect(result.unsettled).toEqual([]);
      expect(result.deferred).toEqual([input.assetKey]);

      const unsettledLog = logs.entries.find(
        (entry) => entry.event === "wiki_pages_unsettled",
      );
      expect(unsettledLog?.fields).toMatchObject({
        pages: ["projects/lingerx-performance-stability.md"],
        disposition: "deferred",
        reason_code: "fix_skipped_output_limited",
        error_kind: "output_limited",
        issue_codes: ["placeholder_content"],
        fix_skip_reasons: ["output_limited_after_recovery"],
        sources: [input.assetKey],
      });
      expect(unsettledLog?.fields.page_chars).toBeGreaterThan(10_000);
      expect(unsettledLog?.fields.output_cap_chars).toBeGreaterThan(60_000);

      // No private source or existing page prose leaks into any log line.
      const serializedLogs = JSON.stringify(logs.entries);
      expect(serializedLogs).not.toContain(canarySource);
      expect(serializedLogs).not.toContain(canaryExisting);
    } finally {
      logs.restore();
    }
  });

  it("emits sanitized structured rejection and unfinished diagnostics without leaking source prose or pinned facts", async () => {
    const root = await temporary();
    const inputsDirectory = join(root, "inputs");
    const existingDirectory = join(root, "existing");
    const outputDirectory = join(root, "output");
    await mkdir(existingDirectory, { recursive: true });
    await writeFile(join(existingDirectory, "index.md"), "# Files\n");

    const canarySource = "CANARY_SOURCE_PROSE_991827";
    const canaryPinned = "CANARY_PINNED_FACT_774411";
    const { input, ref } = await documentInput(
      inputsDirectory,
      "doc_diag",
      "Diagnostic notes",
      `Confidential topic note: ${canarySource}.`,
    );

    let batchSteps = 0;
    const call = vi.fn(async (request: ModelChainCallRequest) => {
      if (request.step.startsWith("route:")) {
        return {
          model: "test",
          output: {
            actions: [
              {
                tool: "add_todo",
                arguments: {
                  type: "topic",
                  page: null,
                  name: "Diagnostic Topic",
                  slug: "diagnostic-topic",
                  refs: [ref],
                  note: "diag",
                },
              },
              { tool: "finish", summary: "routed" },
            ],
          },
        };
      }
      batchSteps += 1;
      if (batchSteps === 1) {
        // Trigger summary_limit_exceeded (> 3000 chars) on step 1.
        return {
          model: "test",
          output: {
            actions: [
              {
                tool: "propose",
                object: "wiki.topic.new",
                target: "topics/diagnostic-topic.md",
                payload: buildCompactTopicPayload(
                  "Diagnostic Topic",
                  ref,
                  ` ${canarySource} ${"x".repeat(3200)}`,
                ),
              },
            ],
          },
        };
      }
      // Trigger missing_pinned_fact on remaining steps until maxSteps exhausts -> unfinished.
      return {
        model: "test",
        output: {
          actions: [
            {
              tool: "propose",
              object: "wiki.topic.new",
              target: "topics/diagnostic-topic.md",
              payload: buildCompactTopicPayload(
                "Diagnostic Topic",
                ref,
                ` ${canarySource}`,
              ),
            },
            { tool: "finish", summary: "attempt" },
          ],
        },
      };
    });

    const modelCall = stubModelCall({
      chain: (_spec, body) =>
        body({
          signal: new AbortController().signal,
          call,
          text: () => Promise.reject(new Error("unused")),
          workspace: () => Promise.reject(new Error("unused")),
        }),
    });

    const logs = captureWikiLogs();
    try {
      const result = await new AgentWikiBackend({
        modelCall: () => modelCall,
      }).generate({
        mode: "initialize",
        generator,
        inputsDirectory,
        existingOutputDirectory: existingDirectory,
        outputDirectory,
        changes: { added: [input], modified: [], removed: [] },
        annotations: [
          {
            id: "ann_1",
            pageKey: "topics/diagnostic-topic",
            kind: "pinned_fact",
            targetSection: "Overview",
            content: canaryPinned,
          },
        ],
      });

      expect(result.unsettled).toEqual([input.assetKey]);
      expect(result.deferred).toEqual([]);

      const taskLog = logs.entries.find(
        (entry) =>
          entry.event === "wiki.agent_task" &&
          entry.fields.task === "wiki.batch",
      );
      expect(taskLog?.fields).toMatchObject({
        task: "wiki.batch",
        rejected: 4,
        accepted: 0,
        output_cap_chars: 36_000,
        rejected_pages: ["topics/diagnostic-topic.md"],
        rejected_reasons: ["missing_pinned_fact", "summary_limit_exceeded"],
        rejection_counts: {
          summary_limit_exceeded: 1,
          missing_pinned_fact: 3,
        },
      });

      const skippedLog = logs.entries.find(
        (entry) => entry.event === "wiki_batch_skipped",
      );
      expect(skippedLog?.fields).toMatchObject({
        reason: "unfinished",
        reason_code: "steps_exhausted_after_rejections",
        disposition: "unsettled",
        output_cap_chars: 36_000,
        page_chars: 0,
        steps: 4,
        accepted: 0,
        rejected: 4,
        rejected_reasons: ["missing_pinned_fact", "summary_limit_exceeded"],
        pages: ["topics/diagnostic-topic.md"],
        sources: [input.assetKey],
      });

      const serializedLogs = JSON.stringify(logs.entries);
      expect(serializedLogs).not.toContain(canarySource);
      expect(serializedLogs).not.toContain(canaryPinned);
    } finally {
      logs.restore();
    }
  });

  it("splits a multi-source routing pack on output_limited instead of dropping the whole pack", async () => {
    const root = await temporary();
    const inputsDirectory = join(root, "inputs");
    const existingDirectory = join(root, "existing");
    const outputDirectory = join(root, "output");
    await mkdir(existingDirectory, { recursive: true });
    await writeFile(join(existingDirectory, "index.md"), "# Files\n");

    const sourceA = await documentInput(
      inputsDirectory,
      "doc_route_a",
      "Note A",
      "Topic North details.",
    );
    const sourceB = await documentInput(
      inputsDirectory,
      "doc_route_b",
      "Note B",
      "Topic South details.",
    );

    const routeSteps: string[] = [];
    const call = vi.fn(async (request: ModelChainCallRequest) => {
      if (request.step.startsWith("route:")) {
        routeSteps.push(request.step);
        if (
          request.input.includes('id="doc_route_a_v1"') &&
          request.input.includes('id="doc_route_b_v1"')
        ) {
          throw new ModelCallError("output_limited", "routing reply too long", {
            output: '{"actions":[{"tool":"add_todo"',
          });
        }
        const isA = request.input.includes('id="doc_route_a_v1"');
        return {
          model: "test",
          output: {
            actions: [
              {
                tool: "add_todo",
                arguments: {
                  type: "topic",
                  page: null,
                  name: isA ? "Topic North" : "Topic South",
                  slug: isA ? "topic-north" : "topic-south",
                  refs: [isA ? sourceA.ref : sourceB.ref],
                  note: "routed",
                },
              },
              { tool: "finish", summary: "routed" },
            ],
          },
        };
      }
      if (request.step.startsWith("consolidate:")) {
        return {
          model: "test",
          output: { actions: [{ tool: "finish", summary: "distinct" }] },
        };
      }
      const pages = [
        ...request.input.matchAll(
          /^## \d+\. (.+)\n\nType: topic\nPath: (\S+) /gmu,
        ),
      ];
      return {
        model: "test",
        output: {
          actions: [
            ...pages.map(([, title, path]) => ({
              tool: "propose",
              object: "wiki.topic.new",
              target: path!,
              payload: buildCompactTopicPayload(
                title!,
                title === "Topic North" ? sourceA.ref : sourceB.ref,
              ),
            })),
            { tool: "finish", summary: "written" },
          ],
        },
      };
    });

    const modelCall = stubModelCall({
      chain: (_spec, body) =>
        body({
          signal: new AbortController().signal,
          call,
          text: () => Promise.reject(new Error("unused")),
          workspace: () => Promise.reject(new Error("unused")),
        }),
    });

    const result = await new AgentWikiBackend({
      modelCall: () => modelCall,
    }).generate({
      mode: "initialize",
      generator,
      inputsDirectory,
      existingOutputDirectory: existingDirectory,
      outputDirectory,
      changes: {
        added: [sourceA.input, sourceB.input],
        modified: [],
        removed: [],
      },
    });

    expect(result.unsettled).toEqual([]);
    expect(result.deferred).toEqual([]);
    expect(routeSteps).toEqual(["route:1/1", "route:1a/1", "route:1b/1"]);
    expect(
      await readFile(join(outputDirectory, "topics/topic-north.md"), "utf8"),
    ).toContain("# Topic North");
    expect(
      await readFile(join(outputDirectory, "topics/topic-south.md"), "utf8"),
    ).toContain("# Topic South");
  });

  it("isolates remaining pages once when a multi-page batch finishes with partial progress", async () => {
    const root = await temporary();
    const inputsDirectory = join(root, "inputs");
    const existingDirectory = join(root, "existing");
    const outputDirectory = join(root, "output");
    await mkdir(existingDirectory, { recursive: true });
    await writeFile(join(existingDirectory, "index.md"), "# Files\n");

    const { input, ref } = await documentInput(
      inputsDirectory,
      "doc_left",
      "Partial finish notes",
      "Topic East and Topic West notes.",
    );

    const batchSteps: string[] = [];
    const call = vi.fn(async (request: ModelChainCallRequest) => {
      if (request.step.startsWith("route:")) {
        return {
          model: "test",
          output: {
            actions: [
              {
                tool: "add_todo",
                arguments: {
                  type: "topic",
                  page: null,
                  name: "Topic East",
                  slug: "topic-east",
                  refs: [ref],
                  note: "east",
                },
              },
              {
                tool: "add_todo",
                arguments: {
                  type: "topic",
                  page: null,
                  name: "Topic West",
                  slug: "topic-west",
                  refs: [ref],
                  note: "west",
                },
              },
              { tool: "finish", summary: "routed" },
            ],
          },
        };
      }
      if (request.step.startsWith("consolidate:")) {
        return {
          model: "test",
          output: { actions: [{ tool: "finish", summary: "distinct" }] },
        };
      }
      batchSteps.push(request.step);
      if (request.step === "batch:1:write:0/1") {
        return {
          model: "test",
          output: {
            actions: [
              {
                tool: "propose",
                object: "wiki.topic.new",
                target: "topics/topic-east.md",
                payload: buildCompactTopicPayload("Topic East", ref),
              },
            ],
          },
        };
      }
      if (request.step.startsWith("batch:1:write:0/")) {
        // Exhaust remaining steps in the 2-page batch without finishing West.
        return {
          model: "test",
          output: {
            actions: [
              {
                tool: "read_source",
                arguments: { source: input.assetKey, part: 1 },
              },
            ],
          },
        };
      }
      // Isolated retry batch:1:left targets ONLY West and succeeds cleanly.
      expect(request.input).toContain("Path: topics/topic-west.md");
      expect(request.input).not.toContain("Path: topics/topic-east.md");
      return {
        model: "test",
        output: {
          actions: [
            {
              tool: "propose",
              object: "wiki.topic.new",
              target: "topics/topic-west.md",
              payload: buildCompactTopicPayload("Topic West", ref),
            },
            { tool: "finish", summary: "west written" },
          ],
        },
      };
    });

    const modelCall = stubModelCall({
      chain: (_spec, body) =>
        body({
          signal: new AbortController().signal,
          call,
          text: () => Promise.reject(new Error("unused")),
          workspace: () => Promise.reject(new Error("unused")),
        }),
    });

    const result = await new AgentWikiBackend({
      modelCall: () => modelCall,
    }).generate({
      mode: "initialize",
      generator,
      inputsDirectory,
      existingOutputDirectory: existingDirectory,
      outputDirectory,
      changes: { added: [input], modified: [], removed: [] },
    });

    expect(result.unsettled).toEqual([]);
    expect(result.deferred).toEqual([]);
    expect(batchSteps.at(-1)).toBe("batch:1:left:write:0/1");
    expect(
      await readFile(join(outputDirectory, "topics/topic-east.md"), "utf8"),
    ).toContain("# Topic East");
    expect(
      await readFile(join(outputDirectory, "topics/topic-west.md"), "utf8"),
    ).toContain("# Topic West");
  });

  it("jumps directly to compact recovery for a single-part meeting on output_limited without blind retries", async () => {
    const root = await temporary();
    const inputsDirectory = join(root, "inputs");
    const existingDirectory = join(root, "existing");
    const outputDirectory = join(root, "output");
    await mkdir(existingDirectory, { recursive: true });
    await writeFile(join(existingDirectory, "index.md"), "# Files\n");

    const { markdown, routing } = renderSessionSource(
      "Architecture sync",
      "Speaker 1: Reviewed long Wiki page output limit handling.",
      {
        kind: "recording",
        date: "2026-12-26",
        sessionId: "rec_sync",
        roomId: "room_1",
        transcriptDocumentId: "doc_m1",
        transcriptDocumentVersionId: "v1",
        representedHumanActorId: "human_1",
        representedHumanDisplayName: "Owner",
      },
    );
    await mkdir(join(inputsDirectory, "meeting"), { recursive: true });
    await writeFile(join(inputsDirectory, "meeting/document.md"), markdown);
    const input: WikiInput = {
      assetKey: "meeting_v1",
      contentPath: "meeting/document.md",
      contentSha256: "b".repeat(64),
      sourceUrl: "document://session_m1/versions/v1",
      title: "Architecture sync",
      session: routing,
    };
    const meetingRef = rawSourceReference(routing.citations[0]!);

    const meetingCalls: Array<{
      readonly step: string;
      readonly maxOutputChars: number | undefined;
      readonly compact: boolean;
    }> = [];
    const call = vi.fn(async (request: ModelChainCallRequest) => {
      if (request.step.startsWith("meeting:")) {
        const compact =
          request.instructions?.includes("Output size limit recovery") ?? false;
        meetingCalls.push({
          step: request.step,
          maxOutputChars: request.maxOutputChars,
          compact,
        });
        if (!compact) {
          throw new ModelCallError("output_limited", "meeting reply capped", {
            output: '{"actions":[{"tool":"propose","object":"wiki.session"',
          });
        }
        return {
          model: "test",
          output: {
            actions: [
              {
                tool: "propose",
                object: "wiki.session",
                target: routing.targetPath,
                payload: {
                  language: "en",
                  title: "Architecture sync",
                  description: "Reviewed Wiki output limits.",
                  fields: {
                    session_id: "rec_sync",
                    date: "2026-12-26",
                    source_kind: "meeting",
                  },
                  sections: {
                    "Meeting Notes": `### Output limit review\n\nReviewed dynamic caps and compact recovery. [[source:${meetingRef}]]`,
                    "Action Items": [],
                  },
                  source_refs: [meetingRef],
                  relations: [],
                  source_readable: true,
                },
              },
              { tool: "finish", summary: "written" },
            ],
          },
        };
      }
      return {
        model: "test",
        output: { actions: [{ tool: "finish", summary: "routed" }] },
      };
    });

    const modelCall = stubModelCall({
      chain: (_spec, body) =>
        body({
          signal: new AbortController().signal,
          call,
          text: () => Promise.reject(new Error("unused")),
          workspace: () => Promise.reject(new Error("unused")),
        }),
    });

    const result = await new AgentWikiBackend({
      modelCall: () => modelCall,
    }).generate({
      mode: "initialize",
      generator,
      inputsDirectory,
      existingOutputDirectory: existingDirectory,
      outputDirectory,
      changes: { added: [input], modified: [], removed: [] },
    });

    expect(result.unsettled).toEqual([]);
    expect(result.deferred).toEqual([]);
    expect(meetingCalls).toEqual([
      {
        step: "meeting:sessions/2026-12-26/rec_sync.md:write:0/1",
        maxOutputChars: 96_000,
        compact: false,
      },
      {
        step: "meeting:sessions/2026-12-26/rec_sync.md:write:compact:0/1",
        maxOutputChars: 144_000,
        compact: true,
      },
    ]);
    expect(
      await readFile(join(outputDirectory, routing.targetPath), "utf8"),
    ).toContain("Reviewed dynamic caps and compact recovery.");
  });
});
