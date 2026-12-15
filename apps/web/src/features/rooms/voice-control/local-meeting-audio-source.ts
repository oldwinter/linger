import { useSyncExternalStore } from "react";

export type MeetingAudioSourceMode =
  | "mic-only"
  | "mic-and-system"
  | "system-only";

export interface LocalMeetingAudioHandle {
  readonly track: MediaStreamTrack;
  readonly sourceMode: MeetingAudioSourceMode;
  readonly hasSystemAudio: boolean;
  readonly cleanup: () => Promise<void>;
}

export interface LocalMeetingAudioSnapshot {
  readonly sourceMode: MeetingAudioSourceMode;
  readonly systemAudioActive: boolean;
  readonly lastError: string | null;
}

const listeners = new Set<() => void>();

let currentSnapshot: LocalMeetingAudioSnapshot = {
  sourceMode: "mic-only",
  systemAudioActive: false,
  lastError: null,
};

let activeCleanup: (() => Promise<void>) | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

function updateSnapshot(patch: Partial<LocalMeetingAudioSnapshot>): void {
  currentSnapshot = { ...currentSnapshot, ...patch };
  emit();
}

export function isSystemAudioCaptureSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getDisplayMedia === "function"
  );
}

export function getMeetingAudioSourceSnapshot(): LocalMeetingAudioSnapshot {
  return currentSnapshot;
}

export function setMeetingAudioSourceMode(mode: MeetingAudioSourceMode): void {
  if (
    currentSnapshot.sourceMode === mode &&
    currentSnapshot.lastError === null
  ) {
    return;
  }
  updateSnapshot({ sourceMode: mode, lastError: null });
}

export function subscribeMeetingAudioSource(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMeetingAudioSource(): LocalMeetingAudioSnapshot {
  return useSyncExternalStore(
    subscribeMeetingAudioSource,
    getMeetingAudioSourceSnapshot,
    getMeetingAudioSourceSnapshot,
  );
}

/**
 * Releases any active local system-audio capture handles and closes the
 * AudioContext immediately to guarantee zero memory or OS audio handle leaks.
 */
export async function releaseActiveMeetingSystemAudio(): Promise<void> {
  const cleanup = activeCleanup;
  activeCleanup = null;
  if (cleanup) {
    await cleanup().catch(() => undefined);
  }
  if (currentSnapshot.systemAudioActive) {
    updateSnapshot({ systemAudioActive: false });
  }
}

export interface AcquireLocalMeetingAudioOptions {
  readonly mode: MeetingAudioSourceMode;
  readonly micTrack?: MediaStreamTrack;
  readonly getDisplayMedia?: (
    constraints?: DisplayMediaStreamOptions,
  ) => Promise<MediaStream>;
  readonly createAudioContext?: () => AudioContext;
}

/**
 * Acquires a strictly local meeting audio MediaStreamTrack without joining any
 * third-party meeting room as a bot.
 *
 * - `mic-only`: returns the caller's microphone track directly.
 * - `system-only`: captures system/tab/meeting audio via `getDisplayMedia`,
 *   immediately stops any video track so zero video frames are retained, and
 *   returns the audio track.
 * - `mic-and-system`: mixes microphone + system audio locally inside an
 *   AudioContext (`MediaStreamAudioDestinationNode`) so both sides of a call
 *   are transcribed locally even while wearing headphones.
 *
 * Calling `handle.cleanup()` idempotently stops every owned MediaStreamTrack
 * and closes the AudioContext.
 */
export async function acquireLocalMeetingAudioTrack(
  options: AcquireLocalMeetingAudioOptions,
): Promise<LocalMeetingAudioHandle> {
  const { micTrack, mode } = options;

  if (mode === "mic-only") {
    if (!micTrack) {
      throw new Error("Microphone track is required for mic-only capture.");
    }
    return {
      track: micTrack,
      sourceMode: "mic-only",
      hasSystemAudio: false,
      cleanup: async () => undefined,
    };
  }

  const requestDisplayMedia =
    options.getDisplayMedia ??
    (typeof navigator !== "undefined" && navigator.mediaDevices?.getDisplayMedia
      ? navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices)
      : undefined);

  if (!requestDisplayMedia) {
    throw new Error(
      "Local system audio capture is not supported in this browser.",
    );
  }

  const displayStream = await requestDisplayMedia({
    audio: true,
    video: true,
  });

  // Immediately stop and drop any video tracks — we capture audio only.
  for (const videoTrack of displayStream.getVideoTracks()) {
    try {
      videoTrack.stop();
    } catch {
      // Ignore already-ended video track errors.
    }
    try {
      displayStream.removeTrack(videoTrack);
    } catch {
      // Ignore streams that do not allow track removal.
    }
  }

  const systemAudioTrack = displayStream.getAudioTracks()[0];
  if (!systemAudioTrack) {
    for (const track of displayStream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore cleanup errors.
      }
    }
    throw new Error(
      "No system audio track was shared. Enable audio sharing in the system picker.",
    );
  }

  if (mode === "system-only" || !micTrack) {
    let cleaned = false;
    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      for (const track of displayStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore cleanup errors.
        }
      }
      if (activeCleanup === cleanup) {
        activeCleanup = null;
        updateSnapshot({ systemAudioActive: false });
      }
    };
    activeCleanup = cleanup;
    updateSnapshot({ systemAudioActive: true, lastError: null });
    systemAudioTrack.addEventListener(
      "ended",
      () => {
        void cleanup();
      },
      { once: true },
    );
    return {
      track: systemAudioTrack,
      sourceMode: "system-only",
      hasSystemAudio: true,
      cleanup,
    };
  }

  // Mix microphone + system audio strictly locally via Web Audio API.
  const AudioCtxCtor =
    typeof window !== "undefined"
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext
      : undefined;
  const audioContext =
    options.createAudioContext?.() ??
    (AudioCtxCtor ? new AudioCtxCtor() : undefined);

  if (
    !audioContext ||
    typeof audioContext.createMediaStreamSource !== "function" ||
    typeof audioContext.createMediaStreamDestination !== "function"
  ) {
    // Graceful fallback when Web Audio mixing is unavailable: keep system audio.
    let cleaned = false;
    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      for (const track of displayStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore cleanup errors.
        }
      }
      if (activeCleanup === cleanup) {
        activeCleanup = null;
        updateSnapshot({ systemAudioActive: false });
      }
    };
    activeCleanup = cleanup;
    updateSnapshot({ systemAudioActive: true, lastError: null });
    return {
      track: systemAudioTrack,
      sourceMode: "mic-and-system",
      hasSystemAudio: true,
      cleanup,
    };
  }

  const destination = audioContext.createMediaStreamDestination();
  const micSource = audioContext.createMediaStreamSource(
    new MediaStream([micTrack]),
  );
  const sysSource = audioContext.createMediaStreamSource(
    new MediaStream([systemAudioTrack]),
  );
  const micGain = audioContext.createGain();
  const sysGain = audioContext.createGain();
  micGain.gain.value = 1;
  sysGain.gain.value = 1;

  micSource.connect(micGain);
  micGain.connect(destination);
  sysSource.connect(sysGain);
  sysGain.connect(destination);

  const mixedTrack = destination.stream.getAudioTracks()[0] ?? systemAudioTrack;

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try {
      micSource.disconnect();
      sysSource.disconnect();
      micGain.disconnect();
      sysGain.disconnect();
    } catch {
      // Ignore disconnect errors on torn-down nodes.
    }
    for (const track of [
      ...displayStream.getTracks(),
      ...destination.stream.getTracks(),
    ]) {
      try {
        track.stop();
      } catch {
        // Ignore track stop errors.
      }
    }
    if (audioContext.state !== "closed") {
      await audioContext.close().catch(() => undefined);
    }
    if (activeCleanup === cleanup) {
      activeCleanup = null;
      updateSnapshot({ systemAudioActive: false });
    }
  };

  activeCleanup = cleanup;
  updateSnapshot({ systemAudioActive: true, lastError: null });
  systemAudioTrack.addEventListener(
    "ended",
    () => {
      void cleanup();
    },
    { once: true },
  );

  return {
    track: mixedTrack,
    sourceMode: "mic-and-system",
    hasSystemAudio: true,
    cleanup,
  };
}

/** Resets in-memory meeting audio source state between unit tests. */
export async function resetMeetingAudioSourceForTest(): Promise<void> {
  await releaseActiveMeetingSystemAudio();
  currentSnapshot = {
    sourceMode: "mic-only",
    systemAudioActive: false,
    lastError: null,
  };
  emit();
}
