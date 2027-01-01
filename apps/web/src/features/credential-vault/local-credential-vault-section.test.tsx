import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import uxA11yW1ZhCN from "@/i18n/locales/lingerx/ux-a11y-w1.zh-CN.json";
import uxA11yW2ZhCN from "@/i18n/locales/lingerx/ux-a11y-w2.zh-CN.json";
import uxResilienceSecurityZhCN from "@/i18n/locales/lingerx/ux-resilience-security.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";

import { CredentialVaultEntryDialog } from "./credential-vault-entry-dialog";
import type {
  CredentialVaultEntrySummary,
  CredentialVaultRevealedSecret,
  DesktopCredentialVaultBridge,
} from "./desktop-bridge";
import { LocalCredentialVaultSection } from "./local-credential-vault-section";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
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
  it.each(["en", "zh-CN"] as const)(
    "hides offline IPC details across retries and recovers in %s",
    async (language) => {
      await setLanguage(language);
      const offline =
        language === "zh-CN"
          ? zhCN.credentialVault.serviceUnavailable
          : "Cannot reach the local service. Make sure it is running and try again.";
      const retry =
        language === "zh-CN" ? zhCN.credentialVault.retryAction : "Retry";
      const bridge = makeBridge();
      for (const code of ["ENOENT", "ECONNREFUSED"]) {
        vi.mocked(bridge.list).mockRejectedValueOnce(
          new Error(
            `Error invoking remote method 'credential-vault.list': DaemonControlRequestError: connect ${code} /fictional/demo/local-service.sock`,
          ),
        );
      }
      render(<LocalCredentialVaultSection bridgeOverride={bridge} />);

      for (const attempt of [1, 2]) {
        const alert = await screen.findByRole("alert");
        expect(bridge.list).toHaveBeenCalledTimes(attempt);
        expect(alert.textContent).not.toMatch(
          /credential-vault|DaemonControlRequestError|ENOENT|ECONNREFUSED|\/fictional|\.sock/,
        );
        expect(alert.textContent).toBe(offline);
        fireEvent.click(screen.getByRole("button", { name: retry }));
      }
      expect(await screen.findByText("ERP Production")).toBeVisible();
      expect(bridge.status).toHaveBeenCalledTimes(3);
      expect(bridge.list).toHaveBeenCalledTimes(3);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: retry })).toBeNull();
    },
  );

  it("uses structured daemon errors and never renders unknown bridge details", async () => {
    const bridge = makeBridge();
    vi.mocked(bridge.status)
      .mockRejectedValueOnce({ kind: "daemon_offline" })
      .mockRejectedValueOnce(
        new Error("credential-vault.status: /fictional/demo/key"),
      );
    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Cannot reach the local service. Make sure it is running and try again.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Unable to load Local Secure Vault.",
    );
  });

  it("keeps bridge details out of degraded status, reveal and save errors", async () => {
    const bridge = makeBridge();
    const detail =
      "DaemonControlRequestError: connect ENOENT /fictional/demo/local-service.sock";
    vi.mocked(bridge.status).mockResolvedValue({
      ...(await bridge.status()),
      degradedReason: detail,
    });
    vi.mocked(bridge.reveal).mockRejectedValue(new Error(detail));
    vi.mocked(bridge.save).mockRejectedValue(new Error(detail));
    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
    const offline =
      "Cannot reach the local service. Make sure it is running and try again.";
    expect(await screen.findByText("ERP Production")).toBeVisible();
    expect(screen.queryByText(detail)).toBeNull();
    expect(screen.getByText(offline)).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Reveal ERP Production" }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(offline);
    fireEvent.click(screen.getByRole("button", { name: "Add entry" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Entry name"), {
      target: { value: "Demo" },
    });
    fireEvent.change(dialog.getByLabelText(/^Bound site domains/), {
      target: { value: "demo.invalid" },
    });
    fireEvent.change(dialog.getByLabelText("Password"), {
      target: { value: "fictional" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Save encrypted" }));
    expect((await dialog.findByRole("alert")).textContent).toBe(offline);
    expect(dialog.getByLabelText("Password")).toHaveValue("fictional");
  });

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
    fireEvent.click(
      screen.getByRole("button", { name: "Reveal ERP Production" }),
    );
    await waitFor(() => {
      expect(screen.getByText("VaultRevealedPassword!99")).toBeTruthy();
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Mask ERP Production" }),
    );
    expect(screen.queryByText("VaultRevealedPassword!99")).toBeNull();

    // Filter to 2FA / TOTP and reveal live 6-digit code.
    fireEvent.click(screen.getByRole("button", { name: "2FA / TOTP" }));
    expect(screen.queryByText("ERP Production")).toBeNull();
    expect(screen.getByText("GitHub Authenticator")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Reveal GitHub Authenticator" }),
    );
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
    fireEvent.click(
      screen.getByRole("button", { name: "Confirm delete ERP Production" }),
    );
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

  it("survives null list, [null] items, null domains, and unknown forward kind without crashing (#1552)", async () => {
    const nullListBridge = makeBridge([]);
    vi.mocked(nullListBridge.list).mockResolvedValueOnce(null as never);
    const v1 = render(
      <LocalCredentialVaultSection bridgeOverride={nullListBridge} />,
    );
    expect(await screen.findByText("No vault entries yet")).toBeTruthy();
    v1.unmount();

    const chaosBridge = makeBridge([]);
    vi.mocked(chaosBridge.list).mockResolvedValue([
      null as never,
      {
        vault_ref: "vault_passkey_1",
        kind: "passkey" as never,
        title: "Passkey Future",
        domains: null as never,
        tags: null as never,
        allow_agent_read: false,
        available_fields: [],
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:00Z",
      },
    ]);
    render(<LocalCredentialVaultSection bridgeOverride={chaosBridge} />);
    expect(await screen.findByText("Passkey Future")).toBeTruthy();
    expect(screen.getByText("Other credential")).toBeTruthy();
  });

  it("localizes revealed contact field labels, enforces sync useRef locks on all vault mutations, and never leaks password to HTML value attribute (#1553)", async () => {
    let revealResolve!: (v: CredentialVaultRevealedSecret) => void;
    let saveResolve!: (v: CredentialVaultEntrySummary) => void;
    let deleteResolve!: (v: { ok: boolean }) => void;
    let clearResolve!: (v: { ok: boolean; removedCount: number }) => void;
    const bridge = makeBridge();
    vi.mocked(bridge.reveal).mockImplementation(
      () =>
        new Promise((resolve) => {
          revealResolve = resolve;
        }),
    );
    vi.mocked(bridge.save).mockImplementation(
      () =>
        new Promise((resolve) => {
          saveResolve = resolve;
        }),
    );
    vi.mocked(bridge.delete).mockImplementation(
      () =>
        new Promise((resolve) => {
          deleteResolve = resolve;
        }),
    );
    vi.mocked(bridge.clearAll).mockImplementation(
      () =>
        new Promise((resolve) => {
          clearResolve = resolve;
        }),
    );

    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
    await screen.findByText("Work Contact");

    // 1. Same-tick double-click Reveal calls bridge.reveal once & localizes contact fields
    const revealWorkContact = screen.getByRole("button", {
      name: "Reveal Work Contact",
    });
    revealWorkContact.click();
    revealWorkContact.click();
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(1));
    revealResolve({
      vault_ref: "vault_contact_work",
      kind: "contact",
      contact_fields: {
        full_name: "Alice Zhang",
        email: "alice@acme.com",
        phone: "13800138000",
        postal_code: "100000",
      },
    });
    expect(await screen.findByText("Full name")).toBeTruthy();
    expect(screen.getByText("Postal code")).toBeTruthy();
    expect(screen.queryByText("full_name")).toBeNull();
    expect(screen.queryByText("postal_code")).toBeNull();

    // 2. Same-tick double-click Edit calls bridge.reveal once
    vi.mocked(bridge.reveal).mockClear();
    const editErp = screen.getByRole("button", { name: "Edit ERP Production" });
    editErp.click();
    editErp.click();
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(1));
    revealResolve({
      vault_ref: "vault_erp_prod",
      kind: "login",
      username: "alice@acme.com",
      password: "VaultRevealedPassword!99",
    });

    // 3. Password input stays uncontrolled (never written to HTML value attribute), has spellCheck=false & data-1p-ignore, and locks same-tick double-submit
    const passwordInput =
      await screen.findByLabelText<HTMLInputElement>("Password");
    expect(passwordInput.getAttribute("data-1p-ignore")).toBe("true");
    expect(passwordInput.getAttribute("spellcheck")).toBe("false");
    const secretPw = "VaultDialogUltraSecret!77";
    fireEvent.change(passwordInput, { target: { value: secretPw } });
    expect(passwordInput.getAttribute("value")).toBeNull();
    expect(document.documentElement.outerHTML).not.toContain(secretPw);

    const saveBtn = screen.getByRole("button", { name: "Save encrypted" });
    saveBtn.click();
    saveBtn.click();
    await waitFor(() => expect(bridge.save).toHaveBeenCalledTimes(1));
    saveResolve(makeEntries()[0]!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // 4. Same-tick double-click Confirm delete calls bridge.delete once
    fireEvent.click(
      screen.getByRole("button", { name: "Delete ERP Production" }),
    );
    const confirmDeleteBtn = screen.getByRole("button", {
      name: "Confirm delete ERP Production",
    });
    confirmDeleteBtn.click();
    confirmDeleteBtn.click();
    await waitFor(() => expect(bridge.delete).toHaveBeenCalledTimes(1));
    deleteResolve({ ok: true });
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Confirm delete ERP Production" }),
      ).toBeNull(),
    );

    // 5. Same-tick double-click Delete everything calls bridge.clearAll once
    fireEvent.click(screen.getByRole("button", { name: "Clear vault" }));
    const confirmClearBtn = screen.getByRole("button", {
      name: "Delete everything",
    });
    confirmClearBtn.click();
    confirmClearBtn.click();
    await waitFor(() => expect(bridge.clearAll).toHaveBeenCalledTimes(1));
    clearResolve({ ok: true, removedCount: 2 });
  });

  it.each(["en", "zh-CN"] as const)(
    "scopes Reveal/Edit/Delete/Confirm/Cancel buttons per entry with safe empty-title fallbacks (%s)",
    async (language) => {
      await setLanguage(language);
      const zh = language === "zh-CN";
      const bridge = makeBridge([
        ...makeEntries().slice(0, 2),
        {
          vault_ref: "vault_blank_title",
          kind: "login",
          title: "   ",
          domains: ["blank.example.com"],
          tags: [],
          allow_agent_read: false,
          available_fields: ["username", "password"],
          created_at: "2026-12-14T00:00:00Z",
          updated_at: "2026-12-14T00:00:00Z",
        },
      ]);

      render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
      await screen.findByText("ERP Production");

      const erpRow = document.querySelector<HTMLElement>(
        '[data-vault-ref="vault_erp_prod"]',
      )!;
      const ghRow = document.querySelector<HTMLElement>(
        '[data-vault-ref="vault_github_2fa"]',
      )!;
      const blankRow = document.querySelector<HTMLElement>(
        '[data-vault-ref="vault_blank_title"]',
      )!;

      const visibleReveal = zh ? zhCN.credentialVault.revealAction : "Reveal";
      const visibleEdit = zh ? zhCN.credentialVault.editAction : "Edit";
      const visibleDelete = zh ? zhCN.credentialVault.deleteAction : "Delete";
      const visibleConfirmDelete = zh
        ? zhCN.credentialVault.deleteConfirmAction
        : "Confirm delete";
      const visibleCancel = zh ? zhCN.credentialVault.cancelAction : "Cancel";

      const expectedReveal = (title: string) =>
        zh
          ? uxA11yW1ZhCN.uxA11yW1.revealCredentialTarget.replace(
              "{title}",
              title,
            )
          : `Reveal ${title}`;
      const expectedEdit = (title: string) =>
        zh
          ? uxA11yW1ZhCN.uxA11yW1.editCredentialTarget.replace("{title}", title)
          : `Edit ${title}`;
      const expectedDelete = (title: string) =>
        zh
          ? uxA11yW1ZhCN.uxA11yW1.deleteCredentialTarget.replace(
              "{title}",
              title,
            )
          : `Delete ${title}`;
      const expectedConfirmDelete = (title: string) =>
        zh
          ? uxA11yW1ZhCN.uxA11yW1.confirmDeleteCredentialTarget.replace(
              "{title}",
              title,
            )
          : `Confirm delete ${title}`;
      const expectedCancel = (title: string) =>
        zh
          ? uxA11yW2ZhCN.uxA11yW2.actionOnTarget
              .replace("{action}", visibleCancel)
              .replace("{target}", title)
          : `${visibleCancel}: ${title}`;

      for (const [row, title] of [
        [erpRow, "ERP Production"],
        [ghRow, "GitHub Authenticator"],
      ] as const) {
        const revealBtn = within(row).getByRole("button", {
          name: expectedReveal(title),
        });
        const editBtn = within(row).getByRole("button", {
          name: expectedEdit(title),
        });
        const deleteBtn = within(row).getByRole("button", {
          name: expectedDelete(title),
        });
        expect(revealBtn.textContent?.trim()).toBe(visibleReveal);
        expect(editBtn.textContent?.trim()).toBe(visibleEdit);
        expect(deleteBtn.textContent?.trim()).toBe(visibleDelete);

        fireEvent.click(deleteBtn);
        const confirmBtn = within(row).getByRole("button", {
          name: expectedConfirmDelete(title),
        });
        const cancelBtn = within(row).getByRole("button", {
          name: expectedCancel(title),
        });
        expect(confirmBtn.textContent?.trim()).toBe(visibleConfirmDelete);
        expect(cancelBtn.textContent?.trim()).toBe(visibleCancel);
        fireEvent.click(cancelBtn);
      }

      // Blank title safely falls back to base labels without dangling spaces or undefined.
      const blankReveal = within(blankRow).getByRole("button", {
        name: visibleReveal,
      });
      const blankEdit = within(blankRow).getByRole("button", {
        name: visibleEdit,
      });
      const blankDelete = within(blankRow).getByRole("button", {
        name: visibleDelete,
      });
      expect(blankReveal).toHaveAttribute("aria-label", visibleReveal);
      expect(blankEdit).toHaveAttribute("aria-label", visibleEdit);
      expect(blankDelete).toHaveAttribute("aria-label", visibleDelete);
      fireEvent.click(blankDelete);
      const blankConfirm = within(blankRow).getByRole("button", {
        name: visibleConfirmDelete,
      });
      const blankCancel = within(blankRow).getByRole("button", {
        name: visibleCancel,
      });
      expect(blankConfirm).toHaveAttribute("aria-label", visibleConfirmDelete);
      expect(blankCancel.getAttribute("aria-label")).toBeNull();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "handles null and malformed bridge.save() results inside try without crashing Settings in %s",
    async (language) => {
      await setLanguage(language);
      const expectedError =
        language === "zh-CN"
          ? uxResilienceSecurityZhCN.uxResilienceSecurity
              .vaultSaveFailedFallback
          : "Could not save this entry. Your typed values were kept so you can try again.";
      const bridge = makeBridge();
      vi.mocked(bridge.save)
        .mockResolvedValueOnce(null as never)
        .mockResolvedValueOnce({ vault_ref: "   " } as never);

      render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
      expect(await screen.findByText("ERP Production")).toBeVisible();

      fireEvent.click(
        screen.getByRole("button", {
          name:
            language === "zh-CN" ? zhCN.credentialVault.addEntry : "Add entry",
        }),
      );
      const dialog = within(screen.getByRole("dialog"));
      fireEvent.change(
        dialog.getByLabelText(
          language === "zh-CN" ? zhCN.credentialVault.labelTitle : "Entry name",
        ),
        { target: { value: "Null Return Entry" } },
      );
      fireEvent.change(
        dialog.getByLabelText(
          language === "zh-CN"
            ? new RegExp(`^${zhCN.credentialVault.labelDomains}`)
            : /^Bound site domains/,
        ),
        { target: { value: "null-return.example.com" } },
      );
      const passwordInput = dialog.getByLabelText<HTMLInputElement>(
        language === "zh-CN" ? zhCN.credentialVault.labelPassword : "Password",
      );
      fireEvent.change(passwordInput, { target: { value: "KeepMeSafe!99" } });

      const saveBtn = dialog.getByRole("button", {
        name:
          language === "zh-CN"
            ? zhCN.credentialVault.saveAction
            : "Save encrypted",
      });

      for (const attempt of [1, 2]) {
        fireEvent.click(saveBtn);
        const alert = await dialog.findByRole("alert");
        expect(bridge.save).toHaveBeenCalledTimes(attempt);
        expect(alert.textContent).toBe(expectedError);
        expect(alert.textContent).not.toMatch(/Cannot read propert|TypeError/i);
        expect(passwordInput.value).toBe("KeepMeSafe!99");
      }
      expect(screen.getByText("ERP Production")).toBeVisible();
    },
  );

  it("deduplicates same-tick double-click on Retry via synchronous useRef lock and unlocks cleanly after settlement", async () => {
    const bridge = makeBridge();
    let resolveStatus!: (v: Awaited<ReturnType<typeof bridge.status>>) => void;
    let resolveList!: (v: Awaited<ReturnType<typeof bridge.list>>) => void;

    vi.mocked(bridge.list).mockRejectedValueOnce(
      new Error("connect ENOENT /synthetic/qa-host/local-service.sock"),
    );

    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
    await screen.findByRole("alert");
    const statusBefore = vi.mocked(bridge.status).mock.calls.length;
    const listBefore = vi.mocked(bridge.list).mock.calls.length;

    vi.mocked(bridge.status).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        }),
    );
    vi.mocked(bridge.list).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve;
        }),
    );

    const retryBtn = screen.getByRole("button", { name: "Retry" });
    retryBtn.click();
    retryBtn.click();

    await waitFor(() => {
      expect(vi.mocked(bridge.status).mock.calls.length - statusBefore).toBe(1);
      expect(vi.mocked(bridge.list).mock.calls.length - listBefore).toBe(1);
    });

    resolveStatus({
      available: true,
      storageBackend: "safe_storage",
      locked: false,
      entryCount: 3,
    });
    resolveList(makeEntries());

    expect(await screen.findByText("ERP Production")).toBeVisible();
    expect(vi.mocked(bridge.status).mock.calls.length - statusBefore).toBe(1);
    expect(vi.mocked(bridge.list).mock.calls.length - listBefore).toBe(1);
  });

  it("tolerates null or refused status, reveal, delete, and clearAll bridge responses without crashing", async () => {
    const bridge = makeBridge();
    vi.mocked(bridge.status).mockResolvedValueOnce(null as never);
    vi.mocked(bridge.reveal).mockResolvedValueOnce(null as never);
    vi.mocked(bridge.delete).mockResolvedValueOnce({ ok: false });
    vi.mocked(bridge.clearAll).mockResolvedValueOnce({
      ok: false,
      removedCount: 0,
    });

    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
    expect(await screen.findByText("ERP Production")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Reveal ERP Production" }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not complete the vault action. Please try again.",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Delete ERP Production" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Confirm delete ERP Production" }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not complete the vault action. Please try again.",
    );
    expect(screen.getByText("ERP Production")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Clear vault" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete everything" }));
    expect(
      await screen.findByText(
        "Could not complete the vault action. Please try again.",
      ),
    ).toBeVisible();
    expect(screen.getByText("ERP Production")).toBeVisible();
  });

  it("blocks dialog dismissal while a save is pending and never lets an unmounted dialog close or discard a second entry", async () => {
    const savedTitles: string[] = [];
    let resolveFirstSave!: (entry: CredentialVaultEntrySummary) => void;
    const bridge = makeBridge();
    vi.mocked(bridge.save)
      .mockImplementationOnce(
        (input) =>
          new Promise((resolve) => {
            savedTitles.push(input.title);
            resolveFirstSave = resolve;
          }),
      )
      .mockImplementationOnce(async (input) => {
        savedTitles.push(input.title);
        return {
          ...makeEntries()[0]!,
          vault_ref: "vault_second_entry",
          title: input.title,
          domains: input.domains,
        };
      });

    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
    await screen.findByText("ERP Production");

    fireEvent.click(screen.getByRole("button", { name: "Add entry" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Entry name"), {
      target: { value: "QA Vault" },
    });
    fireEvent.change(dialog.getByLabelText(/^Bound site domains/), {
      target: { value: "qa.example.com" },
    });
    fireEvent.change(dialog.getByLabelText("Password"), {
      target: { value: "FirstSecret!1" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Save encrypted" }));

    await waitFor(() => expect(bridge.save).toHaveBeenCalledTimes(1));
    // Header Close and footer Cancel MUST both be disabled while saving so
    // the dialog cannot be dismissed mid-save and drop a subsequent entry.
    const closeBtn = dialog.getByRole("button", { name: "Close" });
    const cancelBtn = dialog.getByRole("button", { name: "Cancel" });
    expect(closeBtn).toBeDisabled();
    expect(cancelBtn).toBeDisabled();
    fireEvent.click(closeBtn);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    resolveFirstSave({
      ...makeEntries()[0]!,
      vault_ref: "vault_qa",
      title: "QA Vault",
      domains: ["qa.example.com"],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Add entry" }));
    const secondDialog = within(screen.getByRole("dialog"));
    fireEvent.change(secondDialog.getByLabelText("Entry name"), {
      target: { value: "Second entry" },
    });
    fireEvent.change(secondDialog.getByLabelText(/^Bound site domains/), {
      target: { value: "second.example.com" },
    });
    fireEvent.change(secondDialog.getByLabelText("Password"), {
      target: { value: "SecondSecret!2" },
    });
    fireEvent.click(
      secondDialog.getByRole("button", { name: "Save encrypted" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(savedTitles).toEqual(["QA Vault", "Second entry"]);

    // Standalone dialog unmount guard: settling a pending save after unmount
    // must never invoke onClose (which could close a newly opened dialog).
    let resolveDetached!: (entry: CredentialVaultEntrySummary) => void;
    const onClose = vi.fn();
    const detached = render(
      <CredentialVaultEntryDialog
        editingEntry={null}
        onClose={onClose}
        onSave={() =>
          new Promise((resolve) => {
            resolveDetached = resolve;
          })
        }
      />,
    );
    const detachedDialog = within(screen.getByRole("dialog"));
    fireEvent.change(detachedDialog.getByLabelText("Entry name"), {
      target: { value: "Detached" },
    });
    fireEvent.change(detachedDialog.getByLabelText(/^Bound site domains/), {
      target: { value: "detached.example.com" },
    });
    fireEvent.click(
      detachedDialog.getByRole("button", { name: "Save encrypted" }),
    );
    await waitFor(() =>
      expect(
        detachedDialog.getByRole("button", { name: "Close" }),
      ).toBeDisabled(),
    );
    detached.unmount();
    resolveDetached(makeEntries()[0]!);
    await Promise.resolve();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("rejects mismatched or malformed reveal payloads and blocks Edit from opening without valid revealed state", async () => {
    const bridge = makeBridge();
    vi.mocked(bridge.reveal)
      .mockResolvedValueOnce({
        vault_ref: "vault_other",
        kind: "login",
        password: "synthetic-other-secret",
      })
      .mockResolvedValueOnce({
        vault_ref: "vault_erp_prod",
        kind: "totp",
        totp_code: "123456",
      })
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({
        vault_ref: "vault_other",
        kind: "login",
        username: "other@acme.com",
        notes: "wrong entry notes",
      });

    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
    await screen.findByText("ERP Production");

    // 1. Cross-entry reveal payload must never display another entry's secret.
    fireEvent.click(
      screen.getByRole("button", { name: "Reveal ERP Production" }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not complete the vault action. Please try again.",
    );
    expect(
      document.querySelector(
        '[data-credential-vault-revealed="vault_erp_prod"]',
      ),
    ).toBeNull();
    expect(screen.queryByText("synthetic-other-secret")).toBeNull();

    // 2. Kind-mismatched reveal payload fails closed too.
    fireEvent.click(
      screen.getByRole("button", { name: "Reveal ERP Production" }),
    );
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("123456")).toBeNull();

    // 3. Edit with reveal() -> null fails closed (never opens dialog that could erase private notes).
    fireEvent.click(
      screen.getByRole("button", { name: "Edit ERP Production" }),
    );
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe(
      "Could not complete the vault action. Please try again.",
    );

    // 4. Edit with cross-entry vault_ref fails closed too.
    fireEvent.click(
      screen.getByRole("button", { name: "Edit ERP Production" }),
    );
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(4));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(bridge.save).not.toHaveBeenCalled();
  });

  it("isolates late save and delete mutations when switching bridge instances so old entries never replace the active bridge", async () => {
    const entryA = makeEntries()[0]!;
    const entryB: CredentialVaultEntrySummary = {
      ...entryA,
      vault_ref: "vault_b_current",
      title: "B current",
      domains: ["b.example.com"],
    };

    // Case 1: pending save on bridge A settles after switching to bridge B.
    let resolveSaveA!: (entry: CredentialVaultEntrySummary) => void;
    const bridgeA1 = makeBridge([entryA]);
    vi.mocked(bridgeA1.save).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSaveA = resolve;
        }),
    );
    const bridgeB1 = makeBridge([entryB]);

    const view1 = render(
      <LocalCredentialVaultSection bridgeOverride={bridgeA1} />,
    );
    await screen.findByText("ERP Production");
    fireEvent.click(screen.getByRole("button", { name: "Add entry" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Entry name"), {
      target: { value: "Late Save A" },
    });
    fireEvent.change(dialog.getByLabelText(/^Bound site domains/), {
      target: { value: "a.example.com" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Save encrypted" }));
    await waitFor(() => expect(bridgeA1.save).toHaveBeenCalledTimes(1));

    view1.rerender(<LocalCredentialVaultSection bridgeOverride={bridgeB1} />);
    expect(await screen.findByText("B current")).toBeVisible();

    resolveSaveA(entryA);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bridgeA1.list).toHaveBeenCalledTimes(1);
    expect(bridgeB1.list).toHaveBeenCalledTimes(1);
    expect(screen.getByText("B current")).toBeVisible();
    expect(screen.queryByText("ERP Production")).toBeNull();
    view1.unmount();

    // Case 2: pending delete on bridge A settles after switching to bridge B.
    let resolveDeleteA!: (res: { ok: boolean }) => void;
    const bridgeA2 = makeBridge([entryA]);
    vi.mocked(bridgeA2.delete).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDeleteA = resolve;
        }),
    );
    const bridgeB2 = makeBridge([entryB]);

    const view2 = render(
      <LocalCredentialVaultSection bridgeOverride={bridgeA2} />,
    );
    await screen.findByText("ERP Production");
    fireEvent.click(
      screen.getByRole("button", { name: "Delete ERP Production" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Confirm delete ERP Production" }),
    );
    await waitFor(() => expect(bridgeA2.delete).toHaveBeenCalledTimes(1));

    view2.rerender(<LocalCredentialVaultSection bridgeOverride={bridgeB2} />);
    expect(await screen.findByText("B current")).toBeVisible();

    resolveDeleteA({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bridgeA2.list).toHaveBeenCalledTimes(1);
    expect(bridgeB2.list).toHaveBeenCalledTimes(1);
    expect(screen.getByText("B current")).toBeVisible();
    expect(screen.queryByText("ERP Production")).toBeNull();
  });

  it("ignores a delayed Edit reveal that settles after the user opened Add entry so the newer draft is never replaced", async () => {
    let resolveEditReveal!: (secret: CredentialVaultRevealedSecret) => void;
    const bridge = makeBridge();
    vi.mocked(bridge.reveal).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveEditReveal = resolve;
        }),
    );

    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
    await screen.findByText("ERP Production");

    // 1. Start Edit on ERP Production and hold its reveal promise.
    fireEvent.click(
      screen.getByRole("button", { name: "Edit ERP Production" }),
    );
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(1));

    // 2. Open Add entry and type a new draft before the Edit reveal settles.
    fireEvent.click(screen.getByRole("button", { name: "Add entry" }));
    const dialog = within(screen.getByRole("dialog"));
    const titleInput = dialog.getByLabelText<HTMLInputElement>("Entry name");
    const domainsInput =
      dialog.getByLabelText<HTMLInputElement>(/^Bound site domains/);
    const passwordInput = dialog.getByLabelText<HTMLInputElement>("Password");

    fireEvent.change(titleInput, { target: { value: "Second entry" } });
    fireEvent.change(domainsInput, { target: { value: "second.example.com" } });
    fireEvent.change(passwordInput, { target: { value: "DraftPassword!42" } });

    // 3. Resolve the stale Edit reveal with a valid login payload.
    resolveEditReveal({
      vault_ref: "vault_erp_prod",
      kind: "login",
      username: "alice@acme.com",
      password: "VaultRevealedPassword!99",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Add dialog draft must remain completely untouched.
    expect(titleInput.value).toBe("Second entry");
    expect(passwordInput.value).toBe("DraftPassword!42");
    expect(bridge.save).not.toHaveBeenCalled();

    // Saving still submits the Add draft cleanly.
    fireEvent.click(dialog.getByRole("button", { name: "Save encrypted" }));
    await waitFor(() =>
      expect(bridge.save).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Second entry",
          domains: ["second.example.com"],
          password: "DraftPassword!42",
        }),
      ),
    );
  });

  it("rejects incomplete reveals, explicit-null fields, partial contact_fields, and missing summary kind on both Reveal and Edit", async () => {
    const entries = [
      ...makeEntries(),
      {
        vault_ref: "vault_missing_kind",
        kind: undefined as never,
        title: "Missing Kind Entry",
        domains: ["missing.example.com"],
        tags: [],
        allow_agent_read: false,
        available_fields: ["username", "password"],
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:00Z",
      },
    ];
    const bridge = makeBridge(entries);
    vi.mocked(bridge.reveal)
      // 1. Empty login payload for row declaring username + password
      .mockResolvedValueOnce({
        vault_ref: "vault_erp_prod",
        kind: "login",
      })
      // 2. Explicit notes: null on Edit
      .mockResolvedValueOnce({
        vault_ref: "vault_erp_prod",
        kind: "login",
        username: "alice@acme.com",
        password: "VaultRevealedPassword!99",
        notes: null as never,
      })
      // 3. Explicit notes: null on Reveal
      .mockResolvedValueOnce({
        vault_ref: "vault_erp_prod",
        kind: "login",
        username: "alice@acme.com",
        password: "VaultRevealedPassword!99",
        notes: null as never,
      })
      // 4. Partial contact_fields missing declared full_name and phone
      .mockResolvedValueOnce({
        vault_ref: "vault_contact_work",
        kind: "contact",
        contact_fields: { email: "contact@example.org" },
      })
      // 5. Same-ref TOTP reveal for entry whose summary kind is missing
      .mockResolvedValueOnce({
        vault_ref: "vault_missing_kind",
        kind: "totp",
        totp_code: "654321",
        totp_secret: "TOTP-only",
      });

    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
    await screen.findByText("Missing Kind Entry");

    // 1. Empty login blocks Edit
    fireEvent.click(
      screen.getByRole("button", { name: "Edit ERP Production" }),
    );
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("alert")).toBeVisible();

    // 2. Explicit notes: null blocks Edit
    fireEvent.click(
      screen.getByRole("button", { name: "Edit ERP Production" }),
    );
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("dialog")).toBeNull();

    // 3. Explicit notes: null blocks Reveal (never renders password)
    fireEvent.click(
      screen.getByRole("button", { name: "Reveal ERP Production" }),
    );
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(3));
    expect(screen.queryByText("VaultRevealedPassword!99")).toBeNull();

    // 4. Partial contact_fields blocks Edit so other contact fields cannot be erased
    fireEvent.click(screen.getByRole("button", { name: "Edit Work Contact" }));
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(4));
    expect(screen.queryByRole("dialog")).toBeNull();

    // 5. Missing summary kind rejects same-ref TOTP reveal
    fireEvent.click(
      screen.getByRole("button", { name: "Reveal Missing Kind Entry" }),
    );
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(5));
    expect(screen.queryByText("TOTP-only")).toBeNull();
    expect(screen.queryByText("654321")).toBeNull();
    expect(bridge.save).not.toHaveBeenCalled();
  });

  it("invalidates a pending Edit immediately on Delete or Clear all and unlocks later Edits even before the stale reveal settles", async () => {
    // 1. Delete held while stale Edit reveal resolves -> row disappears, no dialog opens, no save.
    let resolveEditReveal1!: (secret: CredentialVaultRevealedSecret) => void;
    let resolveDelete1!: (res: { ok: boolean }) => void;
    const entriesAfterDelete = makeEntries().filter(
      (entry) => entry.vault_ref !== "vault_erp_prod",
    );
    const bridge1 = makeBridge();
    vi.mocked(bridge1.reveal).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveEditReveal1 = resolve;
        }),
    );
    vi.mocked(bridge1.delete).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelete1 = resolve;
        }),
    );
    vi.mocked(bridge1.list)
      .mockResolvedValueOnce(makeEntries())
      .mockResolvedValueOnce(entriesAfterDelete);

    const view1 = render(
      <LocalCredentialVaultSection bridgeOverride={bridge1} />,
    );
    await screen.findByText("ERP Production");

    fireEvent.click(
      screen.getByRole("button", { name: "Edit ERP Production" }),
    );
    await waitFor(() => expect(bridge1.reveal).toHaveBeenCalledTimes(1));

    fireEvent.click(
      screen.getByRole("button", { name: "Delete ERP Production" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Confirm delete ERP Production" }),
    );
    await waitFor(() => expect(bridge1.delete).toHaveBeenCalledTimes(1));

    // Stale reveal finishes while delete is still in-flight.
    resolveEditReveal1({
      vault_ref: "vault_erp_prod",
      kind: "login",
      username: "alice@acme.com",
      password: "VaultRevealedPassword!99",
      notes: "ERP private note",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("dialog")).toBeNull();

    resolveDelete1({ ok: true });
    await waitFor(() =>
      expect(screen.queryByText("ERP Production")).toBeNull(),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(bridge1.save).not.toHaveBeenCalled();
    view1.unmount();

    // 2. Clear all held while stale Edit reveal resolves -> vault empties, no dialog opens, no save.
    let resolveEditReveal2!: (secret: CredentialVaultRevealedSecret) => void;
    let resolveClearAll!: (res: { ok: boolean; removedCount: number }) => void;
    const bridge2 = makeBridge();
    vi.mocked(bridge2.reveal).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveEditReveal2 = resolve;
        }),
    );
    vi.mocked(bridge2.clearAll).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClearAll = resolve;
        }),
    );
    vi.mocked(bridge2.list)
      .mockResolvedValueOnce(makeEntries())
      .mockResolvedValueOnce([]);

    const view2 = render(
      <LocalCredentialVaultSection bridgeOverride={bridge2} />,
    );
    await screen.findByText("ERP Production");

    fireEvent.click(
      screen.getByRole("button", { name: "Edit ERP Production" }),
    );
    await waitFor(() => expect(bridge2.reveal).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Clear vault" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete everything" }));
    await waitFor(() => expect(bridge2.clearAll).toHaveBeenCalledTimes(1));

    resolveEditReveal2({
      vault_ref: "vault_erp_prod",
      kind: "login",
      username: "alice@acme.com",
      password: "VaultRevealedPassword!99",
      notes: "ERP private note",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("dialog")).toBeNull();

    resolveClearAll({ ok: true, removedCount: 3 });
    await waitFor(() =>
      expect(screen.queryByText("ERP Production")).toBeNull(),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(bridge2.save).not.toHaveBeenCalled();
    view2.unmount();

    // 3. Opposite order: Delete completes while the invalidated ERP reveal is STILL pending ->
    // clicking Edit on GitHub Authenticator immediately proceeds and opens its dialog cleanly.
    let resolveStaleErpReveal!: (secret: CredentialVaultRevealedSecret) => void;
    const bridge3 = makeBridge();
    vi.mocked(bridge3.reveal)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleErpReveal = resolve;
          }),
      )
      .mockResolvedValueOnce({
        vault_ref: "vault_github_2fa",
        kind: "totp",
        totp_code: "482913",
        totp_secret: "JBSWY3DPEHPK3PXP",
        notes: "GitHub 2FA note",
      });
    vi.mocked(bridge3.list)
      .mockResolvedValueOnce(makeEntries())
      .mockResolvedValueOnce(entriesAfterDelete);

    const view3 = render(
      <LocalCredentialVaultSection bridgeOverride={bridge3} />,
    );
    await screen.findByText("ERP Production");

    fireEvent.click(
      screen.getByRole("button", { name: "Edit ERP Production" }),
    );
    await waitFor(() => expect(bridge3.reveal).toHaveBeenCalledTimes(1));

    fireEvent.click(
      screen.getByRole("button", { name: "Delete ERP Production" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Confirm delete ERP Production" }),
    );
    await waitFor(() =>
      expect(screen.queryByText("ERP Production")).toBeNull(),
    );

    // ERP reveal has NOT settled yet; clicking Edit on GitHub Authenticator must work.
    fireEvent.click(
      screen.getByRole("button", { name: "Edit GitHub Authenticator" }),
    );
    const githubDialog = within(await screen.findByRole("dialog"));
    expect(vi.mocked(bridge3.reveal).mock.calls.map(([ref]) => ref)).toEqual([
      "vault_erp_prod",
      "vault_github_2fa",
    ]);
    expect(githubDialog.getByLabelText("Entry name")).toHaveValue(
      "GitHub Authenticator",
    );

    // Late resolution of the invalidated ERP reveal must not replace or close GitHub's dialog.
    resolveStaleErpReveal({
      vault_ref: "vault_erp_prod",
      kind: "login",
      username: "alice@acme.com",
      password: "VaultRevealedPassword!99",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(githubDialog.getByLabelText("Entry name")).toHaveValue(
      "GitHub Authenticator",
    );
    view3.unmount();
  });

  it("rejects contact entries with missing or malformed available_fields on both Reveal and Edit while preserving valid phone-only contacts", async () => {
    const baseContact = makeEntries()[2]!;
    const invalidVariants: readonly {
      readonly vaultRef: string;
      readonly title: string;
      readonly availableFields: unknown;
    }[] = [
      {
        vaultRef: "vault_contact_absent",
        title: "Contact Absent Fields",
        availableFields: undefined,
      },
      {
        vaultRef: "vault_contact_null",
        title: "Contact Null Fields",
        availableFields: null,
      },
      {
        vaultRef: "vault_contact_string",
        title: "Contact String Fields",
        availableFields: "phone",
      },
      {
        vaultRef: "vault_contact_empty",
        title: "Contact Empty Fields",
        availableFields: [],
      },
      {
        vaultRef: "vault_contact_null_elem",
        title: "Contact Null Elem Fields",
        availableFields: ["email", null],
      },
    ];
    const phoneOnlyContact: CredentialVaultEntrySummary = {
      ...baseContact,
      vault_ref: "vault_contact_phone_only",
      title: "Phone Only Contact",
      available_fields: ["phone"],
    };
    const entries: CredentialVaultEntrySummary[] = [
      ...invalidVariants.map((variant) => {
        const entry = {
          ...baseContact,
          vault_ref: variant.vaultRef,
          title: variant.title,
        } as Record<string, unknown>;
        if (variant.availableFields === undefined) {
          delete entry.available_fields;
        } else {
          entry.available_fields = variant.availableFields;
        }
        return entry as unknown as CredentialVaultEntrySummary;
      }),
      phoneOnlyContact,
    ];

    const bridge = makeBridge(entries);
    vi.mocked(bridge.reveal).mockImplementation(
      async (vaultRef): Promise<CredentialVaultRevealedSecret> => {
        if (vaultRef === "vault_contact_phone_only") {
          return {
            vault_ref: vaultRef,
            kind: "contact",
            contact_fields: { phone: "+1-555-0100" },
            notes: "Phone note",
          };
        }
        return {
          vault_ref: vaultRef,
          kind: "contact",
          contact_fields: { email: "contact@example.org" },
        };
      },
    );

    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
    await screen.findByText("Phone Only Contact");

    let expectedRevealCalls = 0;
    for (const variant of invalidVariants) {
      fireEvent.click(
        screen.getByRole("button", { name: `Reveal ${variant.title}` }),
      );
      expectedRevealCalls += 1;
      await waitFor(() =>
        expect(bridge.reveal).toHaveBeenCalledTimes(expectedRevealCalls),
      );
      expect(screen.queryByText("contact@example.org")).toBeNull();

      fireEvent.click(
        screen.getByRole("button", { name: `Edit ${variant.title}` }),
      );
      expectedRevealCalls += 1;
      await waitFor(() =>
        expect(bridge.reveal).toHaveBeenCalledTimes(expectedRevealCalls),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    }
    expect(bridge.save).not.toHaveBeenCalled();

    // Valid phone-only contact still reveals and opens Edit cleanly.
    fireEvent.click(
      screen.getByRole("button", { name: "Reveal Phone Only Contact" }),
    );
    expect(await screen.findByText("+1-555-0100")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Edit Phone Only Contact" }),
    );
    const editDialog = within(await screen.findByRole("dialog"));
    expect(editDialog.getByLabelText("Phone")).toHaveValue("+1-555-0100");
  });

  it("ignores a stale in-flight Reveal resolving after Save without cancelling an unrelated entry Reveal on Delete", async () => {
    let resolveStaleReveal!: (secret: CredentialVaultRevealedSecret) => void;
    const bridge = makeBridge();
    vi.mocked(bridge.reveal)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleReveal = resolve;
          }),
      )
      .mockResolvedValueOnce({
        vault_ref: "vault_erp_prod",
        kind: "login",
        username: "alice@acme.com",
        password: "OldStalePassword!11",
        notes: "Initial ERP note",
      });
    vi.mocked(bridge.save).mockResolvedValueOnce(makeEntries()[0]!);

    const view1 = render(
      <LocalCredentialVaultSection bridgeOverride={bridge} />,
    );
    await screen.findByText("ERP Production");

    // 1. Start Reveal on ERP Production and hold its promise.
    fireEvent.click(
      screen.getByRole("button", { name: "Reveal ERP Production" }),
    );
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(1));

    // 2. While Reveal is still pending, open Edit, update password, and Save.
    fireEvent.click(
      screen.getByRole("button", { name: "Edit ERP Production" }),
    );
    const editDialog = within(await screen.findByRole("dialog"));
    fireEvent.change(editDialog.getByLabelText("Password"), {
      target: { value: "NewRotatedPassword!99" },
    });
    fireEvent.click(editDialog.getByRole("button", { name: "Save encrypted" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(bridge.save).toHaveBeenCalledTimes(1);

    // 3. Now resolve the earlier in-flight Reveal with the stale password.
    resolveStaleReveal({
      vault_ref: "vault_erp_prod",
      kind: "login",
      username: "alice@acme.com",
      password: "OldStalePassword!11",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("OldStalePassword!11")).toBeNull();
    view1.unmount();

    // 4. Deleting an unrelated entry must NOT invalidate an in-flight Reveal for ERP Production.
    let resolveErpReveal!: (secret: CredentialVaultRevealedSecret) => void;
    const bridge2 = makeBridge();
    vi.mocked(bridge2.reveal).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveErpReveal = resolve;
        }),
    );
    vi.mocked(bridge2.list)
      .mockResolvedValueOnce(makeEntries())
      .mockResolvedValueOnce(
        makeEntries().filter((e) => e.vault_ref !== "vault_github_2fa"),
      );

    const view2 = render(
      <LocalCredentialVaultSection bridgeOverride={bridge2} />,
    );
    await screen.findByText("ERP Production");
    fireEvent.click(
      screen.getByRole("button", { name: "Reveal ERP Production" }),
    );
    await waitFor(() => expect(bridge2.reveal).toHaveBeenCalledTimes(1));

    fireEvent.click(
      screen.getByRole("button", { name: "Delete GitHub Authenticator" }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Confirm delete GitHub Authenticator",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText("GitHub Authenticator")).toBeNull(),
    );

    resolveErpReveal({
      vault_ref: "vault_erp_prod",
      kind: "login",
      username: "alice@acme.com",
      password: "StillValidReveal!77",
    });
    expect(await screen.findByText("StillValidReveal!77")).toBeVisible();
    view2.unmount();
  });

  it("rejects contact entries with illegal Go contact keys while permitting valid custom snake_case keys", async () => {
    const baseContact = makeEntries()[2]!;
    const illegalKey49 = "x".repeat(49);
    const illegalCases = [
      {
        vaultRef: "vault_contact_bad_hyphen",
        title: "Illegal Hyphen Contact",
        key: "bad-field",
      },
      {
        vaultRef: "vault_contact_bad_len49",
        title: "Illegal Long Key Contact",
        key: illegalKey49,
      },
    ] as const;
    const validCustomContact: CredentialVaultEntrySummary = {
      ...baseContact,
      vault_ref: "vault_contact_tax_id",
      title: "Valid Custom Key Contact",
      available_fields: ["email", "tax_id"],
    };
    const entries: CredentialVaultEntrySummary[] = [
      ...illegalCases.map((item) => ({
        ...baseContact,
        vault_ref: item.vaultRef,
        title: item.title,
        available_fields: ["email", item.key],
      })),
      validCustomContact,
    ];
    const bridge = makeBridge(entries);
    vi.mocked(bridge.reveal).mockImplementation(
      async (vaultRef): Promise<CredentialVaultRevealedSecret> => {
        const illegal = illegalCases.find((item) => item.vaultRef === vaultRef);
        if (illegal) {
          return {
            vault_ref: vaultRef,
            kind: "contact",
            contact_fields: {
              email: "contact@example.org",
              [illegal.key]: "illegal-val",
            },
          };
        }
        return {
          vault_ref: vaultRef,
          kind: "contact",
          contact_fields: {
            email: "tax@example.org",
            tax_id: "TX-998877",
          },
          notes: "Valid custom note",
        };
      },
    );

    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
    await screen.findByText("Valid Custom Key Contact");

    let revealCount = 0;
    for (const item of illegalCases) {
      fireEvent.click(
        screen.getByRole("button", { name: `Reveal ${item.title}` }),
      );
      revealCount += 1;
      await waitFor(() =>
        expect(bridge.reveal).toHaveBeenCalledTimes(revealCount),
      );
      expect(screen.queryByText("illegal-val")).toBeNull();
      expect(screen.queryByText("contact@example.org")).toBeNull();

      fireEvent.click(
        screen.getByRole("button", { name: `Edit ${item.title}` }),
      );
      revealCount += 1;
      await waitFor(() =>
        expect(bridge.reveal).toHaveBeenCalledTimes(revealCount),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    }
    expect(bridge.save).not.toHaveBeenCalled();

    // Valid custom key `tax_id` (matches ^[a-z0-9_]{1,48}$) still works end-to-end.
    fireEvent.click(
      screen.getByRole("button", { name: "Reveal Valid Custom Key Contact" }),
    );
    expect(await screen.findByText("TX-998877")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Edit Valid Custom Key Contact" }),
    );
    const editDialog = within(await screen.findByRole("dialog"));
    expect(editDialog.getByLabelText("Email")).toHaveValue("tax@example.org");
  });

  it("blocks contact fields over 4096 UTF-8 bytes, notes over 2048 UTF-8 bytes, and >20 contact keys on both inbound reveal and outbound save", async () => {
    const baseContact = makeEntries()[2]!;
    const twentyCustomKeys = Array.from(
      { length: 20 },
      (_, idx) => `tax_${String(idx).padStart(2, "0")}`,
    );
    const twentyCustomFields = Object.fromEntries(
      twentyCustomKeys.map((key) => [key, `val-${key}`]),
    );
    const cjkChar = "\u754c"; // 3 UTF-8 bytes
    const overMaxFieldUtf8 = cjkChar.repeat(1366); // 4098 bytes (> 4096)
    const maxFieldUtf8 = cjkChar.repeat(1365); // 4095 bytes (<= 4096)
    const overMaxNotesUtf8 = cjkChar.repeat(683); // 2049 bytes (> 2048)

    const entries: CredentialVaultEntrySummary[] = [
      {
        ...baseContact,
        vault_ref: "vault_contact_utf8",
        title: "UTF8 Contact",
        available_fields: ["email", "address"],
      },
      {
        ...baseContact,
        vault_ref: "vault_contact_twenty",
        title: "Twenty Field Contact",
        available_fields: twentyCustomKeys,
      },
      {
        ...baseContact,
        vault_ref: "vault_contact_bad_reveal",
        title: "Oversized Reveal Contact",
        available_fields: ["email", "address"],
      },
    ];
    const bridge = makeBridge(entries);
    vi.mocked(bridge.reveal).mockImplementation(
      async (vaultRef): Promise<CredentialVaultRevealedSecret> => {
        if (vaultRef === "vault_contact_twenty") {
          return {
            vault_ref: vaultRef,
            kind: "contact",
            contact_fields: twentyCustomFields,
          };
        }
        if (vaultRef === "vault_contact_bad_reveal") {
          return {
            vault_ref: vaultRef,
            kind: "contact",
            contact_fields: {
              email: "ok@example.org",
              address: overMaxFieldUtf8,
            },
          };
        }
        return {
          vault_ref: vaultRef,
          kind: "contact",
          contact_fields: {
            email: "utf8@example.org",
            address: "100 Main St",
          },
          notes: "Safe note",
        };
      },
    );

    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
    await screen.findByText("UTF8 Contact");

    // 1. Inbound reveal with 4098-byte address fails closed on both Reveal and Edit.
    fireEvent.click(
      screen.getByRole("button", { name: "Reveal Oversized Reveal Contact" }),
    );
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("ok@example.org")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Edit Oversized Reveal Contact" }),
    );
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("dialog")).toBeNull();

    // 2. Outbound edit: 4098-byte address and 2049-byte notes stay open with alert and do NOT call bridge.save.
    fireEvent.click(screen.getByRole("button", { name: "Edit UTF8 Contact" }));
    const utf8Dialog = within(await screen.findByRole("dialog"));
    const addressInput = utf8Dialog.getByLabelText<HTMLInputElement>("Address");
    const notesInput = utf8Dialog.getByLabelText<HTMLTextAreaElement>(
      "Private notes (optional)",
    );
    expect(notesInput.getAttribute("maxlength")).toBeNull();

    fireEvent.change(addressInput, { target: { value: overMaxFieldUtf8 } });
    fireEvent.click(utf8Dialog.getByRole("button", { name: "Save encrypted" }));
    expect(await utf8Dialog.findByRole("alert")).toBeVisible();
    expect(bridge.save).not.toHaveBeenCalled();
    expect(addressInput.value).toBe(overMaxFieldUtf8);

    // Fix address to 4095 bytes (valid), set notes to 2049 bytes (invalid) -> still blocked!
    fireEvent.change(addressInput, { target: { value: maxFieldUtf8 } });
    fireEvent.change(notesInput, { target: { value: overMaxNotesUtf8 } });
    fireEvent.click(utf8Dialog.getByRole("button", { name: "Save encrypted" }));
    expect(await utf8Dialog.findByRole("alert")).toBeVisible();
    expect(bridge.save).not.toHaveBeenCalled();

    // Fix notes to 2046 bytes -> saves cleanly!
    fireEvent.change(notesInput, { target: { value: cjkChar.repeat(682) } });
    fireEvent.click(utf8Dialog.getByRole("button", { name: "Save encrypted" }));
    await waitFor(() => expect(bridge.save).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // 3. Adding email to a contact with 20 existing custom fields (21st key) is blocked before bridge.save.
    fireEvent.click(
      screen.getByRole("button", { name: "Edit Twenty Field Contact" }),
    );
    const twentyDialog = within(await screen.findByRole("dialog"));
    fireEvent.change(twentyDialog.getByLabelText("Email"), {
      target: { value: "twentyfirst@example.org" },
    });
    fireEvent.click(
      twentyDialog.getByRole("button", { name: "Save encrypted" }),
    );
    expect(await twentyDialog.findByRole("alert")).toBeVisible();
    expect(bridge.save).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it("canonicalizes padded list vault_ref so a late pre-save Reveal never redisplays the old secret after Save", async () => {
    let resolvePreSaveReveal!: (secret: CredentialVaultRevealedSecret) => void;
    const paddedEntries = makeEntries().map((entry) =>
      entry.vault_ref === "vault_erp_prod"
        ? { ...entry, vault_ref: " vault_erp_prod " }
        : entry,
    );
    const bridge = makeBridge(paddedEntries);
    vi.mocked(bridge.list).mockResolvedValue(paddedEntries);
    vi.mocked(bridge.reveal)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePreSaveReveal = resolve;
          }),
      )
      .mockResolvedValueOnce({
        vault_ref: "vault_erp_prod",
        kind: "login",
        username: "alice@acme.com",
        password: "OldPaddedRefPassword!1",
        notes: "Initial note",
      });
    vi.mocked(bridge.save).mockResolvedValueOnce({
      ...makeEntries()[0]!,
      vault_ref: "vault_erp_prod",
    });

    render(<LocalCredentialVaultSection bridgeOverride={bridge} />);
    await screen.findByText("ERP Production");

    // 1. Start Reveal and hold it.
    fireEvent.click(
      screen.getByRole("button", { name: "Reveal ERP Production" }),
    );
    await waitFor(() => expect(bridge.reveal).toHaveBeenCalledTimes(1));

    // 2. Edit -> resolve canonical reveal -> save canonical vault_ref -> reload padded list.
    fireEvent.click(
      screen.getByRole("button", { name: "Edit ERP Production" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Password"), {
      target: { value: "RotatedPaddedRefPassword!2" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Save encrypted" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(bridge.save).toHaveBeenCalledTimes(1);

    // 3. Resolve the pre-save Reveal AFTER the post-save reload -> must NOT display old secret.
    resolvePreSaveReveal({
      vault_ref: "vault_erp_prod",
      kind: "login",
      username: "alice@acme.com",
      password: "OldPaddedRefPassword!1",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("OldPaddedRefPassword!1")).toBeNull();
  });
});
