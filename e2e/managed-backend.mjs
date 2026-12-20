import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";

// Browser engines may discard the server's exit status, or signal a whole
// process group. Keep PostgreSQL up until the HTTP harness finishes closing
// its clients. The database wrapper must then exit cleanly as well.
const [wrapper, ...args] = process.argv.slice(2);
const child = spawn(wrapper, args, {
  detached: true,
  stdio: ["ignore", "inherit", "inherit", "ipc"],
});
let stopping = false;
let acknowledged = false;
let forced = false;
let timeout;
let killTimer;
function kill(signal) {
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}
function shutdown() {
  if (stopping) return;
  stopping = true;
  if (child.connected)
    child.send("stop", (error) => {
      if (error) process.stderr.write("Backend shutdown channel closed\n");
    });
  timeout = setTimeout(() => {
    forced = true;
    kill("SIGTERM");
    killTimer = setTimeout(() => kill("SIGKILL"), 5000);
  }, 18000);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
child.on("message", (message) => {
  if (stopping && message === "stopped") acknowledged = true;
});
const [code, signal] = await once(child, "exit");
clearTimeout(timeout);
clearTimeout(killTimer);
if (!acknowledged || forced || code !== 0) {
  kill("SIGTERM");
  throw new Error(
    `Backend shutdown failed (ack=${acknowledged}, exit=${signal ?? code}, forced=${forced})`,
  );
}
if (process.env.E2E_REAL_CLEANUP_FILE) {
  await writeFile(process.env.E2E_REAL_CLEANUP_FILE, "complete", {
    flag: "wx",
  });
}
