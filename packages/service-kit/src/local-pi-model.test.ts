import { describe, expect, it } from "vitest";
import {
  findRuntimeModelMatch,
  isManagedLocalOrByokPiModel,
  managedPiModelSource,
  normalizeDshModelId,
  normalizeLocalPiModel,
  resolveVerifiedLocalModelMatch,
  sameLocalPiModel,
} from "./local-pi-model.js";

describe("normalizeLocalPiModel", () => {
  it("strips the legacy localmodels-library/ prefix only for localmodels-lib-* models", () => {
    expect(
      normalizeLocalPiModel(
        "  localmodels-library/localmodels-lib-qwen3-4b/Qwen3-4B  ",
      ),
    ).toBe("localmodels-lib-qwen3-4b/Qwen3-4B");
    expect(normalizeLocalPiModel("localmodels-lib-qwen3-4b/Qwen3-4B")).toBe(
      "localmodels-lib-qwen3-4b/Qwen3-4B",
    );
    expect(normalizeLocalPiModel("localmodels-library/qwen3-coder-30b")).toBe(
      "localmodels-library/qwen3-coder-30b",
    );
    expect(normalizeLocalPiModel("localmodels-byok/gpt-5")).toBe(
      "localmodels-byok/gpt-5",
    );
    expect(normalizeLocalPiModel(undefined)).toBeUndefined();
    expect(normalizeLocalPiModel(null)).toBeUndefined();
  });
});

describe("sameLocalPiModel", () => {
  it("never treats missing or blank selectors as equal", () => {
    expect(sameLocalPiModel(undefined, undefined)).toBe(false);
    expect(sameLocalPiModel(null, undefined)).toBe(false);
    expect(sameLocalPiModel("", "")).toBe(false);
    expect(sameLocalPiModel("   ", "   ")).toBe(false);
    expect(
      sameLocalPiModel(undefined, "localmodels-lib-qwen3-4b/Qwen3-4B"),
    ).toBe(false);
  });

  it("matches normalized legacy and direct-Pi local selectors", () => {
    expect(
      sameLocalPiModel(
        "localmodels-library/localmodels-lib-qwen3-4b/Qwen3-4B",
        "localmodels-lib-qwen3-4b/Qwen3-4B",
      ),
    ).toBe(true);
    expect(
      sameLocalPiModel(
        "localmodels-lib-qwen3-4b/Qwen3-4B",
        "localmodels-lib-qwen3-8b/Qwen3-8B",
      ),
    ).toBe(false);
  });
});

describe("findRuntimeModelMatch", () => {
  const mixedPiCatalog = [
    { id: "localmodels-byok/claude-sonnet-4", isDefault: true },
    { id: "localmodels-lib-qwen3-4b/Qwen3-4B", isDefault: false },
    { id: "localmodels-lib-llama3-8b/Llama3-8B", isDefault: false },
  ] as const;

  it("matches legacy localmodels-library/ selectors without falling back to BYOK default", () => {
    expect(
      findRuntimeModelMatch(
        mixedPiCatalog,
        "pi",
        "localmodels-library/localmodels-lib-llama3-8b/Llama3-8B",
      )?.id,
    ).toBe("localmodels-lib-llama3-8b/Llama3-8B");
  });

  it("matches legacy localmodels/localmodels-agent to a local library model even when BYOK is default", () => {
    expect(
      findRuntimeModelMatch(
        mixedPiCatalog,
        "pi",
        "localmodels/localmodels-agent",
      )?.id,
    ).toBe("localmodels-lib-qwen3-4b/Qwen3-4B");
  });

  it("matches legacy BYOK sentinels to localmodels-byok/* even when a local model is default", () => {
    const localDefaultCatalog = [
      { id: "localmodels-lib-qwen3-4b/Qwen3-4B", isDefault: true },
      { id: "localmodels-byok/gpt-5", isDefault: false },
    ] as const;
    expect(
      findRuntimeModelMatch(
        localDefaultCatalog,
        "pi",
        "localmodels/localmodels-byok",
      )?.id,
    ).toBe("localmodels-byok/gpt-5");
    expect(
      findRuntimeModelMatch(localDefaultCatalog, "pi", "localmodels-byok")?.id,
    ).toBe("localmodels-byok/gpt-5");
  });

  it("handles <runtime>-default and keeps non-Pi matching strict", () => {
    expect(findRuntimeModelMatch(mixedPiCatalog, "pi", "pi-default")?.id).toBe(
      "localmodels-byok/claude-sonnet-4",
    );
    expect(
      findRuntimeModelMatch(
        [{ id: "claude-sonnet-4", isDefault: true }],
        "claude",
        "localmodels-library/localmodels-lib-qwen3-4b/Qwen3-4B",
      ),
    ).toBeUndefined();
  });

  it("honors snake_case is_default from API catalog entries and classifies managed sources", () => {
    const apiCatalog = [
      { id: "localmodels-lib-a/A", is_default: false },
      { id: "localmodels-lib-b/B", is_default: true },
      { id: "localmodels-byok/gpt-5", is_default: false },
    ] as const;
    expect(
      findRuntimeModelMatch(apiCatalog, "pi", "localmodels/localmodels-agent")
        ?.id,
    ).toBe("localmodels-lib-b/B");
    expect(managedPiModelSource("localmodels/localmodels-agent")).toBe("local");
    expect(
      managedPiModelSource("localmodels-library/localmodels-lib-a/A"),
    ).toBe("local");
    expect(managedPiModelSource("localmodels/localmodels-byok")).toBe("byok");
    expect(managedPiModelSource("localmodels-byok/gpt-5")).toBe("byok");
    expect(managedPiModelSource("anthropic/claude-sonnet-4")).toBeUndefined();
  });

  it("ignores null, non-object, and malformed elements in runtime models without throwing (#2750)", () => {
    const malformedCatalog = [
      null,
      undefined,
      { id: null },
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
    ] as unknown as readonly { id: string; label?: string }[];

    expect(
      findRuntimeModelMatch(malformedCatalog, "claude", "claude-sonnet-4-5"),
    ).toEqual({ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" });
    expect(
      findRuntimeModelMatch(malformedCatalog, "claude", "claude-default"),
    ).toEqual({ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" });
    expect(
      findRuntimeModelMatch(
        "not-an-array" as unknown as readonly { id: string }[],
        "claude",
        "claude-sonnet-4-5",
      ),
    ).toBeUndefined();
    expect(
      findRuntimeModelMatch(
        [
          null,
          { id: "localmodels-lib-qwen3-4b/Qwen3-4B" },
        ] as unknown as readonly {
          id: string;
        }[],
        "pi",
        "localmodels/localmodels-agent",
      )?.id,
    ).toBe("localmodels-lib-qwen3-4b/Qwen3-4B");
    expect(
      findRuntimeModelMatch(
        [
          null,
          { id: "deepseek-official/deepseek-flash" },
        ] as unknown as readonly {
          id: string;
        }[],
        "dsh",
        "deepseek-v4-flash",
      )?.id,
    ).toBe("deepseek-official/deepseek-flash");
  });
});

describe("resolveVerifiedLocalModelMatch (P1-7 Air-Gap BYOK isolation)", () => {
  const localCatalog = [
    {
      id: "qwen3-8b",
      name: "Qwen3 8B",
      vision: false,
      usedByAgentIds: ["actor-bound-local"],
    },
  ] as const;

  it("never classifies localmodels-byok/<same-name> or cloud provider/<same-name> as local", () => {
    expect(
      resolveVerifiedLocalModelMatch({
        modelId: "localmodels-byok/qwen3-8b",
        actorId: "actor-remote-byok",
        localModels: localCatalog,
      }),
    ).toEqual({ isLocal: false, matchedLocal: undefined });

    expect(
      resolveVerifiedLocalModelMatch({
        modelId: "openai/qwen3-8b",
        actorId: "actor-openai",
        localModels: localCatalog,
      }),
    ).toEqual({ isLocal: false, matchedLocal: undefined });

    // Even if stale used_by existed, explicit BYOK selector stays non-local
    expect(
      resolveVerifiedLocalModelMatch({
        modelId: "localmodels-byok/qwen3-8b",
        actorId: "actor-bound-local",
        localModels: localCatalog,
      }),
    ).toEqual({ isLocal: false, matchedLocal: undefined });
  });

  it("classifies managed local library, ollama, lmstudio, and bound local agents as local", () => {
    const lib = resolveVerifiedLocalModelMatch({
      modelId: "localmodels-lib-qwen/qwen3-8b",
      actorId: "actor-any",
      localModels: localCatalog,
    });
    expect(lib.isLocal).toBe(true);
    expect(lib.matchedLocal?.id).toBe("qwen3-8b");

    const bound = resolveVerifiedLocalModelMatch({
      modelId: "qwen3-8b",
      runtimeType: "pi",
      actorId: "actor-bound-local",
      localModels: localCatalog,
    });
    expect(bound.isLocal).toBe(true);
    expect(bound.matchedLocal?.id).toBe("qwen3-8b");

    const ollama = resolveVerifiedLocalModelMatch({
      modelId: "ollama/qwen3-8b",
      actorId: "actor-ollama",
      localModels: localCatalog,
    });
    expect(ollama.isLocal).toBe(true);
    expect(ollama.matchedLocal?.id).toBe("qwen3-8b");
  });

  it("Round 2 P1-7: rejects ollama/lmstudio prefixes on empty or non-matching catalog, unresolved runtime defaults, and stale used_by mismatches", () => {
    // Empty local catalog: ollama/distant and lmstudio/distant MUST NOT pass as local
    expect(
      resolveVerifiedLocalModelMatch({
        modelId: "ollama/distant",
        actorId: "actor-1",
        localModels: [],
      }),
    ).toEqual({ isLocal: false, matchedLocal: undefined });
    expect(
      resolveVerifiedLocalModelMatch({
        modelId: "lmstudio/distant",
        actorId: "actor-2",
        localModels: [],
      }),
    ).toEqual({ isLocal: false, matchedLocal: undefined });

    // Populated catalog without "distant": still rejected
    expect(
      resolveVerifiedLocalModelMatch({
        modelId: "ollama/distant",
        actorId: "actor-1",
        localModels: localCatalog,
      }),
    ).toEqual({ isLocal: false, matchedLocal: undefined });

    // Stale used_by + pi-default resolved to BYOK -> MUST be non-local
    expect(
      resolveVerifiedLocalModelMatch({
        modelId: "pi-default",
        resolvedModelId: "localmodels-byok/gpt-5",
        runtimeType: "pi",
        actorId: "actor-bound-local",
        localModels: localCatalog,
      }),
    ).toEqual({ isLocal: false, matchedLocal: undefined });

    // Stale used_by + unresolved pi-default -> fail-closed non-local
    expect(
      resolveVerifiedLocalModelMatch({
        modelId: "pi-default",
        runtimeType: "pi",
        actorId: "actor-bound-local",
        localModels: localCatalog,
      }),
    ).toEqual({ isLocal: false, matchedLocal: undefined });

    // Stale used_by + unrelated bare model -> fail-closed non-local
    expect(
      resolveVerifiedLocalModelMatch({
        modelId: "claude-sonnet-4-5",
        runtimeType: "claude",
        actorId: "actor-bound-local",
        localModels: localCatalog,
      }),
    ).toEqual({ isLocal: false, matchedLocal: undefined });
  });

  it("Round 3 P1-7: restricts used_by local certification strictly to Pi runtime", () => {
    // Non-Pi runtimes (antigravity, claude) or unknown runtime with matching
    // bare model name + stale used_by MUST NOT be classified as local.
    expect(
      resolveVerifiedLocalModelMatch({
        modelId: "qwen3-8b",
        runtimeType: "antigravity",
        actorId: "actor-bound-local",
        localModels: localCatalog,
      }),
    ).toEqual({ isLocal: false, matchedLocal: undefined });

    expect(
      resolveVerifiedLocalModelMatch({
        modelId: "qwen3-8b",
        runtimeType: "claude",
        actorId: "actor-bound-local",
        localModels: localCatalog,
      }),
    ).toEqual({ isLocal: false, matchedLocal: undefined });

    expect(
      resolveVerifiedLocalModelMatch({
        modelId: "qwen3-8b",
        actorId: "actor-bound-local",
        localModels: localCatalog,
      }),
    ).toEqual({ isLocal: false, matchedLocal: undefined });

    // Same computer + Pi runtime + matching model + used_by -> verified local
    expect(
      resolveVerifiedLocalModelMatch({
        modelId: "qwen3-8b",
        runtimeType: "pi",
        actorId: "actor-bound-local",
        localModels: localCatalog,
      }),
    ).toMatchObject({ isLocal: true, matchedLocal: { id: "qwen3-8b" } });
  });
});

describe("findRuntimeModelMatch for dsh legacy aliases", () => {
  const dshCatalog = [
    { id: "deepseek-official/deepseek-chat", isDefault: true },
    { id: "deepseek-official/deepseek-flash" },
    { id: "deepseek-official/deepseek-reasoner" },
  ];

  it("normalizes legacy deepseek-v4-flash and ACP JSON pair selectors to discovered dsh models", () => {
    expect(normalizeDshModelId("deepseek-official/deepseek-v4-flash")).toBe(
      "deepseek-official/deepseek-flash",
    );
    expect(
      normalizeDshModelId('["deepseek-official","deepseek-v4-flash"]'),
    ).toBe("deepseek-official/deepseek-flash");

    expect(
      findRuntimeModelMatch(
        dshCatalog,
        "dsh",
        "deepseek-official/deepseek-v4-flash",
      ),
    ).toEqual({ id: "deepseek-official/deepseek-flash" });
    expect(
      findRuntimeModelMatch(
        dshCatalog,
        "dsh",
        '["deepseek-official","deepseek-v4-flash"]',
      ),
    ).toEqual({ id: "deepseek-official/deepseek-flash" });
    expect(
      findRuntimeModelMatch(dshCatalog, "dsh", "deepseek-v4-flash"),
    ).toEqual({ id: "deepseek-official/deepseek-flash" });
    expect(findRuntimeModelMatch(dshCatalog, "dsh", "dsh-default")).toEqual({
      id: "deepseek-official/deepseek-chat",
      isDefault: true,
    });
  });
});

describe("isManagedLocalOrByokPiModel", () => {
  it.each([
    ["localmodels/qwen4", true],
    ["localmodels-library/qwen3-4b", true],
    ["localmodels-llm/qwen4", true],
    ["localmodels-lib-qwen4/Qwen4", true],
    ["localmodels-byok", true],
    ["  localmodels-byok  ", true],
    ["localmodels-byok/Qwen4-35B-A3B", true],
    ["localmodels-byok-custom/Qwen4", true],
    ["localmodels/", false],
    ["localmodels/   ", false],
    ["/qwen4", false],
    ["localmodels", false],
    ["localmodels-lib-", false],
    ["localmodels-lib-/qwen", true],
    ["anthropic/claude-sonnet-4", false],
    ["openai/gpt-5", false],
    ["claude-sonnet-4", false],
    ["", false],
    ["   ", false],
    [undefined, false],
    [null, false],
  ] as const)("classifies %j -> %s", (modelId, expected) => {
    expect(isManagedLocalOrByokPiModel(modelId)).toBe(expected);
  });
});
