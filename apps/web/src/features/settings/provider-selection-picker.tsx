import { Loading03Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { connectorMessages } from "@/features/apps/connectors.messages";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubPersonalProfileSourceSelection } from "@/features/teamhub/teamhub-types";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { isPlainObject, safeDialogError } from "./account-more-dialog-guards";
import { accountSettingsMessages } from "./account-settings.messages";

export const sourceCheckClassName =
  "size-4 shrink-0 cursor-pointer rounded-[4px] border-app-border-strong accent-[var(--app-action)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:cursor-not-allowed disabled:opacity-45";

export type SelectionPickerProvider =
  | "discord"
  | "github"
  | "google_calendar"
  | "notion"
  | "slack";

const PICKER_MAXIMUM: Record<SelectionPickerProvider, number> = {
  discord: 20,
  github: 5,
  google_calendar: 10,
  notion: 10,
  slack: 5,
};

const PICKER_TITLE: Record<SelectionPickerProvider, Message<string>> = {
  discord: accountSettingsMessages.pickerDiscord,
  github: accountSettingsMessages.pickerGitHub,
  google_calendar: accountSettingsMessages.pickerGoogleCalendar,
  notion: accountSettingsMessages.pickerNotion,
  slack: accountSettingsMessages.pickerSlack,
};

const PICKER_LOAD_MORE: Record<SelectionPickerProvider, Message<string>> = {
  discord: accountSettingsMessages.loadMoreChannels,
  github: accountSettingsMessages.loadMoreRepositories,
  google_calendar: accountSettingsMessages.loadMoreCalendars,
  notion: accountSettingsMessages.loadMorePages,
  slack: accountSettingsMessages.loadMoreChannels,
};

const DISCORD_CHANNEL_KINDS = new Set([
  "text",
  "announcement",
  "forum",
  "media",
]);

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function nextCursorFromPage(
  page: unknown,
  field: "next_cursor" | "next_page_token",
): string | undefined {
  return isPlainObject(page) ? nonEmptyString(page[field]) : undefined;
}

function dedupeSelections(
  items: TeamHubPersonalProfileSourceSelection[],
): TeamHubPersonalProfileSourceSelection[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.remote_id)) return false;
    seen.add(item.remote_id);
    return true;
  });
}

function extractPickerOptions(params: {
  calendarPages: readonly unknown[] | undefined;
  discordData: unknown;
  githubPages: readonly unknown[] | undefined;
  notionPages: readonly unknown[] | undefined;
  provider: SelectionPickerProvider;
  slackPages: readonly unknown[] | undefined;
}): TeamHubPersonalProfileSourceSelection[] {
  const {
    calendarPages,
    discordData,
    githubPages,
    notionPages,
    provider,
    slackPages,
  } = params;
  if (provider === "slack") {
    return dedupeSelections(
      (Array.isArray(slackPages) ? slackPages : []).flatMap((page) => {
        if (!isPlainObject(page) || !Array.isArray(page.conversations)) {
          return [];
        }
        return page.conversations.flatMap(
          (item): TeamHubPersonalProfileSourceSelection[] => {
            if (!isPlainObject(item)) return [];
            const id = nonEmptyString(item.id);
            if (!id) return [];
            const isPrivate = Boolean(item.is_private);
            const kind: TeamHubPersonalProfileSourceSelection["kind"] =
              item.kind === "private_channel" || item.kind === "public_channel"
                ? item.kind
                : isPrivate
                  ? "private_channel"
                  : "public_channel";
            return [
              {
                is_private: isPrivate,
                kind,
                name: nonEmptyString(item.name) ?? id,
                remote_id: id,
              },
            ];
          },
        );
      }),
    );
  }
  if (provider === "discord") {
    const channels =
      isPlainObject(discordData) && Array.isArray(discordData.channels)
        ? discordData.channels
        : [];
    return dedupeSelections(
      channels.flatMap((item): TeamHubPersonalProfileSourceSelection[] => {
        if (!isPlainObject(item)) return [];
        const id = nonEmptyString(item.id);
        if (!id) return [];
        const rawKind =
          typeof item.kind === "string" && DISCORD_CHANNEL_KINDS.has(item.kind)
            ? item.kind
            : "text";
        return [
          {
            is_private: false,
            kind: `${rawKind}_channel` as TeamHubPersonalProfileSourceSelection["kind"],
            name: nonEmptyString(item.name) ?? id,
            remote_id: id,
          },
        ];
      }),
    );
  }
  if (provider === "github") {
    return dedupeSelections(
      (Array.isArray(githubPages) ? githubPages : []).flatMap((page) => {
        if (!isPlainObject(page) || !Array.isArray(page.repositories)) {
          return [];
        }
        return page.repositories.flatMap(
          (item): TeamHubPersonalProfileSourceSelection[] => {
            if (!isPlainObject(item)) return [];
            const id = nonEmptyString(item.id);
            if (!id) return [];
            return [
              {
                is_private: false,
                kind: "github_repository",
                name: nonEmptyString(item.full_name) ?? id,
                remote_id: id,
              },
            ];
          },
        );
      }),
    );
  }
  if (provider === "notion") {
    return dedupeSelections(
      (Array.isArray(notionPages) ? notionPages : []).flatMap((page) => {
        if (!isPlainObject(page) || !Array.isArray(page.resources)) {
          return [];
        }
        return page.resources.flatMap(
          (item): TeamHubPersonalProfileSourceSelection[] => {
            if (!isPlainObject(item)) return [];
            const id = nonEmptyString(item.id);
            if (!id) return [];
            const kind: TeamHubPersonalProfileSourceSelection["kind"] =
              item.kind === "notion_database"
                ? "notion_database"
                : "notion_page";
            return [
              {
                is_private: false,
                kind,
                name: nonEmptyString(item.title) ?? id,
                remote_id: id,
              },
            ];
          },
        );
      }),
    );
  }
  return dedupeSelections(
    (Array.isArray(calendarPages) ? calendarPages : []).flatMap((page) => {
      if (!isPlainObject(page) || !Array.isArray(page.calendars)) {
        return [];
      }
      return page.calendars.flatMap(
        (item): TeamHubPersonalProfileSourceSelection[] => {
          if (!isPlainObject(item)) return [];
          const id = nonEmptyString(item.id);
          if (!id) return [];
          return [
            {
              is_private: false,
              kind: "google_calendar",
              name: nonEmptyString(item.summary) ?? id,
              remote_id: id,
            },
          ];
        },
      );
    }),
  );
}

export function ProviderSelectionPicker({
  client,
  connectionId,
  onChange,
  provider,
  selections,
}: {
  client: TeamHubClient;
  connectionId: string;
  onChange: (selections: TeamHubPersonalProfileSourceSelection[]) => void;
  provider: SelectionPickerProvider;
  selections: TeamHubPersonalProfileSourceSelection[];
}) {
  const t = useT();
  const safeSelections = Array.isArray(selections) ? selections : [];
  const slackQuery = useInfiniteQuery({
    enabled: provider === "slack",
    queryKey: ["teamhub", "profile-source-selections", "slack", connectionId],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.listSlackConversations(connectionId, {
        cursor: pageParam,
        limit: 100,
      }),
    getNextPageParam: (page) => nextCursorFromPage(page, "next_cursor"),
    retry: false,
  });
  const discordQuery = useQuery({
    enabled: provider === "discord",
    queryKey: ["teamhub", "profile-source-selections", "discord", connectionId],
    queryFn: () => client.listDiscordChannels(connectionId),
    retry: false,
  });
  const calendarQuery = useInfiniteQuery({
    enabled: provider === "google_calendar",
    queryKey: [
      "teamhub",
      "profile-source-selections",
      "calendar",
      connectionId,
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.listGoogleCalendars(connectionId, {
        limit: 100,
        pageToken: pageParam,
      }),
    getNextPageParam: (page) => nextCursorFromPage(page, "next_page_token"),
    retry: false,
  });
  const githubQuery = useInfiniteQuery({
    enabled: provider === "github",
    queryKey: ["teamhub", "profile-source-selections", "github", connectionId],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.listGitHubRepositories(connectionId, {
        cursor: pageParam,
        limit: 50,
      }),
    getNextPageParam: (page) => nextCursorFromPage(page, "next_cursor"),
    retry: false,
  });
  const notionQuery = useInfiniteQuery({
    enabled: provider === "notion",
    queryKey: ["teamhub", "profile-source-selections", "notion", connectionId],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.listNotionResources(connectionId, {
        cursor: pageParam,
        limit: 50,
      }),
    getNextPageParam: (page) => nextCursorFromPage(page, "next_cursor"),
    retry: false,
  });
  const options = extractPickerOptions({
    calendarPages: calendarQuery.data?.pages,
    discordData: discordQuery.data,
    githubPages: githubQuery.data?.pages,
    notionPages: notionQuery.data?.pages,
    provider,
    slackPages: slackQuery.data?.pages,
  });
  const maximum = PICKER_MAXIMUM[provider];
  const queryError =
    provider === "slack"
      ? slackQuery.error
      : provider === "discord"
        ? discordQuery.error
        : provider === "github"
          ? githubQuery.error
          : provider === "notion"
            ? notionQuery.error
            : calendarQuery.error;
  const queryPending =
    provider === "slack"
      ? slackQuery.isPending
      : provider === "discord"
        ? discordQuery.isPending
        : provider === "github"
          ? githubQuery.isPending
          : provider === "notion"
            ? notionQuery.isPending
            : calendarQuery.isPending;
  const hasNextPage =
    provider === "slack"
      ? slackQuery.hasNextPage
      : provider === "github"
        ? githubQuery.hasNextPage
        : provider === "google_calendar"
          ? calendarQuery.hasNextPage
          : provider === "notion"
            ? notionQuery.hasNextPage
            : false;
  const fetchingNextPage =
    provider === "slack"
      ? slackQuery.isFetchingNextPage
      : provider === "github"
        ? githubQuery.isFetchingNextPage
        : provider === "notion"
          ? notionQuery.isFetchingNextPage
          : calendarQuery.isFetchingNextPage;

  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold text-app-ink">
          {t(PICKER_TITLE[provider])}
        </h3>
        <span className="shrink-0 text-xs tabular-nums text-app-muted">
          {t(accountSettingsMessages.selectedOfMaximum, {
            selected: safeSelections.length,
            maximum,
          })}
        </span>
      </div>
      {provider === "github" ? (
        <p className="mt-1 text-xs leading-5 text-app-muted">
          {t(accountSettingsMessages.publicProfileIncluded)}
        </p>
      ) : null}
      {provider === "notion" && !queryPending && options.length === 0 ? (
        <p className="mt-1 text-xs leading-5 text-app-muted">
          {t(accountSettingsMessages.notionShareFirst)}
        </p>
      ) : null}
      <div className="workspace-scrollbar mt-2 grid max-h-64 gap-0.5 overflow-y-auto rounded-md border border-app-border p-1">
        {options.map((option) => {
          const selected = safeSelections.some(
            (item) => item.remote_id === option.remote_id,
          );
          return (
            <label
              className={`flex min-h-10 cursor-pointer items-center gap-2 rounded-sm px-2 text-sm transition-colors duration-150 motion-reduce:transition-none ${
                selected
                  ? "bg-app-selected text-app-ink"
                  : "text-app-body hover:bg-app-hover"
              } ${!selected && safeSelections.length >= maximum ? "cursor-not-allowed opacity-45" : ""}`}
              key={option.remote_id}
            >
              <input
                checked={selected}
                className={sourceCheckClassName}
                disabled={!selected && safeSelections.length >= maximum}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? [...safeSelections, option]
                      : safeSelections.filter(
                          (item) => item.remote_id !== option.remote_id,
                        ),
                  )
                }
                type="checkbox"
              />
              <span className="truncate">
                {["google_calendar", "github", "notion"].includes(provider)
                  ? ""
                  : "# "}
                {option.name}
              </span>
              {option.is_private ? (
                <span className="ml-auto text-xs text-app-muted">
                  {t(accountSettingsMessages.private)}
                </span>
              ) : null}
            </label>
          );
        })}
      </div>
      {queryError ? (
        <p
          className="mt-2 text-sm text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          role="alert"
        >
          {safeDialogError(
            queryError,
            t(connectorMessages.connectionActionFailed),
          )}
        </p>
      ) : null}
      {hasNextPage ? (
        <Button
          className="mt-3"
          disabled={fetchingNextPage}
          onClick={() => {
            void (provider === "slack"
              ? slackQuery.fetchNextPage()
              : provider === "github"
                ? githubQuery.fetchNextPage()
                : provider === "notion"
                  ? notionQuery.fetchNextPage()
                  : calendarQuery.fetchNextPage());
          }}
          size="compact"
        >
          {fetchingNextPage ? (
            <Icon
              icon={Loading03Icon}
              className="motion-safe:animate-spin"
              size={14}
            />
          ) : (
            <Icon icon={RefreshIcon} size={14} />
          )}
          {t(PICKER_LOAD_MORE[provider])}
        </Button>
      ) : null}
    </div>
  );
}
