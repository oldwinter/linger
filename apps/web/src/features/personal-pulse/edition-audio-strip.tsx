import { HeadphonesIcon, PlayIcon, StopIcon } from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useTranslation } from "@/i18n/use-translation";

import { personalPulseMessages as m } from "./personal-pulse.messages";

const WAVEFORM_BAR_HEIGHTS = [
  38, 66, 92, 54, 80, 100, 62, 86, 46, 74, 52, 88, 60, 42,
] as const;

export function EditionAudioStrip({
  narration,
  tenantId,
}: {
  readonly narration: string;
  readonly tenantId: string;
}) {
  const { language, t } = useTranslation();
  const [speaking, setSpeaking] = useState(false);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    return () => {
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  function handleToggleListen() {
    if (
      typeof window === "undefined" ||
      typeof window.speechSynthesis === "undefined" ||
      typeof SpeechSynthesisUtterance === "undefined"
    ) {
      setUnavailable(true);
      return;
    }
    if (speaking) {
      window.speechSynthesis.cancel();
      setSpeaking(false);
      return;
    }
    setUnavailable(false);
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(narration);
    utterance.lang = language === "zh-CN" ? "zh-CN" : "en-US";
    utterance.rate = 1.02;
    utterance.onend = () => setSpeaking(false);
    utterance.onerror = () => setSpeaking(false);
    setSpeaking(true);
    window.speechSynthesis.speak(utterance);
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/60 px-3.5 py-2.5">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Button
          aria-pressed={speaking}
          onClick={handleToggleListen}
          size="compact"
          tone={speaking ? "secondary" : "primary"}
          type="button"
        >
          <Icon icon={speaking ? StopIcon : PlayIcon} size={13} />
          {t(speaking ? m.stopListening : m.listenEdition)}
        </Button>

        <div
          aria-hidden="true"
          className="hidden h-5 items-center gap-[3px] sm:flex"
        >
          {WAVEFORM_BAR_HEIGHTS.map((height, idx) => (
            <span
              className={`w-[2px] rounded-full transition-all duration-300 ${
                speaking
                  ? "motion-safe:animate-pulse bg-foreground"
                  : "bg-muted-foreground/45"
              }`}
              key={idx}
              style={{
                animationDelay: `${idx * 70}ms`,
                height: `${Math.max(24, Math.round(height * (speaking ? 0.95 : 0.55)))}%`,
              }}
            />
          ))}
        </div>

        <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {unavailable
            ? t(m.listenUnavailable)
            : speaking
              ? t(m.listeningNow)
              : narration}
        </p>
      </div>

      <Link
        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-border-hover hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        to={`/t/${encodeURIComponent(tenantId)}/briefing`}
      >
        <Icon icon={HeadphonesIcon} size={13} />
        {t(m.openBotFm)}
      </Link>
    </div>
  );
}
