import { useEffect, useRef } from "react";

import {
  createRoomDeckSoundController,
  type RoomDeckSoundController,
} from "./room-deck-sound";

/**
 * Manages the lifecycle of the optional Web Audio micro-soundscape controller,
 * keeping it strictly synced with the persisted sound toggle, reduced motion,
 * and Bot FM exclusive audio arbitration.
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
  onForcedMuteRef.current = onForcedMute;

  const controllerRef = useRef<RoomDeckSoundController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createRoomDeckSoundController(() => {
      onForcedMuteRef.current();
    });
  }

  useEffect(() => {
    const controller = controllerRef.current;
    return () => {
      controller?.dispose();
      controllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    controllerRef.current?.setEnabled(enabled && !reducedMotion);
  }, [enabled, reducedMotion]);

  return controllerRef.current;
}
