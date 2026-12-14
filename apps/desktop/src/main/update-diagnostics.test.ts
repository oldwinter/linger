import { describe, expect, it } from "vitest";

import {
  UpdateFetchError,
  classifyUpdateCheckError,
  formatEscalatedCheckDiagnostic,
  sanitizeDiagnosticUrl,
} from "./update-diagnostics.js";
import { ManifestError } from "./update-manifest.js";

describe("update-diagnostics", () => {
  it("sanitizes URLs by stripping credentials, query strings, and fragments", () => {
    expect(
      sanitizeDiagnosticUrl(
        "https://user:secret@releases.example.com/channels/stable/app-manifest.json?token=abc#frag",
      ),
    ).toEqual({
      url: "https://releases.example.com/channels/stable/app-manifest.json",
      host: "releases.example.com",
    });
    expect(sanitizeDiagnosticUrl("not a url")).toBeUndefined();
  });

  it("classifies timeout, DNS, HTTP 403/5xx, redirect, TLS, network, and manifest errors", () => {
    const url =
      "https://github.com/oldwinter/linger/releases/download/channel-stable/app-manifest.json?sig=1";

    expect(
      classifyUpdateCheckError(
        new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        ),
        { url },
        { plainErrorMessage: true },
      ),
    ).toEqual({
      message: "The operation was aborted due to timeout",
      url: "https://github.com/oldwinter/linger/releases/download/channel-stable/app-manifest.json",
      host: "github.com",
      errorCategory: "timeout",
    });

    expect(
      classifyUpdateCheckError(new Error("net::ERR_NAME_NOT_RESOLVED"), {
        url,
      }),
    ).toMatchObject({
      errorCategory: "dns",
      host: "github.com",
    });

    expect(
      classifyUpdateCheckError(
        new UpdateFetchError(
          "/channels/stable/app-manifest.json returned HTTP 403",
          {
            url: "https://releases.example.com/channels/stable/app-manifest.json",
            httpStatus: 403,
          },
        ),
      ),
    ).toMatchObject({
      errorCategory: "http_403",
      httpStatus: 403,
      host: "releases.example.com",
    });

    expect(
      classifyUpdateCheckError(
        new UpdateFetchError("/manifest.json returned HTTP 502", {
          url,
          httpStatus: 502,
        }),
      ),
    ).toMatchObject({
      errorCategory: "http_5xx",
      httpStatus: 502,
    });

    expect(
      classifyUpdateCheckError(
        new UpdateFetchError("Redirect was cancelled", {
          url,
          errorCategory: "redirect_blocked",
        }),
      ),
    ).toMatchObject({
      errorCategory: "redirect_blocked",
    });

    expect(
      classifyUpdateCheckError(new Error("net::ERR_CERT_AUTHORITY_INVALID"), {
        url,
      }),
    ).toMatchObject({
      errorCategory: "tls",
    });

    expect(
      classifyUpdateCheckError(new TypeError("fetch failed"), { url }),
    ).toMatchObject({
      errorCategory: "network",
    });

    expect(
      classifyUpdateCheckError(
        new ManifestError("Update signature does not match"),
        {
          url,
        },
      ),
    ).toMatchObject({
      errorCategory: "manifest",
    });

    const restrictedIpErr = Object.assign(
      new Error("Refusing direct update connection to restricted IP address"),
      { code: "ERR_UPDATE_RESTRICTED_IP" },
    );
    expect(
      classifyUpdateCheckError(
        new UpdateFetchError(restrictedIpErr.message, {
          url,
          cause: restrictedIpErr,
        }),
      ),
    ).toMatchObject({
      errorCategory: "restricted_ip",
    });

    const restrictedHostErr = Object.assign(
      new Error("Refusing update request to restricted host"),
      { code: "ERR_UPDATE_RESTRICTED_HOST" },
    );
    expect(classifyUpdateCheckError(restrictedHostErr, { url })).toMatchObject({
      errorCategory: "restricted_ip",
    });

    const blockedRedirectErr = Object.assign(
      new Error("Refusing update redirect to restricted host"),
      { code: "ERR_UPDATE_REDIRECT_BLOCKED" },
    );
    expect(classifyUpdateCheckError(blockedRedirectErr, { url })).toMatchObject(
      {
        errorCategory: "redirect_blocked",
      },
    );
  });

  it("formats a concise escalated diagnostic summary", () => {
    const diag = classifyUpdateCheckError(
      new UpdateFetchError(
        "/channels/stable/app-manifest.json returned HTTP 403",
        {
          url: "https://releases.example.com/channels/stable/app-manifest.json",
          httpStatus: 403,
        },
      ),
    );
    expect(formatEscalatedCheckDiagnostic(diag, 3)).toBe(
      "Update check failed 3 consecutive times with HTTP 403 (http_403) at https://releases.example.com/channels/stable/app-manifest.json: /channels/stable/app-manifest.json returned HTTP 403",
    );
  });
});
