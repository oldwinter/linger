import { Cancel01Icon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useT } from "@/i18n/use-translation";

import { composerMessages } from "./composer.messages";

export function ImageAttachmentDialog({
  file,
  objectUrl,
  onClose,
}: {
  file: File;
  objectUrl: string;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <ModalDialog
      ariaLabel={t(composerMessages.previewFile, { name: file.name })}
      className="overflow-hidden"
      closeOnBackdrop
      onClose={onClose}
      size="xl"
    >
      <div className="flex items-center justify-between px-3 py-2">
        <p className="truncate text-sm font-semibold text-app-ink">
          {file.name}
        </p>
        <Button
          data-voice-close
          aria-label={t(composerMessages.closeImagePreview)}
          onClick={onClose}
          size="compactIcon"
          tone="ghost"
        >
          <Icon icon={Cancel01Icon} size={16} />
        </Button>
      </div>
      <div className="flex max-h-[calc(100vh-88px)] items-center justify-center overflow-auto bg-app-surface-soft p-4">
        <img
          alt={file.name}
          className="max-h-[calc(100vh-120px)] max-w-full object-contain"
          src={objectUrl}
        />
      </div>
    </ModalDialog>
  );
}
