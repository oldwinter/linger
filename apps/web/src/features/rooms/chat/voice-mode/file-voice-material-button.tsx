import { QuoteDownIcon, Tick02Icon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import {
  SELECTION_POPOVER_BUTTON_CLASS,
  SELECTION_POPOVER_STATIC_SURFACE_CLASS,
} from "../selection-popover-placement";
import { useOptionalVoiceMaterials } from "./voice-materials-context";
import { useT } from "@/i18n/use-translation";
import { voiceChatMessages as m } from "./voice-chat.messages";

/**
 * Offers a whole chat file as voice material while Voice Mode is on. Like the
 * text-selection action, it floats centred just below the card, and appears only while
 * the card (`group/file`) is hovered or the button has keyboard focus; touch
 * screens without hover always show it. Top padding, not margin, bridges the
 * gap so the pointer can travel from the card to the button.
 * Positioning lives on the wrapper so the opaque floating pill stays crisp over
 * neighboring timeline content.
 */
export function FileVoiceMaterialButton({
  documentId,
  filename,
  versionId,
}: {
  documentId: string;
  filename: string;
  versionId?: string;
}) {
  const t = useT();
  const materials = useOptionalVoiceMaterials();
  // Files need a Document grant, which only their own Room's composer gives.
  if (!materials?.voiceModeEntered || !materials.acceptsDocuments) return null;
  const added = materials.materials.some(
    (item) => item.documentId === documentId && !item.quote,
  );
  return (
    <span
      className="absolute left-1/2 top-full z-20 -translate-x-1/2 pt-1.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/file:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100"
      data-file-voice-material
    >
      <span className={SELECTION_POPOVER_STATIC_SURFACE_CLASS}>
        <button
          aria-label={t(added ? m.fileAdded : m.addFile, { filename })}
          className={SELECTION_POPOVER_BUTTON_CLASS}
          disabled={added}
          onClick={() =>
            materials.addSelection({
              documentId,
              quote: "",
              title: filename,
              ...(versionId ? { versionId } : {}),
            })
          }
          type="button"
        >
          {added ? (
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={Tick02Icon}
              size={14}
            />
          ) : (
            <Icon
              className="shrink-0 text-muted-foreground transition-colors group-hover:text-foreground"
              icon={QuoteDownIcon}
              size={14}
            />
          )}
          {t(added ? m.addedToVoice : m.addToVoice)}
        </button>
      </span>
    </span>
  );
}
