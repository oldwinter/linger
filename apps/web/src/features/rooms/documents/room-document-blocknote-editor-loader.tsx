import { lazy, Suspense, useState, type ReactNode } from "react";

import { useT } from "@/i18n/use-translation";

import { documentEditorMessages as m } from "./document-editor.messages";
import {
  getPreloadedDocumentEditor,
  preloadDocumentEditor,
} from "./document-editor-preload";

import type { RoomDocumentBlockNoteEditorProps } from "./room-document-blocknote-editor";

let editorOverrideForTest:
  | ((props: RoomDocumentBlockNoteEditorProps) => ReactNode)
  | null = null;

export function setRoomDocumentBlockNoteEditorForTest(
  override: ((props: RoomDocumentBlockNoteEditorProps) => ReactNode) | null,
) {
  editorOverrideForTest = override;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    editorOverrideForTest = null;
  });
}

const LazyRoomDocumentBlockNoteEditor = lazy(() =>
  preloadDocumentEditor().then((module) => ({
    default: module.RoomDocumentBlockNoteEditor,
  })),
);

export function RoomDocumentBlockNoteEditor(
  props: RoomDocumentBlockNoteEditorProps,
) {
  if (import.meta.env.MODE === "test" && editorOverrideForTest !== null) {
    return editorOverrideForTest(props);
  }
  return <RoomDocumentBlockNoteEditorInner {...props} />;
}

function RoomDocumentBlockNoteEditorInner(
  props: RoomDocumentBlockNoteEditorProps,
) {
  const t = useT();
  // Keep the selected component type for this mount: switching from lazy to
  // direct after hydration would remount the editor and lose its selection.
  const [Editor] = useState(
    () => getPreloadedDocumentEditor() ?? LazyRoomDocumentBlockNoteEditor,
  );
  return (
    <Suspense
      fallback={
        <section
          aria-busy="true"
          aria-label={t(m.loadingEditor)}
          className="room-document-blocknote min-h-[420px]"
          role="status"
        />
      }
    >
      <Editor {...props} />
    </Suspense>
  );
}
