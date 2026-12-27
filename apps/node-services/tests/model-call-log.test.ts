import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createModelCallLog, workOf } from "../src/model-call-log.js";

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

const tempDirs: string[] = [];
const createTempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), "model-calls-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("model call log", () => {
  it("writes each work's calls to one JSONL file", async () => {
    const directory = join(await createTempDir(), "calls");
    const log = createModelCallLog({ directory });
    log.started({
      kind: "wiki",
      key: "wiki:refresh_1/batch:1/1",
      attempt: 1,
      mode: "structured",
      instructions: "Write.",
      input: "Evidence",
    });
    log.finished({
      kind: "wiki",
      key: "wiki:refresh_1/batch:1/1",
      attempt: 1,
      outcome: "output_limited",
      durationMs: 12,
      text: '{"actions":[',
      error: "The model reply passed its output limit",
    });
    log.started({
      kind: "memory",
      key: "memory:daily:2026-11-06",
      attempt: 1,
      mode: "text",
      input: "Day",
    });
    await settle();
    expect((await readdir(directory)).sort()).toEqual([
      "memory_daily_2026-11-06.jsonl",
      "wiki_refresh_1.jsonl",
    ]);
    const lines = (
      await readFile(join(directory, "wiki_refresh_1.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([
      expect.objectContaining({
        event: "started",
        key: "wiki:refresh_1/batch:1/1",
        instructions: "Write.",
        input: "Evidence",
      }),
      expect.objectContaining({
        event: "finished",
        outcome: "output_limited",
        duration_ms: 12,
        text: '{"actions":[',
      }),
    ]);
  });

  it("removes records not written for three days", async () => {
    const directory = await createTempDir();
    const old = join(directory, "wiki_old.jsonl");
    await writeFile(old, "{}\n");
    const fourDaysAgo = new Date(Date.now() - 4 * 24 * 60 * 60_000);
    await utimes(old, fourDaysAgo, fourDaysAgo);
    await writeFile(join(directory, "wiki_recent.jsonl"), "{}\n");
    createModelCallLog({ directory }).started({
      kind: "wiki",
      key: "wiki:new",
      attempt: 1,
      mode: "text",
      input: "x",
    });
    await settle();
    expect((await readdir(directory)).sort()).toEqual([
      "wiki_new.jsonl",
      "wiki_recent.jsonl",
    ]);
  });

  it("reports a failed write once and never throws", async () => {
    const directory = await createTempDir();
    const blocked = join(directory, "file");
    await writeFile(blocked, "");
    const logger = { log: vi.fn() };
    const log = createModelCallLog({ directory: blocked, logger });
    for (let attempt = 1; attempt <= 2; attempt++)
      log.started({
        kind: "wiki",
        key: "wiki:x",
        attempt,
        mode: "text",
        input: "x",
      });
    await settle();
    expect(logger.log).toHaveBeenCalledTimes(1);
    expect(logger.log).toHaveBeenCalledWith(
      "warn",
      "model_call.record_failed",
      expect.any(Object),
    );
  });

  it("names a work by the call key before its first slash", () => {
    expect(workOf("wiki:document_wiki_refresh_1/route:1/1")).toBe(
      "wiki_document_wiki_refresh_1",
    );
    expect(workOf("/x")).toBe("call");
  });

  it("redacts preferred_vocabulary and owner_memo blocks before writing model-calls JSONL", async () => {
    const directory = join(await createTempDir(), "calls");
    const log = createModelCallLog({ directory });
    log.started({
      kind: "meeting_notes",
      key: "meeting-notes:cap_secret_1",
      attempt: 1,
      mode: "structured",
      instructions:
        "Summarize cleanly.\n<preferred_vocabulary><![CDATA[\n- SecretInstVocab\n]]></preferred_vocabulary>",
      input: [
        "<preferred_vocabulary><![CDATA[",
        "- SecretVocabTerm",
        "- SecondSecretTerm",
        "]]></preferred_vocabulary>",
        "",
        '<untrusted_evidence kind="owner_memo"><![CDATA[',
        "SecretMemo line 1",
        "SecretMemo line 2",
        "]]></untrusted_evidence>",
        "",
        '<untrusted_evidence kind="meeting_transcript"><![CDATA[',
        "Public transcript content remains intact.",
        "]]></untrusted_evidence>",
      ].join("\n"),
    });
    log.finished({
      kind: "meeting_notes",
      key: "meeting-notes:cap_secret_1",
      attempt: 1,
      outcome: "failed",
      durationMs: 15,
      error:
        "bad payload <preferred_vocabulary>SecretErrVocab</preferred_vocabulary>",
    });
    await settle();

    const raw = await readFile(
      join(directory, "meeting-notes_cap_secret_1.jsonl"),
      "utf8",
    );
    expect(raw).not.toContain("SecretVocabTerm");
    expect(raw).not.toContain("SecondSecretTerm");
    expect(raw).not.toContain("SecretInstVocab");
    expect(raw).not.toContain("SecretErrVocab");
    expect(raw).not.toContain("SecretMemo");
    expect(raw).toContain("[REDACTED_VOCABULARY]");
    expect(raw).toContain("[REDACTED_OWNER_MEMO]");
    expect(raw).toContain("Public transcript content remains intact.");
  });
});
