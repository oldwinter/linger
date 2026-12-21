import { defineMessages } from "@/i18n/messages";

export const powerAwakeMessages = defineMessages("powerAwake", {
  title: "Keep computer awake while assistants work",
  description:
    "Automatically prevents sleep while assistants are working or local models are busy, then lets your computer rest once finished.",
  modeSleep: "Prevent computer sleep (Recommended)",
  modeDisplay: "Keep screen awake too",
  modeOff: "Off",
  modeSleepHint:
    "Your screen can turn off to save power while local assistants and models finish their work.",
  modeDisplayHint:
    "Keeps both your computer and display awake—helpful when watching live progress or presenting.",
  modeOffHint: "Follow your computer's standard sleep settings at all times.",
  modeOffKeepOnlineHint:
    "Automatic stay-awake is off, but Keep Online is still enabled so this computer will stay awake until you turn Keep Online off.",
  lowBatteryTitle: "Pause automatically on low battery",
  lowBatteryHint:
    "When unplugged and below {percent}% battery, pause stay-awake to protect your laptop battery.",
  saveFailed: "Could not update sleep protection setting. Try again.",
  statusLiveBlockingSleep:
    "Active now · Preventing computer sleep while work runs",
  statusLiveBlockingDisplay:
    "Active now · Keeping screen awake while work runs",
  statusLivePausedManual:
    "Paused for this run · Turns back on automatically for the next task",
  statusLivePausedKeepOnline:
    "Automatic stay-awake paused for this run, but Keep Online is still enabled so this computer will stay awake",
  statusLivePausedLowBattery:
    "Paused on low battery · Resumes automatically once plugged in or charged",
  statusLivePausedLowBatteryPercent:
    "Paused on low battery ({percent}%) · Resumes once plugged in or charged",
  indicatorActive: "Running · Awake",
  indicatorPaused: "Awake paused",
  indicatorLowBattery: "Low battery · Awake paused",
  indicatorAriaActive: "Running and keeping computer awake",
  indicatorAriaPaused: "Stay-awake temporarily paused for this run",
  indicatorAriaLowBattery: "Stay-awake paused because battery is low",
  popoverTitleActive: "Keeping computer awake",
  popoverTitlePaused: "Stay-awake paused for this run",
  popoverTitleLowBattery: "Paused on low battery",
  popoverBodySleep:
    "Preventing computer sleep while work runs. Your screen can still dim or turn off normally.",
  popoverBodyDisplay:
    "Keeping both your computer and screen awake while work runs.",
  popoverBodyPaused:
    "Your computer may sleep normally for the rest of this run. Protection will turn back on automatically for the next task.",
  popoverBodyLowBattery:
    "Unplugged and below {percent}% battery. Protection will resume automatically once plugged in or charged.",
  popoverBodyLowBatteryKnown:
    "Unplugged at {current}% battery (below {threshold}%). Protection will resume automatically once plugged in or charged.",
  actionPauseForRun: "Pause for this run",
  actionResumeForRun: "Resume for this run",
  actionOpenSettings: "Sleep settings…",
});
