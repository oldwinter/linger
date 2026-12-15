import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import {
  readBriefingWavClip,
  saveBriefingAudioFile,
} from "./briefing-audio-io.js";
import { commandManifest } from "./command-manifest.js";
import { EXIT_CODE_PENDING_CONFIRMATION } from "./confirmation-contract.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import {
  briefingMockResponse,
  briefingWavFixtureBytes,
} from "./test-support/command-examples-briefing.js";

const testDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    testDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function runBriefingCli(
  args: readonly string[],
  options: {
    scope?: { kind: "room" | "task"; id: string };
    files?: Record<string, string | Uint8Array>;
    setup?: (cwd: string) => Promise<void>;
    overrideFetch?: (
      endpoint: string,
      req: Request,
    ) => Promise<Response | undefined>;
  } = {},
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-briefing-cli-"));
  testDirs.push(cwd);
  if (options.files) {
    for (const [rel, content] of Object.entries(options.files)) {
      const dest = path.join(cwd, rel);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, content);
    }
  }
  if (options.setup) {
    await options.setup(cwd);
  }
  const env = writeCliConfig(cwd, {
    scope: options.scope ?? { kind: "room", id: "room_briefing_ctx" },
  });
  const requests: {
    method: string;
    path: string;
    query: string;
    headers: Headers;
    body?: Record<string, unknown>;
  }[] = [];

  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const req =
      input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const raw = await req.clone().text();
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
    requests.push({
      method: req.method,
      path: url.pathname,
      query: url.search,
      headers: req.headers,
      body,
    });
    if (options.overrideFetch) {
      const custom = await options.overrideFetch(url.pathname, req.clone());
      if (custom) return custom;
    }
    const mocked = await briefingMockResponse(url.pathname, req.clone());
    return mocked ?? new Response("not found", { status: 404 });
  });

  let stdout = "";
  let stderr = "";
  const code = await runCli([...args], {
    cwd,
    env,
    fetch: fetcher,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr, cwd, requests, fetcher };
}

describe("teamhub Voice Briefing, Local ASR, and Local TTS CLI commands", () => {
  it("reads and refreshes local ASR and TTS runtime status", async () => {
    const asrStatus = await runBriefingCli(["briefing", "asr", "status"]);
    expect(asrStatus.code).toBe(0);
    expect(asrStatus.requests[0]?.path).toBe(
      "/api/agent/v1/briefing/asr/status",
    );
    expect(asrStatus.stdout).toContain("whisper-small");

    const asrRefresh = await runBriefingCli([
      "briefing",
      "asr",
      "refresh",
      "--json",
    ]);
    expect(asrRefresh.code).toBe(0);
    expect(JSON.parse(asrRefresh.stdout)).toEqual({
      computer_id: "lc_one",
      action: "refresh",
    });

    const ttsStatus = await runBriefingCli(["briefing", "tts", "status"]);
    expect(ttsStatus.code).toBe(0);
    expect(ttsStatus.requests[0]?.path).toBe(
      "/api/agent/v1/briefing/tts/status",
    );
    expect(ttsStatus.stdout).toContain("kokoro-82m");

    const ttsRefresh = await runBriefingCli([
      "briefing",
      "tts",
      "refresh",
      "--json",
    ]);
    expect(ttsRefresh.code).toBe(0);
    expect(JSON.parse(ttsRefresh.stdout)).toEqual({
      computer_id: "lc_one",
      action: "refresh",
    });
  });

  it("returns exit code 6 with empty stderr for Tier C local ASR and TTS actions", async () => {
    const asrAct = await runBriefingCli([
      "briefing",
      "asr",
      "action",
      "load",
      "--model",
      "whisper-small",
      "--language",
      "auto",
      "--gpu",
      "--json",
    ]);
    expect(asrAct.code).toBe(EXIT_CODE_PENDING_CONFIRMATION);
    expect(asrAct.stderr).toBe("");
    expect(JSON.parse(asrAct.stdout)).toMatchObject({
      status: "pending_confirmation",
      action_code: "briefing.asr.action",
    });
    expect(asrAct.requests[0]?.body).toMatchObject({
      action: "load",
      model_id: "whisper-small",
      language: "auto",
      use_gpu: true,
    });

    const ttsAct = await runBriefingCli([
      "briefing",
      "tts",
      "action",
      "configure",
      "--model",
      "kokoro-82m",
      "--voice",
      "af_heart",
      "--speed",
      "1.1",
      "--format",
      "wav",
      "--json",
    ]);
    expect(ttsAct.code).toBe(EXIT_CODE_PENDING_CONFIRMATION);
    expect(ttsAct.stderr).toBe("");
    expect(JSON.parse(ttsAct.stdout)).toMatchObject({
      status: "pending_confirmation",
      action_code: "briefing.tts.action",
    });

    const missingModel = await runBriefingCli([
      "briefing",
      "asr",
      "action",
      "download",
    ]);
    expect(missingModel.code).toBe(2);
    expect(missingModel.fetcher).not.toHaveBeenCalled();
  });

  it("strips inline base64 on tts speak by default and saves binary WAV strictly with -o", async () => {
    const metaOnly = await runBriefingCli([
      "briefing",
      "tts",
      "speak",
      "--text",
      "Morning check.",
      "--json",
    ]);
    expect(metaOnly.code).toBe(0);
    expect(metaOnly.requests[0]?.query).toBe("");
    const metaPayload = JSON.parse(metaOnly.stdout) as Record<string, unknown>;
    expect(metaPayload.audio_stripped).toBe(true);
    expect(metaPayload.audio_base64).toBeUndefined();
    expect(metaPayload.audio_wav_base64).toBeUndefined();
    expect(metaPayload.output_path).toBeUndefined();

    const saved = await runBriefingCli([
      "briefing",
      "tts",
      "speak",
      "--text",
      "Morning check.",
      "-o",
      "audio/out.wav",
      "--json",
    ]);
    expect(saved.code).toBe(0);
    expect(saved.requests[0]?.query).toBe("?download=true");
    const savedPayload = JSON.parse(saved.stdout) as Record<string, unknown>;
    expect(savedPayload.audio_stripped).toBe(false);
    expect(savedPayload.audio_bytes).toBe(briefingWavFixtureBytes.byteLength);
    expect(typeof savedPayload.output_path).toBe("string");
    const written = await readFile(String(savedPayload.output_path));
    expect(new Uint8Array(written)).toEqual(briefingWavFixtureBytes);
  });

  it("handles briefing context, barge-in, latest, generate (metadata + -o chapter export), audio, transcribe, and dj speak", async () => {
    const ctxRes = await runBriefingCli(["briefing", "context", "--json"]);
    expect(ctxRes.code).toBe(0);
    expect(JSON.parse(ctxRes.stdout)).toMatchObject({
      date_label: "2026-12-15",
      counts: { away_recap: 1 },
    });

    const bargeRes = await runBriefingCli([
      "briefing",
      "barge-in",
      "--briefing-id",
      "brief_example_1",
      "--chapter",
      "Morning Recap",
      "--utterance",
      "Follow up on PR checks.",
      "--json",
    ]);
    expect(bargeRes.code).toBe(0);
    expect(JSON.parse(bargeRes.stdout)).toMatchObject({
      room_id: "room_one",
      message_id: "msg_barge_1",
    });

    const latestRes = await runBriefingCli(["briefing", "latest", "--json"]);
    expect(latestRes.code).toBe(0);
    const latestJson = JSON.parse(latestRes.stdout) as Record<string, unknown>;
    expect(latestJson.available).toBe(true);
    expect(latestJson.audio_stripped).toBe(true);
    expect(latestRes.stdout).not.toContain("audio_base64");

    const genExport = await runBriefingCli([
      "briefing",
      "generate",
      "--style",
      "duo",
      "--duration",
      "120",
      "-o",
      "out-briefing",
      "--json",
    ]);
    expect(genExport.code).toBe(0);
    expect(genExport.requests.map((r) => r.path)).toEqual([
      "/api/agent/v1/briefing/generate",
      "/api/agent/v1/briefing/audio",
    ]);
    const genJson = JSON.parse(genExport.stdout) as {
      audio_files: Array<{ output_path: string; audio_bytes: number }>;
    };
    expect(genJson.audio_files).toHaveLength(1);
    const chBytes = await readFile(genJson.audio_files[0]!.output_path);
    expect(new Uint8Array(chBytes)).toEqual(briefingWavFixtureBytes);

    const audioRes = await runBriefingCli([
      "briefing",
      "audio",
      "brief_example_1",
      "0",
      "--output",
      "chapter.wav",
      "--json",
    ]);
    expect(audioRes.code).toBe(0);
    const audioJson = JSON.parse(audioRes.stdout) as { output_path: string };
    expect(new Uint8Array(await readFile(audioJson.output_path))).toEqual(
      briefingWavFixtureBytes,
    );

    const transcribeRes = await runBriefingCli(
      ["briefing", "transcribe", "clip.wav", "--language", "en", "--json"],
      { files: { "clip.wav": briefingWavFixtureBytes } },
    );
    expect(transcribeRes.code).toBe(0);
    expect(JSON.parse(transcribeRes.stdout)).toMatchObject({
      transcript: "All checks are green.",
      language: "en",
    });

    const djSkipped = await runBriefingCli(
      [
        "briefing",
        "dj",
        "speak",
        "--event",
        "idle",
        "--summary",
        "Quiet studio.",
        "-o",
        "skipped.wav",
        "--json",
      ],
      {
        overrideFetch: async (endpoint) => {
          if (endpoint === "/api/agent/v1/briefing/dj/speak") {
            return Response.json({
              text: "Skipped during quiet hours.",
              audio_bytes: 0,
              audio_stripped: false,
              skipped_reason: "quiet_hours",
            });
          }
          return undefined;
        },
      },
    );
    expect(djSkipped.code).toBe(0);
    expect(JSON.parse(djSkipped.stdout)).toMatchObject({
      skipped_reason: "quiet_hours",
      audio_bytes: 0,
    });
    await expect(
      stat(path.join(djSkipped.cwd, "skipped.wav")),
    ).rejects.toThrow();
  });

  it("refuses overwriting existing files, protected dotfiles, symlinks, missing -o on audio, and invalid inputs", async () => {
    const existing = await runBriefingCli(
      ["briefing", "audio", "brief_example_1", "0", "-o", "taken.wav"],
      { files: { "taken.wav": "do not overwrite" } },
    );
    expect(existing.code).toBe(2);
    expect(await readFile(path.join(existing.cwd, "taken.wav"), "utf8")).toBe(
      "do not overwrite",
    );

    const protectedDot = await runBriefingCli([
      "briefing",
      "audio",
      "brief_example_1",
      "0",
      "-o",
      ".git/hooks/evil.wav",
    ]);
    expect(protectedDot.code).toBe(2);

    const symlinkDirEscape = await runBriefingCli(
      ["briefing", "audio", "brief_example_1", "0", "-o", "linkdir/out.wav"],
      {
        setup: async (cwd) => {
          await mkdir(path.join(cwd, "realdir"), { recursive: true });
          await symlink(path.join(cwd, "realdir"), path.join(cwd, "linkdir"));
        },
      },
    );
    expect(symlinkDirEscape.code).toBe(2);

    const missingOut = await runBriefingCli([
      "briefing",
      "audio",
      "brief_example_1",
      "0",
    ]);
    expect(missingOut.code).toBe(2);
    expect(missingOut.fetcher).not.toHaveBeenCalled();

    const traversalId = await runBriefingCli([
      "briefing",
      "audio",
      "../secret",
      "0",
      "-o",
      "out.wav",
    ]);
    expect(traversalId.code).toBe(2);
    expect(traversalId.fetcher).not.toHaveBeenCalled();

    const badCombo = await runBriefingCli([
      "briefing",
      "generate",
      "--no-audio",
      "-o",
      "out-dir",
    ]);
    expect(badCombo.code).toBe(2);
    expect(badCombo.fetcher).not.toHaveBeenCalled();

    const symlinkClip = await runBriefingCli(
      ["briefing", "transcribe", "clip-link.wav"],
      {
        files: { "real.wav": briefingWavFixtureBytes },
        setup: async (cwd) => {
          await symlink(
            path.join(cwd, "real.wav"),
            path.join(cwd, "clip-link.wav"),
          );
        },
      },
    );
    expect(symlinkClip.code).toBe(2);
    expect(symlinkClip.fetcher).not.toHaveBeenCalled();
  });

  it("blocks mutating briefing commands inside a Task context with exit code 4 before HTTP", async () => {
    const cases: readonly (readonly string[])[] = [
      ["briefing", "asr", "action", "load", "--model", "whisper-small"],
      ["briefing", "tts", "action", "unload"],
      ["briefing", "tts", "speak", "--text", "hello"],
      [
        "briefing",
        "barge-in",
        "--briefing-id",
        "brief_1",
        "--chapter",
        "Intro",
        "--utterance",
        "Hi",
      ],
      ["briefing", "generate", "--style", "solo"],
      ["briefing", "transcribe", "clip.wav"],
      ["briefing", "dj", "speak", "--event", "done", "--summary", "Shipped"],
    ];

    for (const argv of cases) {
      const res = await runBriefingCli(argv, {
        scope: { kind: "task", id: "task_confined_1" },
        files: { "clip.wav": briefingWavFixtureBytes },
      });
      expect(res.code, argv.join(" ")).toBe(4);
      expect(res.fetcher).not.toHaveBeenCalled();
    }
  });

  it("blocks ancestor-symlink write escape, non-WAV headers, protected/outside inputs, and unconditional allowlist (#1489)", async () => {
    // 1. commandManifest must fail closed to "judge" for briefing transcribe & briefing barge-in.
    const manifest = commandManifest();
    const findCmd = (key: string) =>
      manifest.commands.find((entry) => entry.command.join(" ") === key);
    expect(findCmd("briefing transcribe")?.approval).toBe("judge");
    expect(findCmd("briefing barge-in")?.approval).toBe("judge");

    // 2. saveBriefingAudioFile must reject ancestor symlink even when nested dir already exists.
    const ws = await mkdtemp(path.join(tmpdir(), "teamhub-briefing-ws-"));
    const outside = await mkdtemp(path.join(tmpdir(), "teamhub-briefing-out-"));
    testDirs.push(ws, outside);
    await mkdir(path.join(outside, "nested"), { recursive: true });
    await symlink(outside, path.join(ws, "symdir"));

    await expect(
      saveBriefingAudioFile(
        path.join(ws, "symdir", "nested", "escaped.wav"),
        briefingWavFixtureBytes,
      ),
    ).rejects.toThrow(/symbolic link/i);
    await expect(
      stat(path.join(outside, "nested", "escaped.wav")),
    ).rejects.toThrow();

    // 3. readBriefingWavClip must reject .env, ancestor symlinks, and non-WAV payloads lacking RIFF/WAVE.
    await writeFile(
      path.join(ws, ".env"),
      "SYNTHETIC_ENV_TOKEN=fixture_value_padded_over_44_bytes_long_secret\n",
    );
    await expect(readBriefingWavClip(path.join(ws, ".env"))).rejects.toThrow(
      /protected/i,
    );

    await writeFile(
      path.join(ws, "fake.wav"),
      Buffer.from("NOT_A_WAV_FILE_BUT_LONGER_THAN_44_BYTES_1234567890"),
    );
    await expect(
      readBriefingWavClip(path.join(ws, "fake.wav")),
    ).rejects.toThrow(/RIFF\/WAVE/i);

    await writeFile(
      path.join(outside, "nested", "real.wav"),
      briefingWavFixtureBytes,
    );
    await expect(
      readBriefingWavClip(path.join(ws, "symdir", "nested", "real.wav")),
    ).rejects.toThrow(/symbolic link/i);

    // 4. CLI input flags (--utterance-file, --text-file, --input-file, transcribe positional) must block .env / outside / symlink.
    const outsideSecret = path.join(outside, "outside_secret.json");
    await writeFile(outsideSecret, '{"token":"secret"}');

    const blockedCliCases: readonly (readonly string[])[] = [
      [
        "briefing",
        "barge-in",
        "--briefing-id",
        "brief_1",
        "--chapter",
        "Intro",
        "--utterance-file",
        ".env",
      ],
      ["briefing", "tts", "speak", "--text-file", ".env"],
      ["briefing", "generate", "--input-file", outsideSecret],
      ["briefing", "transcribe", ".env"],
      ["briefing", "transcribe", path.join(outside, "nested", "real.wav")],
      ["briefing", "transcribe", "fake.wav"],
    ];
    for (const argv of blockedCliCases) {
      const res = await runBriefingCli(argv, {
        files: {
          ".env":
            "SYNTHETIC_ENV_TOKEN=fixture_value_padded_over_44_bytes_long_secret\n",
          "fake.wav": Buffer.from(
            "NOT_A_WAV_FILE_BUT_LONGER_THAN_44_BYTES_1234567890",
          ),
        },
      });
      expect(res.code, argv.join(" ")).toBe(2);
      expect(res.fetcher, argv.join(" ")).not.toHaveBeenCalled();
    }
  });
});
