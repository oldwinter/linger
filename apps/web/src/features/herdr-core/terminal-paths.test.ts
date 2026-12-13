import { describe, expect, it } from "vitest";

import {
  coerceTerminalCwd,
  formatCompactPathLabel,
  isUncOrDevicePath,
  isWindowsDrivePath,
  isWindowsDriveRelativePath,
  isWindowsRootRelativePath,
  normalizeLaunchCwdInput,
  normalizePathKey,
  pathsEqual,
  stripOuterPathQuotes,
  validateLaunchCwd,
} from "./terminal-paths";

describe("terminal-paths cross-platform canonicalization (#952)", () => {
  it("strips matching outer quotes pasted from Windows Explorer", () => {
    expect(stripOuterPathQuotes('"C:\\Users\\alice\\my repo"')).toBe(
      "C:\\Users\\alice\\my repo",
    );
    expect(stripOuterPathQuotes('  "C:\\Users\\dev\\repo\\"  ')).toBe(
      "C:\\Users\\dev\\repo\\",
    );
    expect(normalizeLaunchCwdInput("  /tmp/my repo  ")).toBe("/tmp/my repo");
  });

  it("canonicalizes Windows drive letter casing, slashes, and trailing separators", () => {
    const a = normalizePathKey("C:\\code\\linger");
    const b = normalizePathKey("c:\\code\\linger\\");
    const c = normalizePathKey("C:/code/linger/");
    const d = normalizePathKey('"c:/Code/Linger"');
    expect(a).toBe("c:\\code\\linger");
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(d).toBe(a);
    expect(pathsEqual("C:\\code\\linger", "c:/code/linger/")).toBe(true);
    expect(normalizePathKey("C:\\")).toBe("c:\\");
    expect(normalizePathKey("c:/")).toBe("c:\\");
  });

  it("canonicalizes UNC paths and detects network/device paths consistently with Desktop worktree-service", () => {
    expect(isUncOrDevicePath("\\\\nas\\code\\repo")).toBe(true);
    expect(isUncOrDevicePath("//nas/code/repo")).toBe(true);
    expect(isUncOrDevicePath("\\\\?\\C:\\code\\repo")).toBe(true);
    expect(isUncOrDevicePath("C:\\code\\repo")).toBe(false);
    expect(pathsEqual("\\\\NAS\\Code\\Repo\\", "//nas/code/repo")).toBe(true);
  });

  it("preserves POSIX case sensitivity while trimming trailing slashes", () => {
    expect(normalizePathKey("/Users/Alice/Repo/")).toBe("/Users/Alice/Repo");
    expect(pathsEqual("/tmp/Repo", "/tmp/repo")).toBe(false);
    expect(normalizePathKey("/")).toBe("/");
  });

  it("coerces null and non-string backend cwd values to empty strings", () => {
    expect(coerceTerminalCwd(null)).toBe("");
    expect(coerceTerminalCwd(undefined)).toBe("");
    expect(coerceTerminalCwd(123)).toBe("");
    expect(coerceTerminalCwd("  /workspace/linger  ")).toBe(
      "/workspace/linger",
    );
  });

  it("validates Windows drive-relative, root-relative, and UNC worktree paths", () => {
    expect(isWindowsDrivePath("C:\\repo")).toBe(true);
    expect(isWindowsDriveRelativePath("C:repo")).toBe(true);
    expect(isWindowsRootRelativePath("\\repo")).toBe(true);
    expect(isWindowsRootRelativePath("\\\\nas\\share")).toBe(false);

    expect(
      validateLaunchCwd("C:my-repo", { worktree: false, required: true }),
    ).toBe("drive_relative");
    expect(
      validateLaunchCwd("\\my-repo", { worktree: false, required: true }),
    ).toBe("root_relative");
    expect(
      validateLaunchCwd("\\\\nas\\code\\repo", {
        worktree: true,
        required: true,
      }),
    ).toBe("worktree_unc");
    expect(
      validateLaunchCwd("\\\\nas\\code\\repo", {
        worktree: false,
        required: true,
      }),
    ).toBeNull();
    expect(validateLaunchCwd("", { worktree: true, required: true })).toBe(
      "worktree_missing",
    );
    expect(validateLaunchCwd("", { worktree: false, required: true })).toBe(
      "missing",
    );
    expect(
      validateLaunchCwd('"C:\\Users\\alice\\repo"', {
        worktree: true,
        required: true,
      }),
    ).toBeNull();
  });

  it("formats compact path labels keeping worktree leaf segments visible", () => {
    expect(formatCompactPathLabel("/Users/jenny/code/linger/wt-fix")).toBe(
      "\u2026/linger/wt-fix",
    );
    expect(formatCompactPathLabel("C:\\repo")).toBe("C:\\repo");
  });
});
