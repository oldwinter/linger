import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ChildProcess } from "node:child_process";

import { afterEach, describe, expect, it, vi } from "vitest";

import { tempDirectory } from "../test-support.js";
import { isMeetingAppExcluded, matchMeetingApp } from "./catalog.js";
import {
  CallProbeAbortedError,
  CallProbeTimeoutError,
  WINDOWS_CALL_PROBE_PS,
  WINDOWS_PACKAGED_PATHLESS_ALLOWLIST,
  classifyWindowsProbeErrorClass,
  createBoundedCommandRunner,
  createDefaultMeetingCallProbe,
  parseMacDndAssertions,
  parseMacMicOccupancy,
  parseMacRunningApps,
  parsePactlSourceOutputs,
  parseWindowsCallProbeOutput,
  parseWpctlStatus,
  type BoundedCommandRunner,
  type ProbeSpawnFn,
} from "./platform-probes.js";

// Forbidden audio-capture binaries or native audio capture APIs.
// Privacy invariant: the detector MUST NEVER open an audio stream or record.
const FORBIDDEN_AUDIO_CAPTURE_PATTERN =
  /\b(?:rec|sox|ffmpeg|arecord|parec|pw-record|AVAudioEngine|AudioQueueNewInput|waveInOpen|IAudioCaptureClient)\b/i;

function createFakeChild(pid = 4242): {
  readonly child: ChildProcess;
  readonly stdout: EventEmitter;
  readonly stderr: EventEmitter;
  readonly killCalls: NodeJS.Signals[];
  emitClose: (code: number | null) => void;
  emitStdout: (text: string) => void;
} {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const killCalls: NodeJS.Signals[] = [];
  const child = Object.assign(new EventEmitter(), {
    pid,
    stdout,
    stderr,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn((signal?: NodeJS.Signals) => {
      if (signal) killCalls.push(signal);
      return true;
    }),
  });
  return {
    child: child as unknown as ChildProcess,
    stdout,
    stderr,
    killCalls,
    emitClose: (code: number | null) => {
      child.exitCode = code;
      child.emit("close", code);
    },
    emitStdout: (text: string) => {
      stdout.emit("data", Buffer.from(text, "utf8"));
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("meeting app catalog and exclusion matching", () => {
  it("recognizes all default meeting apps across bundleIds, executables, and localized names", () => {
    expect(
      matchMeetingApp({ bundleId: "us.zoom.xos", name: "zoom.us" }),
    ).toMatchObject({ id: "zoom", name: "Zoom" });

    expect(
      matchMeetingApp({
        name: "\u817e\u8baf\u4f1a\u8bae",
        executable: "WeMeetApp.exe",
      }),
    ).toMatchObject({ id: "tencent-meeting", name: "Tencent Meeting" });

    expect(
      matchMeetingApp({
        bundleId: "com.electron.lark",
        name: "\u98de\u4e66",
      }),
    ).toMatchObject({ id: "feishu-lark", name: "Feishu / Lark" });

    expect(
      matchMeetingApp({
        bundleId: "MSTeams_8wekyb3d8bbwe",
        executable: "ms-teams.exe",
      }),
    ).toMatchObject({ id: "microsoft-teams", name: "Microsoft Teams" });

    expect(
      matchMeetingApp({
        bundleId: "com.tencent.xinWeChat",
        name: "\u5fae\u4fe1",
      }),
    ).toMatchObject({ id: "wechat", name: "WeChat" });

    expect(matchMeetingApp({ name: "Slack" })).toMatchObject({
      id: "slack",
      name: "Slack",
    });

    expect(matchMeetingApp({ name: "Discord" })).toMatchObject({
      id: "discord",
      name: "Discord",
    });

    expect(
      matchMeetingApp({ bundleId: "com.apple.FaceTime", name: "FaceTime" }),
    ).toMatchObject({ id: "facetime", name: "FaceTime" });

    expect(
      matchMeetingApp({ executable: "CiscoCollabHost.exe" }),
    ).toMatchObject({ id: "webex", name: "Webex" });
  });

  it("classifies browser calls with Google Meet / web-call hints and self-excludes LingerX & recorders", () => {
    expect(
      matchMeetingApp({
        bundleId: "com.google.Chrome",
        name: "Google Chrome",
        windowTitle: "Meet - abc-defg-hij - Google Chrome",
      }),
    ).toMatchObject({ id: "google-meet", name: "Google Meet" });

    expect(
      matchMeetingApp({
        bundleId: "com.google.Chrome",
        name: "Google Chrome",
      }),
    ).toMatchObject({ id: "browser-call", name: "Google Chrome Call" });

    // Self-exclusion: LingerX and audio capture tools are never treated as calls.
    expect(
      matchMeetingApp({
        bundleId: "dev.oldwinter.lingerx.desktop",
        name: "LingerX",
      }),
    ).toBeNull();
    expect(
      matchMeetingApp({ name: "Linger", executable: "linger" }),
    ).toBeNull();
    expect(matchMeetingApp({ executable: "ffmpeg" })).toBeNull();
    expect(matchMeetingApp({ executable: "sox" })).toBeNull();
  });

  it("matches excludedApps case-insensitively by id, name, bundleId, executable, and catalog alias", () => {
    const zoom = {
      id: "zoom",
      name: "Zoom",
      bundleId: "us.zoom.xos",
      executable: "C:\\Zoom\\Zoom.exe",
    };
    expect(isMeetingAppExcluded(zoom, ["ZOOM"])).toBe(true);
    expect(isMeetingAppExcluded(zoom, ["us.zoom.xos"])).toBe(true);
    expect(isMeetingAppExcluded(zoom, ["zoom.exe"])).toBe(true);
    expect(isMeetingAppExcluded(zoom, ["Discord"])).toBe(false);

    const tencent = {
      id: "tencent-meeting",
      name: "Tencent Meeting",
      bundleId: "com.tencent.meeting",
    };
    expect(isMeetingAppExcluded(tencent, ["WeMeet"])).toBe(true);
    expect(isMeetingAppExcluded(tencent, ["\u817e\u8baf\u4f1a\u8bae"])).toBe(
      true,
    );

    const browserCall = {
      id: "browser-call",
      name: "Google Chrome Call",
      bundleId: "com.google.Chrome",
    };
    expect(isMeetingAppExcluded(browserCall, ["Google Chrome"])).toBe(true);
    expect(isMeetingAppExcluded(browserCall, ["chrome"])).toBe(true);
  });
});

describe("pure OS metadata parsers", () => {
  it("distinguishes macOS microphone input occupancy from output-only audio playback", () => {
    const outputOnlyIoreg = `
      +-o AppleHDAEngineOutput <class AppleHDAEngineOutput, id 0x100>
        "IOAudioEngineState" = 1
        +-o IOAudioStream <class IOAudioStream, id 0x101>
          "IOAudioStreamDirection" = 0
      +-o AppleHDAEngineInput <class AppleHDAEngineInput, id 0x102>
        "IOAudioEngineState" = 0
        +-o IOAudioStream <class IOAudioStream, id 0x103>
          "IOAudioStreamDirection" = 1
    `;
    expect(parseMacMicOccupancy(outputOnlyIoreg, "")).toEqual({
      micActive: false,
      assertionPids: [],
    });

    const micActiveIoreg = `
      +-o AppleHDAEngineInput:1F,3 <class AppleHDAEngineInput, id 0x200>
        "IOAudioEngineState" = 1
        +-o IOAudioStream <class IOAudioStream, id 0x201>
          "IOAudioStreamDirection" = 1
    `;
    const pmsetWithZoom = `
      Listed by owning process:
        pid 412(coreaudiod): [0x001] PreventUserIdleSystemSleep named: "com.apple.audio.BuiltInMicrophoneDevice.audio-in"
        pid 9001(zoom.us): [0x002] PreventUserIdleDisplaySleep named: "Zoom meeting active"
    `;
    const occupancy = parseMacMicOccupancy(micActiveIoreg, pmsetWithZoom);
    expect(occupancy.micActive).toBe(true);
    expect(occupancy.assertionPids).toContain(9001);

    // Prioritizes apps holding active pmset assertions when multiple apps are open.
    const apps = parseMacRunningApps(
      JSON.stringify([
        { pid: 1001, bundleId: "com.tinyspeck.slackmacgap", name: "Slack" },
        { pid: 9001, bundleId: "us.zoom.xos", name: "zoom.us" },
      ]),
      occupancy.assertionPids,
    );
    expect(apps.map((app) => app.id)).toEqual(["zoom", "slack"]);
  });

  it("parses macOS Focus/Do-Not-Disturb Assertions.json safely", () => {
    expect(
      parseMacDndAssertions(
        JSON.stringify({
          data: [{ storeAssertionRecords: [{ assertionUUID: "abc" }] }],
        }),
      ),
    ).toBe(true);
    expect(
      parseMacDndAssertions(
        JSON.stringify({ data: [{ storeAssertionRecords: [] }] }),
      ),
    ).toBe(false);
    expect(parseMacDndAssertions("not-json")).toBe(false);
  });

  it("parses Windows CapabilityAccessManager JSON output and Focus Assist state", () => {
    const parsed = parseWindowsCallProbeOutput(
      JSON.stringify({
        micActive: true,
        dndActive: true,
        apps: [
          {
            name: "Zoom",
            bundleId: "",
            executable:
              "C:\\Users\\alice\\AppData\\Roaming\\Zoom\\bin\\Zoom.exe",
            windowTitle: "Zoom Meeting",
          },
          {
            name: "chrome",
            bundleId: "",
            executable:
              "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            windowTitle: "Meet - team-sync - Google Chrome",
          },
        ],
      }),
    );
    expect(parsed.micActive).toBe(true);
    expect(parsed.dndActive).toBe(true);
    expect(parsed.activeApps.map((a) => a.id)).toEqual(["zoom", "google-meet"]);

    // PowerShell 5.1 ConvertTo-Json single-object unwrap resilience.
    const singleObjParsed = parseWindowsCallProbeOutput(
      JSON.stringify({
        micActive: true,
        dndActive: false,
        apps: {
          name: "WeMeetApp",
          bundleId: "",
          executable: "C:\\Program Files\\WeMeet\\WeMeetApp.exe",
          windowTitle: "Tencent Meeting",
        },
      }),
    );
    expect(singleObjParsed.micActive).toBe(true);
    expect(singleObjParsed.activeApps.map((a) => a.id)).toEqual([
      "tencent-meeting",
    ]);

    expect(parseWindowsCallProbeOutput("{bad")).toEqual({
      micActive: false,
      activeApps: [],
      dndActive: false,
      rawClientCount: 0,
    });
  });

  it("preserves dndActive on empty Windows apps arrays, handles BOM/multi-item/single-object payloads, and matches packaged UWP/MSIX & dotted names", () => {
    // Empty apps with dndActive: true must preserve dndActive without false micActive.
    expect(
      parseWindowsCallProbeOutput(
        JSON.stringify({ micActive: false, apps: [], dndActive: true }),
      ),
    ).toEqual({
      micActive: false,
      activeApps: [],
      dndActive: true,
      rawClientCount: 0,
    });

    // UTF-8 BOM + 1-item array for packaged New Teams (MSTeams_8wekyb3d8bbwe).
    expect(
      parseWindowsCallProbeOutput(
        `\uFEFF${JSON.stringify({
          micActive: true,
          dndActive: false,
          apps: [
            {
              name: "MSTeams",
              bundleId: "MSTeams_8wekyb3d8bbwe",
              executable:
                "C:\\Program Files\\WindowsApps\\MSTeams_24295.605.3225.8804_x64__8wekyb3d8bbwe\\ms-teams.exe",
              windowTitle: "Daily Standup | Microsoft Teams",
            },
          ],
        })}`,
      ),
    ).toEqual({
      micActive: true,
      activeApps: [
        {
          id: "microsoft-teams",
          name: "Microsoft Teams",
          bundleId: "MSTeams_8wekyb3d8bbwe",
          executable:
            "C:\\Program Files\\WindowsApps\\MSTeams_24295.605.3225.8804_x64__8wekyb3d8bbwe\\ms-teams.exe",
        },
      ],
      dndActive: false,
      rawClientCount: 1,
    });

    // Single-object defensive unwrap for packaged Microsoft.Teams_8wekyb3d8bbwe (dotted name preserved).
    expect(
      parseWindowsCallProbeOutput(
        JSON.stringify({
          micActive: true,
          dndActive: true,
          apps: {
            name: "Microsoft.Teams",
            bundleId: "Microsoft.Teams_8wekyb3d8bbwe",
            executable: "Microsoft.Teams_8wekyb3d8bbwe",
            windowTitle: "",
          },
        }),
      ),
    ).toEqual({
      micActive: true,
      activeApps: [
        {
          id: "microsoft-teams",
          name: "Microsoft Teams",
          bundleId: "Microsoft.Teams_8wekyb3d8bbwe",
          executable: "Microsoft.Teams_8wekyb3d8bbwe",
        },
      ],
      dndActive: true,
      rawClientCount: 1,
    });

    // Multi-item array with packaged Zoom Workplace, Store Slack, ms-teams, and an unrecognized dotted exe.
    const multi = parseWindowsCallProbeOutput(
      JSON.stringify({
        micActive: true,
        dndActive: false,
        apps: [
          {
            name: "ZoomVideoCommunications.ZoomWorkplace",
            bundleId: "ZoomVideoCommunications.ZoomWorkplace_abc123def4567",
            executable:
              "C:\\Program Files\\WindowsApps\\ZoomVideoCommunications.ZoomWorkplace_6.1_x64__abc123def4567\\Zoom.exe",
            windowTitle: "Zoom Workplace",
          },
          {
            name: "91750D7E.Slack",
            bundleId: "91750D7E.Slack_8she8kybcnzg4",
            executable: "91750D7E.Slack_8she8kybcnzg4",
            windowTitle: "",
          },
          {
            name: "my.call.app",
            bundleId: "",
            executable: "C:\\Program Files\\My.Call\\my.call.app.exe",
            windowTitle: "My Call App",
          },
        ],
      }),
    );
    expect(multi.micActive).toBe(true);
    expect(multi.rawClientCount).toBe(3);
    expect(multi.activeApps.map((a) => a.id)).toEqual(["zoom", "slack"]);

    // Direct catalog checks for packaged MSIX/UWP and dotted app identifiers.
    expect(
      matchMeetingApp({
        name: "Microsoft.Teams",
        bundleId: "Microsoft.Teams_8wekyb3d8bbwe",
      }),
    ).toMatchObject({ id: "microsoft-teams", name: "Microsoft Teams" });
    expect(
      matchMeetingApp({
        name: "MicrosoftTeams",
        bundleId: "MicrosoftTeams_8wekyb3d8bbwe",
      }),
    ).toMatchObject({ id: "microsoft-teams", name: "Microsoft Teams" });
    expect(matchMeetingApp({ name: "ms-teams" })).toMatchObject({
      id: "microsoft-teams",
      name: "Microsoft Teams",
    });
    expect(
      matchMeetingApp({
        name: "Zoom.Workplace",
        executable: "C:\\Program Files\\Zoom\\Zoom.Workplace.exe",
      }),
    ).toMatchObject({ id: "zoom", name: "Zoom" });
    expect(
      matchMeetingApp({
        name: "ZoomVideoCommunications.ZoomWorkplace",
        bundleId: "ZoomVideoCommunications.ZoomWorkplace_abc123",
      }),
    ).toMatchObject({ id: "zoom", name: "Zoom" });
    expect(matchMeetingApp({ bundleId: "com.slack.Slack" })).toMatchObject({
      id: "slack",
      name: "Slack",
    });
    expect(
      matchMeetingApp({
        name: "my.call.app",
        executable: "C:\\Program Files\\My.Call\\my.call.app.exe",
      }),
    ).toBeNull();

    // Exclusion matching also honors dotted & packaged aliases.
    expect(
      isMeetingAppExcluded(
        {
          id: "microsoft-teams",
          name: "Microsoft Teams",
          bundleId: "Microsoft.Teams_8wekyb3d8bbwe",
        },
        ["Microsoft.Teams"],
      ),
    ).toBe(true);
    expect(
      isMeetingAppExcluded(
        {
          id: "zoom",
          name: "Zoom",
          executable: "C:\\Program Files\\Zoom\\Zoom.Workplace.exe",
        },
        ["Zoom.Workplace"],
      ),
    ).toBe(true);
  });

  it("parses Linux pactl source-outputs (skipping corked/meter streams) and wpctl status", () => {
    const pactlStdout = `
Source Output #11
\tDriver: protocol-native.c
\tCorked: yes
\tProperties:
\t\tapplication.name = "Zoom"
\t\tapplication.process.binary = "zoom"

Source Output #12
\tDriver: protocol-native.c
\tCorked: no
\tProperties:
\t\tapplication.id = "org.PulseAudio.pavucontrol"
\t\tmedia.name = "Peak detect"

Source Output #13
\tDriver: protocol-native.c
\tCorked: no
\tProperties:
\t\tmedia.name = "WEBRTC VoiceEngine"
\t\tapplication.name = "Feishu"
\t\tapplication.process.binary = "feishu"
\t\tapplication.process.id = "5521"
`;
    const pactlClients = parsePactlSourceOutputs(pactlStdout);
    expect(pactlClients).toHaveLength(1);
    expect(pactlClients[0]).toMatchObject({
      name: "Feishu",
      executable: "feishu",
      pid: 5521,
    });

    const wpctlStdout = `
PipeWire 'pipewire-0' [1.0.3]
Audio
 ├─ Devices:
 │      42. Built-in Audio
 └─ Streams:
        81. Spotify
             82. output_FL       > Built-in Audio:playback_FL [active]
        95. Discord
             96. input_FL        < Built-in Audio:capture_FL [active]
Video
 └─ Streams:
`;
    const wpctlClients = parseWpctlStatus(wpctlStdout);
    expect(wpctlClients).toEqual([{ name: "Discord", executable: "Discord" }]);
  });
});

describe("bounded command runner hygiene and zero-audio-capture privacy", () => {
  it("passes windowsHide: true on every spawn and rejects pre-aborted signals without spawning", async () => {
    const spawnSpy = vi.fn<ProbeSpawnFn>(() => {
      const fake = createFakeChild(101);
      queueMicrotask(() => {
        fake.emitStdout("ok");
        fake.emitClose(0);
      });
      return fake.child;
    });

    const runner = createBoundedCommandRunner({
      platform: "win32",
      spawnImpl: spawnSpy,
    });

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      runner.run("powershell.exe", ["-Command", "1"], {
        signal: aborted.signal,
      }),
    ).rejects.toBeInstanceOf(CallProbeAbortedError);
    expect(spawnSpy).not.toHaveBeenCalled();

    const res = await runner.run("powershell.exe", ["-Command", "1"]);
    expect(res.stdout).toBe("ok");
    expect(spawnSpy).toHaveBeenCalledOnce();
    expect(spawnSpy.mock.calls[0]![2]).toMatchObject({
      windowsHide: true,
      detached: false,
    });
  });

  it("escalates SIGTERM -> SIGKILL across process group when a probe hangs past timeout", async () => {
    vi.useFakeTimers();
    const fake = createFakeChild(7777);
    const groupKills: Array<{ pid: number; signal: NodeJS.Signals }> = [];

    const runner = createBoundedCommandRunner({
      platform: "darwin",
      timeoutMs: 100,
      sigkillGraceMs: 50,
      exitWaitMs: 50,
      spawnImpl: () => fake.child,
      killProcessGroup: (pid, signal) => {
        groupKills.push({ pid, signal });
        if (signal === "SIGKILL") {
          fake.emitClose(null);
        }
      },
    });

    const pending = runner.run("ioreg", ["-r", "-c", "IOAudioEngine"]);
    const rejection = expect(pending).rejects.toBeInstanceOf(
      CallProbeTimeoutError,
    );

    await vi.advanceTimersByTimeAsync(100);
    expect(groupKills).toEqual([{ pid: 7777, signal: "SIGTERM" }]);

    await vi.advanceTimersByTimeAsync(50);
    expect(groupKills).toEqual([
      { pid: 7777, signal: "SIGTERM" },
      { pid: 7777, signal: "SIGKILL" },
    ]);

    await rejection;
  });

  it("terminates active child processes on dispose() and refuses subsequent spawns", async () => {
    vi.useFakeTimers();
    const fake = createFakeChild(8888);
    const groupKills: Array<{ pid: number; signal: NodeJS.Signals }> = [];

    const runner = createBoundedCommandRunner({
      platform: "linux",
      timeoutMs: 10_000,
      sigkillGraceMs: 40,
      exitWaitMs: 40,
      spawnImpl: () => fake.child,
      killProcessGroup: (pid, signal) => {
        groupKills.push({ pid, signal });
        if (signal === "SIGTERM") fake.emitClose(null);
      },
    });

    const inFlight = runner.run("pactl", ["list", "source-outputs"]);
    // Absorb expected abort/close settlement once disposed.
    inFlight.catch(() => undefined);

    const disposePromise = runner.dispose();
    await vi.advanceTimersByTimeAsync(10);
    await disposePromise;

    expect(groupKills).toEqual([{ pid: 8888, signal: "SIGTERM" }]);
    await expect(runner.run("pactl", ["info"])).rejects.toBeInstanceOf(
      CallProbeAbortedError,
    );
  });

  it("never invokes audio recording binaries or audio capture APIs across macOS, Windows, and Linux probes", async () => {
    const recordedCommands: Array<{
      readonly file: string;
      readonly args: readonly string[];
    }> = [];

    const mockRunner: BoundedCommandRunner = {
      run: async (file, args) => {
        recordedCommands.push({ file, args });
        if (file === "ioreg") {
          return {
            stdout:
              '+-o Mic <class IOAudioEngine>\n"IOAudioEngineState" = 1\n"IOAudioStreamDirection" = 1',
            stderr: "",
            exitCode: 0,
          };
        }
        if (file === "pmset") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "osascript") {
          return {
            stdout: JSON.stringify([
              { pid: 10, bundleId: "us.zoom.xos", name: "zoom.us" },
            ]),
            stderr: "",
            exitCode: 0,
          };
        }
        if (file === "powershell.exe") {
          return {
            stdout: JSON.stringify({
              micActive: true,
              dndActive: false,
              apps: [{ name: "Zoom", executable: "Zoom.exe" }],
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (file === "pactl" && args[0] === "info") {
          return { stdout: "Server Name: PulseAudio", stderr: "", exitCode: 0 };
        }
        if (file === "pactl" && args[0] === "list") {
          return {
            stdout: 'Source Output #1\nCorked: no\napplication.name = "Zoom"\n',
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "", exitCode: 1 };
      },
      dispose: async () => undefined,
    };

    for (const platform of ["darwin", "win32", "linux"] as const) {
      const probe = createDefaultMeetingCallProbe({
        platform,
        runner: mockRunner,
        readDndFile: () => JSON.stringify({ data: [] }),
      });
      const cap = await probe.getCapability();
      expect(cap.supported).toBe(true);
      const res = await probe.probe();
      expect(res.micActive).toBe(true);
      expect(res.activeApps[0]?.id).toBe("zoom");
    }

    expect(recordedCommands.length).toBeGreaterThanOrEqual(6);
    for (const cmd of recordedCommands) {
      const combined = `${cmd.file} ${cmd.args.join(" ")}`;
      expect(
        FORBIDDEN_AUDIO_CAPTURE_PATTERN.test(combined),
        `Probe must never invoke audio capture command/API: ${combined}`,
      ).toBe(false);
    }
  });

  it("degrades honestly to unsupported on Linux without pactl/wpctl and on unknown platforms", async () => {
    const failingRunner: BoundedCommandRunner = {
      run: async () => ({ stdout: "", stderr: "not found", exitCode: 127 }),
      dispose: async () => undefined,
    };

    const linuxProbe = createDefaultMeetingCallProbe({
      platform: "linux",
      runner: failingRunner,
    });
    expect(await linuxProbe.getCapability()).toEqual({
      supported: false,
      platform: "linux",
      mode: "unsupported",
      reason: expect.stringContaining("pactl"),
    });

    const freebsdProbe = createDefaultMeetingCallProbe({
      platform: "freebsd",
      runner: failingRunner,
    });
    expect(await freebsdProbe.getCapability()).toEqual({
      supported: false,
      platform: "freebsd",
      mode: "unsupported",
      reason: expect.stringContaining("freebsd"),
    });
  });

  it("terminates Windows probe process trees with hidden taskkill /PID /T /F on timeout, abort, and dispose", async () => {
    vi.useFakeTimers();

    // 1. Timeout spawns `taskkill /PID <pid> /T /F` with `windowsHide: true` and awaits tree-kill + exit.
    const psChild = createFakeChild(5150);
    const taskkillChild = createFakeChild(9901);
    const spawnCalls: Array<{
      readonly file: string;
      readonly args: readonly string[];
      readonly options: {
        readonly stdio: ["ignore", "pipe", "pipe"];
        readonly detached: boolean;
        readonly windowsHide: true;
      };
    }> = [];

    const runnerTimeout = createBoundedCommandRunner({
      platform: "win32",
      timeoutMs: 100,
      sigkillGraceMs: 40,
      exitWaitMs: 60,
      win32TreeKillTimeoutMs: 200,
      spawnImpl: (file, args, options) => {
        spawnCalls.push({ file, args, options });
        if (file === "taskkill") {
          setTimeout(() => {
            psChild.emitClose(null);
            taskkillChild.emitClose(0);
          }, 25);
          return taskkillChild.child;
        }
        return psChild.child;
      },
    });

    const timedOut = runnerTimeout.run("powershell.exe", ["-Command", "sleep"]);
    let timeoutSettled = false;
    const timeoutExpect = expect(
      timedOut.finally(() => {
        timeoutSettled = true;
      }),
    ).rejects.toBeInstanceOf(CallProbeTimeoutError);

    await vi.advanceTimersByTimeAsync(100);
    // taskkill has been launched with hidden process-tree flags, and teardown waits for it.
    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[1]).toEqual({
      file: "taskkill",
      args: ["/PID", "5150", "/T", "/F"],
      options: {
        stdio: ["ignore", "pipe", "pipe"],
        detached: false,
        windowsHide: true,
      },
    });
    expect(timeoutSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(30);
    await timeoutExpect;
    expect(timeoutSettled).toBe(true);
    expect(psChild.killCalls).toContain("SIGTERM");

    // 2. AbortSignal invokes win32 tree kill via injectable helper and awaits bounded exit.
    const abortChild = createFakeChild(6160);
    const treeKills: Array<{
      readonly pid: number;
      readonly timeoutMs: number;
    }> = [];
    const runnerAbort = createBoundedCommandRunner({
      platform: "win32",
      timeoutMs: 10_000,
      sigkillGraceMs: 30,
      exitWaitMs: 50,
      win32TreeKillTimeoutMs: 150,
      spawnImpl: () => abortChild.child,
      killWindowsTree: async (pid, timeoutMs) => {
        treeKills.push({ pid, timeoutMs });
        await new Promise<void>((res) => setTimeout(res, 20));
        abortChild.emitClose(null);
      },
    });

    const ac = new AbortController();
    const abortedRun = runnerAbort.run("powershell.exe", ["-Command", "wait"], {
      signal: ac.signal,
    });
    const abortExpect = expect(abortedRun).rejects.toBeInstanceOf(
      CallProbeAbortedError,
    );
    ac.abort();
    await vi.advanceTimersByTimeAsync(25);
    await abortExpect;
    expect(treeKills).toEqual([{ pid: 6160, timeoutMs: 150 }]);

    // 3. dispose() awaits win32 process-tree kill before resolving.
    const disposeChild = createFakeChild(7170);
    let treeKillFinished = false;
    const runnerDispose = createBoundedCommandRunner({
      platform: "win32",
      timeoutMs: 10_000,
      sigkillGraceMs: 30,
      exitWaitMs: 50,
      win32TreeKillTimeoutMs: 150,
      spawnImpl: () => disposeChild.child,
      killWindowsTree: async (pid) => {
        expect(pid).toBe(7170);
        await new Promise<void>((res) => setTimeout(res, 40));
        treeKillFinished = true;
        disposeChild.emitClose(null);
      },
    });

    const inFlight = runnerDispose.run("powershell.exe", ["-Command", "wait"]);
    inFlight.catch(() => undefined);

    let disposeDone = false;
    const disposePromise = runnerDispose.dispose().then(() => {
      disposeDone = true;
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(disposeDone).toBe(false);
    await vi.advanceTimersByTimeAsync(25);
    await disposePromise;
    expect(treeKillFinished).toBe(true);
    expect(disposeDone).toBe(true);
  });

  it("settles run() promptly on dispose() without an external AbortSignal and clears timeout timer", async () => {
    vi.useFakeTimers();
    const fake = createFakeChild(9191);
    const runner = createBoundedCommandRunner({
      platform: "linux",
      timeoutMs: 10_000,
      sigkillGraceMs: 40,
      exitWaitMs: 40,
      spawnImpl: () => fake.child,
      killProcessGroup: (_pid, signal) => {
        if (signal === "SIGTERM") {
          setTimeout(() => fake.emitClose(null), 5);
        }
      },
    });

    const inFlight = runner.run("pactl", ["list", "source-outputs"]);
    const rejection = expect(inFlight).rejects.toBeInstanceOf(
      CallProbeAbortedError,
    );

    const disposePromise = runner.dispose();
    // Advance only 10ms (nowhere near the 10_000ms timeout): run() MUST reject promptly.
    await vi.advanceTimersByTimeAsync(10);
    await Promise.all([disposePromise, rejection]);
  });

  it("settles isolated real sleeping Node child promptly on dispose() without external AbortSignal and reaps PID", async () => {
    const dir = tempDirectory();
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    type RunOutcome =
      | { readonly ok: true }
      | { readonly ok: false; readonly error: unknown };

    const observeRun = (promise: Promise<unknown>): Promise<RunOutcome> =>
      promise.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );

    // 1. Dispose path without external AbortSignal: use generous command timeout
    // so Node child boot under busy CPU load never races PID readiness, attach
    // rejection observer immediately, and measure strictly dispose() -> settle.
    const pidFile = path.join(dir, "child.pid");
    const runner = createBoundedCommandRunner({
      timeoutMs: 10_000,
      sigkillGraceMs: 100,
      exitWaitMs: 250,
    });
    try {
      const settledRun = observeRun(
        runner.run(
          process.execPath,
          [
            "-e",
            "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 60000);",
            pidFile,
          ],
          { timeoutMs: 10_000 },
        ),
      );

      let childPid = 0;
      await vi.waitFor(
        () => {
          expect(existsSync(pidFile)).toBe(true);
          const parsed = Number.parseInt(
            readFileSync(pidFile, "utf8").trim(),
            10,
          );
          expect(Number.isInteger(parsed) && parsed > 0).toBe(true);
          childPid = parsed;
        },
        { timeout: 5_000, interval: 10 },
      );
      expect(isAlive(childPid)).toBe(true);

      const startedDisposeAt = performance.now();
      const disposePromise = runner.dispose();
      const outcome = await settledRun;
      const settleMs = performance.now() - startedDisposeAt;
      await disposePromise;

      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toBeInstanceOf(CallProbeAbortedError);
      }
      // Previously hung until timeout expired instead of settling on close.
      expect(settleMs).toBeLessThan(500);
      expect(isAlive(childPid)).toBe(false);
    } finally {
      await runner.dispose();
    }

    // 2. Control: external AbortSignal also settles promptly and reaps child.
    const controlPidFile = path.join(dir, "control.pid");
    const controlRunner = createBoundedCommandRunner({
      timeoutMs: 10_000,
      sigkillGraceMs: 100,
      exitWaitMs: 250,
    });
    try {
      const ac = new AbortController();
      const settledControl = observeRun(
        controlRunner.run(
          process.execPath,
          [
            "-e",
            "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 60000);",
            controlPidFile,
          ],
          { timeoutMs: 10_000, signal: ac.signal },
        ),
      );

      let controlPid = 0;
      await vi.waitFor(
        () => {
          expect(existsSync(controlPidFile)).toBe(true);
          const parsed = Number.parseInt(
            readFileSync(controlPidFile, "utf8").trim(),
            10,
          );
          expect(Number.isInteger(parsed) && parsed > 0).toBe(true);
          controlPid = parsed;
        },
        { timeout: 5_000, interval: 10 },
      );
      expect(isAlive(controlPid)).toBe(true);

      const startedAbortAt = performance.now();
      ac.abort();
      const controlOutcome = await settledControl;
      expect(performance.now() - startedAbortAt).toBeLessThan(500);
      expect(controlOutcome.ok).toBe(false);
      if (!controlOutcome.ok) {
        expect(controlOutcome.error).toBeInstanceOf(CallProbeAbortedError);
      }
      expect(isAlive(controlPid)).toBe(false);
    } finally {
      await controlRunner.dispose();
    }
  });

  it("drains all parallel Linux and macOS probe children before rejecting on abort", async () => {
    vi.useFakeTimers();

    // 1. Linux parallel probe: gsettings exits in 2ms while pactl takes 35ms.
    let pactlExited = false;
    let gsettingsExited = false;
    const linuxChildren = new Map<number, ReturnType<typeof createFakeChild>>();
    let nextPid = 6000;

    const linuxRunner = createBoundedCommandRunner({
      platform: "linux",
      timeoutMs: 10_000,
      sigkillGraceMs: 50,
      exitWaitMs: 100,
      spawnImpl: (file, args) => {
        const pid = (nextPid += 1);
        const fake = createFakeChild(pid);
        linuxChildren.set(pid, fake);
        if (file === "pactl" && args[0] === "info") {
          queueMicrotask(() => {
            fake.emitStdout("Server Name: PulseAudio\n");
            fake.emitClose(0);
          });
        }
        return fake.child;
      },
      killProcessGroup: (pid, signal) => {
        if (signal !== "SIGTERM") return;
        const fake = linuxChildren.get(pid);
        if (!fake) return;
        // pid 6002 is pactl list (slow 35ms exit), pid 6003 is gsettings (fast 2ms exit).
        const delayMs = pid === 6002 ? 35 : 2;
        setTimeout(() => {
          if (pid === 6002) pactlExited = true;
          if (pid === 6003) gsettingsExited = true;
          fake.emitClose(null);
        }, delayMs);
      },
    });

    const linuxProbe = createDefaultMeetingCallProbe({
      platform: "linux",
      runner: linuxRunner,
    });
    expect((await linuxProbe.getCapability()).supported).toBe(true);

    const linuxAc = new AbortController();
    let linuxProbeSettled = false;
    const linuxOutcome = linuxProbe.probe(linuxAc.signal).then(
      () => {
        linuxProbeSettled = true;
        return { ok: true as const };
      },
      (error: unknown) => {
        linuxProbeSettled = true;
        return { ok: false as const, error };
      },
    );

    // Let detectLinuxBackend microtask finish and spawn both parallel commands.
    await Promise.resolve();
    await Promise.resolve();
    linuxAc.abort();

    // At 10ms, gsettings exited (2ms) but pactl is still exiting (35ms): probe MUST NOT settle early.
    await vi.advanceTimersByTimeAsync(10);
    expect(gsettingsExited).toBe(true);
    expect(pactlExited).toBe(false);
    expect(linuxProbeSettled).toBe(false);

    // At 40ms, both sibling children have exited and probe rejects with CallProbeAbortedError.
    await vi.advanceTimersByTimeAsync(30);
    const linuxRes = await linuxOutcome;
    expect(pactlExited).toBe(true);
    expect(linuxProbeSettled).toBe(true);
    expect(linuxRes.ok).toBe(false);
    if (!linuxRes.ok) {
      expect(linuxRes.error).toBeInstanceOf(CallProbeAbortedError);
    }

    // 2. macOS parallel probe: ioreg exits in 2ms while pmset takes 35ms.
    let ioregExited = false;
    let pmsetExited = false;
    const macChildren = new Map<number, ReturnType<typeof createFakeChild>>();
    let macPid = 7000;

    const macRunner = createBoundedCommandRunner({
      platform: "darwin",
      timeoutMs: 10_000,
      sigkillGraceMs: 50,
      exitWaitMs: 100,
      spawnImpl: () => {
        const pid = (macPid += 1);
        const fake = createFakeChild(pid);
        macChildren.set(pid, fake);
        return fake.child;
      },
      killProcessGroup: (pid, signal) => {
        if (signal !== "SIGTERM") return;
        const fake = macChildren.get(pid);
        if (!fake) return;
        const delayMs = pid === 7002 ? 35 : 2;
        setTimeout(() => {
          if (pid === 7001) ioregExited = true;
          if (pid === 7002) pmsetExited = true;
          fake.emitClose(null);
        }, delayMs);
      },
    });
    const macProbe = createDefaultMeetingCallProbe({
      platform: "darwin",
      runner: macRunner,
      readDndFile: () => JSON.stringify({ data: [] }),
    });

    const macAc = new AbortController();
    let macProbeSettled = false;
    const macOutcome = macProbe.probe(macAc.signal).then(
      () => {
        macProbeSettled = true;
        return { ok: true as const };
      },
      (error: unknown) => {
        macProbeSettled = true;
        return { ok: false as const, error };
      },
    );

    macAc.abort();
    await vi.advanceTimersByTimeAsync(10);
    expect(ioregExited).toBe(true);
    expect(pmsetExited).toBe(false);
    expect(macProbeSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(30);
    const macRes = await macOutcome;
    expect(pmsetExited).toBe(true);
    expect(macProbeSettled).toBe(true);
    expect(macRes.ok).toBe(false);
    if (!macRes.ok) {
      expect(macRes.error).toBeInstanceOf(CallProbeAbortedError);
    }
  });

  it("invalidates cached Linux backend and fails closed after probe.dispose()", async () => {
    const spawnSpy = vi.fn<ProbeSpawnFn>((file, args) => {
      const fake = createFakeChild(4401);
      queueMicrotask(() => {
        if (file === "pactl" && args[0] === "info") {
          fake.emitStdout("Server Name: PulseAudio\n");
          fake.emitClose(0);
          return;
        }
        if (file === "pactl" && args[0] === "list") {
          fake.emitStdout(
            'Source Output #1\nCorked: no\napplication.name = "Zoom"\n',
          );
          fake.emitClose(0);
          return;
        }
        fake.emitClose(1);
      });
      return fake.child;
    });

    const runner = createBoundedCommandRunner({
      platform: "linux",
      spawnImpl: spawnSpy,
    });
    const probe = createDefaultMeetingCallProbe({
      platform: "linux",
      runner,
    });

    expect(await probe.getCapability()).toEqual({
      supported: true,
      platform: "linux",
      mode: "linux_pipewire_pulse_probe",
    });
    const active = await probe.probe();
    expect(active.micActive).toBe(true);
    expect(active.activeApps[0]?.id).toBe("zoom");

    await probe.dispose();

    // Must never reuse stale cached Linux backend once disposed.
    await expect(probe.getCapability()).rejects.toBeInstanceOf(
      CallProbeAbortedError,
    );
    await expect(probe.probe()).rejects.toBeInstanceOf(CallProbeAbortedError);
  });
});

describe("Windows 11 PowerShell 5.1 probe script invariants and diagnostics (#2907)", () => {
  it("keeps WINDOWS_CALL_PROBE_PS PowerShell 5.1-safe without @($list) in PSCustomObject, global ErrorAction silencing, PS 7 syntax, or Add-Type", () => {
    // 1. Primary #2907 fix: materialize `$script:apps.ToArray()` into a plain array
    // before constructing `[PSCustomObject]@{}` — NEVER pass `@($list)` or `$(...)`
    // inside any `[PSCustomObject]@{}` literal (crashes PowerShell 5.1 with
    // `System.ArgumentException: Argument types do not match`).
    expect(WINDOWS_CALL_PROBE_PS).toContain(
      "$appsArr = $script:apps.ToArray()",
    );
    expect(WINDOWS_CALL_PROBE_PS).toContain(
      "[PSCustomObject]@{ micActive = ($appsArr.Length -gt 0); apps = $appsArr; dndActive = [bool]$dnd } | ConvertTo-Json -Compress -Depth 4",
    );
    expect(WINDOWS_CALL_PROBE_PS).not.toMatch(/\[PSCustomObject\]@\{[^}]*@\(/i);
    expect(WINDOWS_CALL_PROBE_PS).not.toMatch(
      /\[PSCustomObject\]@\{[^}]*\$\(/i,
    );
    expect(WINDOWS_CALL_PROBE_PS).not.toContain("@($script:apps)");

    // 2. Targeted error handling only: NO global `$ErrorActionPreference = 'SilentlyContinue'`
    // that swallows serialization crashes.
    expect(WINDOWS_CALL_PROBE_PS).not.toMatch(
      /\$ErrorActionPreference\s*=\s*['"]SilentlyContinue['"]/i,
    );
    expect(WINDOWS_CALL_PROBE_PS).toContain("-ErrorAction SilentlyContinue");
    expect(WINDOWS_CALL_PROBE_PS).toContain("try {");
    expect(WINDOWS_CALL_PROBE_PS).toContain("} catch {");

    // 3. Secondary Defect A: NO bypass skipping live-process verification for packaged
    // UWP/MSIX apps; must verify against `\WindowsApps\`, `AppModel\Repository\Packages`
    // (`PackageRootFolder`), and tightened pathless fallback, filtering when empty.
    expect(WINDOWS_CALL_PROBE_PS).not.toMatch(
      /if\s*\(\s*\$nonPackaged\s+-and/i,
    );
    expect(WINDOWS_CALL_PROBE_PS).toContain("\\\\WindowsApps\\\\");
    expect(WINDOWS_CALL_PROBE_PS).toContain("AppModel\\Repository\\Packages");
    expect(WINDOWS_CALL_PROBE_PS).toContain("PackageRootFolder");
    expect(WINDOWS_CALL_PROBE_PS).toContain("$knownPkgProcs = @{");
    expect(WINDOWS_CALL_PROBE_PS).toContain("$normFull.Length -ge 10");
    expect(WINDOWS_CALL_PROBE_PS).toContain("$candLeaf.Length -ge 10");
    expect(WINDOWS_CALL_PROBE_PS).not.toContain("$candLeaf.Length -ge 4");
    expect(WINDOWS_CALL_PROBE_PS).toContain(
      "if ($matched.Count -eq 0) { continue }",
    );

    // 4. Secondary Defect B: NO blind `[System.IO.Path]::GetFileNameWithoutExtension`
    // truncating dotted packaged identifiers; strips only executable extensions.
    expect(WINDOWS_CALL_PROBE_PS).not.toContain("GetFileNameWithoutExtension");
    expect(WINDOWS_CALL_PROBE_PS).toContain(
      "(?i)\\.(exe|com|bat|cmd|msi|msix)$",
    );

    // 5. Strict PowerShell 5.1 + command-line safety: zero PS 7-only operators,
    // zero `Add-Type`, zero slow `Get-AppxPackage`, zero double quotes, zero audio APIs.
    expect(WINDOWS_CALL_PROBE_PS).not.toMatch(/\?\.(?![i])|\?\?|&&|\|\|/);
    expect(WINDOWS_CALL_PROBE_PS).not.toMatch(/-AsHashtable\b/i);
    expect(WINDOWS_CALL_PROBE_PS).not.toMatch(/\bAdd-Type\b/i);
    expect(WINDOWS_CALL_PROBE_PS).not.toMatch(/\bGet-AppxPackage\b/i);
    expect(WINDOWS_CALL_PROBE_PS).not.toContain('"');
    expect(FORBIDDEN_AUDIO_CAPTURE_PATTERN.test(WINDOWS_CALL_PROBE_PS)).toBe(
      false,
    );
    expect(WINDOWS_CALL_PROBE_PS.length).toBeLessThan(8_000);

    // 6. Lexical sanity: balanced single quotes, braces, parentheses, and brackets
    // outside single-quoted string literals.
    let inSingleQuote = false;
    let curlyDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    for (let i = 0; i < WINDOWS_CALL_PROBE_PS.length; i += 1) {
      const ch = WINDOWS_CALL_PROBE_PS[i];
      if (ch === "'") {
        if (inSingleQuote && WINDOWS_CALL_PROBE_PS[i + 1] === "'") {
          i += 1;
          continue;
        }
        inSingleQuote = !inSingleQuote;
        continue;
      }
      if (inSingleQuote) continue;
      if (ch === "{") curlyDepth += 1;
      else if (ch === "}") curlyDepth -= 1;
      else if (ch === "(") parenDepth += 1;
      else if (ch === ")") parenDepth -= 1;
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]") bracketDepth -= 1;
      expect(curlyDepth).toBeGreaterThanOrEqual(0);
      expect(parenDepth).toBeGreaterThanOrEqual(0);
      expect(bracketDepth).toBeGreaterThanOrEqual(0);
    }
    expect(inSingleQuote).toBe(false);
    expect(curlyDepth).toBe(0);
    expect(parenDepth).toBe(0);
    expect(bracketDepth).toBe(0);
  });

  it("extracts dotted and packaged app names without truncation and matches WindowsApps package paths accurately", () => {
    // Mirror the exact PowerShell stripping regex embedded in WINDOWS_CALL_PROBE_PS.
    const extRegexMatch =
      /\$cleanName\s*=\s*\$leaf\s*-replace\s*'\(\?i\)([^']+)'/u.exec(
        WINDOWS_CALL_PROBE_PS,
      );
    expect(extRegexMatch).not.toBeNull();
    const stripExecutableExt = new RegExp(extRegexMatch![1]!, "i");

    const cleanNonPackaged = (rawKey: string): string => {
      const exe = rawKey.replaceAll("#", "\\");
      const leaf = exe.replace(/[/\\]+$/u, "").replace(/^.*[/\\]/u, "");
      return leaf.replace(stripExecutableExt, "");
    };
    const cleanPackaged = (
      rawKey: string,
    ): { pkgName: string; pubId: string; cleanName: string } => {
      const idx = rawKey.lastIndexOf("_");
      const pkgName =
        idx > 0 && idx < rawKey.length - 1 ? rawKey.slice(0, idx) : rawKey;
      const pubId =
        idx > 0 && idx < rawKey.length - 1 ? rawKey.slice(idx + 1) : "";
      return {
        pkgName,
        pubId,
        cleanName: pkgName.replace(stripExecutableExt, ""),
      };
    };

    expect(
      cleanNonPackaged("C:#Users#me#AppData#Local#Zoom#bin#Zoom.exe"),
    ).toBe("Zoom");
    expect(cleanNonPackaged("C:#Program Files#My.App#my.dotted.app.exe")).toBe(
      "my.dotted.app",
    );
    expect(cleanNonPackaged("C:#Program Files#Zoom#Zoom.Workplace")).toBe(
      "Zoom.Workplace",
    );

    expect(cleanPackaged("Microsoft.Teams_8wekyb3d8bbwe")).toEqual({
      pkgName: "Microsoft.Teams",
      pubId: "8wekyb3d8bbwe",
      cleanName: "Microsoft.Teams",
    });
    expect(
      cleanPackaged("ZoomVideoCommunications.ZoomWorkplace_abc123def4567"),
    ).toEqual({
      pkgName: "ZoomVideoCommunications.ZoomWorkplace",
      pubId: "abc123def4567",
      cleanName: "ZoomVideoCommunications.ZoomWorkplace",
    });
    expect(cleanPackaged("com.slack.Slack")).toEqual({
      pkgName: "com.slack.Slack",
      pubId: "",
      cleanName: "com.slack.Slack",
    });

    // Verify WindowsApps path regex matches packaged binaries (even with renamed exe)
    // and rejects lookalike prefix collisions.
    const buildWinAppsRegex = (pkgName: string, pubId: string): RegExp => {
      const esc = (value: string): string =>
        value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      return pubId
        ? new RegExp(
            `\\\\WindowsApps\\\\${esc(pkgName)}(?:_[^\\\\]*)?_${esc(pubId)}\\\\`,
            "i",
          )
        : new RegExp(
            `\\\\WindowsApps\\\\${esc(pkgName)}(?:_[^\\\\]*)?\\\\`,
            "i",
          );
    };

    const teamsRe = buildWinAppsRegex("MSTeams", "8wekyb3d8bbwe");
    expect(
      teamsRe.test(
        "C:\\Program Files\\WindowsApps\\MSTeams_24295.605.3225.8804_x64__8wekyb3d8bbwe\\ms-teams.exe",
      ),
    ).toBe(true);
    expect(
      teamsRe.test(
        "C:\\Program Files\\WindowsApps\\MSTeamsHelper_1.0_x64__8wekyb3d8bbwe\\helper.exe",
      ),
    ).toBe(false);
    expect(
      teamsRe.test(
        "C:\\Program Files\\WindowsApps\\MSTeams_24295.605.3225.8804_x64__otherpub12345\\ms-teams.exe",
      ),
    ).toBe(false);
  });

  it("rejects short or generic PFN tokens in the pathless UWP/MSIX fallback while preserving known packaged apps and specific dotted packages", () => {
    // Extract the exact allowlist, dotted-package regex, min-length threshold,
    // and generic-leaf stopword regex embedded in WINDOWS_CALL_PROBE_PS so this
    // test tracks the shipped PowerShell logic directly.
    const dottedReMatch = /elseif \(\$cleanName -match '([^']+)'\)/u.exec(
      WINDOWS_CALL_PROBE_PS,
    );
    const minLenMatch = /\$normFull\.Length -ge (\d+)/u.exec(
      WINDOWS_CALL_PROBE_PS,
    );
    const genericLeafMatch = /\$candLeaf -notmatch '([^']+)'/u.exec(
      WINDOWS_CALL_PROBE_PS,
    );
    expect(dottedReMatch).not.toBeNull();
    expect(minLenMatch).not.toBeNull();
    expect(genericLeafMatch).not.toBeNull();

    const dottedPackageRe = new RegExp(dottedReMatch![1]!, "i");
    const minNormLength = Number.parseInt(minLenMatch![1]!, 10);
    const genericLeafRe = new RegExp(genericLeafMatch![1]!, "i");
    expect(minNormLength).toBeGreaterThanOrEqual(10);

    // Every allowlist entry must be present verbatim inside WINDOWS_CALL_PROBE_PS.
    for (const [pkg, procs] of Object.entries(
      WINDOWS_PACKAGED_PATHLESS_ALLOWLIST,
    )) {
      expect(WINDOWS_CALL_PROBE_PS).toContain(
        `'${pkg}' = '${procs.join(",")}'`,
      );
    }
    // Generic bare words must NEVER be present in the allowlist.
    for (const generic of ["teams", "app", "chat", "meet", "call", "voice"]) {
      expect(
        Object.prototype.hasOwnProperty.call(
          WINDOWS_PACKAGED_PATHLESS_ALLOWLIST,
          generic,
        ),
      ).toBe(false);
    }

    const matchesPathlessFallback = (
      rawPfn: string,
      processName: string,
    ): boolean => {
      const idx = rawPfn.lastIndexOf("_");
      const pkgName =
        idx > 0 && idx < rawPfn.length - 1 ? rawPfn.slice(0, idx) : rawPfn;
      const cleanName = pkgName.replace(
        /\.(?:exe|com|bat|cmd|msi|msix)$/iu,
        "",
      );
      const pkgLower = cleanName.toLowerCase();
      const allowed = new Set<string>();

      const known = WINDOWS_PACKAGED_PATHLESS_ALLOWLIST[pkgLower];
      if (known) {
        for (const tok of known) allowed.add(tok);
      } else if (dottedPackageRe.test(cleanName)) {
        const normFull = cleanName.replace(/[^A-Za-z0-9]+/gu, "").toLowerCase();
        if (normFull.length >= minNormLength) allowed.add(normFull);
        const candLeaf = cleanName
          .replace(/^.*\./u, "")
          .replace(/[^A-Za-z0-9]+/gu, "")
          .toLowerCase();
        if (candLeaf.length >= minNormLength && !genericLeafRe.test(candLeaf)) {
          allowed.add(candLeaf);
        }
      }

      const procNorm = processName.replace(/[^A-Za-z0-9]+/gu, "").toLowerCase();
      return procNorm.length > 0 && allowed.has(procNorm);
    };

    // Short / generic bare PFN tokens MUST be rejected against unrelated pathless processes.
    expect(matchesPathlessFallback("teams_8wekyb3d8bbwe", "teams")).toBe(false);
    expect(matchesPathlessFallback("app_8wekyb3d8bbwe", "app")).toBe(false);
    expect(matchesPathlessFallback("chat_8wekyb3d8bbwe", "chat")).toBe(false);
    expect(matchesPathlessFallback("meet_8wekyb3d8bbwe", "meet")).toBe(false);
    expect(matchesPathlessFallback("Foo.Bar_abc123", "foobar")).toBe(false);
    expect(matchesPathlessFallback("Foo.Bar_abc123", "bar")).toBe(false);
    expect(matchesPathlessFallback("SomeVendor.Teams_abc123", "teams")).toBe(
      false,
    );
    expect(matchesPathlessFallback("SomeVendor.App_abc123", "app")).toBe(false);
    expect(
      matchesPathlessFallback("SomeVendor.Application_abc123", "application"),
    ).toBe(false);

    // Known packaged meeting apps MUST still match their real process names.
    expect(matchesPathlessFallback("MSTeams_8wekyb3d8bbwe", "ms-teams")).toBe(
      true,
    );
    expect(matchesPathlessFallback("MSTeams_8wekyb3d8bbwe", "MSTeams")).toBe(
      true,
    );
    expect(matchesPathlessFallback("MSTeams_8wekyb3d8bbwe", "teams")).toBe(
      false,
    );
    expect(
      matchesPathlessFallback("Microsoft.Teams_8wekyb3d8bbwe", "ms-teams"),
    ).toBe(true);
    expect(
      matchesPathlessFallback(
        "Microsoft.Teams_8wekyb3d8bbwe",
        "MicrosoftTeams",
      ),
    ).toBe(true);
    expect(
      matchesPathlessFallback("Microsoft.Teams_8wekyb3d8bbwe", "teams"),
    ).toBe(false);
    expect(
      matchesPathlessFallback(
        "ZoomVideoCommunications.ZoomWorkplace_abc123",
        "Zoom",
      ),
    ).toBe(true);
    expect(
      matchesPathlessFallback("Zoom.Workplace_abc123", "ZoomWorkplace"),
    ).toBe(true);
    expect(
      matchesPathlessFallback("CiscoWebexMeetings_abc123", "CiscoWebexStart"),
    ).toBe(true);
    expect(
      matchesPathlessFallback("91750D7E.Slack_8she8kybcnzg4", "slack"),
    ).toBe(true);

    // Other sufficiently specific dotted packages (>= 10 normalized chars) match exact full/leaf names.
    expect(
      matchesPathlessFallback(
        "Contoso.SuperConference_abc123",
        "SuperConference",
      ),
    ).toBe(true);
    expect(
      matchesPathlessFallback(
        "Contoso.SuperConference_abc123",
        "ContosoSuperConference",
      ),
    ).toBe(true);
    expect(
      matchesPathlessFallback("Contoso.SuperConference_abc123", "conference"),
    ).toBe(false);
  });

  it("classifies strictly allowlisted PowerShell error classes without leaking arbitrary text", () => {
    expect(
      classifyWindowsProbeErrorClass(
        "System.ArgumentException: Argument types do not match at C:\\Users\\alice\\SecretApp.exe",
      ),
    ).toBe("ArgumentException");
    expect(
      classifyWindowsProbeErrorClass(
        "MethodInvocationException: Exception calling method: System.UnauthorizedAccessException: Access to HKCU:\\Software\\Microsoft denied",
      ),
    ).toBe("UnauthorizedAccessException");
    expect(
      classifyWindowsProbeErrorClass("ParserError: ParseException at line 1"),
    ).toBe("ParseException");
    expect(
      classifyWindowsProbeErrorClass("CustomArgumentException: synthetic"),
    ).toBe("unknown");
    expect(
      classifyWindowsProbeErrorClass(
        "Confidential Board Sync - Zoom C:\\Users\\alice\\SecretApp.exe",
      ),
    ).toBe("unknown");
    expect(classifyWindowsProbeErrorClass("")).toBe("unknown");
  });

  it("fails closed and logs strictly privacy-safe deduplicated structured diagnostics with zero raw stdout/stderr leakage", async () => {
    const warnings: Array<{
      readonly event: string;
      readonly fields?: Record<string, unknown>;
    }> = [];
    const sensitiveStderr1 =
      "System.ArgumentException: Argument types do not match while reading C:\\Users\\alice\\SecretApp.exe under HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager";
    const sensitiveStderr1Repeat =
      "System.ArgumentException: Argument types do not match while reading C:\\Users\\alice\\SecretApp.exe (Confidential Board Sync - Zoom)";
    const sensitiveStdoutInvalid =
      '{"windowTitle":"Confidential Board Sync - Zoom","executable":"C:\\\\Users\\\\alice\\\\SecretApp.exe"';
    const sensitiveStderrInvalid =
      "Warning reading HKCU:\\Software\\Microsoft\\ConsentStore for C:\\Users\\alice\\SecretApp.exe";

    const responses: Array<
      | {
          readonly type: "result";
          readonly stdout: string;
          readonly stderr: string;
          readonly exitCode: number | null;
        }
      | { readonly type: "throw"; readonly error: Error }
    > = [
      // 1. Non-zero exit with allowlisted exception + sensitive paths in stderr.
      {
        type: "result",
        stdout: "",
        stderr: sensitiveStderr1,
        exitCode: 1,
      },
      // 2. Repeated identical structured failure must be deduplicated (no log spam).
      {
        type: "result",
        stdout: "",
        stderr: sensitiveStderr1Repeat,
        exitCode: 1,
      },
      // 3. Recovery poll succeeds cleanly and resets deduplication state.
      {
        type: "result",
        stdout: JSON.stringify({ micActive: false, apps: [], dndActive: true }),
        stderr: "",
        exitCode: 0,
      },
      // 4. Same failure after recovery MUST log again.
      {
        type: "result",
        stdout: "",
        stderr: sensitiveStderr1,
        exitCode: 1,
      },
      // 5. Empty stdout even with exitCode 0 fails closed and logs structured metadata.
      {
        type: "result",
        stdout: "   ",
        stderr: "",
        exitCode: 0,
      },
      // 6. Invalid JSON with sensitive stdout/stderr fails closed without leaking text.
      {
        type: "result",
        stdout: sensitiveStdoutInvalid,
        stderr: sensitiveStderrInvalid,
        exitCode: 0,
      },
      // 7. Runner throws a timeout error -> logs structured timeout reason only.
      {
        type: "throw",
        error: new CallProbeTimeoutError(
          "C:\\Users\\alice\\powershell.exe",
          2_500,
        ),
      },
      // 8. Runner throws a spawn error with sensitive path -> logs structured spawn_error only.
      {
        type: "throw",
        error: new Error("spawn C:\\Users\\alice\\SecretApp.exe ENOENT"),
      },
    ];

    let idx = 0;
    const mockRunner: BoundedCommandRunner = {
      run: async () => {
        const next = responses[idx];
        idx += 1;
        if (!next) {
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        if (next.type === "throw") {
          throw next.error;
        }
        return {
          stdout: next.stdout,
          stderr: next.stderr,
          exitCode: next.exitCode,
        };
      },
      dispose: async () => undefined,
    };

    const probe = createDefaultMeetingCallProbe({
      platform: "win32",
      runner: mockRunner,
      log: {
        warn: (event, fields) => {
          warnings.push({ event, ...(fields ? { fields } : {}) });
        },
      },
    });

    const failClosed = {
      micActive: false,
      activeApps: [],
      dndActive: false,
      rawClientCount: 0,
    };

    // Call 1: fails closed + logs allowlisted errorClass and byte counts only.
    expect(await probe.probe()).toEqual(failClosed);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toEqual({
      event: "meeting_call_detector.win32_probe_failed",
      fields: {
        reason: "exit_nonzero",
        exitCode: 1,
        stdoutBytes: 0,
        stderrBytes: Buffer.byteLength(sensitiveStderr1, "utf8"),
        errorClass: "ArgumentException",
      },
    });

    // Call 2: same structured failure deduplicated.
    expect(await probe.probe()).toEqual(failClosed);
    expect(warnings).toHaveLength(1);

    // Call 3: recovery preserves dndActive and resets deduplication.
    expect(await probe.probe()).toEqual({
      micActive: false,
      activeApps: [],
      dndActive: true,
      rawClientCount: 0,
    });
    expect(warnings).toHaveLength(1);

    // Call 4: same failure after recovery logs again.
    expect(await probe.probe()).toEqual(failClosed);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toEqual(warnings[0]);

    // Call 5: empty stdout with exitCode 0 fails closed and logs.
    expect(await probe.probe()).toEqual(failClosed);
    expect(warnings).toHaveLength(3);
    expect(warnings[2]).toEqual({
      event: "meeting_call_detector.win32_probe_failed",
      fields: {
        reason: "empty_stdout",
        exitCode: 0,
        stdoutBytes: 3,
        stderrBytes: 0,
      },
    });

    // Call 6: invalid JSON fails closed with byte counts + unknown errorClass only.
    expect(await probe.probe()).toEqual(failClosed);
    expect(warnings).toHaveLength(4);
    expect(warnings[3]).toEqual({
      event: "meeting_call_detector.win32_probe_failed",
      fields: {
        reason: "invalid_json",
        exitCode: 0,
        stdoutBytes: Buffer.byteLength(sensitiveStdoutInvalid, "utf8"),
        stderrBytes: Buffer.byteLength(sensitiveStderrInvalid, "utf8"),
        errorClass: "unknown",
      },
    });

    // Call 7: timeout error fails closed with structured reason only.
    expect(await probe.probe()).toEqual(failClosed);
    expect(warnings).toHaveLength(5);
    expect(warnings[4]).toEqual({
      event: "meeting_call_detector.win32_probe_failed",
      fields: {
        reason: "timeout",
        exitCode: null,
        stdoutBytes: 0,
        stderrBytes: 0,
      },
    });

    // Call 8: spawn error fails closed with structured reason only.
    expect(await probe.probe()).toEqual(failClosed);
    expect(warnings).toHaveLength(6);
    expect(warnings[5]).toEqual({
      event: "meeting_call_detector.win32_probe_failed",
      fields: {
        reason: "spawn_error",
        exitCode: null,
        stdoutBytes: 0,
        stderrBytes: 0,
      },
    });

    // Privacy invariant: zero sensitive paths, registry keys, usernames,
    // window titles, or raw stdout/stderr lines anywhere in logged output.
    const serializedWarnings = JSON.stringify(warnings);
    for (const forbidden of [
      "alice",
      "SecretApp",
      "HKCU",
      "Confidential Board Sync",
      "Argument types do not match",
      "ConsentStore",
      "Warning reading",
      "ENOENT",
      "powershell.exe",
      "stdoutSnippet",
    ]) {
      expect(serializedWarnings).not.toContain(forbidden);
    }
    const allowedFieldKeys = new Set([
      "reason",
      "exitCode",
      "stdoutBytes",
      "stderrBytes",
      "errorClass",
    ]);
    for (const entry of warnings) {
      expect(entry.fields).toBeDefined();
      for (const key of Object.keys(entry.fields ?? {})) {
        expect(allowedFieldKeys.has(key)).toBe(true);
      }
    }
  });
});
