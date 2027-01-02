// Cross-platform subprocess runner with kernel peak RSS/commit measurement.
// Measurement methods and known limitations:
// - Windows: Win32 CreateProcessW (CREATE_SUSPENDED | CREATE_NO_WINDOW) ->
//   strict AssignProcessToJobObject (fails closed and terminates child on
//   error) -> ResumeThread, with GetProcessMemoryInfo (PeakWorkingSetSize),
//   25ms job-tree WorkingSet64 sampling, and PeakJobMemoryUsed.
//   Limitation: very short-lived grandchildren (<25ms) may peak between RSS
//   polls, though PeakJobMemoryUsed is kernel-exact across the full job tree.
// - Linux: /usr/bin/time -o <file> -f %M (wait4 ru_maxrss in KiB).
//   Limitation: wait4 ru_maxrss reports the single largest child's peak RSS,
//   not the concurrent sum across simultaneous worker processes.
// - macOS: /usr/bin/time -l (wait4 ru_maxrss in bytes, stripped cleanly from
//   the trailing accounting block so child stderr stays uncontaminated).

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const BYTES_PER_MIB = 1024 * 1024;
const POSIX_TIME_BIN = "/usr/bin/time";
const EMPTY_MEMORY = Object.freeze({
  peakRssBytes: null,
  peakRssMiB: null,
  peakSelfRssMiB: null,
  peakCommitMiB: null,
});

const DARWIN_TIME_HEADER_SOL_RE =
  /^\s*\d+(?:\.\d+)?\s+real\s+\d+(?:\.\d+)?\s+user\s+\d+(?:\.\d+)?\s+sys\r?$/;
const DARWIN_TIME_HEADER_TAIL_RE =
  /[ \t]+\d+(?:\.\d+)?[ \t]+real[ \t]+\d+(?:\.\d+)?[ \t]+user[ \t]+\d+(?:\.\d+)?[ \t]+sys\r?$/;
const DARWIN_TIME_STAT_LINE_RE = /^\s*\d+\s+[a-z][a-z ]+\r?$/i;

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

function buildWindowsInteropDeclarations() {
  return [
    "  const uint CREATE_SUSPENDED = 0x00000004, CREATE_NO_WINDOW = 0x08000000, WAIT_TIMEOUT = 0x00000102u;",
    "  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000, GENERIC_READ = 0x80000000u, GENERIC_WRITE = 0x40000000u;",
    "  const uint FILE_SHARE_RW = 3u, CREATE_ALWAYS = 2u, OPEN_EXISTING = 3u, FILE_ATTRIBUTE_NORMAL = 0x80u;",
    "  const int STARTF_USESTDHANDLES = 0x00000100;",
    "  static readonly IntPtr INVALID_HANDLE = new IntPtr(-1);",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; [MarshalAs(UnmanagedType.Bool)] public bool bInheritHandle; }",
    "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
    "  public struct STARTUPINFO {",
    "    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;",
    "    public int dwX; public int dwY; public int dwXSize; public int dwYSize;",
    "    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public int dwFlags;",
    "    public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2;",
    "    public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public uint dwProcessId; public uint dwThreadId; }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct PROCESS_MEMORY_COUNTERS_EX {",
    "    public uint cb; public uint PageFaultCount; public UIntPtr PeakWorkingSetSize; public UIntPtr WorkingSetSize;",
    "    public UIntPtr QuotaPeakPagedPoolUsage; public UIntPtr QuotaPagedPoolUsage; public UIntPtr QuotaPeakNonPagedPoolUsage; public UIntPtr QuotaNonPagedPoolUsage;",
    "    public UIntPtr PagefileUsage; public UIntPtr PeakPagefileUsage; public UIntPtr PrivateUsage;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {",
    "    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;",
    "    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;",
    "    public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct IO_COUNTERS { public ulong r1; public ulong w1; public ulong o1; public ulong r2; public ulong w2; public ulong o2; }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {",
    "    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo;",
    "    public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;",
    "  }",
    '  [DllImport("psapi.dll", SetLastError = true)] static extern bool GetProcessMemoryInfo(IntPtr hProcess, out PROCESS_MEMORY_COUNTERS_EX c, uint size);',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disp, uint flags, IntPtr tmpl);',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attr, string name);',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cbLen);',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cbLen, out uint lpRet);',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr hThread);',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr hProcess, uint exitCode);',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr hHandle, uint ms);',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr hProcess, out uint exitCode);',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr hObject);',
  ];
}

function buildWindowsRunnerBody() {
  return [
    "  static void CloseIfValid(ref IntPtr h) { if (h != IntPtr.Zero && h != INVALID_HANDLE) { CloseHandle(h); h = IntPtr.Zero; } }",
    "  static IntPtr OpenStdHandle(string target, uint access, uint disp) {",
    "    var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = true };",
    "    IntPtr h = CreateFileW(target, access, FILE_SHARE_RW, ref sa, disp, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);",
    '    if (h == INVALID_HANDLE) throw new InvalidOperationException("CreateFileW failed for " + target + ": Win32 error " + Marshal.GetLastWin32Error());',
    "    return h;",
    "  }",
    "  static void ConfigureKillOnClose(IntPtr hJob) {",
    "    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();",
    "    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;",
    "    int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));",
    "    IntPtr buf = Marshal.AllocHGlobal(size);",
    "    try {",
    "      Marshal.StructureToPtr(info, buf, false);",
    '      if (!SetInformationJobObject(hJob, 9, buf, (uint)size)) throw new InvalidOperationException("SetInformationJobObject failed: Win32 error " + Marshal.GetLastWin32Error());',
    "    } finally { Marshal.FreeHGlobal(buf); }",
    "  }",
    "  static ulong SampleJobTreeWorkingSet(IntPtr hJob) {",
    "    IntPtr buf = Marshal.AllocHGlobal(4096);",
    "    try {",
    "      uint retLen;",
    "      if (!QueryInformationJobObject(hJob, 3, buf, 4096, out retLen)) return 0;",
    "      uint count = (uint)Marshal.ReadInt32(buf, 4); ulong sum = 0;",
    "      for (uint i = 0; i < count; i++) {",
    "        IntPtr pidPtr = Marshal.ReadIntPtr(buf, 8 + (int)i * IntPtr.Size);",
    "        try { using (var pr = Process.GetProcessById(pidPtr.ToInt32())) { sum += (ulong)Math.Max(0L, pr.WorkingSet64); } } catch {}",
    "      }",
    "      return sum;",
    "    } finally { Marshal.FreeHGlobal(buf); }",
    "  }",
    "  static void QueryJobPeakCommit(IntPtr hJob, out ulong peakProc, out ulong peakJob) {",
    "    peakProc = 0; peakJob = 0; int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));",
    "    IntPtr buf = Marshal.AllocHGlobal(size);",
    "    try {",
    "      uint retLen;",
    "      if (QueryInformationJobObject(hJob, 9, buf, (uint)size, out retLen)) {",
    "        var ext = (JOBOBJECT_EXTENDED_LIMIT_INFORMATION)Marshal.PtrToStructure(buf, typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));",
    "        peakProc = ext.PeakProcessMemoryUsed.ToUInt64(); peakJob = ext.PeakJobMemoryUsed.ToUInt64();",
    "      }",
    "    } finally { Marshal.FreeHGlobal(buf); }",
    "  }",
    "  public static string Run(string exe, string cmdLineText, string cwd, string outPath, string errPath) {",
    "    IntPtr job = IntPtr.Zero, hIn = IntPtr.Zero, hOut = IntPtr.Zero, hErr = IntPtr.Zero;",
    "    var pi = new PROCESS_INFORMATION();",
    "    try {",
    "      job = CreateJobObject(IntPtr.Zero, null);",
    '      if (job == IntPtr.Zero) throw new InvalidOperationException("CreateJobObject failed: Win32 error " + Marshal.GetLastWin32Error());',
    "      ConfigureKillOnClose(job);",
    '      hIn = OpenStdHandle("NUL", GENERIC_READ, OPEN_EXISTING);',
    "      hOut = OpenStdHandle(outPath, GENERIC_WRITE, CREATE_ALWAYS);",
    "      hErr = OpenStdHandle(errPath, GENERIC_WRITE, CREATE_ALWAYS);",
    "      var si = new STARTUPINFO { cb = Marshal.SizeOf(typeof(STARTUPINFO)), dwFlags = STARTF_USESTDHANDLES, hStdInput = hIn, hStdOutput = hOut, hStdError = hErr };",
    "      string appName = File.Exists(exe) ? exe : null;",
    "      if (!CreateProcessW(appName, new StringBuilder(cmdLineText), IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, cwd, ref si, out pi)) {",
    '        throw new InvalidOperationException("CreateProcessW failed: Win32 error " + Marshal.GetLastWin32Error());',
    "      }",
    "      CloseIfValid(ref hIn); CloseIfValid(ref hOut); CloseIfValid(ref hErr);",
    "      if (!AssignProcessToJobObject(job, pi.hProcess)) {",
    "        int assignErr = Marshal.GetLastWin32Error(); TerminateProcess(pi.hProcess, 1);",
    '        throw new InvalidOperationException("AssignProcessToJobObject failed: Win32 error " + assignErr);',
    "      }",
    "      var sw = Stopwatch.StartNew();",
    "      if (ResumeThread(pi.hThread) == uint.MaxValue) {",
    "        int resumeErr = Marshal.GetLastWin32Error(); TerminateProcess(pi.hProcess, 1);",
    '        throw new InvalidOperationException("ResumeThread failed: Win32 error " + resumeErr);',
    "      }",
    "      ulong peakTreeRss = SampleJobTreeWorkingSet(job);",
    "      while (WaitForSingleObject(pi.hProcess, 25) == WAIT_TIMEOUT) {",
    "        ulong cur = SampleJobTreeWorkingSet(job); if (cur > peakTreeRss) peakTreeRss = cur;",
    "      }",
    "      sw.Stop(); uint exitCode = 1; GetExitCodeProcess(pi.hProcess, out exitCode);",
    "      var pmc = new PROCESS_MEMORY_COUNTERS_EX { cb = (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS_EX)) };",
    "      ulong peakSelfRss = GetProcessMemoryInfo(pi.hProcess, out pmc, pmc.cb) ? pmc.PeakWorkingSetSize.ToUInt64() : 0;",
    "      if (peakSelfRss > peakTreeRss) peakTreeRss = peakSelfRss;",
    "      ulong peakProcCommit, peakJobCommit; QueryJobPeakCommit(job, out peakProcCommit, out peakJobCommit);",
    '      return string.Format(CultureInfo.InvariantCulture, "{0},{1:F1},{2},{3},{4},{5}", exitCode, sw.Elapsed.TotalMilliseconds, peakSelfRss, peakTreeRss, peakProcCommit, peakJobCommit);',
    "    } finally {",
    "      CloseIfValid(ref hIn); CloseIfValid(ref hOut); CloseIfValid(ref hErr);",
    "      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);",
    "      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);",
    "      if (job != IntPtr.Zero) CloseHandle(job);",
    "    }",
    "  }",
  ];
}

export function buildWindowsProbeScript() {
  return [
    "Add-Type -TypeDefinition @'",
    "using System; using System.Diagnostics; using System.Globalization; using System.IO; using System.Runtime.InteropServices; using System.Text;",
    "public static class PilotWinRssRunner {",
    ...buildWindowsInteropDeclarations(),
    ...buildWindowsRunnerBody(),
    "}",
    "'@",
    "$exe = $env:PILOT_EXE; $cmd = $env:PILOT_CMDLINE; $cwd = $env:PILOT_CWD; $out = $env:PILOT_OUT; $err = $env:PILOT_ERR",
    "Remove-Item Env:PILOT_EXE, Env:PILOT_CMDLINE, Env:PILOT_CWD, Env:PILOT_OUT, Env:PILOT_ERR -ErrorAction SilentlyContinue",
    "[PilotWinRssRunner]::Run($exe, $cmd, $cwd, $out, $err)",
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

export function parseWindowsProbeOutput(probe) {
  const lastLine = String(probe.stdout ?? "")
    .trim()
    .split(/\r?\n/)
    .pop();
  const parts = (lastLine ?? "").split(",");
  if (probe.exitCode !== 0 || parts.length !== 6) {
    throw new Error(
      `Windows RSS probe failed (status ${probe.exitCode}): ${String(probe.stderr ?? "").trim() || lastLine}`,
    );
  }
  const values = parts.map(Number);
  if (values.some((n) => !Number.isFinite(n))) {
    throw new Error(
      `Windows RSS probe returned non-numeric metrics: ${lastLine}`,
    );
  }
  const [
    exitCode,
    durationMs,
    peakSelfRssBytes,
    peakTreeRssBytes,
    peakProcCommitBytes,
    peakJobCommitBytes,
  ] = values;
  return {
    exitCode,
    durationMs: Math.round(durationMs * 10) / 10,
    peakSelfRssBytes,
    peakTreeRssBytes,
    peakProcCommitBytes,
    peakJobCommitBytes,
  };
}

export function parseDarwinTimeStderr(rawStderr) {
  const raw = String(rawStderr ?? "");
  const lines = raw.split("\n");
  let end = lines.length - 1;
  while (end >= 0 && lines[end].trim() === "") end -= 1;
  if (end < 0) return { stderr: raw, peakRssBytes: null };

  let statStart = end + 1;
  while (
    statStart - 1 >= 0 &&
    DARWIN_TIME_STAT_LINE_RE.test(lines[statStart - 1])
  ) {
    statStart -= 1;
  }
  if (statStart > end) return { stderr: raw, peakRssBytes: null };

  const statLines = lines.slice(statStart, end + 1);
  const rssMatch = /(\d+)\s+maximum resident set size/i.exec(
    statLines.join("\n"),
  );
  const headerIdx = statStart - 1;
  if (!rssMatch || headerIdx < 0) return { stderr: raw, peakRssBytes: null };

  const headerLine = lines[headerIdx];
  const peakRssBytes = Number(rssMatch[1]);
  if (DARWIN_TIME_HEADER_SOL_RE.test(headerLine)) {
    const kept = lines.slice(0, headerIdx);
    return {
      stderr: kept.length > 0 ? `${kept.join("\n")}\n` : "",
      peakRssBytes,
    };
  }
  const tailMatch = DARWIN_TIME_HEADER_TAIL_RE.exec(headerLine);
  if (tailMatch) {
    const prefix = headerLine.slice(0, tailMatch.index);
    return {
      stderr: [...lines.slice(0, headerIdx), prefix].join("\n"),
      peakRssBytes,
    };
  }
  return { stderr: raw, peakRssBytes: null };
}

async function runMeasuredWindows(command, args, { cwd, env }) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "linger-web-pilot-"));
  const outPath = path.join(tempDir, "stdout.log");
  const errPath = path.join(tempDir, "stderr.log");
  try {
    const encoded = Buffer.from(buildWindowsProbeScript(), "utf16le").toString(
      "base64",
    );
    const cmdLine = [command, ...args].map(quoteWindowsArg).join(" ");
    const probe = await spawnBuffered(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      {
        cwd,
        env: {
          ...env,
          PILOT_EXE: command,
          PILOT_CMDLINE: cmdLine,
          PILOT_CWD: cwd,
          PILOT_OUT: outPath,
          PILOT_ERR: errPath,
        },
      },
    );
    const parsed = parseWindowsProbeOutput(probe);
    return {
      exitCode: parsed.exitCode,
      durationMs: parsed.durationMs,
      stdout: fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : "",
      stderr: fs.existsSync(errPath) ? fs.readFileSync(errPath, "utf8") : "",
      peakRssBytes: parsed.peakTreeRssBytes,
      peakRssMiB: bytesToMiB(parsed.peakTreeRssBytes),
      peakSelfRssMiB: bytesToMiB(parsed.peakSelfRssBytes),
      peakCommitMiB: bytesToMiB(
        parsed.peakJobCommitBytes || parsed.peakProcCommitBytes,
      ),
      memoryMethod:
        "win32-suspended-job-object+GetProcessMemoryInfo (CreateProcessW CREATE_SUSPENDED|CREATE_NO_WINDOW, strict AssignProcessToJobObject, 25ms tree WorkingSet64 poll, PeakJobMemoryUsed)",
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function runMeasuredPosix(command, args, { cwd, env }) {
  if (!fs.existsSync(POSIX_TIME_BIN)) {
    const res = await spawnBuffered(command, args, { cwd, env });
    return {
      ...res,
      ...EMPTY_MEMORY,
      memoryMethod: "unavailable (/usr/bin/time not found)",
    };
  }
  if (process.platform === "darwin") {
    const res = await spawnBuffered(POSIX_TIME_BIN, ["-l", command, ...args], {
      cwd,
      env,
    });
    const { stderr, peakRssBytes } = parseDarwinTimeStderr(res.stderr);
    return {
      ...res,
      stderr,
      peakRssBytes,
      peakRssMiB: bytesToMiB(peakRssBytes),
      peakSelfRssMiB: bytesToMiB(peakRssBytes),
      peakCommitMiB: null,
      memoryMethod:
        "darwin /usr/bin/time -l (wait4 ru_maxrss, trailing accounting block stripped from stderr)",
    };
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "linger-web-pilot-"));
  const rssPath = path.join(tempDir, "maxrss.txt");
  try {
    const res = await spawnBuffered(
      POSIX_TIME_BIN,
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
      ...EMPTY_MEMORY,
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
