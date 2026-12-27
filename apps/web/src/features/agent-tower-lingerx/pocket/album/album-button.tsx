import { Icon, type IconSvgElement } from "@/components/ui/icon";
import type { KeyboardEventHandler } from "react";

export function AlbumButton({
  icon,
  label,
  onClick,
  onKeyDown,
  disabled,
  "data-voice-close": voiceClose,
}: {
  icon: IconSvgElement;
  label: string;
  onClick: () => void;
  onKeyDown?: KeyboardEventHandler;
  disabled?: boolean;
  "data-voice-close"?: "";
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      data-voice-close={voiceClose}
      disabled={disabled}
      onClick={onClick}
      onKeyDown={onKeyDown}
      className="grid size-10 shrink-0 place-items-center rounded-full hover:bg-current/10 disabled:opacity-35"
    >
      <Icon icon={icon} size={19} />
    </button>
  );
}
