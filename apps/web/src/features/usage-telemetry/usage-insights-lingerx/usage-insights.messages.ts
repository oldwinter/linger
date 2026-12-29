import { defineMessages } from "@/i18n/messages";

export const usageInsightsMessages = defineMessages("usageInsights", {
  // Prompt cache expiry countdown inside ComposerContextGauge.
  cacheRemainingExact: "Cache {time} left",
  cacheRemainingEstimated: "Cache ~{time} left",
  cacheDetailTitle: "Prompt cache window",
  cacheDetailExactBadge: "Exact",
  cacheDetailEstimatedBadge: "Estimated",
  cacheRereadTokensOnly:
    "{tokens} cached tokens will re-read at full input rate if expired",
  cacheRereadWithCost:
    "{tokens} cached tokens (~+{cost} extra if re-read after expiry)",
  cacheWarningPillAria: "Prompt cache expiring in {time}",
  cacheWarningPillTitle:
    "Prompt cache expires soon ({time}). Sending a follow-up before expiry reuses cached tokens.",
  cacheWarningPillEstimatedTitle:
    "Estimated prompt cache window ends soon (~{time}). Sending a follow-up before expiry may reuse cached tokens.",

  // 53-week daily activity heatmap on the Usage page.
  heatmapTitle: "53-Week Activity Heatmap",
  heatmapSubtitle:
    "Daily token volume and completed runs across the past 53 weeks (UTC).",
  heatmapAria: "53-week daily usage activity heatmap",
  heatmapLegendLess: "Less",
  heatmapLegendMore: "More",
  heatmapActiveDaysSummary: "{activeDays} active days · {tokens} tokens",
  heatmapEmptyHint: "Hover or focus a day cell to inspect exact usage.",
  heatmapCellSummary: "{date} · {runs} runs · {tokens} tokens · {cost}",
  heatmapCellSummaryNoCost: "{date} · {runs} runs · {tokens} tokens",
  heatmapCellNoActivity: "{date} · No recorded runs",
  heatmapDaySun: "Sun",
  heatmapDayMon: "Mon",
  heatmapDayTue: "Tue",
  heatmapDayWed: "Wed",
  heatmapDayThu: "Thu",
  heatmapDayFri: "Fri",
  heatmapDaySat: "Sat",
  heatmapMonthJan: "Jan",
  heatmapMonthFeb: "Feb",
  heatmapMonthMar: "Mar",
  heatmapMonthApr: "Apr",
  heatmapMonthMay: "May",
  heatmapMonthJun: "Jun",
  heatmapMonthJul: "Jul",
  heatmapMonthAug: "Aug",
  heatmapMonthSep: "Sep",
  heatmapMonthOct: "Oct",
  heatmapMonthNov: "Nov",
  heatmapMonthDec: "Dec",

  // 5-way token composition & prompt cache savings card.
  compositionTitle: "Token Composition & Cache Savings",
  compositionSubtitle:
    "Uncached input, completion output, reasoning, and prompt cache read/write breakdown for this window.",
  compositionBarAria: "Five-way token composition breakdown",
  compositionInput: "Uncached Input",
  compositionOutput: "Output",
  compositionReasoning: "Reasoning",
  compositionCacheRead: "Cache Read",
  compositionCacheWrite: "Cache Write",
  compositionSavingsLabel: "Estimated Prompt Cache Savings",
  compositionSavingsUnavailable: "Pricing unavailable for active models",
  compositionSavingsSubline:
    "Saved vs. full uncached input rates on catalog-priced cloud models.",
  compositionReasoningIncludedNote:
    "Output excludes reasoning tokens ({tokens} total completion output)",

  // Opt-in minimal sidebar quota tail (default OFF).
  sidebarQuotaTitle: "Sidebar Usage Indicator",
  sidebarQuotaDescription:
    "Optionally show a compact live metric at the trailing edge of the sidebar Usage item. Off by default.",
  sidebarQuotaGroupAria: "Sidebar usage indicator mode",
  sidebarQuotaOff: "Off",
  sidebarQuotaOffHint: "Keep the sidebar clean with no usage badge.",
  sidebarQuotaTodayTokens: "Today's tokens",
  sidebarQuotaTodayTokensHint: "Show today's total tokens (UTC).",
  sidebarQuotaTodayCost: "Today's est. cost",
  sidebarQuotaTodayCostHint: "Show today's estimated cloud spend (UTC).",
  sidebarQuotaTightestPlanLimit: "Tightest plan limit",
  sidebarQuotaTightestPlanLimitHint:
    "Show the tightest active subscription quota window.",
  sidebarUsageNavLabel: "Usage",
  sidebarTailTodayTokensTitle: "Today's tokens: {value}",
  sidebarTailTodayCostTitle: "Today's estimated cloud cost: {value}",
  sidebarTailUsageUnavailableTitle: "Today's usage is unavailable",
  sidebarTailPlanLimitTitle: "Tightest plan limit ({window}): {percent}% used",
  sidebarTailPlanLimitUnavailableTitle: "No active plan quota window reported",
});
