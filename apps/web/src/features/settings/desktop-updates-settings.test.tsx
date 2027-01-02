import { StrictMode } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DesktopUpdateGuardReport } from "@/features/auth/desktop-update";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { DesktopUpdatesSettings } from "./desktop-updates-settings";
import { desktopUpdatesSettingsMessages } from "./desktop-updates-settings.messages";

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  resetLanguageForTest();
});

describe("DesktopUpdatesSettings", () => {
  it("renders nothing when the desktop bridge is absent", () => {
    const { container } = render(<DesktopUpdatesSettings />);
    expect(container.firstChild).toBeNull();
  });

  it("renders nothing on older desktop builds that lack autoInstallUpdatesWhenIdle", async () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ preventSleep: false })),
        set: vi.fn(async () => ({ preventSleep: false })),
      },
    };
    const { container } = render(<DesktopUpdatesSettings />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.firstChild).toBeNull();
  });

  it("reads, toggles, and syncs autoInstallUpdatesWhenIdle via desktop IPC", async () => {
    let listener:
      | ((settings: { autoInstallUpdatesWhenIdle?: boolean }) => void)
      | undefined;
    const set = vi.fn(
      async (patch: { autoInstallUpdatesWhenIdle: boolean }) => ({
        autoInstallUpdatesWhenIdle: patch.autoInstallUpdatesWhenIdle,
      }),
    );
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
        set,
        onChange: (
          cb: (settings: { autoInstallUpdatesWhenIdle?: boolean }) => void,
        ) => {
          listener = cb;
          return () => {
            listener = undefined;
          };
        },
      },
    };

    render(<DesktopUpdatesSettings />);
    const toggle = await screen.findByRole("switch", {
      name: "Auto-install updates when idle",
    });
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(set).toHaveBeenCalledWith({ autoInstallUpdatesWhenIdle: false });
      expect(toggle).not.toBeChecked();
    });

    act(() => {
      listener?.({ autoInstallUpdatesWhenIdle: true });
    });
    expect(toggle).toBeChecked();
  });

  it("shows waiting-for-idle banner with Update now and Cancel waiting actions", async () => {
    const installNow = vi.fn(async () => {});
    const cancelWait = vi.fn(async () => {});
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
        set: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
      },
      update: {
        getState: vi.fn(async () => ({
          kind: "waiting",
          version: "0.4.0",
        })),
        installNow,
        cancelWait,
      },
    };

    render(<DesktopUpdatesSettings />);
    expect(
      await screen.findByText(
        "Waiting for running tasks to become idle before automatically updating to 0.4.0.",
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() => expect(installNow).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole("button", { name: "Cancel waiting" }));
    await waitFor(() => expect(cancelWait).toHaveBeenCalledOnce());
  });

  it("renders Chinese localized copy when language is zh-CN", async () => {
    await setLanguage("zh-CN");
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
        set: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
      },
      update: {
        getState: vi.fn(async () => ({
          kind: "waiting",
          version: "0.4.0",
          scope: "backend",
        })),
      },
    };

    render(<DesktopUpdatesSettings />);
    expect(
      await screen.findByRole("switch", {
        name: zhCN.desktopUpdatesSettings.autoInstallLabel,
      }),
    ).toBeChecked();
    expect(
      screen.getByText(zhCN.desktopUpdatesSettings.waitingForIdleServices),
    ).toBeInTheDocument();
  });

  it("renders Time-Machine panel, enforces double confirmation for rollbackSafe:true rollback, and invokes zero-arg rollback IPC", async () => {
    const safeReport: DesktopUpdateGuardReport = {
      currentVersion: "0.4.0",
      shellVersion: "0.4.0",
      channel: "stable",
      upgradedFrom: "0.3.9",
      daemonTelemetry: {
        attached: true,
        detachedDaemonsKept: 1,
        keptActiveOperations: 0,
        pendingBinaryRotation: false,
        autoResumedTasks: 2,
      },
      rollback: {
        available: true,
        rollbackSafe: true,
        targetVersion: "0.3.9",
        currentDbSchemaEpoch: 15,
        targetDbSchemaEpoch: 15,
        bundleVerified: true,
      },
      history: [
        {
          timestamp: "2026-12-08T10:30:00Z",
          failedVersion: "0.3.10",
          restoredVersion: "0.3.9",
          stage: "healthcheck",
          changedModules: ["backend"],
          failedServices: ["teamhub"],
          reason: "Health probes timed out",
          rollbackSafe: true,
          dbBackupAvailable: false,
          dbRestored: false,
          manualRecoveryRequired: false,
          denylisted: true,
        },
      ],
    };
    const rollbackToPreviousVersion = vi.fn(async () => ({
      ok: true as const,
      fromVersion: "0.4.0",
      toVersion: "0.3.9",
      scope: "web" as const,
    }));
    const getGuardReport = vi.fn(async () => safeReport);

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
        set: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" })),
        getGuardReport,
        rollbackToPreviousVersion,
        getChangelog: vi.fn(async () => null),
      },
    };

    render(<DesktopUpdatesSettings />);

    expect(
      await screen.findByTestId("desktop-update-time-machine"),
    ).toBeVisible();
    expect(
      screen.getByTestId("desktop-updates-guard-report"),
    ).toHaveTextContent(
      "Guard report: 2 tasks resumed automatically after the last upgrade.",
    );
    expect(
      screen.getByTestId("desktop-updates-rollback-badge"),
    ).toHaveTextContent("Rollback safe");
    expect(screen.getByTestId("desktop-updates-history")).toHaveTextContent(
      "0.3.10 \u2192 0.3.9",
    );

    // Clicking Version Rollback opens double-confirmation modal.
    fireEvent.click(screen.getByTestId("desktop-updates-rollback-btn"));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByTestId("desktop-updates-rollback-data-safe-note"),
    ).toHaveTextContent(
      "Your local data and conversation history remain unchanged after rolling back.",
    );

    const confirmSubmit = within(dialog).getByTestId(
      "desktop-updates-rollback-confirm-submit",
    );
    expect(confirmSubmit).toBeDisabled();

    fireEvent.click(
      within(dialog).getByTestId("desktop-updates-rollback-confirm-checkbox"),
    );
    expect(confirmSubmit).toBeEnabled();

    fireEvent.click(confirmSubmit);
    await waitFor(() => {
      expect(rollbackToPreviousVersion).toHaveBeenCalledExactlyOnceWith();
    });
    expect(
      await screen.findByTestId("desktop-updates-rollback-feedback"),
    ).toHaveTextContent(
      "Restored LingerX 0.3.9. Local data and conversation history remain unchanged.",
    );
  });

  async function showDisabledRollback(
    rollback: DesktopUpdateGuardReport["rollback"],
  ) {
    const report: DesktopUpdateGuardReport = {
      currentVersion: "0.15.0",
      shellVersion: "0.15.0",
      channel: "stable",
      upgradedFrom: "0.12.0",
      lastInstall: {
        version: "0.15.0",
        previousVersion: "0.12.0",
        installedAt: "2026-12-27T12:00:00Z",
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
      rollback,
      history: null as unknown as [],
    };
    const rollbackToPreviousVersion = vi.fn();

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
        set: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" })),
        getGuardReport: async () => report,
        rollbackToPreviousVersion,
      },
    };

    render(<DesktopUpdatesSettings />);

    const rollbackBtn = await screen.findByTestId(
      "desktop-updates-rollback-btn",
    );
    return { rollbackBtn, rollbackToPreviousVersion };
  }

  describe.each(["en", "zh-CN"] as const)(
    "disabled rollback in %s",
    (language) => {
      // Either release (or both) can fail the safety check before the epoch check.
      // The bridge reports one reason, not the individual safety flags.
      it.each([
        ["rollback_unsafe", 1047, "0.8.0", false],
        ["rollback_unsafe", 1047, "0.8.0", true],
        ["rollback_unsafe", 1046, "0.8.0", false],
        ["rollback_unsafe", 1047, undefined, false],
        ["schema_incompatible", 1046, "0.8.0", false],
        ["schema_incompatible", 1046, undefined, false],
      ] as const)(
        "explains %s with epoch %i, target %s and bundleVerified=%s",
        async (reason, targetDbSchemaEpoch, targetVersion, bundleVerified) => {
          await setLanguage(language);
          const zh = language === "zh-CN";
          const { rollbackBtn, rollbackToPreviousVersion } =
            await showDisabledRollback({
              available: false,
              rollbackSafe: false,
              ...(targetVersion ? { targetVersion } : {}),
              currentDbSchemaEpoch: 1047,
              targetDbSchemaEpoch,
              bundleVerified,
              reason,
              manualRecoveryHint: "Restore manually from an external backup.",
            });
          expect(rollbackBtn).toBeDisabled();
          expect(
            screen.getByTestId("desktop-updates-rollback-badge"),
          ).toHaveTextContent(
            zh
              ? zhCN.desktopUpdatesSettings.rollbackUnavailableBadge
              : "Rollback unavailable",
          );
          const explanation = screen.getByTestId(
            "desktop-updates-rollback-disabled-reason",
          );
          expect(explanation).toBeVisible();
          expect(rollbackBtn).toHaveAccessibleDescription(
            explanation.textContent,
          );
          expect(explanation).not.toHaveTextContent(
            "Restore manually from an external backup.",
          );
          expect(
            screen.getByTestId("desktop-update-time-machine"),
          ).toHaveTextContent("0.12.0");
          expect(
            screen.getByTestId("desktop-updates-rollback-card"),
          ).not.toHaveTextContent("0.12.0");
          if (targetVersion) {
            expect(rollbackBtn).toHaveAccessibleName(
              zh ? "\u56de\u6eda\u81f3 0.8.0" : "Roll back to 0.8.0",
            );
            expect(explanation).toHaveTextContent(targetVersion);
          } else {
            expect(rollbackBtn).toHaveAccessibleName(
              zh
                ? zhCN.desktopUpdatesSettings.rollbackButton
                : "Version Rollback",
            );
            if (zh && reason === "rollback_unsafe")
              expect(explanation).toHaveTextContent(
                zhCN.desktopUpdatesSettings.rollbackReasonUnsafe,
              );
            expect(explanation).not.toHaveTextContent(/\d+\.\d+\.\d+/);
          }
          if (reason === "rollback_unsafe") {
            expect(explanation).toHaveTextContent(
              zh
                ? /\u5df2\u7981\u7528\u81ea\u52a8\u56de\u6eda/
                : /Automatic rollback.*disabled/,
            );
            expect(explanation).not.toHaveTextContent(
              /database|schema|\u6570\u636e\u5e93/i,
            );
            expect(explanation).toHaveTextContent(
              zh
                ? /\u65e0\u6cd5\u786e\u8ba4.*\u5b89\u5168/
                : /can’t confirm it’s safe/,
            );
            expect(explanation).toHaveTextContent(
              zh
                ? /\u5f53\u524d\u7248\u672c.*\u5916\u90e8\u5907\u4efd\u6062\u590d/
                : /Keep the current version or restore from an external backup/,
            );
          } else {
            expect(explanation).toHaveTextContent(
              zh
                ? /\u6570\u636e\u5e93.*\u4e0d\u517c\u5bb9/
                : /database is incompatible/,
            );
          }
          expect(
            screen.getByTestId("desktop-updates-history"),
          ).toHaveTextContent(
            zh
              ? zhCN.desktopUpdatesSettings.historyEmpty
              : "No automatic rollbacks recorded.",
          );
          expect(rollbackToPreviousVersion).not.toHaveBeenCalled();
        },
      );
    },
  );

  it("uses canonical glossary terms and no exclamation marks in settings copy", () => {
    expect(desktopUpdatesSettingsMessages.rollbackTitle.source).toBe(
      "Version Rollback",
    );
    expect(zhCN.desktopUpdatesSettings.rollbackTitle).toBe(
      "\u7248\u672c\u56de\u6eda",
    );
    expect(zhCN.desktopUpdatesSettings.replayWhatsNewLabel).toBe(
      "\u65b0\u7248\u672c\u4eae\u70b9",
    );
    expect(zhCN.desktopUpdatesSettings.rollbackConfirmDataSafe).toBe(
      "\u56de\u6eda\u540e\u672c\u5730\u6570\u636e\u4e0e\u5bf9\u8bdd\u8bb0\u5f55\u4fdd\u6301\u4e0d\u53d8\u3002",
    );
    for (const [key, msg] of Object.entries(desktopUpdatesSettingsMessages)) {
      const enVal = msg.source;
      for (const form of typeof enVal === "string"
        ? [enVal]
        : Object.values(enVal)) {
        expect(form).not.toMatch(/[!\uff01]/);
      }
      const zhVal =
        zhCN.desktopUpdatesSettings[
          key as keyof typeof zhCN.desktopUpdatesSettings
        ];
      for (const form of typeof zhVal === "string"
        ? [zhVal]
        : Object.values(zhVal)) {
        expect(form).not.toMatch(/[!\uff01]/);
      }
    }
  });

  it("prefers localized zh-CN error codes and timeline reasons over hardcoded English main-process strings", async () => {
    await setLanguage("zh-CN");
    const report: DesktopUpdateGuardReport = {
      currentVersion: "0.4.0",
      shellVersion: "0.4.0",
      channel: "stable",
      upgradedFrom: "0.3.9",
      daemonTelemetry: {
        attached: false,
        detachedDaemonsKept: 0,
        keptActiveOperations: 0,
        pendingBinaryRotation: false,
        autoResumedTasks: 0,
      },
      rollback: {
        available: true,
        rollbackSafe: true,
        targetVersion: "0.3.9",
        bundleVerified: true,
      },
      history: [
        {
          timestamp: "2026-12-09T02:00:00Z",
          failedVersion: "0.4.0",
          restoredVersion: "0.3.9",
          stage: "healthcheck",
          changedModules: ["web"],
          failedServices: [],
          reason: "User-initiated verified version rollback",
          rollbackSafe: true,
          dbBackupAvailable: false,
          dbRestored: false,
          manualRecoveryRequired: false,
          denylisted: false,
        },
        {
          timestamp: "2026-12-08T02:00:00Z",
          failedVersion: "0.3.9",
          restoredVersion: "0.3.8",
          stage: "crash-watchdog",
          changedModules: ["backend"],
          failedServices: ["teamhub"],
          reason: "Automatic rollback recorded",
          rollbackSafe: true,
          dbBackupAvailable: false,
          dbRestored: false,
          manualRecoveryRequired: false,
          denylisted: true,
        },
      ],
    };
    const rollbackToPreviousVersion = vi.fn(async () => ({
      ok: false as const,
      code: "active_operations" as const,
      message: "Hardcoded English active ops error should not shadow zh-CN.",
    }));

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
        set: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" })),
        getGuardReport: vi.fn(async () => report),
        rollbackToPreviousVersion,
      },
    };

    render(<DesktopUpdatesSettings />);

    // Standard history reasons localize cleanly in zh-CN without mixed English.
    const historyEl = await screen.findByTestId("desktop-updates-history");
    expect(historyEl).toHaveTextContent(
      zhCN.desktopUpdatesSettings.historyReasonManualRollback,
    );
    expect(historyEl).toHaveTextContent(
      zhCN.desktopUpdatesSettings.historyReasonAutomaticRollback,
    );
    expect(historyEl).not.toHaveTextContent(
      "User-initiated verified version rollback",
    );
    expect(historyEl).not.toHaveTextContent("Automatic rollback recorded");

    // Trigger rollback failure with a known code -> localized zh-CN copy wins over English result.message
    // and renders strictly one role="alert" inside the open confirmation dialog.
    fireEvent.click(screen.getByTestId("desktop-updates-rollback-btn"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByTestId("desktop-updates-rollback-confirm-checkbox"),
    );
    fireEvent.click(
      within(dialog).getByTestId("desktop-updates-rollback-confirm-submit"),
    );

    const dialogError = await within(dialog).findByTestId(
      "desktop-updates-rollback-dialog-error",
    );
    expect(dialogError).toHaveTextContent(
      zhCN.desktopUpdatesSettings.rollbackReasonActiveOps,
    );
    expect(dialogError).not.toHaveTextContent(
      "Hardcoded English active ops error should not shadow zh-CN.",
    );
    const cardFeedback = screen.getByTestId(
      "desktop-updates-rollback-feedback",
    );
    expect(cardFeedback).not.toBeVisible();
    expect(cardFeedback).not.toHaveAttribute("role", "alert");
    expect(cardFeedback).toHaveTextContent(
      zhCN.desktopUpdatesSettings.rollbackReasonActiveOps,
    );
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
  });

  it("deduplicates same-tick double-clicks on rollback confirmation, keeps a single alert while dialog is open, and survives [null] history items", async () => {
    let resolveRollback!: (result: {
      readonly ok: false;
      readonly code: "active_operations";
      readonly message: string;
    }) => void;
    const rollbackToPreviousVersion = vi.fn(
      () =>
        new Promise<{
          readonly ok: false;
          readonly code: "active_operations";
          readonly message: string;
        }>((resolve) => {
          resolveRollback = resolve;
        }),
    );

    const reportWithNullHistory = {
      currentVersion: "0.4.0",
      shellVersion: "0.4.0",
      channel: "stable",
      upgradedFrom: "0.3.9",
      daemonTelemetry: null,
      rollback: {
        available: true,
        rollbackSafe: true,
        targetVersion: "0.3.9",
        bundleVerified: true,
      },
      history: [null, undefined],
    } as unknown as DesktopUpdateGuardReport;

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
        set: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" })),
        getGuardReport: vi.fn(async () => reportWithNullHistory),
        rollbackToPreviousVersion,
      },
    };

    render(<DesktopUpdatesSettings />);

    // [null, undefined] history entries normalize cleanly without crashing.
    expect(
      await screen.findByTestId("desktop-updates-history"),
    ).toHaveTextContent("No automatic rollbacks recorded.");

    fireEvent.click(screen.getByTestId("desktop-updates-rollback-btn"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByTestId("desktop-updates-rollback-confirm-checkbox"),
    );
    const submitBtn = within(dialog).getByTestId(
      "desktop-updates-rollback-confirm-submit",
    );

    // Same-tick double-click (before React paints disabled) must send strictly
    // one rollback IPC via the synchronous ref lock.
    act(() => {
      submitBtn.click();
      submitBtn.click();
    });
    expect(rollbackToPreviousVersion).toHaveBeenCalledTimes(1);
    expect(submitBtn).toBeDisabled();

    // Resolving with active_operations shows only the single dialog alert while open.
    await act(async () => {
      resolveRollback({
        ok: false,
        code: "active_operations",
        message: "Active operations running",
      });
    });
    expect(
      await within(dialog).findByTestId(
        "desktop-updates-rollback-dialog-error",
      ),
    ).toBeVisible();
    const cardFeedbackWhileOpen = screen.getByTestId(
      "desktop-updates-rollback-feedback",
    );
    expect(cardFeedbackWhileOpen).not.toBeVisible();
    expect(cardFeedbackWhileOpen).not.toHaveAttribute("role", "alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);

    // Closing the dialog preserves a single visible card-level alert.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const cardFeedbackAfterClose = screen.getByTestId(
      "desktop-updates-rollback-feedback",
    );
    expect(cardFeedbackAfterClose).toBeVisible();
    expect(cardFeedbackAfterClose).toHaveAttribute("role", "alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
  });

  it("ignores out-of-order getGuardReport responses under StrictMode and resets rollback confirmation when target or eligibility changes (P2-6)", async () => {
    let resolveFirstReport!: (report: DesktopUpdateGuardReport) => void;
    let resolveSecondReport!: (report: DesktopUpdateGuardReport) => void;
    let resolveRefreshReport!: (report: DesktopUpdateGuardReport) => void;
    let callCount = 0;
    const getGuardReport = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<DesktopUpdateGuardReport>((resolve) => {
          resolveFirstReport = resolve;
        });
      }
      if (callCount === 2) {
        return new Promise<DesktopUpdateGuardReport>((resolve) => {
          resolveSecondReport = resolve;
        });
      }
      return new Promise<DesktopUpdateGuardReport>((resolve) => {
        resolveRefreshReport = resolve;
      });
    });

    let pushState: ((next: { kind: string }) => void) | undefined;
    const rollbackToPreviousVersion = vi.fn(async () => ({
      ok: true as const,
      fromVersion: "0.4.0",
      toVersion: "0.3.9",
      scope: "web" as const,
    }));

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
        set: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" })),
        onState: (cb: (next: { kind: string }) => void) => {
          pushState = cb;
          return () => {
            pushState = undefined;
          };
        },
        getGuardReport,
        rollbackToPreviousVersion,
      },
    };

    const makeReport = (
      targetVersion: string,
      available: boolean,
      rollbackSafe: boolean,
    ): DesktopUpdateGuardReport => ({
      currentVersion: "0.4.0",
      shellVersion: "0.4.0",
      channel: "stable",
      upgradedFrom: targetVersion,
      daemonTelemetry: {
        attached: false,
        detachedDaemonsKept: 0,
        keptActiveOperations: 0,
        pendingBinaryRotation: false,
        autoResumedTasks: 0,
      },
      rollback: {
        available,
        rollbackSafe,
        targetVersion,
        bundleVerified: true,
        ...(available && rollbackSafe ? {} : { reason: "active_operations" }),
      },
      history: [],
    });

    render(
      <StrictMode>
        <DesktopUpdatesSettings />
      </StrictMode>,
    );

    await waitFor(() => expect(getGuardReport).toHaveBeenCalledTimes(2));

    // Newer report #2 resolves first with 0.3.9; stale report #1 resolves late with 0.3.7.
    await act(async () => {
      resolveSecondReport(makeReport("0.3.9", true, true));
    });
    expect(
      await screen.findByTestId("desktop-updates-rollback-btn"),
    ).toHaveTextContent("Roll back to 0.3.9");

    await act(async () => {
      resolveFirstReport(makeReport("0.3.7", true, true));
    });
    // Newer report must NOT be overwritten by stale report #1.
    expect(
      screen.getByTestId("desktop-updates-rollback-btn"),
    ).toHaveTextContent("Roll back to 0.3.9");

    // Open confirmation dialog and check the confirmation checkbox for 0.4.0 -> 0.3.9.
    fireEvent.click(screen.getByTestId("desktop-updates-rollback-btn"));
    const dialog = await screen.findByRole("dialog");
    const checkbox = within(dialog).getByTestId(
      "desktop-updates-rollback-confirm-checkbox",
    );
    const submitBtn = within(dialog).getByTestId(
      "desktop-updates-rollback-confirm-submit",
    );
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();
    expect(submitBtn).toBeEnabled();

    // Trigger report refresh where targetVersion changes to 0.3.8 while still eligible -> confirmation resets.
    act(() => {
      pushState?.({ kind: "checking" });
    });
    await waitFor(() => expect(getGuardReport).toHaveBeenCalledTimes(3));
    await act(async () => {
      resolveRefreshReport(makeReport("0.3.8", true, true));
    });
    expect(checkbox).not.toBeChecked();
    expect(submitBtn).toBeDisabled();

    // Re-check for 0.3.8, then turn eligibility false while targetVersion stays 0.3.8 -> resets and blocks submit.
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();
    expect(submitBtn).toBeEnabled();

    act(() => {
      pushState?.({ kind: "idle" });
    });
    await waitFor(() => expect(getGuardReport).toHaveBeenCalledTimes(4));
    await act(async () => {
      resolveRefreshReport(makeReport("0.3.8", false, false));
    });

    expect(checkbox).not.toBeChecked();
    expect(submitBtn).toBeDisabled();
    fireEvent.click(submitBtn);
    expect(rollbackToPreviousVersion).not.toHaveBeenCalled();
  });

  it("separates actionFailed from autoInstallFailed and tags waiting update controls with data-voice-risk='never' (P2-7, P3-2)", async () => {
    const installNow = vi.fn(async () => {
      throw new Error("IPC_INSTALL_FAILED");
    });
    const cancelWait = vi.fn(async () => {
      throw new Error("IPC_CANCEL_FAILED");
    });
    const set = vi.fn(async () => {
      throw new Error("IPC_PREF_FAILED");
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
        set,
      },
      update: {
        getState: vi.fn(async () => ({
          kind: "waiting",
          version: "0.4.0",
        })),
        installNow,
        cancelWait,
      },
    };

    render(<DesktopUpdatesSettings />);

    const updateNowBtn = await screen.findByRole("button", {
      name: "Update now",
    });
    const cancelWaitBtn = screen.getByRole("button", {
      name: "Cancel waiting",
    });
    expect(updateNowBtn).toHaveAttribute("data-voice-risk", "never");
    expect(cancelWaitBtn).toHaveAttribute("data-voice-risk", "never");

    // Failed installNow displays actionFailed and NEVER autoInstallFailed.
    fireEvent.click(updateNowBtn);
    const actionErr = await screen.findByTestId("desktop-updates-action-error");
    expect(actionErr).toHaveAttribute("role", "alert");
    expect(actionErr).toHaveTextContent(
      "Could not complete this update action. Please try again.",
    );
    expect(screen.queryByTestId("desktop-updates-pref-error")).toBeNull();
    expect(
      screen.queryByText(
        desktopUpdatesSettingsMessages.autoInstallFailed.source,
      ),
    ).toBeNull();

    // Failed settings toggle displays autoInstallFailed in its own alert.
    fireEvent.click(
      screen.getByRole("switch", { name: "Auto-install updates when idle" }),
    );
    const prefErr = await screen.findByTestId("desktop-updates-pref-error");
    expect(prefErr).toHaveAttribute("role", "alert");
    expect(prefErr).toHaveTextContent(
      desktopUpdatesSettingsMessages.autoInstallFailed.source,
    );
  });

  it("omits missing history stages instead of labeling them Health check and ignores malformed lastInstall in guard summary (P3-3)", async () => {
    const malformedReport = {
      currentVersion: "0.4.0",
      shellVersion: "0.4.0",
      channel: "stable",
      lastInstall: "corrupted-string-payload",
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
        reason: "no_previous_release",
      },
      history: [
        {
          timestamp: "2026-12-09T02:00:00Z",
          failedVersion: "0.4.0",
          restoredVersion: "0.3.9",
          stage: undefined,
          changedModules: [],
          failedServices: [],
          reason: "Unknown interruption",
          rollbackSafe: true,
          dbBackupAvailable: false,
          dbRestored: false,
          manualRecoveryRequired: false,
          denylisted: false,
        },
      ],
    } as unknown as DesktopUpdateGuardReport;

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
        set: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" })),
        getGuardReport: vi.fn(async () => malformedReport),
      },
    };

    render(<DesktopUpdatesSettings />);

    const historyEl = await screen.findByTestId("desktop-updates-history");
    expect(historyEl).toHaveTextContent("0.4.0 \u2192 0.3.9");
    expect(historyEl).not.toHaveTextContent(
      desktopUpdatesSettingsMessages.historyStageHealthcheck.source,
    );
    expect(screen.queryByTestId("desktop-updates-guard-report")).toBeNull();
  });

  it("blocks rollback confirmation while a getGuardReport refresh is pending or rejects under StrictMode until fresh eligibility resolves", async () => {
    let callCount = 0;
    let resolvePendingRefresh!: (report: DesktopUpdateGuardReport) => void;
    let rejectFailedRefresh!: (err: Error) => void;
    let resolveRecoveredRefresh!: (report: DesktopUpdateGuardReport) => void;

    const eligibleReport: DesktopUpdateGuardReport = {
      currentVersion: "0.4.0",
      shellVersion: "0.4.0",
      channel: "stable",
      upgradedFrom: "0.3.9",
      daemonTelemetry: {
        attached: false,
        detachedDaemonsKept: 0,
        keptActiveOperations: 0,
        pendingBinaryRotation: false,
        autoResumedTasks: 0,
      },
      rollback: {
        available: true,
        rollbackSafe: true,
        targetVersion: "0.3.9",
        bundleVerified: true,
      },
      history: [],
    };

    const getGuardReport = vi.fn(() => {
      callCount += 1;
      if (callCount <= 2) {
        return Promise.resolve(eligibleReport);
      }
      if (callCount === 3) {
        return new Promise<DesktopUpdateGuardReport>((resolve) => {
          resolvePendingRefresh = resolve;
        });
      }
      if (callCount === 4) {
        return new Promise<DesktopUpdateGuardReport>((_resolve, reject) => {
          rejectFailedRefresh = reject;
        });
      }
      return new Promise<DesktopUpdateGuardReport>((resolve) => {
        resolveRecoveredRefresh = resolve;
      });
    });

    let pushState: ((next: { kind: string }) => void) | undefined;
    const rollbackToPreviousVersion = vi.fn(async () => ({
      ok: true as const,
      fromVersion: "0.4.0",
      toVersion: "0.3.9",
      scope: "web" as const,
    }));

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
        set: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" })),
        onState: (cb: (next: { kind: string }) => void) => {
          pushState = cb;
          return () => {
            pushState = undefined;
          };
        },
        getGuardReport,
        rollbackToPreviousVersion,
      },
    };

    render(
      <StrictMode>
        <DesktopUpdatesSettings />
      </StrictMode>,
    );

    const openBtn = await screen.findByTestId("desktop-updates-rollback-btn");
    fireEvent.click(openBtn);
    const dialog = await screen.findByRole("dialog");
    const checkbox = within(dialog).getByTestId(
      "desktop-updates-rollback-confirm-checkbox",
    );
    const submitBtn = within(dialog).getByTestId(
      "desktop-updates-rollback-confirm-submit",
    );
    fireEvent.click(checkbox);
    expect(submitBtn).toBeEnabled();

    // 1. Pending getGuardReport refresh immediately disables Confirm Rollback and refuses submission.
    act(() => {
      pushState?.({ kind: "checking" });
    });
    await waitFor(() => expect(getGuardReport).toHaveBeenCalledTimes(3));
    expect(submitBtn).toBeDisabled();
    act(() => {
      submitBtn.click();
    });
    expect(rollbackToPreviousVersion).not.toHaveBeenCalled();

    await act(async () => {
      resolvePendingRefresh(eligibleReport);
    });
    expect(checkbox).toBeEnabled();

    // Re-check, then trigger a refresh that rejects -> Confirm Rollback stays disabled and surfaces alert.
    fireEvent.click(checkbox);
    expect(submitBtn).toBeEnabled();
    act(() => {
      pushState?.({ kind: "downloading" });
    });
    await waitFor(() => expect(getGuardReport).toHaveBeenCalledTimes(4));
    await act(async () => {
      rejectFailedRefresh(new Error("GUARD_REPORT_IPC_FAILED"));
    });
    expect(submitBtn).toBeDisabled();
    expect(
      await within(dialog).findByTestId(
        "desktop-updates-rollback-dialog-error",
      ),
    ).toHaveAttribute("role", "alert");
    act(() => {
      submitBtn.click();
    });
    expect(rollbackToPreviousVersion).not.toHaveBeenCalled();

    // Once a subsequent fresh report resolves eligible, confirmation works again.
    act(() => {
      pushState?.({ kind: "idle" });
    });
    await waitFor(() => expect(getGuardReport).toHaveBeenCalledTimes(5));
    await act(async () => {
      resolveRecoveredRefresh(eligibleReport);
    });
    fireEvent.click(checkbox);
    expect(submitBtn).toBeEnabled();
    fireEvent.click(submitBtn);
    await waitFor(() =>
      expect(rollbackToPreviousVersion).toHaveBeenCalledOnce(),
    );
  });

  it("survives sync throws, bad unsubscribes, and stale get() races on window.lingerDesktop.settings and update", async () => {
    // 1. Sync throws in settings.get, onChange, update.getState, and onState never crash mount/unmount.
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(() => {
          throw new Error("settings.get sync boom");
        }),
        set: vi.fn(() => {
          throw new Error("settings.set sync boom");
        }),
        onChange: vi.fn(() => ({}) as unknown as () => void),
      },
      update: {
        getState: vi.fn(() => {
          throw new Error("update.getState sync boom");
        }),
        onState: vi.fn(() => () => {
          throw new Error("update.onState unsub boom");
        }),
      },
    };
    const broken = render(<DesktopUpdatesSettings />);
    expect(broken.container.firstChild).toBeNull();
    expect(() => broken.unmount()).not.toThrow();

    // 2. Stale settings.get resolving after fresher onChange push must not overwrite,
    // and sync-throwing settings.set / update.installNow show localized errors cleanly.
    let resolveLateSettings!: (value: unknown) => void;
    let onChangeListener: ((next: unknown) => void) | undefined;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveLateSettings = resolve;
            }),
        ),
        set: vi.fn(() => {
          throw new Error("settings.set sync boom");
        }),
        onChange: vi.fn((cb: (next: unknown) => void) => {
          onChangeListener = cb;
          return {} as unknown as () => void;
        }),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "waiting", version: "0.5.0" })),
        installNow: vi.fn(() => {
          throw new Error("update.installNow sync boom");
        }),
        getGuardReport: vi.fn(() => {
          throw new Error("update.getGuardReport sync boom");
        }),
      },
    };

    const live = render(<DesktopUpdatesSettings />);
    act(() => {
      onChangeListener?.({ autoInstallUpdatesWhenIdle: true });
    });
    const toggle = await screen.findByRole("switch", {
      name: "Auto-install updates when idle",
    });
    expect(toggle).toBeChecked();

    await act(async () => {
      resolveLateSettings({ autoInstallUpdatesWhenIdle: false });
      await Promise.resolve();
    });
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);
    expect(
      await screen.findByTestId("desktop-updates-pref-error"),
    ).toBeVisible();

    const updateNowBtn = await screen.findByRole("button", {
      name: "Update now",
    });
    fireEvent.click(updateNowBtn);
    expect(
      await screen.findByTestId("desktop-updates-action-error"),
    ).toBeVisible();
    expect(() => live.unmount()).not.toThrow();
  });
});
