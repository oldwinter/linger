import { Copy01Icon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import {
  wikiCollectionMarkdown,
  type WikiCollectionListPage,
} from "./wiki-collection-markdown";
import { useWikiCopyFeedback, WikiCopyFeedback } from "./wiki-copy-feedback";
import { wikiMessages as m } from "./wiki.messages";

/**
 * Copies the collection page's list exactly as shown. The caller passes the
 * pages the filter left visible, and nothing is written until it is asked for.
 */
export function WikiCollectionCopyList({
  label,
  pages,
}: {
  label: string;
  pages: readonly WikiCollectionListPage[];
}) {
  const t = useT();
  const feedback = useWikiCopyFeedback();

  function copyList() {
    feedback.begin();
    void writeClipboardText(
      wikiCollectionMarkdown({
        label,
        origin: window.location.origin,
        pages,
      }),
    ).then(feedback.copied, feedback.failed);
  }

  return (
    <div className="flex items-center gap-2">
      <WikiCopyFeedback state={feedback.state} />
      <Button
        disabled={pages.length === 0}
        onClick={copyList}
        size="compact"
        title={t(m.copyPagesAsMarkdownList)}
        tone="ghost"
      >
        <Icon icon={Copy01Icon} className="shrink-0" size={14} />
        {t(m.copyList)}
      </Button>
    </div>
  );
}
