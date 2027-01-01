import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubExternalConnection } from "@/features/teamhub/teamhub-types";

import {
  externalAppFallbackIcon,
  externalAppLogoUrl,
  isDarkInkBrandLogo,
} from "./app-icon-registry";
import {
  accountIdentityText,
  activeExternalConnections,
  connectLinkOpen,
  establishedExternalConnections,
  externalConnectionUnconfirmed,
  openPendingExternalConnection,
  reauthorizationConnectUrl,
  usableConnectUrl,
} from "./connection-state";

const baseConnection = {
  auto_reminders: true,
  created_at: "2026-09-03T12:00:00.000Z",
  id: "connection",
  provider: "gmail",
  revision: 1,
  updated_at: "2026-09-03T12:00:00.000Z",
} satisfies Omit<TeamHubExternalConnection, "status">;

function connection(
  id: string,
  status: TeamHubExternalConnection["status"],
  statusErrorCode?: string,
): TeamHubExternalConnection {
  return { ...baseConnection, id, status, status_error_code: statusErrorCode };
}

describe("external connection state projection", () => {
  const connections = [
    connection("active", "active"),
    connection("pending", "pending"),
    connection("pending-error", "pending", "discord_guild_required"),
    connection("pending-retry", "pending", "provider_identity_unavailable"),
    connection("pending-duplicate", "pending", "duplicate_remote_principal"),
    connection("expired", "expired"),
    connection("failed", "failed"),
    connection("duplicate", "failed", "duplicate_remote_principal"),
    connection("disconnecting", "disconnecting"),
    connection("revoke-pending", "revoke_pending"),
    connection("revoked", "revoked"),
  ];

  it("treats only active authorization as connected and usable", () => {
    expect(
      activeExternalConnections(connections).map((item) => item.id),
    ).toEqual(["active"]);
  });

  it("lists only successfully connected accounts in the manage list", () => {
    expect(
      establishedExternalConnections(connections).map((item) => item.id),
    ).toEqual(["active", "disconnecting", "revoke-pending"]);
  });

  it("treats a pending connection with a check failure as unconfirmed, except a duplicate", () => {
    expect(
      connections.filter(externalConnectionUnconfirmed).map((item) => item.id),
    ).toEqual(["pending-error", "pending-retry"]);
  });
});

describe("Connect Link reuse", () => {
  afterEach(() => vi.unstubAllGlobals());

  const connectUrl = "https://connect.example.test/link";

  it("reuses a pending link only until it expires", () => {
    expect(
      usableConnectUrl({
        connect_url: connectUrl,
        connect_expires_at: "2999-01-01T00:00:00Z",
      }),
    ).toBe(connectUrl);
    expect(
      usableConnectUrl({
        connect_url: connectUrl,
        connect_expires_at: "2026-01-01T00:00:00Z",
      }),
    ).toBeUndefined();
    expect(usableConnectUrl({})).toBeUndefined();
    expect(usableConnectUrl(undefined)).toBeUndefined();
  });

  it("accepts valid http/https connect URLs and rejects malicious, relative, control-char, or credentialed URLs", () => {
    expect(
      usableConnectUrl({
        connect_url: "  https://connect.composio.dev/link/abc?state=1  ",
        connect_expires_at: "2999-01-01T00:00:00Z",
      }),
    ).toBe("https://connect.composio.dev/link/abc?state=1");
    expect(
      usableConnectUrl({
        connect_url: "http://127.0.0.1:8080/callback",
        connect_expires_at: "2999-01-01T00:00:00Z",
      }),
    ).toBe("http://127.0.0.1:8080/callback");

    for (const badUrl of [
      "",
      "   ",
      "javascript:window.__oauth_xss='PWNED'",
      "JaVaScRiPt:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "blob:https://example.com/1",
      "vbscript:msgbox(1)",
      "ftp://example.com",
      "//evil.example/oauth",
      "/oauth/start",
      "https://user:pass@example.com/oauth",
      "https://user@example.com/oauth",
      "https://example.com/oauth\r\n",
      "https://example.com/oauth\u0085",
    ]) {
      expect(
        usableConnectUrl({
          connect_url: badUrl,
          connect_expires_at: "2999-01-01T00:00:00Z",
        }),
      ).toBeUndefined();
      expect(
        reauthorizationConnectUrl({
          reauthorizing: true,
          reauthorization_connect_url: badUrl,
          reauthorization_connect_expires_at: "2999-01-01T00:00:00Z",
        }),
      ).toBeUndefined();
    }
  });

  it("treats a pending attempt without an expiry as open", () => {
    expect(connectLinkOpen({})).toBe(true);
    expect(
      connectLinkOpen({ connect_expires_at: "2026-01-01T00:00:00Z" }),
    ).toBe(false);
  });

  it("reuses a pending connection in browser mode, skips Composio apps in desktop mode, and keeps feishu_mail resumable", () => {
    const pendingGmail = connection("pending-gmail", "pending");
    const pendingFeishu = {
      ...connection("pending-feishu", "pending"),
      provider: "feishu_mail" as const,
    };
    vi.stubGlobal("window", {});
    expect(openPendingExternalConnection([pendingGmail], "gmail")).toEqual(
      pendingGmail,
    );
    expect(
      openPendingExternalConnection([pendingFeishu], "feishu_mail"),
    ).toEqual(pendingFeishu);

    vi.stubGlobal("window", {
      lingerDesktop: {
        connectorOAuth: {
          prepare: vi.fn(),
          onReturn: vi.fn(() => () => {}),
        },
      },
    });
    expect(
      openPendingExternalConnection([pendingGmail], "gmail"),
    ).toBeUndefined();
    expect(
      openPendingExternalConnection([pendingFeishu], "feishu_mail"),
    ).toEqual(pendingFeishu);
  });
});

describe("accountIdentityText", () => {
  it("shows an Outlook label as the sign-in name, not a mailbox", () => {
    expect(accountIdentityText("outlook", "me@example.net")).toBe(
      "Signed in as me@example.net",
    );
    expect(accountIdentityText("gmail", "me@example.com")).toBe(
      "me@example.com",
    );
    expect(accountIdentityText("outlook", "")).toBeUndefined();
    expect(accountIdentityText("outlook", "   ")).toBeUndefined();
    expect(accountIdentityText("outlook", undefined)).toBeUndefined();
    expect(accountIdentityText("gmail", null)).toBeUndefined();
    expect(
      accountIdentityText("notion", { bad: true } as unknown as string),
    ).toBeUndefined();
    expect(
      accountIdentityText("gmail", 123 as unknown as string),
    ).toBeUndefined();
  });
});

describe("app-icon-registry malformed input guards", () => {
  it("ignores non-string catalogLogoUrl and appKey values without throwing", () => {
    expect(externalAppLogoUrl("notion", 123 as unknown as string)).toBe(
      "https://logos.composio.dev/api/notion",
    );
    expect(
      externalAppLogoUrl("notion", { bad: true } as unknown as string),
    ).toBe("https://logos.composio.dev/api/notion");
    expect(
      externalAppLogoUrl(123 as unknown as string, 456 as unknown as string),
    ).toBeUndefined();
    expect(externalAppLogoUrl("toString", undefined)).toBeUndefined();
    expect(externalAppFallbackIcon("toString")).toBeUndefined();
    expect(externalAppFallbackIcon(123 as unknown as string)).toBeUndefined();
    expect(isDarkInkBrandLogo(123 as unknown as string)).toBe(false);
    expect(isDarkInkBrandLogo("github")).toBe(true);
  });
});
