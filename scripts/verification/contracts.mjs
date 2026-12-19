import { relative, resolve } from "node:path";

export function protectedFile(path) {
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
    shards.flatMap((cases, index) =>
      cases.map((name) => JSON.stringify([index, name])),
    );
  const before = new Set(names(base));
  const after = new Set(names(head));
  return {
    removed: [...before].filter((name) => !after.has(name)).length,
    added: [...after].filter((name) => !before.has(name)).length,
  };
}
