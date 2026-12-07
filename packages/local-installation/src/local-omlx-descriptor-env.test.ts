import path from "node:path";
import { describe, expect, it } from "vitest";

import { resolveMemoryLocalOMLXDescriptorFile } from "./native-source.js";

describe("resolveMemoryLocalOMLXDescriptorFile", () => {
  it("resolves <daemonStateDirectory>/local-models/omlx-runtime.json when no explicit env override is set", () => {
    const dir = path.join(path.sep, "tmp", "linger-daemon", "state");
    expect(resolveMemoryLocalOMLXDescriptorFile(dir, {})).toBe(
      path.join(path.resolve(dir), "local-models", "omlx-runtime.json"),
    );
  });

  it("respects an explicit MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE in external env", () => {
    const dir = path.join(path.sep, "tmp", "linger-daemon", "state");
    expect(
      resolveMemoryLocalOMLXDescriptorFile(dir, {
        MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: "/custom/omlx-runtime.json",
      }),
    ).toBeUndefined();
  });

  it("returns undefined when daemonStateDirectory is empty or omitted", () => {
    expect(resolveMemoryLocalOMLXDescriptorFile(undefined, {})).toBeUndefined();
    expect(resolveMemoryLocalOMLXDescriptorFile("   ", {})).toBeUndefined();
  });
});
