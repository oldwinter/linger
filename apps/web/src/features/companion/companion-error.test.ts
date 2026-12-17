import { afterEach, describe, expect, it } from "vitest";

import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { formatCompanionError } from "./companion-error";

afterEach(() => {
  resetLanguageForTest();
});

describe("formatCompanionError", () => {
  it("maps structured Companion TeamHub error codes and INVALID_REQUEST validation strings in zh-CN and en", async () => {
    const cases: ReadonlyArray<{
      readonly error: unknown;
      readonly expectedEn: RegExp;
      readonly expectedZh: string;
    }> = [
      {
        error: new TeamHubError({
          code: "INVALID_REQUEST",
          message: "invalid LGRENT1 entitlement token format",
          serverMessage: "invalid LGRENT1 entitlement token format",
          status: 400,
        }),
        expectedEn: /Invalid LGRENT1 entitlement token format/i,
        expectedZh: zhCN.companion.errorInvalidEntitlementFormat,
      },
      {
        error: new TeamHubError({
          code: "COMPANION_NOT_CONFIGURED",
          message: "Configure a Companion Cloud endpoint first",
          serverMessage: "Configure a Companion Cloud endpoint first",
          status: 400,
        }),
        expectedEn: /Configure a Companion server endpoint first/i,
        expectedZh: zhCN.companion.errorNotConfigured,
      },
      {
        error: new TeamHubError({
          code: "INVALID_REQUEST",
          message:
            "invalid companion configuration: recovery phrase contains an unknown BIP-39 word: word 1",
          serverMessage:
            "invalid companion configuration: recovery phrase contains an unknown BIP-39 word: word 1",
          status: 400,
        }),
        expectedEn: /Word 1 is not in the BIP-39 English wordlist/i,
        expectedZh: zhCN.companion.errorMnemonicUnknownWordAt.replace(
          "{index}",
          "1",
        ),
      },
      {
        error: new TeamHubError({
          code: "INVALID_REQUEST",
          message:
            "invalid companion configuration: recovery phrase checksum is invalid",
          serverMessage:
            "invalid companion configuration: recovery phrase checksum is invalid",
          status: 400,
        }),
        expectedEn: /checksum is invalid/i,
        expectedZh: zhCN.companion.errorMnemonicChecksum,
      },
      {
        error: new TeamHubError({
          code: "INVALID_REQUEST",
          message:
            "invalid companion configuration: endpoint_url must be a public absolute http or https URL without credentials, query, or fragment",
          serverMessage:
            "invalid companion configuration: endpoint_url must be a public absolute http or https URL without credentials, query, or fragment",
          status: 400,
        }),
        expectedEn:
          /valid public http:\/\/ or https:\/\/ Companion server URL/i,
        expectedZh: zhCN.companion.errorInvalidEndpointUrl,
      },
      {
        error: new TeamHubError({
          code: "COMPANION_RECOVERY_PHRASE_MISMATCH",
          message: "The 24-word recovery phrase does not match this vault",
          serverMessage:
            "The 24-word recovery phrase does not match this vault",
          status: 400,
        }),
        expectedEn: /does not match this vault/i,
        expectedZh: zhCN.companion.errorRecoveryPhraseMismatch,
      },
      {
        error: "companion cloud endpoint is not configured",
        expectedEn: /Configure a Companion server endpoint first/i,
        expectedZh: zhCN.companion.errorNotConfigured,
      },
    ];

    for (const tc of cases) {
      expect(formatCompanionError(tc.error, translate)).toMatch(tc.expectedEn);
    }

    await setLanguage("zh-CN");
    for (const tc of cases) {
      expect(formatCompanionError(tc.error, translate)).toBe(tc.expectedZh);
    }
  });

  it("preserves localized transport/generic TeamHub errors and falls back safely for unknown errors", async () => {
    await setLanguage("zh-CN");

    const transport = new TeamHubTransportError();
    expect(formatCompanionError(transport, translate)).toBe(transport.message);

    const rateLimited = new TeamHubError({
      code: "RATE_LIMITED",
      message: zhCN.teamHubErrors.rateLimited,
      status: 429,
    });
    expect(formatCompanionError(rateLimited, translate)).toBe(
      zhCN.teamHubErrors.rateLimited,
    );

    const unknown = new TeamHubError({
      code: "INVALID_REQUEST",
      message: "some unexpected raw backend detail",
      serverMessage: "some unexpected raw backend detail",
      status: 400,
    });
    expect(formatCompanionError(unknown, translate)).toBe(
      zhCN.companion.errorActionFailed,
    );
    expect(formatCompanionError(new Error("raw failure"), translate)).toBe(
      zhCN.companion.errorActionFailed,
    );
  });
});
