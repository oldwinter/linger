import { describe, expect, it, vi } from "vitest";

import {
  DeepLinkRouter,
  MAX_DEEP_LINK_LENGTH,
  extractDeepLinkFromArgv,
  parseDeepLinkUri,
} from "./deep-link.js";
import { registerLocalVaultsIpcHandlers } from "./desktop-ipc-local-vaults.js";
import { registerPackagedDeepLinkSchemes } from "./local-vaults-wiring.js";
import { sanitizeExternalUrl } from "./open-url.js";
import { IPC } from "../shared/api.js";

describe("deep-link parser and anti-injection security invariants", () => {
  it("parses dual-scheme linger:// and lingerx:// routes accurately", () => {
    expect(parseDeepLinkUri("linger://open")).toEqual({
      ok: true,
      parsed: { scheme: "linger", kind: "open" },
    });
    expect(parseDeepLinkUri("lingerx://agent/research-helper")).toEqual({
      ok: true,
      parsed: { scheme: "lingerx", kind: "agent", agentRef: "research-helper" },
    });
    expect(parseDeepLinkUri("linger://vault/lvlt_abcdefgh1234")).toEqual({
      ok: true,
      parsed: {
        scheme: "linger",
        kind: "vault",
        vaultId: "lvlt_abcdefgh1234",
      },
    });
    expect(parseDeepLinkUri("linger://settings/recovery")).toEqual({
      ok: true,
      parsed: { scheme: "linger", kind: "settings", section: "recovery" },
    });
    expect(parseDeepLinkUri("linger://settings/modules")).toEqual({
      ok: true,
      parsed: { scheme: "linger", kind: "settings", section: "modules" },
    });
    expect(parseDeepLinkUri("linger://settings/knowledge-vaults")).toEqual({
      ok: true,
      parsed: {
        scheme: "linger",
        kind: "settings",
        section: "knowledge-vaults",
      },
    });
    expect(parseDeepLinkUri("lingerx://settings/mcp")).toEqual({
      ok: true,
      parsed: { scheme: "lingerx", kind: "settings", section: "mcp" },
    });
    expect(parseDeepLinkUri("lingerx://settings/tools")).toEqual({
      ok: true,
      parsed: { scheme: "lingerx", kind: "settings", section: "tools" },
    });
    expect(parseDeepLinkUri("lingerx://room/room_abc?message=msg_99")).toEqual({
      ok: true,
      parsed: {
        scheme: "lingerx",
        kind: "room",
        roomId: "room_abc",
        messageId: "msg_99",
      },
    });
    expect(parseDeepLinkUri("lingerx://pair?v=1&host=10.0.0.1")).toEqual({
      ok: true,
      parsed: {
        scheme: "lingerx",
        kind: "pair",
        rawUri: "lingerx://pair?v=1&host=10.0.0.1",
      },
    });
  });

  it("enforces prefill-only invariant on linger://ask even when autosend=1 is injected", () => {
    const res = parseDeepLinkUri(
      "linger://ask?agent=notes&q=Summarize+design&vault=MyVault&file=Arch.md&autosend=1&submit=true",
    );
    expect(res).toEqual({
      ok: true,
      parsed: {
        scheme: "linger",
        kind: "ask",
        agentRef: "notes",
        prompt: "Summarize design",
        vaultRef: "MyVault",
        fileRef: "Arch.md",
        prefillOnly: true,
        ignoredAutoSend: true,
      },
    });
  });

  it("never permits external deep links to silently disable Air-Gap mode", () => {
    expect(parseDeepLinkUri("linger://airgap?action=status")).toEqual({
      ok: true,
      parsed: {
        scheme: "linger",
        kind: "airgap",
        action: "status",
        requiresConfirmation: false,
      },
    });
    expect(parseDeepLinkUri("linger://airgap?action=on")).toEqual({
      ok: true,
      parsed: {
        scheme: "linger",
        kind: "airgap",
        action: "on",
        requiresConfirmation: false,
      },
    });
    expect(parseDeepLinkUri("linger://airgap?action=off")).toEqual({
      ok: true,
      parsed: {
        scheme: "linger",
        kind: "airgap",
        action: "off",
        requiresConfirmation: true,
      },
    });
    expect(parseDeepLinkUri("lingerx://airgap?action=toggle")).toEqual({
      ok: true,
      parsed: {
        scheme: "lingerx",
        kind: "airgap",
        action: "toggle",
        requiresConfirmation: true,
      },
    });
  });

  it("Red-Team: rejects overlong, control-char, Bidi spoofing, obsidian://, and malformed URIs fail-closed", () => {
    const attacks = [
      `linger://ask?q=${"a".repeat(MAX_DEEP_LINK_LENGTH + 10)}`,
      "linger://ask?q=hello\nworld",
      "linger://ask?q=hello\x00world",
      "linger://ask?q=safe\u202eevil",
      "linger://ask?q=\u2066spoof\u2069",
      "obsidian://open?vault=MyVault&file=Secret.md",
      "javascript:alert(1)",
      "linger://user:pass@open",
      "linger://open:8080",
      "linger://open#fragment",
      "linger://agent/../admin",
      "linger://settings/unknown-section",
      "linger://airgap?action=force-unlock",
      "linger://exec/rm-rf",
    ];
    for (const uri of attacks) {
      expect(parseDeepLinkUri(uri).ok, `expected rejection for ${uri}`).toBe(
        false,
      );
    }

    // Also prove generic external URL sanitizer NEVER allows raw obsidian:// URLs.
    expect(
      sanitizeExternalUrl("obsidian://open?vault=Notes&file=Index.md"),
    ).toBeUndefined();
  });

  it("extracts linger:// and lingerx:// arguments from argv", () => {
    expect(
      extractDeepLinkFromArgv(["LingerX.exe", "--flag", "linger://open"]),
    ).toBe("linger://open");
    expect(extractDeepLinkFromArgv(["LingerX.exe", "--background"])).toBe(
      undefined,
    );
  });

  it("buffers cold-start events and strips unverified/traversal file= parameters fail-closed", async () => {
    const resolveVaultFile = vi.fn(
      async (vaultRef: string, relPath: string) => {
        if (vaultRef === "MyVault" && relPath === "Notes/Design.md") {
          return {
            vault_id: "lvlt_12345678abcd",
            vault_name: "MyVault",
            label: "Team Library",
            is_obsidian_vault: true,
            rel_path: "Notes/Design.md",
            real_path: "/tmp/MyVault/Notes/Design.md",
          };
        }
        return null;
      },
    );
    const onFocusWindow = vi.fn();
    const router = new DeepLinkRouter({
      resolveVaultFile,
      onFocusWindow,
      onDeliver: () => false, // Renderer not mounted yet -> buffer
    });

    // 1. Valid mounted vault + file
    router.enqueueRaw(
      "linger://ask?agent=notes&q=Explain&vault=MyVault&file=Notes/Design.md&autosend=1",
      "open-url",
    );
    // 2. Attack: arbitrary host file without vault
    router.enqueueRaw(
      "linger://ask?agent=notes&q=Read&file=/etc/passwd",
      "second-instance",
    );
    // 3. Attack: traversal inside vault
    router.enqueueRaw(
      "linger://ask?agent=notes&q=Read&vault=MyVault&file=../../etc/passwd",
      "argv",
    );

    await router.flushNow();
    const pending = await router.consumePending();
    expect(pending).toHaveLength(3);
    expect(await router.consumePending()).toHaveLength(0);

    const [validEvt, noVaultEvt, traversalEvt] = pending;
    expect(validEvt?.kind).toBe("ask");
    if (validEvt?.kind === "ask") {
      expect(validEvt.prefillOnly).toBe(true);
      expect(validEvt.ignoredAutoSend).toBe(true);
      expect(validEvt.vaultId).toBe("lvlt_12345678abcd");
      expect(validEvt).toMatchObject({
        vaultName: "MyVault",
        vaultLabel: "Team Library",
      });
      expect(validEvt.relativePath).toBe("Notes/Design.md");
      expect(validEvt.blockedFileReason).toBeUndefined();
    }

    expect(noVaultEvt?.kind).toBe("ask");
    if (noVaultEvt?.kind === "ask") {
      expect(noVaultEvt.prefillOnly).toBe(true);
      expect(noVaultEvt.relativePath).toBeUndefined();
      expect(noVaultEvt.blockedFileReason).toBe("missing_vault_for_file");
    }

    expect(traversalEvt?.kind).toBe("ask");
    if (traversalEvt?.kind === "ask") {
      expect(traversalEvt.prefillOnly).toBe(true);
      expect(traversalEvt.relativePath).toBeUndefined();
      expect(traversalEvt).not.toHaveProperty("vaultLabel");
      expect(traversalEvt.blockedFileReason).toBe("file_not_in_mounted_vault");
    }
  });

  it("P0-4: registers Windows protocol schemes with -- argument separator", () => {
    const setAsDefaultProtocolClient = vi.fn(() => true);
    const saved = process.env.LINGER_DESKTOP_USER_DATA;
    delete process.env.LINGER_DESKTOP_USER_DATA;
    try {
      registerPackagedDeepLinkSchemes(
        { isPackaged: true, setAsDefaultProtocolClient },
        "win32",
        "C:\\Program Files\\LingerX\\LingerX.exe",
      );
    } finally {
      if (saved !== undefined) process.env.LINGER_DESKTOP_USER_DATA = saved;
    }
    expect(setAsDefaultProtocolClient).toHaveBeenCalledWith(
      "lingerx",
      "C:\\Program Files\\LingerX\\LingerX.exe",
      ["--"],
    );
    expect(setAsDefaultProtocolClient).toHaveBeenCalledWith(
      "linger",
      "C:\\Program Files\\LingerX\\LingerX.exe",
      ["--"],
    );
  });

  it("P1-5: defers cold-start file= validation until daemon is ready and gates delivery on renderer handshake", async () => {
    let daemonStarted = false;
    const resolveVaultFile = vi.fn(
      async (vaultRef: string, relPath: string) => {
        if (!daemonStarted) {
          throw new Error("control socket not started yet");
        }
        return {
          vault_id: "lvlt_12345678abcd",
          vault_name: vaultRef,
          is_obsidian_vault: true,
          rel_path: relPath,
          real_path: `/tmp/${vaultRef}/${relPath}`,
        };
      },
    );
    const router = new DeepLinkRouter({
      resolveVaultFile,
      deferDrainUntilReady: true,
    });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const sentEvents: unknown[] = [];
    const navListeners = new Map<string, (...args: unknown[]) => void>();
    const fakeWebContents = {
      on: (event: string, listener: (...args: unknown[]) => void) => {
        navListeners.set(event, listener);
      },
    };
    let deliverFn: ((event: unknown) => boolean) | undefined;
    registerLocalVaultsIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      (_channel, payload) => {
        sentEvents.push(payload);
        return true;
      },
      (v) => v,
      {
        localVaults: {} as never,
        deepLinkRouter: router,
        setDeepLinkDeliverer: (fn) => {
          deliverFn = fn;
        },
        markDaemonReady: () => router.markDaemonReady(),
      },
      () => fakeWebContents,
    );
    const wiredRouter = new DeepLinkRouter({
      resolveVaultFile,
      deferDrainUntilReady: true,
      onDeliver: (evt) => deliverFn?.(evt) ?? false,
    });
    // Cold-start link arrives before daemon starts and before renderer mounts.
    wiredRouter.enqueueRaw(
      "linger://ask?agent=notes&q=Cold+start&vault=MyVault&file=Arch.md",
      "argv",
    );
    await wiredRouter.flushNow();
    expect(resolveVaultFile).not.toHaveBeenCalled();
    expect(sentEvents).toHaveLength(0);

    // Daemon starts; renderer has NOT called consumePending yet -> must buffer, not drop!
    daemonStarted = true;
    wiredRouter.markDaemonReady();
    await wiredRouter.flushNow();
    expect(resolveVaultFile).toHaveBeenCalledTimes(1);
    expect(sentEvents).toHaveLength(0);

    // Renderer mounts and executes handshake via consumePending.
    const consumeHandler = handlers.get(IPC.deepLinkConsumePending);
    expect(consumeHandler).toBeDefined();
    await consumeHandler?.();
    const buffered = await wiredRouter.consumePending();
    expect(buffered).toHaveLength(1);
    expect(buffered[0]?.kind).toBe("ask");
    if (buffered[0]?.kind === "ask") {
      expect(buffered[0].relativePath).toBe("Arch.md");
      expect(buffered[0].blockedFileReason).toBeUndefined();
    }

    // After handshake, live events deliver immediately.
    wiredRouter.enqueueRaw("linger://open", "open-url");
    await wiredRouter.flushNow();
    expect(sentEvents).toHaveLength(1);

    // After page reload/navigation reset, events buffer again until next handshake.
    navListeners.get("did-start-navigation")?.(
      {},
      "http://localhost/",
      false,
      true,
    );
    wiredRouter.enqueueRaw("linger://settings/modules", "open-url");
    await wiredRouter.flushNow();
    expect(sentEvents).toHaveLength(1);
    expect(await wiredRouter.consumePending()).toHaveLength(1);
  });

  it("P2: allows encoded multiline %0A prompts in linger://ask while still rejecting Bidi/NUL", () => {
    const ok = parseDeepLinkUri(
      "linger://ask?agent=notes&q=Line%20one%0ALine%20two",
    );
    expect(ok).toEqual({
      ok: true,
      parsed: {
        scheme: "linger",
        kind: "ask",
        agentRef: "notes",
        prompt: "Line one\nLine two",
        prefillOnly: true,
        ignoredAutoSend: false,
      },
    });
    expect(parseDeepLinkUri("linger://ask?q=bad%00nul").ok).toBe(false);
    expect(parseDeepLinkUri("linger://ask?q=bad%E2%80%AEbidi").ok).toBe(false);
  });
});
