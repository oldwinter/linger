import {
  BookOpen02Icon,
  Cancel01Icon,
  LinkSquare02Icon,
  Moon02Icon,
  Search01Icon,
  Shield01Icon,
  SparklesIcon,
  Sun03Icon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router";

import { setThemePreference, useTheme } from "@/app/theme";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { wikiMessages } from "@/features/wiki/wiki.messages";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";

import { sharedWikiGardenMessages as m } from "./shared-wiki-garden.messages";
import { SharedWikiGardenMarkdown } from "./shared-wiki-garden-markdown";

type ReadSharedWikiGardenResponse =
  components["schemas"]["ReadSharedWikiGardenResponse"];
type AskSharedWikiGardenResponse =
  components["schemas"]["AskSharedWikiGardenResponse"];
type AskHistoryMessage =
  components["schemas"]["SharedWikiGardenAskHistoryMessage"];

const GARDEN_TOKEN_PATTERN = /^garden_share_[A-Za-z0-9_-]{43}$/u;

const GARDEN_COLLECTION_MESSAGES: ReadonlyMap<
  string,
  Message<string>
> = new Map<string, Message<string>>([
  ["adrs", wikiMessages.adrs],
  ["clients", wikiMessages.companies],
  ["companies", wikiMessages.companies],
  ["contacts", wikiMessages.people],
  ["ideas", wikiMessages.ideas],
  ["people", wikiMessages.people],
  ["projects", wikiMessages.projects],
  ["runbooks", wikiMessages.runbooks],
  ["topics", wikiMessages.topics],
]);

function formatGardenCollectionLabel(collection: string, t: Translate): string {
  const trimmed = collection.trim();
  if (!trimmed) return "";
  const normalized = trimmed.toLowerCase();
  const known = GARDEN_COLLECTION_MESSAGES.get(normalized);
  if (known) return t(known);
  if (/^[a-z0-9_-]+$/iu.test(trimmed)) {
    return trimmed
      .replace(/[-_]+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim()
      .replace(/\b\w/gu, (char) => char.toUpperCase());
  }
  return trimmed;
}

const ANONYMOUS_FETCH_OPTIONS = {
  cache: "no-store",
  credentials: "omit",
  redirect: "error",
  referrerPolicy: "no-referrer",
} as const;

interface GuideExchange {
  readonly id: string;
  readonly question: string;
  readonly response: AskSharedWikiGardenResponse;
}

async function readSharedGarden(
  client: Pick<TeamHubClient, "api">,
  token: string,
  pageSlug: string | undefined,
  signal?: AbortSignal,
): Promise<ReadSharedWikiGardenResponse> {
  const result = await client.api.POST("/v0/shared-wiki-garden/read", {
    body: pageSlug ? { token, page_slug: pageSlug } : { token },
    signal,
    ...ANONYMOUS_FETCH_OPTIONS,
  });
  if (!result.data) {
    throw new Error("Public Garden snapshot read returned no payload.");
  }
  return result.data;
}

async function askSharedGarden(
  client: Pick<TeamHubClient, "api">,
  token: string,
  question: string,
  history: readonly AskHistoryMessage[],
): Promise<AskSharedWikiGardenResponse> {
  const result = await client.api.POST("/v0/shared-wiki-garden/ask", {
    body: {
      token,
      question,
      history: history.length > 0 ? [...history] : undefined,
    },
    ...ANONYMOUS_FETCH_OPTIONS,
  });
  return result.data as AskSharedWikiGardenResponse;
}

/**
 * Unauthenticated, lazy-loaded Public Garden snapshot viewer (`/s/garden/:token`).
 * Passes the opaque share token strictly inside POST JSON bodies with no cookies
 * and no referrer leakage.
 */
export function SharedWikiGardenPage() {
  const params = useParams();
  const token = (params.token ?? "").trim();
  return <SharedGardenSurface key={token} token={token} />;
}

function SharedGardenSurface({ token }: { token: string }) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const theme = useTheme();
  const validToken = GARDEN_TOKEN_PATTERN.test(token);

  const [selectedSlug, setSelectedSlug] = useState<string | undefined>(
    undefined,
  );
  const [lastLoadedData, setLastLoadedData] =
    useState<ReadSharedWikiGardenResponse | null>(null);
  const [filterText, setFilterText] = useState("");
  const [guideOpen, setGuideOpen] = useState(false);
  const [questionInput, setQuestionInput] = useState("");
  const [exchanges, setExchanges] = useState<readonly GuideExchange[]>([]);
  const [guideError, setGuideError] = useState<string | null>(null);
  const guideSectionRef = useRef<HTMLElement | null>(null);
  const guideInputRef = useRef<HTMLInputElement | null>(null);
  const articleTopRef = useRef<HTMLElement | null>(null);
  const askPendingRef = useRef(false);

  const prefersReducedMotion = () =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const selectPageSlug = (nextSlug: string) => {
    setSelectedSlug(nextSlug);
    const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
    if (typeof articleTopRef.current?.scrollIntoView === "function") {
      articleTopRef.current.scrollIntoView({ behavior, block: "start" });
    } else if (
      typeof window !== "undefined" &&
      typeof window.scrollTo === "function"
    ) {
      window.scrollTo({ top: 0, behavior });
    }
  };

  useEffect(() => {
    if (!guideOpen) return;
    const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
    if (typeof guideSectionRef.current?.scrollIntoView === "function") {
      guideSectionRef.current.scrollIntoView({ behavior, block: "start" });
    }
    guideInputRef.current?.focus({ preventScroll: true });
  }, [guideOpen]);

  const gardenQuery = useQuery<ReadSharedWikiGardenResponse>({
    enabled: validToken,
    gcTime: 0,
    placeholderData: (previous) => previous,
    queryFn: async ({ signal }) => {
      const response = await readSharedGarden(
        client,
        token,
        selectedSlug,
        signal,
      );
      if (response?.snapshot) {
        setLastLoadedData(response);
      }
      return response;
    },
    queryKey: ["shared-wiki-garden", token, selectedSlug ?? ""],
    retry: false,
    staleTime: 0,
  });

  const data = gardenQuery.data ?? lastLoadedData ?? undefined;
  const snapshot = data?.snapshot;
  const pageSwitchError = gardenQuery.isError && Boolean(snapshot);
  const pages = useMemo(
    () =>
      Array.isArray(data?.pages)
        ? data.pages.filter((p): p is NonNullable<typeof p> =>
            Boolean(p && typeof p.slug === "string"),
          )
        : [],
    [data?.pages],
  );
  const activePage = data?.active_page ?? null;

  const approvedSlugs = useMemo(
    () => new Set(pages.map((p) => p.slug)),
    [pages],
  );

  const filteredPages = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return pages;
    return pages.filter((p) => {
      const rawCollection =
        typeof p.collection === "string" ? p.collection : "";
      const localizedCollection = rawCollection
        ? formatGardenCollectionLabel(rawCollection, t)
        : "";
      return (
        (typeof p.title === "string" ? p.title : "")
          .toLowerCase()
          .includes(q) ||
        rawCollection.toLowerCase().includes(q) ||
        localizedCollection.toLowerCase().includes(q) ||
        (typeof p.excerpt === "string" ? p.excerpt : "")
          .toLowerCase()
          .includes(q) ||
        p.slug.toLowerCase().includes(q)
      );
    });
  }, [filterText, pages, t]);

  const askMutation = useMutation({
    mutationFn: async (question: string) => {
      const history: AskHistoryMessage[] = exchanges
        .filter(
          (item) =>
            item.response?.mode !== "out_of_scope" &&
            typeof item.question === "string" &&
            item.question.trim().length > 0 &&
            typeof item.response?.answer === "string" &&
            item.response.answer.trim().length > 0,
        )
        .slice(-3)
        .flatMap((item) => [
          { role: "user" as const, content: item.question.trim() },
          { role: "assistant" as const, content: item.response.answer.trim() },
        ]);
      return await askSharedGarden(client, token, question, history);
    },
    onError: (error) => {
      if (error instanceof TeamHubError) {
        if (error.status === 429) {
          setGuideError(t(m.guideErrorRateLimited));
          return;
        }
        if (error.status === 403) {
          setGuideError(t(m.guideErrorDisabled));
          return;
        }
      }
      setGuideError(t(m.guideErrorGeneric));
    },
    onSettled: () => {
      askPendingRef.current = false;
    },
    onSuccess: (response, question) => {
      setGuideError(null);
      setQuestionInput("");
      setExchanges((prev) => [
        ...prev,
        {
          id: `${Date.now()}-${prev.length}`,
          question,
          response,
        },
      ]);
    },
  });

  const submitQuestion = (rawQuestion: string) => {
    const trimmed = rawQuestion.trim();
    if (!trimmed || askPendingRef.current || askMutation.isPending) return;
    askPendingRef.current = true;
    setGuideError(null);
    askMutation.mutate(trimmed);
  };

  const handleSubmitQuestion = () => {
    submitQuestion(questionInput);
  };

  const starterPrompts = useMemo(() => {
    if (pages.length === 0) return [];
    const prompts: string[] = [t(m.guideStarterOverview)];
    const orderedPages = activePage
      ? [
          ...pages.filter((p) => p.slug === activePage.slug),
          ...pages.filter((p) => p.slug !== activePage.slug),
        ]
      : pages;
    const seenTitles = new Set<string>();
    for (const page of orderedPages) {
      const title = typeof page.title === "string" ? page.title.trim() : "";
      if (!title || seenTitles.has(title)) continue;
      seenTitles.add(title);
      prompts.push(t(m.guideStarterSummarizePage, { title }));
      if (prompts.length >= 3) break;
    }
    return prompts;
  }, [activePage, pages, t]);

  const toggleTheme = () => {
    setThemePreference(theme.resolved === "dark" ? "light" : "dark");
  };

  const isDark = theme.resolved === "dark";

  return (
    <div className="min-h-dvh bg-app-canvas text-app-body">
      <div
        className="border-b border-app-border bg-app-surface-soft px-4 py-2.5 sm:px-6"
        role="region"
        aria-label={t(m.boundaryBadge)}
      >
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-app-border bg-app-surface px-2.5 py-0.5 font-medium text-app-ink">
              <Icon icon={Shield01Icon} size={13} />
              <span>{t(m.boundaryBadge)}</span>
            </span>
            <span className="text-app-muted">{t(m.boundaryHint)}</span>
          </div>
          <div className="flex items-center gap-2">
            {snapshot?.guide_enabled ? (
              <Button
                aria-expanded={guideOpen}
                className="h-auto min-h-11 sm:min-h-8"
                data-voice-close={guideOpen ? "" : undefined}
                onClick={() => setGuideOpen((open) => !open)}
                size="compact"
                tone={guideOpen ? "primary" : "secondary"}
              >
                <Icon icon={SparklesIcon} size={14} />
                <span>
                  {guideOpen ? t(m.guideToggleClose) : t(m.guideToggleOpen)}
                </span>
              </Button>
            ) : null}
            <Button
              aria-label={isDark ? t(m.themeToggleLight) : t(m.themeToggleDark)}
              className="h-auto min-h-11 min-w-11 sm:min-h-8 sm:min-w-8"
              onClick={toggleTheme}
              size="compact"
              tone="ghost"
            >
              <Icon icon={isDark ? Sun03Icon : Moon02Icon} size={14} />
              <span className="hidden sm:inline">
                {isDark ? t(m.themeToggleLight) : t(m.themeToggleDark)}
              </span>
            </Button>
          </div>
        </div>
      </div>

      {!validToken || (gardenQuery.isError && !snapshot) ? (
        <main className="mx-auto max-w-xl px-6 py-16 text-center">
          <h1 className="text-lg font-semibold text-app-ink">
            {t(m.unavailableTitle)}
          </h1>
          <p className="mt-2 text-sm text-app-muted" role="alert">
            {t(m.unavailableBody)}
          </p>
          {validToken && gardenQuery.isError ? (
            <div className="mt-5 flex justify-center">
              <Button
                loading={gardenQuery.isFetching}
                onClick={() => void gardenQuery.refetch()}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.retry)}
              </Button>
            </div>
          ) : null}
        </main>
      ) : gardenQuery.isPending && !snapshot ? (
        <main className="mx-auto flex max-w-xl items-center justify-center gap-2 px-6 py-20 text-sm text-app-muted">
          <Spinner size={16} />
          <span role="status">{t(m.loading)}</span>
        </main>
      ) : snapshot ? (
        <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
          <header className="mb-6 border-b border-app-border pb-4">
            <h1 className="text-2xl font-semibold tracking-tight text-app-ink">
              {snapshot.title || t(m.defaultTitle)}
            </h1>
            {snapshot.description ? (
              <p className="mt-1.5 text-sm text-app-muted">
                {snapshot.description}
              </p>
            ) : null}
            <p className="mt-2 text-xs text-app-muted tabular-nums">
              {t(m.pageCount, { count: snapshot.page_count })} &middot;{" "}
              {t(m.snapshotCreatedAt, {
                date: formatDateTime(
                  snapshot.created_at,
                  undefined,
                  formatLocale(),
                ),
              })}
            </p>
          </header>

          {pages.length === 0 ? (
            <p className="text-sm text-app-muted">{t(m.emptySnapshot)}</p>
          ) : (
            <div
              className={
                guideOpen && snapshot.guide_enabled
                  ? "grid grid-cols-1 gap-6 lg:grid-cols-[240px_minmax(0,1fr)_320px]"
                  : "grid grid-cols-1 gap-6 lg:grid-cols-[240px_minmax(0,1fr)]"
              }
            >
              <aside
                aria-label={t(m.pagesHeading)}
                className="rounded-xl border border-app-border bg-app-surface-soft p-3 lg:self-start"
              >
                <label className="mb-3 flex min-h-11 items-center gap-2 rounded-lg border border-app-border bg-app-surface px-2.5 text-app-muted sm:min-h-9">
                  <Icon icon={Search01Icon} size={14} />
                  <input
                    aria-label={t(m.searchLabel)}
                    className="min-w-0 flex-1 bg-transparent text-xs text-app-ink outline-none placeholder:text-app-placeholder"
                    onChange={(event) => setFilterText(event.target.value)}
                    placeholder={t(m.searchPlaceholder)}
                    type="search"
                    value={filterText}
                  />
                </label>

                {filteredPages.length === 0 ? (
                  <p className="px-2 py-4 text-xs text-app-muted">
                    {t(m.noMatchingPages)}
                  </p>
                ) : (
                  <ul className="space-y-1">
                    {filteredPages.map((page) => {
                      const isActive = activePage?.slug === page.slug;
                      return (
                        <li key={page.slug}>
                          <button
                            aria-current={isActive ? "page" : undefined}
                            className={
                              isActive
                                ? "flex min-h-11 w-full flex-col justify-center rounded-lg bg-app-surface px-2.5 py-2 text-left text-xs font-medium text-app-ink shadow-xs ring-1 ring-app-border sm:min-h-9"
                                : "flex min-h-11 w-full flex-col justify-center rounded-lg px-2.5 py-2 text-left text-xs text-app-muted transition-colors hover:bg-app-surface hover:text-app-ink sm:min-h-9"
                            }
                            onClick={() => selectPageSlug(page.slug)}
                            type="button"
                          >
                            <span className="truncate font-medium text-app-ink">
                              {(typeof page.title === "string" &&
                                page.title.trim()) ||
                                page.slug}
                            </span>
                            {(() => {
                              const collectionLabel =
                                typeof page.collection === "string"
                                  ? formatGardenCollectionLabel(
                                      page.collection,
                                      t,
                                    )
                                  : "";
                              return collectionLabel ? (
                                <span className="mt-0.5 truncate text-[11px] text-app-muted">
                                  {collectionLabel}
                                </span>
                              ) : null;
                            })()}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </aside>

              <main
                className="min-w-0 rounded-xl border border-app-border bg-card p-5 shadow-outline sm:p-7"
                ref={articleTopRef}
              >
                {pageSwitchError ? (
                  <div
                    className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2.5 text-xs text-[var(--app-status-danger-text)]"
                    role="alert"
                  >
                    <span>{t(m.pageLoadFailed)}</span>
                    <Button
                      loading={gardenQuery.isFetching}
                      onClick={() => void gardenQuery.refetch()}
                      size="compact"
                      tone="secondary"
                    >
                      {t(commonMessages.retry)}
                    </Button>
                  </div>
                ) : null}
                {activePage ? (
                  <article>
                    {(() => {
                      const activeCollectionLabel =
                        typeof activePage.collection === "string"
                          ? formatGardenCollectionLabel(
                              activePage.collection,
                              t,
                            )
                          : "";
                      return activeCollectionLabel ? (
                        <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-app-muted">
                          <span className="inline-flex items-center gap-1 rounded-md border border-app-border bg-app-surface-soft px-2 py-0.5 font-medium text-app-ink">
                            <Icon icon={BookOpen02Icon} size={12} />
                            <span>{activeCollectionLabel}</span>
                          </span>
                        </div>
                      ) : null;
                    })()}

                    <SharedWikiGardenMarkdown
                      approvedSlugs={approvedSlugs}
                      markdown={activePage.sanitized_markdown ?? ""}
                      onSelectSlug={selectPageSlug}
                    />

                    {Array.isArray(activePage.backlinks) &&
                    activePage.backlinks.some(
                      (bl) => bl && typeof bl.slug === "string",
                    ) ? (
                      <section
                        aria-label={t(m.backlinksHeading)}
                        className="mt-8 border-t border-app-border pt-4"
                      >
                        <h2 className="mb-2.5 text-xs font-semibold uppercase tracking-wide text-app-muted">
                          {t(m.backlinksHeading)}
                        </h2>
                        <div className="flex flex-wrap gap-2">
                          {activePage.backlinks
                            .filter((bl): bl is NonNullable<typeof bl> =>
                              Boolean(bl && typeof bl.slug === "string"),
                            )
                            .map((bl) => (
                              <button
                                className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-app-border bg-app-surface-soft px-3 py-1.5 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                                key={bl.slug}
                                onClick={() => selectPageSlug(bl.slug)}
                                type="button"
                              >
                                <Icon icon={LinkSquare02Icon} size={12} />
                                <span>
                                  {(typeof bl.title === "string" &&
                                    bl.title.trim()) ||
                                    bl.slug}
                                </span>
                              </button>
                            ))}
                        </div>
                      </section>
                    ) : null}
                  </article>
                ) : null}
              </main>

              {guideOpen && snapshot.guide_enabled ? (
                <section
                  aria-label={t(m.guideTitle)}
                  className="order-first flex flex-col gap-3 rounded-xl border border-app-border bg-app-surface-soft p-4 lg:order-none lg:self-start"
                  ref={guideSectionRef}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <Icon icon={SparklesIcon} size={15} />
                      <h2 className="text-sm font-semibold text-app-ink">
                        {t(m.guideTitle)}
                      </h2>
                    </div>
                    <button
                      aria-label={t(m.guideToggleClose)}
                      className="inline-flex size-11 items-center justify-center rounded-md text-app-muted hover:bg-app-surface hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:size-8"
                      data-voice-close
                      onClick={() => setGuideOpen(false)}
                      type="button"
                    >
                      <Icon icon={Cancel01Icon} size={14} />
                    </button>
                  </div>

                  <p className="rounded-lg border border-app-border bg-app-surface px-3 py-2 text-[11px] leading-relaxed text-app-muted">
                    {t(m.guideBoundaryNotice)}
                  </p>

                  {exchanges.length === 0 && starterPrompts.length > 0 ? (
                    <div
                      aria-label={t(m.guideStartersLabel)}
                      className="space-y-1.5"
                    >
                      <p className="text-[11px] font-medium text-app-muted">
                        {t(m.guideStartersLabel)}
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {starterPrompts.map((prompt) => (
                          <button
                            className="inline-flex min-h-11 items-center rounded-lg border border-app-border bg-app-surface px-3 py-1.5 text-left text-xs text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:min-h-9"
                            disabled={askMutation.isPending}
                            key={prompt}
                            onClick={() => submitQuestion(prompt)}
                            type="button"
                          >
                            {prompt}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  <div className="max-h-[48vh] space-y-3 overflow-y-auto pr-0.5">
                    {exchanges.map((item) => (
                      <div
                        className="space-y-2 rounded-lg border border-app-border bg-app-surface p-3 text-xs"
                        key={item.id}
                      >
                        <p className="font-medium text-app-ink">
                          {item.question}
                        </p>
                        <p className="whitespace-pre-wrap leading-relaxed text-app-body">
                          {item.response?.mode === "out_of_scope"
                            ? t(m.guideOutOfScopeAnswer)
                            : (item.response?.answer ?? "")}
                        </p>
                        {item.response?.mode === "extractive_fallback" ? (
                          <span className="inline-block rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-[10px] text-app-muted">
                            {t(m.guideModeFallbackBadge)}
                          </span>
                        ) : item.response?.mode === "out_of_scope" ? (
                          <span className="inline-block rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-[10px] text-app-muted">
                            {t(m.guideModeOutOfScopeBadge)}
                          </span>
                        ) : null}
                        {Array.isArray(item.response?.citations) &&
                        item.response.citations.some(
                          (cite) => cite && typeof cite.page_slug === "string",
                        ) ? (
                          <div className="border-t border-app-border/70 pt-2">
                            <p className="mb-1.5 text-[11px] font-medium text-app-muted">
                              {t(m.guideCitationsLabel)}
                            </p>
                            <div className="flex flex-wrap gap-1.5">
                              {item.response.citations
                                .filter(
                                  (cite): cite is NonNullable<typeof cite> =>
                                    Boolean(
                                      cite &&
                                      typeof cite.page_slug === "string",
                                    ),
                                )
                                .map((cite) => {
                                  const citeTitle =
                                    (typeof cite.title === "string" &&
                                      cite.title.trim()) ||
                                    cite.page_slug;
                                  return (
                                    <button
                                      aria-label={t(m.guideOpenCitation, {
                                        title: citeTitle,
                                      })}
                                      className="inline-flex min-h-11 items-center gap-1 rounded-md border border-app-border bg-app-surface-soft px-2.5 py-1 text-[11px] font-medium text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                                      key={cite.page_slug}
                                      onClick={() =>
                                        selectPageSlug(cite.page_slug)
                                      }
                                      title={cite.excerpt ?? ""}
                                      type="button"
                                    >
                                      <Icon icon={BookOpen02Icon} size={11} />
                                      <span>{citeTitle}</span>
                                    </button>
                                  );
                                })}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>

                  {guideError ? (
                    <p
                      className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
                      role="alert"
                    >
                      {guideError}
                    </p>
                  ) : null}

                  <div className="flex flex-col gap-2">
                    <input
                      aria-label={t(m.guideInputLabel)}
                      className="min-h-11 w-full rounded-lg border border-app-border bg-app-surface px-3 text-xs text-app-ink outline-none placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring sm:min-h-9"
                      disabled={askMutation.isPending}
                      maxLength={600}
                      onChange={(event) => setQuestionInput(event.target.value)}
                      onKeyDown={(event) => {
                        // Chinese IME composition dual-check prevents premature Enter submission.
                        if (
                          event.nativeEvent.isComposing ||
                          event.keyCode === 229
                        ) {
                          return;
                        }
                        if (event.key === "Enter") {
                          event.preventDefault();
                          handleSubmitQuestion();
                        }
                      }}
                      placeholder={t(m.guideInputPlaceholder)}
                      ref={guideInputRef}
                      type="text"
                      value={questionInput}
                    />
                    <Button
                      className="h-auto min-h-11 sm:min-h-8"
                      disabled={
                        askMutation.isPending || !questionInput.trim().length
                      }
                      onClick={handleSubmitQuestion}
                      size="compact"
                      tone="primary"
                    >
                      {askMutation.isPending
                        ? t(m.guideSending)
                        : t(m.guideSend)}
                    </Button>
                  </div>
                </section>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
