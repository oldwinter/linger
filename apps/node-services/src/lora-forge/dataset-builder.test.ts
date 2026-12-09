import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it } from "vitest";

import { buildPersonalDataset, scrubSensitiveText } from "./dataset-builder.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "linger-lora-dataset-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

function silentLogger() {
  return createJsonLogger({ service: "node-services", level: "off" });
}

describe("scrubSensitiveText", () => {
  it("strips API keys, private keys, JWTs, credentials, emails, and phone numbers", () => {
    const raw = [
      "OpenAI key: sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456",
      "GitHub token: ghp_1234567890abcdefghij1234567890abcd",
      "AWS key: AKIAIOSFODNN7EXAMPLE",
      "HF token: hf_abcdefghijklmnopqrstuvwxyz1234",
      "DB url: postgres://admin:supersecret99@db.internal:5432/linger",
      "Config: password=MyUltraSecretPassword!",
      "JWT: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "Email: alice.owner@example.org",
      "Phone: +1-415-555-0199 and 13800138000",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeydata\n-----END RSA PRIVATE KEY-----",
    ].join("\n");

    const scrubbed = scrubSensitiveText(raw);

    expect(scrubbed.text).not.toContain("sk-proj-");
    expect(scrubbed.text).not.toContain("ghp_123456");
    expect(scrubbed.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(scrubbed.text).not.toContain("hf_abcdef");
    expect(scrubbed.text).not.toContain("supersecret99");
    expect(scrubbed.text).not.toContain("MyUltraSecretPassword");
    expect(scrubbed.text).not.toContain("eyJhbGciOiJIUzI1NiIs");
    expect(scrubbed.text).not.toContain("alice.owner@example.org");
    expect(scrubbed.text).not.toContain("415-555-0199");
    expect(scrubbed.text).not.toContain("13800138000");
    expect(scrubbed.text).not.toContain("MIIEowIBAAKCAQEAtestkeydata");

    expect(scrubbed.byCategory.api_key).toBe(4);
    expect(scrubbed.byCategory.credential).toBe(2);
    expect(scrubbed.byCategory.jwt).toBe(1);
    expect(scrubbed.byCategory.email).toBe(1);
    expect(scrubbed.byCategory.phone).toBe(2);
    expect(scrubbed.byCategory.private_key).toBe(1);
    expect(scrubbed.totalRedactions).toBe(11);
  });

  it("redacts JSON/single-quoted keys, quoted values with spaces/commas/semicolons/escaped quotes, and Token/Basic auth headers", () => {
    const samples: readonly { readonly raw: string; readonly leak: string }[] =
      [
        {
          raw: '{"api_key": "prod_live_secret_987654321"}',
          leak: "prod_live_secret_987654321",
        },
        {
          raw: '{"password": "MyDbPassword!2026"}',
          leak: "MyDbPassword!2026",
        },
        {
          raw: '{"db_password": "NestedDbPassword!2026"}',
          leak: "NestedDbPassword!2026",
        },
        {
          raw: "{'access_token': 'tok_real_secret_abcdef'}",
          leak: "tok_real_secret_abcdef",
        },
        {
          raw: 'CLIENT_SECRET="my secret with spaces 123"',
          leak: "my secret with spaces 123",
        },
        {
          raw: 'PASSWORD="part1,part2_secret99"',
          leak: "part1,part2_secret99",
        },
        {
          raw: 'PASSWORD="part1;part2_secret99"',
          leak: "part1;part2_secret99",
        },
        {
          raw: 'PASSWORD="escaped\\"quote\\"secret99"',
          leak: 'escaped\\"quote\\"secret99',
        },
        {
          raw: "CLIENT_SECRET='single\\'quoted, with; spaces'",
          leak: "single\\'quoted, with; spaces",
        },
        {
          raw: "Authorization: Token gh_custom_token_987654321",
          leak: "gh_custom_token_987654321",
        },
        {
          raw: "Authorization: Basic dXNlcjpwYXNzMTIz",
          leak: "dXNlcjpwYXNzMTIz",
        },
        {
          raw: '{"Authorization": "Token gh_json_token_987654321"}',
          leak: "gh_json_token_987654321",
        },
        {
          raw: 'PASSWORD="[REDACTED_CREDENTIAL]spoofed_real_secret_42"',
          leak: "spoofed_real_secret_42",
        },
      ];

    for (const sample of samples) {
      const first = scrubSensitiveText(sample.raw);
      expect(first.totalRedactions).toBeGreaterThanOrEqual(1);
      expect(first.byCategory.credential).toBeGreaterThanOrEqual(1);
      expect(first.text).not.toContain(sample.leak);

      // Scrubbing must be strictly idempotent on a second pass.
      const second = scrubSensitiveText(first.text);
      expect(second.text).toBe(first.text);
      expect(second.totalRedactions).toBe(0);
    }

    // Structured provider tokens and JWTs inside JSON/Authorization fields are
    // scrubbed once without double-counting and remain idempotent.
    const structuredWrapped = [
      '{"api_key": "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456"}',
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    ].join("\n");
    const structuredFirst = scrubSensitiveText(structuredWrapped);
    expect(structuredFirst.text).not.toContain("sk-proj-");
    expect(structuredFirst.text).not.toContain("eyJhbGciOiJIUzI1NiIs");
    expect(structuredFirst.byCategory.api_key).toBe(1);
    expect(structuredFirst.byCategory.jwt).toBe(1);
    expect(structuredFirst.byCategory.credential).toBe(0);
    const structuredSecond = scrubSensitiveText(structuredFirst.text);
    expect(structuredSecond.text).toBe(structuredFirst.text);
    expect(structuredSecond.totalRedactions).toBe(0);

    // Normal technical prose and empty placeholder values remain untouched.
    const safeProse = [
      "The password policy requires quarterly rotation.",
      'JSON schema field "api_key" is optional in offline mode.',
      'Default test fixture: {"password": "", "access_token": "null"}.',
      "Authorization checks run on TeamHub before connected-app writes.",
      "Authorization: see docs/auth.md for details.",
    ].join("\n");
    const safeResult = scrubSensitiveText(safeProse);
    expect(safeResult.totalRedactions).toBe(0);
    expect(safeResult.text).toBe(safeProse);

    // Unclosed quote and escaped-quote ReDoS probes must complete linearly.
    const t0 = performance.now();
    scrubSensitiveText(`PASSWORD="${"a".repeat(20_000)}`);
    scrubSensitiveText(`PASSWORD="${'\\"'.repeat(10_000)}`);
    scrubSensitiveText(`${'"api_key": "'.repeat(2_000)}`);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});

describe("buildPersonalDataset", () => {
  it("ingests all four personal sources for SFT, scrubs secrets, deduplicates, splits train/valid, and writes manifest", async () => {
    const rootDir = await makeTempDir();
    const outDir = path.join(rootDir, "sft-v1");

    const built = await buildPersonalDataset({
      outputDir: outDir,
      allowedRootDir: rootDir,
      format: "sft",
      evalRatio: 0.25,
      splitSeed: "deterministic-seed",
      logger: silentLogger(),
      sources: {
        wikiExcerpts: [
          {
            id: "w1",
            title: "Architecture Notes",
            content:
              "Contact alice@example.org with token sk-proj-1234567890abcdef123456.",
            tags: ["architecture"],
          },
          // Intentional duplicate after whitespace normalization.
          {
            id: "w1-dup",
            title: "Architecture Notes",
            content:
              "Contact   alice@example.org with token sk-proj-1234567890abcdef123456.",
            tags: ["architecture"],
          },
        ],
        pocketNotes: [
          {
            id: "p1",
            date: "2026-12-01",
            content: "Prefer concise bullet summaries for morning briefs.",
          },
        ],
        myRulesCorrections: [
          {
            id: "r1",
            ruleText: "Keep release notes under 5 bullets.",
            prompt: "Write release notes for v2.4.",
            originalReply: "A very long wall of text...",
            correctedReply: "- Faster startup\n- Lower memory footprint",
          },
        ],
        battlePairs: [
          {
            battleId: "b1",
            prompt: "Explain Rust borrow checker simply.",
            chosen:
              "Every value has one owner; borrows are either shared or mutable.",
            rejected: "Borrowing is complicated.",
            category: "coding",
          },
        ],
      },
    });

    expect(built.manifest.totalInputRecords).toBe(5);
    expect(built.manifest.duplicatesRemoved).toBe(1);
    expect(built.manifest.trainCount + built.manifest.evalCount).toBe(4);
    expect(built.manifest.evalCount).toBe(1);
    expect(built.manifest.trainCount).toBe(3);
    expect(built.manifest.scrubSummary.totalRedactions).toBeGreaterThanOrEqual(
      4,
    );
    expect(built.manifest.sourceCounts).toEqual({
      wiki: 1,
      pocket_note: 1,
      my_rules: 1,
      blind_battle: 1,
    });

    const trainText = await fs.readFile(built.manifest.trainPath, "utf8");
    const validText = await fs.readFile(built.manifest.validPath, "utf8");
    const combined = `${trainText}\n${validText}`;

    // No raw email or API key may ever appear on disk.
    expect(combined).not.toContain("alice@example.org");
    expect(combined).not.toContain("sk-proj-1234567890abcdef123456");
    expect(combined).toContain("[REDACTED_EMAIL]");
    expect(combined).toContain("[REDACTED_API_KEY]");

    const manifestRaw = await fs.readFile(built.manifest.manifestPath, "utf8");
    expect(JSON.parse(manifestRaw)).toMatchObject({
      datasetId: built.manifest.datasetId,
      manifestSha256: built.manifest.manifestSha256,
    });
  });

  it("builds DPO preference JSONL directly from Blind Battle pairs and My Rules corrections", async () => {
    const rootDir = await makeTempDir();
    const outDir = path.join(rootDir, "dpo-v1");

    const built = await buildPersonalDataset({
      outputDir: outDir,
      allowedRootDir: rootDir,
      format: "dpo",
      evalRatio: 0.5,
      splitSeed: "seed-dpo",
      logger: silentLogger(),
      sources: {
        myRulesCorrections: [
          {
            id: "r1",
            ruleText: "Avoid filler phrases",
            prompt: "Summarize the outage.",
            originalReply:
              "Sure! I would be happy to summarize that for you...",
            correctedReply:
              "Outage lasted 12m due to connection pool saturation.",
          },
        ],
        battlePairs: [
          {
            battleId: "b9",
            prompt: "Compare SQLite and Postgres for desktop apps.",
            chosen:
              "SQLite embeds zero-ops in-process; Postgres scales multi-writer.",
            rejected: "Both are databases.",
          },
        ],
      },
    });

    expect(built.manifest.format).toBe("dpo");
    expect(built.manifest.trainCount).toBe(1);
    expect(built.manifest.evalCount).toBe(1);

    const trainLine = (
      await fs.readFile(built.manifest.trainPath, "utf8")
    ).trim();
    const parsed = JSON.parse(trainLine) as Record<string, unknown>;
    expect(typeof parsed.prompt).toBe("string");
    expect(typeof parsed.chosen).toBe("string");
    expect(typeof parsed.rejected).toBe("string");
  });

  it("rejects paths with traversal segments or escaping allowedRootDir", async () => {
    const rootDir = await makeTempDir();
    await expect(
      buildPersonalDataset({
        outputDir: `${rootDir}/../escape-dir`,
        allowedRootDir: rootDir,
        format: "sft",
        sources: {
          pocketNotes: [{ id: "p1", date: "2026-12-01", content: "Note" }],
        },
      }),
    ).rejects.toThrow(/traversal/i);

    await expect(
      buildPersonalDataset({
        outputDir: path.join(rootDir, "..", "escape-dir"),
        allowedRootDir: rootDir,
        format: "sft",
        sources: {
          pocketNotes: [{ id: "p1", date: "2026-12-01", content: "Note" }],
        },
      }),
    ).rejects.toThrow(/escapes allowed root/i);
  });

  it("defeats zero-width secret obfuscation, scrubs tags/dates, rejects symlinks, and enforces size/record bounds", async () => {
    const rootDir = await makeTempDir();
    const outsideDir = await makeTempDir();

    // Zero-width chars injected inside synthetic token and email must still be scrubbed.
    const syntheticToken = `sk-proj-\u200B${"A".repeat(24)}`;
    const obfuscated = `Token: ${syntheticToken}, mail: a\u200Blice@example.org, -----BEGIN RSA PRIVATE KEY-----\n${"M".repeat(48)}`;
    const scrubbed = scrubSensitiveText(obfuscated);
    expect(scrubbed.text).not.toContain("sk-proj-");
    expect(scrubbed.text).not.toContain("alice@example.org");
    expect(scrubbed.text).not.toContain("M".repeat(24));
    expect(scrubbed.byCategory.api_key).toBe(1);
    expect(scrubbed.byCategory.email).toBe(1);
    expect(scrubbed.byCategory.private_key).toBe(1);

    // Adversarial ReDoS probe must finish linearly.
    const t0 = performance.now();
    scrubSensitiveText(
      `${"-----BEGIN PRIVATE KEY----- ".repeat(500)}${"a.".repeat(10_000)}@b`,
    );
    expect(performance.now() - t0).toBeLessThan(200);

    // Tags and pocket note dates must also be scrubbed before writing to disk.
    const tagOutDir = path.join(rootDir, "scrub-tags");
    const built = await buildPersonalDataset({
      outputDir: tagOutDir,
      allowedRootDir: rootDir,
      format: "sft",
      logger: silentLogger(),
      sources: {
        wikiExcerpts: [
          {
            id: "w-tag",
            title: "Ops",
            content: "Clean body",
            tags: ["owner-bob@example.org"],
          },
        ],
        pocketNotes: [
          {
            id: "p-date",
            date: "2026-12-01 password=SyntheticPass123",
            content: "Remember to rotate.",
          },
        ],
      },
    });
    const trainDisk = await fs.readFile(built.manifest.trainPath, "utf8");
    const validDisk = await fs.readFile(built.manifest.validPath, "utf8");
    expect(`${trainDisk}${validDisk}`).not.toContain("owner-bob@example.org");
    expect(`${trainDisk}${validDisk}`).not.toContain("SyntheticPass123");

    // Symlink outputDir escaping allowedRootDir must be refused.
    const symlinkDir = path.join(rootDir, "linked-out");
    await fs.symlink(outsideDir, symlinkDir);
    await expect(
      buildPersonalDataset({
        outputDir: path.join(symlinkDir, "ds"),
        allowedRootDir: rootDir,
        format: "sft",
        logger: silentLogger(),
        sources: {
          pocketNotes: [{ id: "p1", date: "2026-12-01", content: "Note" }],
        },
      }),
    ).rejects.toThrow(/symbolic link/i);

    // Pre-planted symlink at train.jsonl must also be refused.
    const plantedDir = path.join(rootDir, "planted");
    await fs.mkdir(plantedDir, { recursive: true });
    await fs.symlink(
      path.join(outsideDir, "victim.jsonl"),
      path.join(plantedDir, "train.jsonl"),
    );
    await expect(
      buildPersonalDataset({
        outputDir: plantedDir,
        allowedRootDir: rootDir,
        format: "sft",
        logger: silentLogger(),
        sources: {
          pocketNotes: [{ id: "p1", date: "2026-12-01", content: "Note" }],
        },
      }),
    ).rejects.toThrow(/symbolic link/i);

    // Record count and output byte caps must be enforced.
    await expect(
      buildPersonalDataset({
        outputDir: path.join(rootDir, "over-records"),
        allowedRootDir: rootDir,
        format: "sft",
        maxRecords: 1,
        logger: silentLogger(),
        sources: {
          pocketNotes: [
            { id: "p1", date: "2026-12-01", content: "One" },
            { id: "p2", date: "2026-12-02", content: "Two" },
          ],
        },
      }),
    ).rejects.toThrow(/maximum record limit/i);

    await expect(
      buildPersonalDataset({
        outputDir: path.join(rootDir, "over-bytes"),
        allowedRootDir: rootDir,
        format: "sft",
        maxOutputBytes: 1024,
        logger: silentLogger(),
        sources: {
          pocketNotes: [
            { id: "p1", date: "2026-12-01", content: "A".repeat(2000) },
          ],
        },
      }),
    ).rejects.toThrow(/exceeds limit/i);
  });

  it("never writes JSON, quoted, space/comma, or Token auth credentials in plaintext to train.jsonl", async () => {
    const rootDir = await makeTempDir();
    const outDir = path.join(rootDir, "json-secrets-scrubbed");

    const built = await buildPersonalDataset({
      outputDir: outDir,
      allowedRootDir: rootDir,
      format: "sft",
      evalRatio: 0,
      splitSeed: "seed-scrub-json",
      logger: silentLogger(),
      sources: {
        wikiExcerpts: [
          {
            id: "w-json-creds",
            title: "Deployment Snippets",
            content: [
              '{"api_key": "prod_live_secret_987654321", "password": "MyDbPassword!2026"}',
              "{'access_token': 'tok_real_secret_abcdef'}",
              'CLIENT_SECRET="my secret with spaces 123"',
              'PASSWORD="part1,part2_secret99"',
              "Authorization: Token gh_custom_token_987654321",
            ].join("\n"),
            tags: ["ops"],
          },
        ],
      },
    });

    const trainText = await fs.readFile(built.manifest.trainPath, "utf8");
    expect(built.manifest.scrubSummary.totalRedactions).toBeGreaterThanOrEqual(
      6,
    );
    expect(
      built.manifest.scrubSummary.byCategory.credential,
    ).toBeGreaterThanOrEqual(6);
    for (const leakedSecret of [
      "prod_live_secret_987654321",
      "MyDbPassword!2026",
      "tok_real_secret_abcdef",
      "my secret with spaces 123",
      "part1,part2_secret99",
      "gh_custom_token_987654321",
    ]) {
      expect(trainText).not.toContain(leakedSecret);
    }
    expect(trainText).toContain("[REDACTED_CREDENTIAL]");
  });
});
