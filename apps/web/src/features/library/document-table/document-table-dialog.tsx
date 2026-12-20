import { Cancel01Icon, FileImportIcon } from "@hugeicons/core-free-icons";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { triggerArtifactDownload as downloadBlob } from "@/features/rooms/files/artifact-preview-loader";
import { useT } from "@/i18n/use-translation";
import { ColumnEditor } from "./column-editor";
import { tableMessages as m } from "./document-table.messages";
import { type Field, maxFiles, validFields } from "./extraction";
import { tableCsv } from "./export";
import { fileProblem } from "./read-document";
import { ReviewTable } from "./review-table";
import { templateKey } from "./templates";
import { useBatch } from "./use-batch";

function FilePicker({
  files,
  onChange,
}: {
  files: File[];
  onChange: (files: File[]) => void;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const [overflow, setOverflow] = useState(false);
  return (
    <section className="min-w-0 space-y-3">
      <input
        type="file"
        multiple
        hidden
        aria-label={t(m.pick)}
        ref={input}
        onChange={(event) => {
          const next = [...files, ...Array.from(event.target.files ?? [])];
          event.target.value = "";
          setOverflow(next.length > maxFiles);
          onChange(next.slice(0, maxFiles));
        }}
      />
      <Button
        data-autofocus
        data-voice-risk="never"
        disabled={files.length >= maxFiles}
        onClick={() => input.current?.click()}
      >
        <Icon icon={FileImportIcon} size={16} />
        {t(m.pick)}
      </Button>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t(m.types)}
      </p>
      {overflow && (
        <p className="text-xs text-destructive" role="alert">
          {t(m.tooMany)}
        </p>
      )}
      {!!files.length && (
        <>
          <h3 className="font-medium" role="status">
            {t(m.count, { count: files.length })}
          </h3>
          <ol className="max-h-60 divide-y divide-border overflow-y-auto">
            {files.map((file, i) => {
              const problem = fileProblem(file);
              return (
                <li key={i} className="flex items-center gap-1 py-1">
                  <div className="min-w-0 flex-1">
                    <bdi className="wrap-anywhere">{file.name}</bdi>
                    {problem && (
                      <p className="text-xs text-destructive">
                        {t(m[problem])}
                      </p>
                    )}
                  </div>
                  <Button
                    size="compactIcon"
                    tone="ghost"
                    data-voice-risk="never"
                    aria-label={t(m.remove, { index: i + 1 })}
                    onClick={() => {
                      setOverflow(false);
                      onChange(files.filter((_, j) => j !== i));
                    }}
                  >
                    <Icon icon={Cancel01Icon} size={14} />
                  </Button>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}

export default function DocumentTableDialog({
  accountId,
  tenantId,
  onClose,
  onReady,
}: {
  accountId: string;
  tenantId: string;
  onClose: () => void;
  onReady?: () => void;
}) {
  const t = useT();
  useLayoutEffect(() => onReady?.(), [onReady]);
  const [files, setFiles] = useState<File[]>([]);
  const [fields, setFields] = useState<Field[]>(() => [
    { name: t(m.exampleName), type: "text" },
    { name: t(m.exampleAmount), type: "number" },
    { name: t(m.exampleDate), type: "date" },
  ]);
  const [confirm, setConfirm] = useState<"close" | "edit">();
  const [failed, setFailed] = useState(false);
  const batch = useBatch(fields);
  const started = batch.rows.length > 0;
  const running = batch.active !== undefined;
  const pending = batch.rows.some((row) => !row.result && !row.error);

  function download() {
    setFailed(false);
    try {
      downloadBlob(
        new Blob([tableCsv(t, fields, batch.rows)], {
          type: "text/csv;charset=utf-8",
        }),
        "document-table.csv",
      );
    } catch {
      setFailed(true);
    }
  }
  return (
    <ModalDialog
      size={started ? "xl" : "lg"}
      title={t(m.title)}
      description={t(m.intro)}
      onClose={() => (started ? setConfirm("close") : onClose())}
      footer={
        <div className="flex w-full flex-wrap justify-end gap-2">
          {!started ? (
            <Button
              data-voice-risk="never"
              tone="primary"
              disabled={
                !files.some((file) => !fileProblem(file)) ||
                !validFields(fields)
              }
              onClick={() => batch.start(files)}
            >
              {t(m.start)}
            </Button>
          ) : running ? (
            <Button data-voice-risk="never" onClick={batch.cancel}>
              {t(m.cancel)}
            </Button>
          ) : (
            <>
              <Button
                className="mr-auto"
                data-voice-risk="never"
                onClick={() => setConfirm("edit")}
              >
                {t(m.restart)}
              </Button>
              {pending && (
                <Button
                  data-voice-risk="never"
                  tone="primary"
                  onClick={batch.resume}
                >
                  {t(m.resume)}
                </Button>
              )}
              <Button
                data-voice-risk="never"
                disabled={!batch.rows.some((row) => row.result)}
                tone={pending ? "secondary" : "primary"}
                onClick={download}
              >
                {t(m.export)}
              </Button>
            </>
          )}
        </div>
      }
    >
      <div className="px-5 py-4 text-sm">
        {started ? (
          <ReviewTable batch={batch} fields={fields} />
        ) : (
          <div className="grid grid-cols-1 gap-6 sm:grid-cols-[2fr_3fr]">
            <FilePicker files={files} onChange={setFiles} />
            <ColumnEditor
              storageKey={templateKey(accountId, tenantId)}
              fields={fields}
              onChange={setFields}
            />
          </div>
        )}
        {failed && (
          <p className="pt-2 text-destructive" role="alert">
            {t(m.exportError)}
          </p>
        )}
      </div>
      {confirm && (
        <ConfirmDialog
          title={t(m.discardTitle)}
          description={t(m.discardHint)}
          confirmLabel={t(m.discard)}
          onCancel={() => setConfirm(undefined)}
          onConfirm={() => {
            batch.clear();
            setFailed(false);
            setConfirm(undefined);
            if (confirm === "close") onClose();
          }}
        />
      )}
    </ModalDialog>
  );
}
