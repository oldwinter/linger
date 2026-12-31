import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AccountMoreDialog } from "./account-more-dialog";

describe("AccountMoreDialog", () => {
  afterEach(() => {
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    vi.restoreAllMocks();
  });

  it("offers Continue for an open pending connection in browser mode", async () => {
    const runtime = createTestTeamHubRuntime();
    const template = (await runtime.client.listExternalConnections())
      .connections[0]!;
    const pending = {
      ...template,
      connect_expires_at: "2999-01-01T00:00:00Z",
      connect_url: undefined,
      id: "external-connection-notion-pending",
      identity_label: undefined,
      provider: "notion" as const,
      status: "pending" as const,
    };
    vi.spyOn(runtime.client, "listExternalConnections").mockResolvedValue({
      connections: [pending],
    });
    vi.spyOn(runtime.client, "getExternalConnection").mockResolvedValue({
      ...pending,
      connect_url: "https://connect.example.test/notion-pending",
    });
    const create = vi.spyOn(runtime.client, "createExternalConnection");
    const open = vi.spyOn(window, "open").mockReturnValue({
      close: vi.fn(),
      opener: window,
    } as unknown as Window);

    renderDialog(runtime, { startWith: "notion" });

    const dialog = await screen.findByRole("dialog", {
      name: "Add to your profile",
    });
    const continueButton = await within(dialog).findByRole("button", {
      name: "Continue Notion authorization",
    });
    expect(create).not.toHaveBeenCalled();

    fireEvent.click(continueButton);
    expect(open).toHaveBeenCalledWith(
      "https://connect.example.test/notion-pending",
      "linger_composio_oauth",
      expect.any(String),
    );
  });

  it("ignores a stale pending connection in desktop mode and creates a fresh one on Choose", async () => {
    installDesktopOAuth();
    const runtime = createTestTeamHubRuntime();
    const template = (await runtime.client.listExternalConnections())
      .connections[0]!;
    const pending = {
      ...template,
      connect_expires_at: "2999-01-01T00:00:00Z",
      connect_url: "https://connect.example.test/stale-notion",
      id: "external-connection-notion-pending",
      identity_label: undefined,
      provider: "notion" as const,
      status: "pending" as const,
    };
    const fresh = {
      ...pending,
      id: "external-connection-notion-fresh",
      connect_url: "https://connect.example.test/fresh-notion",
    };
    vi.spyOn(runtime.client, "listExternalConnections").mockResolvedValue({
      connections: [pending],
    });
    const getConnection = vi.spyOn(runtime.client, "getExternalConnection");
    const create = vi
      .spyOn(runtime.client, "createExternalConnection")
      .mockResolvedValue(fresh);
    const open = vi.spyOn(window, "open").mockReturnValue(null);

    renderDialog(runtime);

    const dialog = await screen.findByRole("dialog", {
      name: "Add to your profile",
    });
    const chooseButton = await within(dialog).findByRole("button", {
      name: "Choose Notion",
    });
    expect(
      within(dialog).queryByRole("button", {
        name: "Continue Notion authorization",
      }),
    ).toBeNull();
    expect(getConnection).not.toHaveBeenCalled();

    fireEvent.click(chooseButton);
    await waitFor(() => expect(create).toHaveBeenCalledWith("notion"));
    expect(open).toHaveBeenCalledWith(
      "https://connect.example.test/fresh-notion",
      "linger_composio_oauth",
      expect.any(String),
    );
  });

  it("starts a fresh connection on startWith in desktop mode even when a pending connection exists", async () => {
    installDesktopOAuth();
    const runtime = createTestTeamHubRuntime();
    const template = (await runtime.client.listExternalConnections())
      .connections[0]!;
    const pending = {
      ...template,
      connect_expires_at: "2999-01-01T00:00:00Z",
      connect_url: "https://connect.example.test/stale-gmail",
      id: "external-connection-gmail-pending",
      identity_label: undefined,
      provider: "gmail" as const,
      status: "pending" as const,
    };
    const fresh = {
      ...pending,
      id: "external-connection-gmail-fresh",
      connect_url: "https://connect.example.test/fresh-gmail",
    };
    vi.spyOn(runtime.client, "listExternalConnections").mockResolvedValue({
      connections: [pending],
    });
    const create = vi
      .spyOn(runtime.client, "createExternalConnection")
      .mockResolvedValue(fresh);
    const open = vi.spyOn(window, "open").mockReturnValue(null);

    renderDialog(runtime, { startWith: "gmail" });

    await waitFor(() => expect(create).toHaveBeenCalledWith("gmail"));
    expect(open).toHaveBeenCalledWith(
      "https://connect.example.test/fresh-gmail",
      "linger_composio_oauth",
      expect.any(String),
    );
  });

  it("renders bundled SVG marks for built-in connectors and passes appKey for remote monochrome logos", async () => {
    const runtime = createTestTeamHubRuntime();
    const catalog = await runtime.client.listExternalApps();
    vi.spyOn(runtime.client, "listExternalApps").mockResolvedValue({
      ...catalog,
      apps: catalog.apps.map((app) =>
        app.key === "github"
          ? { ...app, logo_url: "https://cdn.example.test/opaque-icon-1" }
          : app.key === "gmail"
            ? { ...app, logo_url: "https://cdn.example.test/opaque-icon-2" }
            : app,
      ),
    });

    renderDialog(runtime);

    const dialog = await screen.findByRole("dialog", {
      name: "Add to your profile",
    });
    const githubButton = await within(dialog).findByRole("button", {
      name: "Choose GitHub",
    });
    const githubLogo = githubButton.parentElement?.querySelector(
      '[data-builtin-logo="github"]',
    );
    expect(githubLogo).toBeTruthy();
    expect(githubLogo?.querySelector("svg path")).toHaveAttribute(
      "fill",
      "currentColor",
    );

    const gmailButton = within(dialog).getByRole("button", {
      name: "Add Gmail",
    });
    expect(
      gmailButton.parentElement?.querySelector('[data-builtin-logo="gmail"]'),
    ).toBeTruthy();
  });

  it("renders valid connections and apps when the lists contain null entries", async () => {
    const runtime = createTestTeamHubRuntime();
    const listed = await runtime.client.listExternalConnections();
    const valid = listed.connections[0]!;
    vi.spyOn(runtime.client, "listExternalConnections").mockResolvedValue({
      connections: [null as never, valid],
    });
    const apps = await runtime.client.listExternalApps();
    const validApp =
      apps.apps.find((app) => app.key === "notion") ?? apps.apps[0]!;
    vi.spyOn(runtime.client, "listExternalApps").mockResolvedValue({
      ...apps,
      apps: [
        null as never,
        { key: "x", capabilities: null } as never,
        validApp,
      ],
    });

    renderDialog(runtime);

    const dialog = await screen.findByRole("dialog", {
      name: "Add to your profile",
    });
    expect(
      await within(dialog).findByText(validApp.display_name),
    ).toBeVisible();
    expect(within(dialog).queryByText("broken")).toBeNull();
  });

  it("renders valid entries when connections and apps are not arrays or contain nested arrays", async () => {
    const runtime = createTestTeamHubRuntime();
    const listed = await runtime.client.listExternalConnections();
    const valid = listed.connections[0]!;
    vi.spyOn(runtime.client, "listExternalConnections").mockResolvedValue({
      connections: {} as never,
    });
    const apps = await runtime.client.listExternalApps();
    const validApp =
      apps.apps.find((app) => app.key === "notion") ?? apps.apps[0]!;
    vi.spyOn(runtime.client, "listExternalApps")
      .mockResolvedValueOnce({ ...apps, apps: "bad" as never })
      .mockResolvedValue({
        ...apps,
        apps: [[] as never, validApp],
      });

    const { unmount } = renderDialog(runtime);
    const dialog = await screen.findByRole("dialog", {
      name: "Add to your profile",
    });
    expect(
      await within(dialog).findByText(
        "Profile apps are unavailable right now.",
      ),
    ).toBeVisible();
    unmount();

    vi.spyOn(runtime.client, "listExternalConnections").mockResolvedValue({
      connections: [[] as never, valid],
    });
    renderDialog(runtime);
    const recovered = await screen.findByRole("dialog", {
      name: "Add to your profile",
    });
    expect(
      await within(recovered).findByText(validApp.display_name),
    ).toBeVisible();
  });

  it("blocks same-tick double-click on Connect, handles 200 OK null without leaking TypeError, and allows retry", async () => {
    const runtime = createTestTeamHubRuntime();
    vi.spyOn(runtime.client, "listExternalConnections").mockResolvedValue({
      connections: [],
    });
    let resolveFirst!: (value: never) => void;
    const firstPromise = new Promise<never>((resolve) => {
      resolveFirst = resolve;
    });
    const validFresh = {
      connect_expires_at: "2999-01-01T00:00:00Z",
      connect_url: "https://connect.example.test/gmail-retry",
      created_at: "2026-12-01T00:00:00Z",
      id: "conn-gmail-retry",
      provider: "gmail" as const,
      revision: 1,
      status: "pending" as const,
      updated_at: "2026-12-01T00:00:00Z",
    };
    const create = vi
      .spyOn(runtime.client, "createExternalConnection")
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce(validFresh as never);
    const open = vi.spyOn(window, "open").mockReturnValue({
      close: vi.fn(),
      opener: window,
    } as unknown as Window);

    renderDialog(runtime);
    const dialog = await screen.findByRole("dialog", {
      name: "Add to your profile",
    });
    const addGmail = await within(dialog).findByRole("button", {
      name: "Add Gmail",
    });

    // Same-tick double-click must issue strictly one POST.
    fireEvent.click(addGmail);
    fireEvent.click(addGmail);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));

    // Resolve with 200 OK null -> localized fallback alert, zero raw TypeError.
    resolveFirst(null as never);
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("Connection could not be started.");
    expect(alert.textContent).not.toMatch(/TypeError|Cannot read properties/i);
    expect(create).toHaveBeenCalledTimes(1);

    // Lock must be released so retrying works cleanly.
    await waitFor(() => expect(addGmail).toBeEnabled());
    fireEvent.click(addGmail);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        "https://connect.example.test/gmail-retry",
        "linger_composio_oauth",
        expect.any(String),
      ),
    );
  });

  it("rejects malformed connect_url payloads and sanitizes native JS runtime errors while keeping domain errors", async () => {
    const runtime = createTestTeamHubRuntime();
    vi.spyOn(runtime.client, "listExternalConnections").mockResolvedValue({
      connections: [],
    });
    const create = vi
      .spyOn(runtime.client, "createExternalConnection")
      .mockResolvedValueOnce({ id: "conn-1", connect_url: 12345 } as never)
      .mockRejectedValueOnce(
        new TypeError("Cannot read properties of undefined (reading 'url')"),
      )
      .mockRejectedValueOnce(new Error("Workspace OAuth quota reached."));

    renderDialog(runtime);
    const dialog = await screen.findByRole("dialog", {
      name: "Add to your profile",
    });
    const addGmail = await within(dialog).findByRole("button", {
      name: "Add Gmail",
    });

    fireEvent.click(addGmail);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Connection could not be started.",
    );

    await waitFor(() => expect(addGmail).toBeEnabled());
    fireEvent.click(addGmail);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Connection could not be started.",
    );
    expect(within(dialog).getByRole("alert").textContent).not.toMatch(
      /TypeError|Cannot read properties/i,
    );

    await waitFor(() => expect(addGmail).toBeEnabled());
    fireEvent.click(addGmail);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(3));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Workspace OAuth quota reached.",
    );
  });

  it("blocks same-tick double-click on generateManualSources and onGenerate, releasing lock on error", async () => {
    const runtime = createTestTeamHubRuntime();
    let rejectFirst!: (reason: unknown) => void;
    const firstGen = new Promise<never>((_res, rej) => {
      rejectFirst = rej;
    });
    const generated = {
      created_at: "2026-12-01T00:00:00Z",
      decision_status: "pending" as const,
      id: "gen-1",
      prompt_version: "v1",
      sources: [],
      status: "queued" as const,
      tenant_id: "tenant_one",
      updated_at: "2026-12-01T00:00:00Z",
    };
    const generateSpy = vi
      .spyOn(runtime.client, "createPersonalProfileGeneration")
      .mockReturnValueOnce(firstGen)
      .mockResolvedValueOnce(generated);

    renderDialog(runtime);
    const dialog = await screen.findByRole("dialog", {
      name: "Add to your profile",
    });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Another AI" }));
    fireEvent.change(within(dialog).getByLabelText("AI summary"), {
      target: { value: "Systems engineer summary." },
    });
    const addBtn = within(dialog).getByRole("button", { name: "Add" });
    fireEvent.click(addBtn);
    fireEvent.click(addBtn);
    await waitFor(() => expect(generateSpy).toHaveBeenCalledTimes(1));

    rejectFirst(
      new TypeError("Cannot read properties of null (reading 'sources')"),
    );
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("Connection action failed.");
    expect(alert.textContent).not.toMatch(/TypeError|Cannot read properties/i);
    expect(generateSpy).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(addBtn).toBeEnabled());
    fireEvent.click(addBtn);
    await waitFor(() => expect(generateSpy).toHaveBeenCalledTimes(2));
  });

  it("blocks same-tick double-click on AccountMoreSelectionStep onGenerate", async () => {
    const runtime = createTestTeamHubRuntime();
    const template = (await runtime.client.listExternalConnections())
      .connections[0]!;
    vi.spyOn(runtime.client, "listExternalConnections").mockResolvedValue({
      connections: [
        {
          ...template,
          id: "conn-notion-active",
          identity_label: "Workspace",
          provider: "notion",
          status: "active",
        },
      ],
    });
    vi.spyOn(runtime.client, "listNotionResources").mockResolvedValue({
      resources: [{ id: "page-1", kind: "notion_page", title: "Roadmap" }],
    });
    let resolveGen!: (value: never) => void;
    const generateSpy = vi
      .spyOn(runtime.client, "createPersonalProfileGeneration")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveGen = resolve;
          }),
      );

    renderDialog(runtime);
    const dialog = await screen.findByRole("dialog", {
      name: "Add to your profile",
    });
    fireEvent.click(
      await within(dialog).findByRole("button", { name: "Choose Notion" }),
    );
    fireEvent.click(
      await within(dialog).findByRole("checkbox", { name: "Roadmap" }),
    );
    const submitBtn = within(dialog).getByRole("button", {
      name: "Add 1 Notion item",
    });
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    await waitFor(() => expect(generateSpy).toHaveBeenCalledTimes(1));

    resolveGen({
      created_at: "2026-12-01T00:00:00Z",
      decision_status: "pending",
      id: "gen-notion-1",
      prompt_version: "v1",
      sources: [],
      status: "queued",
      tenant_id: "tenant_one",
      updated_at: "2026-12-01T00:00:00Z",
    } as never);
    await waitFor(() => expect(generateSpy).toHaveBeenCalledTimes(1));
  });

  it("renders cleanly without crashing when logo_url is numeric and identity_label is an object", async () => {
    const runtime = createTestTeamHubRuntime();
    const catalog = await runtime.client.listExternalApps();
    const template = (await runtime.client.listExternalConnections())
      .connections[0]!;
    vi.spyOn(runtime.client, "listExternalApps").mockResolvedValue({
      ...catalog,
      apps: catalog.apps.map((app) =>
        app.key === "notion"
          ? { ...app, logo_url: 123 as unknown as string }
          : app.key === "gmail"
            ? { ...app, logo_url: { bad: true } as unknown as string }
            : app,
      ),
    });
    vi.spyOn(runtime.client, "listExternalConnections").mockResolvedValue({
      connections: [
        {
          ...template,
          id: "conn-notion-malformed",
          identity_label: { bad: true } as unknown as string,
          provider: "notion",
          status: "active",
        },
        {
          ...template,
          id: "conn-notion-failed",
          identity_label: 999 as unknown as string,
          provider: "notion",
          status: "failed",
        },
      ],
    });
    vi.spyOn(runtime.client, "listNotionResources").mockResolvedValue(
      {} as never,
    );

    renderDialog(runtime);
    const dialog = await screen.findByRole("dialog", {
      name: "Add to your profile",
    });
    expect(await within(dialog).findByText("Notion")).toBeVisible();
    expect(within(dialog).getByText("Connected: account")).toBeVisible();

    // Enter Notion selection step with malformed identity_label and 200 OK {} resources response.
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Choose Notion" }),
    );
    expect(await within(dialog).findByText("Connected account")).toBeVisible();
    expect(
      await within(dialog).findByText(
        "Share pages or databases with the Notion integration first.",
      ),
    ).toBeVisible();
  });
});

function installDesktopOAuth() {
  (
    window as {
      lingerDesktop?: {
        connectorOAuth?: {
          prepare: () => Promise<string>;
          onReturn: () => () => void;
        };
      };
    }
  ).lingerDesktop = {
    connectorOAuth: {
      prepare: vi
        .fn()
        .mockResolvedValue(
          "http://127.0.0.1:43210/oauth/connector/" + "d".repeat(48),
        ),
      onReturn: vi.fn(() => () => {}),
    },
  };
}

function renderDialog(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  { startWith }: { startWith?: string } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AccountMoreDialog
            client={runtime.client}
            onClose={vi.fn()}
            startWith={startWith}
            tenantId="tenant_one"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}
