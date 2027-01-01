import { relative, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const FORMAL_MODEL_RULES = [
  {
    skill: "cross-tenant-account-cache-isolation",
    pattern:
      /^apps\/computer\/local-daemon\/internal\/provider\/(?:quota_cooldown|antigravity_(?:identity|quota|lkg_cache))\.go$/,
  },
  {
    skill: "document-durability",
    pattern:
      /^apps\/node-services\/src\/document\/(?:realtime-session|realtime-durability|realtime-durability-batches|realtime-preflight|document-changes|bodies|connection-disconnects|realtime)\.ts$/,
  },
  {
    skill: "inferencepool-quotamath-gobra",
    pattern:
      /^apps\/teamhub\/internal\/enterprise\/(?:inferencepool\/(?:quotamath\/|quota\.go$|scheduler\.go$|proxy\.go$)|service\/inference_pool_service\.go$)/,
  },
  {
    skill: "privacy-airlock-strict",
    pattern:
      /^apps\/computer\/local-daemon\/internal\/(?:privacy\/|localmodels\/(?:byok_proxy|external_gateway_proxy)\.go$)/,
  },
  {
    skill: "quiet-wake-delivery",
    pattern:
      /^apps\/teamhub\/internal\/(?:reminder\/(?:quiet_wake|tracking_items|wake_guard|execution_guard|computer_authority|grant_reference|service)\.go$|store\/queries\/(?:quiet_wake|reminder|thread_room)\.sql$)/,
  },
  {
    skill: "run-communication-safety",
    pattern:
      /^apps\/computer\/local-daemon\/internal\/(?:runcommunication\/client\.go$|provider\/native\/codex_(?:communication|events)\.go$|permission\/reviewer\.go$)/,
  },
  {
    skill: "runner-operation-lifecycle",
    pattern:
      /^(?:apps\/node-services\/src\/agent\/runner-gateway\/(?:runner-operation|runner-operations|runner-connections|runner-model-invocation|model-queue|adaptive-limit)\.ts$|apps\/computer\/local-daemon\/internal\/daemon\/(?:connection|operation_start|operation_ledger|operations)\.go$)/,
  },
];

const GLOSSARY_PATTERN =
  /^(?:apps\/web\/src\/|apps\/desktop\/src\/|docs\/(?!architecture\/))/;

const ARCHITECTURE_DOC_RULES = [
  { prefix: "apps/desktop/", doc: "docs/architecture/desktop/" },
  { prefix: "apps/teamhub/", doc: "docs/architecture/teamhub/" },
  { prefix: "apps/computer/", doc: "docs/architecture/computer/" },
  {
    prefix: "packages/local-installation/",
    doc: "docs/architecture/local-installation/",
  },
  {
    prefix: "apps/node-services/src/agent/",
    doc: "docs/architecture/node-services-agent/",
  },
  {
    prefix: "apps/node-services/src/document/",
    doc: "apps/node-services/src/document/AGENTS.md",
  },
  { prefix: "apps/node-services/", doc: "docs/architecture/node-services/" },
  { prefix: "apps/voice-runtime/", doc: "docs/architecture/voice-runtime/" },
  {
    prefix: "apps/linger-installer/",
    doc: "docs/architecture/linger-installer/",
  },
  {
    prefix: "apps/web/src/features/library/",
    doc: "apps/web/src/features/library/AGENTS.md",
  },
  {
    prefix: "apps/web/src/features/rooms/documents/",
    doc: "apps/web/src/features/rooms/documents/AGENTS.md",
  },
  { prefix: "apps/web/", doc: "apps/web/AGENTS.md" },
  { prefix: "apps/teamhub-cli/", doc: "apps/teamhub-cli/AGENTS.md" },
  { prefix: "scripts/", doc: "scripts/AGENTS.md" },
];

export function extractTargetPaths(event, root) {
  const input = event?.tool_input ?? {};
  const rawPaths =
    event?.tool_name === "apply_patch"
      ? [
          ...String(input.command ?? "").matchAll(
            /^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/gm,
          ),
        ].map((match) => match[1])
      : [input.file_path];
  return rawPaths
    .filter((file) => typeof file === "string" && file.length > 0)
    .map((file) =>
      relative(root, resolve(event?.cwd || root, file)).replaceAll("\\", "/"),
    )
    .filter((rel) => rel && !rel.startsWith("../") && rel !== "..");
}

export function buildContextReminder(event, root) {
  const paths = extractTargetPaths(event, root);
  if (paths.length === 0) return {};

  const formalModels = new Set();
  let needsGlossary = false;
  const archDocs = new Set();

  for (const rel of paths) {
    for (const rule of FORMAL_MODEL_RULES) {
      if (rule.pattern.test(rel)) formalModels.add(rule.skill);
    }
    if (GLOSSARY_PATTERN.test(rel)) needsGlossary = true;
    for (const rule of ARCHITECTURE_DOC_RULES) {
      if (rel.startsWith(rule.prefix)) {
        archDocs.add(rule.doc);
        break;
      }
    }
  }

  const lines = [];
  if (formalModels.size > 0) {
    const list = [...formalModels].sort();
    lines.push(
      `Formal verification gate applies (${list.join(", ")}): read .agents/skills/<model>/SKILL.md and run its check.mjs or pnpm formal:check.`,
    );
  }
  if (needsGlossary) {
    lines.push(
      "Product naming check: follow GLOSSARY.md (Mobile App, Relay, Pairing, Bean).",
    );
  }
  if (archDocs.size > 0) {
    lines.push(
      `Subtree architecture reference available at ${[...archDocs].sort().join(", ")}.`,
    );
  }

  if (lines.length === 0) return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext: lines.join(" "),
    },
  };
}

const isCli =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);

if (isCli) {
  try {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
    }).trim();
    const event = JSON.parse(readFileSync(0, "utf8"));
    process.stdout.write(JSON.stringify(buildContextReminder(event, root)));
  } catch {
    process.stdout.write("{}");
  }
}
