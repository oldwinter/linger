import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DesktopUpdateGuardReport } from "@/features/auth/desktop-update";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";

import { DesktopUpdateTimeMachinePanel } from "./desktop-update-time-machine-panel";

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

async function show(overrides: Partial<DesktopUpdateGuardReport> = {}) {
  render(
    <DesktopUpdateTimeMachinePanel
      updateApi={{
        getGuardReport: async () => ({ ...report, ...overrides }),
        rollbackToPreviousVersion: vi.fn(),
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
  const action = zh ? "\u56de\u6eda\u81f3 0.8.0" : "Roll back to 0.8.0";

  it("names the incompatible candidate, including in the disabled button description", async () => {
    const card = await show();
    expect(screen.getByText(source)).toBeVisible();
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

  it("keeps a matching eligible version distinct from the upgrade record", async () => {
    const card = await show({
      rollback: {
        available: true,
        rollbackSafe: true,
        bundleVerified: true,
        targetVersion: "0.12.0",
      },
    });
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
  });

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
    expect(
      card.getByText(zh ? "\u6682\u65e0\u8bb0\u5f55" : "None listed"),
    ).toBeVisible();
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
    expect(
      screen.getByText(
        zh ? "\u5f53\u524d\u7248\u672c 0.13.0" : "Current version 0.13.0",
      ),
    ).toBeVisible();
    expect(card.getByRole("button", { name: action })).toBeDisabled();
  });

  it("treats an unconfirmed changelog baseline as a comparison", async () => {
    await show({ lastInstall: undefined, lastSeenChangelogVersion: "0.12.0" });
    expect(screen.queryByText(source)).toBeNull();
    expect(
      screen.getByText(
        zh
          ? "\u4ece 0.12.0 \u5230 0.13.0 \u7684\u66f4\u65b0"
          : "Updates from 0.12.0 to 0.13.0",
      ),
    ).toBeVisible();
  });
});
