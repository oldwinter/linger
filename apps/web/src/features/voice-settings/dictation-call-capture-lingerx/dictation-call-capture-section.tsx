import { CallCaptureSettingsSection } from "./call-capture-settings-section";
import {
  desktopGlobalDictation,
  desktopMeetingCallDetector,
} from "./desktop-bridges";
import {
  dictationCallCaptureMessages as m,
  useDictationT,
} from "./dictation-call-capture-copy";
import { GlobalDictationSection } from "./global-dictation-section";

export {
  MeetingCallCountdownBanner,
  RecordingCallAutoStopNotice,
} from "./meeting-call-countdown-banner";

export function DictationCallCaptureSection() {
  const t = useDictationT();
  const dictationBridge = desktopGlobalDictation();
  const callDetectorBridge = desktopMeetingCallDetector();

  if (!dictationBridge && !callDetectorBridge) {
    return (
      <div
        className="rounded-2xl bg-muted/45 px-4 py-3 text-xs text-muted-foreground shadow-outline"
        data-testid="dictation-call-capture-desktop-only"
      >
        <p className="leading-relaxed">{t(m.desktopOnlyNotice)}</p>
      </div>
    );
  }

  return (
    <div
      className="flex flex-col gap-8"
      data-testid="dictation-call-capture-container"
    >
      {dictationBridge ? (
        <GlobalDictationSection bridge={dictationBridge} />
      ) : null}
      {callDetectorBridge ? (
        <CallCaptureSettingsSection bridge={callDetectorBridge} />
      ) : null}
    </div>
  );
}

export default DictationCallCaptureSection;
