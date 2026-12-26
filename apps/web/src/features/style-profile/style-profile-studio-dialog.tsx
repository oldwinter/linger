import {
  CheckmarkCircle01Icon,
  FileImportIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { StatusPill } from "@/components/ui/status-pill";
import { useAirgap } from "@/features/airgap/airgap-context";
import {
  listHelperKnowledgeSources,
  listMountedLocalVaults,
  localVaultComputersQuery,
} from "@/features/local-vaults/api";
import { tenantAgentsQueryOptions } from "@/features/rooms/room-queries";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { cn } from "@/lib/cn";

import {
  analyzeLocalWritingStyle,
  renderStyleProfileMarkdown,
  splitPastedSamples,
  type LocalStyleSample,
} from "./style-analyzer";
import {
  findMountedStyleProfileSource,
  helperStyleSourcesQueryKey,
  mountStyleProfileToHelper,
  personalStyleProfileQueryOptions,
  sampleAuthorizedVaultExcerpts,
  savePersonalStyleProfile,
  unmountStyleProfileFromHelper,
} from "./style-profile-api";
import { styleProfileMessages as m } from "./style-profile.messages";

interface LocalPickedFile {
  readonly id: string;
  readonly name: string;
  readonly text: string;
}

export interface StyleProfileStudioDialogProps {
  readonly tenantId: string;
  /** Optional helper actor ID to highlight for immediate mounting. */
  readonly focusAgentId?: string;
  readonly onClose: () => void;
}

/**
 * 100% on-device Writing Style Studio: lets users explicitly pick authorized
 * local sources (mounted Obsidian vaults, local Markdown notes, past sent
 * samples), generates an editable `style-profile.md` with 0 bytes uploaded,
 * mirrors it to `profile/style-profile.md`, and mounts it onto chosen helpers.
 */
export function StyleProfileStudioDialog({
  focusAgentId,
  onClose,
  tenantId,
}: StyleProfileStudioDialogProps) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const airgap = useAirgap();
  const t = useT();
  const idPrefix = useId();
  const notesInputRef = useRef<HTMLInputElement>(null);
  const sentInputRef = useRef<HTMLInputElement>(null);

  const styleQuery = useQuery({
    ...personalStyleProfileQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
    retry: false,
  });

  const computersQuery = useQuery({
    ...localVaultComputersQuery(client, tenantId),
    enabled: Boolean(tenantId),
    retry: false,
  });
  const computerItems = Array.isArray(computersQuery.data?.items)
    ? computersQuery.data.items
    : [];
  const primaryComputerId =
    computerItems.find((c) => c?.status === "online")?.computer_id ??
    computerItems[0]?.computer_id;

  const vaultsQuery = useQuery({
    queryFn: ({ signal }) =>
      listMountedLocalVaults({
        client: client.api,
        computerId: primaryComputerId,
        signal,
        tenantId,
      }),
    queryKey: ["local-vaults", "style-studio", tenantId, primaryComputerId],
    retry: false,
    staleTime: 15_000,
  });

  const agentsQuery = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
    retry: false,
  });

  const activeHelpers = useMemo(() => {
    const rawItems = Array.isArray(agentsQuery.data?.items)
      ? agentsQuery.data.items
      : [];
    const items = rawItems.filter(
      (agent) =>
        Boolean(agent) &&
        agent.status === "active" &&
        agent.agent_type !== "anotherme",
    );
    if (!focusAgentId) return items;
    return [...items].sort((a, b) =>
      a.actor.id === focusAgentId ? -1 : b.actor.id === focusAgentId ? 1 : 0,
    );
  }, [agentsQuery.data?.items, focusAgentId]);

  // Explicit source selection (nothing checked silently except user choice)
  const [selectedVaultIds, setSelectedVaultIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [vaultSubpaths, setVaultSubpaths] = useState<Record<string, string>>(
    {},
  );
  const [pickedNoteFiles, setPickedNoteFiles] = useState<LocalPickedFile[]>([]);
  const [pickedSentFiles, setPickedSentFiles] = useState<LocalPickedFile[]>([]);
  const [pastedSentText, setPastedSentText] = useState("");

  const [draftMarkdown, setDraftMarkdown] = useState<string | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeStatus, setAnalyzeStatus] = useState<string | null>(null);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const effectiveMarkdown =
    draftMarkdown ??
    (typeof styleQuery.data?.markdown === "string"
      ? styleQuery.data.markdown
      : "");
  const saveInFlightRef = useRef(false);
  const analyzeInFlightRef = useRef(false);
  const analyzeSeqRef = useRef(0);

  async function readLocalFiles(
    fileList: FileList | null,
    target: "notes" | "sent",
  ) {
    if (!fileList || fileList.length === 0) return;
    const loaded: LocalPickedFile[] = [];
    const maxFiles = 15;
    let hadReadError = false;
    for (let i = 0; i < Math.min(fileList.length, maxFiles); i += 1) {
      const file = fileList[i];
      if (!file) continue;
      try {
        // Read strictly in-browser via File.text() — 0 bytes sent externally.
        const text = await file.text();
        if (text.trim()) {
          loaded.push({
            id: `${file.name}-${file.size}-${i}`,
            name: file.name,
            text: text.slice(0, 20_000),
          });
        }
      } catch {
        hadReadError = true;
      }
    }
    if (target === "notes") {
      setPickedNoteFiles(loaded);
    } else {
      setPickedSentFiles(loaded);
    }
    setAnalyzeError(hadReadError ? t(uxr.styleProfileReadFileFailed) : null);
  }

  async function handleAnalyzeLocally() {
    if (analyzeInFlightRef.current || analyzing) return;
    analyzeInFlightRef.current = true;
    const seq = ++analyzeSeqRef.current;
    setAnalyzing(true);
    setAnalyzeError(null);
    setAnalyzeStatus(null);
    setSavedNotice(false);

    try {
      const samples: LocalStyleSample[] = [];

      // 1. Authorized mounted Obsidian Vaults (read strictly from local daemon / IPC)
      const chosenVaults = (vaultsQuery.data?.items ?? [])
        .filter((v) => selectedVaultIds.has(v.vault_id))
        .map((v) => ({
          label: v.label || v.vault_name,
          pathPrefix: vaultSubpaths[v.vault_id],
          vaultId: v.vault_id,
        }));
      if (chosenVaults.length > 0) {
        const vaultSamples = await sampleAuthorizedVaultExcerpts({
          client,
          computerId: primaryComputerId,
          tenantId,
          vaults: chosenVaults,
        });
        samples.push(...vaultSamples);
      }

      if (analyzeSeqRef.current !== seq) return;

      // 2. Local Markdown / text files read directly in-browser
      for (const file of pickedNoteFiles) {
        samples.push({
          label: file.name,
          sourceKind: "local_notes",
          text: file.text,
        });
      }

      // 3. Imported or pasted past sent messages/emails
      for (const file of pickedSentFiles) {
        samples.push({
          label: file.name,
          sourceKind: "sent_samples",
          text: file.text,
        });
      }
      for (const [index, chunk] of splitPastedSamples(
        pastedSentText,
      ).entries()) {
        samples.push({
          label: `Sent sample ${index + 1}`,
          sourceKind: "sent_samples",
          text: chunk,
        });
      }

      if (samples.length === 0) {
        setAnalyzeError(t(m.noSamplesWarning));
        return;
      }

      const analysis = analyzeLocalWritingStyle(samples);
      const generated = renderStyleProfileMarkdown(analysis);
      setDraftMarkdown(generated);
      setAnalyzeStatus(t(m.analyzedSummary, { count: analysis.sampleCount }));
    } catch {
      if (analyzeSeqRef.current !== seq) return;
      setAnalyzeError(t(uxr.styleProfileAnalyzeFailed));
    } finally {
      analyzeInFlightRef.current = false;
      if (analyzeSeqRef.current === seq) {
        setAnalyzing(false);
      }
    }
  }

  const saveMutation = useMutation({
    mutationFn: async (markdown: string) =>
      savePersonalStyleProfile(client, queryClient, tenantId, markdown),
    onSuccess: (saved) => {
      setDraftMarkdown(saved.markdown);
      setSavedNotice(true);
    },
    onSettled: () => {
      saveInFlightRef.current = false;
    },
  });

  function handleSaveProfile() {
    if (
      saveInFlightRef.current ||
      saveMutation.isPending ||
      !effectiveMarkdown.trim()
    ) {
      return;
    }
    saveInFlightRef.current = true;
    saveMutation.mutate(effectiveMarkdown);
  }

  const saveErrorMessage = saveMutation.error
    ? saveMutation.error instanceof TeamHubError &&
      saveMutation.error.status === 422
      ? t(m.saveSecretBlocked)
      : t(m.saveFailed)
    : null;

  const vaults = Array.isArray(vaultsQuery.data?.items)
    ? vaultsQuery.data.items.filter(Boolean)
    : [];

  return (
    <ModalDialog
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <Link
            className="text-xs text-app-muted transition-colors hover:text-foreground hover:underline underline-offset-2"
            onClick={onClose}
            to={`/t/${encodeURIComponent(tenantId)}/settings/recovery`}
          >
            {t(m.viewInMirrorLink)}
          </Link>
          <div className="flex items-center gap-2">
            <Button
              data-voice-close
              onClick={onClose}
              tone="ghost"
              type="button"
            >
              {t(commonMessages.close)}
            </Button>
            <Button
              data-testid="style-profile-save-button"
              disabled={!effectiveMarkdown.trim()}
              loading={saveMutation.isPending}
              onClick={handleSaveProfile}
              tone="primary"
              type="button"
            >
              {t(saveMutation.isPending ? m.savingAction : m.saveAction)}
            </Button>
          </div>
        </div>
      }
      onClose={onClose}
      size="lg"
      title={t(m.studioTitle)}
    >
      <div
        className="max-h-[75vh] space-y-5 overflow-y-auto px-5 py-4"
        data-testid="style-profile-studio-dialog"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/35 px-3.5 py-2.5">
          <p className="min-w-0 flex-1 text-xs leading-5 text-app-body">
            {t(m.studioSubtitle)}
          </p>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <StatusPill tone="success">{t(m.localOnlyBadge)}</StatusPill>
            {airgap.enabled ? (
              <StatusPill tone="info">{t(m.airgapReadyBadge)}</StatusPill>
            ) : null}
          </div>
        </div>

        {/* Step 1: Authorized local sources */}
        <section className="space-y-3" aria-label={t(m.sourcesHeading)}>
          <h3 className="text-xs font-medium text-app-ink">
            {t(m.sourcesHeading)}
          </h3>

          {/* 1A: Mounted Obsidian Vaults */}
          <div className="space-y-2 rounded-xl border border-border bg-card p-3.5">
            <div>
              <p className="text-xs font-medium text-foreground">
                {t(m.sourceVaultsLabel)}
              </p>
              <p className="mt-0.5 text-2xs text-app-muted">
                {t(m.sourceVaultsHint)}
              </p>
            </div>
            {vaults.length === 0 ? (
              <p className="text-2xs text-app-muted">
                {t(m.sourceVaultsEmpty)}
              </p>
            ) : (
              <div className="space-y-2">
                {vaults.map((vault) => {
                  const checked = selectedVaultIds.has(vault.vault_id);
                  return (
                    <div
                      className="space-y-1.5 rounded-lg border border-border/70 bg-background px-3 py-2"
                      key={vault.vault_id}
                    >
                      <label className="flex items-center gap-2 text-xs text-foreground cursor-pointer select-none">
                        <input
                          checked={checked}
                          className="size-4 shrink-0 accent-primary"
                          onChange={(event) => {
                            setSelectedVaultIds((prev) => {
                              const next = new Set(prev);
                              if (event.target.checked)
                                next.add(vault.vault_id);
                              else next.delete(vault.vault_id);
                              return next;
                            });
                          }}
                          type="checkbox"
                        />
                        <span className="min-w-0 flex-1 truncate font-medium">
                          {vault.label || vault.vault_name}
                        </span>
                        <span className="text-2xs text-app-muted">
                          {t(m.sourceVaultNotesCount, {
                            count: vault.note_count,
                          })}
                        </span>
                      </label>
                      {checked ? (
                        <input
                          aria-label={t(m.sourceVaultSubpathPlaceholder)}
                          className="w-full rounded-md border border-border bg-card px-2.5 py-1 text-2xs text-foreground outline-none placeholder:text-app-placeholder focus:border-foreground focus:ring-2 focus:ring-ring"
                          onChange={(event) =>
                            setVaultSubpaths((prev) => ({
                              ...prev,
                              [vault.vault_id]: event.target.value,
                            }))
                          }
                          placeholder={t(m.sourceVaultSubpathPlaceholder)}
                          type="text"
                          value={vaultSubpaths[vault.vault_id] ?? ""}
                        />
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 1B: Local Markdown / Text Notes */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card p-3.5">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-foreground">
                {t(m.sourceFilesLabel)}
              </p>
              <p className="mt-0.5 text-2xs text-app-muted">
                {pickedNoteFiles.length > 0
                  ? t(m.sourceFilesSelected, { count: pickedNoteFiles.length })
                  : t(m.sourceFilesHint)}
              </p>
            </div>
            <input
              accept=".md,.markdown,.txt,text/markdown,text/plain"
              className="hidden"
              data-testid="style-profile-notes-file-input"
              multiple
              onChange={(event) => {
                void readLocalFiles(event.target.files, "notes");
                event.target.value = "";
              }}
              ref={notesInputRef}
              type="file"
            />
            <Button
              onClick={() => notesInputRef.current?.click()}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={FileImportIcon} size={13} />
              <span>{t(m.sourceFilesPickAction)}</span>
            </Button>
          </div>

          {/* 1C: Past Sent Messages / Emails */}
          <div className="space-y-2 rounded-xl border border-border bg-card p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 flex-1">
                <label
                  className="block text-xs font-medium text-foreground"
                  htmlFor={`${idPrefix}-sent-samples`}
                >
                  {t(m.sourceSentLabel)}
                </label>
                <p className="mt-0.5 text-2xs text-app-muted">
                  {t(m.sourceSentHint)}
                </p>
              </div>
              <input
                accept=".eml,.txt,.md,text/plain,message/rfc822"
                className="hidden"
                data-testid="style-profile-sent-file-input"
                multiple
                onChange={(event) => {
                  void readLocalFiles(event.target.files, "sent");
                  event.target.value = "";
                }}
                ref={sentInputRef}
                type="file"
              />
              <Button
                onClick={() => sentInputRef.current?.click()}
                size="compact"
                tone="ghost"
                type="button"
              >
                <Icon icon={FileImportIcon} size={13} />
                <span>{t(m.sourceSentImportAction)}</span>
              </Button>
            </div>
            <textarea
              className="min-h-24 w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-xs leading-5 text-foreground outline-none transition-colors placeholder:text-app-placeholder hover:border-border-hover focus:border-foreground focus:ring-2 focus:ring-ring"
              data-testid="style-profile-sent-textarea"
              id={`${idPrefix}-sent-samples`}
              onChange={(event) => {
                setPastedSentText(event.target.value);
                setAnalyzeError(null);
              }}
              placeholder={t(m.sourceSentPlaceholder)}
              rows={4}
              value={pastedSentText}
            />
            {pickedSentFiles.length > 0 ? (
              <p className="text-2xs text-app-muted">
                {t(m.sourceFilesSelected, { count: pickedSentFiles.length })}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              data-testid="style-profile-analyze-button"
              loading={analyzing}
              onClick={() => void handleAnalyzeLocally()}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={SparklesIcon} size={13} />
              <span>{t(analyzing ? m.analyzingAction : m.analyzeAction)}</span>
            </Button>
            {analyzeStatus ? (
              <span
                className="inline-flex items-center gap-1.5 text-xs text-app-success"
                data-testid="style-profile-analyzed-status"
                role="status"
              >
                <Icon icon={CheckmarkCircle01Icon} size={14} />
                <span>{analyzeStatus}</span>
              </span>
            ) : null}
            {analyzeError ? (
              <span className="text-xs text-app-danger" role="alert">
                {analyzeError}
              </span>
            ) : null}
          </div>
        </section>

        {/* Step 2: Review & edit style-profile.md */}
        <section className="space-y-2" aria-label={t(m.editorHeading)}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              className="text-xs font-medium text-app-ink"
              htmlFor={`${idPrefix}-markdown`}
            >
              {t(m.editorHeading)}
            </label>
            <span className="text-2xs text-app-muted">{t(m.editorHint)}</span>
          </div>
          <textarea
            className="min-h-48 w-full resize-y rounded-xl border border-border bg-card px-3.5 py-3 font-mono text-xs leading-5 text-foreground outline-none transition-colors placeholder:text-app-placeholder hover:border-border-hover focus:border-foreground focus:ring-2 focus:ring-ring"
            data-testid="style-profile-markdown-editor"
            id={`${idPrefix}-markdown`}
            maxLength={16000}
            onChange={(event) => {
              setDraftMarkdown(event.target.value);
              setSavedNotice(false);
            }}
            placeholder={t(m.editorPlaceholder)}
            rows={10}
            value={effectiveMarkdown}
          />
          {savedNotice ? (
            <p
              className="flex items-center gap-1.5 text-xs text-app-success"
              data-testid="style-profile-saved-notice"
              role="status"
            >
              <Icon icon={CheckmarkCircle01Icon} size={14} />
              <span>{t(m.savedNotice)}</span>
            </p>
          ) : null}
          {saveErrorMessage ? (
            <p className="text-xs text-app-danger" role="alert">
              {saveErrorMessage}
            </p>
          ) : null}
        </section>

        {/* Step 3: Mount onto any writing / reply Helper */}
        <section className="space-y-2" aria-label={t(m.mountHeading)}>
          <div>
            <h3 className="text-xs font-medium text-app-ink">
              {t(m.mountHeading)}
            </h3>
            <p className="mt-0.5 text-2xs text-app-muted">{t(m.mountHint)}</p>
          </div>
          {activeHelpers.length === 0 ? (
            <p className="rounded-xl border border-border/70 bg-muted/25 px-3.5 py-2.5 text-xs text-app-muted">
              {t(m.mountEmptyHelpers)}
            </p>
          ) : (
            <div className="overflow-hidden rounded-xl border border-border bg-card divide-y divide-border/60">
              {activeHelpers.map((helper) => (
                <HelperStyleMountRow
                  agentId={helper.actor.id}
                  agentName={helper.actor.display_name}
                  highlighted={helper.actor.id === focusAgentId}
                  key={helper.actor.id}
                  markdown={effectiveMarkdown}
                  tenantId={tenantId}
                />
              ))}
            </div>
          )}
        </section>
      </div>
    </ModalDialog>
  );
}

function HelperStyleMountRow({
  agentId,
  agentName,
  highlighted,
  markdown,
  tenantId,
}: {
  readonly tenantId: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly markdown: string;
  readonly highlighted: boolean;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();

  const sourcesQuery = useQuery({
    queryFn: ({ signal }) =>
      listHelperKnowledgeSources({
        agentId,
        client: client.api,
        signal,
        tenantId,
      }),
    queryKey: helperStyleSourcesQueryKey(tenantId, agentId),
    retry: false,
    staleTime: 15_000,
  });

  const mountedSource = findMountedStyleProfileSource(sourcesQuery.data ?? []);
  const toggleInFlightRef = useRef(false);

  const toggleMutation = useMutation({
    mutationFn: async () => {
      if (mountedSource) {
        await unmountStyleProfileFromHelper(client, queryClient, {
          agentId,
          sourceId: mountedSource.id,
          tenantId,
        });
      } else {
        await mountStyleProfileToHelper(client, queryClient, {
          agentId,
          markdown,
          tenantId,
        });
      }
    },
    onSettled: () => {
      toggleInFlightRef.current = false;
    },
  });

  function handleToggleMount() {
    if (
      toggleInFlightRef.current ||
      toggleMutation.isPending ||
      (!mountedSource && !markdown.trim())
    ) {
      return;
    }
    toggleInFlightRef.current = true;
    toggleMutation.mutate();
  }

  return (
    <div
      className={cn(
        "flex items-center justify-between gap-3 px-3.5 py-2.5",
        highlighted ? "bg-accent/35" : undefined,
      )}
      data-testid={`style-mount-row-${agentId}`}
    >
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium text-foreground">
          {agentName}
        </p>
        <p className="text-2xs text-app-muted">
          {mountedSource ? t(m.helperMountedBadge) : t(m.helperNotMountedBadge)}
        </p>
        {toggleMutation.isError ? (
          <p className="mt-0.5 text-2xs text-app-danger" role="alert">
            {t(m.helperActionFailed)}
          </p>
        ) : null}
      </div>
      <Button
        aria-label={t(
          mountedSource
            ? a11y.unmountStyleProfileTarget
            : a11y.mountStyleProfileTarget,
          { name: agentName },
        )}
        data-testid={`style-mount-toggle-${agentId}`}
        disabled={!mountedSource && !markdown.trim()}
        loading={toggleMutation.isPending}
        onClick={handleToggleMount}
        size="compact"
        tone={mountedSource ? "ghost" : "secondary"}
        type="button"
      >
        {t(mountedSource ? m.helperUnmountAction : m.helperMountAction)}
      </Button>
    </div>
  );
}
