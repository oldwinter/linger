import {
  Camera01Icon,
  Copy01Icon,
  PencilEdit02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  inlineNameButtonClassName,
  inlineNameInputClassName,
} from "@/components/ui/inline-name";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { AvatarEditButton } from "@/features/rooms/members/avatar-edit-button";
import {
  teamHubIdentityQueryKey,
  teamHubIdentityQueryOptions,
  tenantActorsQueryKey,
} from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { teamHubErrorMessages } from "@/features/teamhub/teamhub-error.messages";
import type {
  TeamHubAccountProfile,
  TeamHubAccountProfileUpdate,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import { accountProfileQueryKey } from "./account-profile-queries";
import { accountSettingsMessages } from "./account-settings.messages";
import { prepareProfileImage } from "./profile-image";
import { SettingRow, settingsSurfaceClassName } from "./settings-ui";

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

export function AccountProfileHero({
  account,
  client,
  hideCredentials = false,
  onChangeAccountClick,
  onChangePasswordClick,
  tenantId,
}: {
  account: TeamHubAccountProfile | null | undefined;
  client: TeamHubClient;
  hideCredentials?: boolean;
  onChangeAccountClick: () => void;
  onChangePasswordClick: () => void;
  tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  // The Actor ID seeds the initials tint, so this avatar matches the rail's.
  const identityActors = useQuery(teamHubIdentityQueryOptions(client)).data
    ?.actors;
  const actorId = Array.isArray(identityActors)
    ? identityActors.find((actor) => actor?.tenant_id === tenantId)?.id
    : undefined;
  const avatarInput = useRef<HTMLInputElement>(null);
  const backgroundInput = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const updateInFlightRef = useRef(false);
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
      if (next && typeof next === "object" && !Array.isArray(next)) {
        queryClient.setQueryData(accountProfileQueryKey(tenantId), next);
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: teamHubIdentityQueryKey }),
        queryClient.invalidateQueries({
          queryKey: tenantActorsQueryKey(tenantId),
        }),
      ]);
    },
    onSettled: () => {
      updateInFlightRef.current = false;
    },
  });

  const safeAccount =
    account && typeof account === "object" && !Array.isArray(account)
      ? account
      : null;
  const accountName =
    typeof safeAccount?.name === "string" ? safeAccount.name : "";
  const accountEmail =
    typeof safeAccount?.email === "string" ? safeAccount.email : "";
  const accountAvatarImage =
    typeof safeAccount?.avatar_image === "string"
      ? safeAccount.avatar_image
      : "";
  const busy = processing || update.isPending;
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(accountName);
  const composingRef = useRef(false);
  const editHintId = useId();

  function startEditing() {
    if (busy || updateInFlightRef.current) return;
    setName(accountName);
    setEditing(true);
    update.reset();
  }

  function saveName() {
    if (updateInFlightRef.current || update.isPending) return;
    const next = name.trim();
    if (!next || next === accountName) {
      setName(accountName);
      setEditing(false);
      return;
    }
    updateInFlightRef.current = true;
    update.mutate({ name: next }, { onSuccess: () => setEditing(false) });
  }

  async function upload(file: File | undefined, avatar: boolean) {
    if (!file || updateInFlightRef.current || busy) return;
    updateInFlightRef.current = true;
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
        formatSafeUiError(
          error,
          translate(accountSettingsMessages.imageUploadFailed),
        ),
      );
    } finally {
      updateInFlightRef.current = false;
      setProcessing(false);
    }
  }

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

  return (
    <section
      aria-label={t(accountSettingsMessages.profileAppearance)}
      className={cn(settingsSurfaceClassName, "overflow-hidden")}
      data-testid="account-profile-hero"
    >
      {/* Compact Linear/Apple-style identity header row (keeps Appearance & Language above the fold) */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-card px-4 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <div className="relative shrink-0">
            <AvatarEditButton
              disabled={busy}
              label={t(accountSettingsMessages.uploadProfilePhoto)}
              onClick={() => avatarInput.current?.click()}
            >
              {accountAvatarImage ? (
                <img
                  alt={t(commonMessages.avatar, { name: accountName })}
                  className="size-11 rounded-[22%] object-cover"
                  src={accountAvatarImage}
                />
              ) : (
                <ActorAvatar
                  actorId={actorId}
                  kind="human"
                  name={accountName}
                  showTitle={false}
                  size="md"
                />
              )}
            </AvatarEditButton>
          </div>

          <div className="min-w-0 flex-1">
            {/* Edited in place as an Agent's name is: Enter or leaving the
                field saves, Escape cancels. */}
            {editing ? (
              <input
                // eslint-disable-next-line jsx-a11y/no-autofocus -- the field replaces the name the person just opened
                autoFocus
                aria-label={t(accountSettingsMessages.profileDisplayName)}
                className={`-ml-2 text-base font-semibold text-foreground ${inlineNameInputClassName}`}
                disabled={busy}
                maxLength={120}
                onBlur={saveName}
                onChange={(event) => setName(event.target.value)}
                onCompositionEnd={() => {
                  composingRef.current = false;
                }}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onFocus={(event) => event.currentTarget.select()}
                onKeyDown={(event) => {
                  if (composingRef.current || isImeComposition(event)) return;
                  if (event.key === "Enter") event.currentTarget.blur();
                  if (event.key === "Escape") {
                    setName(accountName);
                    setEditing(false);
                  }
                }}
                value={name}
              />
            ) : (
              <div className="flex min-w-0 items-center gap-1.5">
                <h2 className="-ml-2 min-w-0 max-w-full text-base font-semibold text-foreground">
                  <button
                    aria-describedby={editHintId}
                    className={`text-left ${inlineNameButtonClassName}`}
                    disabled={busy}
                    // A mouse opens the field on double-click so a stray click
                    // never does; keyboard activation reports no click count.
                    onClick={(event) => {
                      if (event.detail === 0) startEditing();
                    }}
                    onDoubleClick={startEditing}
                    title={accountName}
                    type="button"
                  >
                    {accountName}
                  </button>
                  <span hidden id={editHintId}>
                    {t(accountSettingsMessages.editName)}
                  </span>
                </h2>
                <Button
                  aria-label={t(accountSettingsMessages.editName)}
                  className="min-h-8 min-w-8 shrink-0 text-muted-foreground hover:text-foreground"
                  data-testid="account-profile-edit-name-button"
                  disabled={busy}
                  onClick={startEditing}
                  size="compact"
                  title={t(accountSettingsMessages.editName)}
                  tone="ghost"
                  type="button"
                >
                  <Icon icon={PencilEdit02Icon} size={14} />
                  <span className="text-xs">{t(commonMessages.edit)}</span>
                </Button>
              </div>
            )}
          </div>
        </div>

        <Button
          className="shrink-0 text-muted-foreground hover:text-foreground"
          disabled={busy}
          onClick={() => backgroundInput.current?.click()}
          size="compact"
          tone="ghost"
          type="button"
        >
          <Icon icon={Camera01Icon} size={14} />
          <span>{t(accountSettingsMessages.changeCover)}</span>
        </Button>
      </div>

      {processing || imageError || update.error ? (
        <div className="bg-card px-4 pb-3">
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
              {imageError ||
                formatSafeUiError(
                  update.error,
                  t(teamHubErrorMessages.internal),
                )}
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Lower credential plate inside the same unified User Card (remote / web only) */}
      {!hideCredentials ? (
        <div className="divide-inset before:mx-4 before:block before:h-px before:bg-border/60">
          <SettingRow
            controlLayout="stacked"
            description={accountEmail}
            label={t(accountSettingsMessages.loginAccount)}
          >
            {accountEmail ? (
              <Button
                aria-label={t(accountSettingsMessages.copySignInAccount)}
                onClick={() => void copyEmail()}
                size="compact"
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
            <Button onClick={onChangeAccountClick} size="compact" tone="subtle">
              {t(accountSettingsMessages.changeAccount)}
            </Button>
          </SettingRow>
          <SettingRow
            controlLayout="stacked"
            label={t(accountSettingsMessages.password)}
          >
            <Button
              onClick={onChangePasswordClick}
              size="compact"
              tone="subtle"
            >
              {t(accountSettingsMessages.changePassword)}
            </Button>
          </SettingRow>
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
