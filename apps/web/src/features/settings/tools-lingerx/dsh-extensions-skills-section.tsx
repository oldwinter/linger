import {
  ArrowRight01Icon,
  Layers01Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useTranslation } from "@/i18n/use-translation";

import { dshExtensionsMessages as dm } from "./dsh-extensions.messages";
import {
  isValidOnlineDshExtensionsView,
  localDshExtensionsQueryOptions,
  pickLocalizedExtensionText,
  type LocalDshExtensionSkill,
} from "./dsh-extensions-queries";

/**
 * Read-only DeepSeek extension Skills section embedded inside
 * `Settings -> Extensions -> Skills`. Displays a `DeepSeek` source badge and
 * seamlessly notes when a Skill with the same name already exists in LingerX.
 */
export function DshExtensionsSkillsSection({
  existingSkillNames,
  tenantId,
}: {
  readonly existingSkillNames: readonly string[];
  readonly tenantId: string;
}) {
  const { language, t } = useTranslation();
  const { client } = useTeamHubRuntime();
  const activeComputer = useActiveComputer();
  const computer = activeComputer.selectedComputer;
  const computerId = activeComputer.computerId;
  const isOnline = computer?.status === "online";
  const hasDsh = Boolean(
    computer?.runtimes.some(
      (rt) => rt.type === "dsh" && rt.status !== "not_installed",
    ),
  );

  const query = useQuery({
    ...localDshExtensionsQueryOptions(client.api, tenantId, computerId ?? ""),
    enabled: Boolean(tenantId && computerId && isOnline && hasDsh),
  });

  const existingSet = useMemo(() => {
    const set = new Set<string>();
    for (const raw of existingSkillNames) {
      const normalized = raw.trim().toLowerCase();
      if (normalized) set.add(normalized);
    }
    return set;
  }, [existingSkillNames]);

  const isInvalidOnlineSnapshot =
    !query.isPending &&
    !query.isError &&
    query.data !== undefined &&
    query.data.online !== false &&
    !isValidOnlineDshExtensionsView(query.data);

  const dshSkills = useMemo<readonly LocalDshExtensionSkill[]>(() => {
    const list = query.data?.skills;
    return Array.isArray(list) ? list : [];
  }, [query.data?.skills]);

  if (!computer || !hasDsh || !isOnline) {
    return null;
  }
  if (query.data?.unsupported || query.data?.dsh_installed === false) {
    return null;
  }
  if (
    !query.isError &&
    !isInvalidOnlineSnapshot &&
    !query.isPending &&
    dshSkills.length === 0
  ) {
    return null;
  }

  const manageHref = `/t/${encodeURIComponent(tenantId)}/settings/tools/deepseek-extensions?computer=${encodeURIComponent(computer.computer_id)}`;

  return (
    <div className="mt-6" data-testid="dsh-extensions-skills-section">
      <SettingsSection
        actions={
          <Link
            className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
            to={manageHref}
          >
            <span>{t(dm.skillsManageLink)}</span>
            <Icon icon={ArrowRight01Icon} size={13} />
          </Link>
        }
        description={t(dm.skillsSectionDescription, {
          computer: computer.display_name,
        })}
        title={t(dm.skillsSectionTitle)}
      >
        {query.isPending ? (
          <SettingsCard divided={false}>
            <div
              className="px-4 py-4 text-sm text-muted-foreground"
              role="status"
            >
              {t(dm.loadingText)}
            </div>
          </SettingsCard>
        ) : query.isError || isInvalidOnlineSnapshot ? (
          <SettingsCard divided={false}>
            <div
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
              role="alert"
            >
              <p className="text-sm text-app-danger">{t(dm.skillsLoadError)}</p>
              <Button
                onClick={() => void query.refetch()}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={RefreshIcon} size={14} />
                {t(dm.retryAction)}
              </Button>
            </div>
          </SettingsCard>
        ) : (
          <SettingsCard>
            {dshSkills.map((skill) => {
              const isDuplicate = existingSet.has(
                skill.name.trim().toLowerCase(),
              );
              const extTitle = pickLocalizedExtensionText(
                language,
                skill.source_extension_title || skill.source_extension,
                skill.source_extension_title_zh,
              );

              return (
                <SettingRow
                  description={skill.description || undefined}
                  footer={
                    isDuplicate ? (
                      <p
                        className="mt-1.5 text-xs text-muted-foreground"
                        data-testid={`dsh-skill-duplicate-${skill.name}`}
                      >
                        {t(dm.skillsDuplicateHint)}
                      </p>
                    ) : undefined
                  }
                  key={`${skill.source_extension}:${skill.name}`}
                  label={
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">
                        {skill.name}
                      </span>
                      <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-(--app-status-info-surface,var(--muted)) px-2 text-[11px] font-medium text-app-info">
                        {t(dm.skillsBadgeDeepSeek)}
                      </span>
                      <SettingsStatusBadge tone="neutral">
                        {t(dm.mcpBadgeFromExtension, { extension: extTitle })}
                      </SettingsStatusBadge>
                      {isDuplicate ? (
                        <SettingsStatusBadge tone="neutral">
                          {t(dm.skillsDuplicateBadge)}
                        </SettingsStatusBadge>
                      ) : null}
                    </span>
                  }
                  leading={
                    <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                      <Icon icon={Layers01Icon} size={15} />
                    </span>
                  }
                />
              );
            })}
          </SettingsCard>
        )}
      </SettingsSection>
    </div>
  );
}
