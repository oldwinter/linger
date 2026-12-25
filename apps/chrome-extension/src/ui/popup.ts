import type {
  ActiveSessionSummary,
  HumanTakeoverSummary,
} from "../connection-broker.js";
import {
  DEFAULT_TAKEOVER_DURATION_SEC,
  MAX_TAKEOVER_DURATION_SEC,
  TAKEOVER_EXTEND_STEP_SEC,
} from "../constants.js";
import type { PendingPairingSummary } from "../native-bridge.js";
import type { StoredGrant } from "../storage.js";
import { assistantGroupTitle } from "../tab-group-manager.js";

interface PopupStateReply {
  readonly ok: boolean;
  readonly daemonReachable?: boolean;
  readonly fileAccess?: boolean;
  readonly grants?: readonly StoredGrant[];
  readonly sessions?: readonly ActiveSessionSummary[];
  readonly pendingPairing?: PendingPairingSummary;
  readonly error?: string;
}

interface PopupActionReply {
  readonly ok: boolean;
  readonly error?: string;
}

let countdownTimer: ReturnType<typeof setInterval> | undefined;
let unloadBound = false;

function clearPopupCountdownTimer(): void {
  if (countdownTimer !== undefined) {
    clearInterval(countdownTimer);
    countdownTimer = undefined;
  }
}

function bindPopupCleanup(): void {
  if (
    unloadBound ||
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return;
  }
  unloadBound = true;
  window.addEventListener("pagehide", clearPopupCountdownTimer);
  window.addEventListener("unload", clearPopupCountdownTimer);
}

function formatError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === "string" && error) {
    return error;
  }
  return fallback;
}

function computeRemainingSec(takeover: HumanTakeoverSummary): number {
  const expiresMs = Date.parse(takeover.expiresAt);
  if (Number.isFinite(expiresMs)) {
    return Math.max(0, Math.ceil((expiresMs - Date.now()) / 1_000));
  }
  return Math.max(0, Math.ceil(takeover.remainingSec));
}

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing element #${id}`);
  }
  return element as T;
}

export async function renderPopup(): Promise<void> {
  bindPopupCleanup();
  clearPopupCountdownTimer();

  const statusDot = byId<HTMLSpanElement>("status-dot");
  const statusText = byId<HTMLSpanElement>("status-text");
  const statusSub = byId<HTMLSpanElement>("status-sub");
  const pendingSection = byId<HTMLElement>("pending-section");
  const pendingLabel = byId<HTMLSpanElement>("pending-label");
  const pendingCode = byId<HTMLSpanElement>("pending-code");
  const openPairBtn = byId<HTMLButtonElement>("open-pair-btn");
  const takeoverSection = document.getElementById("takeover-section");
  const sessionsSection = byId<HTMLElement>("sessions-section");
  const sessionsList = byId<HTMLDivElement>("sessions-list");
  const stopAllDivider = byId<HTMLDivElement>("stop-all-divider");
  const stopAllBtn = byId<HTMLButtonElement>("stop-all-btn");
  const manageBtn = byId<HTMLButtonElement>("manage-btn");
  const fileAccessBtn = byId<HTMLButtonElement>("file-access-btn");

  const chinese = /^zh(?:-|$)/iu.test(navigator.language);
  const groupInfo = byId<HTMLElement>("group-info");
  groupInfo.lang = chinese ? "zh-CN" : "en";
  byId("group-title").textContent = assistantGroupTitle();
  byId("group-privacy").textContent = chinese
    ? "\u6807\u7b7e\u5206\u7ec4\u53ea\u6574\u7406\u9875\u9762\uff0c\u4e0d\u4f1a\u9694\u79bb\u767b\u5f55\u8d26\u53f7\u3001Cookie \u6216\u7f51\u7ad9\u6743\u9650\u3002\u60f3\u5206\u5f00\u4f7f\u7528\uff1f\u5728 LingerX \u7684\u6d4f\u89c8\u5668\u8fde\u63a5\u8bbe\u7f6e\u4e2d\u9009\u62e9\u201c\u6539\u7528\u5185\u7f6e\u9694\u79bb\u6d4f\u89c8\u5668\u201d\u3002"
    : "Tab groups only organize pages. They share your sign-ins, cookies and site permissions. For a separate session, choose “Use the built-in isolated browser” in LingerX browser settings.";
  if (chinese) {
    manageBtn.textContent = "\u7ba1\u7406\u8fde\u63a5";
    fileAccessBtn.textContent = "\u5141\u8bb8\u4e0a\u4f20\u6587\u4ef6\u2026";
  }

  const showActionError = (error: unknown, fallback: string): void => {
    statusDot.className = "popup-dot warn";
    statusSub.textContent = formatError(error, fallback);
  };

  manageBtn.onclick = () => {
    void chrome.runtime
      .sendMessage({ type: "openManagePage" })
      .then(() => {
        window.close();
      })
      .catch((error: unknown) => {
        showActionError(error, "Could not open Manage Connections.");
      });
  };
  fileAccessBtn.onclick = () => {
    void chrome.runtime
      .sendMessage({ type: "openExtensionSettings" })
      .then(() => {
        window.close();
      })
      .catch((error: unknown) => {
        showActionError(error, "Could not open extension settings.");
      });
  };

  let state: PopupStateReply;
  try {
    state = (await chrome.runtime.sendMessage({
      type: "getManageState",
    })) as PopupStateReply;
  } catch (error) {
    statusDot.className = "popup-dot warn";
    statusText.textContent = "Unavailable";
    statusSub.textContent = formatError(error, "Could not reach Linger.");
    return;
  }

  if (!state.ok) {
    statusDot.className = "popup-dot warn";
    statusText.textContent = "Unavailable";
    statusSub.textContent = state.error ?? "Could not reach Linger.";
    return;
  }

  const sessions = state.sessions ?? [];
  const grants = state.grants ?? [];
  const pausedSessions = sessions.filter((s) => s.takeover !== undefined);
  const runningSessions = sessions.filter((s) => s.takeover === undefined);

  const liveBadges: Array<{
    readonly takeover: HumanTakeoverSummary;
    readonly pill: HTMLSpanElement;
    readonly extendBtn: HTMLButtonElement;
    readonly toggleRow?: HTMLElement;
  }> = [];

  if (pausedSessions.length > 0) {
    statusDot.className = "popup-dot takeover";
    statusText.textContent = "You are in control";
    const activeRemaining = pausedSessions
      .map((s) => computeRemainingSec(s.takeover!))
      .filter((sec) => sec > 0);
    statusSub.className = "popup-sub tabular-nums";
    statusSub.textContent =
      activeRemaining.length > 0
        ? `${String(Math.min(...activeRemaining))}s`
        : "Ready";
  } else if (sessions.length > 0) {
    statusDot.className = "popup-dot active";
    statusText.textContent =
      sessions.length === 1
        ? "Running 1 Task"
        : `Running ${String(sessions.length)} Tasks`;
    const totalTabs = sessions.reduce((sum, s) => sum + s.tabIds.length, 0);
    statusSub.className = "popup-sub";
    statusSub.textContent =
      totalTabs === 1 ? "1 tab" : `${String(totalTabs)} tabs`;
  } else if (state.daemonReachable) {
    statusDot.className = grants.length > 0 ? "popup-dot ok" : "popup-dot idle";
    statusText.textContent = grants.length > 0 ? "Linger Connected" : "Ready";
    statusSub.className = "popup-sub";
    statusSub.textContent = grants.length > 0 ? "Idle" : "Not paired";
  } else {
    statusDot.className = "popup-dot warn";
    statusText.textContent = chinese
      ? "LingerX \u672a\u8fde\u63a5"
      : "LingerX Offline";
    statusSub.className = "popup-sub";
    statusSub.textContent = "";
  }

  if (state.pendingPairing) {
    const pairing = state.pendingPairing;
    pendingSection.classList.remove("hidden");
    pendingLabel.textContent = `Pair ${pairing.computer_name}`;
    pendingCode.textContent = pairing.code;
    openPairBtn.onclick = () => {
      void chrome.runtime
        .sendMessage({
          type: "openPairingPage",
          requestId: pairing.request_id,
        })
        .then(() => {
          window.close();
        })
        .catch((error: unknown) => {
          showActionError(error, "Could not open pairing request.");
        });
    };
  } else {
    pendingSection.classList.add("hidden");
  }

  if (takeoverSection) {
    takeoverSection.replaceChildren();
    if (pausedSessions.length === 0) {
      takeoverSection.classList.add("hidden");
    } else {
      takeoverSection.classList.remove("hidden");
      for (const session of pausedSessions) {
        const takeover = session.takeover!;
        const remainingSec = computeRemainingSec(takeover);
        const isWaiting =
          takeover.phase === "awaiting_handback" || remainingSec === 0;

        const banner = document.createElement("div");
        banner.className = "takeover-banner";
        banner.setAttribute("role", "status");

        const head = document.createElement("div");
        head.className = "takeover-banner-head";

        const copy = document.createElement("div");
        const title = document.createElement("div");
        title.className = "takeover-banner-title";
        title.textContent = "You are in control · Hand back when done";
        const sub = document.createElement("div");
        sub.className = "takeover-banner-sub";
        sub.textContent = `${session.clientName} · Debugger detached · Passwords stay private`;
        copy.append(title, sub);

        const pill = document.createElement("span");
        pill.className = isWaiting
          ? "takeover-countdown ready"
          : "takeover-countdown";
        pill.textContent = isWaiting ? "Ready" : `${String(remainingSec)}s`;

        head.append(copy, pill);
        banner.appendChild(head);

        if (takeover.lastError) {
          const errEl = document.createElement("div");
          errEl.className = "takeover-banner-error";
          errEl.textContent = takeover.lastError;
          banner.appendChild(errEl);
        }

        const actions = document.createElement("div");
        actions.className = "takeover-actions";

        const resumeBtn = document.createElement("button");
        resumeBtn.className = "takeover-primary";
        resumeBtn.type = "button";
        resumeBtn.textContent = "Hand back";
        resumeBtn.setAttribute("data-action", "resume");

        const extendBtn = document.createElement("button");
        extendBtn.className = "takeover-secondary";
        extendBtn.type = "button";
        extendBtn.textContent = `+${String(TAKEOVER_EXTEND_STEP_SEC)}s`;
        extendBtn.disabled = remainingSec >= MAX_TAKEOVER_DURATION_SEC;
        extendBtn.setAttribute("data-action", "extend");
        extendBtn.setAttribute(
          "aria-label",
          `Add ${String(TAKEOVER_EXTEND_STEP_SEC)} seconds to takeover`,
        );

        const abortBtn = document.createElement("button");
        abortBtn.className = "popup-btn stop-trigger";
        abortBtn.type = "button";
        abortBtn.textContent = "Stop";
        abortBtn.setAttribute("data-action", "stop");
        abortBtn.setAttribute("aria-label", `Stop ${session.clientName}`);

        const runBannerAction = (
          trigger: HTMLButtonElement,
          payload: Record<string, unknown>,
          fallbackError: string,
        ): void => {
          trigger.disabled = true;
          void chrome.runtime
            .sendMessage(payload)
            .then((reply) => {
              const res = reply as PopupActionReply | undefined;
              if (res && !res.ok) {
                throw new Error(res.error ?? fallbackError);
              }
              return renderPopup();
            })
            .catch((error: unknown) => {
              showActionError(error, fallbackError);
            })
            .finally(() => {
              trigger.disabled = false;
            });
        };

        resumeBtn.addEventListener("click", () => {
          runBannerAction(
            resumeBtn,
            {
              type: "resumeHumanTakeover",
              sessionId: session.id,
              grantId: session.grantId,
            },
            "Could not hand control back.",
          );
        });

        extendBtn.addEventListener("click", () => {
          runBannerAction(
            extendBtn,
            {
              type: "extendHumanTakeover",
              sessionId: session.id,
              grantId: session.grantId,
              addSec: TAKEOVER_EXTEND_STEP_SEC,
            },
            "Could not extend takeover timer.",
          );
        });

        abortBtn.addEventListener("click", () => {
          runBannerAction(
            abortBtn,
            {
              type: "disconnectSession",
              sessionId: session.id,
              grantId: session.grantId,
            },
            "Could not stop session.",
          );
        });

        actions.append(resumeBtn, extendBtn, abortBtn);
        banner.appendChild(actions);

        const toggleRow = document.createElement("label");
        toggleRow.className = isWaiting
          ? "takeover-toggle hidden"
          : "takeover-toggle";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = takeover.autoResume;
        checkbox.addEventListener("change", () => {
          checkbox.disabled = true;
          void chrome.runtime
            .sendMessage({
              type: "setTakeoverAutoResume",
              sessionId: session.id,
              grantId: session.grantId,
              autoResume: checkbox.checked,
            })
            .then((reply) => {
              const res = reply as PopupActionReply | undefined;
              if (res && !res.ok) {
                checkbox.checked = !checkbox.checked;
                throw new Error(
                  res.error ?? "Could not update auto hand-back.",
                );
              }
            })
            .catch((error: unknown) => {
              showActionError(error, "Could not update auto hand-back.");
            })
            .finally(() => {
              checkbox.disabled = false;
            });
        });
        const toggleText = document.createElement("span");
        toggleText.textContent = "Auto hand back at 0s";
        toggleRow.append(checkbox, toggleText);
        banner.appendChild(toggleRow);

        liveBadges.push({ takeover, pill, extendBtn, toggleRow });
        takeoverSection.appendChild(banner);
      }
    }
  }

  sessionsList.replaceChildren();
  const showStopAll = sessions.length > 1;
  if (runningSessions.length === 0 && !showStopAll) {
    sessionsSection.classList.add("hidden");
  } else {
    sessionsSection.classList.remove("hidden");
    for (const session of runningSessions) {
      const row = document.createElement("div");
      row.className = "popup-session-row";

      const head = document.createElement("div");
      head.className = "popup-session-head";

      const label = document.createElement("span");
      label.className = "popup-item-label";
      label.textContent = session.clientName;

      const tabs = document.createElement("span");
      tabs.className = "popup-item-meta";
      tabs.textContent =
        session.tabIds.length === 1
          ? "1 tab"
          : `${String(session.tabIds.length)} tabs`;

      head.append(label, tabs);

      const actions = document.createElement("div");
      actions.className = "popup-session-actions";

      const takeoverBtn = document.createElement("button");
      takeoverBtn.className = "popup-btn takeover-trigger";
      takeoverBtn.type = "button";
      takeoverBtn.textContent = `Take over ${String(DEFAULT_TAKEOVER_DURATION_SEC)}s`;
      takeoverBtn.setAttribute("data-action", "takeover");
      takeoverBtn.setAttribute(
        "aria-label",
        `Take over ${session.clientName} for ${String(DEFAULT_TAKEOVER_DURATION_SEC)} seconds`,
      );
      takeoverBtn.addEventListener("click", () => {
        takeoverBtn.disabled = true;
        void chrome.runtime
          .sendMessage({
            type: "startHumanTakeover",
            sessionId: session.id,
            grantId: session.grantId,
            durationSec: DEFAULT_TAKEOVER_DURATION_SEC,
            focusTab: true,
          })
          .then((reply) => {
            const res = reply as PopupActionReply | undefined;
            if (res && !res.ok) {
              throw new Error(res.error ?? "Could not start human takeover.");
            }
            return renderPopup();
          })
          .catch((error: unknown) => {
            showActionError(error, "Could not start human takeover.");
          })
          .finally(() => {
            takeoverBtn.disabled = false;
          });
      });

      const stopBtn = document.createElement("button");
      stopBtn.className = "popup-btn stop-trigger";
      stopBtn.type = "button";
      stopBtn.textContent = "Stop";
      stopBtn.setAttribute("data-action", "stop");
      stopBtn.setAttribute("aria-label", `Stop ${session.clientName}`);
      stopBtn.addEventListener("click", () => {
        stopBtn.disabled = true;
        void chrome.runtime
          .sendMessage({
            type: "disconnectSession",
            sessionId: session.id,
            grantId: session.grantId,
          })
          .then((reply) => {
            const res = reply as PopupActionReply | undefined;
            if (res && !res.ok) {
              throw new Error(res.error ?? "Could not stop session.");
            }
            return renderPopup();
          })
          .catch((error: unknown) => {
            showActionError(error, "Could not stop session.");
          })
          .finally(() => {
            stopBtn.disabled = false;
          });
      });

      actions.append(takeoverBtn, stopBtn);
      row.append(head, actions);
      sessionsList.appendChild(row);
    }

    if (showStopAll) {
      if (runningSessions.length > 0) {
        stopAllDivider.classList.remove("hidden");
      } else {
        stopAllDivider.classList.add("hidden");
      }
      stopAllBtn.classList.remove("hidden");
      stopAllBtn.disabled = false;
      stopAllBtn.onclick = () => {
        stopAllBtn.disabled = true;
        void chrome.runtime
          .sendMessage({ type: "disconnectAllSessions" })
          .then((reply) => {
            const res = reply as PopupActionReply | undefined;
            if (res && !res.ok) {
              throw new Error(res.error ?? "Could not stop sessions.");
            }
            return renderPopup();
          })
          .catch((error: unknown) => {
            showActionError(error, "Could not stop sessions.");
          })
          .finally(() => {
            stopAllBtn.disabled = false;
          });
      };
    } else {
      stopAllDivider.classList.add("hidden");
      stopAllBtn.classList.add("hidden");
    }
  }

  if (liveBadges.some((entry) => computeRemainingSec(entry.takeover) > 0)) {
    countdownTimer = setInterval(() => {
      let minActive = Number.POSITIVE_INFINITY;
      let hitAutoResumeExpiry = false;
      for (const entry of liveBadges) {
        const rem = computeRemainingSec(entry.takeover);
        if (rem > 0) {
          minActive = Math.min(minActive, rem);
          entry.pill.className = "takeover-countdown";
          entry.pill.textContent = `${String(rem)}s`;
          entry.extendBtn.disabled = rem >= MAX_TAKEOVER_DURATION_SEC;
        } else {
          entry.pill.className = "takeover-countdown ready";
          entry.pill.textContent = "Ready";
          entry.extendBtn.disabled = false;
          entry.toggleRow?.classList.add("hidden");
          if (entry.takeover.autoResume) {
            hitAutoResumeExpiry = true;
          }
        }
      }
      if (Number.isFinite(minActive)) {
        statusSub.textContent = `${String(minActive)}s`;
      } else {
        statusSub.textContent = "Ready";
        clearPopupCountdownTimer();
        if (hitAutoResumeExpiry) {
          void renderPopup();
        }
      }
    }, 1_000);
  }

  if (state.fileAccess === false) {
    fileAccessBtn.classList.remove("hidden");
  } else {
    fileAccessBtn.classList.add("hidden");
  }
}

if (typeof document !== "undefined" && document.getElementById("status-dot")) {
  void renderPopup();
}
