import { describe, expect, it } from "vitest";

import type { TeamHubRuntimePresentationEventRecord } from "@/features/teamhub/teamhub-types";

import {
  classifyCommandString,
  classifyToolActivityKind,
  deriveLiveActivityKindFromPresentationEvents,
  normalizeRoomRunningActivityKind,
  normalizeRunningRoomActivitiesMap,
  resolveRoomActivityRingKind,
} from "./activity-ring-classifier";

function makeActivityStarted(
  ordinal: string,
  activityId: string,
  kind: "command" | "tool" | "read" | "response" | "recovery",
  title: string,
  command?: string,
): TeamHubRuntimePresentationEventRecord {
  return {
    event_ordinal: ordinal,
    segment_id: "seg-1",
    event: {
      type: "activity.started",
      activity_id: activityId,
      kind,
      title,
      ...(command !== undefined
        ? {
            content: [
              {
                format: "json",
                label: "Input",
                content: JSON.stringify({ command }),
              },
            ],
          }
        : {}),
    },
  };
}

function makeActivityFinished(
  ordinal: string,
  activityId: string,
  outcome: "succeeded" | "failed" | "canceled" | "declined" = "succeeded",
): TeamHubRuntimePresentationEventRecord {
  return {
    event_ordinal: ordinal,
    segment_id: "seg-1",
    event: {
      type: "activity.finished",
      activity_id: activityId,
      outcome,
    },
  };
}

describe("activity-ring-classifier", () => {
  describe("dedicated Python tools", () => {
    it.each([
      "python",
      "Python",
      "python3",
      "run_python",
      "python_exec",
      "exec_python",
      "execute_python",
      "code_interpreter",
      "jupyter",
      "ipython",
      "py_eval",
      "mcp__sandbox__run_python",
      "tools:python_interpreter",
    ])("classifies dedicated tool %s as python", (toolName) => {
      expect(classifyToolActivityKind({ toolName, activityKind: "tool" })).toBe(
        "python",
      );
    });
  });

  describe("shell commands executing Python", () => {
    it.each([
      "python main.py",
      "python3 analyze.py --verbose",
      "python3.11 -m http.server 8000",
      "/usr/bin/python3.12 script.py",
      "/usr/bin/env python3 app.py",
      "/usr/bin/env -S python3 -u worker.py",
      "FOO=1 BAR=baz python3 run.py",
      "cd app && python3 main.py",
      "mkdir -p out; python3 build.py",
      "cat data.json | python3 -m json.tool",
      "uv run python -m pytest",
      "uv run script.py",
      "uv run --with pandas --with numpy scripts/forecast.py",
      "poetry run python manage.py migrate",
      "poetry run pytest -q",
      "pipenv run python app.py",
      "conda run -n ml-env python train.py",
      "conda run --name analytics --no-capture-output report.py",
      "pytest -k smoke tests/",
      "ipython -c 'print(42)'",
      "pypy3 bench.py",
      "./scripts/export.py --csv",
      "scripts/transform.py",
      "timeout 30 python3 worker.py",
      "sudo -E python3 setup.py",
      'bash -lc "cd /tmp && python3 job.py"',
      "sh -c 'PYTHONPATH=src python3 -m pkg'",
    ])("detects python invocation: %s", (command) => {
      expect(classifyCommandString(command)).toBe("python");
      expect(
        classifyToolActivityKind({
          toolName: "Bash",
          activityKind: "command",
          command,
        }),
      ).toBe("python");
    });
  });

  describe("false-positive protection (must stay shell)", () => {
    it.each([
      'echo "python"',
      'echo "python3 main.py"',
      "grep python README.md",
      "grep -rn 'python3' src/",
      'git commit -m "python fix"',
      'git commit -m "fix script.py parser"',
      "ls python_docs",
      "ls -la scripts/app.py",
      "cat notes.txt",
      "cat script.py",
      "head -n 20 analyze.py",
      "rm -f tmp/script.py",
      "chmod +x ./script.py",
      "pnpm test && git status",
      "cargo test --workspace",
      "uv run bash -c 'ls -la'",
      "conda run -n dev ls",
      "# python3 comment only",
    ])("keeps shell classification for: %s", (command) => {
      expect(classifyCommandString(command)).toBe("shell");
      expect(
        classifyToolActivityKind({
          toolName: "Bash",
          activityKind: "command",
          command,
        }),
      ).toBe("shell");
    });
  });

  describe("shell tool names and non-shell tools", () => {
    it.each([
      "Bash",
      "bash",
      "sh",
      "zsh",
      "shell",
      "exec",
      "exec_command",
      "run_command",
      "terminal",
      "local_shell",
      "shell_command",
    ])("classifies shell tool %s with empty command as shell", (toolName) => {
      expect(classifyToolActivityKind({ toolName })).toBe("shell");
    });

    it("unwraps array-shaped commands with shell wrapper", () => {
      expect(
        classifyToolActivityKind({
          toolName: "exec_command",
          command: ["zsh", "-lc", "cd repo && python3 run.py"],
        }),
      ).toBe("python");
      expect(
        classifyToolActivityKind({
          toolName: "exec_command",
          command: ["bash", "-lc", "ls -la"],
        }),
      ).toBe("shell");
    });

    it("returns undefined for non-shell/non-python tools", () => {
      expect(
        classifyToolActivityKind({ toolName: "Read", activityKind: "read" }),
      ).toBeUndefined();
      expect(
        classifyToolActivityKind({
          toolName: "Edit",
          activityKind: "file_change",
        }),
      ).toBeUndefined();
      expect(
        classifyToolActivityKind({
          toolName: "WebSearch",
          activityKind: "search",
        }),
      ).toBeUndefined();
    });
  });

  describe("null and malformed payload guards", () => {
    it("handles null, undefined, and malformed inputs safely", () => {
      expect(classifyToolActivityKind(null)).toBeUndefined();
      expect(classifyToolActivityKind(undefined)).toBeUndefined();
      expect(
        classifyToolActivityKind({ toolName: 123, command: {} }),
      ).toBeUndefined();
      expect(classifyCommandString(null)).toBe("shell");
      expect(classifyCommandString(undefined)).toBe("shell");
      expect(classifyCommandString(42)).toBe("shell");
      expect(normalizeRoomRunningActivityKind("shell")).toBe("shell");
      expect(normalizeRoomRunningActivityKind("python")).toBe("python");
      expect(normalizeRoomRunningActivityKind("bash")).toBeUndefined();
      expect(normalizeRoomRunningActivityKind(null)).toBeUndefined();
      expect(normalizeRunningRoomActivitiesMap(null)).toEqual({});
      expect(normalizeRunningRoomActivitiesMap(undefined)).toEqual({});
      expect(normalizeRunningRoomActivitiesMap(["shell"])).toEqual({});
      expect(
        normalizeRunningRoomActivitiesMap({
          room_a: "shell",
          room_b: "python",
          room_bad: "malicious",
          room_null: null,
          "": "shell",
        }),
      ).toEqual({
        room_a: "shell",
        room_b: "python",
      });
    });
  });

  describe("live presentation event lifecycle and concurrency", () => {
    it("tracks thinking -> shell -> python -> thinking cleanly", () => {
      const e1 = makeActivityStarted("1", "a1", "command", "Bash", "ls -la");
      expect(deriveLiveActivityKindFromPresentationEvents([e1])).toBe("shell");

      const e2 = makeActivityFinished("2", "a1");
      expect(deriveLiveActivityKindFromPresentationEvents([e1, e2])).toBe(
        "thinking",
      );

      const e3 = makeActivityStarted(
        "3",
        "a2",
        "command",
        "Bash",
        "python3 analyze.py",
      );
      expect(deriveLiveActivityKindFromPresentationEvents([e1, e2, e3])).toBe(
        "python",
      );

      const e4 = makeActivityFinished("4", "a2", "failed");
      expect(
        deriveLiveActivityKindFromPresentationEvents([e1, e2, e3, e4]),
      ).toBe("thinking");
    });

    it("does not prematurely clear a still-open python tool when another finishes", () => {
      const pyStart = makeActivityStarted(
        "1",
        "py-1",
        "command",
        "Bash",
        "uv run forecast.py",
      );
      const shStart = makeActivityStarted(
        "2",
        "sh-1",
        "command",
        "Bash",
        "git status",
      );
      const shEnd = makeActivityFinished("3", "sh-1");

      expect(
        deriveLiveActivityKindFromPresentationEvents([pyStart, shStart]),
      ).toBe("shell");
      expect(
        deriveLiveActivityKindFromPresentationEvents([pyStart, shStart, shEnd]),
      ).toBe("python");
    });

    it("ignores phase-* composition stubs, response phases, and clears on stopped", () => {
      const composePhase = makeActivityStarted(
        "1",
        "phase-1",
        "tool",
        "compose_command",
      );
      expect(deriveLiveActivityKindFromPresentationEvents([composePhase])).toBe(
        "thinking",
      );

      const shellStart = makeActivityStarted(
        "2",
        "act-1",
        "command",
        "Bash",
        "pnpm test",
      );
      const stopped: TeamHubRuntimePresentationEventRecord = {
        event_ordinal: "3",
        segment_id: "seg-1",
        event: {
          type: "status.changed",
          status: "stopped",
          outcome: "completed",
        },
      };
      expect(
        deriveLiveActivityKindFromPresentationEvents([
          null,
          undefined,
          shellStart,
          stopped,
        ]),
      ).toBe("thinking");
    });

    it("prefers live SSE events over snapshot fallback when available", () => {
      const pyStart = makeActivityStarted(
        "1",
        "py-1",
        "command",
        "Bash",
        "python3 run.py",
      );
      expect(
        resolveRoomActivityRingKind({
          liveEvents: [pyStart],
          snapshotKind: "shell",
        }),
      ).toBe("python");

      expect(
        resolveRoomActivityRingKind({
          liveEvents: undefined,
          snapshotKind: "shell",
        }),
      ).toBe("shell");

      expect(
        resolveRoomActivityRingKind({
          liveEvents: [],
          snapshotKind: "python",
        }),
      ).toBe("python");
    });
  });
});
