import { useEffect, useMemo, useRef } from "react";

import {
  createRoomDeckSoundController,
  type RoomDeckSoundController,
} from "./room-deck-sound";

/**
 * Manages the lifecycle of the optional Web Audio micro-soundscape controller,
 * keeping it strictly synced with the persisted sound toggle, reduced motion,
 * and Bot FM exclusive audio arbitration without mutating refs during render.
 */
export function useRoomDeckSound({
  enabled,
  onForcedMute,
  reducedMotion,
}: {
  enabled: boolean;
  onForcedMute: () => void;
  reducedMotion: boolean;
}): RoomDeckSoundController {
  const onForcedMuteRef = useRef(onForcedMute);
  const controllerRef = useRef<RoomDeckSoundController | null>(null);
  const activeSound = enabled && !reducedMotion;

  useEffect(() => {
    onForcedMuteRef.current = onForcedMute;
  }, [onForcedMute]);

  useEffect(() => {
    const controller = createRoomDeckSoundController(() => {
      onForcedMuteRef.current();
    });
    controllerRef.current = controller;
    controller.setEnabled(activeSound);
    return () => {
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [activeSound]);

  return useMemo<RoomDeckSoundController>(
    () => ({
      dispose: () => controllerRef.current?.dispose(),
      playInboxZero: () => controllerRef.current?.playInboxZero(),
      playLand: () => controllerRef.current?.playLand(),
      playMarkRead: () => controllerRef.current?.playMarkRead(),
      playStep: () => controllerRef.current?.playStep(),
      playTick: (progress) => controllerRef.current?.playTick(progress),
      setEnabled: (next) => controllerRef.current?.setEnabled(next),
    }),
    [],
  );
}
