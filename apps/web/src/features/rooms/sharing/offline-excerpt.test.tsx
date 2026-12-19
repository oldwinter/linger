// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { excerptLine, maskSelection, reviewExcerpt } from "./offline-excerpt";
import { RoomHistoryShareDialog } from "./room-history-share-dialog";

const alias = (number: number) => "Person " + number;
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));

function openShare() {
  const runtime = createTestTeamHubRuntime();
  const { seed, server } = runtime;
  const room = seed.rooms[0]!;
  room.participation = "joined";
  const owner = seed.membersByRoom.get(room.id)![0]!;
  const messages = [
    "Approve cobalt with Jenny Bin.",
    "Unselected details",
    "Contact demo@example.test",
  ].map((content, index) => ({
    ...seed.messagesByRoom.get(room.id)![0]!,
    id: "ignored-id-" + index,
    author: owner.actor,
    raw_message: content + " hidden filename",
    segments: [
      { type: "text" as const, content },
      {
        type: "document" as const,
        document_id: "hidden-id",
        content: "hidden filename",
      },
    ],
  }));
  seed.messagesByRoom.set(room.id, messages);
  server.on("GET", "/v0/rooms/{roomId}/history-shares", () => ({ items: [] }));
  const onClose = vi.fn();
  const download = vi
    .spyOn(URL, "createObjectURL")
    .mockReturnValue("blob:excerpt");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    () => undefined,
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RoomHistoryShareDialog
          roomId={room.id}
          onClose={onClose}
          excerptScope={{
            roomId: room.id,
            tenantId: room.tenant_id,
            actorId: owner.actor.id,
            accountId: seed.identity.account.id,
            joinedAt: owner.joined_at,
          }}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  click("Redact & share offline");
  return { owner, room, seed, server, download, onClose, messages };
}

async function edit() {
  const checkboxes = await screen.findAllByRole("checkbox");
  fireEvent.click(checkboxes[2]!);
  fireEvent.click(checkboxes[0]!);
  click("Check locally (2)");
  expect(screen.queryByText(/Unselected/)).not.toBeInTheDocument();
  click("Apply aliases & masks");
  return screen.getByRole<HTMLTextAreaElement>("textbox");
}

function confirm() {
  click("Recipient preview");
  expect(button("Download .txt")).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox"));
}

describe("offline conversation excerpt", () => {
  afterEach(() => vi.restoreAllMocks());

  it("projects only selected text in chronological order and downloads precisely the reviewed bytes", async () => {
    const { download, messages, server, onClose } = openShare();
    const original = JSON.stringify(messages);
    const area = await edit();
    const text = area.value;
    expect(area).toHaveAttribute("aria-readonly", "true");
    const paste = new InputEvent("beforeinput", {
      inputType: "insertFromPaste",
      data: "Unreviewed paste",
      cancelable: true,
    });
    fireEvent(area, paste);
    expect(paste.defaultPrevented).toBe(true);
    fireEvent.change(area, { target: { value: "Unreviewed input" } });
    expect(area.value).toBe(text);
    const start = text.indexOf("cobalt");
    const mask = () => {
      fireEvent.select(area, {
        target: { selectionStart: start, selectionEnd: start + 6 },
      });
      click("Mask selection");
    };
    mask();
    expect(area.value).not.toContain("cobalt");
    fireEvent.keyDown(area, { key: "z", ctrlKey: true });
    expect(area.value).toBe(text);
    mask();
    confirm();
    const preview = screen
      .getByRole("dialog")
      .querySelector("pre")!.textContent;
    expect(preview).toBe(
      "Person 1\nApprove ••• with Person 1. •••\n\nPerson 1\nContact ••• •••",
    );
    expect(download).not.toHaveBeenCalled();
    click("Download .txt");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(download).toHaveBeenCalledTimes(1);
    const file = download.mock.calls[0]![0] as Blob;
    expect(file.type).toBe("text/plain;charset=utf-8");
    expect(await file.text()).toBe(preview);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:excerpt");
    expect(JSON.stringify(messages)).toBe(original);
    expect(server.requests.every((request) => request.method === "GET")).toBe(
      true,
    );
  });

  it.each(["account", "owner", "membership", "participation"])(
    "refuses a stale preview after a change of %s",
    async (change) => {
      const { room, owner, seed, download } = openShare();
      await edit();
      confirm();
      if (change === "account") seed.identity.account.id = "other";
      if (change === "owner") owner.role = "member";
      if (change === "membership") owner.joined_at = "2026-09-10T09:00:00Z";
      if (change === "participation") room.participation = "left";
      click("Download .txt");
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Couldn’t verify",
      );
      expect(screen.queryByText(/cobalt/)).not.toBeInTheDocument();
      expect(download).not.toHaveBeenCalled();
    },
  );

  it("cancels an in-flight authority check without constructing a download", async () => {
    const { room, server, onClose, download } = openShare();
    await edit();
    confirm();
    let release: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signal: AbortSignal | undefined;
    server.on("GET", "/v0/rooms/{roomId}", async ({ request }) => {
      signal = request.signal;
      await pending;
      return room;
    });
    click("Download .txt");
    await waitFor(() => expect(signal).toBeDefined());
    click("Cancel");
    expect(onClose).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      release();
      await pending;
    });
    expect(download).not.toHaveBeenCalled();
  });

  it("discards hidden screen context, resources and non-conversation messages before review", () => {
    const { seed } = createTestTeamHubRuntime();
    const source = seed.messagesByRoom.get("room-all")![0]!;
    const line = excerptLine(
      {
        ...source,
        segments: [
          {
            type: "text",
            content:
              '<!-- lingerx:point-chat:v1 {"v":1,"mode":"window","untrustedScreenContext":true,"app":"private","text":"screen contents"} -->\nSafe\u200b text ',
          },
          {
            type: "reference",
            content: "not the display name",
            target: "actor",
            target_type: "user",
          },
          { type: "document", content: "file.pdf", document_id: "private-id" },
        ],
      },
      new Map([["actor", "Alex"]]),
    );
    expect(line?.body).toBe("Safe text Alex •••");
    expect(
      excerptLine({ ...source, message_kind: "agent_runtime" }, new Map()),
    ).toBeUndefined();
  });

  it("merges overlapping risks, drops fenced code, and uses consistent aliases across messages", () => {
    const name = "\u674e\u96f7";
    const secret = "sk" + "-proj-abcdefghijklmnop123456";
    const body = [
      "Alex and " + name + " approved.",
      "alex@example.test 13800138000",
      "C:\\Alex\\private.ini /tmp/report",
      "![hidden](https://example.test/file?token=secret)",
      secret,
      "~~~sh\nprivate payload\n~~~",
      "~~~~\n~~~\nnested payload\n~~~~",
      "<!--\nhidden\n-->",
      '"C:\\My Files\\hidden.txt"',
      "\x60\x60\x60js\nunclosed payload",
    ].join("\n");
    const result = reviewExcerpt(
      [
        { id: "1", author: "Alex", body },
        { id: "2", author: name, body: "ALEX approved." },
      ],
      [],
      alias,
    );
    expect(result.edit.text).toContain("Person 1 and Person 2 approved.");
    expect(result.edit.text).toContain("Person 2\nPerson 1 approved.");
    expect(result.edit.text).not.toMatch(
      /Alex|ini|report|test|13800|payload|proj|hidden|secret/iu,
    );
    expect(result.edit.aliases).toBe(2);
  });

  it("aliases exact selections literally and never passes through an unscanned tail", () => {
    const edit = maskSelection({ text: "$& and $&", aliases: 2 }, 0, 2, alias);
    expect(edit.text).toBe("Person 3 and Person 3");
    const long = reviewExcerpt(
      [{ author: "A", id: "1", body: "x".repeat(32000) + "confidential" }],
      [],
      alias,
    );
    expect(long.edit.text).toBe("Person 1\n•••");
  });
});
