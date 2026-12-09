import type { ActiveSessionSummary } from "../connection-broker.js";
import {
  DEFAULT_TAKEOVER_DURATION_SEC,
  MAX_TAKEOVER_DURATION_SEC,
  TAKEOVER_EXTEND_STEP_SEC,
} from "../constants.js";
import type { PendingPairingSummary } from "../native-bridge.js";
import type { StoredGrant } from "../storage.js";

let manageCountdownTimer: ReturnType<typeof setInterval> | undefined;
let manageUnloadBound = false;

function clearManageCountdown(): void {
  if (manageCountdownTimer !== undefined) {
    clearInterval(manageCountdownTimer);
    manageCountdownTimer = undefined;
  }
}

function bindManageCleanup(): void {
  if (
    manageUnloadBound ||
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return;
  }
  manageUnloadBound = true;
  window.addEventListener("pagehide", clearManageCountdown);
  window.addEventListener("unload", clearManageCountdown);
}

interface ManageStateReply {
  readonly ok: boolean;
  readonly extensionId?: string;
  readonly daemonReachable?: boolean;
  readonly nativeSubscribed?: boolean;
  readonly fileAccess?: boolean;
  readonly grants?: readonly StoredGrant[];
  readonly sessions?: readonly ActiveSessionSummary[];
  readonly pendingPairing?: PendingPairingSummary;
  readonly error?: string;
}

interface ManageActionReply {
  readonly ok: boolean;
  readonly error?: string;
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

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing element #${id}`);
  }
  return element as T;
}

export async function renderManagePage(): Promise<void> {
  const pillEl = byId<HTMLSpanElement>("bridge-pill");
  const pendingCard = byId<HTMLElement>("pending-card");
  const pendingDesc = byId<HTMLParagraphElement>("pending-desc");
  const pendingCode = byId<HTMLDivElement>("pending-code");
  const openPairBtn = byId<HTMLButtonElement>("open-pair-btn");
  const grantsList = byId<HTMLDivElement>("grants-list");
  const sessionsList = byId<HTMLDivElement>("sessions-list");
  const fileAccessText = byId<HTMLParagraphElement>("file-access-text");
  const fileAccessActions = byId<HTMLDivElement>("file-access-actions");
  const openExtSettingsBtn = byId<HTMLButtonElement>("open-ext-settings-btn");

  const showActionError = (error: unknown, fallback: string): void => {
    pillEl.className = "pill warn";
    pillEl.textContent = formatError(error, fallback);
  };

  const runManageAction = (
    trigger: HTMLButtonElement,
    idleLabel: string,
    payload: Record<string, unknown>,
    fallbackError: string,
    busyLabel?: string,
  ): void => {
    trigger.disabled = true;
    if (busyLabel !== undefined) {
      trigger.textContent = busyLabel;
    }
    void chrome.runtime
      .sendMessage(payload)
      .then((reply) => {
        const res = reply as ManageActionReply | undefined;
        if (res && !res.ok) {
          throw new Error(res.error ?? fallbackError);
        }
        return renderManagePage();
      })
      .catch((error: unknown) => {
        showActionError(error, fallbackError);
      })
      .finally(() => {
        trigger.disabled = false;
        trigger.textContent = idleLabel;
      });
  };

  let state: ManageStateReply | undefined;
  try {
    state = (await chrome.runtime.sendMessage({
      type: "getManageState",
    })) as ManageStateReply | undefined;
  } catch (error) {
    pillEl.className = "pill warn";
    pillEl.textContent = "Error";
    grantsList.textContent = formatError(
      error,
      "Could not load extension state.",
    );
    return;
  }

  if (!state || !state.ok) {
    pillEl.className = "pill warn";
    pillEl.textContent = "Error";
    grantsList.textContent = state?.error ?? "Could not load extension state.";
    return;
  }

  if (state.daemonReachable) {
    pillEl.className = "pill ok";
    pillEl.textContent = state.nativeSubscribed
      ? "Linger Computer online"
      : "Linger reachable";
  } else {
    pillEl.className = "pill warn";
    pillEl.textContent = "Linger Computer offline";
  }

  if (state.pendingPairing) {
    const pairing = state.pendingPairing;
    pendingCard.classList.remove("hidden");
    pendingDesc.textContent = `${pairing.computer_name} is waiting to pair with this Chrome profile.`;
    pendingCode.textContent = pairing.code;
    openPairBtn.onclick = () => {
      void chrome.runtime
        .sendMessage({
          type: "openPairingPage",
          requestId: pairing.request_id,
        })
        .catch((error: unknown) => {
          showActionError(error, "Could not open pairing request.");
        });
    };
  } else {
    pendingCard.classList.add("hidden");
  }

  const grants = state.grants ?? [];
  grantsList.replaceChildren();
  if (grants.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = state.daemonReachable
      ? "No computer is paired with this Chrome profile yet. Open Linger and click Connect Chrome."
      : "No computer is paired yet. Start Linger on this computer, then click Connect Chrome.";
    grantsList.appendChild(empty);
  } else {
    for (const grant of grants) {
      const row = document.createElement("div");
      row.className = "row";

      const info = document.createElement("div");
      const title = document.createElement("div");
      title.className = "row-title";
      title.textContent = grant.computerName;
      const sub = document.createElement("div");
      sub.className = "row-sub";
      sub.textContent = `Authorized ${new Date(grant.approvedAt).toLocaleString()}`;
      info.append(title, sub);

      const revokeBtn = document.createElement("button");
      revokeBtn.className = "danger";
      revokeBtn.type = "button";
      revokeBtn.textContent = "Revoke";
      revokeBtn.addEventListener("click", () => {
        runManageAction(
          revokeBtn,
          "Revoke",
          { type: "revokeGrant", grantId: grant.grantId },
          "Could not revoke access.",
          "Revoking…",
        );
      });

      row.append(info, revokeBtn);
      grantsList.appendChild(row);
    }
  }

  const sessions = state.sessions ?? [];
  bindManageCleanup();
  clearManageCountdown();
  sessionsList.replaceChildren();
  const liveBadges: Array<{
    readonly expiresAt: string;
    readonly autoResume: boolean;
    readonly pill: HTMLSpanElement;
    readonly extendBtn: HTMLButtonElement;
  }> = [];
  if (sessions.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "No active Agent sessions.";
    sessionsList.appendChild(empty);
  } else {
    for (const session of sessions) {
      const takeover = session.takeover;
      const count = session.tabIds.length;
      const tabSummary =
        count === 1 ? "1 controlled tab" : `${String(count)} controlled tabs`;

      if (takeover) {
        const expiresMs = Date.parse(takeover.expiresAt);
        const remainingSec = Number.isFinite(expiresMs)
          ? Math.max(0, Math.ceil((expiresMs - Date.now()) / 1_000))
          : Math.max(0, Math.ceil(takeover.remainingSec));
        const isWaiting =
          takeover.phase === "awaiting_handback" || remainingSec === 0;

        const card = document.createElement("div");
        card.className = "row-stack takeover";

        const top = document.createElement("div");
        top.className = "row-stack-top";

        const info = document.createElement("div");
        const title = document.createElement("div");
        title.className = "row-title";
        title.textContent = `${session.clientName} · You are in control`;
        const sub = document.createElement("div");
        sub.className = "takeover-banner-sub";
        sub.textContent = `${tabSummary} · Debugger detached · Hand back when done`;
        info.append(title, sub);

        const pill = document.createElement("span");
        pill.className = isWaiting
          ? "takeover-countdown ready"
          : "takeover-countdown";
        pill.textContent = isWaiting ? "Ready" : `${String(remainingSec)}s`;

        top.append(info, pill);
        card.appendChild(top);

        if (takeover.lastError) {
          const errEl = document.createElement("div");
          errEl.className = "takeover-banner-error";
          errEl.textContent = takeover.lastError;
          card.appendChild(errEl);
        }

        const actions = document.createElement("div");
        actions.className = "row-actions";

        const resumeBtn = document.createElement("button");
        resumeBtn.className = "takeover-primary";
        resumeBtn.type = "button";
        resumeBtn.textContent = "Hand back";
        resumeBtn.addEventListener("click", () => {
          runManageAction(
            resumeBtn,
            "Hand back",
            {
              type: "resumeHumanTakeover",
              sessionId: session.id,
              grantId: session.grantId,
            },
            "Could not hand control back.",
          );
        });

        const extendBtn = document.createElement("button");
        extendBtn.className = "takeover-secondary";
        extendBtn.type = "button";
        extendBtn.textContent = `+${String(TAKEOVER_EXTEND_STEP_SEC)}s`;
        extendBtn.disabled = remainingSec >= MAX_TAKEOVER_DURATION_SEC;
        extendBtn.addEventListener("click", () => {
          runManageAction(
            extendBtn,
            `+${String(TAKEOVER_EXTEND_STEP_SEC)}s`,
            {
              type: "extendHumanTakeover",
              sessionId: session.id,
              grantId: session.grantId,
              addSec: TAKEOVER_EXTEND_STEP_SEC,
            },
            "Could not extend takeover timer.",
          );
        });

        const stopBtn = document.createElement("button");
        stopBtn.className = "danger";
        stopBtn.type = "button";
        stopBtn.textContent = "Stop";
        stopBtn.addEventListener("click", () => {
          runManageAction(
            stopBtn,
            "Stop",
            {
              type: "disconnectSession",
              sessionId: session.id,
              grantId: session.grantId,
            },
            "Could not stop session.",
          );
        });

        actions.append(resumeBtn, extendBtn, stopBtn);
        card.appendChild(actions);
        sessionsList.appendChild(card);
        if (!isWaiting) {
          liveBadges.push({
            expiresAt: takeover.expiresAt,
            autoResume: takeover.autoResume,
            pill,
            extendBtn,
          });
        }
        continue;
      }

      const row = document.createElement("div");
      row.className = "row";

      const info = document.createElement("div");
      const title = document.createElement("div");
      title.className = "row-title";
      title.textContent = session.clientName;
      const sub = document.createElement("div");
      sub.className = "row-sub";
      sub.textContent = tabSummary;
      info.append(title, sub);

      const actions = document.createElement("div");
      actions.className = "row-actions";

      const takeoverBtn = document.createElement("button");
      takeoverBtn.className = "popup-btn takeover-trigger";
      takeoverBtn.type = "button";
      takeoverBtn.textContent = `Take over ${String(DEFAULT_TAKEOVER_DURATION_SEC)}s`;
      takeoverBtn.addEventListener("click", () => {
        runManageAction(
          takeoverBtn,
          `Take over ${String(DEFAULT_TAKEOVER_DURATION_SEC)}s`,
          {
            type: "startHumanTakeover",
            sessionId: session.id,
            grantId: session.grantId,
            durationSec: DEFAULT_TAKEOVER_DURATION_SEC,
            focusTab: true,
          },
          "Could not start human takeover.",
        );
      });

      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.textContent = "Stop";
      stopBtn.addEventListener("click", () => {
        runManageAction(
          stopBtn,
          "Stop",
          {
            type: "disconnectSession",
            sessionId: session.id,
            grantId: session.grantId,
          },
          "Could not stop session.",
        );
      });

      actions.append(takeoverBtn, stopBtn);
      row.append(info, actions);
      sessionsList.appendChild(row);
    }
    if (liveBadges.length > 0) {
      manageCountdownTimer = setInterval(() => {
        let anyActive = false;
        let hitAutoResume = false;
        for (const entry of liveBadges) {
          const exp = Date.parse(entry.expiresAt);
          const rem = Number.isFinite(exp)
            ? Math.max(0, Math.ceil((exp - Date.now()) / 1_000))
            : 0;
          if (rem > 0) {
            anyActive = true;
            entry.pill.className = "takeover-countdown";
            entry.pill.textContent = `${String(rem)}s`;
            entry.extendBtn.disabled = rem >= MAX_TAKEOVER_DURATION_SEC;
          } else {
            entry.pill.className = "takeover-countdown ready";
            entry.pill.textContent = "Ready";
            entry.extendBtn.disabled = false;
            if (entry.autoResume) {
              hitAutoResume = true;
            }
          }
        }
        if (!anyActive) {
          clearManageCountdown();
          if (hitAutoResume) {
            void renderManagePage();
          }
        }
      }, 1_000);
    }
    if (sessions.length > 1) {
      const stopAllRow = document.createElement("div");
      stopAllRow.className = "actions";
      const stopAllBtn = document.createElement("button");
      stopAllBtn.className = "danger";
      stopAllBtn.type = "button";
      stopAllBtn.textContent = "Stop All Sessions";
      stopAllBtn.addEventListener("click", () => {
        runManageAction(
          stopAllBtn,
          "Stop All Sessions",
          { type: "disconnectAllSessions" },
          "Could not stop sessions.",
        );
      });
      stopAllRow.appendChild(stopAllBtn);
      sessionsList.appendChild(stopAllRow);
    }
  }

  if (state.fileAccess) {
    fileAccessText.textContent =
      "Enabled. Agents can attach local files in web upload controls.";
    fileAccessActions.classList.add("hidden");
  } else {
    fileAccessText.textContent =
      "Disabled. Turn on 'Allow access to file URLs' in Chrome extension settings if an Agent needs to upload local files.";
    fileAccessActions.classList.remove("hidden");
    openExtSettingsBtn.onclick = () => {
      void chrome.runtime
        .sendMessage({ type: "openExtensionSettings" })
        .catch((error: unknown) => {
          showActionError(error, "Could not open extension settings.");
        });
    };
  }
}

if (typeof document !== "undefined" && document.getElementById("bridge-pill")) {
  void renderManagePage();
}
