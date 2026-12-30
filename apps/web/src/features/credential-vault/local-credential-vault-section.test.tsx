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
});
