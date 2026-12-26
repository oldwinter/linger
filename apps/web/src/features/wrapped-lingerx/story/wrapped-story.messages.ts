import { defineMessages } from "@/i18n/messages";

export const wrappedLingerxStoryMessages = defineMessages(
  "wrappedLingerxStory",
  {
    // Dual-style switcher
    styleSwitcherAria: "Summary report style",
    styleTheater: "5-Act Theater",
    styleTheaterShort: "Theater",
    styleHorizon: "Horizon Story",
    styleHorizonShort: "Horizon",
    popoverStyleLabel: "Report Style",
    popoverStyleSub:
      "Switch between the 5-Act Theater and the color-blocked Horizon Story.",

    // Cover slide
    coverAria: "LingerX Horizon Story Cover",
    coverTitleYear: "Your {year} in LingerX.",
    coverTitle30d: "Your last 30 days in LingerX.",
    coverSubtitleYear:
      "A color-blocked story of your rhythm, assistants, models, and local autonomy.",
    coverSubtitle30d:
      "A crisp replay of your recent 30-day streak across assistants and local models.",
    coverStart: "Start Story",
    coverReading: "Reading your year…",
    coverSparseHint:
      "Your space is still warming up — explore with real numbers so far, or preview a full sample story.",
    coverDeviceOnline: "online",
    coverDeviceOffline: "offline",
    coverBack: "Back",

    // Transport & chrome
    transportBack: "Back",
    transportPause: "Pause",
    transportPlay: "Play",
    transportNext: "Next",
    transportReplay: "Replay",
    transportClose: "Close",
    privacyToggleAria: "Toggle Privacy Blur",

    // Slide 1: Start / Activity timeline
    startTitleYear: "{count} moments since {date}.",
    startTitlePeriod: "{count} moments in this window.",
    startLine:
      "{messages} messages and {agentRuns} assistant runs across {days} active days.",
    startCaption: "Daily activity across your space",

    // Slide 2: Model family mix
    familiesStuckTitle: "You stayed with {family}.",
    familiesSwitchedOnceTitle: "{first} or {second}? You switched once.",
    familiesSwitchedTwiceTitle: "{first} or {second}? You switched twice.",
    familiesSwitchedManyTitle:
      "{first} or {second}? You switched {count} times.",
    familiesLine: "Monthly share across your local and cloud models.",
    familyLocal: "Local",
    familyClaude: "Claude",
    familyOpenAI: "OpenAI",
    familyGemini: "Gemini",
    familyOther: "Other",

    // Slide 3: Main model Gantt
    mainModelTitleDays: "{model} led your space for {days} days.",
    mainModelTitleRuns: "{model} carried {runs} runs.",
    mainModelTiedLine: "Tied closely with {second}.",
    mainModelRunnerUpLine: "Followed by {second} across {total} model runs.",
    mainModelDayUnit: "d",

    // Slide 4: Model volume stacks
    volumeTitleTokens: "Your assistants processed {tokens} tokens.",
    volumeTitleRuns: "Your models completed {runs} runs.",
    volumeLineLocalMajority:
      "{percent} stayed on your own hardware across {localRuns} local runs.",
    volumeLineBalanced:
      "{localRuns} local runs alongside {cloudRuns} cloud runs.",
    volumeRestLabel: "The rest",

    // Slide 5: Connected hardware & local purity
    hardwareTitlePure: "{percent} of your runs stayed local.",
    hardwareTitleMulti: "Your space spanned {count} connected devices.",
    hardwareTitleSingle: "Anchored on {device}.",
    hardwareLine:
      "{localRuns} local runs and {cloudRuns} cloud runs across your space.",
    hardwareLocalShare: "{percent} local",
    hardwareMoreDevices: "{count} more devices",
    hardwareFootnote: "Screen fill reflects your local-first execution ratio.",
    hardwareDefaultDevice: "This Computer",
    deviceKindDesktop: "Desktop",
    deviceKindLaptop: "Laptop",
    deviceKindServer: "Host",
    deviceKindMobile: "Mobile",

    // Slide 6: Crew collaboration Sankey
    crewFlowTitle: "{to} teamed up most with {from}.",
    crewFlowLineDefault: "{from} and {to} shared {count} handoffs.",
    crewFlowLineHover: "{from} → {to}: {count} shared exchanges.",
    crewFlowAria: "Collaboration flows between your assistants",

    // Slide 7: 24-hour rhythm
    hoursQuietTitle: "You barely checked in from {from} to {to}.",
    hoursPeakTitle: "{hour} is your peak hour.",
    hoursQuietLine: "You were busiest at {hour}.",
    hoursAlwaysOnLine: "Every hour of the day saw activity in your space.",

    // Slide 8: Pace trend blocks
    paceGrowthTitle: "You went from {from} to {to} moments a day.",
    pacePeakTitle: "At your peak you hit {peak} moments a day.",
    paceGrowthLine: "{fromPeriod} to {toPeriod}.",
    pacePeakLine: "That peak landed in {period}.",
    paceLegendOne: "Each block is 1 moment on an average active day.",
    paceLegendMany: "Each block is {each} moments on an average active day.",

    // Slide 9: 100-dot highlight matrix
    dotLocalTitle: "{percent} of your runs stayed on-device.",
    dotLocalLine: "{local} local runs out of {total} total model runs.",
    dotAutoTitle: "{percent} of your automations succeeded.",
    dotAutoLine: "{succeeded} succeeded across {total} automation runs.",
    dotActiveTitle: "You showed up on {percent} of the year.",
    dotActiveLine: "{activeDays} active days with a {streak}-day best streak.",
    dotYouLabel: "Yours",
    dotGridAria: "100-dot ratio grid showing {percent}",
    dotFootnoteLeft: "Every dot is 1%",
    dotFootnoteRight: "{year} space record",

    // Slide 10: Night watch & background autonomy
    nightWatchTitle: "Your assistants handled {count} after-hours moments.",
    nightWatchAutoTitle:
      "Your automations ran {count} times in the background.",
    nightWatchLine:
      "{percent} of autonomous work ran between 23:00 and 07:00 while you rested.",
    nightWatchAutoLine:
      "{succeeded} completed cleanly across {automations} background workflows.",
    nightWatchStartLabel: "23:00",
    nightWatchEndLabel: "07:00",
    nightWatchFooter: "After-hours window · 23:00 – 07:00",
    nightWatchHover: "{hour} · {count} autonomous events",

    // Slide 11: Highlight thread folded ribbon
    threadTitle: "One conversation. {count} messages.",
    threadFooter: "{range} · {days} active days",
    threadFooterSimple: "{title} · {count} messages",
    threadHoverLine: "{count} messages on {date}",

    // Slide 12: Peak workday orbital laps
    workdayHoursTitle: "Your assistants worked {hours} hours in one day.",
    workdayEventsTitle: "Your space hit {count} moments in one day.",
    workdayCenterDays: "days",
    workdayCenterHours: "hours",
    workdayCenterMoments: "moments",
    workdayFooter: "{date} · {count} threads",
    workdayFooterEvents: "{date} · busiest day of the window",
    workdayHoverHours: "{hours} hr",
    workdayHoverMinutes: "{minutes} min",

    // Slide 13: Persona title + 3D city skyline
    titlePrefix: "You’re the",
    titleQualNight:
      "{percent} of your autonomous activity ran after hours — peaking at {hour}.",
    titleQualLocal:
      "{percent} of your model runs stayed private on your own hardware.",
    titleQualOrchestrator:
      "{agents} active assistants collaborated across {collabs} shared exchanges.",
    titleQualAutomation:
      "{autos} background automations kept your workflows moving automatically.",
    titleQualSteady:
      "{activeDays} active days with a {streak}-day consecutive streak.",
    cityTagLine: "{count} moments on {date}",
    cityTagPeak: "Peak day",

    // Slide 14: Finale Share Card
    finaleCaption: "See you next year.",
    finaleCaption30d: "Keep the momentum going.",
    finaleCardAria: "LingerX Wrapped {year} share card",
    finaleFrameAria: "Card frame",
    finaleFrameDark: "Dark",
    finaleFrameLight: "Light",
    finaleCopyImage: "Copy Image",
    finaleSavePng: "Save PNG",
    finaleCopied: "Copied",
    finaleSaved: "Saved",
    finaleFailed: "Failed",
    shareMainModel: "My main model",
    shareTopAgent: "My lead assistant",
    shareMainModelDays: "for {days} days",
    shareMainModelRuns: "{runs} runs",
    shareAgentsUnit: "active assistants",
    shareLocalBadge: "{percent} local",
    shareAutomationsUnit: "automations run",
    shareWorkdayHoursUnit: "assistant hours in a day",
    shareBusiestHour: "my busiest hour",
    shareMessagesUnit: "messages",
    shareLongestThreadUnit: "messages in one thread",
    shareStreakUnit: "day best streak",
    shareActiveDaysUnit: "active days",
    shareWrappedBadge: "Wrapped {year}",
    shareWrappedBadge30d: "30-Day Replay",
    shareRedactedTitle: "Private Workspace",
  },
);
