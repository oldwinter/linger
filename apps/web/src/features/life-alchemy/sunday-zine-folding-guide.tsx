import { useTranslation } from "@/i18n/use-translation";

import { lifeAlchemyMessages as m } from "./life-alchemy.messages";
import {
  SUNDAY_ZINE_IMPOSITION,
  type SundayZinePanel,
  type ZineMotifKind,
} from "./sunday-zine-storage";

const KICKER_CLS =
  "font-mono text-[11px] font-semibold uppercase tracking-[0.06em] text-app-muted";
const META_CLS = "text-xs leading-[1.45] text-app-muted";
const BADGE_CLS =
  "inline-flex min-h-[22px] items-center rounded-full border border-[var(--app-status-neutral-border)] bg-[var(--app-status-neutral-surface)] px-[9px] text-[11px] font-semibold tracking-[0.01em] text-[var(--app-status-neutral-text)]";
const PANEL_BASE_CLS =
  "sz-a4-panel flex min-h-[104px] min-w-0 cursor-pointer flex-col rounded-md border p-2 text-left text-app-ink transition-[border-color,background-color] duration-150 ease-out hover:border-app-border-interactive hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus motion-reduce:transition-none";
const PANEL_SELECTED_CLS = "border-solid border-app-ink bg-app-selected";
const PANEL_IDLE_CLS = "border-dashed border-app-border-strong bg-app-canvas";

/** Monochrome pen-and-ink SVG spot illustration rendered via currentColor. */
export function ZineInkVignette({
  motif,
  size = 64,
  className = "",
}: {
  readonly motif: ZineMotifKind;
  readonly size?: number;
  readonly className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      className={className || undefined}
      fill="none"
      height={size}
      viewBox="0 0 72 72"
      width={size}
    >
      <circle
        cx="36"
        cy="36"
        opacity="0.32"
        r="32"
        stroke="currentColor"
        strokeDasharray="2 3"
        strokeWidth="1.1"
      />
      <g
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.65"
      >
        {renderMotifPaths(motif)}
      </g>
    </svg>
  );
}

function renderMotifPaths(motif: ZineMotifKind) {
  switch (motif) {
    case "window":
      return (
        <>
          <rect height="30" rx="2" width="28" x="22" y="21" />
          <path d="M36 21v30M22 36h28" />
          <circle cx="43" cy="28" r="3.4" />
          <path d="M26 41l-2 5M31 41l-2 5" />
        </>
      );
    case "leaf":
      return (
        <>
          <path d="M23 50C26 39 36 27 49 22" />
          <path d="M26 46c-5-9 1-23 23-24-2 17-12 27-23 24Z" />
          <path d="M34 36l6 2M39 30l4 2" />
        </>
      );
    case "crane":
      return (
        <>
          <path d="M18 39l15-5 10-14-3 17 14-6-15 15-14-3-7-4Z" />
          <path d="M33 34l6 12" />
        </>
      );
    case "lamp":
      return (
        <>
          <path d="M23 36l6-14h14l6 14H23Z" />
          <path d="M36 36v15M26 51h20M41 36v6" />
          <circle cx="41" cy="43.5" r="1.4" />
        </>
      );
    case "bell":
      return (
        <>
          <path d="M21 41c0-13 30-13 30 0H21Z" />
          <path d="M18 45h36M49 38l6-4" />
          <circle cx="36" cy="28" r="2.2" />
        </>
      );
    case "compass":
      return (
        <>
          <circle cx="36" cy="36" r="14" />
          <path d="M36 24l4 12-4 12-4-12 4-12Z" />
          <circle cx="36" cy="36" fill="currentColor" r="1.6" />
        </>
      );
    case "book":
      return (
        <>
          <rect height="24" rx="1.5" width="16" x="20" y="24" />
          <rect height="24" rx="1.5" width="16" x="36" y="24" />
          <path d="M24 31h8M24 36h8M24 41h6M40 31h8M40 36h8M40 41h6" />
        </>
      );
    case "teacup":
    default:
      return (
        <>
          <path d="M22 33h22v10a7 7 0 0 1-7 7h-8a7 7 0 0 1-7-7V33Z" />
          <path d="M44 35h4a4 4 0 0 1 0 8h-4" />
          <path d="M19 52h30" />
          <path d="M28 28c-1.5-2.5 1.5-4.5 0-7M34 28c-1.5-2.5 1.5-4.5 0-7M40 28c-1.5-2.5 1.5-4.5 0-7" />
        </>
      );
  }
}

/** Interactive 4x2 A4 landscape single-sheet imposition preview + print sheet. */
export function SundayZineImpositionPreview({
  panels,
  selectedPage,
  onSelectPage,
}: {
  readonly panels: readonly SundayZinePanel[];
  readonly selectedPage: number;
  readonly onSelectPage: (page: number) => void;
}) {
  const { t } = useTranslation();
  const byPage = new Map<number, SundayZinePanel>(
    panels.map((panel) => [panel.page, panel]),
  );
  const topSlots = SUNDAY_ZINE_IMPOSITION.filter((slot) => slot.row === "top");
  const bottomSlots = SUNDAY_ZINE_IMPOSITION.filter(
    (slot) => slot.row === "bottom",
  );
  const activePanel = byPage.get(selectedPage) ?? panels[0];

  return (
    <div className="flex flex-col gap-3">
      <div
        aria-label={t(m.sundayZineSheetAria)}
        className="sz-a4-sheet flex flex-col gap-1.5 rounded-[10px] border border-app-border-strong bg-app-surface p-3"
        data-testid="sunday-zine-a4-sheet"
      >
        <div className="sz-a4-row grid grid-cols-2 gap-1.5 sm:grid-cols-4">
          {topSlots.map((slot) => {
            const panel = byPage.get(slot.page);
            if (!panel) return null;
            const isSelected = selectedPage === slot.page;
            return (
              <button
                aria-pressed={isSelected}
                className={`${PANEL_BASE_CLS} sz-a4-panel--inverted ${isSelected ? PANEL_SELECTED_CLS : PANEL_IDLE_CLS}`}
                data-page={slot.page}
                data-rotated="180"
                key={slot.page}
                onClick={() => onSelectPage(slot.page)}
                type="button"
              >
                <div className="sz-a4-panel-inner flex w-full flex-col items-center gap-1">
                  <div className="flex w-full items-center justify-between font-mono text-[10.5px] text-app-muted">
                    <span className="font-semibold text-app-ink tabular-nums">
                      P{slot.page}
                    </span>
                    <span className="sz-print-hide text-[10px]">180°</span>
                  </div>
                  <ZineInkVignette motif={panel.motif} size={30} />
                  <span className="line-clamp-2 w-full text-center text-[11px] font-medium leading-[1.3] text-app-ink">
                    {panel.title}
                  </span>
                  <span className="sz-a4-print-caption hidden">
                    {panel.caption}
                  </span>
                </div>
              </button>
            );
          })}
        </div>

        <div
          aria-hidden="true"
          className="grid grid-cols-[1fr_2fr_1fr] items-center gap-1.5 py-0.5"
          data-testid="sunday-zine-center-slit"
        >
          <span className="sz-a4-slit-outer border-t border-dotted border-app-border-strong" />
          <span className="sz-a4-slit-cut inline-flex items-center justify-center gap-1.5 border-t-[1.5px] border-dashed border-app-ink px-2 py-0.5 text-app-ink">
            <svg
              className="shrink-0"
              fill="none"
              height="14"
              viewBox="0 0 24 24"
              width="14"
            >
              <circle
                cx="6.5"
                cy="7.5"
                r="2.8"
                stroke="currentColor"
                strokeWidth="1.6"
              />
              <circle
                cx="6.5"
                cy="16.5"
                r="2.8"
                stroke="currentColor"
                strokeWidth="1.6"
              />
              <path
                d="M9 9l11 6.5M9 15L20 8.5"
                stroke="currentColor"
                strokeLinecap="round"
                strokeWidth="1.6"
              />
            </svg>
            <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.05em]">
              {t(m.sundayZineCenterSlitLabel)}
            </span>
          </span>
          <span className="sz-a4-slit-outer border-t border-dotted border-app-border-strong" />
        </div>

        <div className="sz-a4-row grid grid-cols-2 gap-1.5 sm:grid-cols-4">
          {bottomSlots.map((slot) => {
            const panel = byPage.get(slot.page);
            if (!panel) return null;
            const isSelected = selectedPage === slot.page;
            return (
              <button
                aria-pressed={isSelected}
                className={`${PANEL_BASE_CLS} ${isSelected ? PANEL_SELECTED_CLS : PANEL_IDLE_CLS}`}
                data-page={slot.page}
                data-rotated="0"
                key={slot.page}
                onClick={() => onSelectPage(slot.page)}
                type="button"
              >
                <div className="sz-a4-panel-inner flex w-full flex-col items-center gap-1">
                  <div className="flex w-full items-center justify-between font-mono text-[10.5px] text-app-muted">
                    <span className="font-semibold text-app-ink tabular-nums">
                      P{slot.page}
                    </span>
                    {slot.page === 1 ? (
                      <span className="text-[10px]">
                        {t(m.sundayZineFrontTag)}
                      </span>
                    ) : slot.page === 8 ? (
                      <span className="text-[10px]">
                        {t(m.sundayZineBackTag)}
                      </span>
                    ) : (
                      <span className="sz-print-hide text-[10px]">0°</span>
                    )}
                  </div>
                  <ZineInkVignette motif={panel.motif} size={30} />
                  <span className="line-clamp-2 w-full text-center text-[11px] font-medium leading-[1.3] text-app-ink">
                    {panel.title}
                  </span>
                  <span className="sz-a4-print-caption hidden">
                    {panel.caption}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {activePanel ? (
        <div
          className="flex items-start gap-3 rounded-lg border border-app-border bg-app-surface p-3"
          data-testid="sunday-zine-panel-inspector"
        >
          <div className="grid h-[60px] w-[60px] shrink-0 place-items-center rounded-lg border border-app-border bg-app-canvas text-app-ink">
            <ZineInkVignette motif={activePanel.motif} size={52} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`${KICKER_CLS} tabular-nums`}>
                P{activePanel.page}
              </span>
              {activePanel.date ? (
                <span className={`${META_CLS} tabular-nums`}>
                  {activePanel.date}
                </span>
              ) : null}
              {activePanel.page >= 2 && activePanel.page <= 5 ? (
                <span className={BADGE_CLS}>{t(m.sundayZineInvertedHint)}</span>
              ) : null}
            </div>
            <p className="mt-1 text-sm font-semibold text-app-ink">
              {activePanel.title}
            </p>
            <p className="mt-1 text-[13px] leading-[1.5] text-app-muted [overflow-wrap:anywhere]">
              {activePanel.caption}
            </p>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** 4-step minimal vector line-art origami folding guide. */
export function SundayZineFoldingGuide() {
  const { t } = useTranslation();

  const steps = [
    {
      body: t(m.sundayZineFoldStep1Body),
      diagram: (
        <svg
          aria-hidden="true"
          className="h-auto w-full max-w-[120px]"
          fill="none"
          viewBox="0 0 120 68"
        >
          <rect
            height="44"
            rx="3"
            stroke="currentColor"
            strokeWidth="1.4"
            width="84"
            x="18"
            y="12"
          />
          <line
            stroke="currentColor"
            strokeDasharray="4 3"
            strokeWidth="1.2"
            x1="18"
            x2="102"
            y1="34"
            y2="34"
          />
          <path
            d="M60 6c12 3 12 52 0 56m0 0l5-3m-5 3l4 3"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.3"
          />
        </svg>
      ),
      step: "01",
      title: t(m.sundayZineFoldStep1Title),
    },
    {
      body: t(m.sundayZineFoldStep2Body),
      diagram: (
        <svg
          aria-hidden="true"
          className="h-auto w-full max-w-[120px]"
          fill="none"
          viewBox="0 0 120 68"
        >
          <rect
            height="44"
            rx="3"
            stroke="currentColor"
            strokeWidth="1.4"
            width="84"
            x="18"
            y="12"
          />
          <line
            stroke="currentColor"
            strokeDasharray="3 3"
            strokeWidth="1.1"
            x1="18"
            x2="102"
            y1="34"
            y2="34"
          />
          <line
            stroke="currentColor"
            strokeDasharray="3 3"
            strokeWidth="1.1"
            x1="39"
            x2="39"
            y1="12"
            y2="56"
          />
          <line
            stroke="currentColor"
            strokeDasharray="3 3"
            strokeWidth="1.1"
            x1="60"
            x2="60"
            y1="12"
            y2="56"
          />
          <line
            stroke="currentColor"
            strokeDasharray="3 3"
            strokeWidth="1.1"
            x1="81"
            x2="81"
            y1="12"
            y2="56"
          />
        </svg>
      ),
      step: "02",
      title: t(m.sundayZineFoldStep2Title),
    },
    {
      body: t(m.sundayZineFoldStep3Body),
      diagram: (
        <svg
          aria-hidden="true"
          className="h-auto w-full max-w-[120px]"
          fill="none"
          viewBox="0 0 120 68"
        >
          <rect
            height="44"
            rx="3"
            stroke="currentColor"
            strokeWidth="1.4"
            width="46"
            x="37"
            y="12"
          />
          <line
            stroke="currentColor"
            strokeWidth="2.2"
            x1="37"
            x2="37"
            y1="12"
            y2="56"
          />
          <line
            stroke="currentColor"
            strokeDasharray="4 3"
            strokeWidth="1.8"
            x1="37"
            x2="60"
            y1="34"
            y2="34"
          />
          <line
            stroke="currentColor"
            strokeWidth="1.4"
            x1="60"
            x2="60"
            y1="29"
            y2="39"
          />
        </svg>
      ),
      step: "03",
      title: t(m.sundayZineFoldStep3Title),
    },
    {
      body: t(m.sundayZineFoldStep4Body),
      diagram: (
        <svg
          aria-hidden="true"
          className="h-auto w-full max-w-[120px]"
          fill="none"
          viewBox="0 0 120 68"
        >
          <path
            d="M14 34h14l10-12 10 12h14M28 34l10 12 10-12"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.4"
          />
          <rect
            height="36"
            rx="2"
            stroke="currentColor"
            strokeWidth="1.2"
            width="28"
            x="76"
            y="14"
          />
          <rect
            fill="var(--app-surface)"
            height="36"
            rx="2"
            stroke="currentColor"
            strokeWidth="1.5"
            width="28"
            x="72"
            y="17"
          />
          <path
            d="M78 27h16M78 33h12"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.2"
          />
        </svg>
      ),
      step: "04",
      title: t(m.sundayZineFoldStep4Title),
    },
  ];

  return (
    <div
      aria-label={t(m.sundayZineFoldGuideHeading)}
      className="border-t border-app-border pt-3"
      data-testid="sunday-zine-folding-guide"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className={KICKER_CLS}>{t(m.sundayZineFoldGuideHeading)}</span>
        <span className={META_CLS}>{t(m.sundayZineFoldGuideSub)}</span>
      </div>
      <ol className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
        {steps.map((item) => (
          <li
            className="flex flex-col gap-1.5 rounded-lg border border-app-border bg-app-surface p-2.5"
            key={item.step}
          >
            <div className="grid place-items-center rounded-md bg-app-canvas p-1.5 text-app-ink">
              {item.diagram}
            </div>
            <p className="flex items-baseline gap-1.5 text-[12.5px] font-semibold text-app-ink">
              <span className={`${KICKER_CLS} tabular-nums`}>{item.step}</span>
              <span>{item.title}</span>
            </p>
            <p className="text-[11.5px] leading-[1.45] text-app-muted">
              {item.body}
            </p>
          </li>
        ))}
      </ol>
    </div>
  );
}
