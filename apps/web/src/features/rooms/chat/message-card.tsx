import "@/app/room-chat-surface.css";
import { lazy, Suspense, useState, type ReactNode } from "react";

import { Link } from "react-router";
import { chatMessages } from "./chat.messages";
import { useT } from "@/i18n/use-translation";
import { CardBox } from "../cards/card-shell";
import { ActorAvatar } from "../members/actor-avatar";

const LazyProfileCardDelivery = lazy(async () => ({
  default: (await import("./profile-card-delivery")).ProfileCardDelivery,
}));

const DELIVERY_CARD_CLASS = "flex flex-col items-start";
const PROFILE_CARD_CLASS =
  "flex w-[var(--chat-card-width)] max-w-full flex-col gap-3 rounded-xl border border-app-border bg-app-surface p-4 shadow-[var(--chat-card-shadow)]";

/**
 * A Message an Agent sent with `teamhub message card`: its files as ordinary
 * file items, without the card's title. It delivers a finished
 * background Task's result or something the person must notice, and stays as
 * small as an ordinary reply. Its text body is shown only on a Personal
 * Profile delivery; the Agent says anything else in an ordinary reply.
 */
export interface ProfileCardInfo {
  actorId: string;
  wikiPath: string;
  subtitle?: string;
  tenantId: string;
  roomId: string;
  authorId: string;
}

export interface ProfileCardRenderedContent {
  readonly isOwnProfileDelivery: boolean;
  readonly body: ReactNode;
  readonly sources: ReactNode;
}

export interface MessageCardProps {
  children: ReactNode;
  /** The Message's file items, or nothing when it has none. */
  files?: ReactNode;
  profile?: ProfileCardInfo;
  profileChildren?: ReactNode;
  title: string;
  wide?: boolean;
}

export function MessageCard(props: MessageCardProps) {
  if (props.profile) {
    return <ProfileCardHost {...props} profile={props.profile} />;
  }
  return (
    <section
      aria-label={props.title}
      className={DELIVERY_CARD_CLASS}
      data-message-card
    >
      <MessageCardBody
        children={props.children}
        files={props.files}
        title={props.title}
      />
    </section>
  );
}

function ProfileCardHost(
  props: MessageCardProps & { readonly profile: ProfileCardInfo },
) {
  const [isOwnProfile, setIsOwnProfile] = useState(false);
  return (
    <section
      aria-label={props.title}
      className={isOwnProfile ? PROFILE_CARD_CLASS : DELIVERY_CARD_CLASS}
      data-message-card
    >
      <Suspense
        fallback={
          <MessageCardBody
            children={props.children}
            files={props.files}
            title={props.title}
          />
        }
      >
        <LazyProfileCardDelivery
          {...props}
          onOwnProfileChange={setIsOwnProfile}
        />
      </Suspense>
    </section>
  );
}

export function MessageCardBody({
  children,
  files,
  profile,
  title,
  wide,
  profileContent,
}: MessageCardProps & {
  profileContent?: ProfileCardRenderedContent;
}) {
  const t = useT();
  if (!profile) {
    // A delivery shows only its files, like any Message's files; the Agent
    // says what they are in its own words. A card without files, or a
    // profile card someone else reads, keeps its title and text as the
    // Agent's plain words.
    return (
      <>
        {children || !files ? (
          <h3 className="card-prompt [overflow-wrap:anywhere]">{title}</h3>
        ) : null}
        {children ? (
          <div className="card-prompt mt-1 min-w-0 text-app-body">
            {children}
          </div>
        ) : null}
        {files ? (
          <div className="flex w-full flex-col items-start gap-1.5">
            {files}
          </div>
        ) : null}
      </>
    );
  }
  return (
    <CardBox
      label={title}
      wide={wide || Boolean(profile)}
      className="flex flex-col gap-3"
    >
      <div className="flex items-center gap-3">
        <ActorAvatar
          actorId={profile.actorId}
          kind="human"
          name={title}
          size="card"
        />
        <div className="min-w-0">
          <p className="text-sm font-[580] text-app-ink">{title}</p>
          {profile.subtitle ? (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {profile.subtitle}
            </p>
          ) : null}
        </div>
      </div>
      <div className="min-w-0 text-app-body">{profileContent?.body}</div>
      {files ? (
        <div className="card-delivery-content flex min-w-0 flex-col gap-2">
          {files}
        </div>
      ) : null}
      <div className="flex items-center justify-between gap-3 pt-3">
        {profileContent?.sources ?? <span />}
        <Link
          className="inline-flex min-h-9 items-center justify-center rounded-full border border-app-border px-4 text-sm font-medium text-app-ink transition-colors hover:bg-app-surface-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
          to={profile.wikiPath}
        >
          {t(chatMessages.viewProfile)}
        </Link>
      </div>
    </CardBox>
  );
}
