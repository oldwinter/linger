import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DesktopCredentialVaultBridge } from "@/features/credential-vault/desktop-bridge";

import { SecureFormDecision } from "./decision-secure-form-view";
import type { DecisionMessageCard } from "./room-message-card-contract";

afterEach(() => {
  cleanup();
});

const owner = {
  display_name: "Alice",
  id: "actor_owner",
  kind: "human" as const,
};

const agent = {
  display_name: "Nova",
  id: "actor_agent",
  kind: "agent" as const,
};

function makeSecureFormCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    decision_id: "decision_sf_1",
    decision_owner: owner,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    intent: "decision_requested",
    kind: "secure_form",
    requester: agent,
    status: "pending",
    title: "Sign in to ERP Production",
    version: 1,
    secure_form: {
      computer_id: "comp_local_1",
      agent_id: "actor_agent",
      target_domain: "erp.acme.com",
      target_url_origin: "https://erp.acme.com",
      vault_kind: "login",
      suggested_vault_title: "ERP Production",
      allow_save_to_vault: true,
      fields: [
        {
          id: "username",
          label: "Username",
          field_type: "username",
          required: true,
          vault_field: "username",
        },
        {
          id: "password",
          label: "Password",
          field_type: "password",
          required: true,
          browser_ref: "e12",
          vault_field: "password",
        },
      ],
    },
    ...overrides,
  };
}

function makeMockBridge(
  overrides: Partial<DesktopCredentialVaultBridge> = {},
): DesktopCredentialVaultBridge {
  return {
    status: vi.fn(async () => ({
      available: true,
      storageBackend: "safe_storage" as const,
      locked: false,
      entryCount: 1,
    })),
    list: vi.fn(async () => []),
    save: vi.fn(async () => {
      throw new Error("not used directly");
    }),
    reveal: vi.fn(async () => {
      throw new Error("not used directly");
    }),
    delete: vi.fn(async () => ({ ok: true })),
    clearAll: vi.fn(async () => ({ ok: true, removedCount: 0 })),
    submitSecureForm: vi.fn(async () => ({ status: "filled" as const })),
    ...overrides,
  };
}

describe("SecureFormDecision (Inline Zero-Plaintext Secure Form)", () => {
  it("renders high-trust domain notice, defaults Save-to-Vault unchecked, injects locally, and NEVER passes plaintext to TeamHub/Agent", async () => {
    const bridge = makeMockBridge();
    const onDecision = vi.fn(async () => {});
    const card = makeSecureFormCard();

    render(
      <SecureFormDecision
        bridgeOverride={bridge}
        card={card}
        currentActorId={owner.id}
        messageId="msg_1"
        onDecision={onDecision}
      />,
    );

    // High-trust domain notice explicitly names target domain and zero visibility to assistant.
    expect(
      screen.getByText(
        "These values will be filled directly into erp.acme.com. The assistant cannot see them.",
      ),
    ).toBeTruthy();

    // Save-to-vault checkbox MUST default to unchecked (one-time ephemeral fill).
    const saveCheckbox = screen.getByRole<HTMLInputElement>("checkbox");
    expect(saveCheckbox.checked).toBe(false);

    const secretUser = "alice.secret@acme.com";
    const secretPass = "SuperSecretOneTimePassword!99";

    const usernameInput = screen.getByLabelText<HTMLInputElement>(/Username/);
    const passwordInput = screen.getByLabelText<HTMLInputElement>(/Password/);
    expect(passwordInput.type).toBe("password");

    fireEvent.change(usernameInput, { target: { value: secretUser } });
    fireEvent.change(passwordInput, { target: { value: secretPass } });

    fireEvent.click(
      screen.getByRole("button", { name: "Fill directly into erp.acme.com" }),
    );

    await waitFor(() => {
      expect(bridge.submitSecureForm).toHaveBeenCalledTimes(1);
      expect(onDecision).toHaveBeenCalledTimes(1);
    });

    // Local Desktop bridge receives typed values with save_to_vault=false.
    expect(bridge.submitSecureForm).toHaveBeenCalledWith(
      expect.objectContaining({
        decision_id: "decision_sf_1",
        target_domain: "erp.acme.com",
        save_to_vault: false,
        fields: [
          expect.objectContaining({ id: "username", value: secretUser }),
          expect.objectContaining({ id: "password", value: secretPass }),
        ],
      }),
    );

    // HARD ZERO-PLAINTEXT IRON LAW: onDecision (sent to TeamHub/Agent) MUST contain
    // ONLY the status decision and NEVER any typed username or password.
    expect(onDecision).toHaveBeenCalledWith({
      decision: "filled",
      expectedVersion: 1,
      messageId: "msg_1",
      requestId: "decision_sf_1",
    });
    const serializedTeamHubPayload = JSON.stringify(onDecision.mock.calls);
    expect(serializedTeamHubPayload).not.toContain(secretUser);
    expect(serializedTeamHubPayload).not.toContain(secretPass);

    // Inputs are wiped from React state immediately after submission.
    expect(usernameInput.value).toBe("");
    expect(passwordInput.value).toBe("");
  });

  it("propagates save_to_vault=true and returns only opaque savedVaultRef when opted in", async () => {
    const bridge = makeMockBridge({
      submitSecureForm: vi.fn(async () => ({
        status: "filled" as const,
        saved_vault_ref: "vault_erp_prod",
      })),
    });
    const onDecision = vi.fn(async () => {});

    render(
      <SecureFormDecision
        bridgeOverride={bridge}
        card={makeSecureFormCard()}
        currentActorId={owner.id}
        messageId="msg_2"
        onDecision={onDecision}
      />,
    );

    const secretPass = "SavedToVaultPassword!42";
    fireEvent.change(screen.getByLabelText(/Username/), {
      target: { value: "bob@acme.com" },
    });
    fireEvent.change(screen.getByLabelText(/Password/), {
      target: { value: secretPass },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(
      screen.getByRole("button", { name: "Fill directly into erp.acme.com" }),
    );

    await waitFor(() => {
      expect(onDecision).toHaveBeenCalledWith({
        decision: "filled",
        expectedVersion: 1,
        messageId: "msg_2",
        requestId: "decision_sf_1",
        savedVaultRef: "vault_erp_prod",
      });
    });

    expect(bridge.submitSecureForm).toHaveBeenCalledWith(
      expect.objectContaining({ save_to_vault: true }),
    );
    expect(JSON.stringify(onDecision.mock.calls)).not.toContain(secretPass);
  });

  it("propagates page_changed_retry cleanly without leaking secrets", async () => {
    const bridge = makeMockBridge({
      submitSecureForm: vi.fn(async () => ({
        status: "page_changed_retry" as const,
        reason: "active page changed to login.other.com",
      })),
    });
    const onDecision = vi.fn(async () => {});

    render(
      <SecureFormDecision
        bridgeOverride={bridge}
        card={makeSecureFormCard()}
        currentActorId={owner.id}
        messageId="msg_3"
        onDecision={onDecision}
      />,
    );

    const secretPass = "PageChangedPassword!11";
    fireEvent.change(screen.getByLabelText(/Username/), {
      target: { value: "alice@acme.com" },
    });
    fireEvent.change(screen.getByLabelText(/Password/), {
      target: { value: secretPass },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Fill directly into erp.acme.com" }),
    );

    await waitFor(() => {
      expect(onDecision).toHaveBeenCalledWith({
        decision: "page_changed_retry",
        expectedVersion: 1,
        messageId: "msg_3",
        requestId: "decision_sf_1",
      });
    });
    expect(JSON.stringify(onDecision.mock.calls)).not.toContain(secretPass);
  });

  it("supports quick-fill from an existing matching Local Vault entry without exposing plaintext", async () => {
    const bridge = makeMockBridge({
      list: vi.fn(async () => [
        {
          vault_ref: "vault_erp_saved",
          kind: "login" as const,
          title: "ERP Saved",
          domains: ["erp.acme.com"],
          allow_agent_read: false,
          available_fields: ["username", "password"],
          created_at: "2026-12-14T00:00:00Z",
          updated_at: "2026-12-14T00:00:00Z",
        },
      ]),
    });
    const onDecision = vi.fn(async () => {});

    render(
      <SecureFormDecision
        bridgeOverride={bridge}
        card={makeSecureFormCard()}
        currentActorId={owner.id}
        messageId="msg_4"
        onDecision={onDecision}
      />,
    );

    const quickButton = await screen.findByRole("button", {
      name: "Use ERP Saved",
    });
    fireEvent.click(quickButton);

    await waitFor(() => {
      expect(bridge.submitSecureForm).toHaveBeenCalledWith(
        expect.objectContaining({
          existing_vault_ref: "vault_erp_saved",
          save_to_vault: false,
        }),
      );
      expect(onDecision).toHaveBeenCalledWith({
        decision: "filled",
        expectedVersion: 1,
        messageId: "msg_4",
        requestId: "decision_sf_1",
      });
    });
  });

  it("blocks form inputs outside LingerX Desktop and allows declining safely", async () => {
    const onDecision = vi.fn(async () => {});

    render(
      <SecureFormDecision
        bridgeOverride={null}
        card={makeSecureFormCard()}
        currentActorId={owner.id}
        messageId="msg_5"
        onDecision={onDecision}
      />,
    );

    expect(
      screen.getByText("Open in LingerX Desktop to fill securely"),
    ).toBeTruthy();
    expect(screen.queryByLabelText(/Password/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await waitFor(() => {
      expect(onDecision).toHaveBeenCalledWith({
        decision: "deny",
        expectedVersion: 1,
        messageId: "msg_5",
        requestId: "decision_sf_1",
      });
    });
  });

  it("renders settled receipts for filled (with saved_vault_ref) and page_changed_retry", () => {
    const { rerender } = render(
      <SecureFormDecision
        bridgeOverride={null}
        card={makeSecureFormCard({
          status: "answered",
          version: 2,
          answer: { decision: "filled", saved_vault_ref: "vault_erp_prod" },
        })}
        currentActorId={owner.id}
        messageId="msg_6"
        onDecision={vi.fn()}
      />,
    );
    expect(
      screen.getByText(
        "Filled directly into erp.acme.com and saved to Local Vault (vault_erp_prod)",
      ),
    ).toBeTruthy();

    rerender(
      <SecureFormDecision
        bridgeOverride={null}
        card={makeSecureFormCard({
          status: "answered",
          version: 2,
          answer: { decision: "page_changed_retry" },
        })}
        currentActorId={owner.id}
        messageId="msg_6"
        onDecision={vi.fn()}
      />,
    );
    expect(
      screen.getByText(
        "Browser page changed before fill — asked assistant to retry",
      ),
    ).toBeTruthy();
  });
});
