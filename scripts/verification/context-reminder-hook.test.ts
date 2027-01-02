import path from "node:path";
import { describe, expect, it } from "vitest";

import { buildContextReminder } from "./context-reminder-hook.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

describe("context-reminder-hook", () => {
  it("emits formal verification and architecture reminders for matching Edit paths", () => {
    const out = buildContextReminder(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        cwd: REPO_ROOT,
        tool_input: {
          file_path: path.join(
            REPO_ROOT,
            "apps/node-services/src/document/realtime-session.ts",
          ),
        },
      },
      REPO_ROOT,
    );
    expect(out.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
    expect(out.hookSpecificOutput?.additionalContext).toContain(
      "document-durability",
    );
    expect(out.hookSpecificOutput?.additionalContext).toContain(
      "apps/node-services/src/document/AGENTS.md",
    );
  });

  it("emits formal gate reminders for Codex apply_patch payloads", () => {
    const out = buildContextReminder(
      {
        hook_event_name: "PreToolUse",
        tool_name: "apply_patch",
        cwd: REPO_ROOT,
        tool_input: {
          command: [
            "*** Begin Patch",
            "*** Update File: apps/computer/local-daemon/internal/privacy/airlock_proxy.go",
            "*** End Patch",
          ].join("\n"),
        },
      },
      REPO_ROOT,
    );
    expect(out.hookSpecificOutput?.additionalContext).toContain(
      "privacy-airlock-strict",
    );
    expect(out.hookSpecificOutput?.additionalContext).toContain(
      "docs/architecture/computer/",
    );
  });

  it("matches real subdirectory paths for inferencepool, localmodels proxies, and native codex communication", () => {
    const cases = [
      [
        "apps/teamhub/internal/enterprise/service/inference_pool_service.go",
        "inferencepool-quotamath-gobra",
      ],
      [
        "apps/computer/local-daemon/internal/localmodels/byok_proxy.go",
        "privacy-airlock-strict",
      ],
      [
        "apps/computer/local-daemon/internal/localmodels/external_gateway_proxy.go",
        "privacy-airlock-strict",
      ],
      [
        "apps/computer/local-daemon/internal/provider/native/codex_communication.go",
        "run-communication-safety",
      ],
      [
        "apps/computer/local-daemon/internal/provider/native/codex_events.go",
        "run-communication-safety",
      ],
    ] as const;
    for (const [rel, expectedSkill] of cases) {
      const out = buildContextReminder(
        {
          hook_event_name: "PreToolUse",
          tool_name: "Edit",
          cwd: REPO_ROOT,
          tool_input: { file_path: path.join(REPO_ROOT, rel) },
        },
        REPO_ROOT,
      );
      expect(out.hookSpecificOutput?.additionalContext).toContain(
        expectedSkill,
      );
    }
  });

  it("emits glossary reminder for web/desktop UI and top-level docs edits", () => {
    const out = buildContextReminder(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        cwd: REPO_ROOT,
        tool_input: {
          file_path: path.join(
            REPO_ROOT,
            "apps/web/src/i18n/locales/en/common.json",
          ),
        },
      },
      REPO_ROOT,
    );
    expect(out.hookSpecificOutput?.additionalContext).toContain("GLOSSARY.md");
  });

  it("returns empty object (negative control) for unrelated repository files", () => {
    const out = buildContextReminder(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        cwd: REPO_ROOT,
        tool_input: {
          file_path: path.join(REPO_ROOT, "GLOSSARY.md"),
        },
      },
      REPO_ROOT,
    );
    expect(out).toEqual({});
  });
});
