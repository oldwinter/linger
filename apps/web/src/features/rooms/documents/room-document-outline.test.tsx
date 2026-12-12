import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";

import { DocumentTableOfContents } from "@/components/document-table-of-contents";
import {
  createDocumentTestRuntime,
  seedRoomDocument,
} from "@/test/document-scenarios";
import { openLocalDocumentSession } from "@/test/local-document-session";
import type {
  RoomDocumentEditor,
  RoomDocumentHeading,
} from "./room-document-blocknote-editor";
import { UnifiedDocumentBody } from "./unified-document-body";
import type { UnifiedDocumentPageModel } from "./use-unified-document-page-model";

it("reads local and remote headings on reopening and jumps to the matching block", async () => {
  const runtime = createDocumentTestRuntime();
  const document = seedRoomDocument(runtime, "outline-reopen");
  const session = await openLocalDocumentSession({
    documentId: document.id,
    schemaVersion: 1,
    stateHashVersion: 1,
    user: { actorId: "human-jenny", name: "Jenny", color: "#336699" },
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const editorRef: { current: RoomDocumentEditor | null } = { current: null };
  const contentRef: { current: HTMLDivElement | null } = { current: null };
  const setHeadings = vi.fn<(value: RoomDocumentHeading[]) => void>();
  const model = {
    actor: { id: "human-jenny" },
    client: runtime.client,
    document,
    editorRef,
    isEditing: true,
    queryClient,
    session,
    setHeadings,
    tenantId: "tenant-northstar",
  } as unknown as UnifiedDocumentPageModel;
  const body = (tocOpen: boolean) => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <UnifiedDocumentBody
          documentContentRef={contentRef}
          isWikiPage={false}
          knowledgeTitle={undefined}
          model={{ ...model, tocOpen }}
          wikiLinks={{ error: null, openLink: vi.fn(), pending: false }}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(body(false));
  const remote = new Y.Doc();
  try {
    await waitFor(() => expect(editorRef.current?.domElement).toBeTruthy(), {
      timeout: 10000,
    });
    const editor = editorRef.current!;
    act(() => {
      editor.replaceBlocks(editor.document, [
        {
          id: "local",
          type: "heading",
          props: { level: 1 },
          content: "Original",
        },
        { id: "peer", type: "heading", props: { level: 2 }, content: "Peer" },
        { id: "body", type: "paragraph", content: "Body" },
      ]);
    });
    for (let i = 0; i < 10; i++)
      act(() => {
        editor.updateBlock("body", { content: "Typing " + i });
      });
    expect(setHeadings).not.toHaveBeenCalled();
    view.rerender(body(true));
    expect(setHeadings.mock.lastCall?.[0][0]?.text).toBe("Original");
    view.rerender(body(false));
    setHeadings.mockClear();
    act(() => {
      editor.updateBlock("local", { content: "Local edit" });
    });
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(session.document));
    const text = Array.from(
      remote.getXmlFragment("prosemirror").createTreeWalker(() => true),
    ).find((item) => item instanceof Y.XmlText && item.toString() === "Peer");
    if (!(text instanceof Y.XmlText)) throw new Error("Missing peer heading");
    text.insert(4, " edit");
    act(() => {
      Y.applyUpdate(
        session.document,
        Y.encodeStateAsUpdate(remote, Y.encodeStateVector(session.document)),
      );
    });
    expect(setHeadings).not.toHaveBeenCalled();
    view.rerender(body(true));
    const headings = setHeadings.mock.lastCall![0];
    expect(headings.slice(0, 2)).toEqual([
      { id: "local", level: 1, text: "Local edit" },
      { id: "peer", level: 2, text: "Peer edit" },
    ]);
    const toc = render(
      <DocumentTableOfContents
        headings={headings}
        contentRef={contentRef}
        onClose={vi.fn()}
      />,
    );
    const jump = within(toc.container).getByRole("button", {
      name: "Peer edit",
    });
    expect(jump.style.paddingLeft).toBe("20px");
    const block =
      contentRef.current!.querySelector<HTMLElement>('[data-id="peer"]')!;
    const scroll = vi.spyOn(block, "scrollIntoView");
    fireEvent.click(jump);
    expect(scroll).toHaveBeenCalledWith(
      expect.objectContaining({ block: "start" }),
    );
  } finally {
    view.unmount();
    queryClient.clear();
    remote.destroy();
    await session.destroy();
  }
}, 20000);
