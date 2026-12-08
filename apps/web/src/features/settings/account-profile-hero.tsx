import {
  Camera01Icon,
  Copy01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { AvatarEditButton } from "@/features/rooms/members/avatar-edit-button";
import {
  teamHubIdentityQueryKey,
  teamHubIdentityQueryOptions,
  tenantActorsQueryKey,
} from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubAccountProfile,
  TeamHubAccountProfileUpdate,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import { accountProfileQueryKey } from "./account-profile-queries";
import { accountSettingsMessages } from "./account-settings.messages";
import background from "./profile-background.png";
import { prepareProfileImage } from "./profile-image";

const DEFAULT_DISPLAY_NAMES = new Set(["owner", "admin"]);
const DEFAULT_LOGIN_EMAIL = "admin@gmail.com";

export function isDefaultDisplayName(name: string | null | undefined): boolean {
  return (
    typeof name === "string" &&
    DEFAULT_DISPLAY_NAMES.has(name.trim().toLowerCase())
  );
}

export function isDefaultLoginEmail(email: string | null | undefined): boolean {
  return (
    typeof email === "string" &&
    email.trim().toLowerCase() === DEFAULT_LOGIN_EMAIL
  );
}

function DefaultTag({ label }: { label: string }) {
  return (
    <span className="inline-flex h-[19px] shrink-0 items-center rounded border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-1.5 text-[11px] font-[470] leading-none text-[var(--app-status-warning-text)]">
      {label}
    </span>
  );
}

export function AccountProfileHero({
  account,
  client,
  hideCredentials = false,
  onChangeAccountClick,
  onChangePasswordClick,
  onEditNameClick,
  tenantId,
}: {
  account: TeamHubAccountProfile;
  client: TeamHubClient;
  hideCredentials?: boolean;
  onChangeAccountClick: () => void;
  onChangePasswordClick: () => void;
  onEditNameClick: () => void;
  tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  // The Actor ID seeds the initials tint, so this avatar matches the rail's.
  const identityActors = useQuery(teamHubIdentityQueryOptions(client)).data
    ?.actors;
  const actorId = Array.isArray(identityActors)
    ? identityActors.find((actor) => actor.tenant_id === tenantId)?.id
    : undefined;
  const avatarInput = useRef<HTMLInputElement>(null);
  const backgroundInput = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const [processing, setProcessing] = useState(false);
  const [imageError, setImageError] = useState("");
  const [copiedEmail, setCopiedEmail] = useState(false);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const update = useMutation({
    mutationFn: (input: TeamHubAccountProfileUpdate) =>
      teamHubData(
        client.api.PATCH("/v0/tenants/{tenantId}/account-profile", {
          params: { path: { tenantId } },
          body: input,
        }),
      ),
    onSuccess: async (next) => {
      queryClient.setQueryData(accountProfileQueryKey(tenantId), next);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: teamHubIdentityQueryKey }),
        queryClient.invalidateQueries({
          queryKey: tenantActorsQueryKey(tenantId),
        }),
      ]);
    },
  });

  const busy = processing || update.isPending;

  async function upload(file: File | undefined, avatar: boolean) {
    if (!file) return;
    setImageError("");
    update.reset();
    setProcessing(true);
    try {
      const image = await prepareProfileImage(file, avatar);
      await update.mutateAsync(
        avatar ? { avatar_image: image } : { background_image: image },
      );
    } catch (error) {
      setImageError(
        error instanceof Error
          ? error.message
          : translate(accountSettingsMessages.imageUploadFailed),
      );
    } finally {
      setProcessing(false);
    }
  }

  const accountName = typeof account?.name === "string" ? account.name : "";
  const accountEmail = typeof account?.email === "string" ? account.email : "";

  async function copyEmail() {
    if (!accountEmail) return;
    try {
      await writeClipboardText(accountEmail);
    } catch {
      return;
    }
    setCopiedEmail(true);
    if (copyTimerRef.current !== undefined) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedEmail(false);
    }, 1800);
  }

  const showDefaultNameTag = isDefaultDisplayName(accountName);
  const showDefaultEmailTag = isDefaultLoginEmail(accountEmail);

  return (
    <section
      aria-label={t(accountSettingsMessages.profileAppearance)}
      className="overflow-hidden rounded-2xl border border-border bg-card shadow-[0_1px_2px_rgba(26,25,23,0.03),0_0_0_1px_rgba(26,25,23,0.015)]"
    >
      {/* Top cover band */}
      <div className="relative h-28 overflow-hidden border-b border-foreground/5 bg-muted">
        <img
          alt=""
          className="absolute inset-0 size-full object-cover"
          src={account.background_image || background}
        />
        <div className="absolute right-3.5 top-3">
          <Button
            className="!border-border/80 !bg-card/95 !text-foreground shadow-md backdrop-blur-md hover:!bg-card"
            disabled={busy}
            onClick={() => backgroundInput.current?.click()}
            size="compact"
          >
            <Icon icon={Camera01Icon} size={14} />
            {t(accountSettingsMessages.changeCover)}
          </Button>
        </div>
      </div>

      {/* Identity header: overlapping avatar + display name + modal edit button */}
      <div className="flex flex-col items-stretch gap-3 bg-card px-4 pb-5 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between sm:gap-4 sm:px-6 sm:pb-[22px]">
        <div className="flex min-w-0 flex-1 items-end gap-3.5 sm:gap-4">
          <div className="relative -mt-8 shrink-0 rounded-[17px] bg-card p-1 shadow-[0_1px_4px_rgba(26,25,23,0.07),0_0_0_1px_rgba(26,25,23,0.04)]">
            <AvatarEditButton
              disabled={busy}
              label={t(accountSettingsMessages.uploadProfilePhoto)}
              onClick={() => avatarInput.current?.click()}
            >
              {account.avatar_image ? (
                <img
                  alt={t(commonMessages.avatar, { name: accountName })}
                  className="size-16 rounded-[20%] object-cover"
                  src={account.avatar_image}
                />
              ) : (
                <ActorAvatar
                  actorId={actorId}
                  kind="human"
                  name={accountName}
                  showTitle={false}
                  size="lg"
                />
              )}
            </AvatarEditButton>
          </div>

          <div className="min-w-0 flex-1 pt-3 pb-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2
                className="min-w-0 max-w-full truncate text-xl font-[580] leading-[26px] tracking-[-0.02em] text-foreground"
                title={accountName}
              >
                {accountName}
              </h2>
              {showDefaultNameTag ? (
                <DefaultTag label={t(accountSettingsMessages.defaultTag)} />
              ) : null}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 justify-end sm:pb-1">
          <Button disabled={busy} onClick={onEditNameClick}>
            {t(accountSettingsMessages.editName)}
          </Button>
        </div>
      </div>

      {processing || imageError || update.error ? (
        <div className="bg-card px-4 pb-3 sm:px-6">
          {processing ? (
            <p className="text-xs text-muted-foreground" role="status">
              {t(accountSettingsMessages.savingProfile)}
            </p>
          ) : null}
          {imageError || update.error ? (
            <p
              className="text-sm text-(--app-status-danger-text) [overflow-wrap:anywhere]"
              role="alert"
            >
              {imageError || update.error?.message}
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Lower credential plate inside the same unified User Card (remote / web only) */}
      {!hideCredentials ? (
        <div className="border-t border-border bg-muted/35">
          <div
            className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-4 sm:px-6"
            data-account-credential-row="sign-in"
          >
            <div className="flex min-w-0 flex-1 items-center gap-3 sm:min-w-[220px] sm:gap-4">
              <span className="w-[72px] shrink-0 text-[13px] font-[470] text-muted-foreground">
                {t(accountSettingsMessages.loginAccount)}
              </span>
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <span
                  className="min-w-0 max-w-full truncate font-mono text-[13.5px] font-[470] tracking-[-0.01em] text-foreground"
                  title={accountEmail}
                >
                  {accountEmail}
                </span>
                {showDefaultEmailTag ? (
                  <DefaultTag label={t(accountSettingsMessages.defaultTag)} />
                ) : null}
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
              {accountEmail ? (
                <Button
                  aria-label={t(accountSettingsMessages.copySignInAccount)}
                  onClick={() => void copyEmail()}
                  tone="ghost"
                >
                  <Icon
                    className={copiedEmail ? "text-app-success" : undefined}
                    icon={copiedEmail ? Tick02Icon : Copy01Icon}
                    size={14}
                  />
                  <span>
                    {copiedEmail
                      ? t(commonMessages.copied)
                      : t(commonMessages.copy)}
                  </span>
                </Button>
              ) : null}
              <Button className="bg-card" onClick={onChangeAccountClick}>
                {t(accountSettingsMessages.changeAccount)}
              </Button>
            </div>
          </div>

          <div
            className="flex flex-col gap-3 border-t border-border px-4 py-3.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-4 sm:px-6"
            data-account-credential-row="password"
          >
            <div className="flex min-w-0 flex-1 items-center gap-3 sm:min-w-[220px] sm:gap-4">
              <span className="w-[72px] shrink-0 text-[13px] font-[470] text-muted-foreground">
                {t(accountSettingsMessages.password)}
              </span>
              <span
                aria-hidden="true"
                className="min-w-0 truncate select-none font-mono text-[13px] tracking-[0.14em] text-muted-foreground"
              >
                ••••••••••••
              </span>
            </div>
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
              <Button className="bg-card" onClick={onChangePasswordClick}>
                {t(accountSettingsMessages.changePassword)}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      <input
        accept="image/jpeg,image/png,image/webp"
        aria-hidden="true"
        aria-label={t(accountSettingsMessages.profilePhotoFile)}
        className="sr-only"
        onChange={(event) => {
          void upload(event.target.files?.[0], true);
          event.target.value = "";
        }}
        ref={avatarInput}
        tabIndex={-1}
        type="file"
      />
      <input
        accept="image/jpeg,image/png,image/webp"
        aria-hidden="true"
        aria-label={t(accountSettingsMessages.profileCoverFile)}
        className="sr-only"
        onChange={(event) => {
          void upload(event.target.files?.[0], false);
          event.target.value = "";
        }}
        ref={backgroundInput}
        tabIndex={-1}
        type="file"
      />
    </section>
  );
}
