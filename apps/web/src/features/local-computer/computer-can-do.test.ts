import { describe, expect, it } from "vitest";

import {
  computerPermissionActionLabel,
  computerPermissionName,
  computerPermissionStateLabel,
  computerSubjectName,
  nextComputerPermissionStep,
  nextDesktopPermissionStep,
  summarizeComputerPermissions,
} from "./computer-can-do";

describe("what a Mac can do", () => {
  it("asks macOS when not determined, opens Settings when denied, then relaunches", () => {
    expect(
      nextComputerPermissionStep("linger", {
        id: "screen_recording",
        prompt: "available",
        relaunch_required: false,
        state: "not_determined",
      }),
    ).toEqual({
      action: "prompt",
      permission: "screen_recording",
      subject: "linger",
    });
    expect(
      computerPermissionActionLabel({
        action: "prompt",
        permission: "screen_recording",
        subject: "linger",
      }),
    ).toBe("Ask macOS for Screen Recording");
    // Denied permissions must open System Settings instead of repeating a silent prompt.
    expect(
      nextComputerPermissionStep("linger", {
        id: "accessibility",
        prompt: "available",
        relaunch_required: false,
        state: "denied",
      }),
    ).toEqual({
      action: "open_settings",
      permission: "accessibility",
      subject: "linger",
    });
    expect(
      nextComputerPermissionStep("computer_use", {
        id: "accessibility",
        prompt: "settings_only",
        relaunch_required: false,
        state: "denied",
      })?.action,
    ).toBe("open_settings");
    expect(
      nextComputerPermissionStep("linger", {
        id: "accessibility",
        prompt: "available",
        relaunch_required: true,
        state: "granted",
      })?.action,
    ).toBe("relaunch");
    expect(
      nextComputerPermissionStep("linger", {
        id: "accessibility",
        prompt: "available",
        relaunch_required: false,
        state: "granted",
      }),
    ).toBeUndefined();
  });

  it("maps extended local Desktop permission steps and summarizes core readiness", () => {
    expect(
      nextDesktopPermissionStep({
        id: "automation",
        prompt: "available",
        relaunch_required: false,
        state: "not_determined",
      }),
    ).toEqual({
      action: "prompt",
      permission: "automation",
      subject: "linger",
    });
    expect(
      nextDesktopPermissionStep({
        id: "app_management",
        prompt: "settings_only",
        relaunch_required: false,
        state: "unknown",
      }),
    ).toEqual({
      action: "open_settings",
      permission: "app_management",
      subject: "linger",
    });
    expect(
      summarizeComputerPermissions({
        host: "desktop",
        platform: "darwin",
        subjects: [
          {
            permissions: [
              {
                id: "screen_recording",
                prompt: "available",
                relaunch_required: true,
                state: "denied",
              },
              {
                id: "accessibility",
                prompt: "available",
                relaunch_required: false,
                state: "granted",
              },
            ],
            subject: "linger",
          },
        ],
      }),
    ).toEqual({
      attention: 1,
      granted: 1,
      relaunchRequired: true,
      total: 2,
    });
  });

  it("resolves known extended permissions and falls back safely for unknown enums", () => {
    expect(computerPermissionName("microphone")).toBe("Microphone");
    expect(computerPermissionName("app_management")).toBe("App Management");
    expect(computerPermissionName("full_disk_access")).toBe("full_disk_access");
    expect(computerPermissionName("camera")).toBe("camera");
    expect(computerPermissionName("")).toBe("Unknown");
    expect(computerSubjectName("helper_daemon")).toBe("helper_daemon");
    expect(computerSubjectName("")).toBe("Unknown");
    expect(computerPermissionStateLabel("restricted" as never)).toBe(
      "restricted",
    );
    expect(computerPermissionStateLabel("" as never)).toBe("Unknown");
  });

  it("ignores null subjects and null permission entries when summarizing (#1437)", () => {
    expect(
      summarizeComputerPermissions({
        host: "desktop",
        platform: "darwin",
        subjects: [
          null as never,
          {
            permissions: [
              null as never,
              {
                id: "screen_recording",
                prompt: "available",
                relaunch_required: false,
                state: "granted",
              },
            ],
            subject: "linger",
          },
        ],
      }),
    ).toEqual({
      attention: 0,
      granted: 1,
      relaunchRequired: false,
      total: 1,
    });
  });
});
