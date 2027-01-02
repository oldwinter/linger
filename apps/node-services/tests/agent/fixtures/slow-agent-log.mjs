import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

// Also inherited by the file worker: model a slow filesystem, not slow code
// placed only in the old implementation's thread.
const delaySlowFsWrite = () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
};

const append = fs.appendFileSync;
fs.appendFileSync = (...args) => {
  delaySlowFsWrite();
  return append(...args);
};

const write = fs.writeSync;
fs.writeSync = (...args) => {
  if (typeof args[0] === "number" && args[0] > 2) {
    delaySlowFsWrite();
  }
  return write(...args);
};

syncBuiltinESMExports();
