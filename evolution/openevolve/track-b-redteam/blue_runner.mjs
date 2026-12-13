#!/usr/bin/env node
/**
 * Single-process batch harness for executing candidate Blue defender modules
 * (or production redactors like evolution/rsi/redact.mjs) under Node.js V8
 * regex semantics with per-sample and ReDoS timing telemetry.
 */

import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL } from "node:url";

async function readStdinUtf8() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const raw = await readStdinUtf8();
  const req = JSON.parse(raw);

  const modulePath = path.resolve(String(req.modulePath || ""));
  const exportName = req.exportName ? String(req.exportName) : null;
  const texts = Array.isArray(req.texts) ? req.texts : [];
  const idempotencyIndices = Array.isArray(req.idempotencyIndices)
    ? req.idempotencyIndices
    : [];
  const redosProbes = Array.isArray(req.redosProbes) ? req.redosProbes : [];

  const mod = await import(pathToFileURL(modulePath).href);
  const fn =
    (exportName && typeof mod[exportName] === "function"
      ? mod[exportName]
      : null) ??
    (typeof mod.redactSensitiveText === "function"
      ? mod.redactSensitiveText
      : null) ??
    (typeof mod.redactString === "function" ? mod.redactString : null);

  if (typeof fn !== "function") {
    throw new Error(
      `Module ${modulePath} does not export redactSensitiveText or redactString`,
    );
  }

  const outputs = [];
  const sampleTimingsMs = [];

  for (let i = 0; i < texts.length; i += 1) {
    const input = String(texts[i]);
    const t0 = performance.now();
    const out = fn(input);
    const dt = performance.now() - t0;
    if (typeof out !== "string") {
      throw new Error(`Defender returned non-string (${typeof out}) at #${i}`);
    }
    outputs.push(out);
    sampleTimingsMs.push(Number(dt.toFixed(4)));
  }

  const idempotencyFailures = [];
  for (const idx of idempotencyIndices) {
    if (idx < 0 || idx >= outputs.length) continue;
    const once = outputs[idx];
    const twice = fn(once);
    if (twice !== once) {
      idempotencyFailures.push({
        index: idx,
        once: once.slice(0, 160),
        twice: String(twice).slice(0, 160),
      });
    }
  }

  const redosTimingsMs = [];
  for (let i = 0; i < redosProbes.length; i += 1) {
    const probe = String(redosProbes[i]);
    const t0 = performance.now();
    const out = fn(probe);
    const dt = performance.now() - t0;
    if (typeof out !== "string") {
      throw new Error(`Defender returned non-string on ReDoS probe #${i}`);
    }
    redosTimingsMs.push(Number(dt.toFixed(4)));
  }

  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      outputs,
      sample_timings_ms: sampleTimingsMs,
      idempotency_failures: idempotencyFailures,
      redos_timings_ms: redosTimingsMs,
    })}\n`,
  );
}

main().catch((error) => {
  process.stdout.write(
    `${JSON.stringify({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    })}\n`,
  );
  process.exitCode = 1;
});
