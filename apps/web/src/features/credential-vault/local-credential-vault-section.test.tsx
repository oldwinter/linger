import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  CredentialVaultEntrySummary,
  CredentialVaultRevealedSecret,
  DesktopCredentialVaultBridge,
} from "./desktop-bridge";
import { LocalCredentialVaultSection } from "./local-credential-vault-section";

afterEach(() => {
  cleanup();
});

function makeEntries(): CredentialVaultEntrySummary[] {
  return [
    {
      vault_ref: "vault_erp_prod",
      kind: "login",
      title: "ERP Production",
      domains: ["erp.acme.com"],
      tags: ["work", "finance"],
      allow_agent_read: false,
      available_fields: ["username", "password"],
      created_at: "2026-12-14T00:00:00Z",
      updated_at: "2026-12-14T00:00:00Z",
    },
    {
      vault_ref: "vault_github_2fa",
      kind: "totp",
      title: "GitHub Authenticator",
      domains: ["github.com"],
      tags: ["dev"],
      allow_agent_read: false,
      available_fields: ["totp_code"],
      issuer: "GitHub",
      totp_digits: 6,
      totp_period: 30,
      totp_algorithm: "SHA1",
      created_at: "2026-12-14T00:00:00Z",
      updated_at: "2026-12-14T00:00:00Z",
    },
    {
      vault_ref: "vault_contact_work",
      kind: "contact",
      title: "Work Contact",
      domains: ["*.acme.com"],
      tags: ["profile"],
      allow_agent_read: false,
      available_fields: ["full_name", "email", "phone"],
      created_at: "2026-12-14T00:00:00Z",
      updated_at: "2026-12-14T00:00:00Z",
    },
  ];
}

function makeBridge(
  initialEntries: CredentialVaultEntrySummary[] = makeEntries(),
): DesktopCredentialVaultBridge {
  let entries = [...initialEntries];
  return {
    status: vi.fn(async () => ({
      available: true,
      storageBackend: "safe_storage" as const,
      locked: false,
      entryCount: entries.length,
    })),
    list: vi.fn(async () => [...entries]),
    save: vi.fn(async (input) => {
      const created: CredentialVaultEntrySummary = {
        vault_ref: input.vault_ref ?? "vault_new_entry",
        kind: input.kind,
        title: input.title,
        domains: input.domains,
        tags: input.tags,
        allow_agent_read: Boolean(input.allow_agent_read),
        available_fields:
          input.kind === "login"
            ? ["username", "password"]
            : input.kind === "totp"
              ? ["totp_code"]
              : Object.keys(input.contact_fields ?? {}),
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:00Z",
      };
      entries = [
        ...entries.filter((e) => e.vault_ref !== created.vault_ref),
        created,
      ];
      return created;
    }),
    reveal: vi.fn(async (vaultRef): Promise<CredentialVaultRevealedSecret> => {
      if (vaultRef === "vault_github_2fa") {
        return {
          vault_ref: vaultRef,
          kind: "totp",
          totp_secret: "JBSWY3DPEHPK3PXP",
          totp_code: "942870",
          totp_remaining_seconds: 18,
          totp_period: 30,
        };
      }
      return {
        vault_ref: vaultRef,
        kind: "login",
        username: "alice@acme.com",
        password: "VaultRevealedPassword!99",
      };
    }),
    delete: vi.fn(async (vaultRef) => {
      entries = entries.filter((e) => e.vault_ref !== vaultRef);
      return { ok: true };
    }),
    clearAll: vi.fn(async () => {
      const removedCount = entries.length;
      entries = [];
      return { ok: true, removedCount };
    }),
    submitSecureForm: vi.fn(async () => ({ status: "filled" as const })),
  };
}

describe("LocalCredentialVaultSection", () => {
  it("shows Desktop-only notice when Desktop vault bridge is unavailable", () => {
    render(<LocalCredentialVaultSection bridgeOverride={null} />);
    expect(screen.getByText("Available in LingerX Desktop")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add entry" })).toBeNull();
  });

  it("lists login, TOTP, and contact entries, filters by kind/search, and supports manual reveal/hide verification", async () => {
    const bridge = makeBridge();
    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);

    await waitFor(() => {
      expect(screen.getByText("ERP Production")).toBeTruthy();
    });
    expect(screen.getByText("GitHub Authenticator")).toBeTruthy();
    expect(screen.getByText("Work Contact")).toBeTruthy();
    expect(screen.getByText("3 entries")).toBeTruthy();
    expect(screen.getByText("Electron safeStorage · OS Keychain")).toBeTruthy();

    // Reveal login entry manually, verify secret displays, then Hide clears it.
    const revealButtons = screen.getAllByRole("button", { name: "Reveal" });
    fireEvent.click(revealButtons[0]!);
    await waitFor(() => {
      expect(screen.getByText("VaultRevealedPassword!99")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByText("VaultRevealedPassword!99")).toBeNull();

    // Filter to 2FA / TOTP and reveal live 6-digit code.
    fireEvent.click(screen.getByRole("button", { name: "2FA / TOTP" }));
    expect(screen.queryByText("ERP Production")).toBeNull();
    expect(screen.getByText("GitHub Authenticator")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Reveal" }));
    await waitFor(() => {
      expect(screen.getByText("942870")).toBeTruthy();
    });
    expect(screen.getByText("Refreshes in 18s")).toBeTruthy();
  });

  it("supports creating a contact entry (default fill-only), deleting an entry, and one-click clear all", async () => {
    const bridge = makeBridge();
    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);

    await waitFor(() => {
      expect(screen.getByText("ERP Production")).toBeTruthy();
    });

    // Open Add entry dialog and save a new contact entry with allow_agent_read unchecked by default.
    fireEvent.click(screen.getByRole("button", { name: "Add entry" }));
    fireEvent.click(screen.getByRole("radio", { name: "Contact & form" }));
    fireEvent.change(screen.getByLabelText("Entry name"), {
      target: { value: "Billing Profile" },
    });
    fireEvent.change(screen.getByLabelText(/^Bound site domains/), {
      target: { value: "billing.acme.com" },
    });
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "billing@acme.com" },
    });
    const allowCheckbox = screen.getByRole("checkbox");
    expect((allowCheckbox as HTMLInputElement).checked).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Save encrypted" }));
    await waitFor(() => {
      expect(bridge.save).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "contact",
          title: "Billing Profile",
          domains: ["billing.acme.com"],
          allow_agent_read: false,
          contact_fields: { email: "billing@acme.com" },
        }),
      );
    });

    // Delete one entry with inline confirmation.
    fireEvent.click(
      screen.getByRole("button", { name: "Delete ERP Production" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => {
      expect(bridge.delete).toHaveBeenCalledWith("vault_erp_prod");
    });

    // One-click Clear All with confirmation banner.
    fireEvent.click(screen.getByRole("button", { name: "Clear vault" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete everything" }));
    await waitFor(() => {
      expect(bridge.clearAll).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText("No vault entries yet")).toBeTruthy();
  });
});
