import {
  ArrowLeft01Icon,
  Copy01Icon,
  Download01Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import { agentDisplayName } from "@/features/teamhub/starter-agent-text";
import { useTranslation } from "@/i18n/use-translation";
import type { WrappedModelFamily } from "../wrapped-model";
import { useArchetypeCopy } from "../wrapped-stages";
import {
  ComputeStackArt,
  DevicePixelArt,
  FamilyLogo,
  deviceAspect,
} from "./story-art";
import {
  CITY_DONE_MS,
  CITY_RECORD_AT,
  type CityLayout,
  type CityTower,
  cityTowerAt,
  clampNum,
  layActivityCity,
  layThreadRibbon,
  layWorkdayLaps,
  paintActivityCity,
  paintThreadRibbon,
  paintWorkdayLaps,
  threadBlockAt,
  workdayPartAt,
  workdayPartMiddle,
  type LapPart,
  type ThreadLayout,
} from "./story-canvas";
import {
  MODEL_FAMILIES,
  familyColor,
  formatStoryClockHour,
  formatStoryCount,
  formatStoryLongDay,
  formatStoryLongDays,
  formatStoryLongPeriod,
  formatStoryPercent,
  formatStoryShortDay,
  formatStoryShortPeriod,
  formatStoryTokens,
  leadingFamilyOfShares,
  shortModelDisplayName,
  type HorizonStoryViewModel,
  type SlideLook,
} from "./story-model";
import {
  CARD_INSET,
  type CardFrame,
  type VectorScene,
  fitSceneText,
  horizonExportFilename,
} from "./story-scene";
import { wrappedLingerxStoryMessages as sm } from "./wrapped-story.messages";

/* ───────────────────────── Viewport & Shared Helpers ───────────────────────── */

export interface HorizonVp {
  readonly w: number;
  readonly h: number;
  readonly m: number;
  readonly portrait: boolean;
  readonly top: number;
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function readDesktopTopInset(): number {
  if (typeof document === "undefined") return 0;
  const chrome = document.documentElement.getAttribute("data-desktop-chrome");
  if (chrome === "inset") return 38;
  return 0;
}

export function computeHorizonVp(
  w: number,
  h: number,
  hasSampleStrip = false,
): HorizonVp {
  const safeW = Math.max(320, w || 1280);
  const safeH = Math.max(480, h || 800);
  const portrait = safeW < safeH;
  const inset = hasSampleStrip ? 0 : readDesktopTopInset();
  const baseTop = portrait
    ? clampNum(54, safeH * 0.078, 84)
    : clampNum(44, safeH * 0.072, 82);
  return {
    w: safeW,
    h: safeH,
    portrait,
    m: clampNum(24, safeW * 0.044, 88),
    top: Math.round(baseTop + inset),
  };
}

export function transportBottom(h: number): number {
  return clampNum(16, h * 0.03, 28);
}

export function delayStyle(ms: number): CSSProperties {
  return { "--d": `${Math.round(ms)}ms` } as CSSProperties;
}

const easeOutQuart = (t: number) => 1 - (1 - t) ** 4;
const easeInOutQuad = (t: number) =>
  t < 0.5 ? 2 * t * t : 1 - (2 - 2 * t) ** 2 / 2;

const headlineSize = ({ w, h, portrait }: HorizonVp) =>
  portrait
    ? clampNum(32, Math.min(w * 0.11, h * 0.058), 72)
    : clampNum(38, Math.min(w * 0.058, h * 0.104), 118);

const labelSize = (vp: HorizonVp) =>
  vp.portrait ? 13 : clampNum(13, vp.w * 0.0112, 18);

const tagSize = (vp: HorizonVp) =>
  vp.portrait ? 22 : clampNum(22, vp.w * 0.024, 42);

function smoothCatmullRomPath(
  pts: readonly (readonly [number, number])[],
): string {
  if (pts.length === 0) return "";
  const lowest = Math.max(...pts.map(([, y]) => y));
  const yClamp = (value: number) => Math.min(value, lowest).toFixed(1);
  let out = `M${pts[0]![0]},${pts[0]![1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
    out += ` C${(p1[0] + (p2[0] - p0[0]) / 6).toFixed(1)},${yClamp(p1[1] + (p2[1] - p0[1]) / 6)} ${(p2[0] - (p3[0] - p1[0]) / 6).toFixed(1)},${yClamp(p2[1] - (p3[1] - p1[1]) / 6)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return out;
}

function KeyAccent({ children }: { readonly children: ReactNode }) {
  return (
    <span style={{ color: "var(--lxw-h-accent)", display: "inline-block" }}>
      {children}
    </span>
  );
}

/**
 * Direct-DOM requestAnimationFrame count-up so numbers tick smoothly at 60/120fps
 * without causing React re-renders during slide animations.
 */
function AnimatedCount({
  to,
  ms = 140,
  dur = 1000,
  ease = easeOutQuart,
  fmt,
  privacy = false,
}: {
  readonly to: number;
  readonly ms?: number;
  readonly dur?: number;
  readonly ease?: (t: number) => number;
  readonly fmt: (v: number) => string;
  readonly privacy?: boolean;
}) {
  const spanRef = useRef<HTMLSpanElement>(null);
  const fmtRef = useRef(fmt);
  const initial = prefersReducedMotion() || privacy ? to : 0;

  useEffect(() => {
    fmtRef.current = fmt;
  }, [fmt]);

  useEffect(() => {
    const el = spanRef.current;
    if (!el) return;
    if (privacy) {
      el.textContent = "•••";
      return;
    }
    if (prefersReducedMotion()) {
      el.textContent = fmtRef.current(to);
      return;
    }
    let raf = 0;
    let start = 0;
    let lastText = el.textContent ?? "";
    const tick = (now: number) => {
      if (!start) start = now;
      const t = clampNum(0, (now - start - ms) / dur, 1);
      const nextText = fmtRef.current(to * ease(t));
      if (nextText !== lastText) {
        lastText = nextText;
        el.textContent = nextText;
      }
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [to, ms, dur, ease, privacy]);

  return (
    <span ref={spanRef} style={{ fontVariantNumeric: "tabular-nums" }}>
      {privacy ? "•••" : fmt(initial)}
    </span>
  );
}

function SlideLabel({
  vp,
  strong = false,
  style,
  children,
}: {
  readonly vp: HorizonVp;
  readonly strong?: boolean;
  readonly style?: CSSProperties;
  readonly children: ReactNode;
}) {
  return (
    <span
      style={{
        fontSize: labelSize(vp),
        fontWeight: 600,
        lineHeight: 1.22,
        letterSpacing: "-0.01em",
        whiteSpace: "nowrap",
        color: strong ? "var(--lxw-h-ink)" : "var(--lxw-h-dim)",
        ...style,
      }}
    >
      {children}
    </span>
  );
}

function SlideFrame({
  vp,
  title,
  line,
  bleed = false,
  children,
}: {
  readonly vp: HorizonVp;
  readonly title: ReactNode;
  readonly line?: ReactNode;
  readonly bleed?: boolean;
  readonly children: ReactNode;
}) {
  const { h, m, portrait } = vp;
  return (
    <div
      className="lxw-h-abs"
      style={{
        inset: `${vp.top}px 0 ${Math.round(transportBottom(h) + 52 + (portrait ? 20 : 18))}px`,
        display: "flex",
        flexDirection: "column",
      }}
    >
      <div style={{ padding: `0 ${m}px`, flex: "none" }}>
        <h2
          style={{
            margin: 0,
            marginLeft: "-0.03em",
            fontSize: headlineSize(vp),
            fontWeight: 700,
            lineHeight: 1.03,
            letterSpacing: "-0.048em",
            textWrap: "balance",
            maxWidth: portrait ? undefined : "15.5em",
          }}
        >
          <span className="lxw-h-mask">
            <span className="lxw-h-up" style={delayStyle(100)}>
              {title}
            </span>
          </span>
        </h2>
        {line ? (
          <div
            className="lxw-h-fade"
            style={{
              marginTop: portrait ? 12 : clampNum(10, h * 0.018, 20),
              ...delayStyle(280),
            }}
          >
            <p className="lxw-h-statement">{line}</p>
          </div>
        ) : null}
      </div>
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          marginTop: clampNum(16, h * 0.032, 38),
          padding: bleed ? undefined : `0 ${m}px`,
        }}
      >
        {children}
      </div>
    </div>
  );
}

function AxisRow({
  vp,
  labels,
  strong,
}: {
  readonly vp: HorizonVp;
  readonly labels: readonly string[];
  readonly strong?: ReadonlySet<number>;
}) {
  if (labels.length === 0) return null;
  const room = (vp.w - vp.m * 2) / labels.length;
  const longest = Math.max(...labels.map((l) => l.length));
  const every = Math.max(
    1,
    Math.ceil((longest * labelSize(vp) * 0.62 + 8) / Math.max(12, room)),
  );
  const nearStrong = (idx: number) =>
    strong !== undefined &&
    [...strong].some((at) => at !== idx && Math.abs(at - idx) < every);

  return (
    <div style={{ display: "flex", flex: "none", marginTop: 10 }}>
      {labels.map((label, idx) => (
        <span
          key={`${label}_${idx}`}
          style={{
            flex: 1,
            minWidth: 0,
            display: "flex",
            justifyContent: "center",
          }}
        >
          {strong?.has(idx) || (idx % every === 0 && !nearStrong(idx)) ? (
            <SlideLabel strong={strong?.has(idx) ?? false} vp={vp}>
              {label}
            </SlideLabel>
          ) : null}
        </span>
      ))}
    </div>
  );
}

function useFamilyLabel() {
  const { t } = useTranslation();
  return (family: WrappedModelFamily): string => {
    switch (family) {
      case "local":
        return t(sm.familyLocal);
      case "claude":
        return t(sm.familyClaude);
      case "openai":
        return t(sm.familyOpenAI);
      case "gemini":
        return t(sm.familyGemini);
      case "other":
        return t(sm.familyOther);
    }
  };
}

export interface HorizonSlideProps {
  readonly vm: HorizonStoryViewModel;
  readonly vp: HorizonVp;
  readonly look: SlideLook;
  readonly privacy: boolean;
}

/* ==========================================================================
   Slide 1: Start / Daily Activity Waveform (#F3F0E8 + #153CC6)
   ========================================================================== */

export function HorizonStartSlide({ vm, vp, privacy }: HorizonSlideProps) {
  const { language, t } = useTranslation();
  const { daily, since, summary } = vm;
  const totalEvents = summary.meta.totalEvents || summary.rhythm.totalMessages;

  const bars = useMemo(() => {
    if (daily.length === 0) return [1, 2, 3, 2, 4, 3];
    const maxBars = Math.min(
      daily.length,
      Math.floor(vp.w / (vp.portrait ? 4.5 : 5.5)),
    );
    if (daily.length <= maxBars) return daily.map((d) => d.count);
    const out = Array.from({ length: maxBars }, () => 0);
    daily.forEach((d, idx) => {
      const slot = Math.min(
        maxBars - 1,
        Math.floor((idx / daily.length) * maxBars),
      );
      out[slot] = Math.max(out[slot]!, d.count);
    });
    return out;
  }, [daily, vp.portrait, vp.w]);

  const peakVal = Math.max(1, ...bars);
  const peakIdx = bars.indexOf(peakVal);
  const firstLabel = since
    ? formatStoryShortDay(since, language)
    : daily[0]
      ? formatStoryShortDay(daily[0].day, language)
      : "";
  const lastLabel = daily.at(-1)
    ? formatStoryShortDay(daily.at(-1)!.day, language)
    : "";

  return (
    <SlideFrame
      bleed
      line={t(sm.startLine, {
        messages: privacy
          ? "•••"
          : formatStoryCount(summary.rhythm.totalMessages, language),
        agentRuns: privacy
          ? "•••"
          : formatStoryCount(summary.rhythm.totalAgentRuns, language),
        days: privacy
          ? "••"
          : formatStoryCount(summary.meta.activeDays, language),
      })}
      title={(() => {
        const template =
          since && !privacy
            ? t(sm.startTitleYear, {
                count: "__CNT__",
                date: formatStoryLongDay(since, language),
              })
            : t(sm.startTitlePeriod, { count: "__CNT__" });
        const [pre, tail = ""] = template.split("__CNT__");
        return (
          <>
            {pre}
            <KeyAccent>
              <AnimatedCount
                dur={1300}
                fmt={(n) => formatStoryCount(n, language)}
                privacy={privacy}
                to={totalEvents}
              />
            </KeyAccent>
            {tail}
          </>
        );
      })()}
      vp={vp}
    >
      <div
        aria-hidden="true"
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          alignItems: "flex-end",
          gap: vp.portrait ? 1.5 : 2,
          borderBottom: "4px solid var(--lxw-h-ink)",
        }}
      >
        {bars.map((val, idx) => (
          <span
            className="lxw-h-growy"
            key={idx}
            style={{
              flex: 1,
              height:
                val === 0
                  ? 0
                  : `${Math.max(2, (val / peakVal) ** 0.78 * 100)}%`,
              background:
                idx === peakIdx && !privacy
                  ? "var(--lxw-h-accent)"
                  : "var(--lxw-h-ink)",
              ...delayStyle(
                180 + Math.round((idx / Math.max(1, bars.length)) * 520),
              ),
            }}
          />
        ))}
      </div>
      <div
        className="lxw-h-fade"
        style={{
          display: "flex",
          justifyContent: "space-between",
          padding: `10px ${vp.m}px 0`,
          ...delayStyle(680),
        }}
      >
        <SlideLabel strong style={{ color: "var(--lxw-h-accent)" }} vp={vp}>
          {privacy ? "••••" : firstLabel || t(sm.startCaption)}
        </SlideLabel>
        {lastLabel && !privacy ? (
          <SlideLabel vp={vp}>{lastLabel}</SlideLabel>
        ) : null}
      </div>
    </SlideFrame>
  );
}

/* ==========================================================================
   Slide 2: Model Family Mix Stacked Columns (#0F1117 + family accents)
   ========================================================================== */

export function HorizonFamiliesSlide({ vm, vp, privacy }: HorizonSlideProps) {
  const { language, t } = useTranslation();
  const familyLabel = useFamilyLabel();
  const data = vm.families!;
  const { buckets, first, leaders, switches, shownFamilies } = data;
  const roomy = (vp.w - vp.m * 2) / Math.max(1, buckets.length) > 48;
  const legendSize = vp.portrait ? 15 : clampNum(16, vp.w * 0.016, 26);

  const renderFamilySpan = (fam: WrappedModelFamily, suffix = "") => (
    <span style={{ whiteSpace: "nowrap" }}>
      <span
        style={{
          color: familyColor(fam, true),
          display: "inline-flex",
          alignItems: "baseline",
          gap: "0.18em",
          whiteSpace: "nowrap",
        }}
      >
        <FamilyLogo
          family={fam}
          style={{
            width: "0.72em",
            height: "0.72em",
            verticalAlign: "-0.04em",
          }}
        />
        <span>{familyLabel(fam)}</span>
      </span>
      {suffix}
    </span>
  );

  const splitLeadingPunctuation = (raw: string): readonly [string, string] => {
    const match = /^([?？.。!！,，:：]+)(.*)$/u.exec(raw);
    return match ? [match[1] ?? "", match[2] ?? ""] : ["", raw];
  };

  const titleNode = (() => {
    if (leaders.length < 2 || switches === 0) {
      const parts = t(sm.familiesStuckTitle, { family: "__FAM__" }).split(
        "__FAM__",
      );
      const [punct, rest] = splitLeadingPunctuation(parts[1] ?? "");
      return (
        <>
          {parts[0]}
          {renderFamilySpan(first, punct)}
          {rest}
        </>
      );
    }
    const raw =
      switches === 1
        ? t(sm.familiesSwitchedOnceTitle, {
            first: "__F1__",
            second: "__F2__",
          })
        : switches === 2
          ? t(sm.familiesSwitchedTwiceTitle, {
              first: "__F1__",
              second: "__F2__",
            })
          : t(sm.familiesSwitchedManyTitle, {
              first: "__F1__",
              second: "__F2__",
              count: formatStoryCount(switches, language),
            });
    const [pre, rest = ""] = raw.split("__F1__");
    const [mid, tail = ""] = rest.split("__F2__");
    const [punct, afterPunct] = splitLeadingPunctuation(tail);
    return (
      <>
        {pre}
        {renderFamilySpan(leaders[0]!)}
        {mid}
        {renderFamilySpan(leaders[1]!, punct)}
        {afterPunct}
      </>
    );
  })();

  return (
    <SlideFrame line={t(sm.familiesLine)} title={titleNode} vp={vp}>
      <div
        className="lxw-h-fade"
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: vp.portrait ? "6px 16px" : "8px 26px",
          marginBottom: vp.portrait ? 12 : 18,
          ...delayStyle(380),
        }}
      >
        {shownFamilies.map((fam) => (
          <span
            key={fam}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "0.4em",
              fontSize: legendSize,
              color: familyColor(fam, true),
            }}
          >
            <FamilyLogo family={fam} />
            <SlideLabel strong style={{ fontSize: legendSize }} vp={vp}>
              {familyLabel(fam)}
            </SlideLabel>
          </span>
        ))}
      </div>

      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          gap: vp.portrait ? 4 : 8,
        }}
      >
        {buckets.map((bucket, idx) => {
          const lead = leadingFamilyOfShares(bucket.shares);
          return (
            <div
              className="lxw-h-growy"
              key={bucket.start}
              style={{
                flex: 1,
                minWidth: 0,
                display: "flex",
                flexDirection: "column-reverse",
                gap: 3,
                ...delayStyle(200 + idx * 45),
              }}
            >
              {MODEL_FAMILIES.filter((fam) => bucket.shares[fam] > 0.005).map(
                (fam) => {
                  const share = bucket.shares[fam];
                  return (
                    <span
                      key={fam}
                      style={{
                        flex: `${share} 0 0`,
                        minHeight: 3,
                        borderRadius: vp.portrait ? 4 : 7,
                        background: privacy
                          ? "rgba(255,255,255,.22)"
                          : familyColor(fam, true),
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        overflow: "hidden",
                      }}
                    >
                      {roomy && fam === lead && share >= 0.16 && !privacy ? (
                        <SlideLabel
                          style={{ color: "#111319", fontWeight: 700 }}
                          vp={vp}
                        >
                          {formatStoryPercent(share, language)}
                        </SlideLabel>
                      ) : null}
                    </span>
                  );
                },
              )}
            </div>
          );
        })}
      </div>

      <AxisRow
        labels={buckets.map((b) =>
          formatStoryShortPeriod(b.start, vm.period, language),
        )}
        vp={vp}
      />
    </SlideFrame>
  );
}

/* ==========================================================================
   Slide 3: Main Model Sweeping Daily Gantt (#E4E9F7 + #B4461F)
   ========================================================================== */

export function HorizonMainModelSlide({ vm, vp, privacy }: HorizonSlideProps) {
  const { language, t } = useTranslation();
  const data = vm.mainModel!;
  const rows = data.ranking.slice(0, vp.h < 620 ? 4 : vp.portrait ? 5 : 5);
  const top = rows[0]!;
  const second = rows[1];
  const topDisplay = privacy ? "•••" : shortModelDisplayName(top.model);
  const topColor = familyColor(top.family, false);
  const modelColW = clampNum(168, vp.w * 0.22, 300);

  const firstDayMs = data.days[0] ? Date.parse(data.days[0].day) : 0;
  const lastDayMs = data.days.at(-1) ? Date.parse(data.days.at(-1)!.day) : 0;
  const spanDays = Math.max(
    1,
    Math.round((lastDayMs - firstDayMs) / 86_400_000) + 1,
  );
  const maxRuns = Math.max(1, ...rows.map((r) => r.runs));

  const titleParts = (
    data.hasDailyGantt
      ? t(sm.mainModelTitleDays, { model: "__MOD__", days: "__NUM__" })
      : t(sm.mainModelTitleRuns, { model: "__MOD__", runs: "__NUM__" })
  ).split("__MOD__");
  const [afterModelA, afterModelB = ""] = (titleParts[1] ?? "").split(
    "__NUM__",
  );

  return (
    <SlideFrame
      line={
        second
          ? second.days === top.days && data.hasDailyGantt
            ? t(sm.mainModelTiedLine, {
                second: privacy ? "•••" : shortModelDisplayName(second.model),
              })
            : t(sm.mainModelRunnerUpLine, {
                second: privacy ? "•••" : shortModelDisplayName(second.model),
                total: privacy
                  ? "•••"
                  : formatStoryCount(
                      vm.summary.localAutonomy.localRuns +
                        vm.summary.localAutonomy.cloudRuns,
                      language,
                    ),
              })
          : undefined
      }
      title={
        <>
          {titleParts[0]}
          <span
            style={{
              color: topColor,
              display: "inline-flex",
              alignItems: "baseline",
              gap: "0.16em",
            }}
          >
            <FamilyLogo
              family={top.family}
              style={{
                width: "0.72em",
                height: "0.72em",
                verticalAlign: "-0.04em",
              }}
            />
            <span>{topDisplay}</span>
          </span>
          {afterModelA}
          <AnimatedCount
            dur={1400}
            fmt={(n) => formatStoryCount(n, language)}
            privacy={privacy}
            to={data.hasDailyGantt ? top.days : top.runs}
          />
          {afterModelB}
        </>
      }
      vp={vp}
    >
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          gap: vp.portrait ? 12 : clampNum(10, vp.h * 0.018, 18),
        }}
      >
        {rows.map((row, rowIdx) => {
          const color = familyColor(row.family, false);
          const rowDays = data.days.filter((d) => d.model === row.model);
          return (
            <div
              key={row.model}
              style={{
                flex: 1,
                minHeight: 0,
                display: "flex",
                flexDirection: vp.portrait ? "column" : "row",
                alignItems: vp.portrait ? "stretch" : "center",
                gap: vp.portrait ? 5 : 20,
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 10,
                  width: vp.portrait ? undefined : modelColW,
                  flex: "none",
                }}
              >
                <SlideLabel
                  strong
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "0.4em",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    fontSize: labelSize(vp) + (vp.portrait ? 1 : 2),
                  }}
                  vp={vp}
                >
                  <FamilyLogo family={row.family} style={{ color }} />
                  <span
                    style={{ overflow: "hidden", textOverflow: "ellipsis" }}
                  >
                    {privacy
                      ? `#${rowIdx + 1}`
                      : shortModelDisplayName(row.model)}
                  </span>
                </SlideLabel>
                <SlideLabel
                  style={{ fontSize: labelSize(vp) + (vp.portrait ? 1 : 2) }}
                  vp={vp}
                >
                  {privacy
                    ? "••"
                    : data.hasDailyGantt
                      ? `${formatStoryCount(row.days, language)}${t(sm.mainModelDayUnit)}`
                      : formatStoryCount(row.runs, language)}
                </SlideLabel>
              </div>
              <div
                style={{
                  position: "relative",
                  flex: 1,
                  minHeight: vp.portrait ? 22 : 0,
                  alignSelf: "stretch",
                  borderRadius: 6,
                  overflow: "hidden",
                  background: "rgba(16,20,42,.08)",
                }}
              >
                {data.hasDailyGantt ? (
                  rowDays.map((entry) => {
                    const at = Math.round(
                      (Date.parse(entry.day) - firstDayMs) / 86_400_000,
                    );
                    return (
                      <span
                        className="lxw-h-day"
                        key={entry.day}
                        style={{
                          position: "absolute",
                          top: 0,
                          bottom: 0,
                          left: `${(at / spanDays) * 100}%`,
                          width: `calc(${100 / spanDays}% + 0.8px)`,
                          background: privacy ? "rgba(16,20,42,.28)" : color,
                          ...delayStyle(
                            260 + Math.round((at / spanDays) * 1600),
                          ),
                        }}
                      />
                    );
                  })
                ) : (
                  <span
                    className="lxw-h-run"
                    style={{
                      position: "absolute",
                      top: 0,
                      bottom: 0,
                      left: 0,
                      width: `${Math.max(4, (row.runs / maxRuns) * 100)}%`,
                      background: privacy ? "rgba(16,20,42,.28)" : color,
                      borderRadius: 6,
                      ...delayStyle(260 + rowIdx * 120),
                    }}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>

      {data.hasDailyGantt && data.days.length >= 2 ? (
        <div
          style={{
            display: "flex",
            flex: "none",
            justifyContent: "space-between",
            marginTop: 10,
            marginLeft: vp.portrait ? 0 : modelColW + 20,
          }}
        >
          <SlideLabel vp={vp}>
            {formatStoryShortDay(data.days[0]!.day, language)}
          </SlideLabel>
          <SlideLabel vp={vp}>
            {formatStoryShortDay(data.days.at(-1)!.day, language)}
          </SlideLabel>
        </div>
      ) : null}
    </SlideFrame>
  );
}

/* ==========================================================================
   Slide 4: Model Volume Engraved Stacks (#082A20 + #6EE7B7)
   ========================================================================== */

export function HorizonVolumeSlide({ vm, vp, privacy }: HorizonSlideProps) {
  const { language, t } = useTranslation();
  const vol = vm.volume!;
  const maxVal = Math.max(1, ...vol.columns.map((c) => c.value));
  const maxLayers = vp.portrait ? 16 : 24;
  const la = vm.summary.localAutonomy;
  const localPct = formatStoryPercent(la.localRatio, language);
  const symbol = vol.mode === "tokens" ? "T" : "⚡";

  const titleParts = (
    vol.mode === "tokens"
      ? t(sm.volumeTitleTokens, { tokens: "__VAL__" })
      : t(sm.volumeTitleRuns, { runs: "__VAL__" })
  ).split("__VAL__");

  return (
    <SlideFrame
      line={
        la.localRatio >= 0.5
          ? t(sm.volumeLineLocalMajority, {
              percent: privacy ? "••%" : localPct,
              localRuns: privacy
                ? "•••"
                : formatStoryCount(la.localRuns, language),
            })
          : t(sm.volumeLineBalanced, {
              localRuns: privacy
                ? "•••"
                : formatStoryCount(la.localRuns, language),
              cloudRuns: privacy
                ? "•••"
                : formatStoryCount(la.cloudRuns, language),
            })
      }
      title={
        <>
          {titleParts[0]}
          <KeyAccent>
            <AnimatedCount
              dur={1200}
              fmt={(n) =>
                vol.mode === "tokens"
                  ? formatStoryTokens(n, language)
                  : formatStoryCount(n, language)
              }
              privacy={privacy}
              to={vol.total}
            />
          </KeyAccent>
          {titleParts[1]}
        </>
      }
      vp={vp}
    >
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          justifyContent: "flex-end",
        }}
      >
        <div
          style={{
            display: "grid",
            gridTemplateColumns: vp.portrait
              ? "repeat(2, minmax(0, 1fr))"
              : `repeat(${vol.columns.length}, minmax(0, 1fr))`,
            gap: vp.portrait ? "20px 16px" : clampNum(18, vp.w * 0.024, 34),
            alignItems: "end",
            borderBottom: "2px solid rgba(247,243,232,.2)",
            paddingBottom: 2,
          }}
        >
          {vol.columns.map((col, idx) => {
            const layers = Math.max(
              3,
              Math.round((col.value / maxVal) * maxLayers),
            );
            const label =
              col.key === "__rest__"
                ? t(sm.volumeRestLabel)
                : privacy
                  ? `#${idx + 1}`
                  : col.label;
            return (
              <div
                key={col.key}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "flex-end",
                  minWidth: 0,
                }}
              >
                <div
                  className="lxw-h-fade"
                  style={{
                    marginBottom: 8,
                    fontSize: vp.portrait ? 20 : clampNum(20, vp.w * 0.022, 34),
                    fontWeight: 700,
                    letterSpacing: "-0.04em",
                    fontVariantNumeric: "tabular-nums",
                    color:
                      col.family === null
                        ? "var(--lxw-h-dim)"
                        : "var(--lxw-h-ink)",
                    ...delayStyle(320 + idx * 90),
                  }}
                >
                  {privacy
                    ? "•••"
                    : vol.mode === "tokens"
                      ? formatStoryTokens(col.value, language)
                      : formatStoryCount(col.value, language)}
                </div>
                <div
                  className="lxw-h-growy"
                  style={{ width: "100%", ...delayStyle(180 + idx * 90) }}
                >
                  <ComputeStackArt
                    badgeSymbol={symbol}
                    id={`${idx}`}
                    layers={layers}
                    muted={col.family === null}
                  />
                </div>
                <div
                  className="lxw-h-fade"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "0.35em",
                    paddingTop: 10,
                    fontSize: vp.portrait ? 13 : clampNum(13, vp.w * 0.012, 18),
                    fontWeight: 600,
                    color: "var(--lxw-h-ink)",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    ...delayStyle(420 + idx * 70),
                  }}
                >
                  {col.family ? (
                    <span
                      style={{
                        color: "var(--lxw-h-accent)",
                        display: "inline-flex",
                        flexShrink: 0,
                      }}
                    >
                      <FamilyLogo family={col.family} />
                    </span>
                  ) : null}
                  <span
                    style={{ overflow: "hidden", textOverflow: "ellipsis" }}
                  >
                    {label}
                  </span>
                  <span
                    style={{
                      color: "var(--lxw-h-dim)",
                      fontWeight: 500,
                      flexShrink: 0,
                    }}
                  >
                    {privacy ? "••%" : formatStoryPercent(col.share, language)}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </SlideFrame>
  );
}

/* ==========================================================================
   Slide 5: Connected Hardware & Local Purity (#FFD02E + #1B33D1)
   ========================================================================== */

export function HorizonHardwareSlide({ vm, vp, privacy }: HorizonSlideProps) {
  const { language, t } = useTranslation();
  const la = vm.summary.localAutonomy;
  const hasModels = vm.summary.meta.coverage.hasModelUsage;
  const localPct = formatStoryPercent(la.localRatio, language);

  const items = useMemo(() => {
    if (vm.devices.length > 0) return vm.devices;
    return [
      {
        id: "default_local",
        label: t(sm.hardwareDefaultDevice),
        kind: "laptop" as const,
        status: "online",
        lit: hasModels ? la.localRatio : 0.85,
        scale: 1,
      },
    ];
  }, [hasModels, la.localRatio, t, vm.devices]);

  const alone = items.length === 1;
  const gap = vp.portrait ? 12 : clampNum(24, vp.w * 0.045, 76);
  const wideSum = items.reduce(
    (sum, item) => sum + deviceAspect(item.kind) * item.scale,
    0,
  );
  const tallest = vp.portrait
    ? alone
      ? Math.min(vp.h * 0.34, (vp.w - 2 * vp.m) / deviceAspect(items[0]!.kind))
      : Math.min((vp.h * 0.44) / items.length, (vp.w * 0.36) / 1.55)
    : Math.min(
        vp.h * (alone ? 0.38 : 0.32),
        (vp.w - 2 * vp.m - gap * Math.max(0, items.length - 1)) /
          Math.max(1, wideSum),
      );

  const deviceKindLabel = (kind: (typeof items)[number]["kind"]): string => {
    switch (kind) {
      case "desktop":
        return t(sm.deviceKindDesktop);
      case "laptop":
        return t(sm.deviceKindLaptop);
      case "server":
        return t(sm.deviceKindServer);
      case "mobile":
        return t(sm.deviceKindMobile);
    }
  };

  const titleNode = (() => {
    if (items.length > 1) {
      const parts = t(sm.hardwareTitleMulti, { count: "__CNT__" }).split(
        "__CNT__",
      );
      return (
        <>
          {parts[0]}
          <KeyAccent>{formatStoryCount(items.length, language)}</KeyAccent>
          {parts[1]}
        </>
      );
    }
    if (hasModels) {
      const parts = t(sm.hardwareTitlePure, { percent: "__PCT__" }).split(
        "__PCT__",
      );
      return (
        <>
          {parts[0]}
          <KeyAccent>{privacy ? "••%" : localPct}</KeyAccent>
          {parts[1]}
        </>
      );
    }
    const parts = t(sm.hardwareTitleSingle, { device: "__DEV__" }).split(
      "__DEV__",
    );
    return (
      <>
        {parts[0]}
        <KeyAccent>{privacy ? "•••" : items[0]!.label}</KeyAccent>
        {parts[1]}
      </>
    );
  })();

  return (
    <SlideFrame
      line={t(sm.hardwareLine, {
        localRuns: privacy ? "•••" : formatStoryCount(la.localRuns, language),
        cloudRuns: privacy ? "•••" : formatStoryCount(la.cloudRuns, language),
      })}
      title={titleNode}
      vp={vp}
    >
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: vp.portrait ? "column" : "row",
          alignItems: vp.portrait ? "stretch" : "flex-end",
          justifyContent: vp.portrait
            ? "space-evenly"
            : alone
              ? "flex-start"
              : "center",
          gap,
        }}
      >
        {items.map((dev, idx) => {
          const side = vp.portrait ? !alone : alone;
          return (
            <div
              className="lxw-h-fade"
              key={dev.id}
              style={{
                display: "flex",
                flexDirection: side ? "row" : "column",
                alignItems: "center",
                gap: side ? (vp.portrait ? 18 : gap) : 14,
                minWidth: 0,
                ...delayStyle(180 + idx * 110),
              }}
            >
              <div
                style={{
                  flex: "none",
                  display: "flex",
                  justifyContent: "center",
                  width: vp.portrait && !alone ? vp.w * 0.38 : undefined,
                }}
              >
                <DevicePixelArt
                  delayMs={380 + idx * 100}
                  height={Math.max(48, tallest * dev.scale)}
                  kind={dev.kind}
                  lit={privacy ? 0.5 : dev.lit}
                />
              </div>
              <div
                style={{
                  minWidth: 0,
                  textAlign: side ? "left" : "center",
                  fontWeight: 600,
                  lineHeight: 1.24,
                  fontSize: clampNum(14, vp.w * 0.0125, 19),
                }}
              >
                <div
                  style={{
                    color: "var(--lxw-h-dim)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    maxWidth: side
                      ? undefined
                      : clampNum(140, vp.w * 0.22, 280),
                  }}
                >
                  {privacy ? `Device ${idx + 1}` : dev.label}
                </div>
                <div
                  style={{
                    fontSize: alone
                      ? clampNum(36, vp.w * 0.044, 72)
                      : clampNum(22, vp.w * 0.024, 38),
                    fontWeight: 700,
                    letterSpacing: "-0.04em",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {privacy ? "••%" : formatStoryPercent(dev.lit, language)}
                </div>
                <div style={{ color: "var(--lxw-h-accent)" }}>
                  {deviceKindLabel(dev.kind)}
                </div>
              </div>
            </div>
          );
        })}
      </div>
      <div style={{ flex: "none", paddingTop: clampNum(10, vp.h * 0.02, 20) }}>
        <SlideLabel style={{ whiteSpace: "normal" }} vp={vp}>
          {t(sm.hardwareFootnote)}
        </SlideLabel>
      </div>
    </SlideFrame>
  );
}

/* ==========================================================================
   Slide 6: Crew Collaboration Sankey Flow (#04392C + #7CF3C2)
   ========================================================================== */

const FLOW_PALETTE = [
  "#F08A5D",
  "#7CF3C2",
  "#93C5FD",
  "#F9A8D4",
  "#FDE68A",
] as const;

export function HorizonCrewFlowSlide({ vm, vp, privacy }: HorizonSlideProps) {
  const { language, t } = useTranslation();
  const flows = vm.agentFlows;
  const [pointed, setPointed] = useState<string | null>(null);
  const top = flows[0]!;

  const displayName = (raw: string, idx: number) =>
    privacy ? `Agent ${idx + 1}` : agentDisplayName(raw, t);

  const layout = useMemo(() => {
    interface FlowNode {
      readonly name: string;
      readonly count: number;
    }
    const buildSide = (side: "fromName" | "toName") => {
      const map = new Map<string, number>();
      for (const edge of flows) {
        map.set(edge[side], (map.get(edge[side]) ?? 0) + edge.count);
      }
      const first = top[side];
      const list: FlowNode[] = [...map.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort(
          (a, b) =>
            Number(b.name === first) - Number(a.name === first) ||
            b.count - a.count,
        );
      const total = Math.max(
        1,
        list.reduce((acc, n) => acc + n.count, 0),
      );
      const gap = 28;
      const least = vp.portrait ? 78 : 88;
      const raw = list.map((n) => Math.max(least, (n.count / total) * 1000));
      const scale =
        (1000 - gap * Math.max(0, list.length - 1)) /
        Math.max(
          1,
          raw.reduce((acc, h) => acc + h, 0),
        );
      let y = 0;
      return new Map(
        list.map((node, i) => {
          const height = raw[i]! * scale;
          const entry = { ...node, y, height, used: 0 };
          y += height + gap;
          return [node.name, entry] as const;
        }),
      );
    };

    const left = buildSide("fromName");
    const right = buildSide("toName");
    const ribbons = flows.map((edge, idx) => {
      const a = left.get(edge.fromName)!;
      const b = right.get(edge.toName)!;
      const ah = (edge.count / Math.max(1, a.count)) * a.height;
      const bh = (edge.count / Math.max(1, b.count)) * b.height;
      const ay = a.y + a.used;
      const by = b.y + b.used;
      a.used += ah;
      b.used += bh;
      return {
        key: `${edge.fromName}>${edge.toName}`,
        edge,
        main: idx === 0,
        ay,
        ah,
        by,
        bh,
        color: FLOW_PALETTE[idx % FLOW_PALETTE.length]!,
        path: `M0,${ay} C500,${ay} 500,${by} 1000,${by} V${by + bh} C500,${by + bh} 500,${ay + ah} 0,${ay + ah} Z`,
      };
    });
    const mainRibbon = ribbons[0];
    return {
      left,
      right,
      ribbons,
      mainLeftBand: mainRibbon
        ? ([mainRibbon.ay, mainRibbon.ay + mainRibbon.ah] as const)
        : null,
      mainRightBand: mainRibbon
        ? ([mainRibbon.by, mainRibbon.by + mainRibbon.bh] as const)
        : null,
    };
  }, [flows, top, vp.portrait]);

  const activeRibbon = layout.ribbons.find((r) => r.key === pointed);
  const topLit = activeRibbon === undefined || activeRibbon.main;

  const fromLabel = displayName(top.fromName, 0);
  const toLabel = displayName(top.toName, 1);
  const titleParts = t(sm.crewFlowTitle, {
    to: "__TO__",
    from: "__FROM__",
  }).split("__TO__");
  const [mid, tail = ""] = (titleParts[1] ?? "").split("__FROM__");

  return (
    <SlideFrame
      line={
        activeRibbon
          ? t(sm.crewFlowLineHover, {
              from: privacy
                ? "Agent A"
                : agentDisplayName(activeRibbon.edge.fromName, t),
              to: privacy
                ? "Agent B"
                : agentDisplayName(activeRibbon.edge.toName, t),
              count: privacy
                ? "••"
                : formatStoryCount(activeRibbon.edge.count, language),
            })
          : t(sm.crewFlowLineDefault, {
              from: fromLabel,
              to: toLabel,
              count: privacy ? "••" : formatStoryCount(top.count, language),
            })
      }
      title={
        <>
          {titleParts[0]}
          <KeyAccent>{toLabel}</KeyAccent>
          {mid}
          <span style={{ color: "#F08A5D" }}>{fromLabel}</span>
          {tail}
        </>
      }
      vp={vp}
    >
      <div
        aria-label={t(sm.crewFlowAria)}
        role="img"
        style={{
          position: "relative",
          flex: 1,
          minHeight: 0,
          overflow: "hidden",
          borderRadius: vp.portrait ? 8 : 12,
        }}
      >
        <svg
          className="lxw-h-reveal"
          preserveAspectRatio="none"
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            ...delayStyle(160),
          }}
          viewBox="0 0 1000 1000"
        >
          {layout.ribbons.map((ribbon) => (
            <path
              d={ribbon.path}
              fill={ribbon.color}
              fillOpacity={
                activeRibbon
                  ? activeRibbon.key === ribbon.key
                    ? 1
                    : 0.14
                  : ribbon.main
                    ? 1
                    : 0.36
              }
              key={ribbon.key}
              onClick={() =>
                setPointed((prev) => (prev === ribbon.key ? null : ribbon.key))
              }
              onPointerEnter={(e) => {
                if (e.pointerType === "mouse") setPointed(ribbon.key);
              }}
              onPointerLeave={() => setPointed(null)}
              style={{
                transition: "fill-opacity 180ms ease",
                cursor: "pointer",
              }}
            />
          ))}
        </svg>

        {[
          {
            side: layout.left,
            align: "left" as const,
            mainBand: layout.mainLeftBand,
          },
          {
            side: layout.right,
            align: "right" as const,
            mainBand: layout.mainRightBand,
          },
        ].map(({ side, align, mainBand }) =>
          [...side.values()].map((node, idx) => {
            const midY = node.y + node.height / 2;
            const onBrightMain =
              idx === 0 &&
              topLit &&
              mainBand !== null &&
              midY >= mainBand[0] &&
              midY <= mainBand[1];
            return (
              <div
                className="lxw-h-lit"
                key={`${align}_${node.name}`}
                style={{
                  position: "absolute",
                  pointerEvents: "none",
                  top: `${midY / 10}%`,
                  transform: "translateY(-50%)",
                  [align]: vp.portrait ? 10 : 18,
                  display: "flex",
                  alignItems: "baseline",
                  gap: 8,
                  ...delayStyle(480 + idx * 60),
                }}
              >
                <SlideLabel
                  strong
                  style={{
                    fontSize: vp.portrait ? 13 : labelSize(vp) + 4,
                    fontWeight: 700,
                    color: onBrightMain ? "#111418" : "var(--lxw-h-ink)",
                    transition: "color 180ms ease",
                  }}
                  vp={vp}
                >
                  {displayName(node.name, idx)}
                </SlideLabel>
                {!vp.portrait ? (
                  <SlideLabel
                    style={{
                      color: onBrightMain
                        ? "rgba(17,20,24,.72)"
                        : "var(--lxw-h-dim)",
                    }}
                    vp={vp}
                  >
                    {privacy ? "••" : formatStoryCount(node.count, language)}
                  </SlideLabel>
                ) : null}
              </div>
            );
          }),
        )}
      </div>
    </SlideFrame>
  );
}

/* ==========================================================================
   Slide 7: 24-Hour Sunset Rhythm Area Curve (#FFF3E2 + #C2410C)
   ========================================================================== */

const SUNSET_STOPS = [
  ["0%", "#4C1D95"],
  ["25%", "#6D28D9"],
  ["45%", "#BE123C"],
  ["62%", "#EA580C"],
  ["76%", "#FBBF24"],
  ["88%", "#EA580C"],
  ["100%", "#4C1D95"],
] as const;

export function HorizonHoursSlide({ vm, vp, privacy }: HorizonSlideProps) {
  const { language, t } = useTranslation();
  const { hourly, busiest, quiet } = vm.hours!;
  const most = Math.max(1, ...hourly);
  const hourStr = (at: number) =>
    privacy ? "••" : formatStoryClockHour(at, language);

  const curve = useMemo(() => {
    const pts: Array<readonly [number, number]> = [
      [0, 1000 - Math.max(8, ((hourly[23] ?? 0) / most) * 820)],
      ...hourly.map(
        (val, hr) =>
          [
            ((hr + 0.5) / 24) * 1000,
            1000 - Math.max(8, (val / most) * 820),
          ] as const,
      ),
      [1000, 1000 - Math.max(8, ((hourly[0] ?? 0) / most) * 820)],
    ];
    return smoothCatmullRomPath(pts);
  }, [hourly, most]);

  const quietBands: ReadonlyArray<readonly [number, number]> = quiet
    ? quiet.from + quiet.length > 24
      ? [
          [quiet.from, 24],
          [0, quiet.from + quiet.length - 24],
        ]
      : [[quiet.from, quiet.from + quiet.length]]
    : [];

  const titleNode = (() => {
    if (quiet) {
      const raw = t(sm.hoursQuietTitle, { from: "__FROM__", to: "__TO__" });
      const [pre, rest = ""] = raw.split("__FROM__");
      const [mid, tail = ""] = rest.split("__TO__");
      return (
        <>
          {pre}
          <KeyAccent>
            {hourStr(quiet.from)}
            {mid}
            {hourStr(quiet.from + quiet.length)}
          </KeyAccent>
          {tail}
        </>
      );
    }
    const parts = t(sm.hoursPeakTitle, { hour: "__HR__" }).split("__HR__");
    return (
      <>
        {parts[0]}
        <KeyAccent>{hourStr(busiest)}</KeyAccent>
        {parts[1]}
      </>
    );
  })();

  return (
    <SlideFrame
      bleed
      line={
        quiet
          ? t(sm.hoursQuietLine, { hour: hourStr(busiest) })
          : hourly.every((v) => v > 0)
            ? t(sm.hoursAlwaysOnLine)
            : undefined
      }
      title={titleNode}
      vp={vp}
    >
      <div
        style={{
          position: "relative",
          flex: 1,
          minHeight: 0,
          borderBottom: "4px solid var(--lxw-h-ink)",
        }}
      >
        {quietBands.map(([start, end]) => (
          <div
            className="lxw-h-fade"
            key={start}
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: `${(start / 24) * 100}%`,
              width: `${((end - start) / 24) * 100}%`,
              background: "rgba(194,65,12,.1)",
              ...delayStyle(480),
            }}
          />
        ))}
        <svg
          aria-hidden="true"
          className="lxw-h-growy"
          preserveAspectRatio="none"
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            ...delayStyle(160),
          }}
          viewBox="0 0 1000 1000"
        >
          <defs>
            <linearGradient id="lxw-horizon-sunset" x1="0" x2="1" y1="0" y2="0">
              {SUNSET_STOPS.map(([offset, color]) => (
                <stop key={offset} offset={offset} stopColor={color} />
              ))}
            </linearGradient>
          </defs>
          <path d={`${curve} V1000 H0 Z`} fill="url(#lxw-horizon-sunset)" />
        </svg>

        <div
          className="lxw-h-fade"
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: `${((busiest + 0.5) / 24) * 100}%`,
            ...delayStyle(720),
          }}
        >
          <span
            style={{
              position: "absolute",
              top: 0,
              left: "50%",
              transform: `translateX(${busiest > 20 ? "-100%" : busiest < 3 ? "0" : "-50%"})`,
            }}
          >
            <SlideLabel
              strong
              style={{
                fontSize: vp.portrait ? 17 : clampNum(19, vp.w * 0.018, 30),
                fontWeight: 700,
              }}
              vp={vp}
            >
              {hourStr(busiest)}
            </SlideLabel>
          </span>
          <span
            style={{
              position: "absolute",
              top: vp.portrait ? 24 : 32,
              bottom: 0,
              left: -1.5,
              width: 3,
              background: "var(--lxw-h-ink)",
            }}
          />
        </div>
      </div>

      <div style={{ position: "relative", height: 28, flex: "none" }}>
        {(vp.portrait ? [6, 12, 18] : [3, 6, 9, 12, 15, 18, 21]).map((hr) => (
          <span
            key={hr}
            style={{
              position: "absolute",
              top: 10,
              left: `${(hr / 24) * 100}%`,
              transform: "translateX(-50%)",
            }}
          >
            <SlideLabel vp={vp}>
              {formatStoryClockHour(hr, language)}
            </SlideLabel>
          </span>
        ))}
      </div>
    </SlideFrame>
  );
}

/* ==========================================================================
   Slide 8: Pace Trend Dropping Stacked Blocks (#B81D0C + #FFD9A0)
   ========================================================================== */

export function HorizonPaceSlide({ vm, vp, privacy }: HorizonSlideProps) {
  const { language, t } = useTranslation();
  const trend = vm.pace!;
  const { bars, peak, latest, changedFrom } = trend;
  const marked = useMemo(
    () => new Set(changedFrom === null ? [peak] : [changedFrom, latest]),
    [changedFrom, latest, peak],
  );

  const most = Math.max(1, bars[peak]!.value);
  const room = Math.max(8, Math.floor((vp.h * 0.42) / (vp.portrait ? 8 : 8.6)));
  const each =
    [1, 2, 5, 10, 20, 50, 100].find((size) => most / size <= room) ?? 200;
  const rows = Math.max(1, Math.ceil(most / each));
  const lastIdx = Math.max(1, bars.length - 1);

  const titleNode = (() => {
    if (changedFrom === null) {
      const parts = t(sm.pacePeakTitle, { peak: "__PEAK__" }).split("__PEAK__");
      return (
        <>
          {parts[0]}
          <KeyAccent>
            {privacy ? "••" : formatStoryCount(bars[peak]!.value, language)}
          </KeyAccent>
          {parts[1]}
        </>
      );
    }
    const raw = t(sm.paceGrowthTitle, { from: "__FROM__", to: "__TO__" });
    const [pre, rest = ""] = raw.split("__FROM__");
    const [mid, tail = ""] = rest.split("__TO__");
    return (
      <>
        {pre}
        <KeyAccent>
          {privacy
            ? "••"
            : formatStoryCount(bars[changedFrom]!.value, language)}
          {mid}
          <AnimatedCount
            dur={1050}
            fmt={(n) => formatStoryCount(n, language)}
            privacy={privacy}
            to={bars[latest]!.value}
          />
        </KeyAccent>
        {tail}
      </>
    );
  })();

  return (
    <SlideFrame
      line={
        changedFrom === null
          ? t(sm.pacePeakLine, {
              period: formatStoryLongPeriod(
                bars[peak]!.start,
                vm.period,
                language,
              ),
            })
          : t(sm.paceGrowthLine, {
              fromPeriod: formatStoryLongPeriod(
                bars[changedFrom]!.start,
                vm.period,
                language,
              ),
              toPeriod: formatStoryLongPeriod(
                bars[latest]!.start,
                vm.period,
                language,
              ),
            })
      }
      title={titleNode}
      vp={vp}
    >
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          gap: vp.portrait ? 5 : clampNum(6, vp.w * 0.008, 14),
          paddingTop: vp.portrait ? 26 : 38,
        }}
      >
        {bars.map((bar, col) => {
          const blocks = Math.max(1, Math.ceil(bar.value / each));
          const isMarked = marked.has(col);
          const landed = 160 + col * 80 + blocks * 14;
          return (
            <div
              key={bar.start}
              style={{ position: "relative", flex: 1, minWidth: 0 }}
            >
              {Array.from({ length: blocks }, (_, row) => (
                <span
                  className="lxw-h-block"
                  key={row}
                  style={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    bottom: `${(row / rows) * 100}%`,
                    height: `calc(${100 / rows}% - ${rows > 22 ? 2.5 : 4}px)`,
                    borderRadius: vp.portrait ? 2.5 : 4,
                    background: isMarked
                      ? "var(--lxw-h-accent)"
                      : `color-mix(in srgb,var(--lxw-h-ink) ${Math.round(28 + (col / lastIdx) * 32)}%,var(--lxw-h-bg))`,
                    ...delayStyle(160 + col * 80 + row * 14),
                  }}
                />
              ))}
              {isMarked || !vp.portrait ? (
                <span
                  className="lxw-h-fade"
                  style={{
                    position: "absolute",
                    left: "-50%",
                    right: "-50%",
                    bottom: `calc(${(blocks / rows) * 100}% + 6px)`,
                    textAlign: "center",
                    lineHeight: 1,
                    ...delayStyle(landed + 140),
                  }}
                >
                  <SlideLabel
                    strong={isMarked}
                    style={
                      isMarked
                        ? {
                            fontSize: vp.portrait
                              ? 18
                              : clampNum(20, vp.w * 0.02, 34),
                            fontWeight: 700,
                          }
                        : undefined
                    }
                    vp={vp}
                  >
                    {privacy ? "••" : formatStoryCount(bar.value, language)}
                  </SlideLabel>
                </span>
              ) : null}
            </div>
          );
        })}
      </div>

      <AxisRow
        labels={bars.map((b) =>
          formatStoryShortPeriod(b.start, vm.period, language),
        )}
        strong={marked}
        vp={vp}
      />

      <div className="lxw-h-fade" style={{ marginTop: 8, ...delayStyle(1100) }}>
        <SlideLabel style={{ whiteSpace: "normal" }} vp={vp}>
          {each === 1
            ? t(sm.paceLegendOne)
            : t(sm.paceLegendMany, { each: formatStoryCount(each, language) })}
        </SlideLabel>
      </div>
    </SlideFrame>
  );
}

/* ==========================================================================
   Slide 9: 100-Dot Standout Ratio Matrix (#2B1166 + #F5C2FF)
   ========================================================================== */

export function HorizonRatioDotsSlide({ vm, vp, privacy }: HorizonSlideProps) {
  const { language, t } = useTranslation();
  const data = vm.ratioDots!;
  const litDots = Math.max(1, Math.min(100, data.percent));
  const columns = vp.portrait ? 10 : 20;
  const width = columns * 10 - 2;
  const youSize = vp.portrait ? 5 : 3.6;

  const pctStr = privacy
    ? "••%"
    : formatStoryPercent(data.percent / 100, language);

  const { titleTemplate, lineText } = (() => {
    switch (data.kind) {
      case "local":
        return {
          titleTemplate: t(sm.dotLocalTitle, { percent: "__PCT__" }),
          lineText: t(sm.dotLocalLine, {
            local: privacy ? "•••" : formatStoryCount(data.numerator, language),
            total: privacy
              ? "•••"
              : formatStoryCount(data.denominator, language),
          }),
        };
      case "automation":
        return {
          titleTemplate: t(sm.dotAutoTitle, { percent: "__PCT__" }),
          lineText: t(sm.dotAutoLine, {
            succeeded: privacy
              ? "•••"
              : formatStoryCount(data.numerator, language),
            total: privacy
              ? "•••"
              : formatStoryCount(data.denominator, language),
          }),
        };
      case "active":
        return {
          titleTemplate: t(sm.dotActiveTitle, { percent: "__PCT__" }),
          lineText: t(sm.dotActiveLine, {
            activeDays: privacy
              ? "•••"
              : formatStoryCount(data.numerator, language),
            streak: privacy
              ? "••"
              : formatStoryCount(vm.summary.meta.longestStreakDays, language),
          }),
        };
    }
  })();

  const [tPre, tTail = ""] = titleTemplate.split("__PCT__");

  return (
    <SlideFrame
      line={lineText}
      title={
        <>
          {tPre}
          <KeyAccent>
            <AnimatedCount
              dur={1500}
              fmt={(n) => formatStoryPercent(n / 100, language)}
              privacy={privacy}
              to={data.percent}
            />
          </KeyAccent>
          {tTail}
        </>
      }
      vp={vp}
    >
      <svg
        aria-label={t(sm.dotGridAria, { percent: pctStr })}
        preserveAspectRatio="xMinYMid meet"
        role="img"
        style={{ flex: 1, minHeight: 0, width: "100%" }}
        viewBox={`0 0 ${width} ${1000 / columns + youSize + 2}`}
      >
        <text
          className="lxw-h-lit"
          fill="var(--lxw-h-accent)"
          fontSize={youSize}
          fontWeight={700}
          style={delayStyle(1300)}
          textAnchor="start"
          x={0}
          y={youSize * 0.8}
        >
          {t(sm.dotYouLabel)}
        </text>
        {Array.from({ length: 100 }, (_, idx) => {
          const isLit = idx < litDots;
          const outDelay =
            520 + Math.round(((99 - idx) / Math.max(1, 100 - litDots)) * 1200);
          return (
            <g
              className={isLit ? "lxw-h-win" : "lxw-h-out"}
              key={idx}
              style={isLit ? undefined : delayStyle(outDelay)}
            >
              <circle
                className="lxw-h-lit"
                cx={(idx % columns) * 10 + 4}
                cy={Math.floor(idx / columns) * 10 + 4 + youSize + 1}
                r={4}
                style={delayStyle(50 + (idx % columns) * 14)}
              />
            </g>
          );
        })}
      </svg>

      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          marginTop: 12,
          gap: 16,
        }}
      >
        <SlideLabel vp={vp}>{t(sm.dotFootnoteLeft)}</SlideLabel>
        <SlideLabel vp={vp}>
          {t(sm.dotFootnoteRight, { year: String(vm.year) })}
        </SlideLabel>
      </div>
    </SlideFrame>
  );
}

/* ==========================================================================
   Slide 10: Night Watch & Background Autonomy Lanes (#BDF5D6 + #0A7A52)
   ========================================================================== */

const LANE_TONES = ["#06281D", "#0B6B4B", "#12A572", "#57D3A0"] as const;
const NIGHT_HOURS = [23, 0, 1, 2, 3, 4, 5, 6] as const;

export function HorizonNightWatchSlide({ vm, vp, privacy }: HorizonSlideProps) {
  const { language, t } = useTranslation();
  const [hoverSlot, setHoverSlot] = useState<number | null>(null);
  const { rhythm, localAutonomy } = vm.summary;
  const hasNight = rhythm.afterHoursAutonomyCount > 0;
  const heroCount = hasNight
    ? rhythm.afterHoursAutonomyCount
    : localAutonomy.automationsExecuted;

  // Build deterministic parallel lanes from the real 8-hour night window (23:00-07:00)
  const lanes = useMemo(() => {
    const weights = NIGHT_HOURS.map((h) =>
      Math.max(0, rhythm.hourlyActivity[h] ?? 0),
    );
    const peak = Math.max(1, ...weights);
    const laneCount = vp.portrait ? 8 : 12;
    return Array.from({ length: laneCount }, (_, laneIdx) => {
      const segs: Array<{
        readonly left: number;
        readonly width: number;
        readonly color: string;
        readonly slot: number;
      }> = [];
      weights.forEach((w, slot) => {
        const density = w / peak;
        const threshold = ((laneIdx * 37 + slot * 17) % 100) / 100;
        if (w === 0 && hasNight) return;
        if (density + 0.18 > threshold * 0.95) {
          const jitter = ((laneIdx * 13 + slot * 7) % 18) / 100;
          const span = Math.max(0.45, Math.min(0.95, 0.38 + density * 0.56));
          const left = ((slot + jitter * 0.35) / NIGHT_HOURS.length) * 100;
          const width = (span / NIGHT_HOURS.length) * 100;
          segs.push({
            left: Math.min(96, left),
            width: Math.min(100 - left, Math.max(3, width)),
            color: LANE_TONES[(laneIdx + slot) % LANE_TONES.length]!,
            slot,
          });
        }
      });
      return segs;
    });
  }, [hasNight, rhythm.hourlyActivity, vp.portrait]);

  const titleParts = (
    hasNight
      ? t(sm.nightWatchTitle, { count: "__CNT__" })
      : t(sm.nightWatchAutoTitle, { count: "__CNT__" })
  ).split("__CNT__");

  const hoveredHour = hoverSlot !== null ? (NIGHT_HOURS[hoverSlot] ?? 0) : null;
  const hoveredCount =
    hoveredHour !== null ? (rhythm.hourlyActivity[hoveredHour] ?? 0) : 0;

  return (
    <SlideFrame
      line={
        hasNight
          ? t(sm.nightWatchLine, {
              percent: privacy
                ? "••%"
                : formatStoryPercent(rhythm.afterHoursAutonomyRatio, language),
            })
          : t(sm.nightWatchAutoLine, {
              succeeded: privacy
                ? "•••"
                : formatStoryCount(
                    localAutonomy.automationsSucceeded,
                    language,
                  ),
              automations: privacy
                ? "••"
                : formatStoryCount(
                    Math.max(1, localAutonomy.topAutomations.length),
                    language,
                  ),
            })
      }
      title={
        <>
          {titleParts[0]}
          <KeyAccent>
            <AnimatedCount
              dur={1200}
              fmt={(n) => formatStoryCount(n, language)}
              privacy={privacy}
              to={heroCount}
            />
          </KeyAccent>
          {titleParts[1]}
        </>
      }
      vp={vp}
    >
      <div
        style={{
          position: "relative",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 12,
        }}
      >
        <SlideLabel
          strong
          style={{ fontSize: vp.portrait ? 15 : 18, fontWeight: 700 }}
          vp={vp}
        >
          {t(sm.nightWatchStartLabel)}
        </SlideLabel>
        {hoveredHour !== null ? (
          <SlideLabel
            strong
            style={{
              padding: "3px 12px",
              borderRadius: 999,
              background: "var(--lxw-h-ink)",
              color: "var(--lxw-h-bg)",
            }}
            vp={vp}
          >
            {t(sm.nightWatchHover, {
              hour: formatStoryClockHour(hoveredHour, language),
              count: privacy ? "••" : formatStoryCount(hoveredCount, language),
            })}
          </SlideLabel>
        ) : null}
        <SlideLabel
          strong
          style={{ fontSize: vp.portrait ? 15 : 18, fontWeight: 700 }}
          vp={vp}
        >
          {t(sm.nightWatchEndLabel)}
        </SlideLabel>
      </div>

      <div
        onPointerLeave={() => setHoverSlot(null)}
        onPointerMove={(e) => {
          if (e.pointerType !== "mouse") return;
          const rect = e.currentTarget.getBoundingClientRect();
          const frac = clampNum(
            0,
            (e.clientX - rect.left) / Math.max(1, rect.width),
            0.999,
          );
          setHoverSlot(Math.floor(frac * NIGHT_HOURS.length));
        }}
        style={{
          position: "relative",
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
        }}
      >
        <div
          className="lxw-h-reveal"
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            animationDuration: "1800ms",
            animationTimingFunction: "linear",
            ...delayStyle(240),
          }}
        >
          {lanes.map((lane, lIdx) => (
            <div
              key={lIdx}
              style={{
                position: "relative",
                flex: 1,
                minHeight: 0,
                maxHeight: 68,
              }}
            >
              {lane.map((seg, sIdx) => (
                <span
                  key={sIdx}
                  style={{
                    position: "absolute",
                    top: "12%",
                    bottom: "12%",
                    left: `${seg.left}%`,
                    width: `${seg.width}%`,
                    borderRadius: 4,
                    background: seg.color,
                    opacity:
                      hoverSlot === null || seg.slot === hoverSlot ? 1 : 0.24,
                    transition: "opacity 140ms ease",
                  }}
                />
              ))}
            </div>
          ))}
        </div>
      </div>

      <div style={{ marginTop: 12 }}>
        <SlideLabel vp={vp}>{t(sm.nightWatchFooter)}</SlideLabel>
      </div>
    </SlideFrame>
  );
}

/* ==========================================================================
   Slide 11: Highlight Conversation Folded Hairpin Ribbon (#F2541B + #FFF3E2)
   ========================================================================== */

const THREAD_START_MS = 260;
const THREAD_DUR_MS = 1800;

export function HorizonLongestThreadSlide({
  vm,
  vp,
  privacy,
}: HorizonSlideProps) {
  const { language, t } = useTranslation();
  const data = vm.longestThread!;
  const boxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const startRef = useRef<number | null>(null);
  const [thread, setThread] = useState<ThreadLayout | null>(null);
  const [pointed, setPointed] =
    useState<ReturnType<typeof threadBlockAt>>(null);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const measure = () => {
      if (box.clientWidth <= 0 || box.clientHeight <= 0) return;
      setPointed(null);
      setThread(layThreadRibbon(data.days, box.clientWidth, box.clientHeight));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    return () => ro.disconnect();
  }, [data.days]);

  const pointedDay = pointed?.day ?? null;

  useEffect(() => {
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx || !thread) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    ctx.canvas.width = Math.round(thread.w * ratio);
    ctx.canvas.height = Math.round(thread.h * ratio);
    let frame = 0;
    const tick = (now: number) => {
      startRef.current = startRef.current ?? now;
      const tVal = prefersReducedMotion()
        ? 1
        : clampNum(
            0,
            (now - startRef.current - THREAD_START_MS) / THREAD_DUR_MS,
            1,
          );
      paintThreadRibbon(
        ctx,
        thread,
        ratio,
        easeInOutQuad(tVal) * thread.length,
        pointedDay,
      );
      if (tVal < 1) frame = requestAnimationFrame(tick);
    };
    tick(performance.now());
    return () => cancelAnimationFrame(frame);
  }, [thread, pointedDay]);

  const readPoint = (e: {
    readonly clientX: number;
    readonly clientY: number;
    readonly currentTarget: Element;
  }) => {
    if (!thread) return;
    const rect = e.currentTarget.getBoundingClientRect();
    setPointed(
      threadBlockAt(thread, e.clientX - rect.left, e.clientY - rect.top),
    );
  };

  const hoveredEntry = pointed ? data.days[pointed.day] : null;
  const above =
    pointed !== null && thread !== null && pointed.y - thread.thick / 2 > 100;
  const titleParts = t(sm.threadTitle, { count: "__CNT__" }).split("__CNT__");
  const roomDisplay = privacy ? "•••" : agentDisplayName(data.title, t);

  return (
    <SlideFrame
      title={
        <>
          {titleParts[0]}
          <KeyAccent>
            <AnimatedCount
              dur={THREAD_DUR_MS}
              ease={easeInOutQuad}
              fmt={(n) => formatStoryCount(Math.max(1, n), language)}
              ms={THREAD_START_MS}
              privacy={privacy}
              to={data.totalMessages}
            />
          </KeyAccent>
          {titleParts[1]}
        </>
      }
      vp={vp}
    >
      <div
        onPointerDown={readPoint}
        onPointerLeave={() => setPointed(null)}
        onPointerMove={(e) => {
          if (e.pointerType === "mouse") readPoint(e);
        }}
        ref={boxRef}
        style={{ position: "relative", flex: 1, minHeight: 0 }}
      >
        <canvas
          aria-hidden="true"
          ref={canvasRef}
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
          }}
        />
        {thread && pointed && hoveredEntry && data.hasExactDays && !privacy ? (
          <div
            className="lxw-h-abs lxw-h-tag"
            data-pointed="true"
            style={{
              left: 0,
              top: 0,
              maxWidth: 320,
              transform: `translate(${pointed.x}px, ${pointed.y + (above ? -1 : 1) * (thread.thick / 2 + 10)}px) translate(-50%, ${above ? -100 : 0}%)`,
            }}
          >
            <div style={{ boxShadow: "0 0 0 4px var(--lxw-h-bg)" }}>
              <div style={{ fontSize: tagSize(vp) * 0.72 }}>
                {formatStoryCount(hoveredEntry.count, language)}
              </div>
              <div style={{ fontSize: labelSize(vp) }}>
                {t(sm.threadHoverLine, {
                  count: formatStoryCount(hoveredEntry.count, language),
                  date: formatStoryShortDay(hoveredEntry.day, language),
                })}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <div style={{ marginTop: vp.portrait ? 14 : 18 }}>
        <SlideLabel vp={vp}>
          {data.hasExactDays && data.days.length >= 2 && !privacy
            ? `${roomDisplay} · ${t(sm.threadFooter, {
                range: formatStoryLongDays(
                  data.days[0]!.day,
                  data.days.at(-1)!.day,
                  language,
                ),
                days: formatStoryCount(data.days.length, language),
              })}`
            : t(sm.threadFooterSimple, {
                title: roomDisplay,
                count: privacy
                  ? "•••"
                  : formatStoryCount(data.totalMessages, language),
              })}
        </SlideLabel>
      </div>
    </SlideFrame>
  );
}

/* ==========================================================================
   Slide 12: Peak Workday Concentric Orbital Laps Clock (#FFB8DA + #C4005F)
   ========================================================================== */

const LAPS_START_MS = 320;
const LAPS_DUR_MS = 2000;

export function HorizonWorkdaySlide({ vm, vp, privacy }: HorizonSlideProps) {
  const { language, t } = useTranslation();
  const workday = vm.workday!;
  const hasHours = workday.agentHours >= 1;
  const parts = useMemo(() => layWorkdayLaps(workday), [workday]);
  const totalLaps = parts.at(-1)?.to ?? 1;
  const { w, h, m, portrait } = vp;
  const bottom = Math.round(transportBottom(h) + 52 + (portrait ? 20 : 26));
  const top = portrait ? vp.top + headlineSize(vp) * 3.1 + 24 : vp.top;
  const radius = Math.max(
    48,
    Math.floor(
      portrait
        ? Math.min((w - m * 2) / 2, (h - top - bottom - 34) / 2)
        : Math.min(w * 0.24, (h - top - bottom) / 2),
    ),
  );
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const startRef = useRef<number | null>(null);
  const [pointed, setPointed] = useState<LapPart | null>(null);

  const pointedSeg = pointed?.segIndex ?? null;

  useEffect(() => {
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    ctx.canvas.width = Math.round(radius * 2 * ratio);
    ctx.canvas.height = Math.round(radius * 2 * ratio);
    let frame = 0;
    const tick = (now: number) => {
      startRef.current = startRef.current ?? now;
      const tVal = prefersReducedMotion()
        ? 1
        : clampNum(
            0,
            (now - startRef.current - LAPS_START_MS) / LAPS_DUR_MS,
            1,
          );
      paintWorkdayLaps(
        ctx,
        parts,
        radius,
        ratio,
        easeInOutQuad(tVal) * totalLaps,
        pointedSeg,
      );
      if (tVal < 1) frame = requestAnimationFrame(tick);
    };
    tick(performance.now());
    return () => cancelAnimationFrame(frame);
  }, [parts, radius, totalLaps, pointedSeg]);

  const readClock = (e: {
    readonly clientX: number;
    readonly clientY: number;
    readonly currentTarget: Element;
  }) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setPointed(
      workdayPartAt(parts, radius, e.clientX - rect.left, e.clientY - rect.top),
    );
  };

  const center = pointed ? workdayPartMiddle(pointed, totalLaps, radius) : null;
  const hoveredSeg =
    pointed !== null ? workday.segments[pointed.segIndex] : undefined;
  const leftPos = portrait ? (w - radius * 2) / 2 : w - m - radius * 2;
  const titleParts = (
    hasHours
      ? t(sm.workdayHoursTitle, { hours: "__VAL__" })
      : t(sm.workdayEventsTitle, { count: "__VAL__" })
  ).split("__VAL__");

  const centerValue = hasHours
    ? workday.agentHours > 24
      ? workday.agentHours / 24
      : workday.agentHours
    : workday.totalEvents;
  const centerUnit = hasHours
    ? workday.agentHours > 24
      ? t(sm.workdayCenterDays)
      : t(sm.workdayCenterHours)
    : t(sm.workdayCenterMoments);

  return (
    <>
      <div
        className="lxw-h-abs"
        style={{
          left: m,
          top: vp.top,
          width: portrait ? w - m * 2 : Math.max(220, leftPos - m - 36),
        }}
      >
        <h2
          style={{
            margin: 0,
            marginLeft: "-0.03em",
            fontSize: headlineSize(vp),
            fontWeight: 700,
            lineHeight: 1.02,
            letterSpacing: "-0.05em",
            textWrap: "balance",
          }}
        >
          <span className="lxw-h-mask">
            <span className="lxw-h-up" style={delayStyle(80)}>
              {titleParts[0]}
              <span
                style={{
                  color: "var(--lxw-h-accent)",
                  display: "inline-block",
                }}
              >
                <AnimatedCount
                  dur={LAPS_DUR_MS}
                  ease={easeInOutQuad}
                  fmt={(n) =>
                    hasHours && workday.agentHours < 10
                      ? n.toFixed(1)
                      : formatStoryCount(Math.max(1, n), language)
                  }
                  ms={LAPS_START_MS}
                  privacy={privacy}
                  to={hasHours ? workday.agentHours : workday.totalEvents}
                />
              </span>
              {titleParts[1]}
            </span>
          </span>
        </h2>
      </div>

      <div
        className="lxw-h-abs"
        onPointerDown={readClock}
        onPointerLeave={() => setPointed(null)}
        onPointerMove={(e) => {
          if (e.pointerType === "mouse") readClock(e);
        }}
        style={{
          left: leftPos,
          top: portrait ? top : top + (h - top - bottom - radius * 2) / 2,
          width: radius * 2,
          height: radius * 2,
        }}
      >
        <canvas
          aria-hidden="true"
          ref={canvasRef}
          style={{ width: "100%", height: "100%" }}
        />
        <div
          className="lxw-h-abs"
          style={{
            inset: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            pointerEvents: "none",
          }}
        >
          <span
            style={{
              fontSize: Math.max(20, radius * 0.25),
              fontWeight: 700,
              lineHeight: 1,
              letterSpacing: "-0.05em",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            <AnimatedCount
              dur={LAPS_DUR_MS}
              ease={easeInOutQuad}
              fmt={(n) =>
                hasHours
                  ? n.toLocaleString(language === "en" ? "en-US" : language, {
                      minimumFractionDigits: 1,
                      maximumFractionDigits: 1,
                    })
                  : formatStoryCount(n, language)
              }
              ms={LAPS_START_MS}
              privacy={privacy}
              to={centerValue}
            />
          </span>
          <SlideLabel
            strong
            style={{ fontSize: Math.max(12, radius * 0.08) }}
            vp={vp}
          >
            {centerUnit}
          </SlideLabel>
        </div>

        {center && hoveredSeg && !privacy ? (
          <div
            className="lxw-h-abs lxw-h-tag"
            data-pointed="true"
            style={{
              left: 0,
              top: 0,
              maxWidth: 280,
              transform: `translate(${center.x}px, ${center.y - 10}px) translate(-50%, -100%)`,
            }}
          >
            <div>
              <div style={{ fontSize: tagSize(vp) * 0.7 }}>
                {hoveredSeg.hours >= 1
                  ? t(sm.workdayHoverHours, {
                      hours: hoveredSeg.hours.toFixed(1),
                    })
                  : t(sm.workdayHoverMinutes, {
                      minutes: String(
                        Math.max(1, Math.round(hoveredSeg.hours * 60)),
                      ),
                    })}
              </div>
              <div
                style={{
                  fontSize: labelSize(vp),
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {agentDisplayName(hoveredSeg.label, t)}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <div className="lxw-h-abs" style={{ left: m, right: m, bottom }}>
        <SlideLabel vp={vp}>
          {workday.segments.length > 0
            ? t(sm.workdayFooter, {
                date: privacy
                  ? "••••"
                  : formatStoryLongDay(workday.day, language),
                count: formatStoryCount(workday.segments.length, language),
              })
            : t(sm.workdayFooterEvents, {
                date: privacy
                  ? "••••"
                  : formatStoryLongDay(workday.day, language),
              })}
        </SlideLabel>
      </div>
    </>
  );
}

/* ==========================================================================
   Slide 13: Archetype Title over 3D Isometric City Skyline (#3D1BA8 + #DDFB4B)
   ========================================================================== */

export function HorizonTitleSlide({ vm, vp, privacy }: HorizonSlideProps) {
  const { language, t } = useTranslation();
  const archetypeCopy = useArchetypeCopy();
  const arch = archetypeCopy(vm.summary.crew.archetype.id);
  const { w, h, m, portrait } = vp;

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const cityRef = useRef<CityLayout | null>(null);
  const startRef = useRef<number | null>(null);
  const [pointed, setPointed] = useState<CityTower | null>(null);
  const [recordTower, setRecordTower] = useState<{
    readonly tower: CityTower;
    readonly peak: number;
  } | null>(null);

  const qualification = (() => {
    const s = vm.summary;
    switch (s.crew.archetype.id) {
      case "night_architect":
        return t(sm.titleQualNight, {
          percent: privacy
            ? "••%"
            : formatStoryPercent(s.rhythm.afterHoursAutonomyRatio, language),
          hour: privacy
            ? "••"
            : formatStoryClockHour(s.rhythm.peakHour, language),
        });
      case "local_sovereign":
        return t(sm.titleQualLocal, {
          percent: privacy
            ? "••%"
            : formatStoryPercent(s.localAutonomy.localRatio, language),
        });
      case "orchestrator":
        return t(sm.titleQualOrchestrator, {
          agents: privacy
            ? "••"
            : formatStoryCount(s.crew.activeAgentsCount, language),
          collabs: privacy
            ? "•••"
            : formatStoryCount(s.crew.totalCollaborations, language),
        });
      case "automation_artisan":
        return t(sm.titleQualAutomation, {
          autos: privacy
            ? "•••"
            : formatStoryCount(s.localAutonomy.automationsExecuted, language),
        });
      default:
        return t(sm.titleQualSteady, {
          activeDays: privacy
            ? "••"
            : formatStoryCount(s.meta.activeDays, language),
          streak: privacy
            ? "••"
            : formatStoryCount(s.meta.longestStreakDays, language),
        });
    }
  })();

  useEffect(() => {
    const canvas = canvasRef.current;
    const textEl = textRef.current;
    if (!canvas || !textEl) return;
    const city = layActivityCity(
      vm.daily,
      vp,
      {
        right: textEl.offsetLeft + textEl.offsetWidth + 32,
        bottom:
          textEl.offsetTop +
          textEl.offsetHeight +
          (tagSize(vp) + labelSize(vp)) * 1.15 +
          clampNum(24, vp.h * 0.045, 48),
      },
      vp.h - transportBottom(vp.h) - 52 - (vp.portrait ? 18 : 26),
    );
    cityRef.current = city;
    setPointed(null);
    setRecordTower(city ? { tower: city.record, peak: city.peak } : null);
    if (!city) return;

    canvas.width = Math.round(city.w * city.ratio);
    canvas.height = Math.round(city.h * city.ratio);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let frame = 0;
    const tick = (now: number) => {
      startRef.current = startRef.current ?? now;
      const elapsed = now - startRef.current;
      if (elapsed >= CITY_DONE_MS || prefersReducedMotion()) {
        paintActivityCity(ctx, city, Infinity, null);
        return;
      }
      paintActivityCity(ctx, city, elapsed, null);
      frame = requestAnimationFrame(tick);
    };
    paintActivityCity(ctx, city, 0, null);
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [vm.daily, vp]);

  useEffect(() => {
    const city = cityRef.current;
    const ctx = canvasRef.current?.getContext("2d");
    if (!city || !ctx) return;
    if (
      pointed === null &&
      performance.now() - (startRef.current ?? Infinity) < CITY_DONE_MS
    ) {
      return;
    }
    paintActivityCity(ctx, city, Infinity, pointed);
  }, [pointed]);

  const readTower = (e: {
    readonly clientX: number;
    readonly clientY: number;
    readonly currentTarget: Element;
  }) => {
    const city = cityRef.current;
    if (!city) return;
    const rect = e.currentTarget.getBoundingClientRect();
    setPointed(cityTowerAt(city, e.clientX - rect.left, e.clientY - rect.top));
  };

  const activeTower = pointed ?? recordTower?.tower ?? null;
  const tagTop = pointed
    ? pointed.lot[3][1] - pointed.height
    : (recordTower?.peak ?? 0);
  const tagX = activeTower
    ? clampNum(
        m + 90,
        (activeTower.lot[0][0] + activeTower.lot[2][0]) / 2,
        w - m - 90,
      )
    : 0;

  return (
    <div
      className="lxw-h-abs"
      onPointerDown={readTower}
      onPointerLeave={() => setPointed(null)}
      onPointerMove={(e) => {
        if (e.pointerType === "mouse") readTower(e);
      }}
      style={{ inset: 0 }}
    >
      <canvas
        aria-hidden="true"
        className="lxw-h-abs"
        ref={canvasRef}
        style={{ inset: 0, width: "100%", height: "100%" }}
      />
      <div
        className="lxw-h-abs"
        ref={textRef}
        style={{
          left: m,
          top: vp.top,
          maxWidth: portrait ? w - m * 2 : w * 0.62,
          pointerEvents: "none",
        }}
      >
        <h2
          style={{
            margin: 0,
            marginLeft: "-0.03em",
            fontSize: portrait
              ? clampNum(38, Math.min(w * 0.125, h * 0.068), 86)
              : clampNum(44, Math.min(w * 0.072, h * 0.125), 140),
            fontWeight: 700,
            lineHeight: 0.98,
            letterSpacing: "-0.052em",
          }}
        >
          <span className="lxw-h-mask">
            <span className="lxw-h-up" style={delayStyle(60)}>
              {t(sm.titlePrefix)}
              <span style={{ display: "block", color: "var(--lxw-h-accent)" }}>
                {arch.title}
              </span>
            </span>
          </span>
        </h2>
        <p
          className="lxw-h-statement lxw-h-fade"
          style={{
            marginTop: portrait ? 12 : clampNum(10, h * 0.02, 22),
            ...delayStyle(200),
          }}
        >
          {qualification}
        </p>
      </div>

      {activeTower && !privacy ? (
        <div
          className="lxw-h-abs lxw-h-tag"
          data-pointed={String(pointed !== null)}
          style={{
            left: 0,
            top: 0,
            transform: `translate(${tagX}px, ${tagTop - 12}px) translate(-50%, -100%)`,
          }}
        >
          <div className="lxw-h-fade" style={delayStyle(CITY_RECORD_AT + 200)}>
            <div style={{ fontSize: tagSize(vp) }}>
              {formatStoryCount(activeTower.count, language)}
            </div>
            <div style={{ fontSize: labelSize(vp) }}>
              {t(sm.cityTagLine, {
                count: formatStoryCount(activeTower.count, language),
                date: formatStoryShortDay(activeTower.day, language),
              })}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ==========================================================================
   Slide 14: Finale Share Card Stage (#D5C4FF + #3B1A9E)
   ========================================================================== */

const TOUCH_H = 42;

function captionFontSize({ w, h, portrait }: HorizonVp): number {
  return Math.round(
    portrait
      ? clampNum(24, w * 0.076, 48)
      : clampNum(26, Math.min(w * 0.03, h * 0.056), 54),
  );
}

export function computeFinaleLayout(vp: HorizonVp) {
  const { w, h, m, portrait } = vp;
  const bar = !portrait && w >= 820;
  const gap = Math.round(clampNum(10, h * 0.016, 18));
  const ctlBottom = transportBottom(h);
  const topInset = readDesktopTopInset();
  const top = Math.round(
    Math.max(topInset + 42, clampNum(46, h * 0.06, 68)) +
      captionFontSize(vp) * 1.15 +
      gap,
  );
  const bottom = Math.round(
    ctlBottom + 12 + (bar ? TOUCH_H : TOUCH_H * 2 + 12),
  );
  const side = portrait ? 16 : m;
  const card = portrait ? CARD_INSET.port : CARD_INSET.land;
  const aspect = card.width / card.height;
  const cw = Math.max(
    140,
    Math.floor(
      Math.min(w - 2 * side, Math.max(120, h - top - bottom) * aspect),
    ),
  );
  const ch = Math.round(cw / aspect);
  const cx = Math.round((w - cw) / 2);
  const cy = Math.round(top + Math.max(0, h - top - bottom - ch) / 2);
  const edge = portrait
    ? cx + Math.round((cw * card.pad) / card.width)
    : Math.round(Math.max(side, Math.min(cx, w / 2 - 420)));
  return { bar, cw, ch, cx, cy, edge, ctlBottom };
}

function SceneSvg({
  scene,
  id,
  label,
}: {
  readonly scene: VectorScene;
  readonly id: string;
  readonly label: string;
}) {
  return (
    <svg
      aria-label={label}
      role="img"
      textRendering="geometricPrecision"
      viewBox={`0 0 ${scene.W} ${scene.H}`}
    >
      {scene.prims.map((p, idx) => {
        const key = `${id}-${idx}`;
        if (p.k === "rect") {
          return (
            <rect
              fill={p.fill}
              height={p.h}
              key={key}
              rx={Math.max(0, Math.min(p.r, p.w / 2, p.h / 2))}
              width={p.w}
              x={p.x}
              y={p.y}
            />
          );
        }
        if (p.k === "mark") {
          return (
            <g
              fill={p.fill}
              key={key}
              transform={`translate(${p.x} ${p.y}) scale(${p.scale}) translate(${-p.mark.x} ${-p.mark.y})`}
            >
              {p.mark.paths.map((pathItem) => (
                <path
                  d={pathItem.d}
                  fillRule={pathItem.fillRule}
                  key={pathItem.d}
                />
              ))}
            </g>
          );
        }
        return (
          <text
            fill={p.fill}
            fontSize={p.size}
            fontWeight={p.weight}
            key={key}
            letterSpacing={p.track * p.size}
            textAnchor={p.anchor}
            x={p.x}
            y={p.y}
          >
            {p.s}
          </text>
        );
      })}
    </svg>
  );
}

export function HorizonCardStage({
  year,
  vp,
  scene,
  caption,
  frame,
  setFrame,
  exportPng,
  onBack,
  onReplay,
  onClose,
}: {
  readonly year: number;
  readonly vp: HorizonVp;
  readonly scene: VectorScene;
  readonly caption: string;
  readonly frame: CardFrame;
  readonly setFrame: (next: CardFrame) => void;
  readonly exportPng: () => Promise<Blob>;
  readonly onBack: () => void;
  readonly onReplay: () => void;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation();
  const { portrait } = vp;
  const { bar, cw, ch, cx, cy, edge, ctlBottom } = computeFinaleLayout(vp);
  const [note, setNote] = useState<{
    readonly action: "copy" | "save";
    readonly ok: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const runAction = async (
    action: "copy" | "save",
    work: () => Promise<void>,
  ) => {
    if (busy) return;
    setBusy(true);
    let ok = true;
    try {
      await work();
    } catch {
      ok = false;
    }
    setBusy(false);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    setNote({ action, ok });
    timerRef.current = window.setTimeout(() => setNote(null), 1800);
  };

  const handleSave = () =>
    runAction("save", async () => {
      const png = await exportPng();
      const url = URL.createObjectURL(png);
      const link = document.createElement("a");
      link.href = url;
      link.download = horizonExportFilename(year);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    });

  const handleCopy = () =>
    runAction("copy", async () => {
      const png = await exportPng();
      if (
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof window !== "undefined" &&
        "ClipboardItem" in window
      ) {
        await navigator.clipboard.write([
          new window.ClipboardItem({ "image/png": png }),
        ]);
        return;
      }
      // Graceful download fallback when ClipboardItem is unavailable
      const url = URL.createObjectURL(png);
      const link = document.createElement("a");
      link.href = url;
      link.download = horizonExportFilename(year);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    });

  const actionText = (action: "copy" | "save", fallback: string) => {
    if (note?.action !== action) return fallback;
    if (!note.ok) return t(sm.finaleFailed);
    return action === "copy" ? t(sm.finaleCopied) : t(sm.finaleSaved);
  };

  const frameToggle = (
    <div
      aria-label={t(sm.finaleFrameAria)}
      className="lxw-h-themes"
      role="group"
    >
      {(
        [
          ["dark", "#0B0D12", t(sm.finaleFrameDark)],
          ["light", "#F4F2EC", t(sm.finaleFrameLight)],
        ] as const
      ).map(([id, swatch, label]) => (
        <button
          aria-label={label}
          aria-pressed={frame === id}
          data-testid={`wrapped-story-frame-${id}`}
          key={id}
          onClick={() => setFrame(id)}
          type="button"
        >
          <span className="lxw-h-swatch" style={{ background: swatch }} />
          {bar ? <span>{label}</span> : null}
        </button>
      ))}
    </div>
  );

  return (
    <div className="lxw-h-stage" data-testid="wrapped-story-finale">
      <h2
        className="lxw-h-abs"
        style={{
          left: cx,
          width: cw,
          top:
            cy -
            captionFontSize(vp) * 1.12 -
            Math.round(clampNum(10, vp.h * 0.016, 18)),
          margin: 0,
          fontSize: fitSceneText(caption, captionFontSize(vp), 700, -0.045, cw),
          fontWeight: 700,
          lineHeight: 1.1,
          letterSpacing: "-0.045em",
          whiteSpace: "nowrap",
        }}
      >
        <span className="lxw-h-mask">
          <span className="lxw-h-up" style={delayStyle(200)}>
            {caption}
          </span>
        </span>
      </h2>

      <div className="lxw-h-card-wrap" style={{ left: cx, top: cy }}>
        <div
          className="lxw-h-card"
          data-testid="wrapped-story-share-card"
          style={{ width: cw, height: ch, borderRadius: portrait ? 20 : 24 }}
        >
          <SceneSvg
            id={`lxw-h-card-${portrait ? "port" : "land"}-${frame}`}
            label={t(sm.finaleCardAria, { year: String(year) })}
            scene={scene}
          />
        </div>
      </div>

      {bar ? (
        <>
          <div
            className="lxw-h-ctl-row lxw-h-fade"
            style={{ left: edge, bottom: ctlBottom, ...delayStyle(480) }}
          >
            <button
              className="lxw-h-pill-btn"
              data-testid="wrapped-story-finale-close"
              data-voice-close
              onClick={onClose}
              type="button"
            >
              {t(sm.transportClose)}
            </button>
            {frameToggle}
          </div>
          <div
            className="lxw-h-ctl-row lxw-h-fade"
            style={{ right: edge, bottom: ctlBottom, ...delayStyle(540) }}
          >
            <button
              className="lxw-h-pill-btn"
              data-testid="wrapped-story-copy-png"
              data-voice-risk="never"
              disabled={busy}
              onClick={() => void handleCopy()}
              type="button"
            >
              <Icon icon={Copy01Icon} size={14} />
              <span>{actionText("copy", t(sm.finaleCopyImage))}</span>
            </button>
            <button
              className="lxw-h-pill-btn"
              data-testid="wrapped-story-save-png"
              data-voice-risk="never"
              disabled={busy}
              onClick={() => void handleSave()}
              type="button"
            >
              <Icon icon={Download01Icon} size={14} />
              <span>{actionText("save", t(sm.finaleSavePng))}</span>
            </button>
          </div>
        </>
      ) : (
        <div
          className="lxw-h-ctl-grid lxw-h-fade"
          style={{
            left: Math.max(12, edge),
            right: Math.max(12, edge),
            top: cy + ch + 10,
            ...delayStyle(480),
          }}
        >
          <div className="lxw-h-ctl-actions">
            <button
              className="lxw-h-pill-btn"
              data-testid="wrapped-story-finale-close"
              data-voice-close
              onClick={onClose}
              type="button"
            >
              {t(sm.transportClose)}
            </button>
            <button
              className="lxw-h-pill-btn"
              data-testid="wrapped-story-copy-png"
              data-voice-risk="never"
              disabled={busy}
              onClick={() => void handleCopy()}
              type="button"
            >
              <Icon icon={Copy01Icon} size={14} />
              <span>{actionText("copy", t(sm.finaleCopyImage))}</span>
            </button>
            <button
              className="lxw-h-pill-btn"
              data-testid="wrapped-story-save-png"
              data-voice-risk="never"
              disabled={busy}
              onClick={() => void handleSave()}
              type="button"
            >
              <Icon icon={Download01Icon} size={14} />
              <span>{actionText("save", t(sm.finaleSavePng))}</span>
            </button>
          </div>
          <button className="lxw-h-pill-btn" onClick={onBack} type="button">
            <Icon icon={ArrowLeft01Icon} size={14} />
            <span>{t(sm.transportBack)}</span>
          </button>
          {frameToggle}
          <button className="lxw-h-pill-btn" onClick={onReplay} type="button">
            <span>{t(sm.transportReplay)}</span>
            <Icon icon={RefreshIcon} size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
