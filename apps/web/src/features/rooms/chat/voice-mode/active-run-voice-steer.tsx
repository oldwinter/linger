import { ArrowUp01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import type { ActiveRunVoiceDraft } from "./active-run-voice-steer.types";
import { activeRunVoiceSteerMessages as m } from "./active-run-voice-steer.messages";

export function ActiveRunVoiceSteer({
  draft,
  onCancel,
  onChange,
  onSend,
}: {
  draft: ActiveRunVoiceDraft;
  onCancel: () => void;
  onChange: (body: string) => void;
  onSend: () => Promise<boolean>;
}) {
  const t = useT();
  const [sending, setSending] = useState(false);
  const send = async () => {
    if (sending || !draft.body.trim()) return;
    setSending(true);
    try {
      await onSend();
    } catch {
      // Keep the preview visible when room permissions or the target computer
      // fail closed during confirmation.
    } finally {
      setSending(false);
    }
  };
  return (
    <section
      aria-label={t(m.label)}
      className="mb-2 flex min-w-0 flex-col gap-2 rounded-lg border border-app-warning-border bg-app-warning/10 p-2.5"
      data-testid="active-run-voice-steer"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-xs font-medium text-app-warning">
            {t(m.label)}
          </p>
          <p className="text-[11px] leading-4 text-app-muted">{t(m.hint)}</p>
        </div>
        <Button
          aria-label={t(m.cancel)}
          data-voice-close="true"
          onClick={onCancel}
          size="compactIcon"
          tone="ghost"
        >
          <Icon icon={Cancel01Icon} size={15} />
        </Button>
      </div>
      <textarea
        aria-label={t(m.placeholder)}
        className="min-h-16 w-full resize-y rounded-md border border-app-border bg-app-surface px-2 py-1.5 text-sm outline-none focus:ring-1 focus:ring-app-warning"
        onChange={(event) => onChange(event.target.value)}
        placeholder={t(m.placeholder)}
        value={draft.body}
      />
      <Button
        data-voice-risk="never"
        disabled={sending || !draft.body.trim()}
        onClick={() => void send()}
        size="compact"
        tone="primary"
      >
        <Icon icon={ArrowUp01Icon} size={15} />
        {t(m.send)}
      </Button>
    </section>
  );
}
