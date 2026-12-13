// Single source of truth for Wave 2B desktop optional capability packs,
// shared between build scripts (`build-optional-packs.mjs`) and the Desktop
// main process (`src/main/optional-packs/profile.ts`).
export const PACKAGE_PROFILES = Object.freeze(["slim", "offline-full"]);

export const OPTIONAL_PACK_IDS = Object.freeze([
  "voice",
  "computer-use",
  "windows-shell",
]);

/** Apple Developer Team ID pinned on trycua/cua macOS CuaDriver binaries. */
export const CUA_MACOS_TEAM_ID = "YCK386LBJ7";

export const CUA_MACOS_CODESIGN_REQUIREMENT =
  'identifier "cua-driver" and anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "YCK386LBJ7"';

export const OPTIONAL_PACK_CATALOG = Object.freeze({
  voice: Object.freeze({
    id: "voice",
    label: "Voice Calls & Meeting Recorder",
    description:
      "LiveKit SFU, audio-minimal FFmpeg/FFprobe, @livekit/rtc-ffi-bindings, sharp/libvips, and @linger/voice-runtime.",
    mode: "expert",
    required: false,
    defaultSelected: false,
    extractTo: "extensions/voice",
    platforms: Object.freeze(["darwin-arm64", "linux-x64", "win32-x64"]),
  }),
  "computer-use": Object.freeze({
    id: "computer-use",
    label: "Computer-Use & Browser Agent",
    description:
      "CuaDriver desktop GUI automation, Playwright MCP browser agent, photon-node, quickjs-wasi, and jiti.",
    mode: "expert",
    required: false,
    defaultSelected: false,
    extractTo: "extensions/computer-use",
    platforms: Object.freeze(["darwin-arm64", "linux-x64", "win32-x64"]),
    macosCodesignBinaries: Object.freeze([
      "cua/cua-driver",
      "cua/CuaDriver.app/Contents/MacOS/cua-driver",
    ]),
    codesignTeamId: CUA_MACOS_TEAM_ID,
  }),
  "windows-shell": Object.freeze({
    id: "windows-shell",
    label: "Windows Expert Shell Pack",
    description:
      "Pruned PortableGit and PowerShell 7 runtime when native Windows Git Bash or pwsh is unavailable.",
    mode: "expert",
    required: false,
    defaultSelected: false,
    extractTo: "extensions/windows-shell",
    platforms: Object.freeze(["win32-x64"]),
  }),
});
