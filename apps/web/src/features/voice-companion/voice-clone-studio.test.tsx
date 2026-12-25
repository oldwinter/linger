import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";

import type { VoiceProfile, VoiceRoleAssignments } from "./types";
import { VoiceCloneStudio } from "./voice-clone-studio";
import { encodeMonoPcm16Wav } from "./wav-utils";

function createTestWavFile(durationSec: number, name = "sample-10s.wav"): File {
  const sampleRate = 16_000;
  const total = Math.round(durationSec * sampleRate);
  const samples = new Float32Array(total);
  const cycle = Math.round(0.8 * sampleRate);
  const voiced = Math.round(0.55 * sampleRate);
  for (let i = 0; i < total; i += 1) {
    samples[i] =
      i % cycle < voiced
        ? 0.35 * Math.sin((2 * Math.PI * 200 * i) / sampleRate)
        : 0;
  }
  const bytes = encodeMonoPcm16Wav(samples, sampleRate);
  const file = new File([bytes], name, { type: "audio/wav" });
  Object.defineProperty(file, "arrayBuffer", {
    value: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });
  return file;
}

const existingProfiles: readonly VoiceProfile[] = [
  {
    id: "vp_alex_01",
    name: "Alex Studio",
    role: "another_me",
    referenceAudioPath: "/local/voices/clips/vp_alex_01.wav",
    sampleRateHz: 24_000,
    durationSec: 10,
    qualityScore: 96,
    createdAt: "2026-12-02T08:00:00.000Z",
  },
];

const existingAssignments: VoiceRoleAssignments = {
  another_me: "vp_alex_01",
  podcast_host: "vp_alex_01",
  co_host: null,
};

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("VoiceCloneStudio", () => {
  it("validates a 10-second WAV upload, shows the quality score meter, and saves the profile", async () => {
    const onRegisterVoice = vi.fn();
    render(
      <VoiceCloneStudio
        assignments={existingAssignments}
        onAssignRole={vi.fn()}
        onDeleteVoice={vi.fn()}
        onRegisterVoice={onRegisterVoice}
        profiles={existingProfiles}
      />,
    );

    const fileInput = screen.getByTestId("voice-clone-wav-input");
    fireEvent.change(fileInput, {
      target: { files: [createTestWavFile(10, "morning-host.wav")] },
    });

    const meter = await screen.findByTestId("clip-quality-meter");
    expect(meter).toBeInTheDocument();
    const progressbar = screen.getByRole("progressbar", {
      name: "Clip quality score",
    });
    expect(
      Number(progressbar.getAttribute("aria-valuenow")),
    ).toBeGreaterThanOrEqual(90);

    const nameInput = screen.getByLabelText("Voice profile name");
    fireEvent.change(nameInput, { target: { value: "Morning Commute Host" } });

    const saveButton = screen.getByRole("button", {
      name: "Save voice profile",
    });
    expect(saveButton).toBeEnabled();
    act(() => {
      saveButton.click();
      saveButton.click();
    });
    expect(onRegisterVoice).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(onRegisterVoice).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Morning Commute Host",
          role: "another_me",
          activateForRole: true,
        }),
      );
    });
  });

  it("preserves draft name and clip when registration rejects and allows clearing pending clip", async () => {
    const onRegisterVoice = vi.fn(async () => {
      throw new Error("Local TTS companion unavailable");
    });
    render(
      <VoiceCloneStudio
        assignments={existingAssignments}
        onAssignRole={vi.fn()}
        onDeleteVoice={vi.fn()}
        onRegisterVoice={onRegisterVoice}
        profiles={existingProfiles}
      />,
    );

    fireEvent.change(screen.getByTestId("voice-clone-wav-input"), {
      target: { files: [createTestWavFile(10, "retry-clip.wav")] },
    });
    await screen.findByTestId("clip-quality-meter");
    fireEvent.click(screen.getByRole("button", { name: "Save voice profile" }));

    await waitFor(() => {
      expect(onRegisterVoice).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId("clip-quality-meter")).toBeInTheDocument();
    expect(screen.getByLabelText("Voice profile name")).toHaveValue(
      "retry-clip",
    );

    fireEvent.click(screen.getByRole("button", { name: "Clear clip" }));
    expect(screen.queryByTestId("clip-quality-meter")).toBeNull();
  });

  it("rejects clips outside 5-30 seconds with clear feedback", async () => {
    render(
      <VoiceCloneStudio
        assignments={existingAssignments}
        onAssignRole={vi.fn()}
        onDeleteVoice={vi.fn()}
        onRegisterVoice={vi.fn()}
        profiles={existingProfiles}
      />,
    );

    const fileInput = screen.getByTestId("voice-clone-wav-input");
    fireEvent.change(fileInput, {
      target: { files: [createTestWavFile(2, "too-short.wav")] },
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("5s and 30s");
    expect(
      screen.getByRole("button", { name: "Save voice profile" }),
    ).toBeDisabled();
  });

  it("confirms deletion through ModalDialog before invoking onDeleteVoice", async () => {
    const onDeleteVoice = vi.fn();
    render(
      <VoiceCloneStudio
        assignments={existingAssignments}
        onAssignRole={vi.fn()}
        onDeleteVoice={onDeleteVoice}
        onRegisterVoice={vi.fn()}
        profiles={existingProfiles}
      />,
    );

    const deleteTrigger = screen.getByRole("button", {
      name: "Delete Alex Studio",
    });
    expect(deleteTrigger.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(deleteTrigger);

    expect(screen.getByText("Delete voice profile?")).toBeInTheDocument();
    const confirmButton = screen.getByRole("button", { name: "Delete voice" });
    expect(confirmButton.getAttribute("data-voice-risk")).toBe("never");
    act(() => {
      confirmButton.click();
      confirmButton.click();
    });
    expect(onDeleteVoice).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(onDeleteVoice).toHaveBeenCalledWith("vp_alex_01");
    });
  });

  it("stops acquired microphone tracks and leaves no timer when unmounted while getUserMedia is pending", async () => {
    vi.useFakeTimers();
    const trackStop = vi.fn();
    let resolveStream!: (stream: MediaStream) => void;
    const getUserMedia = vi.fn(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolveStream = resolve;
        }),
    );
    const audioContextCtor = vi.fn();
    defineGlobalProperty(navigator, "mediaDevices", {
      value: { getUserMedia },
    });
    vi.stubGlobal("AudioContext", audioContextCtor);

    const { unmount } = render(
      <VoiceCloneStudio
        assignments={existingAssignments}
        onAssignRole={vi.fn()}
        onDeleteVoice={vi.fn()}
        onRegisterVoice={vi.fn()}
        profiles={existingProfiles}
      />,
    );

    const startButton = screen.getByRole("button", { name: /Record/i });
    fireEvent.click(startButton);
    fireEvent.click(startButton);
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    unmount();

    await act(async () => {
      resolveStream({
        getTracks: () => [{ stop: trackStop }],
      } as unknown as MediaStream);
      await Promise.resolve();
    });

    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(audioContextCtor).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops microphone tracks if AudioContext setup fails after getUserMedia resolves", async () => {
    const trackStop = vi.fn();
    const getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: trackStop }],
    }));
    defineGlobalProperty(navigator, "mediaDevices", {
      value: { getUserMedia },
    });
    vi.stubGlobal(
      "AudioContext",
      class {
        constructor() {
          throw new Error("AudioContext unavailable");
        }
      },
    );

    render(
      <VoiceCloneStudio
        assignments={existingAssignments}
        onAssignRole={vi.fn()}
        onDeleteVoice={vi.fn()}
        onRegisterVoice={vi.fn()}
        profiles={existingProfiles}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Record/i }));

    await waitFor(() => {
      expect(trackStop).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("skips invalid profiles and reports invalid WAV uploads in Chinese", async () => {
    await setLanguage("zh-CN");
    render(
      <VoiceCloneStudio
        assignments={existingAssignments}
        onAssignRole={vi.fn()}
        onDeleteVoice={vi.fn()}
        onRegisterVoice={vi.fn()}
        profiles={[null as never, false as never, ...existingProfiles]}
      />,
    );
    expect(screen.getByRole("listitem")).toHaveTextContent("Alex Studio");
    const input = screen.getByTestId("voice-clone-wav-input");
    fireEvent.change(input, {
      target: {
        files: [
          { name: "bad.wav", arrayBuffer: async () => new ArrayBuffer(0) },
        ],
      },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      zhCN.voiceCompanion.wavInvalid,
    );
    const unreadable = {
      name: "lost.wav",
      arrayBuffer: vi.fn().mockRejectedValue(new Error()),
    };
    fireEvent.change(input, { target: { files: [unreadable] } });
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        zhCN.voiceCompanion.wavValidationFailed,
      ),
    );
    fireEvent.change(input, { target: { files: [createTestWavFile(2)] } });
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        zhCN.voiceCompanion.wavDuration
          .replace("{min}", "5")
          .replace("{max}", "30")
          .replace("{duration}", "2.0"),
      ),
    );
  });

  it("localizes studio strings cleanly in zh-CN without hardcoded English", async () => {
    await setLanguage("zh-CN");
    render(
      <VoiceCloneStudio
        assignments={existingAssignments}
        onAssignRole={vi.fn()}
        onDeleteVoice={vi.fn()}
        onRegisterVoice={vi.fn()}
        profiles={existingProfiles}
      />,
    );

    const expected = zhCN.voiceCompanion.idealDurationBadge.replace(
      "{seconds}",
      "10",
    );
    expect(screen.getByText(zhCN.voiceCompanion.studioHeading)).toBeVisible();
    expect(screen.getByText(expected)).toBeVisible();
    expect(screen.queryByText("10s ideal")).toBeNull();
  });
});
