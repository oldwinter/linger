import { authorizationLink, classifyOmlxDescriptorProvider } from "./index.js";
import { describe, expect, it } from "vitest";

import {
  asError,
  displayText,
  errorMessage,
  isNodeError,
  isRecord,
  isWindowsReservedName,
  orderByRegion,
  requestBodyText,
  requestUrlText,
  sleep,
  sourceRegion,
} from "./index.js";

describe("isRecord", () => {
  it("accepts objects and rejects arrays, null, and primitives", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord("text")).toBe(false);
    expect(isRecord(undefined)).toBe(false);
  });
});

describe("isNodeError", () => {
  it("requires an Error with a string code and optionally matches it", () => {
    const error = Object.assign(new Error("missing"), { code: "ENOENT" });
    expect(isNodeError(error)).toBe(true);
    expect(isNodeError(error, "ENOENT")).toBe(true);
    expect(isNodeError(error, "EACCES")).toBe(false);
    expect(isNodeError(new Error("plain"))).toBe(false);
    expect(isNodeError({ code: "ENOENT" })).toBe(false);
    expect(isNodeError(Object.assign(new Error("x"), { code: 1 }))).toBe(false);
  });
});

describe("asError", () => {
  it("returns Errors as is and wraps everything else with a cause", () => {
    const error = new Error("boom");
    expect(asError(error)).toBe(error);
    expect(asError("text").message).toBe("text");
    const wrapped = asError({ reason: 1 });
    expect(wrapped.message).toBe("Unknown error");
    expect(wrapped.cause).toEqual({ reason: 1 });
  });
});

describe("errorMessage", () => {
  it("extracts Error.message or stringifies non-Error throws", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("text")).toBe("text");
    expect(errorMessage(42)).toBe("42");
  });
});

describe("displayText", () => {
  it("renders strings, URLs, structures, and primitives", () => {
    expect(displayText("a")).toBe("a");
    expect(displayText(new URL("https://example.com/x"))).toBe(
      "https://example.com/x",
    );
    expect(displayText({ a: 1 })).toBe('{"a":1}');
    expect(displayText([1, 2])).toBe("[1,2]");
    expect(displayText(null)).toBe("null");
    expect(displayText(7)).toBe("7");
    expect(displayText(undefined)).toBe("undefined");
  });
});

describe("sleep", () => {
  it("resolves after the delay", async () => {
    await expect(sleep(1)).resolves.toBeUndefined();
  });

  it("rejects with the abort reason, before or during the wait", async () => {
    const reason = new Error("stop");
    const aborted = AbortSignal.abort(reason);
    await expect(sleep(10_000, aborted)).rejects.toBe(reason);

    const controller = new AbortController();
    const pending = sleep(10_000, controller.signal);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });
});

describe("request text helpers", () => {
  it("extracts URL text from fetch inputs", () => {
    expect(requestUrlText("https://a.test/")).toBe("https://a.test/");
    expect(requestUrlText(new URL("https://a.test/b"))).toBe(
      "https://a.test/b",
    );
    expect(requestUrlText(new Request("https://a.test/c"))).toBe(
      "https://a.test/c",
    );
    expect(requestUrlText(undefined)).toBeUndefined();
  });

  it("requires string request bodies", () => {
    expect(requestBodyText("{}")).toBe("{}");
    expect(() => requestBodyText(null)).toThrow(TypeError);
  });
});

describe("download regions", () => {
  const sources = [
    "https://nodejs.org/dist/node.tgz",
    "https://cdn.npmmirror.com/binaries/node/node.tgz",
    "https://registry.npmjs.org/a/-/a.tgz",
    "https://mirrors.aliyun.com/golang/go.tgz",
  ];

  it("knows the mainland-China mirrors", () => {
    expect(sources.map(sourceRegion)).toEqual(["global", "cn", "global", "cn"]);
    expect(sourceRegion("https://goproxy.cn")).toBe("cn");
    expect(sourceRegion("https://npmmirror.com.example/x")).toBe("global");
    expect(sourceRegion("not a url")).toBe("global");
  });

  it("puts the region's sources first and keeps every source", () => {
    expect(orderByRegion("cn", sources)).toEqual([
      sources[1],
      sources[3],
      sources[0],
      sources[2],
    ]);
    expect(orderByRegion("global", sources)).toEqual([
      sources[0],
      sources[2],
      sources[1],
      sources[3],
    ]);
    // A list already global-first is unchanged for global.
    expect(orderByRegion("global", [sources[0]!, sources[1]!])).toEqual([
      sources[0],
      sources[1],
    ]);
  });
});

describe("isWindowsReservedName", () => {
  it.each([
    "CON",
    "con",
    "PRN",
    "AUX",
    "NUL",
    "nul.txt",
    "NUL.tar.gz",
    "CON.",
    "CON ",
    "CON .txt",
    "COM1",
    "com9.log",
    "LPT1",
    "lpt9.md",
    "COM\u00b9",
    "com\u00b2.txt",
    "COM\u00b3",
    "LPT\u00b9",
    "lpt\u00b2",
    "LPT\u00b3.md",
    "CONIN$",
    "conin$.txt",
    "CONOUT$",
    "conout$ .md",
  ])("flags reserved Windows device segment %s", (segment) => {
    expect(isWindowsReservedName(segment)).toBe(true);
  });

  it.each([
    "",
    ".",
    "..",
    ".con",
    "_CON",
    " CON",
    "console",
    "com0",
    "lpt0.txt",
    "COM10",
    "company notes",
    "Auxiliary report",
    "lpt\u00b3 plan",
    "CONIN$extra",
    "CON a",
  ])("allows non-reserved segment %s", (segment) => {
    expect(isWindowsReservedName(segment)).toBe(false);
  });

  it("handles long runs of ASCII spaces in linear time without backtracking", () => {
    const start = performance.now();
    expect(isWindowsReservedName(`${" ".repeat(200_000)}a`)).toBe(false);
    expect(isWindowsReservedName(`CON${" ".repeat(200_000)}a`)).toBe(false);
    expect(isWindowsReservedName(`CON${" ".repeat(200_000)}.txt`)).toBe(true);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

it("limits browser authorization to strict external secure names", () => {
  for (const value of [
    undefined,
    null,
    "",
    "   ",
    42,
    true,
    {},
    ["https://login.example.org/start"],
    "https://0x7f000001",
    "https://[::1]",
    "https://demo.local",
    "https://app.example./",
    "https://APP.EXAMPLE/login",
    "https://name@example.org",
    "https://user:pass@evil.example/login",
    "https://user@evil.example/login",
    "https://@evil.example/login",
    "https:///@evil.example/login",
    "https:evil.example/login",
    "https:/evil.example/login",
    "https:///evil.example/login",
    "https://good.example\\@evil.example/login",
    "https://evil.example\\login",
    "https://evil.example/login\n",
    "https://evil.example/\rlogin",
    "\thttps://evil.example/login",
    "https://evil.example/\u0000login",
    "https://evil.example/\u007flogin",
    "https://evil.example/\u0085login",
    "https://evil.example/\u009flogin",
    "http://example.org",
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "file:///etc/passwd",
    "blob:https://example.org/123",
    "/relative/login",
    "//evil.example/login",
  ]) {
    expect(authorizationLink(value, "app.example")).toBeUndefined();
  }
  const canonical = authorizationLink(
    "  HTTPS://Login.Example.ORG/start?email=user@domain.test  ",
    "app.example",
  );
  expect(canonical?.host).toBe("login.example.org");
  expect(canonical?.toString()).toBe(
    "https://login.example.org/start?email=user@domain.test",
  );
});

describe("classifyOmlxDescriptorProvider", () => {
  it("accepts omitted, omlx, and space-padded mlx chat providers while rejecting control characters, whitespace-only, and non-string values", () => {
    for (const chatProvider of [
      undefined,
      "omlx",
      "  oMLX  ",
      "omlx-managed",
      "localmodels-lib-omlx-qwen",
      "mlx",
      "  MLX  ",
      "mlx-lm",
      "mlx_lm",
      "localmodels-lib-mlx-qwen",
    ]) {
      expect(classifyOmlxDescriptorProvider(chatProvider)).toEqual({
        kind: "omlx",
      });
    }

    for (const [nonChat, expected] of [
      ["onnx-runtime", "onnx-runtime"],
      ["  ONNX-RUNTIME  ", "onnx-runtime"],
      ["mlx-audio", "mlx-audio"],
      ["mlx-video", "mlx-video"],
      ["sherpa-onnx", "sherpa-onnx"],
    ] as const) {
      expect(classifyOmlxDescriptorProvider(nonChat)).toEqual({
        kind: "non_chat_provider",
        provider: expected,
      });
    }

    for (const invalid of [
      "",
      "   ",
      "\t\r\n",
      null,
      false,
      true,
      0,
      42,
      [],
      { id: "omlx" },
      "omlx\n",
      "\tmlx",
      "mlx-lm\r",
      "  oMLX \n",
      "  MLX \t",
      "  ONNX-RUNTIME \n",
      "omlx\tmanaged",
      "omlx\u0000",
      "\u0007",
      "\u000bomlx",
      "omlx\u007f",
      "omlx-test\u0081",
      "\u0080omlx",
      "omlx\u0085",
      "omlx\u009f",
      "\u00a0omlx",
      "omlx\u2028",
      "omlx\u2029",
      "\ufeffomlx",
    ] as const) {
      expect(classifyOmlxDescriptorProvider(invalid)).toEqual({
        kind: "invalid",
      });
    }
  });
});
