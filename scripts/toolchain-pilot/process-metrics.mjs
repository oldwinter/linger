// Cross-platform subprocess runner with kernel peak RSS/commit measurement.
// Measurement methods and known limitations:
// - Windows: Win32 GetProcessMemoryInfo (PeakWorkingSetSize) + Job Object
//   (PeakProcessMemoryUsed, PeakJobMemoryUsed, and 40ms tree WorkingSet64
//   sampling) via powershell.exe with Stopwatch scoped strictly to the child.
//   Limitation: short-lived child processes inside a multi-process tree may
//   peak between 40ms RSS samples, though PeakJobMemoryUsed is kernel-exact.
// - Linux: /usr/bin/time -o <file> -f %M (wait4 ru_maxrss in KiB).
//   Limitation: wait4 ru_maxrss reports the single largest child's peak RSS,
//   not the concurrent sum across simultaneous worker processes.
// - macOS: /usr/bin/time -l (wait4 ru_maxrss in bytes parsed from stderr).
//   Same multi-process limitation as Linux wait4 ru_maxrss.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const BYTES_PER_MIB = 1024 * 1024;
const LINUX_TIME_BIN = "/usr/bin/time";

export function quoteWindowsArg(arg) {
  const value = String(arg);
  if (value.length === 0) return '""';
  if (!/[\s"&|<>^()]/.test(value)) return value;
  let out = '"';
  let backslashes = 0;
  for (const ch of value) {
    if (ch === "\\") {
      backslashes += 1;
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes > 0) {
        out += "\\".repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) out += "\\".repeat(backslashes * 2);
  return `${out}"`;
}

function buildWindowsProbeScript() {
  return [
    "Add-Type -TypeDefinition @'",
    "using System;",
    "using System.Diagnostics;",
    "using System.Globalization;",
    "using System.IO;",
    "using System.Runtime.InteropServices;",
    "using System.Threading;",
    "public static class PilotWinRssRunner {",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct PROCESS_MEMORY_COUNTERS_EX {",
    "    public uint cb; public uint PageFaultCount;",
    "    public UIntPtr PeakWorkingSetSize; public UIntPtr WorkingSetSize;",
    "    public UIntPtr QuotaPeakPagedPoolUsage; public UIntPtr QuotaPagedPoolUsage;",
    "    public UIntPtr QuotaPeakNonPagedPoolUsage; public UIntPtr QuotaNonPagedPoolUsage;",
    "    public UIntPtr PagefileUsage; public UIntPtr PeakPagefileUsage; public UIntPtr PrivateUsage;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {",
    "    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit;",
    "    public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize;",
    "    public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct IO_COUNTERS {",
    "    public ulong r1; public ulong w1; public ulong o1; public ulong r2; public ulong w2; public ulong o2;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {",
    "    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;",
    "    public IO_COUNTERS IoInfo;",
    "    public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;",
    "    public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;",
    "  }",
    '  [DllImport("psapi.dll", SetLastError = true)]',
    "  static extern bool GetProcessMemoryInfo(IntPtr hProcess, out PROCESS_MEMORY_COUNTERS_EX c, uint size);",
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    "  static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cbLen, out uint lpRet);",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  static extern bool CloseHandle(IntPtr hObject);",
    "  static ulong SampleJobTreeWorkingSet(IntPtr hJob) {",
    "    IntPtr buf = Marshal.AllocHGlobal(4096);",
    "    try {",
    "      uint retLen;",
    "      if (!QueryInformationJobObject(hJob, 3, buf, 4096, out retLen)) return 0;",
    "      uint count = (uint)Marshal.ReadInt32(buf, 4);",
    "      ulong sum = 0;",
    "      for (uint i = 0; i < count; i++) {",
    "        IntPtr pidPtr = Marshal.ReadIntPtr(buf, 8 + (int)i * IntPtr.Size);",
    "        try { using (var pr = Process.GetProcessById(pidPtr.ToInt32())) { sum += (ulong)Math.Max(0L, pr.WorkingSet64); } } catch {}",
    "      }",
    "      return sum;",
    "    } finally { Marshal.FreeHGlobal(buf); }",
    "  }",
    "  public static string Run(string exe, string argLine, string cwd, string outPath, string errPath) {",
    "    var psi = new ProcessStartInfo(exe, argLine);",
    "    psi.WorkingDirectory = cwd; psi.UseShellExecute = false; psi.CreateNoWindow = true;",
    "    psi.RedirectStandardOutput = true; psi.RedirectStandardError = true;",
    "    IntPtr job = CreateJobObject(IntPtr.Zero, null);",
    "    var sw = Stopwatch.StartNew();",
    "    using (var p = new Process()) {",
    "      p.StartInfo = psi; p.Start();",
    "      if (job != IntPtr.Zero) AssignProcessToJobObject(job, p.Handle);",
    "      var outT = new Thread(() => { using (var fs = File.Create(outPath)) { p.StandardOutput.BaseStream.CopyTo(fs); } });",
    "      var errT = new Thread(() => { using (var fs = File.Create(errPath)) { p.StandardError.BaseStream.CopyTo(fs); } });",
    "      outT.Start(); errT.Start();",
    "      ulong peakTreeRss = 0;",
    "      while (!p.WaitForExit(40)) {",
    "        if (job != IntPtr.Zero) { ulong cur = SampleJobTreeWorkingSet(job); if (cur > peakTreeRss) peakTreeRss = cur; }",
    "      }",
    "      outT.Join(); errT.Join(); sw.Stop();",
    "      var pmc = new PROCESS_MEMORY_COUNTERS_EX(); pmc.cb = (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS_EX));",
    "      ulong peakSelfRss = GetProcessMemoryInfo(p.Handle, out pmc, pmc.cb) ? pmc.PeakWorkingSetSize.ToUInt64() : 0;",
    "      if (peakSelfRss > peakTreeRss) peakTreeRss = peakSelfRss;",
    "      ulong peakJobCommit = 0; ulong peakProcCommit = 0;",
    "      if (job != IntPtr.Zero) {",
    "        int extSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));",
    "        IntPtr extBuf = Marshal.AllocHGlobal(extSize);",
    "        try {",
    "          uint retLen;",
    "          if (QueryInformationJobObject(job, 9, extBuf, (uint)extSize, out retLen)) {",
    "            var ext = (JOBOBJECT_EXTENDED_LIMIT_INFORMATION)Marshal.PtrToStructure(extBuf, typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));",
    "            peakJobCommit = ext.PeakJobMemoryUsed.ToUInt64(); peakProcCommit = ext.PeakProcessMemoryUsed.ToUInt64();",
    "          }",
    "        } finally { Marshal.FreeHGlobal(extBuf); CloseHandle(job); }",
    "      }",
    '      return string.Format(CultureInfo.InvariantCulture, "{0},{1:F1},{2},{3},{4},{5}", p.ExitCode, sw.Elapsed.TotalMilliseconds, peakSelfRss, peakTreeRss, peakProcCommit, peakJobCommit);',
    "    }",
    "  }",
    "}",
    "'@",
    "[PilotWinRssRunner]::Run($env:PILOT_EXE, $env:PILOT_ARGS, $env:PILOT_CWD, $env:PILOT_OUT, $env:PILOT_ERR)",
  ].join("\r\n");
}

function spawnBuffered(command, args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on("data", (chunk) => outChunks.push(chunk));
    child.stderr.on("data", (chunk) => errChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve({
        exitCode: code ?? (signal ? 128 : 1),
        durationMs: Math.round((performance.now() - started) * 10) / 10,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

function bytesToMiB(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
    return null;
  }
  return Math.round((bytes / BYTES_PER_MIB) * 10) / 10;
}

async function runMeasuredWindows(command, args, { cwd, env }) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "linger-web-pilot-"));
  const outPath = path.join(tempDir, "stdout.log");
  const errPath = path.join(tempDir, "stderr.log");
  try {
    const encoded = Buffer.from(buildWindowsProbeScript(), "utf16le").toString(
      "base64",
    );
    const argLine = args.map(quoteWindowsArg).join(" ");
    const probe = await spawnBuffered(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      {
        cwd,
        env: {
          ...env,
          PILOT_EXE: command,
          PILOT_ARGS: argLine,
          PILOT_CWD: cwd,
          PILOT_OUT: outPath,
          PILOT_ERR: errPath,
        },
      },
    );
    const lastLine = probe.stdout.trim().split(/\r?\n/).pop() ?? "";
    const parts = lastLine.split(",");
    if (probe.exitCode !== 0 || parts.length !== 6) {
      throw new Error(
        `Windows RSS probe failed (status ${probe.exitCode}): ${probe.stderr.trim() || lastLine}`,
      );
    }
    const [exitRaw, durRaw, selfRaw, treeRaw, procCommitRaw, jobCommitRaw] =
      parts;
    const peakSelfRssBytes = Number(selfRaw);
    const peakTreeRssBytes = Number(treeRaw);
    const peakProcCommitBytes = Number(procCommitRaw);
    const peakJobCommitBytes = Number(jobCommitRaw);
    return {
      exitCode: Number(exitRaw),
      durationMs: Math.round(Number(durRaw) * 10) / 10,
      stdout: fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : "",
      stderr: fs.existsSync(errPath) ? fs.readFileSync(errPath, "utf8") : "",
      peakRssBytes: peakTreeRssBytes,
      peakRssMiB: bytesToMiB(peakTreeRssBytes),
      peakSelfRssMiB: bytesToMiB(peakSelfRssBytes),
      peakCommitMiB: bytesToMiB(peakJobCommitBytes || peakProcCommitBytes),
      memoryMethod:
        "win32-job-object+GetProcessMemoryInfo (PeakWorkingSetSize, 40ms tree WorkingSet64 poll, PeakJobMemoryUsed)",
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function runMeasuredPosix(command, args, { cwd, env }) {
  if (!fs.existsSync(LINUX_TIME_BIN)) {
    const res = await spawnBuffered(command, args, { cwd, env });
    return {
      ...res,
      peakRssBytes: null,
      peakRssMiB: null,
      peakSelfRssMiB: null,
      peakCommitMiB: null,
      memoryMethod: "unavailable (/usr/bin/time not found)",
    };
  }
  if (process.platform === "darwin") {
    const res = await spawnBuffered(LINUX_TIME_BIN, ["-l", command, ...args], {
      cwd,
      env,
    });
    const match = /(\d+)\s+maximum resident set size/i.exec(res.stderr);
    const peakRssBytes = match ? Number(match[1]) : null;
    return {
      ...res,
      peakRssBytes,
      peakRssMiB: bytesToMiB(peakRssBytes),
      peakSelfRssMiB: bytesToMiB(peakRssBytes),
      peakCommitMiB: null,
      memoryMethod:
        "darwin /usr/bin/time -l (wait4 ru_maxrss, single max child)",
    };
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "linger-web-pilot-"));
  const rssPath = path.join(tempDir, "maxrss.txt");
  try {
    const res = await spawnBuffered(
      LINUX_TIME_BIN,
      ["-o", rssPath, "-f", "%M", command, ...args],
      { cwd, env },
    );
    const kbText = fs.existsSync(rssPath)
      ? fs.readFileSync(rssPath, "utf8").trim()
      : "";
    const kb = Number.parseInt(kbText, 10);
    const peakRssBytes = Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
    return {
      ...res,
      peakRssBytes,
      peakRssMiB: bytesToMiB(peakRssBytes),
      peakSelfRssMiB: bytesToMiB(peakRssBytes),
      peakCommitMiB: null,
      memoryMethod:
        "linux /usr/bin/time -f %M (wait4 ru_maxrss, single max child)",
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export async function runMeasuredProcess(
  command,
  args,
  { cwd, env = process.env, measureMemory = false } = {},
) {
  if (!measureMemory) {
    const res = await spawnBuffered(command, args, { cwd, env });
    return {
      ...res,
      peakRssBytes: null,
      peakRssMiB: null,
      peakSelfRssMiB: null,
      peakCommitMiB: null,
      memoryMethod: "not-measured (pass --benchmark to collect peak RSS)",
    };
  }
  if (process.platform === "win32") {
    return runMeasuredWindows(command, args, { cwd, env });
  }
  return runMeasuredPosix(command, args, { cwd, env });
}

export function summarizeNumbers(values) {
  const valid = values
    .filter((n) => typeof n === "number" && Number.isFinite(n))
    .sort((a, b) => a - b);
  if (valid.length === 0) {
    return { count: 0, min: null, max: null, median: null, mean: null };
  }
  const mid = Math.floor(valid.length / 2);
  const median =
    valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
  const mean = valid.reduce((sum, n) => sum + n, 0) / valid.length;
  const round1 = (n) => Math.round(n * 10) / 10;
  return {
    count: valid.length,
    min: round1(valid[0]),
    max: round1(valid[valid.length - 1]),
    median: round1(median),
    mean: round1(mean),
  };
}
