import {
  AlertCircleIcon,
  FileCodeIcon,
  SparklesIcon,
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAgentSkillBinding,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  buildSkillMarkdown,
  formatSkillBytes,
  isValidSkillName,
  normalizeSkillSlug,
} from "./skill-frontmatter";
import {
  agentSkillBindingsQueryOptions,
  invalidateSkillQueries,
  putAgentSkillBinding,
  uploadAgentSkillPackage,
} from "./skills-queries";
import { skillsMessages as m } from "./skills.messages";

export type SkillUploadDialogMode = "write" | "upload";

export function SkillUploadDialog({
  agents,
  fixedAgentId,
  initialMode = "write",
  onClose,
  onUploaded,
  tenantId,
}: {
  readonly agents: readonly TeamHubTenantAgent[];
  readonly fixedAgentId?: string;
  readonly initialMode?: SkillUploadDialogMode;
  readonly onClose: () => void;
  readonly onUploaded?: (binding: TeamHubAgentSkillBinding) => void;
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [mode, setMode] = useState<SkillUploadDialogMode>(initialMode);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState(
    "# Instructions\n\nDescribe the exact workflow, tools, and guardrails for this Skill.\n",
  );
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>(() => {
    if (fixedAgentId) return [fixedAgentId];
    return agents[0]?.actor.id ? [agents[0].actor.id] : [];
  });
  const [validationError, setValidationError] = useState<string | null>(null);
  const [partialWarning, setPartialWarning] = useState<string | null>(null);

  const submitMutation = useMutation({
    mutationFn: async () => {
      const targetIds = fixedAgentId ? [fixedAgentId] : selectedAgentIds;
      if (targetIds.length === 0) {
        throw new Error(t(m.targetAgentRequired));
      }
      let fileToUpload: File;
      if (mode === "write") {
        const slug = normalizeSkillSlug(name);
        if (!isValidSkillName(slug)) {
          throw new Error(t(m.skillNameInvalid));
        }
        if (!description.trim()) {
          throw new Error(t(m.editFrontmatterMissing));
        }
        const markdown = buildSkillMarkdown({
          body,
          description,
          name: slug,
        });
        fileToUpload = new File([markdown], "SKILL.md", {
          type: "text/markdown",
        });
      } else {
        if (!selectedFile) {
          throw new Error(t(m.choosePackageFile));
        }
        fileToUpload = selectedFile;
      }

      const [primaryAgentId, ...extraAgentIds] = targetIds;
      const binding = await uploadAgentSkillPackage(
        client,
        tenantId,
        primaryAgentId!,
        fileToUpload,
      );

      const failedExtras: string[] = [];
      for (const extraAgentId of extraAgentIds) {
        try {
          const current = await queryClient.fetchQuery(
            agentSkillBindingsQueryOptions(client, tenantId, extraAgentId),
          );
          await putAgentSkillBinding(
            client,
            tenantId,
            extraAgentId,
            binding.skill.skill_id,
            {
              config: {},
              enabled: true,
              expected_binding_version: current.binding_version,
              manifest_version: binding.skill.manifest_version,
            },
          );
        } catch (error) {
          const label =
            agents.find((agent) => agent.actor.id === extraAgentId)?.actor
              .display_name ?? extraAgentId;
          failedExtras.push(
            error instanceof Error ? `${label} (${error.message})` : label,
          );
        }
      }

      await invalidateSkillQueries(queryClient, tenantId);
      return { binding, failedExtras };
    },
    onSuccess: ({ binding, failedExtras }) => {
      onUploaded?.(binding);
      if (failedExtras.length > 0) {
        setPartialWarning(
          t(m.uploadPartialBindWarning, { detail: failedExtras.join(", ") }),
        );
        return;
      }
      onClose();
    },
    onError: (error) => {
      setValidationError(
        error instanceof Error ? error.message : t(m.bindingActionFailed),
      );
    },
  });

  function toggleAgentSelection(agentId: string) {
    setSelectedAgentIds((current) =>
      current.includes(agentId)
        ? current.filter((id) => id !== agentId)
        : [...current, agentId],
    );
  }

  function handleChosenFile(file: File | undefined) {
    if (!file) return;
    setSelectedFile(file);
    setValidationError(null);
  }

  const normalizedSlug = normalizeSkillSlug(name);

  return (
    <ModalDialog
      closeOnBackdrop={!submitMutation.isPending}
      description={t(m.dialogDescription)}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button
            disabled={submitMutation.isPending}
            onClick={onClose}
            tone="secondary"
            type="button"
          >
            {t(commonMessages.cancel)}
          </Button>
          <Button
            disabled={
              submitMutation.isPending ||
              (!fixedAgentId && selectedAgentIds.length === 0)
            }
            onClick={() => {
              setValidationError(null);
              setPartialWarning(null);
              submitMutation.mutate();
            }}
            tone="primary"
            type="button"
          >
            {submitMutation.isPending
              ? t(m.publishing)
              : mode === "write"
                ? t(m.createAndBindButton)
                : t(m.uploadAndBindButton)}
          </Button>
        </div>
      }
      onClose={onClose}
      size="lg"
      title={mode === "write" ? t(m.dialogCreateTitle) : t(m.dialogUploadTitle)}
    >
      <div className="flex flex-col gap-5 px-5 py-4">
        <div
          className="inline-flex w-fit rounded-lg border border-border bg-muted/40 p-0.5"
          role="tablist"
        >
          <button
            aria-selected={mode === "write"}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              mode === "write"
                ? "bg-card text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => {
              setMode("write");
              setValidationError(null);
            }}
            role="tab"
            type="button"
          >
            <Icon icon={FileCodeIcon} size={14} />
            {t(m.modeWriteTab)}
          </button>
          <button
            aria-selected={mode === "upload"}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              mode === "upload"
                ? "bg-card text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => {
              setMode("upload");
              setValidationError(null);
            }}
            role="tab"
            type="button"
          >
            <Icon icon={Upload01Icon} size={14} />
            {t(m.modeUploadTab)}
          </button>
        </div>

        {mode === "write" ? (
          <div className="flex flex-col gap-3.5">
            <div>
              <label
                className="block text-xs font-medium text-foreground"
                htmlFor="skill-create-name"
              >
                {t(m.skillNameLabel)}
              </label>
              <div className="mt-1 flex items-center gap-2">
                <input
                  className="w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id="skill-create-name"
                  maxLength={64}
                  onChange={(event) => {
                    setName(event.target.value);
                    setValidationError(null);
                  }}
                  placeholder={t(m.skillNamePlaceholder)}
                  type="text"
                  value={name}
                />
                {normalizedSlug ? (
                  <span className="shrink-0 rounded-md bg-muted px-2 py-1 font-mono text-xs text-muted-foreground">
                    /{normalizedSlug}
                  </span>
                ) : null}
              </div>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {t(m.skillNameHint)}
              </p>
            </div>

            <div>
              <label
                className="block text-xs font-medium text-foreground"
                htmlFor="skill-create-description"
              >
                {t(m.skillDescriptionLabel)}
              </label>
              <input
                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                id="skill-create-description"
                maxLength={1024}
                onChange={(event) => {
                  setDescription(event.target.value);
                  setValidationError(null);
                }}
                placeholder={t(m.skillDescriptionPlaceholder)}
                type="text"
                value={description}
              />
            </div>

            <div>
              <label
                className="block text-xs font-medium text-foreground"
                htmlFor="skill-create-body"
              >
                {t(m.skillBodyLabel)}
              </label>
              <textarea
                className="mt-1 min-h-48 w-full resize-y rounded-lg border border-border bg-background p-3 font-mono text-xs leading-5 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                id="skill-create-body"
                onChange={(event) => setBody(event.target.value)}
                placeholder={t(m.skillBodyPlaceholder)}
                rows={9}
                value={body}
              />
            </div>
          </div>
        ) : (
          <div
            className={`flex flex-col items-center justify-center rounded-xl border border-dashed px-6 py-8 text-center transition-colors ${
              dragActive
                ? "border-foreground bg-muted/60"
                : "border-border bg-muted/20 hover:bg-muted/35"
            }`}
            onDragLeave={() => setDragActive(false)}
            onDragOver={(event) => {
              event.preventDefault();
              setDragActive(true);
            }}
            onDrop={(event) => {
              event.preventDefault();
              setDragActive(false);
              handleChosenFile(event.dataTransfer.files[0]);
            }}
          >
            <span className="grid size-10 place-items-center rounded-full bg-card text-foreground shadow-xs">
              <Icon icon={SparklesIcon} size={18} />
            </span>
            <p className="mt-3 text-sm font-medium text-foreground">
              {t(m.dropzoneTitle)}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {t(m.dropzoneHint)}
            </p>
            <input
              accept=".zip,.md,text/markdown,application/zip"
              aria-label={t(m.choosePackageFile)}
              className="sr-only"
              onChange={(event) => handleChosenFile(event.target.files?.[0])}
              ref={fileInputRef}
              type="file"
            />
            <Button
              className="mt-4"
              onClick={() => fileInputRef.current?.click()}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={Upload01Icon} size={14} />
              {t(m.choosePackageFile)}
            </Button>
            {selectedFile ? (
              <p className="mt-3 rounded-md bg-card px-3 py-1.5 font-mono text-xs text-foreground shadow-outline">
                {t(m.selectedFileMeta, {
                  name: selectedFile.name,
                  size: formatSkillBytes(selectedFile.size),
                })}
              </p>
            ) : null}
          </div>
        )}

        {!fixedAgentId ? (
          <section className="flex flex-col gap-2">
            <div>
              <h3 className="text-xs font-medium text-foreground">
                {t(m.targetAgentsLabel)}
              </h3>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {t(m.targetAgentsHint)}
              </p>
            </div>
            {agents.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {agents.map((agent) => {
                  const checked = selectedAgentIds.includes(agent.actor.id);
                  return (
                    <label
                      className={`inline-flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
                        checked
                          ? "border-foreground/50 bg-accent text-foreground"
                          : "border-border bg-card text-muted-foreground hover:text-foreground"
                      }`}
                      key={agent.actor.id}
                    >
                      <input
                        checked={checked}
                        className="accent-foreground"
                        onChange={() => toggleAgentSelection(agent.actor.id)}
                        type="checkbox"
                      />
                      <ActorAvatar
                        actorId={agent.actor.id}
                        kind="agent"
                        name={agent.actor.display_name}
                        size="xs"
                      />
                      <span className="max-w-36 truncate font-medium">
                        {agent.actor.display_name}
                      </span>
                    </label>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground" role="status">
                {t(m.noOwnedAgents)}
              </p>
            )}
          </section>
        ) : null}

        {validationError ? (
          <div
            className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            role="alert"
          >
            <Icon
              className="mt-0.5 shrink-0"
              icon={AlertCircleIcon}
              size={14}
            />
            <span>{validationError}</span>
          </div>
        ) : null}

        {partialWarning ? (
          <div
            className="flex items-start gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs text-foreground"
            role="status"
          >
            <Icon
              className="mt-0.5 shrink-0"
              icon={AlertCircleIcon}
              size={14}
            />
            <span>{partialWarning}</span>
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}
