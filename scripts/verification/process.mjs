import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

export function redact(line) {
  return line
    .replace(/(postgres(?:ql)?:\/\/)[^@\s]+@/gi, "$1[redacted]@")
    .replace(
      /((?:password|authorization|set-cookie|cookie|secret|token)["']?\s*[:=]).*/gi,
      "$1[redacted]",
    )
    .replace(
      /(?:teamhub-dev-alice|PlaintextPassword!2026|492817)/g,
      "[fixture]",
    );
}

// Own a process group so cancellation reaches grandchildren even if pnpm exits first.
export async function execute(
  [command, ...args],
  { env, timeout = 600_000, grace = 30_000, signal, write },
) {
  signal?.throwIfAborted();
  const child = spawn(command, args, {
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const kill = (name) => {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, name);
      return true;
    } catch (error) {
      if (error.code === "ESRCH") return false;
      throw error;
    }
  };
  let reason;
  let force;
  const stop = (message) => {
    if (reason) return;
    reason = message;
    kill("SIGTERM");
    force = setTimeout(() => kill("SIGKILL"), grace);
  };
  const abort = () => stop("interrupted by " + signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () => stop("timed out after " + timeout + "ms"),
    timeout,
  );
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) =>
      write(redact(line)),
    );
  }
  let forced = false;
  try {
    const result = await closed;
    if (reason) throw new Error(reason);
    if (result.code !== 0)
      throw new Error("expected exit 0, got " + (result.signal ?? result.code));
  } finally {
    clearTimeout(timer);
    clearTimeout(force);
    signal?.removeEventListener("abort", abort);
    if (kill("SIGTERM")) {
      const until = Date.now() + grace;
      while (kill(0) && Date.now() < until) await delay(50);
      forced = kill("SIGKILL");
    }
  }
  if (forced) throw new Error("process group did not shut down cleanly");
}
