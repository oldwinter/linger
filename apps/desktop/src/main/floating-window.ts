import {
  screen,
  type BaseWindow,
  type WindowOpenHandlerResponse,
} from "electron";
import {
  isVoiceIslandFrameName,
  isVoiceIslandInsetFrameName,
  sameOrigin,
  voiceWindowRequest,
} from "./navigation.js";
import { currentShellColors } from "./shell-theme.js";
import {
  voiceIslandInset,
  voiceIslandSupported,
  voiceWindowOptions,
  type VoiceWindowKind,
} from "./voice-window.js";

export function floatingWindow(
  details: { frameName: string; url: string },
  serverUrl: string | undefined,
  fromUrl: string,
  main: BaseWindow | undefined,
): WindowOpenHandlerResponse | undefined {
  if (
    details.frameName === "linger-commute-card" &&
    details.url === "about:blank" &&
    serverUrl &&
    sameOrigin(fromUrl, serverUrl)
  ) {
    return {
      action: "allow",
      overrideBrowserWindowOptions: {
        ...voiceWindowOptions(process.platform),
        backgroundColor: currentShellColors().canvas,
        minWidth: 300,
        minHeight: 350,
      },
    };
  }
  if (voiceWindowRequest(details, serverUrl, fromUrl)) {
    const kind: VoiceWindowKind =
      isVoiceIslandFrameName(details.frameName) &&
      voiceIslandSupported(process.platform)
        ? "island"
        : "recording";
    // Only apply the transparent shadow inset when the page explicitly
    // negotiated it via the `-inset` target prefix; older Web builds that
    // open the legacy `-island` target keep tight 360x48 geometry.
    const inset =
      kind === "island" && isVoiceIslandInsetFrameName(details.frameName)
        ? voiceIslandInset(process.platform)
        : 0;

    const workArea =
      main && !main.isDestroyed()
        ? screen.getDisplayMatching(main.getBounds()).workArea
        : undefined;
    return {
      action: "allow",
      overrideBrowserWindowOptions: {
        ...(kind === "recording"
          ? { backgroundColor: currentShellColors().canvas }
          : {}),
        ...voiceWindowOptions(process.platform, kind, inset, workArea),
      },
    };
  }
  return undefined;
}
