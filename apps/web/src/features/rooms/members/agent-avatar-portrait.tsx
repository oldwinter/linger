import "@/app/room-chat-surface.css";

import { useCallback, useEffect, useState } from "react";

import { usePowerSavingMode } from "@/app/power-saving";

import { agentAvatarAppearance, type AgentAvatarKey } from "./agent-avatar";

const CHEER_HOLD_MS = 1400;

/**
 * An Agent is a rounded square: a curated character, or an uploaded image, on
 * the background color chosen with it. Figure motion runs only while the
 * caller marks the portrait active, held, or cheering so idle avatars stay
 * still.
 */
export function AgentAvatarPortrait({
  animate = false,
  avatarKey,
  cheer = 0,
  className = "",
  fallbackSeed,
  hold = false,
  image,
  presentation = "avatar",
}: {
  /** Play the character's subtle motion while active or hovered. */
  animate?: boolean;
  avatarKey: AgentAvatarKey;
  /** Reserved for blink cues when frame-based motion assets are present. */
  blink?: number;
  /** Each new value plays the character's motion briefly. */
  cheer?: number;
  className?: string;
  /** Stable per-Agent seed used to choose the fallback mascot when an uploaded image fails. */
  fallbackSeed?: string;
  /** Keep the character's motion active until released. */
  hold?: boolean;
  /** Uploaded image data URL, shown when the key selects an image. */
  image?: string;
  presentation?: "avatar" | "hero";
}) {
  const appearance = agentAvatarAppearance(avatarKey, fallbackSeed);
  const uploaded = appearance.kind === "image" && image;
  const fallbackFigureSrc = `/agent-avatars/${appearance.figure}.svg`;
  const [failedImageSrc, setFailedImageSrc] = useState<string>();
  const useUploaded = Boolean(uploaded && failedImageSrc !== image);
  const src = useUploaded ? image! : fallbackFigureSrc;
  // Fade each portrait in as it paints so swapping the placeholder figure for
  // the uploaded image reads as one soft step, not a pop. Checking `complete`
  // on attach guarantees cached SVGs and photos reveal immediately.
  const [loadedSrc, setLoadedSrc] = useState<string>();
  const handleImageRef = useCallback(
    (node: HTMLImageElement | null) => {
      if (node && src && node.complete && node.naturalWidth > 0) {
        setLoadedSrc(src);
      }
    },
    [src],
  );
  const shown = !src || loadedSrc === src;
  const [settledCheer, setSettledCheer] = useState(0);
  useEffect(() => {
    if (!cheer) return;
    const settle = window.setTimeout(
      () => setSettledCheer(cheer),
      CHEER_HOLD_MS,
    );
    return () => window.clearTimeout(settle);
  }, [cheer]);
  const powerSaving = usePowerSavingMode();
  const cheering = cheer > 0 && cheer !== settledCheer;
  const moving = !powerSaving && !useUploaded && (animate || hold || cheering);
  return (
    <span
      className={`agent-avatar-tile ${className}`}
      data-kind={useUploaded ? "image" : "figure"}
      data-motion={moving ? appearance.motion : undefined}
      data-presentation={presentation}
      style={{ backgroundColor: appearance.color }}
    >
      <img
        alt=""
        decoding="async"
        loading="lazy"
        draggable={false}
        onError={() => {
          if (useUploaded && image) {
            setFailedImageSrc(image);
          } else {
            setLoadedSrc(src);
          }
        }}
        onLoad={() => setLoadedSrc(src)}
        ref={handleImageRef}
        src={src}
        style={{
          opacity: shown ? 1 : 0,
          transition: "opacity 200ms ease",
        }}
      />
    </span>
  );
}
