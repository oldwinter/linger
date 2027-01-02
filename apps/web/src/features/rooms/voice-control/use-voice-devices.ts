import type { LocalAudioTrack, Room } from "livekit-client";
import { useCallback, useEffect, useRef } from "react";

import { abortVoiceRequest } from "@/features/teamhub/voice-request-scope";

import {
  discoverVoiceMicrophones,
  isVoiceAbortError,
  listVoiceMicrophones,
  matchBoundVoiceMicrophone,
  VoiceMicrophoneError,
  type VoiceMicrophoneBinding,
} from "./microphone-devices";
import { describeError } from "./voice-control-helpers";
import { deviceStorageKey, writeStorage } from "./voice-control-storage";
import { setVoiceMicrophoneMuted } from "./voice-media-connection";
import type { VoiceControlState } from "./use-voice-control-state";

function isSameBindingTarget(
  current: VoiceMicrophoneBinding | undefined,
  previous: VoiceMicrophoneBinding | undefined,
): boolean {
  if (!current && !previous) return true;
  if (!current || !previous) return false;
  return (
    current.deviceId === previous.deviceId ||
    matchBoundVoiceMicrophone([current], previous) !== undefined
  );
}

function createSupersededSelectionError(): Error {
  const error = new Error("Microphone selection superseded");
  error.name = "AbortError";
  return error;
}

/** Lists, binds, connects, mutes and disables the hardware microphone. */
export function useVoiceDevices(
  state: VoiceControlState,
  tenantId: string,
  enable: (automatic?: boolean) => Promise<void>,
  cleanupMedia: () => Promise<void>,
  observeTrackSilence?: (track: LocalAudioTrack) => void,
) {
  const {
    devices,
    refs,
    setAsrFailure,
    setBoundDevice,
    setDevices,
    setListenerStatus,
    setMicrophoneMutedState,
    setMicrophoneSilent,
    setSelectedDeviceId,
  } = state;

  const selectionSeqRef = useRef(0);
  const inFlightTrackSeqsRef = useRef(new Set<number>());

  const hasNewerInFlightTrackSwitch = useCallback((seq: number) => {
    for (const otherSeq of inFlightTrackSeqsRef.current) {
      if (otherSeq > seq) return true;
    }
    return false;
  }, []);

  const restoreTrackToCommitted = useCallback(
    async (track: LocalAudioTrack, seq: number) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (
          !refs.mountedRef.current ||
          refs.trackRef.current !== track ||
          hasNewerInFlightTrackSwitch(seq)
        ) {
          return;
        }
        const committedDeviceId =
          refs.bindingRef.current?.deviceId ?? "default";
        try {
          await track.setDeviceId(committedDeviceId);
        } catch {
          // Best-effort restore: never mask the original caller error.
          return;
        }
        if (
          !refs.mountedRef.current ||
          refs.trackRef.current !== track ||
          hasNewerInFlightTrackSwitch(seq)
        ) {
          return;
        }
        const latestCommittedDeviceId =
          refs.bindingRef.current?.deviceId ?? "default";
        if (latestCommittedDeviceId === committedDeviceId) {
          observeTrackSilence?.(track);
          return;
        }
      }
    },
    [hasNewerInFlightTrackSwitch, observeTrackSilence, refs],
  );

  const discoverDevices = useCallback(async () => {
    const seq = ++selectionSeqRef.current;
    const result = await discoverVoiceMicrophones({
      preferredDeviceId: refs.bindingRef.current?.deviceId,
    });
    if (refs.mountedRef.current && seq === selectionSeqRef.current) {
      setDevices(result.devices);
      setSelectedDeviceId(result.selectedDeviceId);
    }
    // The browser's chosen microphone comes first so callers taking the first
    // device honor it.
    return [
      ...result.devices.filter(
        (device) => device.deviceId === result.selectedDeviceId,
      ),
      ...result.devices.filter(
        (device) => device.deviceId !== result.selectedDeviceId,
      ),
    ];
  }, [refs, setDevices, setSelectedDeviceId]);

  const selectDevice = useCallback(
    async (deviceId: string, options?: { manual?: boolean }) => {
      const seq = ++selectionSeqRef.current;
      let available =
        devices.length > 0 ? devices : await listVoiceMicrophones();
      if (!refs.mountedRef.current) return;
      if (seq !== selectionSeqRef.current) {
        throw createSupersededSelectionError();
      }
      let device = available.find(
        (candidate) => candidate.deviceId === deviceId,
      );
      if (!device && devices.length > 0) {
        available = await listVoiceMicrophones();
        if (!refs.mountedRef.current) return;
        if (seq !== selectionSeqRef.current) {
          throw createSupersededSelectionError();
        }
        device = available.find((candidate) => candidate.deviceId === deviceId);
      }
      if (!device) throw new VoiceMicrophoneError("unavailable");
      const existingBinding = refs.bindingRef.current;
      const preserveManual =
        existingBinding?.manual === true &&
        matchBoundVoiceMicrophone([device], existingBinding) !== undefined;
      const binding: VoiceMicrophoneBinding =
        options?.manual || preserveManual
          ? { ...device, manual: true }
          : device;
      const track = refs.trackRef.current;
      if (track) {
        let trackError: unknown;
        let trackFailed = false;
        inFlightTrackSeqsRef.current.add(seq);
        try {
          await track.setDeviceId(binding.deviceId);
        } catch (cause) {
          trackFailed = true;
          trackError = cause;
        } finally {
          inFlightTrackSeqsRef.current.delete(seq);
        }

        if (trackFailed) {
          await restoreTrackToCommitted(track, seq);
          throw trackError;
        }

        if (!refs.mountedRef.current) return;

        const currentTrack = refs.trackRef.current;
        const trackMatchesOrCleared =
          currentTrack === undefined || currentTrack === track;
        const stillValid =
          seq === selectionSeqRef.current &&
          trackMatchesOrCleared &&
          isSameBindingTarget(refs.bindingRef.current, existingBinding);

        if (!stillValid) {
          const committedDeviceId =
            refs.bindingRef.current?.deviceId ?? "default";
          if (committedDeviceId !== binding.deviceId) {
            await restoreTrackToCommitted(track, seq);
          }
          throw createSupersededSelectionError();
        }
      }
      refs.bindingRef.current = binding;
      setBoundDevice(binding);
      setSelectedDeviceId(binding.deviceId);
      setDevices(available);
      writeStorage(deviceStorageKey(tenantId), JSON.stringify(binding));
      if (track && refs.mountedRef.current && refs.trackRef.current === track) {
        observeTrackSilence?.(track);
      }
    },
    [
      devices,
      observeTrackSilence,
      refs,
      restoreTrackToCommitted,
      setBoundDevice,
      setDevices,
      setSelectedDeviceId,
      tenantId,
    ],
  );

  const connectDevice = useCallback(
    async (deviceId: string) => {
      await selectDevice(deviceId);
      const previous = refs.enablePromiseRef.current;
      if (previous) {
        abortVoiceRequest(
          refs.connectionControllerRef.current,
          "Restarting microphone connection",
        );
        await previous.catch(() => undefined);
        if (refs.enablePromiseRef.current === previous) {
          refs.enablePromiseRef.current = undefined;
        }
      }
      await enable();
    },
    [enable, refs, selectDevice],
  );

  const setMicrophoneMuted = useCallback(
    async (muted: boolean) => {
      refs.microphoneMutedRef.current = muted;
      setMicrophoneMutedState(muted);
      if (muted) setMicrophoneSilent(false);
      const track = refs.trackRef.current;
      if (track) await setVoiceMicrophoneMuted(track, muted);
    },
    [refs, setMicrophoneMutedState, setMicrophoneSilent],
  );

  const disable = useCallback(async () => {
    selectionSeqRef.current += 1;
    refs.manuallyDisabledRef.current = true;
    refs.capturePollGenerationRef.current += 1;
    await cleanupMedia();
    refs.publisherLeaseRef.current?.();
    refs.publisherLeaseRef.current = undefined;
    setAsrFailure(undefined);
    setListenerStatus("disabled");
  }, [cleanupMedia, refs, setAsrFailure, setListenerStatus]);

  return {
    discoverDevices,
    selectDevice,
    connectDevice,
    setMicrophoneMuted,
    disable,
  };
}

/**
 * Follows the bound microphone across device changes: an unplugged device
 * fails the listener and a returning one reconnects it.
 */
export function useVoiceDeviceChange(
  state: VoiceControlState,
  connectDevice: (deviceId: string) => Promise<void>,
  failMedia: (room: Room, status: "device_disconnected") => void,
) {
  const {
    listenerStatus,
    refs,
    setBoundDevice,
    setDevices,
    setListenerError,
    setListenerStatus,
  } = state;

  useEffect(() => {
    if (!navigator.mediaDevices?.addEventListener) return;
    const changed = () => {
      const binding = refs.bindingRef.current;
      const room = refs.roomRef.current;
      void listVoiceMicrophones().then((available) => {
        if (!refs.mountedRef.current || binding !== refs.bindingRef.current)
          return;
        setDevices(available);
        if (!binding) return;
        const matched = matchBoundVoiceMicrophone(available, binding);
        if (!matched) {
          if (room) failMedia(room, "device_disconnected");
          else setListenerStatus("device_disconnected");
          return;
        }
        const nextBinding: VoiceMicrophoneBinding = binding.manual
          ? { ...matched, manual: true }
          : matched;
        refs.bindingRef.current = nextBinding;
        setBoundDevice(nextBinding);
        // A microphone that comes back resumes the listener it interrupted,
        // and with it the Capture that was still recording.
        if (
          listenerStatus === "device_disconnected" &&
          !refs.manuallyDisabledRef.current
        ) {
          void connectDevice(matched.deviceId).catch((error: unknown) => {
            if (!refs.mountedRef.current || isVoiceAbortError(error)) return;
            setListenerError(describeError(error));
          });
        }
      });
    };
    navigator.mediaDevices.addEventListener("devicechange", changed);
    return () =>
      navigator.mediaDevices.removeEventListener("devicechange", changed);
  }, [
    connectDevice,
    failMedia,
    listenerStatus,
    refs,
    setBoundDevice,
    setDevices,
    setListenerError,
    setListenerStatus,
  ]);
}
