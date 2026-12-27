import { afterEach, describe, expect, it } from "vitest";

import {
  availabilitySummary,
  resolveAvailabilitySummary,
} from "@/features/rooms/members/agent-availability-text";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhDiagnosticShard from "@/i18n/locales/lingerx/runtime-diagnostics-lingerx.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  localRuntimeMessage,
  resolveLocalRuntimeMessage,
} from "./local-runtime-message";
import {
  formatCatalogDiagnostic,
  formatEmptyCatalogDiagnostic,
  matchEmptyCatalogDiagnostic,
} from "./runtime-diagnostics-lingerx";

const zhDiag = zhDiagnosticShard.runtimeDiagnosticsLingerx;
const zhAntigravityCopy = zhDiag.emptyCatalogWithApp.replace(
  "{app}",
  "Antigravity",
);
const enAntigravityCopy =
  "Antigravity hasn't returned any available models yet. Try again shortly or check model settings.";

afterEach(() => resetLanguageForTest());

describe("runtime-diagnostics-lingerx", () => {
  it("localizes Antigravity empty catalog diagnostics consistently in zh-CN and en", async () => {
    const enResult = formatEmptyCatalogDiagnostic(
      {
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Antigravity returned no selectable models",
        runtimeType: "antigravity",
      },
      translate,
    );
    expect(enResult).toEqual({
      kind: "empty_model_catalog",
      message: enAntigravityCopy,
      rawDiagnostic: "Antigravity returned no selectable models",
    });

    await setLanguage("zh-CN");
    const zhResult = formatEmptyCatalogDiagnostic(
      {
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Antigravity returned no selectable models",
        runtimeType: "antigravity",
      },
      translate,
    );
    expect(zhResult).toEqual({
      kind: "empty_model_catalog",
      message: zhAntigravityCopy,
      rawDiagnostic: "Antigravity returned no selectable models",
    });
    expect(zhResult?.message).not.toMatch(/empty_catalog|catalog_retry/iu);
  });

  it("matches case, whitespace, punctuation, and matching sibling runtime empty-catalog variants", async () => {
    await setLanguage("zh-CN");

    for (const raw of [
      "  antigravity   returned   no selectable models. ",
      "ANTIGRAVITY RETURNED NO SELECTABLE MODELS!",
      "Antigravity returned no available models;",
      "Antigravity catalog returned no selectable models",
      "Antigravity model/list returned no selectable models",
    ]) {
      const formatted = formatEmptyCatalogDiagnostic(
        {
          errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
          message: raw,
          runtimeType: "antigravity",
        },
        translate,
      );
      expect(formatted?.message).toBe(zhAntigravityCopy);
      expect(formatted?.rawDiagnostic).toBe(raw.trim());
    }

    const codexFormatted = formatEmptyCatalogDiagnostic(
      {
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Codex model/list returned no selectable models",
        runtimeType: "codex",
      },
      translate,
    );
    expect(codexFormatted?.message).toBe(
      zhDiag.emptyCatalogWithApp.replace("{app}", "Codex"),
    );

    const piFormatted = formatEmptyCatalogDiagnostic(
      {
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Pi returned no available models",
        runtimeType: "pi",
      },
      translate,
    );
    expect(piFormatted?.message).toBe(
      zhDiag.emptyCatalogWithApp.replace("{app}", "Pi"),
    );
  });

  it("refuses cross-runtime overrides when prose names a different runtime than structured runtimeType", async () => {
    await setLanguage("zh-CN");

    const mismatched = {
      errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
      message: "Codex model/list returned no selectable models",
      runtimeType: "antigravity" as const,
    };
    expect(matchEmptyCatalogDiagnostic(mismatched)).toBeNull();
    expect(formatEmptyCatalogDiagnostic(mismatched, translate)).toBeNull();

    // Must preserve the raw diagnostic rather than rewriting Antigravity as Codex.
    const resolved = resolveLocalRuntimeMessage(
      {
        error_code: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Codex model/list returned no selectable models",
        status: "error",
      },
      "antigravity",
      "Studio Mac",
      translate,
    );
    expect(resolved).toEqual({
      kind: "raw",
      text: "Codex model/list returned no selectable models",
    });

    const availabilityResolved = resolveAvailabilitySummary(
      {
        current_activity: {
          summary: "Codex model/list returned no selectable models",
        },
        reason: "runtime_error",
        status: "error",
      },
      translate,
      {
        error_code: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Codex model/list returned no selectable models",
        runtime_type: "antigravity",
        status: "error",
      },
    );
    expect(availabilityResolved).toEqual({
      kind: "standard",
      text: "Codex model/list returned no selectable models",
    });
  });

  it("rejects contextless prose, bare model messages, and non-OpenAPI codes", () => {
    expect(
      matchEmptyCatalogDiagnostic({ message: "No available models" }),
    ).toBeNull();
    expect(
      formatEmptyCatalogDiagnostic(
        { message: "No available models" },
        translate,
      ),
    ).toBeNull();
    expect(
      matchEmptyCatalogDiagnostic({
        message: "Antigravity returned no selectable models",
      }),
    ).toBeNull();
    expect(
      matchEmptyCatalogDiagnostic({
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "No available models",
      }),
    ).toBeNull();
    expect(
      matchEmptyCatalogDiagnostic({
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "No selectable models",
        runtimeType: "antigravity",
      }),
    ).toBeNull();
    expect(
      matchEmptyCatalogDiagnostic({
        errorCode: "RUNTIME_EMPTY_CATALOG",
        runtimeType: "antigravity",
      }),
    ).toBeNull();
    expect(
      matchEmptyCatalogDiagnostic({
        availabilityReason: "empty_catalog",
      }),
    ).toBeNull();
  });

  it("never misclassifies auth, quota, rate-limit, timeout, non-error, or unrelated diagnostics", () => {
    const nonMatchingCases = [
      {
        errorCode: "RUNTIME_AUTHENTICATION_REQUIRED",
        message: "Antigravity returned no selectable models",
        runtimeType: "antigravity" as const,
      },
      {
        errorCode: "RUNTIME_QUOTA_EXCEEDED",
        message: "Antigravity returned no selectable models",
        runtimeType: "antigravity" as const,
      },
      {
        errorCode: "RUNTIME_RATE_LIMITED",
        message: "Rate limit exceeded",
        runtimeType: "antigravity" as const,
      },
      {
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Antigravity returned no selectable models",
        runtimeStatus: "ready",
        runtimeType: "antigravity" as const,
      },
      {
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message:
          "Open agy and sign in with Google, or set GEMINI_API_KEY, as the Computer user",
        runtimeType: "antigravity" as const,
      },
      {
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Antigravity authentication check timed out",
        runtimeType: "antigravity" as const,
      },
      {
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Antigravity authentication could not be verified",
        runtimeType: "antigravity" as const,
      },
      {
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Antigravity diagnostic environment could not be prepared",
        runtimeType: "antigravity" as const,
      },
      {
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Antigravity returned no selectable models (429 rate limited)",
        runtimeType: "antigravity" as const,
      },
      {
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message:
          "Antigravity returned no selectable models: authentication required",
        runtimeType: "antigravity" as const,
      },
      {
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Antigravity session/new returned no session",
        runtimeType: "antigravity" as const,
      },
      {
        errorCode: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Antigravity returned no structured output",
        runtimeType: "antigravity" as const,
      },
      {
        availabilityReason: "paused_by_admin",
        message: "Antigravity returned no selectable models",
        runtimeType: "antigravity" as const,
      },
    ];

    for (const input of nonMatchingCases) {
      expect(matchEmptyCatalogDiagnostic(input)).toBeNull();
    }
  });

  it("keeps composer localRuntimeMessage and availabilitySummary wording identical and clears cleanly on recovery", async () => {
    await setLanguage("zh-CN");

    const runtimeResolved = resolveLocalRuntimeMessage(
      {
        error_code: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Antigravity returned no selectable models",
        status: "error",
      },
      "antigravity",
      "Studio Mac",
      translate,
    );
    const availabilityResolved = resolveAvailabilitySummary(
      {
        current_activity: {
          summary: "Antigravity returned no selectable models",
        },
        reason: "runtime_error",
        status: "error",
      },
      translate,
      {
        error_code: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Antigravity returned no selectable models",
        runtime_type: "antigravity",
        status: "error",
      },
    );

    expect(runtimeResolved).toEqual({
      kind: "empty_model_catalog",
      rawDiagnostic: "Antigravity returned no selectable models",
      text: zhAntigravityCopy,
    });
    expect(availabilityResolved).toEqual({
      kind: "empty_model_catalog",
      rawDiagnostic: "Antigravity returned no selectable models",
      text: zhAntigravityCopy,
    });
    expect(
      localRuntimeMessage(
        {
          error_code: "RUNTIME_DIAGNOSTIC_FAILED",
          message: "Antigravity returned no selectable models",
          status: "error",
        },
        "antigravity",
        "Studio Mac",
        translate,
      ),
    ).toBe(
      availabilitySummary(
        {
          current_activity: {
            summary: "Antigravity returned no selectable models",
          },
          reason: "runtime_error",
          status: "error",
        },
        translate,
      ),
    );

    // Explicit auth error code continues to use standard coded localization.
    expect(
      localRuntimeMessage(
        {
          error_code: "RUNTIME_AUTHENTICATION_REQUIRED",
          message: "Antigravity returned no selectable models",
        },
        "antigravity",
        "Studio Mac",
        translate,
      ),
    ).toBe(
      zhCN.localRuntimeMessage.signInRequired
        .replace("{computer}", "Studio Mac")
        .replace("{app}", "Antigravity"),
    );

    // Recovery to online clears any prior empty-catalog diagnostic.
    expect(
      resolveAvailabilitySummary(
        {
          reason: "online",
          status: "online",
        },
        translate,
        {
          error_code: "RUNTIME_DIAGNOSTIC_FAILED",
          message: "Antigravity returned no selectable models",
          runtime_type: "antigravity",
          status: "error",
        },
      ),
    ).toBeUndefined();
  });

  it("prioritizes all structured catalog diagnostic codes in both zh-CN and en-US", async () => {
    const cases = [
      {
        code: "RUNTIME_PROXY_UNREACHABLE" as const,
        raw: "Antigravity local proxy unreachable: proxyconnect tcp: dial tcp 127.0.0.1:64268: connect: connection refused",
        en: "The local proxy connection was interrupted. Trying to reconnect — click Retry or restart the app.",
        zh: zhDiag.proxyUnreachable,
        stale: false,
        status: "error" as const,
      },
      {
        code: "RUNTIME_CATALOG_UPSTREAM_FAILED" as const,
        raw: "Antigravity upstream model service failed: unexpected EOF",
        en: "Unable to reach the Antigravity model service right now. Check your network or proxy settings and try again.",
        zh: zhDiag.catalogUpstreamFailedWithApp.replace("{app}", "Antigravity"),
        stale: false,
        status: "error" as const,
      },
      {
        code: "RUNTIME_CATALOG_TIMEOUT" as const,
        raw: "Antigravity model catalog fetch timed out",
        en: "Fetching the model list from Antigravity timed out. Please click Retry shortly.",
        zh: zhDiag.catalogTimeoutWithApp.replace("{app}", "Antigravity"),
        stale: false,
        status: "error" as const,
      },
      {
        code: "RUNTIME_CATALOG_EMPTY" as const,
        raw: "Antigravity returned no selectable models",
        en: enAntigravityCopy,
        zh: zhAntigravityCopy,
        stale: false,
        status: "error" as const,
      },
      {
        code: "RUNTIME_CATALOG_STALE" as const,
        raw: "Using cached Antigravity models while refresh retries",
        en: "Using cached Antigravity models while model list refresh retries in the background.",
        zh: zhDiag.catalogStaleWithApp.replace("{app}", "Antigravity"),
        stale: true,
        status: "ready" as const,
      },
    ];

    for (const tc of cases) {
      resetLanguageForTest();
      const enFmt = formatCatalogDiagnostic(
        {
          errorCode: tc.code,
          message: tc.raw,
          runtimeStatus: tc.status,
          runtimeType: "antigravity",
        },
        translate,
      );
      expect(enFmt).toEqual({
        code: tc.code,
        kind: "catalog_diagnostic",
        message: tc.en,
        rawDiagnostic: tc.raw,
        stale: tc.stale,
      });

      const enResolved = resolveLocalRuntimeMessage(
        { error_code: tc.code, message: tc.raw, status: tc.status },
        "antigravity",
        "Studio Mac",
        translate,
      );
      expect(enResolved).toEqual({
        code: tc.code,
        kind: "catalog_diagnostic",
        rawDiagnostic: tc.raw,
        stale: tc.stale,
        text: tc.en,
      });

      await setLanguage("zh-CN");
      const zhResolved = resolveLocalRuntimeMessage(
        { error_code: tc.code, message: tc.raw, status: tc.status },
        "antigravity",
        "Studio Mac",
        translate,
      );
      expect(zhResolved).toEqual({
        code: tc.code,
        kind: "catalog_diagnostic",
        rawDiagnostic: tc.raw,
        stale: tc.stale,
        text: tc.zh,
      });

      const zhAvailability = resolveAvailabilitySummary(
        {
          current_activity: { summary: tc.raw },
          reason: tc.stale ? "online" : "runtime_error",
          status: tc.stale ? "online" : "error",
        },
        translate,
        {
          error_code: tc.code,
          message: tc.raw,
          runtime_type: "antigravity",
          status: tc.status,
        },
      );
      expect(zhAvailability).toEqual({
        code: tc.code,
        kind: "catalog_diagnostic",
        rawDiagnostic: tc.raw,
        stale: tc.stale,
        text: tc.zh,
      });
    }
  });
});
