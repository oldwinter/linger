import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { Component } from "./ephemeral-chat-view";

const path = "/v0/tenants/{tenantId}/ephemeral-chat/stream";
const items = [
  { id: "remote", local: false, label: "Remote" },
  { id: "local", local: true, label: "Local" },
];

function harness(offline = false, refresh = vi.fn(async () => undefined)) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/ephemeral-chat/models",
    () => ({ items }),
  );
  function open() {
    return render(
      <MemoryRouter initialEntries={["/t/tenant-northstar/temporary-chat"]}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ enabled: offline, refresh }}>
            <Routes>
              <Route
                path="/t/:tenantId/temporary-chat"
                element={<Component />}
              />
            </Routes>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );
  }
  return { open, server: runtime.server };
}

const input = () => screen.getByRole("textbox");
const send = () => screen.getByRole("button", { name: "Send" });
const clear = () =>
  fireEvent.click(screen.getByRole("button", { name: "End and clear" }));
function ask(value: string) {
  fireEvent.change(input(), { target: { value } });
  fireEvent.click(send());
}
const done = (text: string) =>
  new Response(JSON.stringify({ done: text }) + "\n");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("keeps multi-turn Markdown in memory, disables external content, and destroys drafts and replies", async () => {
  const { open, server } = harness();
  const first =
    "**Answer**\n\n```js\nconst result = 2;\n```\n\n![pixel](https://example.test/track)";
  const second = "|x|y|\n|---|---|\n|1|2|";
  const requests: unknown[] = [];
  server.on("POST", path, ({ body }) => {
    requests.push(body);
    return done(requests.length === 1 ? first : second);
  });
  const view = open();
  await screen.findByText(/using a local model/);
  const writes = vi.spyOn(Storage.prototype, "setItem");
  ask("private question");
  expect((await screen.findByText("Answer")).tagName).toBe("STRONG");
  expect(view.container.querySelector("pre code")).toHaveTextContent(
    "const result",
  );
  expect(view.container.querySelector("img")).toBeNull();
  expect(screen.getByRole("combobox")).toBeDisabled();
  ask("as a table");
  expect(await screen.findByRole("table")).toHaveTextContent("xy12");
  expect(requests[1]).toEqual({
    model: "local",
    local_only: true,
    messages: [
      { role: "user", content: "private question" },
      { role: "assistant", content: first },
      { role: "user", content: "as a table" },
    ],
  });
  fireEvent.change(input(), { target: { value: "sensitive draft" } });
  clear();
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.queryByText("private question")).toBeNull();
  expect(input()).toHaveValue("");
  await screen.findByText(/using a local model/);
  ask("another question");
  await screen.findByRole("table");
  view.unmount();
  open();
  await screen.findByText(/using a local model/);
  expect(screen.queryByText("another question")).toBeNull();
  expect(input()).toHaveValue("");
  expect(writes).not.toHaveBeenCalled();
});

it.each([true, false])(
  "reports cloud processing and enforces the airgap policy (offline %s)",
  async (offline) => {
    const { open, server } = harness(offline);
    const post = vi.fn(() => done("okay"));
    server.on("POST", path, post);
    open();
    await screen.findByText(/using a local model/);
    fireEvent.click(screen.getByRole("combobox"));
    fireEvent.click(await screen.findByRole("option", { name: /Remote/ }));
    expect(
      screen.getByText(
        offline ? /blocks cloud models/ : /selected cloud model provider/,
      ),
    ).toBeVisible();
    if (offline) {
      ask("no cloud");
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(send()).toBeDisabled();
      expect(post).not.toHaveBeenCalled();
    }
    fireEvent.click(
      screen.getByRole("button", { name: "Switch to a local model" }),
    );
    ask("safe");
    await screen.findByText("okay");
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ local_only: true, model: "local" }),
      }),
    );
  },
);

it("aborts the live stream on clear and removes text before a page is frozen", async () => {
  const { open, server } = harness();
  let signal: AbortSignal | undefined;
  server.on("POST", path, ({ request }) => {
    signal = request.signal;
    const bytes = new TextEncoder().encode('{"delta":"chunk"}\n');
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.slice(0, 8));
          controller.enqueue(bytes.slice(8));
        },
      }),
    );
  });
  open();
  await screen.findByText(/using a local model/);
  ask("sensitive");
  await screen.findByText("chunk");
  clear();
  expect(signal?.aborted).toBe(true);
  expect(screen.queryByText("chunk")).toBeNull();
  await screen.findByText(/using a local model/);
  fireEvent.change(input(), { target: { value: "unsent" } });
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
  });
  expect(input()).toHaveValue("");
  await waitFor(() => expect(screen.getByRole("combobox")).toBeEnabled());
});

it("does not promote a truncated stream to completed history", async () => {
  const { open, server } = harness();
  server.on("POST", path, () => new Response('{"delta":"partial"}\n'));
  open();
  await screen.findByText(/using a local model/);
  ask("retry this");
  await screen.findByRole("alert");
  expect(screen.queryByText("partial")).toBeNull();
  expect(input()).toHaveValue("retry this");
});

it("refreshes the Airgap state after a server-side cloud block", async () => {
  const refresh = vi.fn(async () => undefined);
  const { open, server } = harness(false, refresh);
  server.on("POST", path, () =>
    Response.json(
      {
        error: {
          code: "AIRGAP_BLOCKED",
          message: "Air-Gapped Mode requires a local model",
        },
      },
      { status: 403 },
    ),
  );
  open();
  await screen.findByText(/using a local model/);
  fireEvent.click(screen.getByRole("combobox"));
  fireEvent.click(await screen.findByRole("option", { name: /Remote/ }));
  ask("blocked by policy");
  await screen.findByRole("alert");
  expect(refresh).toHaveBeenCalledTimes(1);
});
