import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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
    id: "vp-alex",
    name: "Alex Studio",
    role: "another_me",
    referenceAudioPath: "/local/voices/clips/vp-alex.wav",
    sampleRateHz: 24_000,
    durationSec: 10,
    qualityScore: 96,
    createdAt: "2026-12-02T08:00:00.000Z",
  },
];

const existingAssignments: VoiceRoleAssignments = {
  another_me: "vp-alex",
  podcast_host: "vp-alex",
  co_host: null,
};

afterEach(() => {
  cleanup();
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
    fireEvent.click(saveButton);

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

    const deleteTrigger = screen.getByRole("button", { name: "Delete" });
    expect(deleteTrigger.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(deleteTrigger);

    expect(screen.getByText("Delete voice profile?")).toBeInTheDocument();
    const confirmButton = screen.getByRole("button", { name: "Delete voice" });
    expect(confirmButton.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(onDeleteVoice).toHaveBeenCalledWith("vp-alex");
    });
  });
});
