import {
  Delete02Icon,
  FileAddIcon,
  FileImportIcon,
  FolderAddIcon,
  FolderUploadIcon,
  GridTableIcon,
  HardDriveIcon,
  PlusSignIcon,
} from "@hugeicons/core-free-icons";
import { type RefObject, useRef } from "react";
import { useNavigate, useParams } from "react-router";

import { ActionMenu } from "@/components/ui/action-menu";
import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { storageManagerMessages } from "@/features/storage-manager-lingerx/storage-manager.messages";
import { useT } from "@/i18n/use-translation";

import { libraryMessages as m } from "./library.messages";

/** The Library heading with the New menu and its hidden file pickers. */
export function LibraryDocumentsHeader({
  createBusy,
  importRef,
  onCreateDocument,
  onExtractTable,
  onImport,
  onImportPick,
  onNewFolder,
  onOpenTrash,
  onUploadFolder,
  trashCount = 0,
}: {
  createBusy: boolean;
  importRef: RefObject<HTMLInputElement | null>;
  onCreateDocument: () => void;
  onExtractTable?: () => void;
  onImport: (file: File) => void;
  onImportPick: () => void;
  onNewFolder: () => void;
  onOpenTrash?: () => void;
  onUploadFolder: (files: File[]) => void;
  trashCount?: number;
}) {
  const t = useT();
  const navigate = useNavigate();
  const { tenantId } = useParams();
  const folderInputRef = useRef<HTMLInputElement>(null);
  const storageHref = tenantId
    ? `/t/${encodeURIComponent(tenantId)}/settings/system?tab=storage`
    : undefined;
  return (
    <header className="workspace-files-heading">
      <h1>{t(m.title)}</h1>
      <div
        className="flex max-w-full flex-wrap items-center justify-start gap-2 sm:ml-auto sm:justify-end max-sm:[&_.ui-button-large]:gap-1.5 max-sm:[&_.ui-button-large]:px-2.5"
        data-testid="library-documents-header-actions"
      >
        {storageHref ? (
          <Button
            data-testid="library-storage-button"
            onClick={() => void navigate(storageHref)}
            size="large"
            tone="secondary"
          >
            <Icon icon={HardDriveIcon} size={15} />
            <span>{t(storageManagerMessages.libraryHeaderButton)}</span>
          </Button>
        ) : null}
        {onOpenTrash ? (
          <Button
            data-testid="library-trash-button"
            onClick={onOpenTrash}
            size="large"
            tone="secondary"
          >
            <Icon icon={Delete02Icon} size={15} />
            <span>{t(m.trashButton)}</span>
            {trashCount > 0 ? (
              <span className="pointer-events-none absolute -top-2 end-0 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1 text-[11px] leading-none font-medium text-foreground tabular-nums ring-1 ring-background">
                {trashCount}
              </span>
            ) : null}
          </Button>
        ) : null}
        <input
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) onImport(file);
          }}
          ref={importRef}
          type="file"
        />
        <input
          data-testid="library-folder-upload-input"
          hidden
          multiple
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (files.length > 0) onUploadFolder(files);
          }}
          ref={(input) => {
            folderInputRef.current = input;
            // React does not type the non-standard directory picker attribute.
            input?.setAttribute("webkitdirectory", "");
          }}
          type="file"
        />
        <ActionMenu
          buttonClassName={buttonClassName({ size: "large", tone: "primary" })}
          items={[
            {
              disabled: createBusy,
              icon: <Icon icon={FileAddIcon} size={14} />,
              label: t(m.newFile),
              onSelect: onCreateDocument,
            },
            {
              disabled: createBusy,
              icon: <Icon icon={FolderAddIcon} size={14} />,
              label: t(m.newFolder),
              onSelect: onNewFolder,
            },
            {
              disabled: createBusy,
              icon: <Icon icon={FileImportIcon} size={14} />,
              label: t(m.importFile),
              onSelect: onImportPick,
            },
            {
              disabled: createBusy,
              icon: <Icon icon={FolderUploadIcon} size={14} />,
              label: t(m.uploadFolder),
              onSelect: () => folderInputRef.current?.click(),
            },
            {
              disabled: !onExtractTable,
              icon: <Icon icon={GridTableIcon} size={14} />,
              label: t(m.extractTable),
              onSelect: () => onExtractTable?.(),
              voiceRisk: "never",
            },
          ]}
          label={t(m.createInMyPages)}
          placement="bottom-end"
          trigger={
            <>
              <Icon icon={PlusSignIcon} size={16} />
              {t(m.newMenu)}
            </>
          }
        />
      </div>
    </header>
  );
}
