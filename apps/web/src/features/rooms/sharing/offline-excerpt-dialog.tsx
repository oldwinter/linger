import { useInfiniteQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages as common } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { type Edit, maskSelection, reviewExcerpt } from "./offline-excerpt";
import {
  authorizeExcerpt,
  downloadExcerpt,
  type ExcerptScope,
  loadExcerptPage,
} from "./offline-excerpt-source";
import { excerptMessages as m } from "./offline-excerpt.messages";

type Review = ReturnType<typeof reviewExcerpt>;
interface Actions {
  onBack: () => void;
  onClose: () => void;
}
type Props = Actions & { scope: ExcerptScope };

export default function OfflineExcerptDialog({
  scope,
  onBack,
  onClose,
}: Props) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const [selected, setSelected] = useState(new Set<string>());
  const [review, setReview] = useState<Review>();
  const history = useInfiniteQuery({
    queryKey: ["offline-excerpt", scope],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      loadExcerptPage(client, scope, signal, pageParam),
    getNextPageParam: (page, _pages, _last, seen) =>
      page.next && !seen.includes(page.next) ? page.next : undefined,
    retry: false,
    gcTime: 0,
    networkMode: "always",
    staleTime: Infinity,
  });
  if (history.isError) {
    return (
      <ModalDialog
        size="md"
        title={t(m.select)}
        onClose={onClose}
        footer={
          <Button onClick={() => void history.refetch()}>
            {t(common.retry)}
          </Button>
        }
      >
        <p role="alert" className="px-5 py-4 text-sm text-app-danger">
          {t(m.unavailable)}
        </p>
      </ModalDialog>
    );
  }
  if (review)
    return (
      <ReviewDialog
        scope={scope}
        review={review}
        onClose={onClose}
        onBack={() => setReview(undefined)}
      />
    );
  const pages = history.data?.pages ?? [];
  const lines = pages
    .slice()
    .reverse()
    .flatMap((page) => page.lines);
  const chosen = lines.filter((line) => selected.has(line.id));
  const tooLong =
    chosen.reduce(
      (size, line) => size + line.body.length + line.author.length,
      0,
    ) > 32000;

  return (
    <ModalDialog
      size="lg"
      title={t(m.select)}
      description={t(m.selectHint)}
      onClose={onClose}
      footer={
        <>
          <Button tone="ghost" onClick={onBack}>
            {t(common.back)}
          </Button>
          <Button
            tone="primary"
            disabled={!chosen.length || tooLong || history.isFetching}
            onClick={() =>
              setReview(
                reviewExcerpt(
                  chosen,
                  pages.flatMap((page) => page.names),
                  (number) => t(m.alias, { number }),
                ),
              )
            }
          >
            {t(m.scan, { count: chosen.length })}
          </Button>
        </>
      }
    >
      <div className="space-y-2 px-5 py-3 text-sm">
        {history.isPending ? <p role="status">{t(common.loading)}</p> : null}
        {history.hasNextPage ? (
          <Button
            loading={history.isFetchingNextPage}
            onClick={() => void history.fetchNextPage()}
          >
            {t(m.earlier)}
          </Button>
        ) : null}
        {!history.isPending && !lines.length ? <p>{t(m.empty)}</p> : null}
        {lines.map((line) => (
          <label
            key={line.id}
            aria-label={line.body}
            className="flex cursor-pointer items-start gap-3 rounded-xl border border-app-border p-3 hover:bg-app-surface-soft has-checked:border-app-info has-checked:bg-app-info/5"
          >
            <input
              type="checkbox"
              checked={selected.has(line.id)}
              className="mt-1 shrink-0"
              onChange={(event) => {
                const next = new Set(selected);
                if (event.currentTarget.checked) next.add(line.id);
                else next.delete(line.id);
                setSelected(next);
              }}
            />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <strong className="block text-xs font-semibold text-app-muted">
                {line.author}
              </strong>
              <span className="mt-1 block whitespace-pre-wrap text-app-ink">
                {line.body}
              </span>
            </span>
          </label>
        ))}
        {tooLong ? (
          <p role="alert" className="text-app-danger">
            {t(m.limit)}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}

function ReviewDialog({
  scope,
  review,
  onClose,
  onBack,
}: Props & { review: Review }) {
  const t = useT();
  const [edits, setEdits] = useState<Edit[]>([]);
  const [preview, setPreview] = useState(false);
  const draft = edits.at(-1);
  if (!draft) {
    const risks = new Set(
      review.parts.flatMap((part) => (part.risk ? [part.risk] : [])),
    );
    return (
      <ModalDialog
        size="lg"
        title={t(m.review)}
        description={t(m.reviewHint)}
        onClose={onClose}
        footer={
          <>
            <Button tone="ghost" onClick={onBack}>
              {t(common.back)}
            </Button>
            <Button tone="primary" onClick={() => setEdits([review.edit])}>
              {t(m.protect)}
            </Button>
          </>
        }
      >
        <div className="space-y-3 px-5 py-3">
          <div className="flex flex-wrap gap-2 text-xs font-medium text-app-muted">
            {[...risks].map((risk) => (
              <span
                key={risk}
                className="rounded-md bg-app-surface-soft px-2 py-1"
              >
                {t(m[risk])}
              </span>
            ))}
          </div>
          <div className="whitespace-pre-wrap text-sm leading-6 text-app-body [overflow-wrap:anywhere]">
            {review.parts.map((part, index) =>
              part.risk ? (
                <mark
                  key={index}
                  title={t(m[part.risk])}
                  className={
                    part.risk === "name"
                      ? "rounded bg-app-info/15 text-app-ink"
                      : "rounded bg-app-danger/15 text-app-ink"
                  }
                >
                  {part.text}
                </mark>
              ) : (
                part.text
              ),
            )}
          </div>
        </div>
      </ModalDialog>
    );
  }
  if (preview)
    return (
      <PreviewDialog
        scope={scope}
        text={draft.text}
        onClose={onClose}
        onBack={() => setPreview(false)}
      />
    );
  return (
    <MaskEditor
      draft={draft}
      onClose={onClose}
      undo={() => setEdits(edits.slice(0, -1))}
      add={(edit) => setEdits([...edits.slice(-49), edit])}
      next={() => setPreview(true)}
    />
  );
}

function MaskEditor({
  draft,
  add,
  undo,
  next,
  onClose,
}: {
  draft: Edit;
  add: (edit: Edit) => void;
  undo: () => void;
  next: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const field = useRef<HTMLTextAreaElement>(null);
  const [active, setActive] = useState(false);
  useLayoutEffect(() => {
    const area = field.current;
    if (!area) return;
    // Native readonly suppresses Shift+Arrow selection in Chromium on macOS.
    // Keep native caret navigation but block editing, including paste and drop.
    const preventEdit = (event: Event) => event.preventDefault();
    // React's synthetic onSelect can miss a range set just after dialog focus.
    const update = () =>
      setActive(
        Boolean(
          area.value.slice(area.selectionStart, area.selectionEnd).trim(),
        ),
      );
    area.addEventListener("beforeinput", preventEdit);
    area.addEventListener("select", update);
    area.addEventListener("selectionchange", update);
    return () => {
      area.removeEventListener("beforeinput", preventEdit);
      area.removeEventListener("select", update);
      area.removeEventListener("selectionchange", update);
    };
  }, []);
  function mask(all: boolean) {
    const area = field.current;
    if (!area) return;
    const edit = maskSelection(
      draft,
      area.selectionStart,
      area.selectionEnd,
      all ? (number) => t(m.alias, { number }) : undefined,
    );
    if (edit !== draft) add(edit);
    setActive(false);
    area.focus();
    area.setSelectionRange(area.selectionStart, area.selectionStart);
  }
  return (
    <ModalDialog
      size="lg"
      title={t(m.edit)}
      description={t(m.editHint)}
      onClose={onClose}
      footer={
        <>
          <Button tone="ghost" onClick={undo}>
            {t(m.undo)}
          </Button>
          <Button tone="primary" onClick={next}>
            {t(m.preview)}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-3">
        <textarea
          aria-label={t(m.masked)}
          className="block h-64 w-full resize-y rounded-xl border border-app-border bg-app-surface-soft p-3 text-sm leading-6 text-app-ink focus-visible:ring-2 focus-visible:ring-ring"
          ref={field}
          aria-readonly="true"
          autoComplete="off"
          inputMode="none"
          onChange={(event) => {
            // Some IME edits cannot be canceled in beforeinput.
            event.currentTarget.value = draft.text;
          }}
          value={draft.text}
          spellCheck={false}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "z") {
              e.preventDefault();
              undo();
            }
          }}
        />
        <div className="flex flex-wrap gap-2">
          <Button disabled={!active} onClick={() => mask(false)}>
            {t(m.mask)}
          </Button>
          <Button disabled={!active} onClick={() => mask(true)}>
            {t(m.aliasAll)}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}

function PreviewDialog({
  scope,
  text,
  onClose,
  onBack,
}: Props & { text: string }) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<"unavailable" | "saveFailed">();
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);
  function cancel() {
    pending.current?.abort();
    onClose();
  }
  async function save() {
    if (!checked || pending.current || error === "unavailable") return;
    const controller = new AbortController();
    pending.current = controller;
    setSaving(true);
    setError(undefined);
    try {
      await authorizeExcerpt(client, scope, controller.signal);
      if (controller.signal.aborted) return;
      try {
        downloadExcerpt(text);
        onClose();
      } catch {
        setError("saveFailed");
      }
    } catch {
      if (!controller.signal.aborted) setError("unavailable");
    } finally {
      pending.current = null;
      setSaving(false);
    }
  }
  return (
    <ModalDialog
      size="lg"
      title={t(m.preview)}
      description={t(m.previewHint)}
      onClose={cancel}
      footer={
        <>
          <Button tone="ghost" onClick={cancel}>
            {t(common.cancel)}
          </Button>
          {error === "unavailable" ? null : (
            <>
              <Button disabled={saving} onClick={onBack}>
                {t(common.back)}
              </Button>
              <Button
                tone="primary"
                data-voice-risk="never"
                disabled={!checked}
                loading={saving}
                onClick={() => void save()}
              >
                {t(m.save)}
              </Button>
            </>
          )}
        </>
      }
    >
      <div className="space-y-4 px-5 py-3 text-sm">
        {error ? (
          <p role="alert" className="text-app-danger">
            {t(m[error])}
          </p>
        ) : null}
        {error === "unavailable" ? null : (
          <>
            <pre className="whitespace-pre-wrap rounded-xl border border-app-border bg-app-surface-soft p-4 font-sans leading-6 text-app-ink [overflow-wrap:anywhere]">
              {text}
            </pre>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-1 shrink-0"
                disabled={saving}
                checked={checked}
                onChange={(event) => setChecked(event.currentTarget.checked)}
              />
              {t(m.confirm)}
            </label>
          </>
        )}
      </div>
    </ModalDialog>
  );
}
