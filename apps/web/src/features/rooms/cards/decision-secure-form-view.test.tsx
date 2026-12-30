import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DesktopCredentialVaultBridge } from "@/features/credential-vault/desktop-bridge";
import {
  readTeamHubError,
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { SecureFormDecision } from "./decision-secure-form-view";
import type { DecisionMessageCard } from "./room-message-card-contract";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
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

  it("survives null bridge.list, [null] entries, null decision_owner, [null] fields, and null secure_form (#1552)", async () => {
    const bridge = makeMockBridge({
      list: vi.fn(async () => null as never),
    });
    const v1 = render(
      <SecureFormDecision
        bridgeOverride={bridge}
        card={makeSecureFormCard({
          decision_owner: null as never,
          secure_form: {
            ...makeSecureFormCard().secure_form!,
            fields: [
              null as never,
              makeSecureFormCard().secure_form!.fields[0]!,
            ],
          },
        })}
        currentActorId={owner.id}
        messageId="msg_chaos_1"
        onDecision={vi.fn()}
      />,
    );
    expect(
      screen.getByText(
        "These values will be filled directly into erp.acme.com. The assistant cannot see them.",
      ),
    ).toBeTruthy();
    v1.unmount();

    const listWithNull = makeMockBridge({
      list: vi.fn(async () => [null as never]),
    });
    const v2 = render(
      <SecureFormDecision
        bridgeOverride={listWithNull}
        card={makeSecureFormCard({
          secure_form: {
            ...makeSecureFormCard().secure_form!,
            fields: [
              null as never,
              makeSecureFormCard().secure_form!.fields[1]!,
            ],
          },
        })}
        currentActorId={owner.id}
        messageId="msg_chaos_2"
        onDecision={vi.fn()}
      />,
    );
    expect(await screen.findByLabelText(/Password/)).toBeTruthy();
    v2.unmount();

    render(
      <SecureFormDecision
        bridgeOverride={makeMockBridge()}
        card={makeSecureFormCard({ secure_form: null as never })}
        currentActorId={owner.id}
        messageId="msg_chaos_3"
        onDecision={vi.fn()}
      />,
    );
    expect(screen.getByText("Secure form details unavailable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Fill directly/ })).toBeNull();
  });

  it("fail-closes unknown forward field_type, never writes secret to HTML value attribute, clears on submit error, and locks same-tick double-clicks (#1553)", async () => {
    let rejectFill!: (reason?: unknown) => void;
    let resolveDecline!: () => void;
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
      submitSecureForm: vi.fn<
        NonNullable<DesktopCredentialVaultBridge["submitSecureForm"]>
      >(
        () =>
          new Promise((_, reject) => {
            rejectFill = reject;
          }),
      ),
    });
    const onDecision = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDecline = resolve;
        }),
    );

    const card = makeSecureFormCard({
      secure_form: {
        ...makeSecureFormCard().secure_form!,
        fields: [
          {
            id: "cvv_pin",
            label: "Security PIN",
            field_type: "cvv_pin" as never,
            required: true,
          },
        ],
      },
    });

    render(
      <SecureFormDecision
        bridgeOverride={bridge}
        card={card}
        currentActorId={owner.id}
        messageId="msg_hardening"
        onDecision={onDecision}
      />,
    );

    // Unknown forward field_type defaults fail-closed to type="password" + spellCheck=false
    const pinInput = screen.getByLabelText<HTMLInputElement>(/Security PIN/);
    expect(pinInput.type).toBe("password");
    expect(pinInput.getAttribute("spellcheck")).toBe("false");

    const secretPin = "UltraSecretPin!9481";
    fireEvent.change(pinInput, { target: { value: secretPin } });
    // Secret MUST NOT be serialized into HTML value attribute / outerHTML
    expect(pinInput.getAttribute("value")).toBeNull();
    expect(document.documentElement.outerHTML).not.toContain(secretPin);

    // Same-tick double-click submit fires bridge.submitSecureForm strictly once
    const submitBtn = screen.getByRole("button", {
      name: "Fill directly into erp.acme.com",
    });
    submitBtn.click();
    submitBtn.click();
    await waitFor(() =>
      expect(bridge.submitSecureForm).toHaveBeenCalledTimes(1),
    );

    // On bridge failure, secret MUST be wiped from DOM input and raw bridge prose sanitized
    rejectFill(new Error("DOM injection failed"));
    expect(
      await screen.findByText("Secure form fill could not complete"),
    ).toBeTruthy();
    expect(screen.queryByText("DOM injection failed")).toBeNull();
    expect(pinInput.value).toBe("");

    // Same-tick double-click quick-pick vault entry fires once
    vi.mocked(bridge.submitSecureForm).mockClear();
    let resolveQuick!: (v: { status: "filled" }) => void;
    vi.mocked(bridge.submitSecureForm).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveQuick = resolve;
        }),
    );
    const quickBtn = await screen.findByRole("button", {
      name: "Use ERP Saved",
    });
    quickBtn.click();
    quickBtn.click();
    await waitFor(() =>
      expect(bridge.submitSecureForm).toHaveBeenCalledTimes(1),
    );
    resolveQuick({ status: "filled" });
    await waitFor(() => expect(onDecision).toHaveBeenCalledTimes(1));
    resolveDecline();
    await waitFor(() => expect(quickBtn).not.toBeDisabled());

    // Same-tick double-click Decline calls onDecision once
    onDecision.mockClear();
    const declineBtn = screen.getByRole("button", { name: "Decline" });
    declineBtn.click();
    declineBtn.click();
    await waitFor(() => expect(onDecision).toHaveBeenCalledTimes(1));
    resolveDecline();
  });

  it.each(["en", "zh-CN"] as const)(
    "sanitizes Electron IPC wrapper and Unix socket / Windows pipe paths on submitSecureForm rejection in %s",
    async (language) => {
      await setLanguage(language);
      const offlineText =
        language === "zh-CN"
          ? zhCN.credentialVault.serviceUnavailable
          : "Cannot reach the local service. Make sure it is running and try again.";
      const bridge = makeMockBridge({
        submitSecureForm: vi
          .fn()
          .mockRejectedValueOnce(
            new Error(
              "Error invoking remote method 'credential-vault.submitSecureForm': DaemonControlRequestError: connect ENOENT /synthetic/qa-host/local-service.sock",
            ),
          )
          .mockRejectedValueOnce(
            new Error(
              "Error invoking remote method 'credential-vault.submitSecureForm': connect EPIPE \\\\.\\pipe\\linger-local-service",
            ),
          ),
      });
      const onDecision = vi.fn(async () => {});

      render(
        <SecureFormDecision
          bridgeOverride={bridge}
          card={makeSecureFormCard()}
          currentActorId={owner.id}
          messageId="msg_ipc_err"
          onDecision={onDecision}
        />,
      );

      const submitBtn = screen.getByRole("button", {
        name:
          language === "zh-CN"
            ? zhCN.secureForm.submitAction.replace("{domain}", "erp.acme.com")
            : "Fill directly into erp.acme.com",
      });

      for (const attempt of [1, 2]) {
        const userInput = screen.getByLabelText<HTMLInputElement>(/Username/);
        const passInput = screen.getByLabelText<HTMLInputElement>(/Password/);
        fireEvent.change(userInput, { target: { value: "alice@acme.com" } });
        fireEvent.change(passInput, { target: { value: "TopSecret!123" } });
        fireEvent.click(submitBtn);

        const alert = await screen.findByRole("alert");
        expect(bridge.submitSecureForm).toHaveBeenCalledTimes(attempt);
        expect(alert.textContent).toBe(offlineText);
        expect(alert.textContent).not.toMatch(
          /Error invoking remote method|credential-vault|DaemonControlRequestError|ENOENT|EPIPE|\/synthetic|\.sock|pipe\\/i,
        );
        expect(userInput.value).toBe("");
        expect(passInput.value).toBe("");
      }
      expect(onDecision).not.toHaveBeenCalled();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "guards null and malformed submitSecureForm results without raw TypeError in %s",
    async (language) => {
      await setLanguage(language);
      const fallbackText =
        language === "zh-CN"
          ? zhCN.secureForm.failedReceipt
          : "Secure form fill could not complete";
      const offlineText =
        language === "zh-CN"
          ? zhCN.credentialVault.serviceUnavailable
          : "Cannot reach the local service. Make sure it is running and try again.";
      const bridge = makeMockBridge({
        submitSecureForm: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ status: "unexpected" })
          .mockResolvedValueOnce({
            status: "error",
            reason: "connect ENOENT /synthetic/qa-host/local-service.sock",
          }),
      });
      const onDecision = vi.fn(async () => {});

      render(
        <SecureFormDecision
          bridgeOverride={bridge}
          card={makeSecureFormCard()}
          currentActorId={owner.id}
          messageId="msg_null_res"
          onDecision={onDecision}
        />,
      );

      const submitBtn = screen.getByRole("button", {
        name:
          language === "zh-CN"
            ? zhCN.secureForm.submitAction.replace("{domain}", "erp.acme.com")
            : "Fill directly into erp.acme.com",
      });

      for (const expected of [fallbackText, fallbackText, offlineText]) {
        const userInput = screen.getByLabelText<HTMLInputElement>(/Username/);
        const passInput = screen.getByLabelText<HTMLInputElement>(/Password/);
        fireEvent.change(userInput, { target: { value: "alice@acme.com" } });
        fireEvent.change(passInput, { target: { value: "Secret!456" } });
        fireEvent.click(submitBtn);

        const alert = await screen.findByRole("alert");
        expect(alert.textContent).toBe(expected);
        expect(alert.textContent).not.toMatch(
          /Cannot read propert|TypeError|ENOENT|\.sock|\/synthetic/i,
        );
        expect(userInput.value).toBe("");
        expect(passInput.value).toBe("");
      }
      expect(onDecision).not.toHaveBeenCalled();
    },
  );

  it("preserves legitimate localized TeamHubError on Decline while sanitizing raw IPC or TypeError failures", async () => {
    const onDecision = vi
      .fn()
      .mockRejectedValueOnce(
        new TeamHubError({
          code: "CONFLICT",
          message: "Decision already expired.",
          status: 409,
        }),
      )
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'credential-vault.decline': connect ENOENT /synthetic/qa-host/local-service.sock",
        ),
      )
      .mockRejectedValueOnce(
        new TypeError("Cannot read properties of null (reading 'status')"),
      );

    render(
      <SecureFormDecision
        bridgeOverride={makeMockBridge()}
        card={makeSecureFormCard()}
        currentActorId={owner.id}
        messageId="msg_decline_err"
        onDecision={onDecision}
      />,
    );

    const declineBtn = screen.getByRole("button", { name: "Decline" });

    fireEvent.click(declineBtn);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Decision already expired.",
    );

    fireEvent.click(declineBtn);
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "Cannot reach the local service. Make sure it is running and try again.",
      ),
    );
    expect(screen.getByRole("alert").textContent).not.toMatch(
      /Error invoking remote method|ENOENT|\/synthetic|\.sock/,
    );

    fireEvent.click(declineBtn);
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "Secure form fill could not complete",
      ),
    );
    expect(screen.getByRole("alert").textContent).not.toMatch(
      /Cannot read properties|TypeError/,
    );
  });

  it.each(["en", "zh-CN"] as const)(
    "sanitizes filesystem paths, errno codes, and IPC method names inside typed TeamHubError and TeamHubTransportError across Decline and Fill in %s",
    async (language) => {
      await setLanguage(language);
      const fallbackText =
        language === "zh-CN"
          ? zhCN.secureForm.failedReceipt
          : "Secure form fill could not complete";
      const unreachableText =
        language === "zh-CN"
          ? zhCN.teamHubErrors.unreachable
          : "Couldn't reach the server. Check your connection and try again.";
      const unsafePayloads = [
        "EACCES C:\\Users\\alice\\vault.db",
        "ETIMEDOUT /home/alice/.lingerx/private",
        "credential-vault.submitSecureForm",
        "EIO",
        "EINVAL",
        "open /tmp",
        "open /home/\u00e9lo\u00efse/private",
        "open [/srv/qa/internal]",
        "open [C:\\Users\\user\\private]",
        "open \\\\qa server\\share\\file",
        "ipcRenderer.invoke",
        "read /Shared Directory/private/file",
        "open /",
        "stat /",
        "stat / failed",
        "\u8bfb\u53d6\u5931\u8d25\uff1a/home/\u4eba/private",
        "\u9519\u8bef\uff1aC:\\Users\\alice\\private",
        "\u6253\u5f00/home/\u4eba/private",
        "open \u201cC:\\Users\\user\\private\u201d",
        "Error: ENOTBLK",
        "ERR_IPC_ONE_PIPE",
        "TypeError [ERR_INVALID_ARG_TYPE]: Expected a path",
        "Cannot convert undefined or null to object",
        "read ../secrets/vault.db",
        "open \\Users\\alice\\private",
        "WSAECONNRESET",
        "readFile /sandbox",
        "statSync /scratch",
        "openat2 /test",
        "/scratch",
        "on disk logs/user/vault.db",
        "open vault/private.json",
        "read .lingerx/config.json",
        "write settings\\secrets.db",
        "rename db/current to db/old",
        "EASYNC",
        "ECAPMODE",
        "ENOTCAPABLE",
        "UV_EACCES",
        "UV_ENOENT",
        "0x80070005",
        "STATUS_ACCESS_VIOLATION",
        "WinError 5",
        "Win32 error 2",
        "E_ACCESSDENIED",
        "Cannot assign to read only property 'name' of object '#<Object>'",
        "Cannot read private member #secret from an object whose class did not declare it",
        "Cannot mix BigInt and other types, use explicit conversions",
        "Invalid array length",
        "Cannot use 'in' operator to search for 'x' in null",
        "Cannot access 'vault' before initialization",
        "getaddrinfo ENOTFOUND backend.internal",
        "\u65e0\u6cd5\u6253\u5f00/data/customer/credentials.json",
      ] as const;

      for (const payload of unsafePayloads) {
        const parsedServerError = await readTeamHubError(
          new Response(
            JSON.stringify({
              error: { code: "CONFLICT", message: payload },
            }),
            {
              headers: { "content-type": "application/json" },
              status: 409,
            },
          ),
        );
        const transportError = new TeamHubTransportError(payload);

        for (const [typedError, expectedText] of [
          [parsedServerError, fallbackText],
          [transportError, unreachableText],
        ] as const) {
          // 1. Decline path
          const declineView = render(
            <SecureFormDecision
              bridgeOverride={makeMockBridge()}
              card={makeSecureFormCard()}
              currentActorId={owner.id}
              messageId="msg_typed_decline"
              onDecision={vi.fn().mockRejectedValueOnce(typedError)}
            />,
          );
          fireEvent.click(
            screen.getByRole("button", {
              name:
                language === "zh-CN"
                  ? zhCN.secureForm.declineAction
                  : "Decline",
            }),
          );
          const declineAlert = await screen.findByRole("alert");
          expect(declineAlert.textContent).toBe(expectedText);
          expect(declineAlert.textContent).not.toContain(payload);
          declineView.unmount();

          // 2. Post-local-fill onDecision path
          const fillView = render(
            <SecureFormDecision
              bridgeOverride={makeMockBridge()}
              card={makeSecureFormCard()}
              currentActorId={owner.id}
              messageId="msg_typed_fill"
              onDecision={vi.fn().mockRejectedValueOnce(typedError)}
            />,
          );
          fireEvent.change(screen.getByLabelText(/Username/), {
            target: { value: "alice@acme.com" },
          });
          fireEvent.change(screen.getByLabelText(/Password/), {
            target: { value: "Secret!123" },
          });
          fireEvent.click(
            screen.getByRole("button", {
              name:
                language === "zh-CN"
                  ? zhCN.secureForm.submitAction.replace(
                      "{domain}",
                      "erp.acme.com",
                    )
                  : "Fill directly into erp.acme.com",
            }),
          );
          const fillAlert = await screen.findByRole("alert");
          expect(fillAlert.textContent).toBe(expectedText);
          expect(fillAlert.textContent).not.toContain(payload);
          fillView.unmount();
        }
      }

      // Legitimate localized business messages (including ERP, EUR, ETA, and
      // slash-separated prose like "read / write") still pass through intact.
      const businessMessages =
        language === "zh-CN"
          ? [
              zhCN.secureForm.expiredReceipt,
              "\u8bf7\u9009\u62e9\u5141\u8bb8/\u62d2\u7edd/\u7a0d\u540e\u518d\u8bf4",
              "Cannot access 'ERP' until the owner approves.",
              "Cannot read property tax records before approval.",
            ]
          : [
              "Only the decision owner can answer ERP Production requests.",
              "Cannot read / write this EUR transfer before ETA.",
              "END of session reached; EDIT or EMAIL support.",
              "ERROR handling EVENT failed cleanly.",
              "\u8bf7\u9009\u62e9\u5141\u8bb8/\u62d2\u7edd/\u7a0d\u540e\u518d\u8bf4",
              "Cannot access 'ERP' until the owner approves.",
              "Cannot read property tax records before approval.",
            ];
      for (const businessMessage of businessMessages) {
        const businessErr = await readTeamHubError(
          new Response(
            JSON.stringify({
              error: { code: "CONFLICT", message: businessMessage },
            }),
            { headers: { "content-type": "application/json" }, status: 409 },
          ),
        );
        const view = render(
          <SecureFormDecision
            bridgeOverride={makeMockBridge()}
            card={makeSecureFormCard()}
            currentActorId={owner.id}
            messageId="msg_typed_business"
            onDecision={vi.fn().mockRejectedValueOnce(businessErr)}
          />,
        );
        fireEvent.click(
          screen.getByRole("button", {
            name:
              language === "zh-CN" ? zhCN.secureForm.declineAction : "Decline",
          }),
        );
        expect((await screen.findByRole("alert")).textContent).toBe(
          businessMessage,
        );
        view.unmount();
      }
    },
  );
});
