import { type FormEvent, useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { roomListMessages as m } from "../room-list.messages";
import {
  MAX_CUSTOM_SECTION_NAME_LENGTH,
  type RoomSidebarCustomSection,
} from "./sidebar-organization-storage";

export type CustomSectionDialogIntent =
  | { initialRoomId?: string; mode: "create" }
  | { mode: "rename"; section: RoomSidebarCustomSection }
  | { mode: "delete"; section: RoomSidebarCustomSection };

export function CustomSectionDialog({
  hasDuplicateName,
  intent,
  onClose,
  onCreate,
  onDelete,
  onRename,
}: {
  hasDuplicateName: (name: string, ignoreSectionId?: string) => boolean;
  intent: CustomSectionDialogIntent;
  onClose: () => void;
  onCreate: (name: string, initialRoomId?: string) => void;
  onDelete: (sectionId: string) => void;
  onRename: (sectionId: string, name: string) => void;
}) {
  const t = useT();
  const formId = useId();
  const [name, setName] = useState(
    intent.mode === "rename" ? intent.section.name : "",
  );
  const [error, setError] = useState<string | null>(null);

  if (intent.mode === "delete") {
    return (
      <ModalDialog
        closeOnBackdrop
        description={t(m.deleteSectionDescription)}
        footer={
          <>
            <Button onClick={onClose}>{t(commonMessages.cancel)}</Button>
            <Button
              data-voice-risk="never"
              onClick={() => {
                onDelete(intent.section.id);
                onClose();
              }}
              tone="danger"
            >
              {t(m.deleteSection)}
            </Button>
          </>
        }
        onClose={onClose}
        size="sm"
        title={t(m.deleteSectionTitle, { name: intent.section.name })}
      >
        {null}
      </ModalDialog>
    );
  }

  const isRename = intent.mode === "rename";
  const ignoreId = isRename ? intent.section.id : undefined;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t(m.sectionNameEmpty));
      return;
    }
    if (hasDuplicateName(trimmed, ignoreId)) {
      setError(t(m.sectionNameDuplicate));
      return;
    }
    if (intent.mode === "rename") {
      onRename(intent.section.id, trimmed);
    } else if (intent.mode === "create") {
      onCreate(trimmed, intent.initialRoomId);
    }
    onClose();
  }

  return (
    <ModalDialog
      closeOnBackdrop
      description={isRename ? undefined : t(m.createSectionDescription)}
      footer={
        <>
          <Button onClick={onClose}>{t(commonMessages.cancel)}</Button>
          <Button form={formId} tone="primary" type="submit">
            {t(isRename ? m.saveSectionName : m.createSectionConfirm)}
          </Button>
        </>
      }
      onClose={onClose}
      size="sm"
      title={t(isRename ? m.renameSectionTitle : m.createSectionTitle)}
    >
      <form className="px-5 py-4" id={formId} onSubmit={handleSubmit}>
        <Field
          data-autofocus
          error={error}
          label={t(m.sectionNameLabel)}
          maxLength={MAX_CUSTOM_SECTION_NAME_LENGTH}
          onChange={(event) => {
            setName(event.target.value);
            if (error) setError(null);
          }}
          placeholder={t(m.sectionNamePlaceholder)}
          value={name}
        />
      </form>
    </ModalDialog>
  );
}
