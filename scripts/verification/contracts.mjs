import { relative, resolve } from "node:path";

import accepted from "./accepted-cases.json" with { type: "json" };

const protectedPaths = new Set([
  ...[
    ...accepted.unit,
    ...accepted.document,
    ...accepted.harness,
    ...accepted.property,
  ].map((id) => id.split(" › ")[0]),
  "apps/computer/local-daemon/internal/privacy/regression_property_test.go",
  "apps/computer/local-daemon/internal/daemon/operation_start_accepted_test.go",
  "apps/computer/local-daemon/internal/daemon/core_regression_property_test.go",
  "apps/teamhub/tests/integration/automation_codex_audit_fixes_test.go",
  "apps/teamhub/tests/integration/automation_event_listener_audit_test.go",
  "apps/teamhub/tests/integration/unified_document_semantic_mutation_service_test.go",
  "apps/teamhub/tests/integration/task_delegation_lifecycle_test.go",
  "apps/teamhub/tests/integration/room_document_append_storage_test.go",
  "apps/teamhub/tests/integration/offline_replay_test.go",
  "apps/teamhub/tests/integration/testdata/agent_skill_directory.sql",
  "apps/web/src/test/setup.ts",
  "apps/web/static-host.mjs",
  "apps/web/build-assets.mjs",
  "apps/node-services/tests/wait-for-interval.ts",
  "scripts/ci/check-changed-files.sh",
  "evolution/guards/run-tear-suite.mjs",
  "evolution/evaluator-guard.mjs",
  "AGENTS.md",
  "CLAUDE.md",
  "docs/agent-verification.md",
]);

export function protectedFile(path) {
  if (protectedPaths.has(path)) return true;
  if (
    /^(?:apps\/(?:web|node-services)\/)?(?:vite(?:st)?\..*\.ts|package\.json)$/.test(
      path,
    )
  )
    return true;
  return /^(?:tests\/|apps\/web\/e2e\/|apps\/node-services\/tests\/document\/realtime-e2e-|apps\/teamhub\/scripts\/with-test-database\.sh$|e2e\/|e2e(?:\.real)?\.config\.ts$|scripts\/verification\/|\.agents\/skills\/(?:document-durability|runner-operation-lifecycle)\/|\.github\/(?:workflows\/|actions\/setup\/|CODEOWNERS$)|\.codex\/hooks\.json$|\.claude\/settings\.json$|package\.json$|pnpm-lock\.yaml$|Makefile$)/i.test(
    path,
  );
}

export function editDecision(event, root) {
  const codex = event.tool_name === "apply_patch";
  const input = event.tool_input ?? {};
  const paths = codex
    ? [
        ...String(input.command ?? "").matchAll(
          /^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/gm,
        ),
      ].map((m) => m[1])
    : [input.file_path];
  const protectedPaths = paths.filter(
    (file) =>
      !file ||
      protectedFile(
        relative(root, resolve(event.cwd || root, file)).replaceAll("\\", "/"),
      ),
  );
  if (paths.length && !protectedPaths.length) return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: codex ? "deny" : "ask",
      permissionDecisionReason:
        "Review the affected verification contract and confirm the change before editing. " +
        (codex
          ? "Codex cannot ask here. Show the patch and have the maintainer apply the approved change manually. "
          : "") +
        (protectedPaths.join(", ") || "Unrecognized edit payload."),
    },
  };
}

export function reviewedPaths(files) {
  return files
    .flatMap((file) => [file.filename, file.previous_filename])
    .filter((path) => path && protectedFile(path));
}

// Compare the base inventory to *data* from the PR. Never load its JS in a
// privileged context or interpolate titles into a workflow command.
export function inventoryChanges(base, head) {
  const names = (shards) =>
    Object.entries(shards).flatMap(([index, cases]) =>
      cases.map((name) => JSON.stringify([index, name])),
    );
  const counts = new Map();
  for (const name of names(base)) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const name of names(head)) counts.set(name, (counts.get(name) ?? 0) - 1);
  let removed = 0;
  let added = 0;
  for (const count of counts.values()) {
    if (count > 0) removed += count;
    else added -= count;
  }
  return { removed, added };
}
