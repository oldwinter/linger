import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowTurnBackwardIcon,
  CheckmarkCircle01Icon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  appendPermanentRuleToInstructions,
  extractNeverRedlinesFromInstructions,
  extractPermanentRulesFromInstructions,
  MAX_PERMANENT_RULE_LENGTH,
  MAX_PERMANENT_RULES,
  normalizePermanentRule,
  permanentRuleStatus,
} from "@/features/helpers/helper-brief";
import { tenantAgentsQueryKey } from "@/features/rooms/room-queries";
import {
  createMyPermanentRule,
  myRulesQueryKey,
  myRulesQueryOptions,
} from "@/features/settings/my-rules-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import {
  createVaultMirrorClient,
  type VaultMirrorClient,
} from "@/features/teamhub/teamhub-vault-mirror-client";
import { useT } from "@/i18n/use-translation";

import {
  detectRepeatedCorrections,
  type PreferenceBucketId,
} from "./correction-detector";
import { memoryGovernanceMessages as m } from "./memory-governance.messages";

const dismissedByRoom = new Map<string, Set<string>>();

type HelperSaveWarning = "full" | "failed" | null;

function getDismissedSet(roomKey: string): ReadonlySet<string> {
  return dismissedByRoom.get(roomKey) ?? new Set<string>();
}

function recordDismissal(roomKey: string, fingerprint: string) {
  const existing = dismissedByRoom.get(roomKey) ?? new Set<string>();
  existing.add(fingerprint);
  dismissedByRoom.set(roomKey, existing);
}

/** Test-only helper to clear session dismissals between isolated test runs. */
export function resetCorrectionRuleDismissalsForTest() {
  dismissedByRoom.clear();
}

const BUCKET_MESSAGE_MAP: Record<
  PreferenceBucketId,
  (typeof m)[keyof typeof m]
> = {
  concise_replies: m.bucketConciseReplies,
  no_bullets: m.bucketNoBullets,
  lead_with_conclusion: m.bucketLeadWithConclusion,
  confirm_before_external: m.bucketConfirmBeforeExternal,
  no_fabricate_data: m.bucketNoFabricateData,
  no_ai_tone: m.bucketNoAiTone,
  no_emoji: m.bucketNoEmoji,
  use_chinese: m.bucketUseChinese,
  use_english: m.bucketUseEnglish,
  use_table: m.bucketUseTable,
  cite_sources: m.bucketCiteSources,
  casual_tone: m.bucketCasualTone,
  formal_tone: m.bucketFormalTone,
  no_delete_files: m.bucketNoDeleteFiles,
};

export interface CorrectionRuleCardProps {
  readonly tenantId: string;
  readonly roomId: string;
  readonly currentActorId?: string;
  readonly messages: readonly TeamHubMessage[];
  readonly directAgent?: TeamHubTenantAgent;
  readonly hidden?: boolean;
  readonly vaultMirrorClient?: VaultMirrorClient;
}

/**
 * Non-intrusive inline confirmation card surfaced when the user repeats a
 * similar correction (>= 2 times) in the same helper conversation.
 */
export function CorrectionRuleCard(props: CorrectionRuleCardProps) {
  const roomKey = `${props.tenantId}:${props.roomId}`;
  return <CorrectionRuleCardBody key={roomKey} {...props} />;
}

function CorrectionRuleCardBody({
  currentActorId,
  directAgent,
  hidden = false,
  messages,
  roomId,
  tenantId,
  vaultMirrorClient,
}: CorrectionRuleCardProps) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const mirrorClient = useMemo(
    () => vaultMirrorClient ?? createVaultMirrorClient(),
    [vaultMirrorClient],
  );

  const roomKey = `${tenantId}:${roomId}`;
  const mountedRef = useRef(true);
  const scopeRef = useRef(roomKey);
  useEffect(() => {
    mountedRef.current = true;
    scopeRef.current = roomKey;
    return () => {
      mountedRef.current = false;
    };
  }, [roomKey]);

  const [dismissVersion, setDismissVersion] = useState(0);
  const [showEvidence, setShowEvidence] = useState(false);
  const [draftState, setDraftState] = useState<{
    readonly fingerprint: string;
    readonly text: string;
  } | null>(null);
  const [savedBanner, setSavedBanner] = useState<{
    readonly helperWarning: HelperSaveWarning;
    readonly snapshotId: string | null;
    readonly rolledBack: boolean;
  } | null>(null);

  const rulesQuery = useQuery({
    ...myRulesQueryOptions(client, tenantId),
    enabled: Boolean(tenantId && currentActorId),
    retry: false,
    staleTime: 30_000,
  });

  const helperRules = useMemo(
    () => extractPermanentRulesFromInstructions(directAgent?.instructions),
    [directAgent?.instructions],
  );
  const existingRuleTexts = useMemo(() => {
    const fromBook = (rulesQuery.data?.rules ?? []).map((rule) => rule.text);
    const fromAgentNever = extractNeverRedlinesFromInstructions(
      directAgent?.instructions,
    );
    return [...fromBook, ...fromAgentNever, ...helperRules];
  }, [directAgent?.instructions, helperRules, rulesQuery.data?.rules]);

  const suggestion = useMemo(() => {
    void dismissVersion;
    if (!currentActorId || messages.length < 2) return null;
    return detectRepeatedCorrections({
      currentActorId,
      dismissedFingerprints: getDismissedSet(roomKey),
      existingRules: existingRuleTexts,
      formatBucketRule: (bucketId) =>
        t(BUCKET_MESSAGE_MAP[bucketId] as typeof m.bucketConciseReplies),
      messages: messages.map((msg) => ({
        authorId: msg.author.id,
        body: msg.raw_message ?? "",
        id: msg.id,
        kind: msg.message_kind,
      })),
    });
  }, [currentActorId, dismissVersion, existingRuleTexts, messages, roomKey, t]);

  const ruleText =
    suggestion && draftState?.fingerprint === suggestion.fingerprint
      ? draftState.text
      : (suggestion?.suggestedRule ?? "");
  const cleanText = normalizePermanentRule(ruleText);
  const editableHelper =
    directAgent &&
    directAgent.agent_type !== "anotherme" &&
    directAgent.status === "active" &&
    directAgent.created_by?.id === currentActorId &&
    typeof directAgent.configuration_revision === "number"
      ? {
          id: directAgent.actor.id,
          instructions: directAgent.instructions ?? "",
          revision: directAgent.configuration_revision,
        }
      : null;
  const helperStatus = editableHelper
    ? permanentRuleStatus(helperRules, cleanText)
    : null;

  const saveMutation = useMutation({
    mutationFn: async (input: {
      readonly capturedScope: string;
      readonly capturedTenantId: string;
      readonly fingerprint: string;
      readonly text: string;
    }) => {
      const updatedBook = await createMyPermanentRule(
        client,
        input.capturedTenantId,
        {
          note: "Saved from repeated conversation correction",
          text: input.text,
        },
      );

      // Resolve the automatic pre_rules_edit Time Machine snapshot captured by
      // TeamHub before writing so the user can roll back in one click.
      let snapshotId: string | null = null;
      try {
        const page = await mirrorClient.listSnapshots(input.capturedTenantId, {
          limit: 1,
          trigger: "pre_rules_edit",
        });
        snapshotId = page.items[0]?.id ?? null;
      } catch {
        // Snapshot lookup is best-effort; recovery page still holds full history.
      }

      // Mirror the confirmed rule onto this editable Helper's SOUL.md so its
      // next runtime turn follows it immediately as well.
      let helperWarning: HelperSaveWarning =
        helperStatus === "full" ? "full" : null;
      if (editableHelper && helperStatus === "available") {
        try {
          const nextInstructions = appendPermanentRuleToInstructions(
            editableHelper.instructions,
            input.text,
          );
          await teamHubData(
            client.api.PATCH("/v0/tenants/{tenantId}/agents/{agentId}", {
              params: {
                path: {
                  agentId: editableHelper.id,
                  tenantId: input.capturedTenantId,
                },
              },
              body: {
                expected_configuration_revision: editableHelper.revision,
                instructions: nextInstructions,
              },
            }),
          );
        } catch {
          helperWarning = "failed";
        }
      }

      return {
        capturedScope: input.capturedScope,
        capturedTenantId: input.capturedTenantId,
        fingerprint: input.fingerprint,
        helperWarning,
        snapshotId,
        updatedBook,
      };
    },
    onSettled: (_data, _error, variables) => {
      if (!mountedRef.current || scopeRef.current !== variables.capturedScope) {
        return;
      }
      savePendingRef.current = false;
    },
    onSuccess: async (result) => {
      queryClient.setQueryData(
        myRulesQueryKey(result.capturedTenantId),
        result.updatedBook,
      );
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(result.capturedTenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: ["vault-mirror", result.capturedTenantId],
        }),
      ]);
      recordDismissal(result.capturedScope, result.fingerprint);
      if (!mountedRef.current || scopeRef.current !== result.capturedScope) {
        return;
      }
      setDismissVersion((v) => v + 1);
      setSavedBanner({
        rolledBack: false,
        helperWarning: result.helperWarning,
        snapshotId: result.snapshotId,
      });
    },
  });

  const savePendingRef = useRef(false);
  const rollbackPendingRef = useRef(false);

  const rollbackMutation = useMutation({
    mutationFn: async (input: {
      readonly capturedScope: string;
      readonly capturedTenantId: string;
      readonly snapshotId: string;
    }) =>
      mirrorClient.restoreSnapshot(input.capturedTenantId, input.snapshotId),
    onSettled: (_data, _error, variables) => {
      if (!mountedRef.current || scopeRef.current !== variables.capturedScope) {
        return;
      }
      rollbackPendingRef.current = false;
    },
    onSuccess: async (_data, variables) => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: myRulesQueryKey(variables.capturedTenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(variables.capturedTenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: ["vault-mirror", variables.capturedTenantId],
        }),
      ]);
      if (!mountedRef.current || scopeRef.current !== variables.capturedScope) {
        return;
      }
      setSavedBanner((current) =>
        current ? { ...current, rolledBack: true } : null,
      );
    },
  });

  if (savedBanner) {
    const warning = savedBanner.rolledBack ? null : savedBanner.helperWarning;
    const message = savedBanner.rolledBack
      ? m.rolledBackSuccess
      : warning === "failed"
        ? m.helperUpdateFailed
        : warning === "full"
          ? m.savedPersonalOnly
          : m.savedSuccess;
    return (
      <div
        className="mx-auto mb-2 flex w-full max-w-3xl flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-xs shadow-xs"
        data-testid="correction-rule-saved-banner"
        role="status"
      >
        <div className="flex min-w-0 flex-auto items-start gap-2">
          <Icon
            className={
              warning
                ? "shrink-0 text-app-warning"
                : "shrink-0 text-app-success"
            }
            icon={warning ? AlertCircleIcon : CheckmarkCircle01Icon}
            size={15}
          />
          <span className="min-w-0 text-app-body">{t(message)}</span>
        </div>
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
          {!savedBanner.rolledBack && savedBanner.snapshotId ? (
            <Button
              data-testid="correction-rule-rollback-button"
              data-voice-risk="never"
              disabled={rollbackMutation.isPending}
              loading={rollbackMutation.isPending}
              onClick={() => {
                if (
                  rollbackPendingRef.current ||
                  rollbackMutation.isPending ||
                  !savedBanner.snapshotId
                ) {
                  return;
                }
                rollbackPendingRef.current = true;
                rollbackMutation.mutate({
                  capturedScope: roomKey,
                  capturedTenantId: tenantId,
                  snapshotId: savedBanner.snapshotId,
                });
              }}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={ArrowTurnBackwardIcon} size={13} />
              <span>
                {t(
                  rollbackMutation.isPending
                    ? m.rollingBackAction
                    : m.rollbackAction,
                )}
              </span>
            </Button>
          ) : null}
          <Link
            className="text-xs font-medium text-app-muted underline-offset-2 transition-colors hover:text-foreground hover:underline"
            to={`/t/${encodeURIComponent(tenantId)}/settings/my-rules`}
          >
            {t(m.manageRulesLink)}
          </Link>
          <Link
            className="text-xs font-medium text-app-muted underline-offset-2 transition-colors hover:text-foreground hover:underline"
            to={`/t/${encodeURIComponent(tenantId)}/settings/recovery?tab=snapshots`}
          >
            {t(m.openRecoveryLink)}
          </Link>
          <Button
            onClick={() => setSavedBanner(null)}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(m.dismissSavedAction)}
          </Button>
        </div>
        {rollbackMutation.error ? (
          <p className="w-full text-2xs text-app-danger" role="alert">
            {t(m.rollbackError)}
          </p>
        ) : null}
      </div>
    );
  }

  if (!suggestion || (hidden && !saveMutation.error && !saveMutation.isPending))
    return null;

  const saveErrorMessage = saveMutation.error
    ? saveMutation.error instanceof TeamHubError &&
      saveMutation.error.status === 409
      ? t(m.ruleLimitError)
      : t(m.saveError)
    : null;

  return (
    <section
      aria-label={t(m.ruleInputLabel)}
      className="mx-auto mb-2 w-full max-w-3xl rounded-xl border border-border bg-card px-3.5 py-3 shadow-xs"
      data-testid="correction-rule-prompt-card"
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-lg bg-muted text-app-ink">
          <Icon icon={ShieldCheckIcon} size={14} />
        </span>
        <div className="min-w-0 flex-1 space-y-2">
          <div>
            <p className="text-xs font-medium text-foreground">
              {t(m.cardTitle, { count: suggestion.count })}
            </p>
            <p className="mt-0.5 text-2xs text-app-muted">
              {helperStatus === "full"
                ? t(m.helperFullHint, { limit: MAX_PERMANENT_RULES })
                : t(m.cardHint)}
            </p>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              aria-label={t(m.ruleInputLabel)}
              className="min-h-8 w-full flex-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none transition-colors placeholder:text-app-placeholder hover:border-border-hover focus:border-foreground focus:ring-2 focus:ring-ring"
              data-testid="correction-rule-input"
              maxLength={MAX_PERMANENT_RULE_LENGTH}
              onChange={(event) =>
                setDraftState({
                  fingerprint: suggestion.fingerprint,
                  text: event.target.value,
                })
              }
              placeholder={t(m.ruleInputPlaceholder)}
              type="text"
              value={ruleText}
            />
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                data-testid="correction-rule-dismiss-button"
                disabled={saveMutation.isPending}
                onClick={() => {
                  recordDismissal(roomKey, suggestion.fingerprint);
                  setDismissVersion((v) => v + 1);
                  saveMutation.reset();
                }}
                size="compact"
                tone="ghost"
                type="button"
              >
                {t(m.notNowAction)}
              </Button>
              <Button
                data-testid="correction-rule-confirm-button"
                data-voice-risk="never"
                disabled={!cleanText || saveMutation.isPending}
                loading={saveMutation.isPending}
                onClick={() => {
                  if (
                    !cleanText ||
                    savePendingRef.current ||
                    saveMutation.isPending
                  ) {
                    return;
                  }
                  savePendingRef.current = true;
                  saveMutation.mutate({
                    capturedScope: roomKey,
                    capturedTenantId: tenantId,
                    fingerprint: suggestion.fingerprint,
                    text: cleanText,
                  });
                }}
                size="compact"
                tone="primary"
                type="button"
              >
                {t(
                  saveMutation.isPending
                    ? m.writingRuleAction
                    : helperStatus === "full"
                      ? m.savePersonalOnlyAction
                      : m.writeRuleAction,
                )}
              </Button>
            </div>
          </div>

          {suggestion.matchedExcerpts.length > 0 ? (
            <div>
              <button
                aria-expanded={showEvidence}
                className="inline-flex items-center gap-1 text-2xs text-app-muted transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setShowEvidence((prev) => !prev)}
                type="button"
              >
                <Icon
                  icon={showEvidence ? ArrowDown01Icon : ArrowRight01Icon}
                  size={11}
                />
                <span>
                  {showEvidence
                    ? t(m.evidenceToggleHide)
                    : t(m.evidenceToggleShow, {
                        count: suggestion.matchedExcerpts.length,
                      })}
                </span>
              </button>
              {showEvidence ? (
                <ul className="mt-1.5 space-y-1 rounded-lg bg-muted/40 px-2.5 py-2 text-2xs text-app-muted">
                  {suggestion.matchedExcerpts.map((excerpt, index) => (
                    <li
                      className="truncate"
                      key={`${suggestion.fingerprint}-${index}`}
                    >
                      “{excerpt}”
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {saveErrorMessage ? (
            <p className="text-2xs text-app-danger" role="alert">
              {saveErrorMessage}
            </p>
          ) : null}
        </div>
      </div>
    </section>
  );
}
