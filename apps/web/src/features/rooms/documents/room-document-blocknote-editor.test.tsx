import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { documentHeadingsEqual } from "@/components/document-headings";

import {
  createDocumentTestRuntime,
  seedRoomDocument,
} from "@/test/document-scenarios";
import { openLocalDocumentSession } from "@/test/local-document-session";
import {
  RoomDocumentBlockNoteEditor,
  type RoomDocumentEditor,
} from "./room-document-blocknote-editor";
import { insertTableCellList } from "./room-document-table-list";

describe("RoomDocumentBlockNoteEditor", () => {
  it("keeps an Enter that picks an input method candidate from continuing a table cell list", async () => {
    const runtime = createDocumentTestRuntime();
    const doc = seedRoomDocument(runtime, "table-cell-ime-enter");
    const session = await openLocalDocumentSession({
      documentId: doc.id,
      schemaVersion: 1,
      stateHashVersion: 1,
      user: { actorId: "human-jenny", name: "Jenny", color: "#336699" },
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const editorRef: { current: RoomDocumentEditor | null } = { current: null };

    const view = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <RoomDocumentBlockNoteEditor
            canComment={false}
            client={runtime.client}
            currentActorId="human-jenny"
            documentId={doc.id}
            editable={true}
            session={session}
            surfaceEditorRef={editorRef}
            tenantId="tenant-northstar"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(editorRef.current?.domElement).toBeTruthy();
      });
      const editor = editorRef.current!;

      act(() => {
        editor.replaceBlocks(editor.document, [
          {
            id: "table",
            type: "table",
            content: {
              type: "tableContent",
              rows: [{ cells: ["", "Other cell"] }],
            },
          },
        ]);
        editor.setTextCursorPosition("table", "start");
        expect(insertTableCellList(editor, "numbered")).toBe(true);
        editor.insertInlineContent("Alpha", { updateSelection: true });
      });

      expect(editor.prosemirrorState.selection.$from.parent.type.name).toBe(
        "tableParagraph",
      );
      expect(editor.document[0]).toMatchObject({
        type: "table",
        content: {
          rows: [
            {
              cells: [
                { content: [{ text: "1. Alpha" }] },
                { content: [{ text: "Other cell" }] },
              ],
            },
          ],
        },
      });

      const domElement = editor.domElement!;
      const target = domElement.querySelector("td");
      expect(target).not.toBeNull();
      expect(domElement.contains(target)).toBe(true);

      // Observe keydown in capture phase on editor.domElement (after React's
      // capture handler on the root, before ProseMirror's bubble handler on
      // editor.domElement). In jsdom (non-Safari), ProseMirror's table Enter
      // keymap prevents default in the bubble phase even for keyCode 229, so
      // checking here isolates the capture guard itself.
      const reachedEditor: Array<{
        defaultPrevented: boolean;
        keyCode: number;
      }> = [];
      const recordBeforeProseMirror = (event: KeyboardEvent) => {
        reachedEditor.push({
          defaultPrevented: event.defaultPrevented,
          keyCode: event.keyCode,
        });
      };
      domElement.addEventListener("keydown", recordBeforeProseMirror, true);
      try {
        // Safari reports the Enter that picks an input method candidate after
        // compositionend with keyCode 229 and isComposing false.
        fireEvent.keyDown(target!, {
          key: "Enter",
          keyCode: 229,
        });
        expect(reachedEditor).toEqual([
          { defaultPrevented: false, keyCode: 229 },
        ]);
        expect(editor.document[0]).toMatchObject({
          type: "table",
          content: {
            rows: [
              {
                cells: [
                  { content: [{ text: "1. Alpha" }] },
                  { content: [{ text: "Other cell" }] },
                ],
              },
            ],
          },
        });

        const plainEnterUnhandled = fireEvent.keyDown(target!, {
          key: "Enter",
        });
        expect(plainEnterUnhandled).toBe(false);
        expect(reachedEditor).toHaveLength(1);
        expect(editor.document[0]).toMatchObject({
          type: "table",
          content: {
            rows: [
              {
                cells: [
                  { content: [{ text: "1. Alpha\n2. " }] },
                  { content: [{ text: "Other cell" }] },
                ],
              },
            ],
          },
        });
      } finally {
        domElement.removeEventListener(
          "keydown",
          recordBeforeProseMirror,
          true,
        );
      }
    } finally {
      view.unmount();
      queryClient.clear();
      await session.destroy();
    }
  });

  it("skips redundant onHeadingsChange calls during non-heading edits and emits when headings change", async () => {
    expect(
      documentHeadingsEqual(
        [{ id: "h1", level: 1, text: "Intro" }],
        [{ id: "h1", level: 1, text: "Intro" }],
      ),
    ).toBe(true);
    expect(
      documentHeadingsEqual(
        [{ id: "h1", level: 1, text: "Intro" }],
        [{ id: "h1", level: 2, text: "Intro" }],
      ),
    ).toBe(false);

    const runtime = createDocumentTestRuntime();
    const doc = seedRoomDocument(runtime, "headings-stability");
    const session = await openLocalDocumentSession({
      documentId: doc.id,
      schemaVersion: 1,
      stateHashVersion: 1,
      user: { actorId: "human-jenny", name: "Jenny", color: "#336699" },
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const editorRef: { current: RoomDocumentEditor | null } = { current: null };
    const onHeadingsChange = vi.fn();

    const view = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <RoomDocumentBlockNoteEditor
            canComment={false}
            client={runtime.client}
            currentActorId="human-jenny"
            documentId={doc.id}
            editable={true}
            onHeadingsChange={onHeadingsChange}
            session={session}
            surfaceEditorRef={editorRef}
            tenantId="tenant-northstar"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(editorRef.current?.domElement).toBeTruthy();
      });
      const editor = editorRef.current!;

      act(() => {
        editor.replaceBlocks(editor.document, [
          {
            id: "heading-1",
            type: "heading",
            props: { level: 1 },
            content: "Overview",
          },
          {
            id: "body-1",
            type: "paragraph",
            content: "First draft",
          },
        ]);
      });

      await waitFor(() => {
        expect(onHeadingsChange).toHaveBeenLastCalledWith([
          { id: "heading-1", level: 1, text: "Overview" },
        ]);
      });
      const callsAfterHeadingSeed = onHeadingsChange.mock.calls.length;

      // Repeatedly editing paragraph text must not re-notify the page outline.
      for (let index = 0; index < 5; index += 1) {
        act(() => {
          editor.updateBlock("body-1", {
            content: `Edited paragraph ${index}`,
          });
        });
      }
      expect(onHeadingsChange).toHaveBeenCalledTimes(callsAfterHeadingSeed);

      // Editing a heading immediately emits the updated outline.
      act(() => {
        editor.updateBlock("heading-1", {
          content: "Overview (Updated)",
        });
      });
      await waitFor(() => {
        expect(onHeadingsChange).toHaveBeenCalledTimes(
          callsAfterHeadingSeed + 1,
        );
      });
      expect(onHeadingsChange).toHaveBeenLastCalledWith([
        { id: "heading-1", level: 1, text: "Overview (Updated)" },
      ]);
    } finally {
      view.unmount();
      queryClient.clear();
      await session.destroy();
    }
  });
});
