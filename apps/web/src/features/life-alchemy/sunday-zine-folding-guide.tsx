import { useTranslation } from "@/i18n/use-translation";

import { lifeAlchemyMessages as m } from "./life-alchemy.messages";
import {
  SUNDAY_ZINE_IMPOSITION,
  type SundayZinePanel,
  type ZineMotifKind,
} from "./sunday-zine-storage";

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
      className={`sz-ink-vignette ${className}`.trim()}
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
    <div className="sz-imposition-wrap">
      <div
        aria-label={t(m.sundayZineSheetAria)}
        className="sz-a4-sheet"
        data-testid="sunday-zine-a4-sheet"
      >
        <div className="sz-a4-row sz-a4-row--top">
          {topSlots.map((slot) => {
            const panel = byPage.get(slot.page);
            if (!panel) return null;
            const isSelected = selectedPage === slot.page;
            return (
              <button
                aria-pressed={isSelected}
                className={`sz-a4-panel sz-a4-panel--inverted ${isSelected ? "is-selected" : ""}`}
                data-page={slot.page}
                data-rotated="180"
                key={slot.page}
                onClick={() => onSelectPage(slot.page)}
                type="button"
              >
                <div className="sz-a4-panel-inner">
                  <div className="sz-a4-panel-head">
                    <span className="sz-a4-folio tabular-nums">
                      P{slot.page}
                    </span>
                    <span className="sz-a4-orient">180°</span>
                  </div>
                  <ZineInkVignette motif={panel.motif} size={30} />
                  <span className="sz-a4-panel-title">{panel.title}</span>
                  <span className="sz-a4-print-caption">{panel.caption}</span>
                </div>
              </button>
            );
          })}
        </div>

        <div
          aria-hidden="true"
          className="sz-center-slit-bar"
          data-testid="sunday-zine-center-slit"
        >
          <span className="sz-slit-wing" />
          <span className="sz-slit-cut">
            <svg
              className="sz-scissors-icon"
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
            <span className="sz-slit-label">
              {t(m.sundayZineCenterSlitLabel)}
            </span>
          </span>
          <span className="sz-slit-wing" />
        </div>

        <div className="sz-a4-row sz-a4-row--bottom">
          {bottomSlots.map((slot) => {
            const panel = byPage.get(slot.page);
            if (!panel) return null;
            const isSelected = selectedPage === slot.page;
            return (
              <button
                aria-pressed={isSelected}
                className={`sz-a4-panel ${isSelected ? "is-selected" : ""}`}
                data-page={slot.page}
                data-rotated="0"
                key={slot.page}
                onClick={() => onSelectPage(slot.page)}
                type="button"
              >
                <div className="sz-a4-panel-inner">
                  <div className="sz-a4-panel-head">
                    <span className="sz-a4-folio tabular-nums">
                      P{slot.page}
                    </span>
                    <span className="sz-a4-orient">
                      {slot.page === 1
                        ? t(m.sundayZineFrontTag)
                        : slot.page === 8
                          ? t(m.sundayZineBackTag)
                          : "0°"}
                    </span>
                  </div>
                  <ZineInkVignette motif={panel.motif} size={30} />
                  <span className="sz-a4-panel-title">{panel.title}</span>
                  <span className="sz-a4-print-caption">{panel.caption}</span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {activePanel ? (
        <div
          className="sz-panel-inspector"
          data-testid="sunday-zine-panel-inspector"
        >
          <div className="sz-panel-inspector-art">
            <ZineInkVignette motif={activePanel.motif} size={52} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="sz-kicker tabular-nums">
                P{activePanel.page}
              </span>
              {activePanel.date ? (
                <span className="sz-meta tabular-nums">{activePanel.date}</span>
              ) : null}
              {activePanel.page >= 2 && activePanel.page <= 5 ? (
                <span className="sz-badge">{t(m.sundayZineInvertedHint)}</span>
              ) : null}
            </div>
            <p className="sz-inspector-title mt-1">{activePanel.title}</p>
            <p className="sz-inspector-caption mt-1">{activePanel.caption}</p>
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
          className="sz-fold-svg"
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
          className="sz-fold-svg"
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
          className="sz-fold-svg"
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
          className="sz-fold-svg"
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
      className="sz-fold-guide"
      data-testid="sunday-zine-folding-guide"
    >
      <div className="sz-fold-guide-head">
        <span className="sz-kicker">{t(m.sundayZineFoldGuideHeading)}</span>
        <span className="sz-meta">{t(m.sundayZineFoldGuideSub)}</span>
      </div>
      <ol className="sz-fold-steps">
        {steps.map((item) => (
          <li className="sz-fold-step" key={item.step}>
            <div className="sz-fold-diagram">{item.diagram}</div>
            <p className="sz-fold-step-title">
              <span className="sz-kicker tabular-nums">{item.step}</span>
              <span>{item.title}</span>
            </p>
            <p className="sz-fold-step-body">{item.body}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}
