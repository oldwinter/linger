import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  partitionWebTestFiles,
  usesModuleMocks,
  usesMotionSingletonState,
} from "../../vitest.isolation";

describe("Vitest isolation partition", () => {
  it("keeps every file that replaces modules out of the shared projects", () => {
    expect(usesModuleMocks('vi.mock("./x", () => ({}));')).toBe(true);
    expect(usesModuleMocks("vi.doMock('./x');")).toBe(true);
    expect(usesModuleMocks("vi.resetModules();")).toBe(true);
    expect(usesModuleMocks("vi.fn(); vi.spyOn(window, 'open');")).toBe(false);
  });

  it("isolates tests that touch MotionGlobalConfig or motion-dom singleton APIs without isolating LazyMotion domAnimation tests", () => {
    expect(
      usesMotionSingletonState(
        'import { MotionGlobalConfig } from "motion-utils";\nMotionGlobalConfig.skipAnimations = false;',
      ),
    ).toBe(true);
    expect(
      usesMotionSingletonState(
        'const { AnimatePresence, motion } = await import("motion/react");',
      ),
    ).toBe(true);
    expect(
      usesMotionSingletonState(
        'import { domMax, LazyMotion } from "motion/react";',
      ),
    ).toBe(true);
    expect(
      usesMotionSingletonState('import { frame } from "motion-dom";'),
    ).toBe(true);
    expect(
      usesMotionSingletonState(
        'const { frame } = await import("motion/react");\nframe.update(() => {});',
      ),
    ).toBe(true);
    expect(
      usesMotionSingletonState(
        'import * as M from "motion/react";\nM.delay(() => {}, 250);',
      ),
    ).toBe(true);
    expect(
      usesMotionSingletonState(
        'import { domAnimation, LazyMotion } from "motion/react";',
      ),
    ).toBe(false);
    expect(
      usesMotionSingletonState(
        'import { AnimatePresence, m as motionElem } from "motion/react";',
      ),
    ).toBe(false);
    expect(
      usesMotionSingletonState(
        "const motion = { reduced: true }; expect(motion.reduced).toBe(true);",
      ),
    ).toBe(false);
  });

  it("splits the real web test files by environment and isolation without overlap", () => {
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const { jsdom, node } = partitionWebTestFiles(root);
    const allFiles = [
      ...jsdom.shared,
      ...jsdom.isolated,
      ...node.shared,
      ...node.isolated,
    ];

    expect(jsdom.isolated.length).toBeGreaterThan(0);
    expect(jsdom.shared.length).toBeGreaterThan(0);
    expect(node.shared.length).toBeGreaterThan(0);
    expect(jsdom.shared).toContain("src/i18n/language.test.ts");
    expect(jsdom.shared).toContain(
      "src/features/rooms/room-deck/room-deck.test.tsx",
    );
    expect(jsdom.isolated).toContain("src/test/setup.test.ts");
    expect(jsdom.isolated).toContain(
      "src/features/rooms/surprise-room-page.test.tsx",
    );
    expect(node.shared).toContain("src/lib/room-diagnostics.test.ts");
    expect(node.isolated).toContain("src/test/vitest-isolation.test.ts");

    // Zero duplicates across all four buckets and POSIX paths everywhere.
    expect(new Set(allFiles).size).toBe(allFiles.length);
    expect(allFiles.every((file) => !file.includes("\\"))).toBe(true);
  });
});
