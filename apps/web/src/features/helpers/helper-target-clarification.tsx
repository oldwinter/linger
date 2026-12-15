import "@/app/library-surface.css";
import { AlertCircleIcon } from "@hugeicons/core-free-icons";
import { useInRouterContext, useNavigate } from "react-router";

import { Icon } from "@/components/ui/icon";
import { roomChatPath } from "@/features/rooms/room-routes";
import { useT } from "@/i18n/use-translation";

import {
  normalizeVisibleHelperKey,
  type DistinctHelperOption,
} from "./helper-model";
import { helpersMessages as m } from "./helpers.messages";

function RoomInspectButtons({
  onAfterNavigate,
  roomIds,
  tenantId,
}: {
  readonly onAfterNavigate?: () => void;
  readonly roomIds: readonly string[];
  readonly tenantId: string;
}) {
  const navigate = useNavigate();
  const t = useT();
  return (
    <div className="flex flex-wrap gap-1.5 pl-5">
      {roomIds.map((roomId, index) => (
        <button
          className="rounded-md border border-(--app-status-warning-border) bg-card px-2 py-0.5 text-2xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          key={roomId}
          onClick={() => {
            onAfterNavigate?.();
            void navigate(roomChatPath(tenantId, roomId));
          }}
          type="button"
        >
          {t(m.ambiguousInspectAction, { index: index + 1 })}
        </button>
      ))}
    </div>
  );
}

/**
 * Renders a two-line wrapping option inside `runtime-model-select-popup` so
 * same-name helper disambiguators never suffer secondary single-line clipping
 * in `md` modals or 375px narrow viewports.
 */
export function HelperDistinctSelectOption({
  option,
}: {
  readonly option: DistinctHelperOption;
}) {
  if (!option.sameNameCollision) {
    return option.label;
  }
  if (!option.excerpt) {
    return (
      <span className="block break-words leading-snug">{option.label}</span>
    );
  }
  return (
    <span className="block break-words leading-snug">
      <span className="block font-medium text-foreground">
        {option.heading}
      </span>{" "}
      <span className="block text-2xs text-app-muted">{option.excerpt}</span>
    </span>
  );
}

/**
 * Keeps the distinguishing tail (`excerpt` or `purposeText`) pinned visible in
 * the closed Select trigger while letting only the shared helper name shrink
 * first on narrow viewports.
 */
export function HelperDistinctTriggerLabel({
  option,
}: {
  readonly option: DistinctHelperOption;
}) {
  const badge = option.excerpt || option.purposeText;
  if (!option.sameNameCollision || !badge) {
    return option.label;
  }
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="min-w-0 truncate">{option.helper.name}</span>{" "}
      <span className="shrink-0 text-xs text-app-muted">{badge}</span>
    </span>
  );
}

/**
 * Displays either a clear target confirmation summary for distinguishable
 * same-name helpers, or a blocking ambiguity warning with inspect actions when
 * two selectable helpers still share the exact same name and description.
 */
export function HelperTargetClarification({
  onAfterInspect,
  options,
  selectedOption,
  summaryTestId,
  tenantId,
  warningTestId,
}: {
  readonly onAfterInspect?: () => void;
  readonly options: readonly DistinctHelperOption[];
  readonly selectedOption?: DistinctHelperOption;
  readonly summaryTestId: string;
  readonly tenantId: string;
  readonly warningTestId: string;
}) {
  const t = useT();
  const inRouter = useInRouterContext();
  if (!selectedOption) return null;

  if (selectedOption.ambiguous) {
    const labelKey = normalizeVisibleHelperKey(selectedOption.label);
    const matchingRooms = options
      .filter((item) => normalizeVisibleHelperKey(item.label) === labelKey)
      .map((item) => item.helper.roomId)
      .filter((roomId): roomId is string => Boolean(roomId));

    return (
      <div
        className="space-y-2 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2.5 text-xs leading-5 text-(--app-status-warning-text)"
        data-testid={warningTestId}
        role="alert"
      >
        <div className="flex items-start gap-2">
          <Icon className="mt-0.5 shrink-0" icon={AlertCircleIcon} size={14} />
          <span>{t(m.ambiguousTargetBlocked)}</span>
        </div>
        {inRouter && matchingRooms.length > 0 ? (
          <RoomInspectButtons
            onAfterNavigate={onAfterInspect}
            roomIds={matchingRooms}
            tenantId={tenantId}
          />
        ) : null}
      </div>
    );
  }

  if (!selectedOption.sameNameCollision) return null;

  return (
    <div
      className="rounded-lg border border-border/80 bg-muted/35 px-3 py-2 text-xs leading-5 text-app-muted"
      data-testid={summaryTestId}
    >
      <p className="font-medium break-words text-foreground">
        {t(m.selectedTargetConfirmation, { target: selectedOption.label })}
      </p>
      {selectedOption.detail ? (
        <p className="mt-0.5 break-words text-2xs text-app-muted">
          {selectedOption.detail}
        </p>
      ) : null}
    </div>
  );
}
