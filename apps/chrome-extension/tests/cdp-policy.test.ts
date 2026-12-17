import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  assertAllowedCdpMethod,
  assertAllowedNavigationUrl,
  validateLoopbackRelayUrl,
} from "../src/cdp-policy.js";
import { LINGER_DEV_EXTENSION_ID } from "../src/constants.js";
import { isDebuggableUrl } from "../src/owned-tab.js";

describe("cdp-policy", () => {
  it("blocks cross-origin/browser-wide state methods and allows tab commands", () => {
    for (const blocked of [
      "Storage.getCookies",
      "Storage.setCookies",
      "Storage.clearCookies",
      "Storage.clearDataForOrigin",
      "Storage.getUsageAndQuota",
      "Storage.getSharedStorageEntries",
      "Network.getAllCookies",
      "Network.setCookie",
      "Network.setCookies",
      "Network.deleteCookies",
      "Network.clearBrowserCookies",
      "Browser.grantPermissions",
      "Browser.getBrowserCommandLine",
      "Browser.getWindowBounds",
      "Browser.getWindowForTarget",
      "Browser.setDownloadBehavior",
      "Browser.cancelDownload",
      "Browser.setWindowBounds",
      "Browser.setDockTile",
      "Browser.setContentsSize",
      "Browser.getHistograms",
      "Browser.getHistogram",
      "Browser.addPrivacySandboxCoordinatorKeyConfig",
      "Browser.unknownFutureMethod",
      "Page.setDownloadBehavior",
      "Security.setIgnoreCertificateErrors",
      "Security.setOverrideCertificateErrors",
      "Security.handleCertificateError",
      "Target.createTarget",
      "Target.closeTarget",
      "Target.attachToTarget",
      "Target.attachToBrowserTarget",
      "Target.autoAttachRelated",
      "Target.activateTarget",
      "Target.createBrowserContext",
      "Target.disposeBrowserContext",
      "Target.exposeDevToolsProtocol",
      "Target.getBrowserContexts",
      "Target.getDevToolsTarget",
      "Target.getTargets",
      "Target.openDevTools",
      "Target.sendMessageToTarget",
      "Target.setDiscoverTargets",
      "Target.setRemoteLocations",
      "Target.futureUnknownMethod",
      "Extensions.loadUnpacked",
      "SystemInfo.getInfo",
      "Tracing.start",
      "Tracing.end",
    ]) {
      expect(() => assertAllowedCdpMethod(blocked)).toThrow(/not allowed/u);
    }

    // Only Browser.getVersion is allowed in Browser.*; Target.* is strictly
    // allowlisted and explicit targetId is blocked on Target.getTargetInfo and
    // Target.detachFromTarget.
    expect(() => assertAllowedCdpMethod("Browser.getVersion")).not.toThrow();
    expect(() => assertAllowedCdpMethod("Target.getTargetInfo")).not.toThrow();
    expect(() =>
      assertAllowedCdpMethod("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      }),
    ).not.toThrow();
    expect(() =>
      assertAllowedCdpMethod("Target.detachFromTarget", { sessionId: "s-1" }),
    ).not.toThrow();
    expect(() =>
      assertAllowedCdpMethod("Target.getTargetInfo", { targetId: "other-tab" }),
    ).toThrow(/not allowed/u);
    expect(() =>
      assertAllowedCdpMethod("Target.detachFromTarget", {
        targetId: "other-tab",
      }),
    ).toThrow(/not allowed/u);

    // Page.createIsolatedWorld must refuse universal cross-origin access under
    // both Chromium's legacy typo and the corrected spelling while still
    // allowing same-origin isolated worlds.
    expect(() =>
      assertAllowedCdpMethod("Page.createIsolatedWorld", {
        frameId: "frame-1",
        grantUniveralAccess: true,
      }),
    ).toThrow(/not allowed/u);
    expect(() =>
      assertAllowedCdpMethod("Page.createIsolatedWorld", {
        frameId: "frame-1",
        grantUniversalAccess: true,
      }),
    ).toThrow(/not allowed/u);
    expect(() =>
      assertAllowedCdpMethod("Page.createIsolatedWorld", {
        frameId: "frame-1",
        grantUniveralAccess: 1,
      }),
    ).toThrow(/not allowed/u);
    expect(() =>
      assertAllowedCdpMethod("Page.createIsolatedWorld", {
        frameId: "frame-1",
        grantUniveralAccess: false,
      }),
    ).not.toThrow();
    expect(() =>
      assertAllowedCdpMethod("Page.createIsolatedWorld", {
        frameId: "frame-1",
      }),
    ).not.toThrow();

    // Parameterized cross-target tunneling methods must also be rejected.
    expect(() =>
      assertAllowedCdpMethod("Target.sendMessageToTarget", {
        sessionId: "child-session-1",
        message: JSON.stringify({ id: 1, method: "Network.getAllCookies" }),
      }),
    ).toThrow(/not allowed/u);
    expect(() =>
      assertAllowedCdpMethod("Target.autoAttachRelated", {
        targetId: "other-target-1",
        waitForDebuggerOnStart: false,
      }),
    ).toThrow(/not allowed/u);

    // Target.setAutoAttach requires a boolean autoAttach parameter, and must
    // use flatten: true when enabling so child targets cannot tunnel inner CDP
    // commands past assertAllowedCdpMethod.
    for (const malformedAutoAttach of [
      undefined,
      {},
      { flatten: true },
      { autoAttach: "true", flatten: true },
      { autoAttach: 1, flatten: true },
    ]) {
      expect(() =>
        assertAllowedCdpMethod("Target.setAutoAttach", malformedAutoAttach),
      ).toThrow(/autoAttach/u);
    }
    for (const badAutoAttach of [
      { autoAttach: true, waitForDebuggerOnStart: false },
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: false },
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: "true" },
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: 1 },
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: null },
    ]) {
      expect(() =>
        assertAllowedCdpMethod("Target.setAutoAttach", badAutoAttach),
      ).toThrow(/flatten/u);
    }
    for (const validAutoAttach of [
      { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
      { autoAttach: false, waitForDebuggerOnStart: false },
      { autoAttach: false, waitForDebuggerOnStart: false, flatten: false },
      { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
    ]) {
      expect(() =>
        assertAllowedCdpMethod("Target.setAutoAttach", validAutoAttach),
      ).not.toThrow();
    }

    for (const allowed of [
      "Target.detachFromTarget",
      "Page.navigate",
      "Page.captureScreenshot",
      "Page.getLayoutMetrics",
      "Runtime.evaluate",
      "Runtime.callFunctionOn",
      "Input.dispatchMouseEvent",
      "Input.dispatchKeyEvent",
      "Input.insertText",
      "DOM.getDocument",
      "DOM.setFileInputFiles",
      "Accessibility.getFullAXTree",
      "Emulation.setFocusEmulationEnabled",
    ]) {
      expect(() => assertAllowedCdpMethod(allowed)).not.toThrow();
    }
  });

  it("blocks cross-origin storage, worker, identity, autofill, filesystem, host, and CSP-bypass CDP methods including case variations", () => {
    for (const blocked of [
      // DOMStorage.*
      "DOMStorage.enable",
      "DOMStorage.getDOMStorageItems",
      "DOMStorage.setDOMStorageItem",
      "DOMStorage.removeDOMStorageItem",
      "DOMStorage.clear",
      // IndexedDB.*
      "IndexedDB.requestDatabaseNames",
      "IndexedDB.requestData",
      "IndexedDB.deleteDatabase",
      "IndexedDB.clearObjectStore",
      // CacheStorage.*
      "CacheStorage.requestCacheNames",
      "CacheStorage.requestEntries",
      "CacheStorage.requestCachedResponse",
      "CacheStorage.deleteCache",
      // ServiceWorker.*
      "ServiceWorker.enable",
      "ServiceWorker.unregister",
      "ServiceWorker.deliverPushMessage",
      "ServiceWorker.dispatchSyncEvent",
      // BackgroundService.*
      "BackgroundService.startObserving",
      "BackgroundService.setRecording",
      "BackgroundService.clearEvents",
      // Autofill.*
      "Autofill.enable",
      "Autofill.trigger",
      "Autofill.setAddresses",
      // WebAuthn.*
      "WebAuthn.enable",
      "WebAuthn.addVirtualAuthenticator",
      "WebAuthn.getCredentials",
      // FedCm.*
      "FedCm.enable",
      "FedCm.selectAccount",
      "FedCm.confirmIdpLogin",
      // FileSystem.*
      "FileSystem.getDirectory",
      // Page CSP bypass
      "Page.setBypassCSP",
      // Additional cross-origin / host-scoped escape primitives
      "Network.loadNetworkResource",
      "BluetoothEmulation.enable",
      "Cast.startDesktopMirroring",
      "Database.executeSQL",
      "DeviceAccess.selectPrompt",
      "PWA.install",
      "Tethering.bind",
      // Case-variation bypass attempts
      "domstorage.getDOMStorageItems",
      "DOMSTORAGE.clear",
      "indexeddb.requestData",
      "serviceworker.unregister",
      "webauthn.addVirtualAuthenticator",
      "page.setBypassCSP",
      "PAGE.SETBYPASSCSP",
      "network.getAllCookies",
      "browser.close",
      "browser.getVersion",
      "target.createTarget",
      "target.getTargetInfo",
    ]) {
      expect(() => assertAllowedCdpMethod(blocked), blocked).toThrow(
        /not allowed/u,
      );
    }

    expect(() =>
      assertAllowedCdpMethod("page.navigate", { url: "chrome://settings" }),
    ).toThrow(/not allowed/u);
    expect(() =>
      assertAllowedCdpMethod("page.createIsolatedWorld", {
        frameId: "frame-1",
        grantUniversalAccess: true,
      }),
    ).toThrow(/not allowed/u);
  });

  it("allows only web/blank/data/http-blob URLs as debuggable", () => {
    for (const allowed of [
      undefined,
      "",
      "about:blank",
      "https://example.com/app",
      "http://127.0.0.1:3000/",
      "data:text/html,<h1>ok</h1>",
      "blob:https://example.com/550e8400-e29b-41d4-a716-446655440000",
      "blob:http://localhost:8080/id",
    ]) {
      expect(isDebuggableUrl(allowed)).toBe(true);
    }

    for (const blocked of [
      "chrome://settings",
      "chrome-untrusted://terminal",
      "chrome-search://local-ntp/local-ntp.html",
      "chrome-native://bookmarks",
      "chrome-error://chromewebdata/",
      "chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/manage.html",
      "blob:chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/uuid",
      "blob:file:///etc/passwd",
      "edge://settings",
      "brave://settings",
      "opera://settings",
      "vivaldi://settings",
      "arc://settings",
      "devtools://devtools/bundled/inspector.html",
      "file:///etc/passwd",
      "filesystem:https://example.com/temporary/a.txt",
      "view-source:https://example.com",
      "javascript:alert(1)",
    ]) {
      expect(isDebuggableUrl(blocked)).toBe(false);
    }
  });

  it("blocks restricted navigation schemes on Page.navigate and tabs.create", () => {
    for (const allowed of [
      "https://example.com/path",
      "http://127.0.0.1:8080/",
      "about:blank",
    ]) {
      expect(() => assertAllowedNavigationUrl(allowed)).not.toThrow();
      expect(() =>
        assertAllowedCdpMethod("Page.navigate", { url: allowed }),
      ).not.toThrow();
    }

    for (const blocked of [
      "chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/manage.html",
      "chrome://settings",
      "edge://settings",
      "devtools://devtools/bundled/inspector.html",
      "file:///etc/passwd",
      "view-source:https://example.com",
      "javascript:alert(1)",
    ]) {
      expect(() => assertAllowedNavigationUrl(blocked)).toThrow(/not allowed/u);
      expect(() =>
        assertAllowedCdpMethod("Page.navigate", { url: blocked }),
      ).toThrow(/not allowed/u);
    }
  });

  it("allows only loopback WebSocket relay endpoints", () => {
    expect(
      validateLoopbackRelayUrl("ws://127.0.0.1:45123/extension/abc"),
    ).toBeNull();
    expect(
      validateLoopbackRelayUrl("ws://[::1]:45123/extension/abc"),
    ).toBeNull();
    expect(validateLoopbackRelayUrl(null)).toMatch(/Missing/u);
    expect(validateLoopbackRelayUrl("http://127.0.0.1:45123")).toMatch(
      /protocol/u,
    );
    expect(validateLoopbackRelayUrl("ws://example.com:45123/ext")).toMatch(
      /loopback/u,
    );
    expect(
      validateLoopbackRelayUrl("ws://user:pass@127.0.0.1:45123/ext"),
    ).toMatch(/credentials/u);
    expect(validateLoopbackRelayUrl("ws://127.0.0.1:45123/ext\r\n")).toMatch(
      /control characters/u,
    );
    expect(
      validateLoopbackRelayUrl(`ws://127.0.0.1:45123/${"a".repeat(4100)}`),
    ).toMatch(/maximum length/u);
  });

  it("rejects control characters in navigation URLs and malformed or padded CDP methods", () => {
    expect(() =>
      assertAllowedNavigationUrl("https://example.com/\r\ninjected"),
    ).toThrow(/control characters/u);
    expect(() => assertAllowedNavigationUrl("https://example.com/\0")).toThrow(
      /control characters/u,
    );

    for (const badMethod of [
      " Storage.getCookies",
      "Storage.getCookies ",
      "Page.navigate\n",
      "",
      "NotADomainMethod",
      123 as unknown as string,
    ]) {
      expect(() => assertAllowedCdpMethod(badMethod)).toThrow(/not allowed/u);
    }
  });

  it("pins a manifest public key whose deterministic Chrome extension ID matches LINGER_DEV_EXTENSION_ID", () => {
    const extensionRoot = fileURLToPath(new URL("../", import.meta.url));
    const manifestPath = path.join(extensionRoot, "static/manifest.json");
    const packagePath = path.join(extensionRoot, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      key: string;
      version: string;
      permissions: string[];
      host_permissions?: string[];
      optional_host_permissions?: string[];
    };
    const pkg = JSON.parse(readFileSync(packagePath, "utf8")) as {
      version: string;
    };
    const der = Buffer.from(manifest.key, "base64");
    const digest = createHash("sha256").update(der).digest();
    const derived = [...digest.subarray(0, 16)]
      .flatMap((byte) => [byte >> 4, byte & 0x0f])
      .map((nibble) => String.fromCharCode(97 + nibble))
      .join("");
    expect(derived).toBe(LINGER_DEV_EXTENSION_ID);
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.host_permissions).toBeUndefined();
    // Chrome Web Store installs only expose the "Allow access to file URLs"
    // toggle (needed by chrome.debugger for DOM.setFileInputFiles) when the
    // manifest declares a file: pattern; keep it optional and scoped strictly
    // to file:///* with no web host permissions.
    expect(manifest.optional_host_permissions).toEqual(["file:///*"]);
    expect(manifest.permissions).toContain("nativeMessaging");
    expect(manifest.permissions).toContain("debugger");
  });

  it("locks manifest permissions to the minimal 6-permission allowlist with no host permissions", () => {
    const manifestPath = path.join(
      fileURLToPath(new URL("../", import.meta.url)),
      "static/manifest.json",
    );
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      permissions: string[];
      host_permissions?: string[];
      optional_host_permissions?: string[];
    };
    expect([...manifest.permissions].sort()).toEqual([
      "alarms",
      "debugger",
      "nativeMessaging",
      "storage",
      "tabGroups",
      "tabs",
    ]);
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.optional_host_permissions).toEqual(["file:///*"]);
  });
});

it("restricts flattened auto-attach and rejects interception commands", () => {
  for (const filter of [
    [{ type: "service_worker" }],
    [{ type: "shared_worker", exclude: false }],
    [{ type: "tab" }],
    [{ type: "browser" }],
    [{}],
    null,
  ]) {
    expect(() =>
      assertAllowedCdpMethod("Target.setAutoAttach", {
        autoAttach: true,
        flatten: true,
        filter,
      }),
    ).toThrow(/filter/u);
  }
  for (const method of [
    "Fetch.enable",
    "Fetch.fulfillRequest",
    "Fetch.continueResponse",
    "Network.setRequestInterception",
    "Network.continueInterceptedRequest",
  ]) {
    expect(() => assertAllowedCdpMethod(method)).toThrow(/not allowed/u);
  }
});
