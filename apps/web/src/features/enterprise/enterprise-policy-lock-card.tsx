import { LockIcon, ShieldCheckIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { categoryMessage } from "@/features/privacy-router/category-message";
import { useT } from "@/i18n/use-translation";

import type {
  EffectivePrivacyPolicyLock,
  EnterprisePrivacyFloorMode,
} from "./enterprise-discovery";
import { enterpriseMessages as m } from "./enterprise.messages";

function floorModeLabel(mode: EnterprisePrivacyFloorMode) {
  switch (mode) {
    case "off":
      return m.policyAirlockFloorOff;
    case "permissive":
      return m.policyAirlockFloorPermissive;
    case "standard":
      return m.policyAirlockFloorStandard;
    case "strict":
      return m.policyAirlockFloorStrict;
  }
}

export interface EnterprisePolicyLockCardProps {
  readonly lock: EffectivePrivacyPolicyLock;
}

/**
 * Displays organization-enforced Privacy Airlock locks with Town lock badges
 * and read-only grayed chips inside PrivacyRouterPage.
 */
export function EnterprisePolicyLockCard({
  lock,
}: EnterprisePolicyLockCardProps) {
  const t = useT();

  return (
    <section
      aria-label={t(m.privacyLockBannerTitle)}
      className="flex min-w-0 flex-col gap-3 overflow-hidden rounded-2xl border border-border bg-muted/40 p-4"
      data-enterprise-policy-lock-card="true"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone="warning">
            <Icon icon={LockIcon} size={12} />
            <span>{t(m.privacyLockBannerTitle)}</span>
          </StatusPill>
          {lock.airgapZeroEgress ? (
            <StatusPill tone="info">
              <Icon icon={ShieldCheckIcon} size={12} />
              <span>{t(m.privacyLockAirgapBadge)}</span>
            </StatusPill>
          ) : null}
          {lock.disallowCloudOverride ? (
            <StatusPill tone="danger">
              <span>{t(m.privacyLockNoCloudOverrideBadge)}</span>
            </StatusPill>
          ) : null}
        </div>
        {lock.orgRegexRules.length > 0 ? (
          <StatusPill tone="neutral">
            {t(m.privacyLockOrgRegexLabel, {
              count: lock.orgRegexRules.length,
            })}
          </StatusPill>
        ) : null}
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">
        {t(m.privacyLockBannerDescription, { version: lock.policyVersion })}
      </p>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {lock.minMode !== "off" || lock.privacyAirlockLocked ? (
          <div
            aria-disabled="true"
            className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-border/80 bg-muted/50 px-3 py-2.5 opacity-75 cursor-not-allowed"
            data-enterprise-locked-mode={lock.minMode}
          >
            <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Icon className="shrink-0" icon={LockIcon} size={12} />
              <span>{t(m.privacyLockModeFloorLabel)}</span>
            </div>
            <p className="text-xs font-semibold text-foreground">
              {t(floorModeLabel(lock.minMode))}
            </p>
          </div>
        ) : null}

        {lock.requiredBlockCategories.length > 0 ? (
          <div
            aria-disabled="true"
            className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-border/80 bg-muted/50 px-3 py-2.5 opacity-75 cursor-not-allowed"
            data-enterprise-locked-categories="true"
          >
            <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Icon className="shrink-0" icon={LockIcon} size={12} />
              <span>{t(m.privacyLockRequiredCategoriesLabel)}</span>
            </div>
            <div className="flex min-w-0 flex-wrap gap-1">
              {lock.requiredBlockCategories.map((cat) => {
                const label = t(categoryMessage(cat));
                return (
                  <span
                    className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                    key={cat}
                    title={label}
                  >
                    <Icon className="shrink-0" icon={LockIcon} size={11} />
                    <span className="min-w-0 break-all">{label}</span>
                  </span>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>

      {lock.orgGlossary.length > 0 ? (
        <div
          aria-disabled="true"
          className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-border/80 bg-muted/50 px-3 py-2.5 opacity-75"
          data-enterprise-locked-glossary="true"
        >
          <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
            <span className="inline-flex items-center gap-1 font-medium text-muted-foreground">
              <Icon className="shrink-0" icon={LockIcon} size={12} />
              <span>{t(m.privacyLockOrgGlossaryLabel)}</span>
            </span>
            <span className="text-muted-foreground">
              {t(m.privacyLockGlossaryLockedHint)}
            </span>
          </div>
          <ul className="flex min-w-0 flex-wrap gap-1.5">
            {lock.orgGlossary.map((entry) => {
              const categoryLabel = t(categoryMessage(entry.category));
              return (
                <li
                  className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md bg-muted px-2.5 py-0.5 text-xs text-muted-foreground cursor-not-allowed"
                  key={`${entry.category}:${entry.term}`}
                >
                  <Icon className="shrink-0" icon={LockIcon} size={11} />
                  <span
                    className="min-w-0 truncate font-medium"
                    title={entry.term}
                  >
                    {entry.term}
                  </span>
                  <span className="shrink-0" title={categoryLabel}>
                    {categoryLabel}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
