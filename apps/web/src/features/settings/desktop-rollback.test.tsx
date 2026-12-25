import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopRollbackResult,
  DesktopRollbackUnavailableReason,
  DesktopUpdateGuardReport,
} from "@/features/auth/desktop-update";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";

import {
  type DesktopUpdateTimeMachineBridge,
  DesktopUpdateTimeMachinePanel,
} from "./desktop-update-time-machine-panel";

afterEach(resetLanguageForTest);

const report: DesktopUpdateGuardReport = {
  currentVersion: "0.13.0",
  shellVersion: "0.13.0",
  channel: "stable",
  upgradedFrom: "0.12.0",
  lastInstall: {
    version: "0.13.0",
    previousVersion: "0.12.0",
    installedAt: "2026-12-22T16:32:44Z",
    forced: false,
    interruptedRuns: 0,
  },
  daemonTelemetry: {
    attached: false,
    detachedDaemonsKept: 0,
    keptActiveOperations: 0,
    pendingBinaryRotation: false,
    autoResumedTasks: 0,
  },
  rollback: {
    available: false,
    rollbackSafe: false,
    bundleVerified: false,
    reason: "schema_incompatible",
    targetVersion: "0.8.0",
  },
  history: [],
};

const eligible = {
  available: true,
  rollbackSafe: true,
  bundleVerified: true,
  targetVersion: "0.8.0",
};

async function show(
  overrides: Partial<DesktopUpdateGuardReport> = {},
  bridge: Pick<DesktopUpdateTimeMachineBridge, "rollbackToPreviousVersion"> = {
    rollbackToPreviousVersion: vi.fn(),
  },
) {
  render(
    <DesktopUpdateTimeMachinePanel
      updateApi={{
        getGuardReport: async () => ({ ...report, ...overrides }),
        ...bridge,
      }}
    />,
  );
  const card = await screen.findByTestId("desktop-updates-rollback-card");
  expect(card).not.toHaveTextContent(
    /previous (release|version)|verified|\u4e0a\u4e00(?:\u4e2a)?\u7248\u672c|\u5df2\u6821\u9a8c/iu,
  );
  return within(card);
}

describe.each(["en", "zh-CN"] as const)("About rollback in %s", (lang) => {
  beforeEach(() => setLanguage(lang));

  const zh = lang === "zh-CN";
  const source = zh
    ? "\u5df2\u4ece 0.12.0 \u5347\u7ea7\u81f3 0.13.0"
    : "Upgraded from 0.12.0 to 0.13.0";
  const candidate = zh
    ? "\u672c\u673a\u56de\u6eda\u5019\u9009"
    : "Local rollback candidate";
  const different = zh
    ? "\u672c\u673a\u4fdd\u7559\u7684\u56de\u6eda\u7248\u672c\u4e0e\u5347\u7ea7\u524d\u7684\u7248\u672c\u4e0d\u540c\u3002"
    : "The version kept on this computer differs from the one you upgraded from.";
  const action = zh ? "\u56de\u6eda\u81f3 0.8.0" : "Roll back to 0.8.0";

  it("names the incompatible candidate, including in the disabled button description", async () => {
    const card = await show();
    expect(screen.getByText(source)).toBeVisible();
    expect(card.getByText(different)).toBeVisible();
    expect(card.getByText(candidate)).toBeVisible();
    expect(card.getByText("0.8.0")).toBeVisible();
    const button = card.getByRole("button", { name: action });
    expect(button).toBeDisabled();
    const reason = card.getByTestId("desktop-updates-rollback-disabled-reason");
    expect(reason).toBeVisible();
    expect(reason).toHaveTextContent(
      zh ? /\u672c\u5730\u6570\u636e\u5e93/ : /local database/,
    );
    expect(reason).toHaveTextContent("0.8.0");
    expect(reason).not.toHaveTextContent("0.12.0");
    expect(button).toHaveAccessibleDescription(reason.textContent);
  });

  it.each([
    "bundle_integrity_failed",
    "shell_incompatible",
    "previous_denylisted",
    "rollback_unsafe",
    "active_operations",
    "update_in_progress",
  ] as const)("names the candidate when blocked by %s", async (reason) => {
    const card = await show({ rollback: { ...report.rollback, reason } });
    const button = card.getByRole("button", { name: action });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/0\.8\.0/);
    expect(button).not.toHaveAccessibleDescription(/0\.12\.0/);
  });

  it.each(["0.12.0", " 0.12.0 "])(
    "does not flag a matching version %j",
    async (targetVersion) => {
      const card = await show({
        rollback: { ...eligible, targetVersion },
      });
      expect(card.queryByText(different)).toBeNull();
      expect(screen.getByText(source)).toBeVisible();
      expect(card.getByText(candidate)).toBeVisible();
      expect(
        card.getByRole("button", {
          name: zh ? "\u56de\u6eda\u81f3 0.12.0" : "Roll back to 0.12.0",
        }),
      ).toBeEnabled();
      expect(
        card.queryByTestId("desktop-updates-rollback-disabled-reason"),
      ).toBeNull();
    },
  );

  it("does not substitute the upgrade source for a missing candidate", async () => {
    const card = await show({
      rollback: {
        available: false,
        rollbackSafe: false,
        bundleVerified: false,
        reason: "no_previous_release",
      },
    });
    expect(screen.getByText(source)).toBeVisible();
    expect(card.getByText(zh ? "\u6682\u65e0" : "None")).toBeVisible();
    expect(card.queryByText(different)).toBeNull();
    const button = card.getByRole("button", {
      name: zh ? "\u7248\u672c\u56de\u6eda" : "Version Rollback",
    });
    expect(button).toBeDisabled();
    expect(button).not.toHaveAccessibleDescription(/0\.12\.0/);
    expect(card.queryByText(/0\.12\.0/)).toBeNull();
  });

  it("does not infer an upgrade source from the candidate", async () => {
    const card = await show({
      upgradedFrom: undefined,
      lastInstall: undefined,
    });
    expect(card.queryByText(different)).toBeNull();
    expect(
      screen.getByText(
        zh ? "\u5f53\u524d\u7248\u672c 0.13.0" : "Current version 0.13.0",
      ),
    ).toBeVisible();
    expect(card.getByRole("button", { name: action })).toBeDisabled();
  });

  it("treats an unconfirmed changelog baseline as a comparison", async () => {
    const card = await show({
      lastInstall: undefined,
      lastSeenChangelogVersion: "0.12.0",
    });
    expect(card.queryByText(different)).toBeNull();
    expect(screen.queryByText(source)).toBeNull();
    expect(
      screen.getByText(
        zh
          ? "\u4ece 0.12.0 \u5230 0.13.0 \u7684\u66f4\u65b0"
          : "Updates from 0.12.0 to 0.13.0",
      ),
    ).toBeVisible();
  });

  const localReasons = [
    [
      "schema_incompatible",
      zh
        ? "\u672c\u5730\u6570\u636e\u5e93\u4e0e\u672c\u673a\u4fdd\u7559\u7684\u56de\u6eda\u7248\u672c\u4e0d\u517c\u5bb9\u3002"
        : "The local database is incompatible with the version saved for rollback on this computer.",
    ],
    [
      "shell_incompatible",
      zh
        ? "\u672c\u673a\u4fdd\u7559\u7684\u56de\u6eda\u7248\u672c\u4e0e\u5f53\u524d\u7684 LingerX \u684c\u9762\u7aef\u4e0d\u517c\u5bb9\u3002"
        : "The version saved for rollback on this computer is incompatible with the installed LingerX desktop app.",
    ],
    [
      "previous_denylisted",
      zh
        ? "\u672c\u673a\u4fdd\u7559\u7684\u56de\u6eda\u7248\u672c\u672a\u901a\u8fc7\u542f\u52a8\u68c0\u67e5\u3002"
        : "The version saved for rollback on this computer failed a startup check.",
    ],
  ] as const;

  it.each(localReasons)(
    "identifies the local copy without a target for %s",
    async (reason, message) => {
      const card = await show({
        rollback: { ...report.rollback, reason, targetVersion: undefined },
      });
      const button = card.getByRole("button");
      const notice = card.getByTestId(
        "desktop-updates-rollback-disabled-reason",
      );
      expect(button).toBeDisabled();
      expect(notice).toBeVisible();
      expect(notice).toHaveTextContent(message);
      expect(button).toHaveAccessibleDescription(notice.textContent);
      expect(card.queryByText(/0\.12\.0/)).toBeNull();
    },
  );

  it.each(["not_available", undefined, "future_policy"] as const)(
    "names the known candidate for disabled reason %s",
    async (reason) => {
      const card = await show({
        rollback: {
          ...report.rollback,
          reason: reason as DesktopRollbackUnavailableReason | undefined,
        },
      });
      const button = card.getByRole("button", { name: action });
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(
        zh
          ? /\u65e0\u6cd5\u56de\u6eda\u81f3 0\.8\.0/
          : /Cannot roll back to 0\.8\.0/,
      );
      expect(button).not.toHaveAccessibleDescription(/future_policy|0\.12\.0/);
    },
  );

  it("keeps the candidate disabled when the bridge has no rollback action", async () => {
    const card = await show({ rollback: eligible }, {});
    const button = card.getByRole("button", { name: action });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/0\.8\.0/);
  });

  it.each([undefined, "  "])(
    "rejects an absent or empty target %j even if marked eligible",
    async (targetVersion) => {
      const card = await show({ rollback: { ...eligible, targetVersion } });
      expect(card.getByText(zh ? "\u6682\u65e0" : "None")).toBeVisible();
      expect(card.queryByText(different)).toBeNull();
      expect(card.getByRole("button")).toBeDisabled();
      expect(card.getByRole("button")).not.toHaveAccessibleDescription(
        /0\.12\.0/,
      );
    },
  );

  const failure = zh
    ? "\u672a\u80fd\u5b8c\u6210\u56de\u6eda\u3002"
    : "Could not complete the rollback.";
  it.each([
    ...localReasons,
    [
      "no_previous_release",
      zh
        ? "\u672c\u673a\u672a\u627e\u5230\u56de\u6eda\u5019\u9009\u7248\u672c"
        : "No rollback candidate was found",
    ],
    [
      "rollback_unsafe",
      zh
        ? "\u6570\u636e\u5e93\u7ed3\u6784\u53d8\u66f4"
        : "database schema updates",
    ],
    [
      "bundle_integrity_failed",
      zh
        ? "\u672a\u901a\u8fc7\u5b8c\u6574\u6027\u6821\u9a8c"
        : "failed verification",
    ],
    [
      "update_in_progress",
      zh
        ? "\u8bf7\u7b49\u5f85\u5f53\u524d\u66f4\u65b0"
        : "Wait until the active update",
    ],
    [
      "active_operations",
      zh ? "\u8bed\u97f3\u4f1a\u8bdd" : "running tasks and voice sessions",
    ],
    [
      "not_available",
      zh
        ? "\u5f53\u524d\u5b89\u88c5\u65b9\u5f0f\u6682\u4e0d\u652f\u6301\u7248\u672c\u56de\u6eda"
        : "Version rollback is unavailable",
    ],
    [
      "invalid_request",
      zh
        ? "\u53ea\u80fd\u9009\u62e9\u672c\u673a\u4fdd\u7559\u7684\u56de\u6eda\u5019\u9009\u7248\u672c"
        : "Only the local rollback candidate",
    ],
    [
      "rollback_failed",
      zh ? "\u672a\u80fd\u6062\u590d" : "could not be restored",
    ],
    ["future_code", failure],
    ["exception", failure],
  ] as const)(
    "confirms only the candidate and localizes %s without stale or raw details",
    async (code, message) => {
      const rollbackToPreviousVersion = vi.fn(
        async (): Promise<DesktopRollbackResult> => {
          if (code === "exception") throw new Error("PRIVATE_DETAIL");
          return {
            ok: false,
            code,
            message: "PRIVATE_DETAIL",
            manualRecoveryHint: "PRIVATE_HINT",
          } as DesktopRollbackResult;
        },
      );
      const card = await show(
        { rollback: eligible },
        { rollbackToPreviousVersion },
      );
      const button = card.getByRole("button", { name: action });
      expect(button).toBeEnabled();
      fireEvent.click(button);
      const dialog = await screen.findByRole("dialog");
      expect(dialog).not.toHaveTextContent("0.12.0");
      expect(
        within(dialog).getByText(
          zh
            ? "\u5c06\u4ece LingerX 0.13.0 \u56de\u6eda\u81f3 0.8.0\u3002"
            : "Switch from LingerX 0.13.0 back to 0.8.0.",
        ),
      ).toBeVisible();
      const checkbox = within(dialog).getByRole("checkbox", {
        name: /0\.8\.0/,
      });
      const confirm = within(dialog).getByRole("button", {
        name: zh ? "\u786e\u8ba4\u56de\u6eda" : "Confirm rollback",
      });
      expect(confirm).toBeDisabled();
      expect(rollbackToPreviousVersion).not.toHaveBeenCalled();
      fireEvent.click(checkbox);
      expect(confirm).toBeEnabled();
      fireEvent.click(confirm);
      const alert = await within(dialog).findByRole("alert");
      expect(rollbackToPreviousVersion).toHaveBeenCalledExactlyOnceWith();
      expect(alert).toBeVisible();
      expect(alert).toHaveTextContent(message);
      expect(alert).not.toHaveTextContent(
        /0\.8\.0|0\.12\.0|0\.13\.0|PRIVATE_|future_code/,
      );
      expect(
        card.getByTestId("desktop-updates-rollback-feedback").textContent,
      ).toBe(alert.textContent);
    },
  );
});
