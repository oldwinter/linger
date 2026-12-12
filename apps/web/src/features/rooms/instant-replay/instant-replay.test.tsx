import { createHash, webcrypto } from "node:crypto";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ReplayPanel } from "./instant-replay";
import { readCandidate, readObservation } from "./replay";

const scope = {
  tenant: "tenant",
  room: "room",
  actor: "owner",
  message: "anchor",
};
const id = "a".repeat(32);
const hash = (...parts: string[]) =>
  createHash("sha256").update(parts.join("\n")).digest("hex");
const anchor = hash(
  hash(id, scope.message),
  scope.tenant,
  scope.room,
  scope.actor,
);
const source = "mobile/upsertRoomMessageLocked";
const events = ["offline", "send", "online", "seen", "seen"].map((kind, i) => ({
  kind,
  ms: i * 500,
  ref: i > 2 ? 1 : 0,
}));
const input = { expected: 1, events };
const baseline = {
  source: "fixture/append-only",
  version: "fixture-1-append-only",
  executed: 1,
  counts: [0, 0, 0, 1, 2],
};
const replay = { anchor, id, input, baseline };
const candidate = {
  source,
  version: "b".repeat(40),
  executed: 2,
  counts: [0, 0, 0, 1, 1],
};
const receipt = { id, input, candidate };

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("local Instant Replay", () => {
  it.each(["tenant", "room", "actor", "message"])(
    "checks the original %s",
    async (field) => {
      await expect(
        readObservation({ replay }, { ...scope, [field]: "other" }),
      ).rejects.toThrow();
    },
  );
  it("drops private fields, rejects missing events and binds candidate frames", async () => {
    const clean = await readObservation(
      {
        replay: {
          ...replay,
          body: "private",
          input: { ...input, token: "private" },
        },
        repro_command: "private",
      },
      scope,
    );
    expect(JSON.stringify(clean)).not.toContain("private");
    expect(readCandidate(receipt, clean)).toEqual(candidate);
    for (const bad of [
      { ...receipt, id: "x" },
      { ...receipt, input: { ...input, events: events.slice(0, 4) } },
      { ...receipt, candidate: { ...candidate, counts: [1] } },
      { ...receipt, candidate: { ...candidate, source: "other" } },
      { ...receipt, candidate: { ...candidate, version: "unknown" } },
    ]) {
      expect(() => readCandidate(bad, clean)).toThrow();
    }
    for (const bad of [
      [],
      events.slice(0, 2),
      [...events, { kind: "rooms.sendMessage", ms: 2500, ref: 0 }],
      [...events, { kind: "seen", ms: 100, ref: 1 }],
      Array(65).fill(events[0]),
    ]) {
      await expect(
        readObservation(
          { replay: { ...replay, input: { ...input, events: bad } } },
          scope,
        ),
      ).rejects.toThrow();
    }
  });
  it("imports an explicitly marked fixture and seeks both runs without a request", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const close = vi.fn();
    render(<ReplayPanel scope={scope} onClose={close} />);
    function upload(label: string, data: unknown) {
      fireEvent.change(screen.getByLabelText(label), {
        target: {
          files: [{ size: 500, text: async () => JSON.stringify(data) }],
        },
      });
    }
    upload("Open Android case", { replay });
    await screen.findByText("Controlled test sample");
    expect(screen.getByText(/Candidate not run/)).toBeTruthy();
    upload("Open candidate result", { ...receipt, id: "different" });
    await screen.findByRole("alert");
    upload("Open candidate result", receipt);
    await screen.findByText(/Candidate meets/);
    fireEvent.change(screen.getByRole("slider"), { target: { value: "4" } });
    expect(screen.getByText("Visible messages · 2")).toBeTruthy();
    expect(screen.getByText("Visible messages · 1")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Previous frame" }));
    expect(screen.getAllByText("Visible messages · 1")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Next frame" }));
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText("Send once")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close and clear" }));
    expect(close).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  });
  it("expires on schedule even across rerenders", () => {
    vi.useFakeTimers();
    const close = vi.fn();
    const view = render(<ReplayPanel scope={scope} onClose={close} />);
    act(() => {
      vi.advanceTimersByTime(299999);
    });
    view.rerender(<ReplayPanel scope={{ ...scope }} onClose={close} />);
    expect(close).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(close).toHaveBeenCalledOnce();
  });
  it("reports no receipts and a candidate failure independently", async () => {
    render(<ReplayPanel scope={scope} onClose={vi.fn()} />);
    const empty = { ...input, events: events.slice(0, 3) };
    const counts = [0, 0, 0];
    const file = (data: unknown) => ({
      target: {
        files: [{ size: 500, text: async () => JSON.stringify(data) }],
      },
    });
    fireEvent.change(
      screen.getByLabelText("Open Android case"),
      file({
        replay: {
          ...replay,
          input: empty,
          baseline: { ...baseline, source, counts, version: "1.0.0" },
        },
      }),
    );
    await screen.findByText(/No receipt observed/);
    fireEvent.change(
      screen.getByLabelText("Open candidate result"),
      file({ ...receipt, input: empty, candidate: { ...candidate, counts } }),
    );
    await waitFor(() =>
      expect(screen.getByText(/Candidate misses/)).toBeTruthy(),
    );
  });
});

describe("local intake confirmation", () => {
  const observed = {
    ...replay,
    baseline: {
      ...baseline,
      version: "0.1.0",
      source,
      counts: [0, 0, 0, 1, 1],
    },
  };
  it("never forwards binding or prose, and reloads only a matching execution", async () => {
    const write = vi.fn();
    const close = vi.fn();
    const folder = {
      getFileHandle: vi.fn(async (name: string) =>
        name.endsWith(".request.json")
          ? { createWritable: async () => ({ write, close }) }
          : {
              getFile: async () => ({
                size: 300,
                text: async () => JSON.stringify(receipt),
              }),
            },
      ),
    };
    const picker = vi.fn().mockResolvedValue(folder);
    vi.stubGlobal("showDirectoryPicker", picker);
    render(<ReplayPanel scope={scope} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Open Android case"), {
      target: {
        files: [
          {
            size: 300,
            text: async () =>
              JSON.stringify({
                replay: observed,
                repro_command: "private",
                title: "private",
              }),
          },
        ],
      },
    });
    fireEvent.click(await screen.findByText("Prepare local repair request"));
    expect(picker).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Cancel"));
    expect(write).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Prepare local repair request"));
    fireEvent.click(screen.getByText("Confirm and choose local inbox"));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(JSON.parse(write.mock.calls[0]![0])).toEqual({
      replay: { id, input },
    });
    await screen.findByText(/Local intake validated/);
    expect(screen.getByText(/Candidate meets/)).toBeTruthy();
  });

  it.each([
    "not_sent",
    "unconfirmed",
    "queue_requested",
    "rejected",
    "accepted",
  ])("keeps structured %s provenance", async (kind) => {
    const attempt = {
      ...input,
      events: events.slice(0, 3).map((e, i) => (i === 1 ? { ...e, kind } : e)),
    };
    const record = await readObservation(
      {
        replay: {
          ...observed,
          input: attempt,
          baseline: { ...observed.baseline, counts: [0, 0, 0] },
        },
      },
      scope,
    );
    expect(record.events[1]?.kind).toBe(kind);
    expect(() => readCandidate(receipt, record)).toThrow();
  });

  it.each(["not_sent", "rejected"])(
    "rejects %s with conflicting receipts",
    async (kind) => {
      const attempt = {
        ...input,
        events: events.map((e, i) => (i === 1 ? { ...e, kind } : e)),
      };
      await expect(
        readObservation({ replay: { ...observed, input: attempt } }, scope),
      ).rejects.toThrow();
    },
  );

  it("allows a confirmed control but rejects an unconfirmed send before disconnect", async () => {
    const control = (kind: string) =>
      readObservation(
        {
          replay: {
            ...observed,
            input: {
              ...input,
              events: events.map((e, i) =>
                i < 2 ? { ...e, kind: i === 0 ? kind : "offline" } : e,
              ),
            },
          },
        },
        scope,
      );
    await expect(control("accepted")).resolves.toMatchObject({ id });
    await expect(control("send")).rejects.toThrow();
  });
});
