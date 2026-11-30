import { useCallback, useState } from "react";

import { agentAvatarAppearance, type AgentAvatarKey } from "./agent-avatar";

/**
 * An Agent is a rounded square: an animal character, or an uploaded image, on
 * the background color chosen with it.
 */
export function AgentAvatarPortrait({
  avatarKey,
  className = "",
  image,
  presentation = "avatar",
}: {
  /** Reserved for figure motion when animated assets are present. */
  animate?: boolean;
  avatarKey: AgentAvatarKey;
  /** Reserved for figure motion when animated assets are present. */
  blink?: number;
  /** Reserved for figure motion when animated assets are present. */
  cheer?: number;
  className?: string;
  /** Reserved for figure motion when animated assets are present. */
  hold?: boolean;
  /** Uploaded image data URL, shown when the key selects an image. */
  image?: string;
  presentation?: "avatar" | "hero";
}) {
  const appearance = agentAvatarAppearance(avatarKey);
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
  return (
    <span
      className={`agent-avatar-tile ${className}`}
      data-kind={useUploaded ? "image" : "figure"}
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
