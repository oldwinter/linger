import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { DialogCloseButton, ModalDialog } from "@/components/ui/modal-dialog";
import { triggerArtifactDownload } from "@/features/rooms/files/artifact-preview-loader";
import { idempotencyHeader, teamHubData } from "@/features/teamhub/teamhub-api";
import {
  createTeamHubIdempotencyKey,
  TeamHubError,
} from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAgentSkillBinding,
  TeamHubSkillManifest,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { formatSkillBytes } from "../skill-frontmatter";
import {
  agentSkillBindingsQueryOptions,
  invalidateSkillQueries,
  skillManifestsQueryOptions,
} from "../skills-queries";
import { assetMessages as m } from "./assets.messages";
import { packSkill, snapshotsKey, type Snapshot } from "./package-files";

export function HistoryDrawer({
  tenantId,
  skillId,
  version,
  agentId,
  canEdit,
  close,
  restored,
}: {
  tenantId: string;
  skillId: string;
  version: string;
  agentId?: string;
  canEdit: boolean;
  close: () => void;
  restored: (
    manifest: TeamHubSkillManifest,
    binding?: TeamHubAgentSkillBinding,
  ) => void;
}) {
  const { client } = useTeamHubRuntime();
  const { t, language } = useTranslation();
  const cache = useQueryClient();
  const list = useQuery({
    ...skillManifestsQueryOptions(client, tenantId),
    retry: false,
    refetchOnMount: "always",
    networkMode: "always",
  });
  const bindings = useQuery({
    ...agentSkillBindingsQueryOptions(client, tenantId, agentId ?? ""),
    enabled: Boolean(agentId && canEdit),
    retry: false,
    refetchOnMount: "always",
    networkMode: "always",
  });
  const items = (list.data ?? [])
    .filter((item) => item?.skill_id === skillId)
    .sort(
      (a, b) =>
        Date.parse(b.created_at) - Date.parse(a.created_at) ||
        b.manifest_version.localeCompare(a.manifest_version, "en", {
          numeric: true,
        }),
    );
  const snapshots =
    cache.getQueryData<Snapshot[]>(snapshotsKey(tenantId, skillId)) ?? [];
  const offline =
    list.isError || (Boolean(agentId) && canEdit && bindings.isError);
  const download = useMutation({
    networkMode: "always",
    mutationFn: async (item: Snapshot) => {
      const file = await packSkill(item.markdown, item.files);
      triggerArtifactDownload(file, file.name);
    },
  });
  const restore = useMutation({
    networkMode: "always",
    mutationFn: async (manifestVersion: string) => {
      const revision = bindings.data?.binding_version;
      if (
        agentId &&
        (!revision ||
          !bindings.data?.items?.some(
            (item) => item.skill.skill_id === skillId,
          ))
      )
        throw new Error("Missing selected binding");
      return teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}/restore",
          {
            params: {
              path: { tenantId, skillId, manifestVersion },
              header: idempotencyHeader(createTeamHubIdempotencyKey()),
            },
            body: agentId
              ? { agent_id: agentId, expected_binding_version: revision }
              : {},
          },
        ),
      );
    },
    onSuccess: async (data) => {
      await invalidateSkillQueries(cache, tenantId, agentId);
      restored(data.manifest, data.binding);
    },
  });
  const time = new Intl.DateTimeFormat(formatLocale(language), {
    dateStyle: "medium",
    timeStyle: "short",
  });
  return (
    <ModalDialog
      ariaLabel={t(m.history)}
      className="ml-auto mr-0 h-dvh max-h-dvh w-full max-w-md p-0"
      closeOnBackdrop
      onClose={close}
    >
      <div className="space-y-4 p-5 text-sm text-app-body">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-app-ink">{t(m.history)}</h3>
          <DialogCloseButton onClick={close} />
        </div>
        <p className="text-xs leading-5 text-app-muted">{t(m.intro)}</p>
        {agentId && canEdit && (
          <p className="text-xs text-app-muted">{t(m.bound)}</p>
        )}
        {list.isPending && <p role="status">{t(m.loading)}</p>}
        {(offline || restore.isError) && (
          <div
            className="space-y-2 rounded-lg bg-muted p-3 text-xs"
            role="alert"
          >
            <p>
              {t(
                offline
                  ? m.offline
                  : restore.error instanceof TeamHubError &&
                      restore.error.status === 409
                    ? m.conflict
                    : m.failed,
              )}
            </p>
            <Button
              size="compact"
              tone="secondary"
              onClick={() => {
                restore.reset();
                void list.refetch();
                if (agentId && canEdit) void bindings.refetch();
              }}
            >
              {t(m.retry)}
            </Button>
          </div>
        )}
        {list.isSuccess && items.length < 2 && (
          <p className="text-xs">{t(m.noHistory)}</p>
        )}
        <ol className="space-y-2">
          {items.map((item, index) => {
            const current = item.manifest_version === version;
            return (
              <li
                key={item.manifest_version}
                className="space-y-2 rounded-xl border border-app-border bg-app-surface p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-app-ink">
                    {t(m.version, { version: item.manifest_version })}
                  </span>
                  {current && (
                    <span className="rounded-md bg-muted px-2 py-0.5 text-xs">
                      {t(m.current)}
                    </span>
                  )}
                </div>
                <p className="text-xs text-app-muted">
                  {Number.isFinite(Date.parse(item.created_at)) &&
                    time.format(new Date(item.created_at))}
                </p>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-app-muted">
                    {t(m.details, {
                      count: item.file_count,
                      size: formatSkillBytes(item.size_bytes),
                    })}
                  </span>
                  {canEdit &&
                    item.availability === "active" &&
                    (index > 0 || !current) && (
                      <Button
                        tone="secondary"
                        size="compact"
                        disabled={
                          restore.isPending ||
                          offline ||
                          (Boolean(agentId) && bindings.isPending)
                        }
                        data-voice-risk="never"
                        onClick={() => restore.mutate(item.manifest_version)}
                      >
                        {t(
                          restore.isPending &&
                            restore.variables === item.manifest_version
                            ? m.restoring
                            : m.restore,
                        )}
                      </Button>
                    )}
                </div>
              </li>
            );
          })}
        </ol>
        {snapshots.length > 0 && (
          <>
            <h4 className="font-medium text-app-ink">{t(m.local)}</h4>
            <p className="text-xs text-app-muted">{t(m.copyInfo)}</p>
            {download.isError && <p role="alert">{t(m.unavailable)}</p>}
            {snapshots.map((item) => (
              <div
                key={item.version}
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <div>
                  <p>{t(m.version, { version: item.version })}</p>
                  <p className="text-xs text-app-muted">
                    {time.format(item.savedAt)}
                  </p>
                </div>
                <Button
                  tone="secondary"
                  size="compact"
                  disabled={download.isPending}
                  onClick={() => download.mutate(item)}
                >
                  {t(m.download)}
                </Button>
              </div>
            ))}
          </>
        )}
      </div>
    </ModalDialog>
  );
}
