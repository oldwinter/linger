import { useT } from "@/i18n/use-translation";

import { meetingsMessages as m } from "./meetings.messages";

/** Today's meeting while the words are still being heard. Not a saved meeting. */
export function LiveMeetingNow({ line }: { line: string }) {
  const t = useT();
  return (
    <article
      aria-label={t(m.recordingNow)}
      className="border-b border-app-border px-4 py-3 md:px-5"
    >
      <p className="text-xs text-app-muted">{t(m.recordingNow)}</p>
      <p className="mt-1 text-sm text-app-ink">{line}</p>
    </article>
  );
}
