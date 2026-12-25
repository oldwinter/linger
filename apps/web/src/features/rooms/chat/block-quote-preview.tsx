import { Cancel01Icon, TextQuoteIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import type { RoomBlockQuote } from "../room-drafts";
import { chatMessages as m } from "./chat.messages";

export function BlockQuotePreview({
  quote,
  disabled,
  unavailable,
  jump,
  remove,
}: {
  quote?: RoomBlockQuote;
  disabled: boolean;
  unavailable: boolean;
  jump: () => void;
  remove: () => void;
}) {
  const t = useT();
  if (!quote) return null;
  const label = t(
    quote.kind === "table"
      ? m.quoteTablePreview
      : quote.kind === "diagram"
        ? m.quoteDiagramPreview
        : m.quoteCodePreview,
  );
  return (
    <div className="mx-2 mb-1 min-w-0 rounded-lg border border-app-border bg-app-surface-soft px-3 py-1.5 text-xs text-app-ink">
      <div className="flex items-center gap-2">
        <Icon icon={TextQuoteIcon} size={14} />
        <span className="min-w-0 flex-1 truncate font-medium" role="status">
          {label}
        </span>
        <button
          type="button"
          className="rounded px-1 py-1 text-app-muted hover:text-app-ink focus-visible:outline-app-focus"
          onClick={jump}
        >
          {t(m.quoteSource)}
        </button>
        <button
          type="button"
          className="rounded p-1 text-app-muted hover:text-app-ink focus-visible:outline-app-focus"
          disabled={disabled}
          data-voice-risk="never"
          onClick={remove}
          aria-label={t(m.quoteRemove)}
          title={t(m.quoteRemove)}
        >
          <Icon icon={Cancel01Icon} size={15} />
        </button>
      </div>
      <textarea
        aria-label={label}
        className="block w-full resize-none overflow-auto bg-transparent font-mono leading-5 focus-visible:outline-app-focus"
        readOnly
        rows={Math.min(4, quote.markdown.split(/\r\n?|\n/).length)}
        value={quote.markdown}
        wrap="off"
      />
      {unavailable && (
        <p role="alert" className="text-app-danger">
          {t(m.quoteUnavailable)}
        </p>
      )}
    </div>
  );
}
