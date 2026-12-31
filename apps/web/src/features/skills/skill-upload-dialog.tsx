import {
  AlertCircleIcon,
  FileCodeIcon,
  Upload04Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAgentSkillBinding,
  TeamHubSkillManifest,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import {
  buildSkillMarkdown,
  formatSkillBytes,
  isValidSkillName,
  normalizeSkillSlug,
} from "./skill-frontmatter";
import {
  agentSkillBindingsQueryOptions,
  invalidateSkillQueries,
  publishSkillManifest,
  putAgentSkillBinding,
  uploadAgentSkillPackage,
} from "./skills-queries";
import {
  parseAgentBindingsSnapshot,
  parseAgentSkillBinding,
  parsePublishedSkillManifest,
} from "./skills-settings-resilience";
import { skillsMessages as m } from "./skills.messages";

export type SkillUploadDialogMode = "write" | "upload";

export interface SkillUploadResultMeta {
  readonly name: string;
}

interface SkillUploadDialogProps {
  readonly agents: readonly TeamHubTenantAgent[];
  readonly fixedAgentId?: string;
  readonly initialMode?: SkillUploadDialogMode;
  readonly onClose: () => void;
  readonly onManifestPublished?: (
    manifest: TeamHubSkillManifest,
    meta?: SkillUploadResultMeta,
  ) => void;
  readonly onUploaded?: (
    binding: TeamHubAgentSkillBinding,
    meta?: SkillUploadResultMeta,
  ) => void;
  readonly tenantId: string;
}

interface PublishedManifestState {
  readonly boundAgentIds: ReadonlySet<string>;
  readonly contentFingerprint: string;
  readonly displayName: string;
  readonly manifest: TeamHubSkillManifest;
}

interface UploadSubmitRequest {
  readonly attemptId: number;
  readonly canonicalWriteMarkdown: string | null;
  readonly draftGen: number;
  readonly file: File | null;
  readonly idempotencyKey: string;
  readonly originFixedAgentId: string | undefined;
  readonly originTenantId: string;
  readonly submitMode: SkillUploadDialogMode;
  readonly targetAgentIds: readonly string[];
  readonly writeFingerprint: string | null;
}

class AbortedUploadSubmitError extends Error {
  constructor() {
    super("Upload submit aborted");
    this.name = "AbortedUploadSubmitError";
  }
}

interface SubmitKeyState {
  readonly contentFingerprint: string;
  readonly file: File | null;
  readonly key: string;
}

async function computeUploadFileFingerprint(
  tenantId: string,
  fixedAgentId: string | undefined,
  file: File,
): Promise<string> {
  const [{ sha256 }, { bytesToHex }] = await Promise.all([
    import("@noble/hashes/sha2.js"),
    import("@noble/hashes/utils.js"),
  ]);
  const buffer =
    typeof file.arrayBuffer === "function"
      ? await file.arrayBuffer()
      : await new Response(file).arrayBuffer();
  const rawBytes = new Uint8Array(buffer);
  const looksLikeZip =
    file.name.toLowerCase().endsWith(".zip") ||
    (rawBytes.byteLength >= 4 &&
      rawBytes[0] === 0x50 &&
      rawBytes[1] === 0x4b &&
      (rawBytes[2] === 0x03 || rawBytes[2] === 0x05 || rawBytes[2] === 0x07));
  if (looksLikeZip) {
    try {
      const { default: JSZip } = await import("jszip");
      const zip = await JSZip.loadAsync(rawBytes);
      const entries: {
        readonly entry: { async(type: "uint8array"): Promise<Uint8Array> };
        readonly normalizedPath: string;
      }[] = [];
      zip.forEach((relativePath, entry) => {
        if (entry.dir) return;
        const normalizedPath = relativePath
          .replace(/\\/g, "/")
          .replace(/^\.?\//, "");
        entries.push({ entry, normalizedPath });
      });
      entries.sort((a, b) => a.normalizedPath.localeCompare(b.normalizedPath));
      const hashedEntries = await Promise.all(
        entries.map(async ({ entry, normalizedPath }) => {
          const content = await entry.async("uint8array");
          return [
            normalizedPath,
            content.byteLength,
            bytesToHex(sha256(content)),
          ];
        }),
      );
      return JSON.stringify([
        tenantId,
        fixedAgentId ?? "",
        "upload-zip",
        hashedEntries,
      ]);
    } catch {
      // Fall back to raw byte hash for malformed or non-ZIP files.
    }
  }
  return JSON.stringify([
    tenantId,
    fixedAgentId ?? "",
    "upload-raw",
    rawBytes.byteLength,
    bytesToHex(sha256(rawBytes)),
  ]);
}

export function SkillUploadDialog(props: SkillUploadDialogProps) {
  return (
    <ScopedSkillUploadDialog
      key={JSON.stringify([props.tenantId, props.fixedAgentId ?? ""])}
      {...props}
    />
  );
}

function ScopedSkillUploadDialog({
  agents,
  fixedAgentId,
  initialMode = "write",
  onClose,
  onManifestPublished,
  onUploaded,
  tenantId,
}: SkillUploadDialogProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(false);
  const attemptSeqRef = useRef(0);
  const draftGenRef = useRef(0);
  const activeAttemptRef = useRef<number | null>(null);
  const submitKeyRef = useRef<SubmitKeyState | null>(null);
  const publishedManifestsRef = useRef(
    new Map<string, PublishedManifestState>(),
  );
  const currentScopeRef = useRef({ fixedAgentId, tenantId });

  useLayoutEffect(() => {
    const publishedManifests = publishedManifestsRef.current;
    currentScopeRef.current = { fixedAgentId, tenantId };
    mountedRef.current = true;
    attemptSeqRef.current += 1;
    activeAttemptRef.current = null;
    submitKeyRef.current = null;
    publishedManifests.clear();
    return () => {
      mountedRef.current = false;
      attemptSeqRef.current += 1;
      activeAttemptRef.current = null;
      submitKeyRef.current = null;
      publishedManifests.clear();
    };
  }, [tenantId, fixedAgentId]);

  const [mode, setMode] = useState<SkillUploadDialogMode>(initialMode);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>(() =>
    fixedAgentId ? [fixedAgentId] : [],
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [partialWarning, setPartialWarning] = useState<string | null>(null);

  const availableAgentIds = new Set(agents.map((agent) => agent.actor.id));
  const fixedAgentAvailable =
    !fixedAgentId || availableAgentIds.has(fixedAgentId);
  const activeSelectedAgentIds = fixedAgentId
    ? fixedAgentAvailable
      ? [fixedAgentId]
      : []
    : selectedAgentIds.filter((id) => availableAgentIds.has(id)).sort();

  function markContentChanged(clearRetryKey = false) {
    // Keep any saved publication record until submit time so normalization-
    // equivalent edits (or edit-then-undo) can still match canonical output.
    draftGenRef.current += 1;
    setPartialWarning(null);
    if (clearRetryKey) {
      submitKeyRef.current = null;
    }
  }

  function markSelectionChanged() {
    // Selection-only edits retain the published manifest identity so retrying
    // bindings never republishes an identical manifest version.
    draftGenRef.current += 1;
    setPartialWarning(null);
  }

  function handleClose() {
    attemptSeqRef.current += 1;
    activeAttemptRef.current = null;
    submitKeyRef.current = null;
    publishedManifestsRef.current.clear();
    onClose();
  }

  function isSubmitAttemptStillActive(
    attemptId: number,
    draftGen: number,
    originTenantId: string,
    originFixedAgentId: string | undefined,
  ): boolean {
    return (
      mountedRef.current &&
      attemptSeqRef.current === attemptId &&
      draftGenRef.current === draftGen &&
      currentScopeRef.current.tenantId === originTenantId &&
      currentScopeRef.current.fixedAgentId === originFixedAgentId
    );
  }

  const submitMutation = useMutation({
    retry: false,
    mutationFn: async ({
      attemptId,
      canonicalWriteMarkdown,
      draftGen,
      file,
      idempotencyKey,
      originFixedAgentId,
      originTenantId,
      submitMode,
      targetAgentIds,
      writeFingerprint,
    }: UploadSubmitRequest) => {
      if (
        !isSubmitAttemptStillActive(
          attemptId,
          draftGen,
          originTenantId,
          originFixedAgentId,
        )
      ) {
        throw new AbortedUploadSubmitError();
      }
      if (fixedAgentId && !availableAgentIds.has(fixedAgentId)) {
        throw new Error(t(m.bindingActionFailed));
      }

      let fileToUpload: File;
      let displayName: string;
      let resolvedContentFingerprint: string;
      if (submitMode === "write") {
        const slug = normalizeSkillSlug(name);
        if (!isValidSkillName(slug)) {
          throw new Error(t(m.skillNameInvalid));
        }
        if (!description.trim()) {
          throw new Error(t(m.skillDescriptionRequired));
        }
        const markdown =
          canonicalWriteMarkdown ??
          buildSkillMarkdown({
            body,
            description,
            name: slug,
          });
        fileToUpload = new File([markdown], "SKILL.md", {
          type: "text/markdown",
        });
        displayName = slug;
        resolvedContentFingerprint =
          writeFingerprint ??
          JSON.stringify([tenantId, fixedAgentId ?? "", "write", markdown]);
      } else {
        if (!file) {
          throw new Error(t(m.choosePackageFile));
        }
        fileToUpload = file;
        displayName =
          file.name.replace(/\.(?:zip|md)$/i, "").trim() || file.name;
        resolvedContentFingerprint = await computeUploadFileFingerprint(
          tenantId,
          fixedAgentId,
          file,
        );
      }

      // Synchronously verify mount, tenant scope, attempt ID, and draft
      // generation right after async fingerprinting and before any network write.
      if (
        !isSubmitAttemptStillActive(
          attemptId,
          draftGen,
          originTenantId,
          originFixedAgentId,
        )
      ) {
        throw new AbortedUploadSubmitError();
      }

      const existingPublication = !fixedAgentId
        ? (publishedManifestsRef.current.get(resolvedContentFingerprint) ??
          null)
        : null;

      if (existingPublication) {
        const remainingAgentIds = targetAgentIds.filter(
          (id) => !existingPublication.boundAgentIds.has(id),
        );
        if (remainingAgentIds.length === 0) {
          return {
            binding: undefined as TeamHubAgentSkillBinding | undefined,
            contentFingerprint: resolvedContentFingerprint,
            displayName: existingPublication.displayName,
            existingPublication,
            failedExtras: [] as string[],
            manifest: existingPublication.manifest,
            newlyPublishedManifest: false,
            succeededAgentIds: [] as string[],
          };
        }
        let firstBinding: TeamHubAgentSkillBinding | undefined;
        const succeededAgentIds: string[] = [];
        const failedExtras: string[] = [];
        for (const extraAgentId of remainingAgentIds) {
          if (
            !isSubmitAttemptStillActive(
              attemptId,
              draftGen,
              originTenantId,
              originFixedAgentId,
            )
          ) {
            throw new AbortedUploadSubmitError();
          }
          try {
            const current = await queryClient.fetchQuery(
              agentSkillBindingsQueryOptions(client, tenantId, extraAgentId),
            );
            if (
              !isSubmitAttemptStillActive(
                attemptId,
                draftGen,
                originTenantId,
                originFixedAgentId,
              )
            ) {
              throw new AbortedUploadSubmitError();
            }
            const snapshot = parseAgentBindingsSnapshot(current);
            if (!snapshot) throw new Error(t(m.bindingActionFailed));
            const rawBinding = await putAgentSkillBinding(
              client,
              tenantId,
              extraAgentId,
              existingPublication.manifest.skill_id,
              {
                config: {},
                enabled: true,
                expected_binding_version: snapshot.bindingVersion,
                manifest_version: existingPublication.manifest.manifest_version,
              },
            );
            const createdBinding = parseAgentSkillBinding(rawBinding);
            if (!createdBinding) throw new Error(t(m.bindingActionFailed));
            succeededAgentIds.push(extraAgentId);
            if (!firstBinding) firstBinding = createdBinding;
          } catch (error) {
            if (error instanceof AbortedUploadSubmitError) {
              throw error;
            }
            const label =
              agents.find((agent) => agent.actor.id === extraAgentId)?.actor
                .display_name ?? extraAgentId;
            failedExtras.push(
              `${label} (${formatSafeUiError(error, t(m.bindingActionFailed))})`,
            );
          }
        }
        await invalidateSkillQueries(queryClient, tenantId);
        return {
          binding: firstBinding,
          contentFingerprint: resolvedContentFingerprint,
          displayName: existingPublication.displayName,
          existingPublication,
          failedExtras,
          manifest: existingPublication.manifest,
          newlyPublishedManifest: false,
          succeededAgentIds,
        };
      }

      if (fixedAgentId) {
        const rawBinding = await uploadAgentSkillPackage(
          client,
          tenantId,
          fixedAgentId,
          fileToUpload,
          idempotencyKey,
        );
        const binding = parseAgentSkillBinding(rawBinding);
        if (!binding) throw new Error(t(m.bindingActionFailed));
        await invalidateSkillQueries(queryClient, tenantId, fixedAgentId);
        return {
          binding,
          contentFingerprint: resolvedContentFingerprint,
          displayName,
          existingPublication: null,
          failedExtras: [] as string[],
          manifest: undefined as TeamHubSkillManifest | undefined,
          newlyPublishedManifest: false,
          succeededAgentIds: [fixedAgentId],
        };
      }

      const rawManifest = await publishSkillManifest(
        client,
        tenantId,
        fileToUpload,
        { idempotencyKey },
      );
      const manifest = parsePublishedSkillManifest(rawManifest);
      if (!manifest) throw new Error(t(m.bindingActionFailed));
      let firstBinding: TeamHubAgentSkillBinding | undefined;
      const succeededAgentIds: string[] = [];
      const failedExtras: string[] = [];
      for (const extraAgentId of targetAgentIds) {
        if (
          !isSubmitAttemptStillActive(
            attemptId,
            draftGen,
            originTenantId,
            originFixedAgentId,
          )
        ) {
          throw new AbortedUploadSubmitError();
        }
        try {
          const current = await queryClient.fetchQuery(
            agentSkillBindingsQueryOptions(client, tenantId, extraAgentId),
          );
          if (
            !isSubmitAttemptStillActive(
              attemptId,
              draftGen,
              originTenantId,
              originFixedAgentId,
            )
          ) {
            throw new AbortedUploadSubmitError();
          }
          const snapshot = parseAgentBindingsSnapshot(current);
          if (!snapshot) throw new Error(t(m.bindingActionFailed));
          const rawBinding = await putAgentSkillBinding(
            client,
            tenantId,
            extraAgentId,
            manifest.skill_id,
            {
              config: {},
              enabled: true,
              expected_binding_version: snapshot.bindingVersion,
              manifest_version: manifest.manifest_version,
            },
          );
          const createdBinding = parseAgentSkillBinding(rawBinding);
          if (!createdBinding) throw new Error(t(m.bindingActionFailed));
          succeededAgentIds.push(extraAgentId);
          if (!firstBinding) firstBinding = createdBinding;
        } catch (error) {
          if (error instanceof AbortedUploadSubmitError) {
            throw error;
          }
          const label =
            agents.find((agent) => agent.actor.id === extraAgentId)?.actor
              .display_name ?? extraAgentId;
          failedExtras.push(
            `${label} (${formatSafeUiError(error, t(m.bindingActionFailed))})`,
          );
        }
      }

      await invalidateSkillQueries(queryClient, tenantId);
      return {
        binding: firstBinding,
        contentFingerprint: resolvedContentFingerprint,
        displayName: manifest.package_name || displayName,
        existingPublication: null,
        failedExtras,
        manifest,
        newlyPublishedManifest: true,
        succeededAgentIds,
      };
    },
    onSuccess: (
      {
        binding,
        contentFingerprint,
        displayName,
        existingPublication,
        failedExtras,
        manifest,
        newlyPublishedManifest,
        succeededAgentIds,
      },
      variables,
    ) => {
      if (submitKeyRef.current?.key === variables.idempotencyKey) {
        submitKeyRef.current = null;
      }
      if (
        !isSubmitAttemptStillActive(
          variables.attemptId,
          variables.draftGen,
          variables.originTenantId,
          variables.originFixedAgentId,
        )
      ) {
        return;
      }
      if (manifest && newlyPublishedManifest) {
        onManifestPublished?.(manifest, { name: displayName });
      }
      if (binding) {
        onUploaded?.(binding, { name: displayName });
      }
      if (failedExtras.length > 0 && manifest) {
        if (newlyPublishedManifest) {
          // A replacement manifest truly published (2xx): evict any superseded
          // prior manifest retry records so stale entries never accumulate.
          publishedManifestsRef.current.clear();
        }
        const mergedBound = new Set<string>(
          existingPublication?.boundAgentIds ?? [],
        );
        for (const id of succeededAgentIds) mergedBound.add(id);
        publishedManifestsRef.current.set(contentFingerprint, {
          boundAgentIds: mergedBound,
          contentFingerprint,
          displayName,
          manifest,
        });
        setPartialWarning(
          t(m.uploadPartialBindWarning, { detail: failedExtras.join(", ") }),
        );
        return;
      }
      publishedManifestsRef.current.clear();
      handleClose();
    },
    onError: (error, variables) => {
      if (error instanceof AbortedUploadSubmitError) {
        return;
      }
      if (
        !isSubmitAttemptStillActive(
          variables.attemptId,
          variables.draftGen,
          variables.originTenantId,
          variables.originFixedAgentId,
        )
      ) {
        return;
      }
      setValidationError(formatSafeUiError(error, t(m.bindingActionFailed)));
    },
    onSettled: (_data, _error, variables) => {
      if (activeAttemptRef.current === variables.attemptId) {
        activeAttemptRef.current = null;
      }
    },
  });

  function handleSubmit() {
    if (
      activeAttemptRef.current !== null ||
      submitMutation.isPending ||
      !fixedAgentAvailable
    ) {
      return;
    }
    setValidationError(null);
    setPartialWarning(null);
    const currentFile = mode === "upload" ? selectedFile : null;
    const normalizedWriteSlug =
      mode === "write" ? normalizeSkillSlug(name) : "";
    const canonicalWriteMarkdown =
      mode === "write" &&
      isValidSkillName(normalizedWriteSlug) &&
      description.trim().length > 0
        ? buildSkillMarkdown({
            body,
            description,
            name: normalizedWriteSlug,
          })
        : null;
    const writeFingerprint =
      mode === "write" && canonicalWriteMarkdown !== null
        ? JSON.stringify([
            tenantId,
            fixedAgentId ?? "",
            "write",
            canonicalWriteMarkdown,
          ])
        : null;
    const keyFingerprint =
      mode === "write"
        ? (writeFingerprint ??
          JSON.stringify([
            tenantId,
            fixedAgentId ?? "",
            "write-invalid",
            normalizedWriteSlug,
            description,
            body,
          ]))
        : JSON.stringify([
            tenantId,
            fixedAgentId ?? "",
            "upload",
            selectedFile?.name ?? "",
            selectedFile?.size ?? -1,
            selectedFile?.lastModified ?? -1,
          ]);
    const sameKeyTarget =
      submitKeyRef.current !== null &&
      submitKeyRef.current.contentFingerprint === keyFingerprint &&
      (mode !== "upload" || submitKeyRef.current.file === currentFile);
    const idempotencyKey = sameKeyTarget
      ? submitKeyRef.current!.key
      : createTeamHubIdempotencyKey();
    submitKeyRef.current = {
      contentFingerprint: keyFingerprint,
      file: currentFile,
      key: idempotencyKey,
    };
    const attemptId = ++attemptSeqRef.current;
    const draftGen = draftGenRef.current;
    activeAttemptRef.current = attemptId;
    try {
      submitMutation.mutate({
        attemptId,
        canonicalWriteMarkdown,
        draftGen,
        file: currentFile,
        idempotencyKey,
        originFixedAgentId: fixedAgentId,
        originTenantId: tenantId,
        submitMode: mode,
        targetAgentIds: activeSelectedAgentIds,
        writeFingerprint,
      });
    } catch (error) {
      if (activeAttemptRef.current === attemptId) {
        activeAttemptRef.current = null;
      }
      throw error;
    }
  }

  function toggleAgentSelection(agentId: string) {
    if (submitMutation.isPending || activeAttemptRef.current !== null) return;
    markSelectionChanged();
    setSelectedAgentIds((current) =>
      current.includes(agentId)
        ? current.filter((id) => id !== agentId)
        : [...current, agentId],
    );
  }

  function handleChosenFile(file: File | undefined) {
    if (!file || submitMutation.isPending || activeAttemptRef.current !== null)
      return;
    markContentChanged(true);
    setSelectedFile(file);
    setValidationError(null);
  }

  function openFilePicker() {
    if (submitMutation.isPending || activeAttemptRef.current !== null) return;
    fileInputRef.current?.click();
  }

  const normalizedSlug = normalizeSkillSlug(name);
  const nonAsciiNameTyped = name.trim().length > 0 && !normalizedSlug;

  const modeTabs: readonly SegmentedTab<SkillUploadDialogMode>[] = [
    {
      id: "write",
      label: (
        <>
          <Icon icon={FileCodeIcon} size={14} />
          <span>{t(m.modeWriteTab)}</span>
        </>
      ),
    },
    {
      id: "upload",
      label: (
        <>
          <Icon icon={Upload04Icon} size={14} />
          <span>{t(m.modeUploadTab)}</span>
        </>
      ),
    },
  ];

  return (
    <ModalDialog
      closeOnBackdrop={!submitMutation.isPending}
      description={t(m.dialogDescription)}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button
            data-voice-close=""
            disabled={submitMutation.isPending}
            onClick={handleClose}
            tone="secondary"
            type="button"
          >
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            disabled={submitMutation.isPending || !fixedAgentAvailable}
            onClick={handleSubmit}
            tone="primary"
            type="button"
          >
            {submitMutation.isPending
              ? t(m.publishing)
              : fixedAgentId || activeSelectedAgentIds.length > 0
                ? mode === "write"
                  ? t(m.createAndBindButton)
                  : t(m.uploadAndBindButton)
                : mode === "write"
                  ? t(m.createLibrarySkillButton)
                  : t(m.uploadToLibraryButton)}
          </Button>
        </div>
      }
      onClose={handleClose}
      size="lg"
      title={mode === "write" ? t(m.dialogCreateTitle) : t(m.dialogUploadTitle)}
    >
      <div className="flex flex-col gap-5 px-5 py-4">
        <SegmentedTabs
          items={modeTabs}
          label={t(m.uploadModeTabsLabel)}
          onChange={(nextMode) => {
            if (
              submitMutation.isPending ||
              activeAttemptRef.current !== null ||
              nextMode === mode
            ) {
              return;
            }
            markContentChanged(true);
            setMode(nextMode);
            setValidationError(null);
          }}
          value={mode}
        />

        {mode === "write" ? (
          <div className="flex flex-col gap-3.5">
            <div>
              <label
                className="block text-xs font-medium text-app-ink"
                htmlFor="skill-create-name"
              >
                {t(m.skillNameLabel)}
              </label>
              <div className="mt-1 flex items-center gap-2">
                <input
                  className="w-full rounded-lg border border-app-border bg-background px-3 py-2 font-mono text-sm text-app-ink outline-none placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                  disabled={submitMutation.isPending}
                  id="skill-create-name"
                  maxLength={64}
                  onChange={(event) => {
                    markContentChanged();
                    setName(event.target.value);
                    setValidationError(null);
                  }}
                  placeholder={t(m.skillNamePlaceholder)}
                  type="text"
                  value={name}
                />
                {normalizedSlug ? (
                  <span className="shrink-0 rounded-md bg-muted px-2 py-1 font-mono text-xs text-app-muted">
                    /{normalizedSlug}
                  </span>
                ) : null}
              </div>
              <p
                className={`mt-1 text-xs ${
                  nonAsciiNameTyped ? "text-app-warning" : "text-app-muted"
                }`}
              >
                {nonAsciiNameTyped
                  ? t(m.skillNameAsciiHint)
                  : t(m.skillNameHint)}
              </p>
            </div>

            <div>
              <label
                className="block text-xs font-medium text-app-ink"
                htmlFor="skill-create-description"
              >
                {t(m.skillDescriptionLabel)}
              </label>
              <input
                className="mt-1 w-full rounded-lg border border-app-border bg-background px-3 py-2 text-sm text-app-ink outline-none placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                disabled={submitMutation.isPending}
                id="skill-create-description"
                maxLength={1024}
                onChange={(event) => {
                  markContentChanged();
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
                className="block text-xs font-medium text-app-ink"
                htmlFor="skill-create-body"
              >
                {t(m.skillBodyLabel)}
              </label>
              <textarea
                className="mt-1 min-h-48 w-full resize-y rounded-lg border border-app-border bg-background p-3 font-mono text-xs leading-5 text-app-ink outline-none placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                disabled={submitMutation.isPending}
                id="skill-create-body"
                onChange={(event) => {
                  markContentChanged();
                  setBody(event.target.value);
                }}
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
                : "border-app-border bg-muted/20 hover:border-border-hover hover:bg-muted/35"
            }`}
            onDragLeave={() => setDragActive(false)}
            onDragOver={(event) => {
              event.preventDefault();
              if (!submitMutation.isPending) setDragActive(true);
            }}
            onDrop={(event) => {
              event.preventDefault();
              setDragActive(false);
              if (submitMutation.isPending) return;
              handleChosenFile(event.dataTransfer.files[0]);
            }}
          >
            <span className="grid size-10 place-items-center rounded-full bg-app-surface text-app-ink shadow-xs">
              <Icon icon={Upload04Icon} size={18} />
            </span>
            <p className="mt-3 text-sm font-medium text-app-ink">
              {t(m.dropzoneTitle)}
            </p>
            <p className="mt-1 text-xs text-app-muted">{t(m.dropzoneHint)}</p>
            <input
              accept=".zip,.md,text/markdown,application/zip"
              aria-label={t(m.choosePackageFile)}
              className="sr-only"
              disabled={submitMutation.isPending}
              onChange={(event) => handleChosenFile(event.target.files?.[0])}
              ref={fileInputRef}
              type="file"
            />
            <Button
              className="mt-4"
              data-voice-risk="never"
              disabled={submitMutation.isPending}
              onClick={openFilePicker}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={Upload04Icon} size={14} />
              {t(m.choosePackageFile)}
            </Button>
            {selectedFile ? (
              <p className="mt-3 rounded-md bg-app-surface px-3 py-1.5 font-mono text-xs text-app-ink shadow-outline">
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
              <h3 className="text-xs font-medium text-app-ink">
                {t(m.targetAgentsLabel)}
              </h3>
              <p className="mt-0.5 text-xs text-app-muted">
                {t(m.targetAgentsHint)}
              </p>
            </div>
            {agents.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {agents.map((agent) => {
                  const checked = activeSelectedAgentIds.includes(
                    agent.actor.id,
                  );
                  return (
                    <label
                      className={`inline-flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
                        checked
                          ? "border-foreground/50 bg-accent text-foreground"
                          : "border-app-border bg-app-surface text-app-muted hover:text-app-ink"
                      }`}
                      key={agent.actor.id}
                    >
                      <input
                        checked={checked}
                        className="accent-foreground"
                        disabled={submitMutation.isPending}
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
              <p className="text-xs text-app-muted" role="status">
                {t(m.noOwnedAgentsOptionalHint)}
              </p>
            )}
          </section>
        ) : null}

        {validationError ? (
          <div
            className="flex items-start gap-2 rounded-lg border border-app-danger-border bg-app-status-danger-surface px-3 py-2 text-xs text-app-danger"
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
            className="flex items-start gap-2 rounded-lg border border-app-border bg-muted/50 px-3 py-2 text-xs text-app-ink"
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
