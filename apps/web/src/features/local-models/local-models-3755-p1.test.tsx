import { describe, expect, it } from "vitest";

import { resetLanguageForTest, translate } from "@/i18n/language";

import {
  actionErrorCopy,
  byokFailureCopy,
  modelErrorCopy,
  modelSourceFailureCopy,
} from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import { normalizeLocalModelsView } from "./topology-normalize";

describe("Chaos QA #3755 P1-1 & P1-3: BYOK/LocalModel error sanitization and non-string detail crash guard", () => {
  it("sanitizes ANSI-wrapped paths, userless/single-token URL credentials, and Python tracebacks in BYOK failures", () => {
    resetLanguageForTest();
    const unsafeSamples = [
      "\u001b[31m/Users/qa_host/Library/Application Support/LingerX/tts-sidecar\u001b[0m",
      "\u001b[31m/tmp/linger-daemon/ipc\u001b[0m",
      "\ufffd31m/Users/qa_host/secret\ufffdm",
      "\ufffd31m/etc/passwd",
      "\u009b31m/Users/qa_host/secret\u009bm",
      "\u001b[31mhttps://:sk_live_qa_synthetic_999@api.example.invalid/v1\u001b[0m rejected (HTTP 401)",
      "postgres://:qa_synthetic_pass@db.example.invalid:5432/prod",
      "https://tok_secret@host.example.invalid/path",
      'Traceback (most recent call last): File "loader.py", line 42, in load',
      "at <anonymous> (eval)",
    ];

    for (const sample of unsafeSamples) {
      expect(
        byokFailureCopy("BYOK_AUTH_FAILED", sample, translate),
        sample,
      ).toBe(translate(m.sourceByokAuthFailed));
      expect(
        modelSourceFailureCopy(
          {
            code: "BYOK_GATEWAY_FAILED",
            details: [{ field: "gateway", reason: sample }],
          },
          translate,
        ),
        sample,
      ).toBe(translate(m.sourceByokGatewayFailed));
    }

    // Generic TeamHubError.message fallback must not override specific BYOK code when serverMessage was unsafe or empty.
    expect(
      modelSourceFailureCopy(
        {
          code: "BYOK_AUTH_FAILED",
          message:
            "The server could not complete this request (409). Try again.",
          serverMessage:
            "\u001b[31mhttps://:sk_live_qa_synthetic_999@api.example.invalid/v1\u001b[0m",
        },
        translate,
      ),
    ).toBe(translate(m.sourceByokAuthFailed));

    // Benign BYOK messages remain intact.
    expect(
      byokFailureCopy(
        "BYOK_AUTH_FAILED",
        "https://api.example.com/v1/chat/completions rejected the API key (HTTP 401).",
        translate,
      ),
    ).toBe(
      "https://api.example.com/v1/chat/completions rejected the API key (HTTP 401).",
    );
  });

  it("guards modelErrorCopy and actionErrorCopy against Unix sockets, ANSI/tracebacks, and non-string detail objects", () => {
    resetLanguageForTest();
    const rawSocket =
      "dial unix /Users/qa_host/.lingerx/localmodels.sock: connect: no such file or directory";

    expect(
      modelErrorCopy({ code: "INVALID_STATE", detail: rawSocket }, translate),
    ).toBe(translate(m.errorInvalidState));
    expect(
      modelErrorCopy(
        { code: "INVALID_STATE", detail: { bad: 1 } as unknown as string },
        translate,
      ),
    ).toBe(translate(m.errorInvalidState));
    expect(
      actionErrorCopy("LOCAL_MODEL_INVALID_STATE", translate, rawSocket),
    ).toBe(translate(m.refusalInvalidState));
    expect(
      actionErrorCopy("LOCAL_MODEL_INVALID_STATE", translate, { bad: 1 }),
    ).toBe(translate(m.refusalInvalidState));

    const benign = "Model is retired; remove it to free disk space.";
    expect(
      modelErrorCopy({ code: "INVALID_STATE", detail: benign }, translate),
    ).toBe(benign);
    expect(
      actionErrorCopy("LOCAL_MODEL_INVALID_STATE", translate, benign),
    ).toBe(benign);
  });

  it("normalizes unsafe and non-string error.detail at the localModelsQueryOptions boundary", () => {
    const view = normalizeLocalModelsView({
      models: [
        {
          model: {
            error: {
              code: "INVALID_STATE",
              detail: { bad: 1 },
            },
            id: "qwen3-4b:Q4_K_M",
          },
        },
        {
          model: {
            error: {
              code: "INVALID_STATE",
              detail:
                "dial unix /Users/qa_host/.lingerx/localmodels.sock: connect: no such file or directory",
            },
            id: "qwen3-8b:Q4_K_M",
          },
        },
        {
          model: {
            error: {
              code: "INVALID_STATE",
              detail: "Model is retired; remove it to free disk space.",
            },
            id: "qwen3-1.7b:Q4_K_M",
          },
        },
      ],
      pools: [],
    });

    const models = view.models as Array<{
      model: { error?: { detail?: unknown } };
    }>;
    expect(models[0]?.model.error?.detail).toBeUndefined();
    expect(models[1]?.model.error?.detail).toBeUndefined();
    expect(models[2]?.model.error?.detail).toBe(
      "Model is retired; remove it to free disk space.",
    );
  });
});
