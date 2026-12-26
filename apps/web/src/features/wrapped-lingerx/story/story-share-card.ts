import { FAMILY_MARKS } from "./story-art";
import {
  MODEL_FAMILIES,
  familyColor,
  formatStoryClockHour,
  formatStoryCount,
  formatStoryPercent,
  formatStoryShortPeriod,
  shortModelDisplayName,
  type HorizonStoryViewModel,
} from "./story-model";
import {
  CARD_INSET,
  LINGERX_VECTOR_MARK,
  type CardFrame,
  type CardLayout,
  type ScenePrim,
  type SceneRect,
  type VectorMark,
  type VectorScene,
  exportVectorScenePng,
  fitSceneText,
  measureSceneText,
  sceneInkBounds,
  sceneText,
} from "./story-scene";

export interface HorizonShareCopy {
  readonly locale: string;
  readonly brandName: string;
  readonly wrappedBadge: string;
  readonly sampleWatermark: string;
  readonly mainModelLabel: string;
  readonly topAgentLabel: string;
  readonly mainModelSub: string;
  readonly familyNames: Readonly<Record<string, string>>;
  readonly agentsUnit: string;
  readonly localBadge: string | null;
  readonly secondaryTopValue: string;
  readonly secondaryTopUnit: string;
  readonly busiestHourLabel: string;
  readonly messagesUnit: string;
  readonly threadOrStreakValue: string;
  readonly threadOrStreakUnit: string;
  readonly activeDaysUnit: string;
  readonly topAgentDisplayName: string;
  readonly redactedTitle: string;
}

const SANS_TRACK = -0.05;
const NAME_TRACK = -0.035;

/**
 * Builds the declarative 2D vector scene for the Horizon Story Share Card.
 * Renders identically as inline SVG on screen and as a 2x high-DPI PNG export.
 */
export function buildHorizonShareCard(
  vm: HorizonStoryViewModel,
  layout: CardLayout,
  frame: CardFrame,
  copy: HorizonShareCopy,
  options: {
    readonly privacy: boolean;
    readonly isSamplePreview: boolean;
  },
): VectorScene {
  const { privacy, isSamplePreview } = options;
  const port = layout === "port";
  const { width: W, height: H, pad: edge, r } = CARD_INSET[layout];
  const gap = 14;
  const pad = port ? 36 : 34;
  const o: ScenePrim[] = [];

  const tile = (rect: SceneRect, fill: string) =>
    o.push({ k: "rect", x: rect.x, y: rect.y, w: rect.w, h: rect.h, r, fill });

  const inkX = (x: number, s: string, size: number, weight: number) =>
    x - sceneInkBounds(s, size, weight).left;

  const drawLogo = (
    mark: VectorMark,
    x: number,
    y: number,
    size: number,
    fill: string,
  ) => {
    const scale = size / Math.max(mark.w, mark.h);
    const left = (size - mark.w * scale) / 2;
    const top = (size - mark.h * scale) / 2;
    o.push({ k: "mark", mark, x: x + left, y: y + top, scale, fill });
  };

  const write = (
    x: number,
    base: number,
    s: string,
    size: number,
    weight: number,
    fill: string,
    maxW: number,
    track = -0.025,
  ) => {
    const fitted = fitSceneText(s, size, weight, track, maxW);
    o.push(
      sceneText(inkX(x, s, fitted, weight), base, s, fitted, weight, fill, {
        track,
      }),
    );
    return fitted;
  };

  // Frame canvas background
  o.push({
    k: "rect",
    x: 0,
    y: 0,
    w: W,
    h: H,
    r: 0,
    fill: frame === "light" ? "#F4F2EC" : "#07080B",
  });

  // Top header band: LingerX emblem + brand on left, Wrapped badge on right
  const band = port ? 88 : 72;
  const markSize = port ? 42 : 34;
  const nameInk = frame === "light" ? "#0B0D12" : "#F4EFE6";
  const nameDim =
    frame === "light" ? "rgba(11,13,18,.62)" : "rgba(244,239,230,.66)";
  const nameBase = edge + (band - markSize) / 2 - 4 + markSize * 0.88;
  drawLogo(
    LINGERX_VECTOR_MARK,
    edge + 8,
    edge + (band - markSize) / 2 - 4,
    markSize,
    nameInk,
  );
  o.push(
    sceneText(
      edge + 8 + markSize + 14,
      nameBase,
      copy.brandName,
      port ? 46 : 38,
      700,
      nameInk,
      { track: NAME_TRACK },
    ),
  );
  const rightBadge = isSamplePreview
    ? `${copy.sampleWatermark} · ${copy.wrappedBadge}`
    : copy.wrappedBadge;
  o.push(
    sceneText(
      W - edge - 8,
      nameBase,
      rightBadge,
      port ? 34 : 30,
      600,
      nameDim,
      {
        anchor: "end",
        track: -0.025,
      },
    ),
  );

  // Left (or top on portrait) Hero Tile: Main model or lead assistant + stacked family/activity chart
  const hero: SceneRect = port
    ? { x: edge, y: edge + band, w: W - edge * 2, h: 596 }
    : { x: edge, y: edge + band, w: 790, h: H - edge * 2 - band };
  tile(hero, "#13161F");
  const heroW = hero.w - pad * 2;

  const topModel = vm.mainModel?.ranking[0];
  const hasModel = Boolean(topModel);
  const heroEyebrow = hasModel ? copy.mainModelLabel : copy.topAgentLabel;
  const rawHeroTitle = hasModel
    ? shortModelDisplayName(topModel!.model)
    : copy.topAgentDisplayName;
  const heroTitle = privacy ? copy.redactedTitle : rawHeroTitle;
  const heroFamily = topModel?.family ?? null;
  const heroLogo = heroFamily ? FAMILY_MARKS[heroFamily] : LINGERX_VECTOR_MARK;
  const heroColor = heroFamily ? familyColor(heroFamily, true) : "#34D399";

  const beside = (size: number) => size * 0.9;
  const alone = fitSceneText(
    heroTitle,
    port ? 124 : 118,
    700,
    SANS_TRACK,
    heroW,
  );
  const together =
    measureSceneText(heroTitle, alone, 700, SANS_TRACK) + beside(alone);
  const titleSize = Math.min(
    alone,
    Math.max(28, Math.floor((alone * heroW) / Math.max(1, together))),
  );
  const titleBounds = sceneInkBounds(heroTitle, titleSize, 700);
  const titleBase = hero.y + pad + 34 + 24 + titleBounds.ascent;
  const below = Math.max(titleBounds.descent, titleSize * 0.14);

  write(
    hero.x + pad,
    hero.y + pad + 24,
    heroEyebrow,
    28,
    600,
    "rgba(244,239,230,.72)",
    heroW,
  );
  drawLogo(
    heroLogo,
    hero.x + pad,
    titleBase - titleSize * 0.74,
    titleSize * 0.74,
    heroColor,
  );
  write(
    hero.x + pad + beside(titleSize),
    titleBase,
    heroTitle,
    titleSize,
    700,
    heroColor,
    heroW - beside(titleSize),
    SANS_TRACK,
  );

  if (copy.mainModelSub) {
    write(
      hero.x + pad,
      titleBase + below + 44,
      privacy ? "•••" : copy.mainModelSub,
      30,
      600,
      "#F4EFE6",
      heroW,
    );
  }

  const chartTop = titleBase + (copy.mainModelSub ? below + 84 : 56);
  const chartBottom = hero.y + hero.h - pad - 34;

  if (vm.families && vm.families.buckets.length >= 2) {
    let lx = hero.x + pad;
    for (const fam of vm.families.shownFamilies) {
      const label = copy.familyNames[fam] ?? fam;
      const w = 34 + measureSceneText(label, 23, 600, -0.02);
      if (lx + w > hero.x + pad + heroW) break;
      drawLogo(FAMILY_MARKS[fam], lx, chartTop - 1, 24, familyColor(fam, true));
      o.push(
        sceneText(
          lx + 32,
          chartTop + 20,
          label,
          23,
          600,
          "rgba(244,239,230,.86)",
          {
            track: -0.02,
          },
        ),
      );
      lx += w + 26;
    }
    const y0 = chartTop + 42;
    const room = Math.max(40, chartBottom - y0);
    const buckets = vm.families.buckets;
    const step = (heroW + 8) / buckets.length;
    const every = Math.max(1, Math.ceil(74 / step));
    buckets.forEach((bucket, index) => {
      const x = hero.x + pad + index * step;
      let y = chartBottom;
      for (const fam of MODEL_FAMILIES) {
        const share = bucket.shares[fam];
        const height = share * room;
        if (height < 1.5) continue;
        y -= height;
        o.push({
          k: "rect",
          x,
          y: y + 2,
          w: Math.max(4, step - 8),
          h: Math.max(2, height - 4),
          r: 7,
          fill: privacy ? "rgba(244,239,230,.28)" : familyColor(fam, true),
        });
      }
      if (index % every === 0) {
        const lbl = formatStoryShortPeriod(
          bucket.start,
          vm.period,
          copy.locale,
        );
        o.push(
          sceneText(
            x + (step - 8) / 2,
            chartBottom + 32,
            lbl,
            21,
            600,
            "rgba(244,239,230,.66)",
            { anchor: "middle", track: -0.01 },
          ),
        );
      }
    });
  } else {
    // Fallback bar skyline from timelineCounts / daily activity
    const bars =
      vm.daily.length > 0
        ? vm.daily.slice(-24).map((d) => d.count)
        : vm.summary.crew.timelineCounts;
    const most = Math.max(1, ...bars);
    const count = Math.max(1, bars.length);
    const step = (heroW + 6) / count;
    const room = Math.max(40, chartBottom - chartTop);
    bars.forEach((val, idx) => {
      const h = Math.max(8, (val / most) * room);
      o.push({
        k: "rect",
        x: hero.x + pad + idx * step,
        y: chartBottom - h,
        w: Math.max(3, step - 6),
        h,
        r: 6,
        fill: privacy ? "rgba(244,239,230,.26)" : "#F08A5D",
      });
    });
  }

  // Right (or bottom on portrait) Bento Stat Tiles
  const right: SceneRect = port
    ? {
        x: edge,
        y: hero.y + hero.h + gap,
        w: hero.w,
        h: H - edge - hero.y - hero.h - gap,
      }
    : {
        x: hero.x + hero.w + gap,
        y: hero.y,
        w: W - edge * 2 - hero.w - gap,
        h: hero.h,
      };

  const hasHours = Boolean(vm.hours);
  const rows = hasHours ? 4 : 3;
  const rowH = (right.h - gap * (rows - 1)) / rows;
  const rowY = (idx: number) => right.y + idx * (rowH + gap);
  const half = (right.w - gap) / 2;

  const drawStatTile = (
    rect: SceneRect,
    fill: string,
    value: string,
    unit: string,
    ink: string,
    dim: string,
  ) => {
    tile(rect, fill);
    const room = rect.w - pad * 2;
    const shownVal = privacy ? "•••" : value;
    const size = fitSceneText(
      shownVal,
      Math.min(114, rect.h * 0.56),
      700,
      SANS_TRACK,
      room,
    );
    const { ascent } = sceneInkBounds("0", size, 700);
    const { descent } = sceneInkBounds(shownVal, size, 700);
    const unitSize = fitSceneText(unit, 28, 600, -0.02, room);
    const drop = Math.max(44, descent + 36);
    const base = rect.y + (rect.h - ascent - drop - 4) / 2 + ascent;
    write(rect.x + pad, base, shownVal, size, 700, ink, room, SANS_TRACK);
    write(rect.x + pad, base + drop, unit, unitSize, 600, dim, room);
  };

  // Row 0: Active assistants (cobalt) + Peak workday hours or Automations (pink)
  const topLeftRect: SceneRect = {
    x: right.x,
    y: rowY(0),
    w: half * 1.06,
    h: rowH,
  };
  drawStatTile(
    topLeftRect,
    "#153CC6",
    formatStoryCount(
      Math.max(1, vm.summary.crew.activeAgentsCount),
      copy.locale,
    ),
    copy.agentsUnit,
    "#FFFFFF",
    "rgba(255,255,255,.86)",
  );
  if (copy.localBadge && !privacy) {
    const badgeSize = fitSceneText(
      copy.localBadge,
      30,
      700,
      -0.02,
      topLeftRect.w * 0.45,
    );
    o.push(
      sceneText(
        topLeftRect.x + topLeftRect.w - pad,
        topLeftRect.y + pad + 24,
        copy.localBadge,
        badgeSize,
        700,
        "#7DE3FF",
        { anchor: "end", track: -0.02 },
      ),
    );
  }

  const topRightX = topLeftRect.x + topLeftRect.w + gap;
  drawStatTile(
    {
      x: topRightX,
      y: rowY(0),
      w: right.x + right.w - topRightX,
      h: rowH,
    },
    "#FFB8DA",
    copy.secondaryTopValue,
    copy.secondaryTopUnit,
    "#2B0A1E",
    "rgba(43,10,30,.78)",
  );

  // Row 1: Busiest Hour + 24-hour mini bars (electric lime)
  if (vm.hours) {
    const hrRect: SceneRect = { x: right.x, y: rowY(1), w: right.w, h: rowH };
    tile(hrRect, "#DDFB4B");
    const hrValue = privacy
      ? "••"
      : formatStoryClockHour(vm.hours.busiest, copy.locale);
    const wordsW = right.w * 0.34;
    const size = fitSceneText(hrValue, 96, 700, SANS_TRACK, wordsW);
    const cap = sceneInkBounds("0", size, 700).ascent;
    const base = hrRect.y + (rowH - cap - 44) / 2 + cap;
    write(
      hrRect.x + pad,
      base,
      hrValue,
      size,
      700,
      "#111214",
      wordsW,
      SANS_TRACK,
    );
    write(
      hrRect.x + pad,
      base + 42,
      copy.busiestHourLabel,
      26,
      600,
      "rgba(17,18,20,.72)",
      wordsW,
    );

    const x0 = hrRect.x + pad + wordsW + 26;
    const step = (hrRect.x + hrRect.w - pad - x0 + 5) / 24;
    const barRoom = Math.max(24, rowH - 50);
    const most = Math.max(1, ...vm.hours.hourly);
    vm.hours.hourly.forEach((val, hr) => {
      const h = Math.max(5, (val / most) * barRoom);
      o.push({
        k: "rect",
        x: x0 + hr * step,
        y: hrRect.y + 25 + barRoom - h,
        w: Math.max(2, step - 5),
        h,
        r: 4,
        fill:
          !privacy && hr === vm.hours!.busiest
            ? "#3D1BA8"
            : "rgba(17,18,20,.8)",
      });
    });
  }

  // Row N-2: Messages (crimson) + Longest Thread / Best Streak (mint)
  drawStatTile(
    { x: right.x, y: rowY(rows - 2), w: half, h: rowH },
    "#B81D0C",
    formatStoryCount(vm.summary.rhythm.totalMessages, copy.locale),
    copy.messagesUnit,
    "#FFF6EC",
    "rgba(255,246,236,.88)",
  );
  drawStatTile(
    { x: right.x + half + gap, y: rowY(rows - 2), w: half, h: rowH },
    "#CFF3E1",
    copy.threadOrStreakValue,
    copy.threadOrStreakUnit,
    "#04261C",
    "rgba(4,38,28,.76)",
  );

  // Row N-1: Active Days + 7-row contribution heatmap (warm cream)
  const daysRect: SceneRect = {
    x: right.x,
    y: rowY(rows - 1),
    w: right.w,
    h: rowH,
  };
  tile(daysRect, "#FFF3E2");
  const totalDaysStr = privacy
    ? "••"
    : formatStoryCount(vm.summary.meta.activeDays, copy.locale);
  const labelMaxW = right.w * 0.28;
  const totalSize = fitSceneText(totalDaysStr, 96, 700, SANS_TRACK, labelMaxW);
  const cap = sceneInkBounds("0", totalSize, 700).ascent;
  const base = daysRect.y + (rowH - cap - 44) / 2 + cap;
  write(
    daysRect.x + pad,
    base,
    totalDaysStr,
    totalSize,
    700,
    "#191412",
    labelMaxW,
    SANS_TRACK,
  );
  const unitSize = write(
    daysRect.x + pad,
    base + 42,
    copy.activeDaysUnit,
    26,
    600,
    "rgba(25,20,18,.74)",
    labelMaxW,
  );

  const firstDay = vm.daily[0];
  if (firstDay) {
    const dayOf = (day: string) => Math.round(Date.parse(day) / 86_400_000);
    const monday = dayOf(firstDay.day) - ((dayOf(firstDay.day) + 3) % 7);
    const weeks = Math.max(
      1,
      Math.floor((dayOf(vm.daily.at(-1)!.day) - monday) / 7) + 1,
    );
    const columns = Math.max(18, Math.min(54, weeks));
    const labelW = Math.max(
      measureSceneText(totalDaysStr, totalSize, 700, SANS_TRACK),
      measureSceneText(copy.activeDaysUnit, unitSize, 600, -0.025),
    );
    const x0 = daysRect.x + pad + labelW + 32;
    const pitch = Math.min(
      Math.max(4, (daysRect.x + daysRect.w - pad - x0) / columns),
      Math.max(4, (rowH - 46) / 7),
    );
    const left = daysRect.x + daysRect.w - pad - pitch * columns;
    const top = daysRect.y + (rowH - pitch * 7) / 2;
    const sorted = vm.daily.map((d) => d.count).sort((a, b) => a - b);
    const byDay = new Map(vm.daily.map((d) => [dayOf(d.day), d.count]));
    const shades = ["#FFC98A", "#FB923C", "#DC4A0B", "#7C2408"];
    const startCol = Math.max(0, weeks - columns);
    for (let col = 0; col < columns; col++) {
      for (let row = 0; row < 7; row++) {
        const dayIdx = monday + (startCol + col) * 7 + row;
        const val = byDay.get(dayIdx);
        let fill = "rgba(25,20,18,.08)";
        if (val !== undefined && val > 0) {
          if (privacy) {
            fill = "rgba(25,20,18,.22)";
          } else {
            const rank = sorted.filter((x) => x <= val).length;
            const bucket = Math.min(
              3,
              Math.max(
                0,
                Math.ceil((rank / Math.max(1, sorted.length)) * 4) - 1,
              ),
            );
            fill = shades[bucket]!;
          }
        }
        o.push({
          k: "rect",
          x: left + col * pitch,
          y: top + row * pitch,
          w: Math.max(2, pitch * 0.84),
          h: Math.max(2, pitch * 0.84),
          r: Math.max(1, pitch * 0.2),
          fill,
        });
      }
    }
  }

  return { W, H, prims: o };
}

export function exportHorizonShareCard(
  vm: HorizonStoryViewModel,
  layout: CardLayout,
  frame: CardFrame,
  copy: HorizonShareCopy,
  options: {
    readonly privacy: boolean;
    readonly isSamplePreview: boolean;
  },
): Promise<Blob> {
  return exportVectorScenePng(() =>
    buildHorizonShareCard(vm, layout, frame, copy, options),
  );
}

export function formatLocalBadge(
  vm: HorizonStoryViewModel,
  locale: string,
  template: (percent: string) => string,
): string | null {
  if (!vm.summary.meta.coverage.hasModelUsage) return null;
  const pct = formatStoryPercent(vm.summary.localAutonomy.localRatio, locale);
  return template(pct);
}
