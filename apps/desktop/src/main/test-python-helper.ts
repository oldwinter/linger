import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PythonCommand {
  readonly command: string;
  readonly prefixArgs: readonly string[];
}

function isRunnablePython3(
  command: string,
  prefixArgs: readonly string[],
): boolean {
  try {
    execFileSync(
      command,
      [
        ...prefixArgs,
        "-c",
        "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)",
      ],
      { stdio: "pipe", windowsHide: true },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a real runnable Python 3 interpreter across POSIX and Windows,
 * skipping Windows Store execution-alias stubs in `WindowsApps` that precede
 * real Python installs in `PATH`.
 */
export function resolveRunnablePython3(): PythonCommand {
  const candidates: PythonCommand[] = [
    { command: "python3", prefixArgs: [] },
    { command: "python", prefixArgs: [] },
    ...(process.platform === "win32"
      ? [{ command: "py", prefixArgs: ["-3"] }]
      : []),
  ];
  if (process.platform === "win32") {
    const seen = new Set<string>();
    const dirs = [
      ...(process.env.PATH ?? "").split(path.delimiter),
      path.join(os.homedir(), ".local", "bin"),
    ];
    for (const dir of dirs) {
      const trimmed = dir.trim();
      if (!trimmed) continue;
      for (const exe of ["python3.exe", "python.exe"]) {
        const full = path.join(trimmed, exe);
        const key = full.toLowerCase();
        if (seen.has(key) || !existsSync(full)) continue;
        seen.add(key);
        candidates.push({ command: full, prefixArgs: [] });
      }
    }
  }
  for (const candidate of candidates) {
    if (isRunnablePython3(candidate.command, candidate.prefixArgs)) {
      return candidate;
    }
  }
  throw new Error("No runnable Python 3 interpreter found in PATH");
}

export function runPython3(args: readonly string[]): void {
  const py = resolveRunnablePython3();
  execFileSync(py.command, [...py.prefixArgs, ...args], {
    stdio: "pipe",
    windowsHide: true,
  });
}
