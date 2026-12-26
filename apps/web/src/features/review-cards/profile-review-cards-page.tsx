import {
  ArrowUpRight01Icon,
  Brain02Icon,
  CheckmarkCircle02Icon,
  Edit02Icon,
  Flag01Icon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  Undo02Icon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate, useParams } from "react-router";

import { desktopPlatform } from "@/app/desktop-shell";
import { canHandleRovingKey } from "@/lib/roving-key";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { LibrarySubpageShell } from "@/features/library/library-subpage-shell";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { cn } from "@/lib/cn";
import { wikiDocumentPath } from "@/features/wiki/wiki-routes";

import {
  createReviewCard,
  dueReviewCards,
  hideReviewCard,
  loadReviewCardStore,
  markSourceChanged,
  rateReviewCard,
  readReviewSelection,
  saveReviewCardStore,
  toggleReviewCardPaused,
  undoLastRating,
  updateReviewCard,
  type ProfileReviewCard,
  type ProfileReviewCardStore,
  type ReviewCardKind,
  type ReviewRating,
  type ReviewCardSelection,
} from "./profile-review-cards";
import { profileReviewCardsMessages as m } from "./profile-review-cards.messages";

type ReviewTab = "due" | "all" | "paused";

const RATING_ORDER: readonly ReviewRating[] = ["again", "hard", "good", "easy"];

function formatDue(card: ProfileReviewCard, t: ReturnType<typeof useT>) {
  if (card.lastRating === "again") return t(m.dueInMinutes);
  const days = Math.max(0, Math.round(card.intervalDays));
  if (days === 0) return t(m.dueNow);
  return t(m.dueInDays, { count: days });
}

function cardTypeLabel(kind: ReviewCardKind, t: ReturnType<typeof useT>) {
  return kind === "cloze" ? t(m.cloze) : t(m.questionAnswer);
}

function ReviewCardEditor({
  initial,
  selection,
  onCancel,
  onSave,
  t,
}: {
  initial?: ProfileReviewCard;
  selection?: ReviewCardSelection;
  onCancel: () => void;
  onSave: (input: {
    kind: ReviewCardKind;
    prompt: string;
    answer: string;
    source: ReviewCardSelection;
  }) => void;
  t: ReturnType<typeof useT>;
}) {
  const [kind, setKind] = useState<ReviewCardKind>(initial?.kind ?? "qa");
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  const [answer, setAnswer] = useState(initial?.answer ?? "");
  const [sourceTitle, setSourceTitle] = useState(
    initial?.source.title ?? selection?.title ?? "",
  );
  const [sourcePassage, setSourcePassage] = useState(
    initial?.source.excerpt ?? selection?.excerpt ?? "",
  );
  const [sourceDocumentId] = useState(
    initial?.source.documentId ?? selection?.documentId ?? "local-selection",
  );
  const [sourceRevision] = useState(
    initial?.source.revision ?? selection?.revision ?? "local",
  );
  const source = {
    documentId: sourceDocumentId,
    title: sourceTitle,
    excerpt: sourcePassage,
    revision: sourceRevision,
  };
  const valid = prompt.trim() && answer.trim() && sourcePassage.trim();

  return (
    <section
      aria-label={initial ? t(m.editCard) : t(m.newCard)}
      className="rounded-2xl border border-primary/30 bg-primary/5 p-5 shadow-sm"
      data-testid="review-card-editor"
    >
      <div className="mb-5 flex items-start justify-between gap-3">
        <div>
          <p className="text-xs font-medium text-muted-foreground">
            {initial ? t(m.editCard) : t(m.newCard)}
          </p>
          <h2 className="mt-1 text-lg font-semibold text-foreground">
            {initial ? t(m.editCard) : t(m.createFromSelection)}
          </h2>
        </div>
        <Icon className="text-primary" icon={Brain02Icon} size={22} />
      </div>
      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <label className="flex flex-col gap-1.5 text-sm font-medium text-foreground">
          {t(m.cardType)}
          <Select
            aria-label={t(m.cardType)}
            className="h-10 w-full rounded-lg border border-border bg-card px-3 text-sm font-normal"
            onValueChange={(value) => setKind(value as ReviewCardKind)}
            value={kind}
          >
            <SelectItem value="qa">{t(m.questionAnswer)}</SelectItem>
            <SelectItem value="cloze">{t(m.cloze)}</SelectItem>
          </Select>
        </label>
        <label className="flex flex-col gap-1.5 text-sm font-medium text-foreground">
          {t(m.sourceTitle)}
          <input
            aria-label={t(m.sourceTitle)}
            className="h-10 rounded-lg border border-border bg-card px-3 text-sm font-normal"
            onChange={(event) => setSourceTitle(event.target.value)}
            placeholder={t(m.sourceTitlePlaceholder)}
            value={sourceTitle}
          />
        </label>
        <label className="flex flex-col gap-1.5 text-sm font-medium text-foreground md:col-span-2">
          {t(m.prompt)}
          <textarea
            aria-label={t(m.prompt)}
            className="min-h-24 rounded-lg border border-border bg-card px-3 py-2 text-sm font-normal leading-6"
            onChange={(event) => setPrompt(event.target.value)}
            placeholder={t(m.promptPlaceholder)}
            value={prompt}
          />
        </label>
        <label className="flex flex-col gap-1.5 text-sm font-medium text-foreground">
          {t(m.answer)}
          <textarea
            aria-label={t(m.answer)}
            className="min-h-24 rounded-lg border border-border bg-card px-3 py-2 text-sm font-normal leading-6"
            onChange={(event) => setAnswer(event.target.value)}
            placeholder={t(m.answerPlaceholder)}
            value={answer}
          />
        </label>
        <label className="flex flex-col gap-1.5 text-sm font-medium text-foreground">
          {t(m.sourcePassage)}
          <textarea
            aria-label={t(m.sourcePassage)}
            className="min-h-24 rounded-lg border border-border bg-card px-3 py-2 text-sm font-normal leading-6"
            onChange={(event) => setSourcePassage(event.target.value)}
            placeholder={t(m.sourcePassagePlaceholder)}
            value={sourcePassage}
          />
        </label>
      </div>
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <Button onClick={onCancel} size="compact" tone="ghost" type="button">
          {t(m.cancel)}
        </Button>
        <Button
          data-voice-risk="never"
          disabled={!valid}
          onClick={() =>
            onSave({
              kind,
              prompt,
              answer,
              source,
            })
          }
          size="compact"
          type="button"
        >
          <Icon icon={CheckmarkCircle02Icon} size={15} />
          {initial ? t(m.saveCard) : t(m.confirmCard)}
        </Button>
      </div>
    </section>
  );
}

function ReviewCardTile({
  card,
  revealed,
  onEdit,
  onHide,
  onLocate,
  onRate,
  onTogglePause,
  onReveal,
  t,
}: {
  card: ProfileReviewCard;
  revealed: boolean;
  onEdit: () => void;
  onHide: () => void;
  onLocate: () => void;
  onRate: (rating: ReviewRating) => void;
  onTogglePause: () => void;
  onReveal: () => void;
  t: ReturnType<typeof useT>;
}) {
  return (
    <article
      className={cn(
        "flex flex-col gap-4 rounded-2xl border bg-card p-5 shadow-sm transition-shadow hover:shadow-md",
        card.sourceChanged
          ? "border-(--app-status-warning-border)"
          : "border-border",
      )}
      data-card-id={card.id}
      data-testid={`review-card-${card.id}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="rounded-full bg-muted px-2 py-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            {cardTypeLabel(card.kind, t)}
          </span>
          {card.status === "paused" ? (
            <span className="rounded-full bg-muted px-2 py-1 text-[11px] font-medium text-muted-foreground">
              {t(m.paused)}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          <Button
            aria-label={t(m.editCard)}
            onClick={onEdit}
            size="icon"
            title={t(m.editCard)}
            tone="ghost"
            type="button"
          >
            <Icon icon={Edit02Icon} size={16} />
          </Button>
          <Button
            aria-label={card.status === "paused" ? t(m.resume) : t(m.pause)}
            data-voice-risk="never"
            onClick={onTogglePause}
            size="icon"
            title={card.status === "paused" ? t(m.resume) : t(m.pause)}
            tone="ghost"
            type="button"
          >
            <Icon
              icon={card.status === "paused" ? PlayIcon : PauseIcon}
              size={16}
            />
          </Button>
          <Button
            aria-label={t(m.hideCard)}
            data-voice-risk="never"
            onClick={onHide}
            size="icon"
            title={t(m.hideCard)}
            tone="ghost"
            type="button"
          >
            <Icon icon={Flag01Icon} size={16} />
          </Button>
        </div>
      </div>
      {card.sourceChanged ? (
        <div
          className="flex items-start gap-2 rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2 text-sm text-(--app-status-warning-text)"
          role="status"
        >
          <Icon className="mt-0.5 shrink-0" icon={Flag01Icon} size={15} />
          <span>{t(m.sourceChanged)}</span>
        </div>
      ) : null}
      <div>
        <p className="text-xs font-medium text-muted-foreground">
          {t(m.prompt)}
        </p>
        <p className="mt-2 whitespace-pre-wrap text-base leading-7 text-foreground">
          {card.prompt}
        </p>
      </div>
      {revealed ? (
        <div className="rounded-xl bg-muted/45 px-4 py-3">
          <p className="text-xs font-medium text-muted-foreground">
            {t(m.answer)}
          </p>
          <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-foreground">
            {card.answer}
          </p>
        </div>
      ) : card.status === "active" ? (
        <Button
          onClick={onReveal}
          size="compact"
          tone="secondary"
          type="button"
        >
          {t(m.revealAnswer)}
        </Button>
      ) : null}
      {revealed && card.status === "active" ? (
        <div>
          <p className="mb-2 text-xs font-medium text-muted-foreground">
            {t(m.ratingPrompt)}
          </p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {RATING_ORDER.map((rating) => (
              <Button
                key={rating}
                onClick={() => onRate(rating)}
                size="compact"
                tone={rating === "good" ? "primary" : "secondary"}
                type="button"
              >
                {t(m[rating])}
              </Button>
            ))}
          </div>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3 text-xs text-muted-foreground">
        <button
          className="inline-flex min-h-7 items-center gap-1 rounded-md px-1.5 text-left hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onLocate}
          type="button"
        >
          <Icon icon={ArrowUpRight01Icon} size={14} />
          <span className="max-w-[240px] truncate">
            {card.source.title || t(m.source)}
          </span>
        </button>
        <span className="tabular-nums">{formatDue(card, t)}</span>
      </div>
    </article>
  );
}

export function ProfileReviewCardsPage() {
  const { tenantId = "" } = useParams();
  return <ProfileReviewCardsPageBody key={tenantId} tenantId={tenantId} />;
}

function ProfileReviewCardsPageBody({ tenantId }: { tenantId: string }) {
  const { client } = useTeamHubRuntime();
  const navigate = useNavigate();
  const t = useT();
  const [store, setStore] = useState<ProfileReviewCardStore>(() =>
    loadReviewCardStore(tenantId),
  );
  const [selection] = useState<ReviewCardSelection | undefined>(() =>
    readReviewSelection(tenantId),
  );
  const [tab, setTab] = useState<ReviewTab>("due");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isMacDesktop = desktopPlatform() === "darwin";
  const [editor, setEditor] = useState<{ card?: ProfileReviewCard } | null>(
    selection ? {} : null,
  );
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [checkingSources, setCheckingSources] = useState(false);
  const checkingSourcesRef = useRef(false);
  const checkSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      checkSeqRef.current += 1;
    };
  }, []);

  const persist = useCallback(
    (
      updater:
        | ProfileReviewCardStore
        | ((current: ProfileReviewCardStore) => ProfileReviewCardStore),
    ) => {
      setStore((current) => {
        const next = typeof updater === "function" ? updater(current) : updater;
        saveReviewCardStore(tenantId, next);
        return next;
      });
    },
    [tenantId],
  );
  const due = useMemo(() => dueReviewCards(store), [store]);
  const visibleCards = useMemo(() => {
    if (tab === "due") return due;
    if (tab === "paused")
      return store.cards.filter((card) => card.status === "paused");
    return store.cards.filter((card) => card.status !== "hidden");
  }, [due, store.cards, tab]);

  const openCreate = () => {
    setEditor({});
  };
  const saveCard = (input: {
    kind: ReviewCardKind;
    prompt: string;
    answer: string;
    source: ReviewCardSelection;
  }) => {
    const editing = editor?.card;
    persist((current) =>
      editing
        ? updateReviewCard(current, editing.id, input, new Date())
        : createReviewCard(current, {
            ...input,
            id: `review-card-${crypto.randomUUID()}`,
            now: new Date(),
          }),
    );
    setEditor(null);
  };
  const locateCard = (card: ProfileReviewCard) => {
    if (!card.source.documentId || card.source.documentId === "local-selection")
      return;
    void navigate(wikiDocumentPath(tenantId, card.source.documentId));
  };
  const checkSources = async () => {
    if (checkingSourcesRef.current) return;
    checkingSourcesRef.current = true;
    const seq = ++checkSeqRef.current;
    const targets = store.cards
      .filter(
        (card) =>
          Boolean(card.source.documentId) &&
          card.source.documentId !== "local-selection" &&
          card.status !== "hidden",
      )
      .map((card) => ({
        cardId: card.id,
        documentId: card.source.documentId,
        excerpt: card.source.excerpt,
      }));
    setCheckingSources(true);
    try {
      const changedByCardId = new Map<string, boolean>();
      for (const target of targets) {
        if (!mountedRef.current || checkSeqRef.current !== seq) {
          return;
        }
        try {
          const content = await client.downloadLatestDocument(
            target.documentId,
          );
          const text = await content.blob.text();
          changedByCardId.set(target.cardId, !text.includes(target.excerpt));
        } catch {
          changedByCardId.set(target.cardId, true);
        }
      }
      if (!mountedRef.current || checkSeqRef.current !== seq) {
        return;
      }
      persist((current) => {
        let next = current;
        for (const [cardId, changed] of changedByCardId) {
          next = markSourceChanged(next, cardId, changed);
        }
        return next;
      });
    } finally {
      if (mountedRef.current && checkSeqRef.current === seq) {
        setCheckingSources(false);
      }
      checkingSourcesRef.current = false;
    }
  };

  return (
    <LibrarySubpageShell
      backLabel={t(m.backToWiki)}
      backTo={`/t/${encodeURIComponent(tenantId)}/library/wiki?tab=profile`}
      eyebrow={t(m.eyebrow)}
      headerActions={
        <Button onClick={openCreate} size="compact" type="button">
          <Icon icon={Brain02Icon} size={15} />
          {t(m.newCard)}
        </Button>
      }
      maxWidthClassName="max-w-5xl"
      subtitle={t(m.pageSubtitle)}
      title={t(m.pageTitle)}
    >
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-muted/25 px-4 py-3">
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-primary/10 p-2 text-primary">
            <Icon icon={Brain02Icon} size={17} />
          </span>
          <div>
            <p className="text-sm font-medium text-foreground">
              {t(m.localOnly)}
            </p>
            <p className="text-xs text-muted-foreground">
              {t(m.localOnlyDescription)}
            </p>
          </div>
        </div>
        <Button
          disabled={checkingSources || store.cards.length === 0}
          onClick={() => void checkSources()}
          size="compact"
          tone="ghost"
          type="button"
        >
          <Icon icon={RefreshIcon} size={15} />
          {checkingSources ? t(m.checkingSources) : t(m.checkSources)}
        </Button>
      </section>
      {editor ? (
        <ReviewCardEditor
          initial={editor.card}
          key={editor.card?.id ?? "new"}
          onCancel={() => setEditor(null)}
          onSave={saveCard}
          selection={selection}
          t={t}
        />
      ) : null}
      <div className="flex flex-wrap items-center gap-2 border-b border-border pb-3">
        <div
          aria-label={t(a11y.reviewCardTabsAria)}
          className="flex flex-wrap items-center gap-2"
          role={isMacDesktop ? "group" : "tablist"}
        >
          {(
            [
              ["due", t(m.dueTab, { count: due.length })],
              [
                "all",
                t(m.allTab, {
                  count: store.cards.filter((card) => card.status !== "hidden")
                    .length,
                }),
              ],
              [
                "paused",
                t(m.pausedTab, {
                  count: store.cards.filter((card) => card.status === "paused")
                    .length,
                }),
              ],
            ] as const
          ).map(([value, label], index, allTabs) => {
            const selected = tab === value;
            return (
              <button
                aria-current={isMacDesktop && selected ? "page" : undefined}
                aria-selected={isMacDesktop ? undefined : selected}
                className={cn(
                  "rounded-lg px-3 py-2 text-sm tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "bg-foreground text-background"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
                key={value}
                onClick={() => setTab(value)}
                onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
                  if (!canHandleRovingKey(event.nativeEvent)) return;
                  let nextIndex: number | null = null;
                  if (event.key === "ArrowRight") {
                    nextIndex = (index + 1) % allTabs.length;
                  } else if (event.key === "ArrowLeft") {
                    nextIndex = (index - 1 + allTabs.length) % allTabs.length;
                  } else if (event.key === "Home") {
                    nextIndex = 0;
                  } else if (event.key === "End") {
                    nextIndex = allTabs.length - 1;
                  }
                  if (nextIndex === null) return;
                  event.preventDefault();
                  const nextTab = allTabs[nextIndex];
                  if (!nextTab) return;
                  setTab(nextTab[0]);
                  tabRefs.current[nextIndex]?.focus();
                }}
                ref={(node) => {
                  tabRefs.current[index] = node;
                }}
                role={isMacDesktop ? undefined : "tab"}
                tabIndex={selected ? 0 : -1}
                type="button"
              >
                {label}
              </button>
            );
          })}
        </div>
        {store.lastRatingUndo ? (
          <Button
            className="ml-auto"
            onClick={() => persist((current) => undoLastRating(current))}
            size="compact"
            tone="ghost"
            type="button"
          >
            <Icon icon={Undo02Icon} size={15} />
            {t(m.undoRating)}
          </Button>
        ) : null}
      </div>
      {selection && !editor ? (
        <button
          className="flex items-start gap-3 rounded-xl border border-primary/30 bg-primary/5 px-4 py-3 text-left text-sm text-foreground hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setEditor({})}
          type="button"
        >
          <Icon
            className="mt-0.5 shrink-0 text-primary"
            icon={CheckmarkCircle02Icon}
            size={16}
          />
          <span>
            <strong className="font-medium">{t(m.selectionReady)}</strong>
            <span className="mt-0.5 block text-xs text-muted-foreground">
              {t(m.selectionHint)}
            </span>
          </span>
        </button>
      ) : null}
      {visibleCards.length ? (
        <div className="grid gap-4 lg:grid-cols-2">
          {visibleCards.map((card) => (
            <ReviewCardTile
              card={card}
              key={card.id}
              onEdit={() => setEditor({ card })}
              onHide={() =>
                persist((current) => hideReviewCard(current, card.id))
              }
              onLocate={() => locateCard(card)}
              onRate={(rating) => {
                persist((current) => rateReviewCard(current, card.id, rating));
                setRevealed((current) => {
                  const next = new Set(current);
                  next.delete(card.id);
                  return next;
                });
              }}
              onReveal={() =>
                setRevealed((current) => {
                  const next = new Set(current);
                  next.add(card.id);
                  return next;
                })
              }
              onTogglePause={() =>
                persist((current) => toggleReviewCardPaused(current, card.id))
              }
              revealed={revealed.has(card.id)}
              t={t}
            />
          ))}
        </div>
      ) : (
        <section className="rounded-2xl border border-dashed border-border bg-muted/10 px-6 py-12 text-center">
          <Icon
            className="mx-auto text-muted-foreground"
            icon={Brain02Icon}
            size={28}
          />
          <h2 className="mt-3 text-lg font-semibold text-foreground">
            {tab === "due" ? t(m.emptyDueTitle) : t(m.emptyAllTitle)}
          </h2>
          <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-muted-foreground">
            {tab === "due"
              ? t(m.emptyDueDescription)
              : t(m.emptyAllDescription)}
          </p>
          <Button
            className="mt-5"
            onClick={openCreate}
            size="compact"
            type="button"
          >
            <Icon icon={Brain02Icon} size={15} />
            {t(m.newCard)}
          </Button>
        </section>
      )}
    </LibrarySubpageShell>
  );
}
