import { Alert02Icon } from "@hugeicons/core-free-icons";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { showToast } from "@/components/ui/toast-store";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  type AssignableLocalModelAgent,
  isAgentUsingModel,
  usedByAgentNames,
} from "./local-model-agents";
import { localModelsMessages as m } from "./local-models.messages";
import {
  getDesktopModelStorageApi,
  hasDesktopModelStorageApi,
  type DesktopModelStorageApi,
} from "./locmodel-ux-lingerx/model-storage-client";
import { localModelsUxMessages as ux } from "./locmodel-ux-lingerx/local-models-ux.messages";
import type { LocalModelsView } from "./local-models-queries";
import {
  formatGigabytes,
  freedBytes,
  joinList,
  makeRoomSelection,
  makesRoom,
  modelBaseName,
  type LoadCheck,
  type ModelEntry,
} from "./local-models-rules";

// Dialogs follow the app's plain style: a title and one short description.
// Who uses the model is the description's last sentence, and the title then
// carries a warning icon, since the action reaches those Agents.
function agentsTitle(title: string, names: readonly string[]): ReactNode {
  if (!names.length) return title;
  return (
    <span className="flex items-center gap-2">
      <Icon
        className="shrink-0 text-app-warning"
        icon={Alert02Icon}
        size={18}
      />
      {title}
    </span>
  );
}

function withAgents(text: string, names: readonly string[], t: Translate) {
  return names.length ? `${text} ${t(m.usedByAgents)}` : text;
}

/**
 * Loading would overfill the pool. When unloading some loaded models makes
 * room, the dialog names the ones it picks (fewest, unused first) and loads
 * after unloading them; otherwise it says how short memory is.
 */
export function MakeRoomDialog({
  assignableAgents = [],
  blockedReason,
  check,
  disabled,
  entry,
  onClose,
  onConfirm,
  onForceLoad,
  switchSource = false,
  view,
}: {
  assignableAgents?: readonly AssignableLocalModelAgent[];
  /** Shown when the target variant is no longer eligible under active filters. */
  blockedReason?: string;
  check: LoadCheck;
  /** The model can no longer be loaded, or its Computer took no actions. */
  disabled: boolean;
  entry: ModelEntry;
  onClose: () => void;
  onConfirm: (unloadIds: string[], switchAgentIds: string[]) => void;
  onForceLoad?: (unloadIds: string[], switchAgentIds: string[]) => void;
  /** Opened from Use on an idle model: confirming switches the model source once loaded. */
  switchSource?: boolean;
  view: LocalModelsView;
}) {
  const t = useT();
  const name = modelBaseName(entry.model);
  const roomFreeNow = check.freeBytes >= check.needBytes;
  const unloadIds = roomFreeNow ? [] : makeRoomSelection(check);
  const enough = roomFreeNow || makesRoom(check, new Set(unloadIds));
  const unloading = check.loaded.filter((item) =>
    unloadIds.includes(item.model.id),
  );
  const computerId = view.computer.computer_id;
  // Agents on an unloaded model move to the new one once it loads.
  const switchAgents = assignableAgents.filter(
    (agent) =>
      !agent.busy &&
      unloading.some((item) => isAgentUsingModel(item, agent, computerId)),
  );
  const switchAgentIds = entry.model.pi_model
    ? switchAgents.map((agent) => agent.actorId)
    : [];
  // Older Computers (< 0.66.0) reject `force` and never report
  // `minimum_memory_bytes` or `can_force`, so pre-load unified fallback
  // applies only when the snapshot carries admission-v2 metadata.
  const unifiedFitsHardware =
    check.pool.kind === "unified" &&
    (view.computer.host?.ram_total_bytes ?? 0) >= check.needBytes;
  const allowForceLoad =
    !enough &&
    Boolean(onForceLoad) &&
    (check.canForce === true ||
      entry.model.error?.can_force === true ||
      (check.canForce !== false &&
        entry.model.error?.can_force !== false &&
        entry.model.minimum_memory_bytes !== undefined &&
        unifiedFitsHardware));

  const description = roomFreeNow
    ? t(m.roomFreeNow, { free: formatGigabytes(check.freeBytes, t) })
    : enough
      ? [
          t(m.makeRoomUnloads, {
            names: joinList(
              unloading.map((item) => modelBaseName(item.model)),
              t,
            ),
            size: formatGigabytes(freedBytes(unloading), t),
          }),
          switchAgentIds.length || switchSource
            ? t(m.makeRoomSwitchAgents, { model: name })
            : undefined,
        ]
          .filter(Boolean)
          .join(" ")
      : [
          t(m.notEnoughMemoryBody, {
            free: formatGigabytes(check.freeBytes, t),
            name,
            need: formatGigabytes(check.needBytes, t),
          }),
          allowForceLoad ? t(m.loadAnywayWarning) : undefined,
        ]
          .filter(Boolean)
          .join(" ");

  return (
    <ModalDialog
      description={description}
      footer={
        <>
          <Button onClick={onClose} size="compact">
            {t(commonMessages.cancel)}
          </Button>
          {enough ? (
            <Button
              disabled={disabled || Boolean(blockedReason)}
              onClick={() => onConfirm(unloadIds, switchAgentIds)}
              size="compact"
              tone="primary"
            >
              {t(unloadIds.length ? m.unloadAndLoad : m.actionLoad)}
            </Button>
          ) : allowForceLoad && onForceLoad ? (
            <Button
              disabled={disabled || Boolean(blockedReason)}
              onClick={() => onForceLoad([], switchAgentIds)}
              size="compact"
              // A risky way out, so it is not the dialog's main action.
              tone="secondary"
            >
              {t(m.actionLoadAnyway)}
            </Button>
          ) : null}
        </>
      }
      onClose={onClose}
      size="sm"
      title={
        enough ? t(m.makeRoomTitleNamed, { name }) : t(m.notEnoughMemoryTitle)
      }
    >
      {blockedReason ? (
        <FormFeedback tone="warning">{blockedReason}</FormFeedback>
      ) : null}
    </ModalDialog>
  );
}

/** Unloading frees memory immediately and puts the model on standby. */
export function UnloadModelDialog({
  assignableAgents = [],
  disabled,
  entry,
  onClose,
  onConfirm,
  view,
}: {
  assignableAgents?: readonly AssignableLocalModelAgent[];
  /** The action no longer applies, or its Computer takes no actions. */
  disabled: boolean;
  entry: ModelEntry;
  onClose: () => void;
  onConfirm: () => void;
  view: LocalModelsView;
}) {
  const t = useT();
  const names = usedByAgentNames(
    entry,
    assignableAgents,
    view.computer.computer_id,
  );
  return (
    <ModalDialog
      // The dialog opens only when Agents use the model: stopping frees
      // memory, and they start it again when they next need it.
      description={
        names.length
          ? `${t(m.unloadDescription, {
              size: formatGigabytes(entry.model.memory_bytes, t),
            })} ${t(m.unloadRestartsFor)}`
          : t(m.unloadDescription, {
              size: formatGigabytes(entry.model.memory_bytes, t),
            })
      }
      footer={
        <>
          <Button onClick={onClose} size="compact">
            {t(commonMessages.cancel)}
          </Button>
          <Button
            disabled={disabled}
            onClick={onConfirm}
            size="compact"
            tone="primary"
          >
            {t(m.actionUnload)}
          </Button>
        </>
      }
      onClose={onClose}
      size="sm"
      title={agentsTitle(
        t(m.unloadTitle, { name: modelBaseName(entry.model) }),
        names,
      )}
    >
      {null}
    </ModalDialog>
  );
}

/**
 * Removing a downloaded model defaults to the OS Trash so multi-GB files
 * stay recoverable; only the explicit permanent-deletion checkbox deletes
 * in place. When no Desktop storage bridge is present (plain browser),
 * the dialog keeps the legacy gateway remove.
 */
export function RemoveModelDialog({
  assignableAgents = [],
  disabled,
  entry,
  isLocalDesktop,
  onClose,
  onConfirm,
  storageApi,
  view,
}: {
  assignableAgents?: readonly AssignableLocalModelAgent[];
  /** The action no longer applies, or its Computer takes no actions. */
  disabled: boolean;
  entry: ModelEntry;
  /**
   * Whether the viewed computer is this Desktop. Undefined derives it from
   * the Desktop bridge identity so a remote computer never falls through to
   * this machine's local Trash bridge.
   */
  isLocalDesktop?: boolean;
  onClose: () => void;
  onConfirm: (permanent: boolean) => void;
  /** Test override; undefined detects the Desktop bridge on window. */
  storageApi?: DesktopModelStorageApi | null;
  view: LocalModelsView;
}) {
  const t = useT();
  const queryClient = useContext(QueryClientContext);
  const desktop = useDesktopComputer();
  const [permanent, setPermanent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);
  const api =
    storageApi === undefined ? getDesktopModelStorageApi() : storageApi;
  const verifiedLocalDesktop =
    isLocalDesktop ??
    Boolean(
      desktop?.status?.computerId &&
      desktop.status.computerId === view.computer.computer_id,
    );
  const canTrash =
    verifiedLocalDesktop && hasDesktopModelStorageApi(api ?? undefined);
  const names = usedByAgentNames(
    entry,
    assignableAgents,
    view.computer.computer_id,
  );
  // Verified on-disk bytes only: disk_bytes from the daemon's physical
  // inventory. The download estimate is never used for immediate
  // reclamation claims; unknown sizes fall back to plain copy.
  const storedBytes =
    entry.model.storage?.files_present && entry.model.storage.disk_bytes > 0
      ? entry.model.storage.disk_bytes
      : 0;
  const size = formatGigabytes(
    storedBytes > 0 ? storedBytes : entry.model.download_bytes,
    t,
  );
  const permanentSize =
    storedBytes > 0 ? formatGigabytes(storedBytes, t) : null;

  const confirm = async () => {
    if (!canTrash || !api?.trashDeleteModel) {
      onConfirm(permanent);
      return;
    }
    setBusy(true);
    setErrorNotice(null);
    try {
      const res = await api.trashDeleteModel({
        modelId: entry.model.id,
        permanent,
      });
      if (res.ok) {
        if (res.data.warning) {
          showToast({
            message: t(ux.removeCleanupPendingToast),
            tone: "neutral",
          });
        } else {
          showToast({
            message: permanent
              ? res.data.freedBytes > 0
                ? t(ux.removePermanentlyDeletedToast, {
                    size: formatGigabytes(res.data.freedBytes, t),
                  })
                : t(ux.removePermanentlyDeletedToastPlain)
              : t(ux.removeMovedToTrashToast),
            tone: "success",
          });
        }
        const computerId = view.computer.computer_id;
        void queryClient?.invalidateQueries({
          predicate: (query) => query.queryKey.includes(computerId),
        });
        onClose();
        return;
      }
      if (res.code === "DELETE_OUTCOME_UNCONFIRMED") {
        const computerId = view.computer.computer_id;
        void queryClient?.invalidateQueries({
          predicate: (query) => query.queryKey.includes(computerId),
        });
      }
      setErrorNotice(
        res.code === "DELETE_OUTCOME_UNCONFIRMED"
          ? t(ux.removeOutcomeUnconfirmedNotice)
          : res.code === "TRASH_UNAVAILABLE"
            ? t(ux.removeTrashUnavailableNotice)
            : res.code === "MODEL_BUSY"
              ? t(ux.removeBusyNotice)
              : t(ux.removeFailedGeneric),
      );
    } catch {
      setErrorNotice(t(ux.removeFailedGeneric));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalDialog
      description={
        canTrash && permanent && permanentSize === null
          ? withAgents(t(ux.removePermanentDescriptionPlain), names, t)
          : canTrash
            ? withAgents(
                t(
                  permanent
                    ? ux.removePermanentDescriptionUpTo
                    : ux.removeTrashDescription,
                  { size: permanent ? (permanentSize ?? size) : size },
                ),
                names,
                t,
              )
            : withAgents(t(m.removeDescription, { size }), names, t)
      }
      footer={
        <>
          <Button onClick={onClose} size="compact">
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            disabled={disabled || busy}
            onClick={() => void confirm()}
            size="compact"
            tone="danger"
          >
            {canTrash
              ? t(permanent ? ux.removeDeletePermanently : ux.removeMoveToTrash)
              : t(commonMessages.remove)}
          </Button>
        </>
      }
      onClose={onClose}
      size="sm"
      title={agentsTitle(
        t(m.removeTitle, { name: modelBaseName(entry.model) }),
        names,
      )}
    >
      {canTrash || errorNotice ? (
        <div className="flex flex-col gap-3 px-5 py-3">
          {canTrash ? (
            <label className="flex cursor-pointer items-start gap-2.5 text-sm text-foreground">
              <input
                checked={permanent}
                className="mt-0.5 size-4 shrink-0 accent-foreground"
                data-testid="remove-model-permanent"
                disabled={busy}
                onChange={(event) => {
                  setPermanent(event.target.checked);
                  setErrorNotice(null);
                }}
                type="checkbox"
              />
              <span>
                {permanentSize !== null
                  ? t(ux.removePermanentCheckboxUpTo, { size: permanentSize })
                  : t(ux.removePermanentCheckboxPlain)}
              </span>
            </label>
          ) : null}
          {errorNotice ? (
            <FormFeedback tone="danger">{errorNotice}</FormFeedback>
          ) : null}
        </div>
      ) : null}
    </ModalDialog>
  );
}
