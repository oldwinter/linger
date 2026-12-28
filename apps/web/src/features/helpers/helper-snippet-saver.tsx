import "@/app/library-surface.css";
import {
  ArrowRight01Icon,
  SparklesIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  type RefObject,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useInRouterContext, useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { showToast } from "@/components/ui/toast-store";
import {
  LocalComputerPlacementSection,
  useLocalComputerPlacement,
} from "@/features/local-computer/local-computer-placement-section";
import { roomChatPath } from "@/features/rooms/room-routes";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  createHelperFromConversation,
  fromWireHelperPurpose,
  planHelperIntake,
  saveSnippetToHelperMaterials,
} from "./helper-contract";
import {
  describeDistinctHelperOptions,
  filterAuthorizedHandoffTargets,
  hasSameNamePeer,
  HELPER_PURPOSES,
  recommendHelperPurpose,
  type HelperProfileSummary,
  type HelperPurpose,
} from "./helper-model";
import {
  HELPER_PURPOSE_META,
  HelperPurposeBadge,
  HelperPurposeIconTile,
} from "./helper-purpose-badge";
import {
  HelperDistinctSelectOption,
  HelperDistinctTriggerLabel,
  HelperTargetClarification,
} from "./helper-target-clarification";
export {
  HelperMessageSelectionControl,
  type HelperSnippetDraft,
} from "./helper-selection-control";
import type { HelperSnippetDraft } from "./helper-selection-control";
import {
  HELPER_INPUT_CLASS,
  HELPER_SEGMENTED_BAR_CLASS,
  HELPER_TEXTAREA_CLASS,
} from "./helper-ui-styles";
import { helpersMessages as m } from "./helpers.messages";

type SnippetDestinationMode = "existing" | "create";

const FOLLOW_UP_COPY = {
  goal: {
    label: m.followUpGoalLabel,
    placeholder: m.followUpGoalPlaceholder,
  },
  ongoing: {
    label: m.followUpOngoingLabel,
    placeholder: m.followUpOngoingPlaceholder,
  },
  reference: {
    label: m.followUpReferenceLabel,
    placeholder: m.followUpReferencePlaceholder,
  },
} as const;

function OptionalRouterNavigator({
  navigateRef,
}: {
  readonly navigateRef: RefObject<((path: string) => void) | null>;
}) {
  const navigate = useNavigate();
  useEffect(() => {
    navigateRef.current = (path) => {
      void navigate(path, { state: { focusComposer: true } });
    };
    return () => {
      navigateRef.current = null;
    };
  }, [navigate, navigateRef]);
  return null;
}

/**
 * Dialog that saves a user-authored note or selected conversation snippet into
 * an explicitly chosen authorized active helper OR plans and creates a new
 * helper via `planHelperIntake` + explicit preview & confirmation, carrying
 * ONLY the user's confirmed snippet content (never other chat history,
 * permissions, or auto-enabled reminders).
 */
export function HelperSaveSnippetDialog({
  defaultTargetActorId,
  draft,
  helpers,
  onClose,
  onCreatedHelper,
  tenantId,
}: {
  readonly defaultTargetActorId?: string;
  readonly draft: HelperSnippetDraft;
  readonly helpers: readonly HelperProfileSummary[];
  readonly onClose: () => void;
  readonly onCreatedHelper?: (result: {
    actorId: string;
    roomId: string;
  }) => void;
  readonly tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const inRouter = useInRouterContext();
  const t = useT();
  const formId = useId();
  const navigateRef = useRef<((path: string) => void) | null>(null);

  const writableHelpers = useMemo(
    () => filterAuthorizedHandoffTargets(helpers),
    [helpers],
  );
  const canCreateFromSnippet = Boolean(
    draft.sourceRoomId && draft.sourceMessageId,
  );
  const [destination, setDestination] = useState<SnippetDestinationMode>(() =>
    writableHelpers.length > 0 ? "existing" : "create",
  );
  const [topic, setTopic] = useState(() => draft.initialTopic ?? "");
  const [content, setContent] = useState(() => draft.content);
  const writableOptions = useMemo(
    () =>
      describeDistinctHelperOptions(writableHelpers, (p) =>
        t(HELPER_PURPOSE_META[p].label),
      ),
    [t, writableHelpers],
  );
  const writableOptionById = useMemo(
    () => new Map(writableOptions.map((item) => [item.helper.actorId, item])),
    [writableOptions],
  );

  const [targetActorId, setTargetActorId] = useState(() => {
    if (defaultTargetActorId) {
      const explicit = writableHelpers.find(
        (item) => item.actorId === defaultTargetActorId,
      );
      if (explicit && !hasSameNamePeer(explicit, writableHelpers)) {
        return explicit.actorId;
      }
      return "";
    }
    const candidate =
      writableHelpers.find((item) => item.purpose === "reference") ??
      writableHelpers[0];
    if (!candidate || hasSameNamePeer(candidate, writableHelpers)) {
      return "";
    }
    return candidate.actorId;
  });

  // Mode B ("create"): planHelperIntake + editable purpose/name + preview confirm
  const initialRecommendation = useMemo(
    () => recommendHelperPurpose(draft.initialTopic || draft.content),
    [draft.content, draft.initialTopic],
  );
  const [purpose, setPurpose] = useState<HelperPurpose>(
    () => initialRecommendation.purpose,
  );
  const [manualPurpose, setManualPurpose] = useState(false);
  const [helperName, setHelperName] = useState(
    () => initialRecommendation.suggestedName || (draft.initialTopic ?? ""),
  );
  const [expectation, setExpectation] = useState("");
  const [confirmPreview, setConfirmPreview] = useState(false);

  const isCreateMode = destination === "create" && canCreateFromSnippet;
  const intakeIntent = (topic.trim() || content.trim()).slice(0, 240);
  const intakePlanQuery = useQuery({
    queryKey: [
      "teamhub",
      tenantId,
      "helper-intake-plan",
      draft.sourceRoomId ?? "",
      draft.sourceMessageId ?? "",
      intakeIntent,
    ],
    queryFn: () =>
      planHelperIntake(client, {
        intentText: intakeIntent,
        sourceMessageIds: draft.sourceMessageId
          ? [draft.sourceMessageId]
          : undefined,
        sourceRoomId: draft.sourceRoomId,
        tenantId,
      }),
    enabled:
      isCreateMode &&
      intakeIntent.length > 0 &&
      typeof client.api?.POST === "function",
    retry: false,
    staleTime: 15_000,
  });

  const plannedPurpose = fromWireHelperPurpose(
    intakePlanQuery.data?.selected_purpose,
  );
  const effectivePurpose =
    manualPurpose || !plannedPurpose ? purpose : plannedPurpose;

  const similarHelpers = useMemo(() => {
    const serverMatches = intakePlanQuery.data?.similar_helpers ?? [];
    if (serverMatches.length === 0) return [];
    const writableById = new Map(
      writableHelpers.map((item) => [item.actorId, item]),
    );
    return serverMatches
      .map((match) => writableById.get(match.helper.actor_id))
      .filter((item): item is HelperProfileSummary => Boolean(item))
      .slice(0, 2);
  }, [intakePlanQuery.data?.similar_helpers, writableHelpers]);

  const placementState = useLocalComputerPlacement({
    client,
    enabled: isCreateMode,
    tenantId,
  });

  const selectedTargetOption = writableOptionById.get(targetActorId);
  const targetHelper =
    selectedTargetOption && !selectedTargetOption.ambiguous
      ? selectedTargetOption.helper
      : undefined;

  const saveMutation = useMutation({
    mutationFn: () => {
      if (!targetHelper) {
        throw new Error(t(m.saveSnippetNoTarget));
      }
      return saveSnippetToHelperMaterials(client, queryClient, {
        content: content.trim(),
        sourceLabel: draft.sourceLabel,
        sourceMessageId: draft.sourceMessageId,
        sourceRoomId: draft.sourceRoomId,
        targetAgentActorId: targetHelper.actorId,
        tenantId,
        topic: topic.trim(),
      });
    },
    onSuccess: () => {
      if (targetHelper && selectedTargetOption) {
        showToast({
          message: t(m.saveSnippetSuccess, {
            target: selectedTargetOption.label,
          }),
          tone: "success",
        });
      }
      onClose();
    },
  });

  const createMutation = useMutation({
    mutationFn: () => {
      const placement = placementState.resolvedPlacement;
      if (!placement) {
        throw new Error(t(m.deviceSetupNeeded));
      }
      return createHelperFromConversation(client, queryClient, {
        confirmedSummary: content.trim(),
        expectation: expectation.trim(),
        name: helperName.trim(),
        placement,
        purpose: effectivePurpose,
        sourceMessageIds: draft.sourceMessageId
          ? [draft.sourceMessageId]
          : undefined,
        sourceRoomId: draft.sourceRoomId,
        tenantId,
        topic: topic.trim(),
      });
    },
    onSuccess: (created) => {
      showToast({
        message: t(m.saveSnippetCreatedSuccess, { name: helperName.trim() }),
        tone: "success",
      });
      onCreatedHelper?.({ actorId: created.actorId, roomId: created.roomId });
      onClose();
      if (created.roomId && navigateRef.current) {
        navigateRef.current(roomChatPath(tenantId, created.roomId));
      }
    },
  });

  const isPending = saveMutation.isPending || createMutation.isPending;
  const activeError = isCreateMode ? createMutation.error : saveMutation.error;
  const canSubmitExisting =
    topic.trim().length > 0 &&
    content.trim().length > 0 &&
    Boolean(targetHelper);
  const canSubmitCreate =
    helperName.trim().length > 0 &&
    content.trim().length > 0 &&
    placementState.placementReady;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isPending) return;
    if (isCreateMode) {
      if (!canSubmitCreate) return;
      if (!confirmPreview) {
        setConfirmPreview(true);
        return;
      }
      createMutation.mutate();
      return;
    }
    if (!canSubmitExisting) return;
    saveMutation.mutate();
  }

  // Step 2 for Mode B: Explicit Preview & Confirmation before creating new helper
  if (confirmPreview && isCreateMode) {
    return (
      <>
        {inRouter ? (
          <OptionalRouterNavigator navigateRef={navigateRef} />
        ) : null}
        <ModalDialog
          onClose={() => {
            if (!createMutation.isPending) setConfirmPreview(false);
          }}
          size="sm"
          title={t(m.saveSnippetPreviewTitle)}
          footer={
            <>
              <Button
                disabled={createMutation.isPending}
                onClick={() => setConfirmPreview(false)}
                tone="ghost"
                type="button"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                loading={createMutation.isPending}
                onClick={() => createMutation.mutate()}
                tone="primary"
                type="button"
              >
                {t(m.saveSnippetConfirmCreate)}
              </Button>
            </>
          }
        >
          <div
            className="space-y-3.5 px-5 py-4"
            data-testid="helper-snippet-create-preview"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5">
              <span className="text-sm font-medium text-foreground">
                {helperName.trim()}
              </span>
              <HelperPurposeBadge purpose={effectivePurpose} />
            </div>
            <section className="space-y-1.5 rounded-xl border border-border bg-muted/40 px-3.5 py-3">
              <p className="text-2xs font-medium text-app-muted">
                {t(m.saveSnippetPreviewCarryLabel)}
              </p>
              <p className="whitespace-pre-line text-xs leading-5 text-foreground">
                {content.trim()}
              </p>
              {draft.sourceLabel ? (
                <p className="pt-1 text-2xs text-app-muted">
                  {t(m.saveSnippetSourceLabel, { source: draft.sourceLabel })}
                </p>
              ) : null}
            </section>
            <p className="flex items-start gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-xs leading-5 text-app-muted">
              <Icon className="mt-0.5 shrink-0" icon={SparklesIcon} size={14} />
              <span>{t(m.saveSnippetPrivacyNotice)}</span>
            </p>
            {createMutation.error ? (
              <p className="text-xs text-app-danger" role="alert">
                {createMutation.error instanceof TeamHubError &&
                createMutation.error.message
                  ? createMutation.error.message
                  : t(m.saveSnippetCreateFailed)}
              </p>
            ) : null}
          </div>
        </ModalDialog>
      </>
    );
  }

  const followUp = FOLLOW_UP_COPY[effectivePurpose];

  return (
    <>
      {inRouter ? <OptionalRouterNavigator navigateRef={navigateRef} /> : null}
      <ModalDialog
        onClose={() => {
          if (!isPending) onClose();
        }}
        size={isCreateMode ? "md" : "sm"}
        title={t(m.saveSnippetDialogTitle)}
        footer={
          <>
            <Button
              disabled={isPending}
              onClick={onClose}
              tone="ghost"
              type="button"
            >
              {t(commonMessages.cancel)}
            </Button>
            <Button
              disabled={isCreateMode ? !canSubmitCreate : !canSubmitExisting}
              form={formId}
              loading={isPending}
              tone="primary"
              type="submit"
            >
              {isCreateMode
                ? t(m.saveSnippetPreviewSubmit)
                : t(m.saveSnippetSubmit)}
            </Button>
          </>
        }
      >
        <form
          className="space-y-4 px-5 py-4"
          data-testid="helper-save-snippet-dialog"
          id={formId}
          onSubmit={handleSubmit}
        >
          {canCreateFromSnippet ? (
            <div className={HELPER_SEGMENTED_BAR_CLASS} role="tablist">
              {(["existing", "create"] as const).map((tab) => {
                const selected = destination === tab;
                return (
                  <button
                    aria-selected={selected}
                    className={cn(
                      "rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      selected
                        ? "bg-card text-foreground shadow-xs"
                        : "text-app-muted hover:text-app-ink",
                    )}
                    data-snippet-mode={tab}
                    key={tab}
                    onClick={() => {
                      setDestination(tab);
                      setConfirmPreview(false);
                    }}
                    role="tab"
                    type="button"
                  >
                    {t(
                      tab === "existing"
                        ? m.saveSnippetModeExisting
                        : m.saveSnippetModeCreate,
                    )}
                  </button>
                );
              })}
            </div>
          ) : null}

          <label className="block space-y-1.5">
            <span className="block text-xs font-medium text-app-ink">
              {t(isCreateMode ? m.nicknameLabel : m.saveSnippetTopicLabel)}
            </span>
            <input
              className={HELPER_INPUT_CLASS}
              maxLength={isCreateMode ? 40 : 80}
              onChange={(event) => {
                if (isCreateMode) setHelperName(event.target.value);
                else setTopic(event.target.value);
              }}
              placeholder={t(
                isCreateMode
                  ? m.nicknamePlaceholder
                  : m.saveSnippetTopicPlaceholder,
              )}
              type="text"
              value={isCreateMode ? helperName : topic}
            />
          </label>

          <label className="block space-y-1.5">
            <span className="block text-xs font-medium text-app-ink">
              {t(m.saveSnippetContentLabel)}
            </span>
            <textarea
              className={HELPER_TEXTAREA_CLASS}
              maxLength={1200}
              onChange={(event) => setContent(event.target.value)}
              placeholder={t(m.saveSnippetContentPlaceholder)}
              rows={4}
              value={content}
            />
          </label>

          {isCreateMode ? (
            <>
              {intakePlanQuery.isFetching ? (
                <p className="flex items-center gap-2 text-xs text-app-muted">
                  <Spinner size={12} />
                  <span>{t(m.saveSnippetPlanLoading)}</span>
                </p>
              ) : null}

              {similarHelpers.length > 0 ? (
                <div
                  className="space-y-1.5"
                  data-testid="snippet-similar-helpers"
                >
                  {similarHelpers.map((helper) => {
                    const option = writableOptionById.get(helper.actorId);
                    return (
                      <button
                        className="flex w-full items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2 text-left transition-colors hover:border-border-hover hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        key={helper.actorId}
                        onClick={() => {
                          setTargetActorId(helper.actorId);
                          setDestination("existing");
                        }}
                        type="button"
                      >
                        <HelperPurposeIconTile
                          purpose={helper.purpose}
                          size="sm"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block break-words text-xs font-medium text-foreground">
                            {t(m.saveSnippetSwitchToExisting, {
                              name: option?.label ?? helper.name,
                            })}
                          </span>
                          {option?.ambiguous ? (
                            <span className="block break-words text-2xs text-(--app-status-warning-text)">
                              {t(m.ambiguousReuseHint)}
                            </span>
                          ) : null}
                        </span>
                        <Icon
                          className="shrink-0 text-app-muted"
                          icon={ArrowRight01Icon}
                          size={14}
                        />
                      </button>
                    );
                  })}
                </div>
              ) : null}

              <section className="space-y-2" aria-label={t(m.howToHelpHeading)}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-app-ink">
                    {t(m.howToHelpHeading)}
                  </span>
                  <span className="text-2xs text-app-muted">
                    {manualPurpose
                      ? t(m.manuallyChosenBadge)
                      : t(m.recommendedBadge)}
                  </span>
                </div>
                <div
                  className="grid grid-cols-1 gap-2 sm:grid-cols-3"
                  role="group"
                  aria-label={t(m.howToHelpHeading)}
                >
                  {HELPER_PURPOSES.map((candidate) => {
                    const meta = HELPER_PURPOSE_META[candidate];
                    const selected = candidate === effectivePurpose;
                    return (
                      <button
                        aria-pressed={selected}
                        className={cn(
                          "relative flex flex-row items-center gap-2 rounded-xl border px-3 py-2 text-left transition-[background-color,border-color,box-shadow] duration-(--app-micro-duration) ease-(--app-emphasized-curve) motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:flex-col sm:items-start",
                          selected
                            ? "border-foreground/30 bg-accent shadow-xs"
                            : "border-border bg-card hover:border-border-hover hover:bg-app-hover",
                        )}
                        data-snippet-purpose={candidate}
                        key={candidate}
                        onClick={() => {
                          setPurpose(candidate);
                          setManualPurpose(true);
                        }}
                        type="button"
                      >
                        <HelperPurposeIconTile purpose={candidate} size="sm" />
                        <span className="min-w-0 flex-1 text-xs font-medium text-foreground">
                          {t(meta.label)}
                        </span>
                        {selected ? (
                          <span
                            aria-hidden="true"
                            className="top-2 right-2 text-foreground sm:absolute"
                          >
                            <Icon icon={Tick02Icon} size={13} />
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </section>

              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-app-ink">
                  {t(followUp.label)}
                </span>
                <input
                  className={HELPER_INPUT_CLASS}
                  maxLength={140}
                  onChange={(event) => setExpectation(event.target.value)}
                  placeholder={t(followUp.placeholder)}
                  type="text"
                  value={expectation}
                />
              </label>

              <LocalComputerPlacementSection
                hideLabel={t(m.deviceSummaryHide)}
                onNavigateAway={onClose}
                setupNeededLabel={t(m.deviceSetupNeeded)}
                showLabel={t(m.deviceSummaryConfigure)}
                state={placementState}
                summaryLabel={(computer, model) =>
                  t(m.deviceSummaryLabel, { computer, model })
                }
                tenantId={tenantId}
              />
            </>
          ) : writableHelpers.length > 0 ? (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-app-ink">
                {t(m.saveSnippetTargetLabel)}
              </span>
              <Select
                aria-label={t(m.saveSnippetTargetLabel)}
                className="w-full"
                onValueChange={setTargetActorId}
                placeholder={t(m.completeGoalTargetPlaceholder)}
                popupClassName="runtime-model-select-popup"
                value={targetActorId}
              >
                {writableOptions.map((option) => (
                  <SelectItem
                    key={option.helper.actorId}
                    triggerLabel={
                      <HelperDistinctTriggerLabel option={option} />
                    }
                    value={option.helper.actorId}
                  >
                    <HelperDistinctSelectOption option={option} />
                  </SelectItem>
                ))}
              </Select>
              <HelperTargetClarification
                onAfterInspect={onClose}
                options={writableOptions}
                selectedOption={selectedTargetOption}
                summaryTestId="snippet-selected-target-summary"
                tenantId={tenantId}
                warningTestId="snippet-ambiguous-target-warning"
              />
            </div>
          ) : (
            <p className="text-xs text-app-muted" role="status">
              {t(m.saveSnippetNoTarget)}
            </p>
          )}

          <p className="text-2xs leading-4 text-app-muted">
            {t(m.saveSnippetPrivacyNotice)}
          </p>

          {draft.sourceLabel ? (
            <p className="text-2xs text-app-muted">
              {t(m.saveSnippetSourceLabel, { source: draft.sourceLabel })}
            </p>
          ) : null}

          {activeError ? (
            <p className="text-xs text-app-danger" role="alert">
              {activeError instanceof TeamHubError && activeError.message
                ? activeError.message
                : t(
                    isCreateMode
                      ? m.saveSnippetCreateFailed
                      : m.saveSnippetFailed,
                  )}
            </p>
          ) : null}
        </form>
      </ModalDialog>
    </>
  );
}
