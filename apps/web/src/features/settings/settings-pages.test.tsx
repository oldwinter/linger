import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  createMemoryRouter,
  RouterProvider,
  useLocation,
  useNavigate,
} from "react-router";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { ledgerKey } from "@/features/commitments/ledger";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  secondarySidebarCollapsedKey,
  writeSecondarySidebarCollapsed,
} from "@/components/ui/use-sidebar-width";
import {
  InterfaceContext,
  type useInterfaceMode,
} from "@/features/rooms/interface-mode/workspace-context";
import { VoiceSettingsPage } from "@/features/voice-settings/voice-settings-page";

import { DisconnectAccountDialog } from "./account-disconnect-dialogs";
import { AccountSettingsPage } from "./account-settings-page";
import { ServicesSettingsPage } from "./services-settings-page";
import { SettingsLayout } from "./settings-page";
import { ShortcutsSettingsPage } from "./shortcuts-settings-page";

// The dialog imports its sections lazily, so pay that cost before the first
// assertion instead of racing a dynamic import inside a findBy timeout.
beforeAll(async () => {
  await Promise.all([
    import("./account-settings-page"),
    import("@/features/local-computer/computers-page"),
  ]);
});

beforeEach(() => {
  const values = new Map<string, string>();
  defineGlobalProperty(window, "localStorage", {
    configurable: true,
    value: {
      clear: () => values.clear(),
      getItem: (key: string) => values.get(key) ?? null,
      key: (index: number) => [...values.keys()][index] ?? null,
      get length() {
        return values.size;
      },
      removeItem: (key: string) => values.delete(key),
      setItem: (key: string, value: string) => values.set(key, value),
    } satisfies Storage,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function expandGroups(nav: HTMLElement) {
  expect(
    within(nav)
      .getAllByRole("link")
      .map((item) => item.textContent),
  ).toEqual([
    "General",
    "Models",
    "Unified Gateway",
    "System",
    "Privacy Airlock",
    "Shortcuts",
  ]);
  for (const name of [
    "Account & Workspace",
    "Devices",
    "AI & Voice",
    "Data & recovery",
    "Modules, experiments & about",
  ]) {
    const button = within(nav).getByRole("button", { name });
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
  }
}

describe("Settings surfaces", () => {
  it("edits the display name in place on double-click without changing the overview", async () => {
    const runtime = await testRuntime();
    const before = await runtime.client.getPersonalProfile("tenant-northstar");
    const initial = await accountProfile(runtime);
    const saved = { ...initial, name: "Jenny Card", name_user_managed: true };
    const patch = vi.fn(() => saved);
    runtime.server.on("PATCH", "/v0/tenants/{tenantId}/account-profile", patch);
    renderSettings(runtime);
    const nameButton = await screen.findByRole("button", {
      name: initial.name,
    });
    // A single click never opens the field.
    fireEvent.click(nameButton, { detail: 1 });
    expect(screen.queryByRole("textbox", { name: "Display name" })).toBeNull();

    // An empty name saves nothing.
    fireEvent.doubleClick(nameButton);
    const emptied = screen.getByRole("textbox", { name: "Display name" });
    fireEvent.change(emptied, { target: { value: "   " } });
    fireEvent.blur(emptied);
    expect(patch).not.toHaveBeenCalled();

    fireEvent.doubleClick(
      await screen.findByRole("button", { name: initial.name }),
    );
    const nameField = screen.getByRole("textbox", { name: "Display name" });
    fireEvent.change(nameField, { target: { value: "Jenny Card" } });
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/account-profile",
      () => saved,
    );
    fireEvent.keyDown(nameField, { key: "Enter" });
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { name: "Jenny Card" },
          params: { tenantId: "tenant-northstar" },
        }),
      ),
    );
    expect(
      await screen.findByRole("heading", { level: 2, name: "Jenny Card" }),
    ).toBeVisible();
    expect(await runtime.client.getPersonalProfile("tenant-northstar")).toEqual(
      before,
    );
  });

  it("switches Settings sections through their own addresses and supports browser Back", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime, "/t/tenant-northstar/settings/voice");

    expect(
      await screen.findByRole("heading", { level: 1, name: "Voice" }),
    ).toBeVisible();
    expect(screen.getByRole("main")).toBeVisible();

    fireEvent.click(
      within(
        await screen.findByRole("navigation", { name: "Settings sections" }),
      ).getByRole("link", { name: "General" }),
    );

    expect(
      await screen.findByRole("button", { name: "Change password" }),
    ).toBeVisible();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(
      screen.getByRole("heading", { level: 1, name: "General" }),
    ).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/settings/general",
    );
    expect(screen.getByRole("link", { name: "General" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    fireEvent.click(screen.getByRole("button", { name: "Browser back" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Voice" }),
    ).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/settings/voice",
    );
  });

  it("opens Shortcuts from Settings navigation", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    fireEvent.click(
      within(
        await screen.findByRole("navigation", { name: "Settings sections" }),
      ).getByRole("link", { name: "Shortcuts" }),
    );

    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "Shortcuts",
      }),
    ).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/settings/shortcuts",
    );
  });

  it.each([
    ["en", "Find settings", "Search"],
    ["zh-CN", zhCN.settings.search, zhCN.common.search],
  ] as const)(
    "uses a compact settings search prompt without shortening its accessible name in %s",
    async (language, label, prompt) => {
      const matchMedia = window.matchMedia.bind(window);
      vi.stubGlobal("matchMedia", (query: string) => ({
        ...matchMedia(query),
        matches: query === "(width < 48rem)",
      }));
      await setLanguage(language);
      try {
        renderSettings(await testRuntime());
        const box = await screen.findByRole("searchbox", { name: label });
        expect(box).toHaveAttribute("placeholder", prompt);
      } finally {
        resetLanguageForTest();
      }
    },
  );

  it("keeps a keyboard search selection focused after the result list unmounts", async () => {
    renderSettings(await testRuntime());
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    const box = screen.getByRole("searchbox", { name: "Find settings" });
    expect(box).toHaveAttribute("placeholder", "Find settings");
    for (const [query, target] of [
      ["Voice", "Voice"],
      ["Network activity", "System"],
    ] as const) {
      fireEvent.change(box, { target: { value: query } });
      const result = within(nav).getByRole("link", { name: query });
      result.focus();
      fireEvent.click(result, { detail: 0 });
      await waitFor(() => expect(box).toHaveValue(""));
      const active = within(nav).getByRole("link", { name: target });
      expect(active).toHaveAttribute("aria-current", "page");
      expect(active).toHaveFocus();
    }
    fireEvent.click(screen.getByRole("button", { name: "Browser back" }));
    await waitFor(() =>
      expect(within(nav).getByRole("link", { name: "Voice" })).toHaveAttribute(
        "aria-current",
        "page",
      ),
    );
    expect(
      within(nav).getByRole("button", { name: "AI & Voice" }),
    ).toHaveAttribute("aria-expanded", "true");
  });

  it("searches collapsed sections, clears on Escape and follows the route through Back", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    const box = screen.getByRole("searchbox", { name: "Find settings" });
    fireEvent.change(box, { target: { value: "network activity" } });
    const network = within(nav).getByRole("link", { name: "Network activity" });
    expect(network).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/system?tab=network",
    );
    fireEvent.keyDown(network, { key: "Escape" });
    expect(box).toHaveFocus();
    expect(box).toHaveValue("");
    expect(within(nav).queryByRole("link", { name: "Voice" })).toBeNull();
    const group = within(nav).getByRole("button", { name: "AI & Voice" });
    fireEvent.click(group);
    fireEvent.keyDown(within(nav).getByRole("link", { name: "Voice" }), {
      key: "Escape",
    });
    expect(group).toHaveFocus();
    expect(group).toHaveAttribute("aria-expanded", "false");
    fireEvent.change(box, { target: { value: "voice" } });
    fireEvent.click(within(nav).getByRole("link", { name: "Voice" }));
    expect(
      await screen.findByRole("heading", { name: "Voice", level: 1 }),
    ).toBeVisible();
    expect(box).toHaveValue("");
    expect(
      within(nav).getByRole("button", { name: "AI & Voice" }),
    ).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "Browser back" }));
    await waitFor(() =>
      expect(
        within(nav).getByRole("link", { name: "General" }),
      ).toHaveAttribute("aria-current", "page"),
    );
    expect(within(nav).queryByRole("link", { name: "Voice" })).toBeNull();
  });

  it("ignores IME Process Escape (keyCode 229) without clearing the settings filter, then clears on plain Escape", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    const box = screen.getByRole("searchbox", { name: "Find settings" });
    fireEvent.change(box, { target: { value: "network activity" } });
    const network = within(nav).getByRole("link", { name: "Network activity" });

    // macOS WebKit/Chrome IME Process key events report isComposing: false with keyCode: 229.
    fireEvent.keyDown(box, {
      key: "Escape",
      isComposing: false,
      keyCode: 229,
    });
    expect(box).toHaveValue("network activity");

    fireEvent.keyDown(network, {
      key: "Escape",
      isComposing: false,
      keyCode: 229,
    });
    expect(box).toHaveValue("network activity");

    // Plain Escape outside IME composition clears the filter cleanly.
    fireEvent.keyDown(box, {
      key: "Escape",
      isComposing: false,
      keyCode: 27,
    });
    expect(box).toHaveValue("");
  });

  it("presents General with the profile card and preferences under the grouped v4 sidebar", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    expect(
      await screen.findByRole("heading", { level: 1, name: "General" }),
    ).toBeVisible();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByText("Settings")).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const settingsNav = screen.getByRole("complementary", {
      name: "Settings navigation",
    });
    expect(
      within(settingsNav).getByText("Account & Workspace"),
    ).toBeInTheDocument();
    expect(within(settingsNav).getByText("Devices")).toBeInTheDocument();
    expect(within(settingsNav).getByText("AI & Voice")).toBeInTheDocument();
    expandGroups(settingsNav);
    expect(
      within(settingsNav)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual([
      "/t/tenant-northstar/settings/general",
      "/t/tenant-northstar/settings/models",
      "/t/tenant-northstar/settings/gateway",
      "/t/tenant-northstar/settings/system",
      "/t/tenant-northstar/settings/privacy-router",
      "/t/tenant-northstar/settings/shortcuts",
      "/t/tenant-northstar/settings/my-rules",
      "/t/tenant-northstar/settings/skills",
      "/t/tenant-northstar/settings/team-bots",
      "/t/tenant-northstar/settings/computers",
      "/t/tenant-northstar/settings/phones",
      "/t/tenant-northstar/settings/channels",
      "/t/tenant-northstar/settings/companion",
      "/t/tenant-northstar/settings/trust-network",
      "/t/tenant-northstar/settings/system-models",
      "/t/tenant-northstar/settings/voice",
      "/t/tenant-northstar/settings/knowledge-vaults",
      "/t/tenant-northstar/settings/data",
      "/t/tenant-northstar/settings/recovery",
      "/t/tenant-northstar/settings/modules",
      "/t/tenant-northstar/settings/labs",
      "/t/tenant-northstar/settings/about",
    ]);
    expect(
      within(settingsNav).queryByRole("link", { name: "Language" }),
    ).toBeNull();
    expect(
      within(settingsNav).queryByRole("button", { name: "Save diagnostics" }),
    ).toBeNull();
    expect(
      screen.getByRole("heading", { level: 1, name: "General" }),
    ).toBeVisible();
    const profile = await accountProfile(runtime);
    expect(
      await screen.findByRole("heading", { level: 2, name: profile.name }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: profile.name }),
    ).toHaveAccessibleDescription("Edit name");
    expect(screen.getByRole("button", { name: "Change cover" })).toBeVisible();
    expect(
      screen.getAllByRole("button", { name: "Upload profile photo" }),
    ).toHaveLength(1);
    expect(screen.getByText("jenny@northstar.example")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Copy sign-in account" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Change account" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Change password" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "Preferences" }),
    ).toBeVisible();
    expect(
      screen.getByRole("combobox", { name: "Interface language" }),
    ).toBeVisible();
    expect(screen.queryByText("Composio")).toBeNull();
    expect(screen.queryByLabelText("Bio")).toBeNull();
    expect(screen.queryByLabelText("Organization")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Insights" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Log out" }),
    ).not.toBeInTheDocument();
  });

  it("guards Enter during IME composition while editing the name inline", async () => {
    const runtime = await testRuntime();
    const initial = {
      ...(await accountProfile(runtime)),
      email: "admin@gmail.com",
      name: "owner",
      name_user_managed: false,
    };
    const saved = {
      ...initial,
      name: "Alex Chen",
      name_user_managed: true,
    };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/account-profile",
      () => initial,
    );
    const patch = vi.fn(() => saved);
    runtime.server.on("PATCH", "/v0/tenants/{tenantId}/account-profile", patch);
    renderSettings(runtime);

    fireEvent.doubleClick(await screen.findByRole("button", { name: "owner" }));
    const nameField = screen.getByRole("textbox", { name: "Display name" });
    fireEvent.change(nameField, { target: { value: "Alex Chen" } });

    // Enter during IME composition must not save.
    fireEvent.keyDown(nameField, { isComposing: true, key: "Enter" });
    expect(patch).not.toHaveBeenCalled();

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/account-profile",
      () => saved,
    );
    fireEvent.keyDown(nameField, { key: "Enter" });
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { name: "Alex Chen" },
        }),
      ),
    );
    expect(
      await screen.findByRole("heading", { level: 2, name: "Alex Chen" }),
    ).toBeVisible();
  });

  it("submits a valid password change from Account settings", async () => {
    const runtime = await testRuntime();
    const change = vi.fn(() => undefined);
    runtime.server.on("POST", "/v0/account/password", change);
    renderSettings(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Change password" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Change password" });
    const submit = within(dialog).getByRole("button", {
      name: "Change password",
    });
    expect(submit).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText("Current password"), {
      target: { value: "linger-v0" },
    });
    fireEvent.change(within(dialog).getByLabelText("New password"), {
      target: { value: "linger-v1" },
    });
    fireEvent.change(within(dialog).getByLabelText("Confirm new password"), {
      target: { value: "different-password" },
    });
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Passwords do not match.",
    );
    expect(submit).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText("Confirm new password"), {
      target: { value: "linger-v1" },
    });
    fireEvent.click(submit);

    expect(await screen.findByText("Password changed")).toBeVisible();
    // Status banner renders directly beneath the password card, above Preferences.
    const status = screen.getByText("Password changed");
    const preferencesHeading = screen.getByRole("heading", {
      level: 2,
      name: "Preferences",
    });
    expect(
      Boolean(
        status.compareDocumentPosition(preferencesHeading) &
        Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    expect(change).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { current_password: "linger-v0", new_password: "linger-v1" },
      }),
    );
    expect(
      screen.queryByRole("dialog", { name: "Change password" }),
    ).not.toBeInTheDocument();
  });

  it("shows the desktop notification state inside Preferences on the Account page", async () => {
    vi.stubGlobal("Notification", { permission: "denied" });
    const runtime = await testRuntime();
    renderSettings(runtime);

    const preferences = await screen.findByRole("region", {
      name: "Preferences",
    });
    expect(
      within(preferences).getByText("Desktop notifications"),
    ).toBeVisible();
    expect(
      within(preferences).getByText(/Allow notifications for this site/u),
    ).toBeVisible();
  });

  it("blocks closing DisconnectAccountDialog while disconnect is pending", async () => {
    const runtime = await testRuntime();
    const existing = (await runtime.client.listExternalConnections())
      .connections[0]!;
    let resolveDisconnect!: (value: typeof existing) => void;
    vi.spyOn(runtime.client, "disconnectExternalConnection").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDisconnect = resolve;
        }),
    );
    const onClose = vi.fn();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <DisconnectAccountDialog
          client={runtime.client}
          connection={existing}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole("dialog", { name: "Disconnect account?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));

    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "Cancel" }),
      ).toBeDisabled(),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    fireEvent(dialog, new Event("cancel", { bubbles: true, cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveDisconnect({ ...existing, status: "disconnecting" });
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("uses a single-row horizontally scrollable strip on narrow screens so tabs do not stack into a chip wall", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(nav).toHaveClass("flex-nowrap", "overflow-x-auto");
    expect(nav).not.toHaveClass("flex-wrap");

    expandGroups(nav);
    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/t/tenant-northstar/settings/general",
      "/t/tenant-northstar/settings/models",
      "/t/tenant-northstar/settings/gateway",
      "/t/tenant-northstar/settings/system",
      "/t/tenant-northstar/settings/privacy-router",
      "/t/tenant-northstar/settings/shortcuts",
      "/t/tenant-northstar/settings/my-rules",
      "/t/tenant-northstar/settings/skills",
      "/t/tenant-northstar/settings/team-bots",
      "/t/tenant-northstar/settings/computers",
      "/t/tenant-northstar/settings/phones",
      "/t/tenant-northstar/settings/channels",
      "/t/tenant-northstar/settings/companion",
      "/t/tenant-northstar/settings/trust-network",
      "/t/tenant-northstar/settings/system-models",
      "/t/tenant-northstar/settings/voice",
      "/t/tenant-northstar/settings/knowledge-vaults",
      "/t/tenant-northstar/settings/data",
      "/t/tenant-northstar/settings/recovery",
      "/t/tenant-northstar/settings/modules",
      "/t/tenant-northstar/settings/labs",
      "/t/tenant-northstar/settings/about",
    ]);
    for (const link of links) {
      expect(link).toHaveClass("shrink-0", "whitespace-nowrap");
    }
  });

  it("renders mobile Settings navigation as a single-row horizontal scroll strip and scrolls the active link into view", async () => {
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    try {
      const runtime = await testRuntime();
      renderSettings(runtime, "/t/tenant-northstar/settings/voice");

      const aside = await screen.findByRole("complementary", {
        name: "Settings navigation",
      });
      expect(aside).toHaveClass(
        "flex-row",
        "items-center",
        "border-b",
        "bg-app-surface",
        "md:w-(--sidebar-width)",
        "md:flex-col",
        "md:items-stretch",
        "md:border-r",
        "md:border-b-0",
      );

      const nav = within(aside).getByRole("navigation", {
        name: "Settings sections",
      });
      expect(nav).toHaveClass(
        "min-w-0",
        "flex-nowrap",
        "overflow-x-auto",
        "scroll-px-6",
        "pb-1",
        "md:flex-col",
        "md:overflow-x-visible",
        "md:overflow-y-auto",
        "md:scroll-px-0",
        "md:scroll-pb-6",
        "md:pb-4",
      );
      expect(nav).not.toHaveClass("flex-wrap");

      const activeLink = within(nav).getByRole("link", { name: "Voice" });
      expect(activeLink).toHaveAttribute("aria-current", "page");
      expect(scrollIntoView).toHaveBeenCalledWith({
        block: "nearest",
        inline: "nearest",
      });

      // Horizontal overflow updates edge fade masks smoothly across start, middle, and end scroll positions.
      let scrollLeftValue = 0;
      Object.defineProperty(nav, "clientWidth", {
        configurable: true,
        get: () => 280,
      });
      Object.defineProperty(nav, "scrollWidth", {
        configurable: true,
        get: () => 760,
      });
      Object.defineProperty(nav, "scrollLeft", {
        configurable: true,
        get: () => scrollLeftValue,
        set: (value: number) => {
          scrollLeftValue = value;
        },
      });

      fireEvent.scroll(nav);
      expect(nav).toHaveAttribute("data-scroll-fade", "right");
      expect(nav.className).toContain("max-md:[mask-image:");

      scrollLeftValue = 200;
      fireEvent.scroll(nav);
      expect(nav).toHaveAttribute("data-scroll-fade", "both");
      expect(nav.className).toContain("max-md:[mask-image:");

      scrollLeftValue = 480;
      fireEvent.scroll(nav);
      expect(nav).toHaveAttribute("data-scroll-fade", "left");
      expect(nav.className).toContain("max-md:[mask-image:");
    } finally {
      scrollIntoView.mockRestore();
    }
  });

  it("renders Account credential rows through SettingRow with responsive stacking", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    const emailText = await screen.findByText("jenny@northstar.example");
    const changeAccountButton = screen.getByRole("button", {
      name: "Change account",
    });
    const signInRow = changeAccountButton.closest<HTMLElement>("div.flex-col");
    expect(signInRow).not.toBeNull();
    expect(signInRow).toContainElement(emailText);
    expect(signInRow).toHaveClass(
      "flex-col",
      "sm:flex-row",
      "sm:items-center",
      "sm:justify-between",
    );

    const changePasswordButton = screen.getByRole("button", {
      name: "Change password",
    });
    const passwordRow =
      changePasswordButton.closest<HTMLElement>("div.flex-col");
    expect(passwordRow).not.toBeNull();
    expect(passwordRow).toHaveClass(
      "flex-col",
      "sm:flex-row",
      "sm:items-center",
      "sm:justify-between",
    );
  });
});

describe("Browser preferences", () => {
  const PREFERENCE_KEYS = [
    "last-room.v1:account-a",
    "linger.room-composer-draft:account-a:tenant-a:room-a",
    ledgerKey("account-a", "tenant-a", "actor-a"),
    "room-deck-preferences.v1:account-a",
    "room-mention-snooze.v1:account-a",
    "room-mention-mute.v1:account-a",
    "room-snooze.v1:account-a",
    "room-unread-filter.v1:account-a",
    "primary-navigation.v1:account-a",
    "room-sidebar-organization.v1:account-a",
    "linger:helper-sidebar-grouping:account-a:tenant-a",
    "linger:helper-collapsed-purposes:tenant-a",
    "lingerx.decision-drafts.v1",
    "desktop-notification-pause.v1:account-a",
    "global-search-recent.v2:tenant-a",
    "library-recent-documents.v1:account-a.tenant-a",
    "library-table-templates.v1:account-a:tenant-a",
    "meeting-resume.v1:account-a",
    "meeting-playback-speed.v1:account-a",
    "wiki-recent-pages.v1:account-a.tenant-a",
    "linger:recent-skills:v1:tenant-a",
  ];

  it("lists every registered preference and disables Clear when nothing is stored", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    const section = await screen.findByRole("region", {
      name: "This browser",
    });

    expect(
      within(section)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "Agent tables and results",
      "Last opened room",
      "Handoff brief drafts and review state",
      "Composer drafts",
      "Local commitments and quoted excerpts",
      "Room discovery stage style and audio",
      "Room mention snoozes and mutes",
      "Snoozed Rooms",
      "Room list filter",
      "Left navigation order and visibility",
      "Room list order and sections",
      "Workflow templates",
      "Helper list grouping",
      "Decision drafts",
      "Desktop notification pause",
      "Recent searches",
      "Recently opened documents",
      "Document table templates",
      "Meeting listening positions",
      "Meeting playback speed",
      "Recently opened Wiki pages",
      "Profile review cards",
      "Recently used Skills",
      "Skill test cases for this account",
    ]);
    expect(
      within(section).getByRole("button", { name: "Clear" }),
    ).toBeDisabled();
  });

  it("translates every browser preference label in zh-CN including room discovery stage preferences", async () => {
    await setLanguage("zh-CN");
    try {
      const runtime = await testRuntime();
      renderSettings(runtime);

      const section = await screen.findByRole("region", {
        name: zhCN.accountSettings.thisBrowser,
      });
      const labels = within(section)
        .getAllByRole("listitem")
        .map((item) => item.textContent);

      expect(labels).toContain(zhCN.accountSettings.prefRoomDeckPreferences);
      expect(labels).toContain(zhCN.accountSettings.prefCommitmentLedgers);
      expect(labels).toContain(zhCN.accountSettings.prefSkillCases);
      expect(labels).not.toContain("Room discovery stage style and audio");
    } finally {
      resetLanguageForTest();
    }
  });

  it("clears only the signed-in human's Skill cases after confirmation", async () => {
    const key =
      'linger:skill-rehearsal:v1:["tenant-northstar","actor-jenny","agent","s"]';
    const other = key.replace("actor-jenny", "actor-jenny-2");
    const foreign = key.replace("tenant-northstar", "tenant-elsewhere");
    for (const item of [key, other, foreign])
      localStorage.setItem(item, "corrupt");
    renderSettings(await testRuntime());
    const section = within(
      await screen.findByRole("region", { name: "This browser" }),
    );
    const clear = section.getByRole("button", { name: "Clear" });
    await waitFor(() => expect(clear).toBeEnabled());
    fireEvent.click(clear);
    expect(localStorage.getItem(key)).toBe("corrupt");
    fireEvent.click(section.getByRole("button", { name: "Clear preferences" }));
    expect(await section.findByText("Preferences cleared")).toBeVisible();
    expect(localStorage.getItem(key)).toBeNull();
    expect(localStorage.getItem(other)).toBe("corrupt");
    expect(localStorage.getItem(foreign)).toBe("corrupt");
    expect(section.getByRole("button", { name: "Clear" })).toBeDisabled();
  });

  it("asks before clearing and then removes every stored preference", async () => {
    seedBrowserPreferences();
    const runtime = await testRuntime();
    renderSettings(runtime);

    const section = await screen.findByRole("region", {
      name: "This browser",
    });
    fireEvent.click(within(section).getByRole("button", { name: "Clear" }));

    // The first click only asks; the stored values are still there.
    for (const key of PREFERENCE_KEYS) {
      expect(window.localStorage.getItem(key)).not.toBeNull();
    }
    expect(
      within(section).queryByRole("button", { name: "Clear" }),
    ).not.toBeInTheDocument();

    fireEvent.click(
      within(section).getByRole("button", { name: "Clear preferences" }),
    );

    expect(
      await within(section).findByText("Preferences cleared"),
    ).toBeVisible();
    for (const key of PREFERENCE_KEYS) {
      expect(window.localStorage.getItem(key)).toBeNull();
    }
    expect(window.localStorage.getItem("unrelated")).toBe("keep");
    expect(
      within(section).getByRole("button", { name: "Clear" }),
    ).toBeDisabled();
  });

  it("reports a failure when the browser keeps the stored values", async () => {
    seedBrowserPreferences();
    vi.spyOn(window.localStorage, "removeItem").mockImplementation(
      () => undefined,
    );
    const runtime = await testRuntime();
    renderSettings(runtime);

    const section = await screen.findByRole("region", {
      name: "This browser",
    });
    fireEvent.click(within(section).getByRole("button", { name: "Clear" }));
    fireEvent.click(
      within(section).getByRole("button", { name: "Clear preferences" }),
    );

    expect(await within(section).findByRole("alert")).toHaveTextContent(
      "Preferences could not be cleared",
    );
    expect(
      within(section).getByRole("button", { name: "Clear" }),
    ).toBeEnabled();
  });

  it("groups related settings by purpose without duplicating common links", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    const settingsNav = await screen.findByRole("complementary", {
      name: "Settings navigation",
    });
    expandGroups(settingsNav);
    const accountWorkspace = within(settingsNav).getByText(
      "Account & Workspace",
    ).parentElement!;
    expect(
      within(accountWorkspace)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["My Rules", "Skills", "Team Bots"]);

    const devices = within(settingsNav).getByText("Devices").parentElement!;
    expect(
      within(devices)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual([
      "/t/tenant-northstar/settings/computers",
      "/t/tenant-northstar/settings/phones",
      "/t/tenant-northstar/settings/channels",
      "/t/tenant-northstar/settings/companion",
      "/t/tenant-northstar/settings/trust-network",
    ]);

    const aiAndVoice =
      within(settingsNav).getByText("AI & Voice").parentElement!;
    expect(
      within(aiAndVoice)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Background models", "Voice", "Knowledge Vaults"]);
    expect(
      within(settingsNav).queryByRole("link", { name: "Services" }),
    ).toBeNull();
    expect(
      within(settingsNav).queryByRole("link", { name: "Third party" }),
    ).toBeNull();
  });

  it("supports resizing and collapsing the Settings sidebar in sync with shared secondary sidebar state", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    const aside = await screen.findByRole("complementary", {
      name: "Settings navigation",
    });
    const handle = screen.getByRole("separator", {
      name: "Resize Settings navigation",
    });
    expect(aside.style.getPropertyValue("--sidebar-width")).toBe("240px");
    fireEvent.keyDown(handle, { key: "ArrowRight", shiftKey: true });
    expect(aside.style.getPropertyValue("--sidebar-width")).toBe("272px");
    expect(
      window.localStorage.getItem(
        "linger:chat-navigation-width:tenant-northstar",
      ),
    ).toBe("272");

    // Collapsing via shared state applies md:hidden (keeping mobile nav) and hides the resize handle.
    act(() => {
      writeSecondarySidebarCollapsed("tenant-northstar", "settings", true);
    });
    expect(aside).toHaveClass("md:hidden");
    expect(
      screen.queryByRole("separator", { name: "Resize Settings navigation" }),
    ).toBeNull();
    expect(
      window.localStorage.getItem(
        secondarySidebarCollapsedKey("tenant-northstar", "settings"),
      ),
    ).toBe("1");

    // Cmd+\ toggles back open when standalone (outside RoomShell).
    fireEvent.keyDown(window, { key: "\\", metaKey: true });
    expect(aside).not.toHaveClass("md:hidden");
    expect(
      screen.getByRole("separator", { name: "Resize Settings navigation" }),
    ).toBeInTheDocument();
  });

  it("shows the Services heading above the service API keys list", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime, "/t/tenant-northstar/settings/services");

    expect(
      await screen.findByRole("heading", { level: 1, name: "Third party" }),
    ).toBeVisible();
    const keys = await screen.findByRole("region", { name: "API keys" });
    expect(await within(keys).findByText("Composio")).toBeVisible();
    expect(
      within(keys).queryByRole("heading", { name: "API keys" }),
    ).not.toBeInTheDocument();
  });

  it("scrolls Settings sections in block flow instead of a flex column that shrinks child pages", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    await screen.findByRole("heading", { level: 1, name: "General" });
    const viewport = document.querySelector(".workspace-content-viewport");
    expect(viewport).toHaveClass(
      "min-h-0",
      "min-w-0",
      "flex-1",
      "overflow-y-auto",
    );
    expect(viewport).not.toHaveClass("flex");
    expect(viewport).not.toHaveClass("flex-col");
  });

  function seedBrowserPreferences() {
    for (const key of PREFERENCE_KEYS) {
      window.localStorage.setItem(key, "{}");
    }
    window.localStorage.setItem("unrelated", "keep");
  }

  it("does not render a Save diagnostics button in Settings even in the desktop shell", async () => {
    const save = vi.fn(async () => {});
    Object.assign(window, {
      lingerDesktop: { diagnostics: { save } },
    });
    try {
      const runtime = await testRuntime();
      renderSettings(runtime);

      const settingsNav = await screen.findByRole("complementary", {
        name: "Settings navigation",
      });
      expect(
        within(settingsNav).getByRole("link", { name: "General" }),
      ).toBeVisible();
      expect(
        screen.queryByRole("button", { name: /save diagnostics/i }),
      ).toBeNull();
      expect(save).not.toHaveBeenCalled();
    } finally {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });
});

describe("Account API keys", () => {
  it("keeps Composio on Settings › Services and leaves voice providers in Voice settings", async () => {
    const runtime = await testRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-media-policy",
      () => ({
        voice_available: true,
        voice_media_supported: true,
        live_supported: true,
        soniox_key: { source: "stored", can_save: true },
        xai_key: { source: "environment", can_save: false },
      }),
    );
    renderSettings(runtime, "/t/tenant-northstar/settings/services");

    expect(await screen.findByText("Composio")).toBeVisible();
    await act(async () => undefined);
    expect(screen.queryByText("Soniox")).toBeNull();
    expect(screen.queryByText("xAI")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Soniox key|xAI key/u }),
    ).toBeNull();
    expect(screen.queryByRole("link", { name: "Voice settings" })).toBeNull();
  });

  it("shows an error alert with Retry when Composio key status fails to load", async () => {
    const runtime = await testRuntime();
    let attempts = 0;
    runtime.server.on("GET", "/v0/external-apps", () => {
      attempts += 1;
      if (attempts === 1) {
        return teamHubErrorResponse(503, "SERVICE_UNAVAILABLE");
      }
      return {
        apps: [],
        provider_key: { can_save: true, source: "none" },
      };
    });
    renderSettings(runtime, "/t/tenant-northstar/settings/services");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load Composio key status. Try again.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(
      await screen.findByRole("button", { name: "Add key" }),
    ).toBeVisible();
    expect(screen.queryByText("Not set")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("omits the redundant BYOK redirect card on Settings › General", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime, "/t/tenant-northstar/settings/general");

    expect(
      await screen.findByRole("heading", { level: 1, name: "General" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Model provider API keys (BYOK)" }),
    ).toBeNull();
    expect(
      screen.queryByRole("link", { name: "Open Models settings" }),
    ).toBeNull();
  });

  it("exposes Privacy Airlock directly under AI & Voice without the retired Local AI Lab drawer", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(
      within(nav).getByRole("link", { name: "Privacy Airlock" }),
    ).toBeVisible();
    expect(
      within(nav).queryByRole("button", { name: /Local AI Lab/i }),
    ).toBeNull();
    expect(
      within(nav).queryByRole("link", { name: "Ambient & Recall" }),
    ).toBeNull();
    expect(
      within(nav).queryByRole("link", { name: "Arena & LoRA Forge" }),
    ).toBeNull();
  });

  it("renders strictly one main landmark with no nested main on Voice settings page", async () => {
    const runtime = await testRuntime();

    const voiceView = renderSettings(
      runtime,
      "/t/tenant-northstar/settings/voice",
    );
    expect(
      await screen.findByRole("heading", { level: 1, name: "Voice" }),
    ).toBeVisible();
    const voiceMains = screen.getAllByRole("main");
    expect(voiceMains).toHaveLength(1);
    expect(voiceMains[0]?.querySelector("main")).toBeNull();
    voiceView.unmount();
  });

  it("supports arrow, Home, and End keyboard navigation with roving tabIndex on the Appearance radiogroup", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    const group = await screen.findByRole("radiogroup", { name: "Appearance" });
    const systemRadio = within(group).getByRole("radio", { name: "System" });
    const lightRadio = within(group).getByRole("radio", { name: "Light" });
    const darkRadio = within(group).getByRole("radio", { name: "Dark" });
    const blackRadio = within(group).getByRole("radio", { name: "Black" });

    expect(systemRadio).toHaveAttribute("aria-checked", "true");
    expect(systemRadio).toHaveAttribute("tabindex", "0");
    expect(lightRadio).toHaveAttribute("aria-checked", "false");
    expect(lightRadio).toHaveAttribute("tabindex", "-1");
    expect(darkRadio).toHaveAttribute("aria-checked", "false");
    expect(darkRadio).toHaveAttribute("tabindex", "-1");
    expect(blackRadio).toHaveAttribute("aria-checked", "false");
    expect(blackRadio).toHaveAttribute("tabindex", "-1");

    systemRadio.focus();
    fireEvent.keyDown(systemRadio, { key: "ArrowRight" });
    expect(lightRadio).toHaveAttribute("aria-checked", "true");
    expect(lightRadio).toHaveAttribute("tabindex", "0");
    expect(systemRadio).toHaveAttribute("tabindex", "-1");
    expect(lightRadio).toHaveFocus();

    fireEvent.keyDown(lightRadio, { key: "ArrowDown" });
    expect(darkRadio).toHaveAttribute("aria-checked", "true");
    expect(darkRadio).toHaveAttribute("tabindex", "0");
    expect(darkRadio).toHaveFocus();

    fireEvent.keyDown(darkRadio, { key: "ArrowRight" });
    expect(blackRadio).toHaveAttribute("aria-checked", "true");
    expect(blackRadio).toHaveAttribute("tabindex", "0");
    expect(blackRadio).toHaveFocus();

    fireEvent.keyDown(blackRadio, { key: "ArrowRight" });
    expect(systemRadio).toHaveAttribute("aria-checked", "true");
    expect(systemRadio).toHaveFocus();

    fireEvent.keyDown(systemRadio, { key: "ArrowUp" });
    expect(blackRadio).toHaveAttribute("aria-checked", "true");
    expect(blackRadio).toHaveFocus();

    fireEvent.keyDown(blackRadio, { key: "ArrowLeft" });
    expect(darkRadio).toHaveAttribute("aria-checked", "true");
    expect(darkRadio).toHaveFocus();

    fireEvent.keyDown(darkRadio, { key: "Home" });
    expect(systemRadio).toHaveAttribute("aria-checked", "true");
    expect(systemRadio).toHaveFocus();

    fireEvent.keyDown(systemRadio, { key: "End" });
    expect(blackRadio).toHaveAttribute("aria-checked", "true");
    expect(blackRadio).toHaveFocus();
  });

  it("renders SettingsLayout safely when GET /v0/me/phones returns Go null items (#1214)", async () => {
    const runtime = await testRuntime();
    runtime.server.on("GET", "/v0/me/phones", () => ({
      items: null as unknown as [],
    }));
    renderSettings(runtime, "/t/tenant-northstar/settings/general");

    expect(
      await screen.findByRole("heading", { level: 1, name: "General" }),
    ).toBeVisible();
    const settingsNav = screen.getByRole("complementary", {
      name: "Settings navigation",
    });
    fireEvent.click(
      within(settingsNav).getByRole("button", { name: "Devices" }),
    );
    expect(
      within(settingsNav).getByRole("link", { name: "Phones" }),
    ).toBeVisible();
  });

  it("deduplicates essential nav links and toggles collapse cleanly on non-essential routes in Simple Mode (#1205)", async () => {
    const runtime = await testRuntime();
    const simpleModeValue = {
      ComposerTools: () => null,
      Invitation: () => null,
      busy: false,
      choose: vi.fn(),
      completed: vi.fn(),
      createRoom: vi.fn(),
      direct: true,
      explore: vi.fn(),
      inChat: false,
      invitation: undefined,
      invite: vi.fn(),
      markExplored: vi.fn(),
      openActions: vi.fn(),
      openSearch: vi.fn(),
      openSettings: vi.fn(),
      pending: 0,
      preview: false,
      reason: undefined,
      request: undefined,
      returnToChat: vi.fn(),
      rooms: [],
      setRequest: vi.fn(),
      showExplore: false,
      simple: true,
    } as unknown as NonNullable<ReturnType<typeof useInterfaceMode>>;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const router = createMemoryRouter(
      [
        {
          children: [
            { element: <p>Models page</p>, path: "models" },
            { element: <p>Labs page</p>, path: "labs" },
          ],
          element: <SettingsLayout />,
          path: "/t/:tenantId/settings",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/settings/labs"] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext value={simpleModeValue}>
            <RouterProvider router={router} />
          </InterfaceContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Labs page")).toBeVisible();
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    const toggle = screen.getByTestId("simple-settings-toggle-expert");

    // Non-essential route starts expanded with zero duplicate essential hrefs.
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const expandedLinks = within(nav).getAllByRole("link");
    const expandedHrefs = expandedLinks.map((link) =>
      link.getAttribute("href"),
    );
    expect(new Set(expandedHrefs).size).toBe(expandedHrefs.length);
    for (const seg of ["models", "shortcuts", "phones", "general"]) {
      expect(
        expandedHrefs.filter(
          (href) => href === `/t/tenant-northstar/settings/${seg}`,
        ),
      ).toHaveLength(1);
    }

    // Clicking the collapse toggle on /settings/labs actually collapses the nav
    // instead of staying a no-op, while keeping the active Labs link visible.
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const collapsedLinks = within(nav).getAllByRole("link");
    expect(collapsedLinks.length).toBeLessThan(expandedLinks.length);
    expect(
      within(nav).getByRole("link", { name: "Experimental features" }),
    ).toBeVisible();
    expect(within(nav).queryByRole("link", { name: "About" })).toBeNull();

    // Clicking again re-expands all non-essential expert links without duplicates.
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(nav).getByRole("link", { name: "About" })).toBeVisible();
    const reExpandedHrefs = within(nav)
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    expect(new Set(reExpandedHrefs).size).toBe(reExpandedHrefs.length);
  });

  it("blocks same-tick double-clicks on DisconnectAccountDialog (#1468)", async () => {
    const runtime = await testRuntime();
    const existing = (await runtime.client.listExternalConnections())
      .connections[0]!;
    let resolveDisconnect!: (value: typeof existing) => void;
    const disconnectSpy = vi
      .spyOn(runtime.client, "disconnectExternalConnection")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveDisconnect = resolve;
          }),
      );

    const onClose = vi.fn();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <DisconnectAccountDialog
          client={runtime.client}
          connection={existing}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole("dialog", { name: "Disconnect account?" });
    const confirmBtn = within(dialog).getByRole("button", {
      name: "Disconnect",
    });
    confirmBtn.click();
    confirmBtn.click();
    await waitFor(() => expect(disconnectSpy).toHaveBeenCalledTimes(1));

    await act(async () => {
      resolveDisconnect({ ...existing, status: "disconnecting" });
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });

  it("resets SettingsLayout content viewport scrollTop when switching between settings subpages in the same group (#1387)", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime, "/t/tenant-northstar/settings/models");

    const viewport = await screen.findByTestId("settings-content-viewport");
    expect(screen.getByText("Models page")).toBeVisible();

    viewport.scrollTop = 480;
    expect(viewport.scrollTop).toBe(480);

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(within(nav).getByRole("button", { name: "AI & Voice" }));
    fireEvent.click(within(nav).getByRole("link", { name: "Voice" }));
    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/t/tenant-northstar/settings/voice",
      );
    });
    expect(viewport.scrollTop).toBe(0);
  });
});

async function testRuntime() {
  const runtime = createTestTeamHubRuntime();

  return runtime;
}

function renderSettings(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialEntry = "/t/tenant-northstar/settings/general",
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider
          router={createMemoryRouter(
            [
              { element: <p>Signed out</p>, path: "/login" },
              {
                children: [
                  { element: <AccountSettingsPage />, path: "general" },
                  { element: <p>Models page</p>, path: "models" },
                  { element: <ShortcutsSettingsPage />, path: "shortcuts" },
                  { element: <VoiceSettingsPage />, path: "voice" },
                  { element: <p>System page</p>, path: "system" },
                  { element: <ServicesSettingsPage />, path: "services" },
                  {
                    element: <p>Privacy router page</p>,
                    path: "privacy-router",
                  },
                ],
                element: (
                  <>
                    <SettingsLayout />
                    <LocationProbe />
                    <BackButton />
                  </>
                ),
                path: "/t/:tenantId/settings",
              },
            ],
            { initialEntries: [initialEntry] },
          )}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  return { queryClient, unmount: view.unmount };
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">{`${location.pathname}${location.search}`}</output>
  );
}

function BackButton() {
  const navigate = useNavigate();
  return (
    <button onClick={() => void navigate(-1)} type="button">
      Browser back
    </button>
  );
}

function accountProfile(runtime: TestTeamHubRuntime) {
  return teamHubData(
    runtime.client.api.GET("/v0/tenants/{tenantId}/account-profile", {
      params: { path: { tenantId: "tenant-northstar" } },
    }),
  );
}
