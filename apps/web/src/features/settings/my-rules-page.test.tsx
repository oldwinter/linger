import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubProactiveRule,
  TeamHubProactiveRuleBook,
} from "@/features/teamhub/teamhub-types";
import { readQuietUntil } from "@/features/rooms/another-me-quiet";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { MyRulesPage } from "./my-rules-page";

const activeId = "pr_0000000000000000000000000000000a";
const shadowId = "pr_0000000000000000000000000000000b";
const rulesPath = "/v0/tenants/{tenantId}/me/proactive-rules";
const rulePath = "/v0/tenants/{tenantId}/me/proactive-rules/{ruleId}";

function rule(
  id: string,
  text: string,
  status: TeamHubProactiveRule["status"],
): TeamHubProactiveRule {
  return {
    id,
    text,
    status,
    pinned: false,
    source: "learned",
    created_at: "2026-11-01T08:00:00Z",
    promoted_at: status === "active" ? "2026-11-01T08:00:00Z" : null,
    guideline_version: 2,
    mandate: "none",
  };
}

const book: TeamHubProactiveRuleBook = {
  version: 2,
  rules: [
    rule(activeId, "Client replies → remind directly", "active"),
    rule(shadowId, "Vendor invoices → track for follow-up", "shadow"),
  ],
  clues: [
    {
      matter: "Acme quote",
      kind: "client communication",
      time: null,
      leaning: "remind_directly",
      seen: 1,
      last_seen: "2026-11-01",
    },
  ],
  divergences: [
    {
      id: "psd_0000000000000000000000000000000a",
      rule_id: shadowId,
      guideline_version: 2,
      matter: "AWS invoice",
      shadow_action: "track",
      taken_action: "notify",
      created_at: "2026-11-02T08:00:00Z",
    },
  ],
  mandates: [],
};

function renderPage(
  setup?: (runtime: ReturnType<typeof createTestTeamHubRuntime>) => void,
) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", rulesPath, () => book);
  setup?.(runtime);
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider
          router={createMemoryRouter(
            [
              {
                element: <MyRulesPage />,
                path: "/t/:tenantId/settings/my-rules",
              },
            ],
            { initialEntries: ["/t/tenant-northstar/settings/my-rules"] },
          )}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return runtime;
}

const row = (text: string) => screen.findByRole("listitem", { name: text });

describe("My Rules", () => {
  it("holds reminders on this computer until morning, then ends the hold", async () => {
    renderPage();
    expect(
      await screen.findByRole("heading", {
        name: "Reminders on this computer",
      }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Quiet until morning" }),
    );
    expect(screen.getByText(/Quiet until 8:00 AM/)).toBeTruthy();
    expect(readQuietUntil("account-jenny")).toEqual(expect.any(Number));
    fireEvent.click(screen.getByRole("button", { name: "End quiet" }));
    expect(screen.queryByRole("button", { name: "End quiet" })).toBeNull();
    expect(
      screen.getByText(/only holds the system reminder on this computer/),
    ).toBeTruthy();
    expect(readQuietUntil("account-jenny")).toBeUndefined();
    localStorage.clear();
  });

  it("lists rules with their status, clues, and where a shadow rule would differ", async () => {
    renderPage();
    const active = await row("Client replies → remind directly");
    expect(within(active).getByText("Active")).toBeTruthy();
    expect(
      within(active).queryByRole("button", { name: /Promote/u }),
    ).toBeNull();
    const shadow = await row("Vendor invoices → track for follow-up");
    expect(within(shadow).getByText("Shadow")).toBeTruthy();
    expect(
      within(shadow).getByText(
        "AWS invoice: would follow up later, Another Me chose to tell now",
      ),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Review 1 new rule" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/settings/my-rules/review");
    expect(screen.getByText("Acme quote")).toBeTruthy();
    expect(screen.getByText("Tell now · seen 1")).toBeTruthy();
  });

  it("pins, edits, promotes and deletes a rule through TeamHub", async () => {
    const runtime = renderPage();
    const pinned = {
      ...book,
      rules: [{ ...book.rules[0]!, pinned: true }, book.rules[1]!],
    };
    runtime.server.on("PUT", `${rulePath}/pin`, ({ body, params }) => {
      expect(params).toMatchObject({ ruleId: activeId });
      expect(body).toEqual({ pinned: true });
      return pinned;
    });
    fireEvent.click(
      within(await row("Client replies → remind directly")).getByRole(
        "button",
        { name: /^Pin rule: / },
      ),
    );
    const pinnedRow = await row("Client replies → remind directly");
    expect(await within(pinnedRow).findByText("Pinned")).toBeTruthy();
    expect(
      within(pinnedRow).getByRole("button", { name: /^Unpin rule: / }),
    ).toBeTruthy();

    const edited = {
      ...pinned,
      rules: [
        pinned.rules[0]!,
        {
          ...pinned.rules[1]!,
          text: "Vendor invoices over 1000 → track for follow-up",
          source: "user" as const,
        },
      ],
    };
    runtime.server.on("PATCH", rulePath, ({ body, params }) => {
      expect(params).toMatchObject({ ruleId: shadowId });
      expect(body).toEqual({
        text: "Vendor invoices over 1000 → track for follow-up",
      });
      return edited;
    });
    fireEvent.click(
      within(await row("Vendor invoices → track for follow-up")).getByRole(
        "button",
        { name: /^Edit rule: / },
      ),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Rule text" }), {
      target: { value: " Vendor invoices over 1000 → track for follow-up " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const editedRow = await row(
      "Vendor invoices over 1000 → track for follow-up",
    );
    expect(within(editedRow).getByText("Edited by you")).toBeTruthy();

    const promoted = {
      ...edited,
      rules: [
        edited.rules[0]!,
        {
          ...edited.rules[1]!,
          status: "active" as const,
          promoted_at: "2026-11-03T08:00:00Z",
        },
      ],
    };
    runtime.server.on("POST", `${rulePath}/promotion`, ({ params }) => {
      expect(params).toMatchObject({ ruleId: shadowId });
      return promoted;
    });
    fireEvent.click(
      within(editedRow).getByRole("button", { name: /Promote/u }),
    );
    expect(
      await within(
        await row("Vendor invoices over 1000 → track for follow-up"),
      ).findByText("Active"),
    ).toBeTruthy();

    runtime.server.on("DELETE", rulePath, ({ params }) => {
      expect(params).toMatchObject({ ruleId: activeId });
      return { ...promoted, rules: [promoted.rules[1]!] };
    });
    fireEvent.click(
      within(await row("Client replies → remind directly")).getByRole(
        "button",
        { name: /^Delete rule: / },
      ),
    );
    fireEvent.click(
      within(await row("Client replies → remind directly")).getByRole(
        "button",
        { name: /^Confirm delete rule: / },
      ),
    );
    expect(
      await screen.findByRole("listitem", {
        name: "Vendor invoices over 1000 → track for follow-up",
      }),
    ).toBeTruthy();
    await expect
      .poll(() =>
        screen.queryByRole("listitem", {
          name: "Client replies → remind directly",
        }),
      )
      .toBeNull();
  });

  it("asks before deleting a rule and sends nothing until confirmed", async () => {
    const runtime = renderPage();
    const deletedRuleIds: string[] = [];
    runtime.server.on("DELETE", rulePath, ({ params }) => {
      deletedRuleIds.push(params.ruleId!);
      return { ...book, rules: [book.rules[1]!] };
    });

    const active = await row("Client replies → remind directly");
    fireEvent.click(
      within(active).getByRole("button", { name: /^Delete rule: / }),
    );

    expect(within(active).getByText("Delete rule?")).toBeTruthy();
    expect(
      within(active).getByText("Client replies → remind directly"),
    ).toBeTruthy();
    expect(
      within(active).getByRole("button", { name: /^Confirm delete rule: / }),
    ).toBeTruthy();
    expect(deletedRuleIds).toEqual([]);

    fireEvent.click(within(active).getByRole("button", { name: "Cancel" }));

    expect(
      within(active).queryByRole("button", { name: /^Confirm delete rule: / }),
    ).toBeNull();
    expect(deletedRuleIds).toEqual([]);

    fireEvent.click(
      within(active).getByRole("button", { name: /^Delete rule: / }),
    );
    fireEvent.click(
      within(active).getByRole("button", { name: /^Confirm delete rule: / }),
    );

    await waitFor(() => expect(deletedRuleIds).toEqual([activeId]));
    await waitFor(() =>
      expect(
        screen.queryByRole("listitem", {
          name: "Client replies → remind directly",
        }),
      ).toBeNull(),
    );
  });

  it("disarms the first row when another rule is armed", async () => {
    const runtime = renderPage();
    const deletedRuleIds: string[] = [];
    runtime.server.on("DELETE", rulePath, ({ params }) => {
      deletedRuleIds.push(params.ruleId!);
      return book;
    });

    const active = await row("Client replies → remind directly");
    const shadow = await row("Vendor invoices → track for follow-up");

    fireEvent.click(
      within(active).getByRole("button", { name: /^Delete rule: / }),
    );
    expect(
      within(active).getByRole("button", { name: /^Confirm delete rule: / }),
    ).toBeTruthy();

    fireEvent.click(
      within(shadow).getByRole("button", { name: /^Delete rule: / }),
    );
    expect(
      within(shadow).getByRole("button", { name: /^Confirm delete rule: / }),
    ).toBeTruthy();
    expect(
      within(active).queryByRole("button", { name: /^Confirm delete rule: / }),
    ).toBeNull();

    fireEvent.click(
      within(active).getByRole("button", { name: /^Delete rule: / }),
    );
    expect(
      within(active).getByRole("button", { name: /^Confirm delete rule: / }),
    ).toBeTruthy();
    expect(
      within(shadow).queryByRole("button", { name: /^Confirm delete rule: / }),
    ).toBeNull();
    expect(deletedRuleIds).toEqual([]);
  });

  it("lets the Human grant a mandate on an active rule and lists what Another Me did under it", async () => {
    const runtime = renderPage();
    expect(
      within(await row("Vendor invoices → track for follow-up")).queryByRole(
        "combobox",
        { name: "Mandate" },
      ),
    ).toBeNull();
    const granted: TeamHubProactiveRuleBook = {
      ...book,
      rules: [{ ...book.rules[0]!, mandate: "create" }, book.rules[1]!],
      mandates: [
        {
          owner_actor_id: "actor_human",
          rule_id: activeId,
          rule_text: "Client replies → remind directly",
          guideline_version: 3,
          event_source: "gmail",
          event_external_id: "thread_1",
          strength: "create",
          revoked: false,
          recorded_at: "2026-11-03T08:00:00Z",
          work_item_id: "workitem_1",
          number: 7,
          title: "Answer the Acme reply",
        },
      ],
    };
    runtime.server.on("PUT", `${rulePath}/mandate`, ({ body, params }) => {
      expect(params).toMatchObject({ ruleId: activeId });
      expect(body).toEqual({ mandate: "create" });
      return granted;
    });
    const active = await row("Client replies → remind directly");
    fireEvent.click(within(active).getByRole("combobox", { name: "Mandate" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "Create a Work Item" }),
    );
    const actions = await screen.findByRole("list", {
      name: "Actions taken under this rule",
    });
    const workItemLink = within(actions).getByRole("link", {
      name: "#7 Answer the Acme reply",
    });
    expect(workItemLink.getAttribute("href")).toBe(
      "/t/tenant-northstar/dashboard/workitem_1",
    );
    expect(within(actions).getByRole("listitem").textContent).toBe(
      "#7 Answer the Acme reply: created for gmail",
    );
    expect(
      within(await row("Client replies → remind directly")).getByRole(
        "combobox",
        { name: "Mandate" },
      ).textContent,
    ).toContain("Create a Work Item");
  });

  it("shows a retry action when rules fail to load", async () => {
    let attempts = 0;
    renderPage((runtime) => {
      runtime.server.on("GET", rulesPath, () => {
        attempts += 1;
        if (attempts === 1) {
          return teamHubErrorResponse(500, "INTERNAL_ERROR");
        }
        return book;
      });
    });

    expect(await screen.findByText("Rules could not be loaded.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await row("Client replies → remind directly")).toBeTruthy();
  });

  it.each(["success", "failure"] as const)(
    "locks the submitted rule draft until a held save settles with %s",
    async (outcome) => {
      let resolveSave!: (response: Response) => void;
      const pendingSave = new Promise<Response>((resolve) => {
        resolveSave = resolve;
      });
      const text = "Client replies → review after saving";
      const savedBook: TeamHubProactiveRuleBook = {
        ...book,
        rules: [{ ...book.rules[0]!, text, source: "user" }, book.rules[1]!],
      };
      const runtime = renderPage();
      runtime.server.on("PATCH", rulePath, () => pendingSave);
      const active = await row("Client replies → remind directly");
      fireEvent.click(
        within(active).getByRole("button", { name: /^Edit rule: / }),
      );
      const field = screen.getByRole("textbox", { name: "Rule text" });
      fireEvent.change(field, { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => expect(field).toBeDisabled());
      expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
      fireEvent.keyDown(field, { key: "Escape" });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.getByRole("textbox", { name: "Rule text" })).toHaveValue(
        text,
      );
      expect(runtime.server.requestsTo("PATCH", rulePath)).toHaveLength(1);

      resolveSave(
        outcome === "success"
          ? Response.json(savedBook)
          : teamHubErrorResponse(503, "SERVICE_UNAVAILABLE"),
      );
      if (outcome === "failure") {
        expect(
          await screen.findByText("The change was not saved. Try again."),
        ).toBeTruthy();
        expect(field).toBeEnabled();
        expect(field).toHaveValue(text);
        expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
        runtime.server.on("PATCH", rulePath, () => savedBook);
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
      }

      expect(await row(text)).toBeTruthy();
      expect(screen.queryByRole("textbox", { name: "Rule text" })).toBeNull();
      expect(
        await Promise.all(
          runtime.server
            .requestsTo("PATCH", rulePath)
            .map((request) => request.clone().json()),
        ),
      ).toEqual(outcome === "success" ? [{ text }] : [{ text }, { text }]);
    },
  );

  it("guards rapid save, edit, and dismissal events before the pending state renders", async () => {
    let resolveSave!: (response: Response) => void;
    const pendingSave = new Promise<Response>((resolve) => {
      resolveSave = resolve;
    });
    const runtime = renderPage();
    runtime.server.on("PATCH", rulePath, () => pendingSave);
    const active = await row("Client replies → remind directly");
    fireEvent.click(
      within(active).getByRole("button", { name: /^Edit rule: / }),
    );
    const field = screen.getByRole("textbox", { name: "Rule text" });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    const text = "Client replies → preserve this submitted draft";
    fireEvent.change(field, { target: { value: text } });

    act(() => {
      fireEvent.keyDown(field, { ctrlKey: true, key: "Enter" });
      fireEvent.keyDown(field, { ctrlKey: true, key: "Enter" });
      fireEvent.change(field, {
        target: { value: "A newer unsubmitted revision" },
      });
      fireEvent.keyDown(field, { key: "Escape" });
      fireEvent.click(cancel);
    });

    await waitFor(() =>
      expect(runtime.server.requestsTo("PATCH", rulePath)).toHaveLength(1),
    );
    expect(screen.getByRole("textbox", { name: "Rule text" })).toHaveValue(
      text,
    );
    resolveSave(teamHubErrorResponse(503, "SERVICE_UNAVAILABLE"));
    expect(
      await screen.findByText("The change was not saved. Try again."),
    ).toBeTruthy();
    expect(field).toHaveValue(text);
    expect(field).toBeEnabled();
  });

  it("keeps the edit draft on save failure and supports Escape and Ctrl+Enter shortcuts", async () => {
    let patchFail = true;
    const runtime = renderPage();
    runtime.server.on("PATCH", rulePath, ({ body }) => {
      if (patchFail) {
        return teamHubErrorResponse(500, "INTERNAL_ERROR");
      }
      return {
        ...book,
        rules: [
          book.rules[0]!,
          {
            ...book.rules[1]!,
            text: (body as { text: string }).text,
            source: "user" as const,
          },
        ],
      };
    });

    const shadow = await row("Vendor invoices → track for follow-up");
    fireEvent.click(
      within(shadow).getByRole("button", { name: /^Edit rule: / }),
    );
    const field = screen.getByRole("textbox", { name: "Rule text" });
    fireEvent.change(field, {
      target: { value: "Vendor invoices over 2000 → track" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(
      await screen.findByText("The change was not saved. Try again."),
    ).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Rule text" })).toHaveValue(
      "Vendor invoices over 2000 → track",
    );

    fireEvent.keyDown(screen.getByRole("textbox", { name: "Rule text" }), {
      key: "Escape",
    });
    expect(screen.queryByRole("textbox", { name: "Rule text" })).toBeNull();

    patchFail = false;
    fireEvent.click(
      within(shadow).getByRole("button", { name: /^Edit rule: / }),
    );
    const reopened = screen.getByRole("textbox", { name: "Rule text" });
    fireEvent.change(reopened, {
      target: { value: "Vendor invoices over 2000 → track" },
    });
    fireEvent.keyDown(reopened, { ctrlKey: true, key: "Enter" });

    expect(await row("Vendor invoices over 2000 → track")).toBeTruthy();
  });

  it("wraps Reminders, Rules, and Clues in cards and keeps action errors inside Rules", async () => {
    const runtime = renderPage();
    runtime.server.on("PUT", `${rulePath}/pin`, () =>
      teamHubErrorResponse(503, "SERVICE_UNAVAILABLE"),
    );

    const remindersSection = (
      await screen.findByRole("heading", { name: "Reminders on this computer" })
    ).closest("section")!;
    const rulesSection = screen
      .getByRole("heading", { name: "Rules" })
      .closest("section")!;
    const cluesSection = screen
      .getByRole("heading", { name: "Clues" })
      .closest("section")!;

    for (const section of [remindersSection, rulesSection, cluesSection]) {
      expect(section).toHaveClass(
        "rounded-2xl",
        "border",
        "border-border/70",
        "bg-card",
        "p-6",
        "shadow-outline",
      );
    }

    fireEvent.click(
      within(await row("Client replies → remind directly")).getByRole(
        "button",
        { name: /^Pin rule: / },
      ),
    );

    const alert = await within(rulesSection).findByRole("alert");
    expect(alert).toHaveTextContent("The change was not saved. Try again.");
    expect(
      Boolean(
        alert.compareDocumentPosition(cluesSection) &
        Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
  });

  it("shows loading only on the clicked rule button across Promote, Pin, Save, and Delete", async () => {
    let resolvePending!: (response: Response) => void;
    const defer = () =>
      new Promise<Response>((resolve) => {
        resolvePending = resolve;
      });
    const runtime = renderPage();
    runtime.server.on("POST", `${rulePath}/promotion`, defer);
    runtime.server.on("PUT", `${rulePath}/pin`, defer);
    runtime.server.on("PATCH", rulePath, defer);
    runtime.server.on("DELETE", rulePath, defer);

    const activeRow = await row("Client replies → remind directly");
    const shadowRow = await row("Vendor invoices → track for follow-up");

    // Promote only spins Promote on shadowRow.
    const promoteButton = within(shadowRow).getByRole("button", {
      name: /Promote/u,
    });
    const activePinButton = within(activeRow).getByRole("button", {
      name: /^Pin rule: /,
    });
    fireEvent.click(promoteButton);
    await waitFor(() =>
      expect(promoteButton).toHaveAttribute("aria-busy", "true"),
    );
    expect(activePinButton).toBeDisabled();
    expect(activePinButton).not.toHaveAttribute("aria-busy");
    await act(async () => {
      resolvePending(Response.json(book));
    });
    await waitFor(() => expect(promoteButton).not.toHaveAttribute("aria-busy"));

    // Pin only spins Pin on activeRow.
    fireEvent.click(activePinButton);
    await waitFor(() =>
      expect(activePinButton).toHaveAttribute("aria-busy", "true"),
    );
    expect(promoteButton).not.toHaveAttribute("aria-busy");
    await act(async () => {
      resolvePending(Response.json(book));
    });
    await waitFor(() =>
      expect(activePinButton).not.toHaveAttribute("aria-busy"),
    );

    // Save only spins Save on the edited rule.
    fireEvent.click(
      within(activeRow).getByRole("button", { name: /^Edit rule: / }),
    );
    const saveButton = within(activeRow).getByRole("button", { name: "Save" });
    fireEvent.click(saveButton);
    await waitFor(() =>
      expect(saveButton).toHaveAttribute("aria-busy", "true"),
    );
    expect(promoteButton).not.toHaveAttribute("aria-busy");
    await act(async () => {
      resolvePending(Response.json(book));
    });
    await waitFor(() =>
      expect(screen.queryByRole("textbox", { name: "Rule text" })).toBeNull(),
    );

    // Delete confirmation only spins Confirm on the deleted rule.
    fireEvent.click(
      within(activeRow).getByRole("button", { name: /^Delete rule: / }),
    );
    const confirmButton = within(activeRow).getByRole("button", {
      name: /^Confirm delete rule: /,
    });
    fireEvent.click(confirmButton);
    await waitFor(() =>
      expect(confirmButton).toHaveAttribute("aria-busy", "true"),
    );
    expect(promoteButton).not.toHaveAttribute("aria-busy");
    await act(async () => {
      resolvePending(Response.json(book));
    });
    await waitFor(() =>
      expect(
        within(activeRow).queryByRole("button", {
          name: /^Confirm delete rule: /,
        }),
      ).toBeNull(),
    );
  });

  it("renders empty states instead of crashing when rule-book arrays are omitted and hides empty Clues boilerplate", async () => {
    renderPage((runtime) => {
      runtime.server.on("GET", rulesPath, () => ({}));
    });

    expect(await screen.findByText(/No rules yet\./u)).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Clues" })).toBeNull();
    expect(screen.queryByText("No clues right now.")).toBeNull();
  });

  it("degrades unknown clue/divergence enums and missing mandate event_source safely", async () => {
    renderPage((runtime) => {
      runtime.server.on("GET", rulesPath, () => ({
        ...book,
        clues: [
          {
            kind: "invoice",
            leaning: "future_leaning" as "remind_directly",
            matter: "Quarterly tax",
            seen: 2,
            time: "morning",
          },
        ],
        divergences: [
          {
            created_at: "2026-11-04T08:00:00Z",
            guideline_version: 2,
            id: "psd_future",
            matter: "Cloud spend",
            rule_id: book.rules[1]!.id,
            shadow_action: "future_shadow" as "track",
            taken_action: "future_taken" as "notify",
          },
        ],
        mandates: [
          {
            event_source: undefined as unknown as string,
            number: 42,
            revoked: false,
            rule_id: book.rules[0]!.id,
            strength: "create",
            title: "Check client reply",
            work_item_id: "wi_missing_source",
          },
        ],
      }));
    });

    expect(await screen.findByText(/future_leaning · seen 2/u)).toBeVisible();
    expect(
      screen.getByText(
        "Cloud spend: would future_shadow, Another Me chose to future_taken",
      ),
    ).toBeVisible();
    const mandateItem = screen.getByText("Check client reply").closest("li")!;
    expect(mandateItem).toHaveTextContent("#42 Check client reply: created");
    expect(mandateItem).not.toHaveTextContent("{source}");
  });

  it("deduplicates same-frame rapid double-clicks on Promote, Pin, and Confirm delete (#1335)", async () => {
    const runtime = renderPage();
    let resolvePromote!: (value: TeamHubProactiveRuleBook) => void;
    const promoteSpy = vi.fn(
      () =>
        new Promise<TeamHubProactiveRuleBook>((resolve) => {
          resolvePromote = resolve;
        }),
    );
    let resolvePin!: (value: TeamHubProactiveRuleBook) => void;
    const pinSpy = vi.fn(
      () =>
        new Promise<TeamHubProactiveRuleBook>((resolve) => {
          resolvePin = resolve;
        }),
    );
    let resolveDelete!: (value: TeamHubProactiveRuleBook) => void;
    const deleteSpy = vi.fn(
      () =>
        new Promise<TeamHubProactiveRuleBook>((resolve) => {
          resolveDelete = resolve;
        }),
    );

    runtime.server.on("POST", `${rulePath}/promotion`, promoteSpy);
    runtime.server.on("PUT", `${rulePath}/pin`, pinSpy);
    runtime.server.on("DELETE", rulePath, deleteSpy);

    const shadow = await row("Vendor invoices → track for follow-up");
    const promoteButton = within(shadow).getByRole("button", {
      name: /^Promote rule: /,
    });
    fireEvent.click(promoteButton);
    fireEvent.click(promoteButton);
    await waitFor(() => expect(promoteSpy).toHaveBeenCalledTimes(1));

    resolvePromote({
      ...book,
      rules: [book.rules[0]!, { ...book.rules[1]!, status: "active" }],
    });
    await waitFor(() =>
      expect(
        within(shadow).queryByRole("button", { name: /^Promote rule: / }),
      ).toBeNull(),
    );
    expect(promoteSpy).toHaveBeenCalledTimes(1);

    const active = await row("Client replies → remind directly");
    const pinButton = within(active).getByRole("button", {
      name: /^Pin rule: /,
    });
    fireEvent.click(pinButton);
    fireEvent.click(pinButton);
    await waitFor(() => expect(pinSpy).toHaveBeenCalledTimes(1));

    resolvePin({
      ...book,
      rules: [{ ...book.rules[0]!, pinned: true }, book.rules[1]!],
    });
    await waitFor(() =>
      expect(
        within(active).getByRole("button", { name: /^Unpin rule: / }),
      ).toBeVisible(),
    );
    expect(pinSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(
      within(active).getByRole("button", { name: /^Delete rule: / }),
    );
    const confirmDelete = within(active).getByRole("button", {
      name: /^Confirm delete rule: /,
    });
    fireEvent.click(confirmDelete);
    fireEvent.click(confirmDelete);
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(1));
    // Double-clicking must not prematurely disarm while delete is still in flight.
    expect(
      within(active).getByRole("button", { name: /^Confirm delete rule: / }),
    ).toBeVisible();

    resolveDelete({ ...book, rules: [book.rules[1]!] });
    await waitFor(() =>
      expect(
        screen.queryByRole("listitem", {
          name: "Client replies → remind directly",
        }),
      ).toBeNull(),
    );
    expect(deleteSpy).toHaveBeenCalledTimes(1);
  });

  it("hides CrewMyRulesSection in Everyday Mode while keeping personal reminders and rules", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", rulesPath, () => ({ ...book, clues: [] }));
    const everydayValue = {
      simple: true,
      mode: "simple" as const,
      choose: vi.fn(),
      ComposerTools: () => null,
      rooms: [],
      pending: 0,
      busy: false,
      openSearch: vi.fn(),
      openActions: vi.fn(),
      openSettings: vi.fn(),
      createRoom: vi.fn(),
      direct: false,
      inChat: false,
    } as unknown as NonNullable<React.ContextType<typeof InterfaceContext>>;

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider value={everydayValue}>
            <RouterProvider
              router={createMemoryRouter(
                [
                  {
                    element: <MyRulesPage />,
                    path: "/t/:tenantId/settings/my-rules",
                  },
                ],
                { initialEntries: ["/t/tenant-northstar/settings/my-rules"] },
              )}
            />
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("heading", {
        name: "Reminders on this computer",
      }),
    ).toBeVisible();
    expect(await row("Client replies → remind directly")).toBeTruthy();
    expect(screen.queryByText(/Crew suggestions/i)).toBeNull();
    expect(screen.queryByRole("heading", { name: "Clues" })).toBeNull();
  });
});
