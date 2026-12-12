import { HeadphonesIcon, PlayIcon, StopIcon } from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";
import { Link } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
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
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-xl border border-border bg-muted/40 px-3 py-2.5 sm:flex-nowrap">
      <Button
        aria-pressed={speaking}
        className="order-1 shrink-0 rounded-lg"
        onClick={handleToggleListen}
        size="compact"
        tone={speaking ? "subtle" : "secondary"}
        type="button"
      >
        <Icon icon={speaking ? StopIcon : PlayIcon} size={13} />
        {t(speaking ? m.stopListening : m.listenEdition)}
      </Button>

      <div className="order-3 flex w-full min-w-0 items-center gap-3 sm:order-2 sm:w-auto sm:flex-1">
        <div
          aria-hidden="true"
          className="hidden h-4 shrink-0 items-center gap-[3px] sm:flex"
        >
          {WAVEFORM_BAR_HEIGHTS.map((height, idx) => (
            <span
              className={`w-[2px] rounded-sm transition-opacity duration-200 ${
                speaking ? "bg-foreground opacity-90" : "bg-muted-foreground/45"
              }`}
              key={idx}
              style={{
                height: `${Math.max(24, Math.round(height * (speaking ? 0.95 : 0.55)))}%`,
              }}
            />
          ))}
        </div>

        <p className="min-w-0 flex-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground sm:line-clamp-none sm:truncate">
          {unavailable
            ? t(m.listenUnavailable)
            : speaking
              ? t(m.listeningNow)
              : narration}
        </p>
      </div>

      <Link
        className={buttonClassName({
          className: "order-2 shrink-0 rounded-lg sm:order-3",
          size: "compact",
          tone: "secondary",
        })}
        to={`/t/${encodeURIComponent(tenantId)}/briefing`}
      >
        <Icon icon={HeadphonesIcon} size={13} />
        {t(m.openBotFm)}
      </Link>
    </div>
  );
}
