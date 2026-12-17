// postgres.exe refuses a token in which Administrators is enabled. pg_ctl and
// initdb start it from a restricted copy of their own token with that group
// (and Power Users) disabled; this fixed program does the same for a service
// the supervisor runs, so the service stays its child and keeps its pipes.
// The command line arrives on stdin, never in argv.
export const WITHOUT_ADMINISTRATORS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
# Progress records would reach the service log as CLIXML.
$ProgressPreference = 'SilentlyContinue'
try {
  # A caller's PowerShell 7 modules can prevent Add-Type from loading.
  $env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
  $command = [string]([Console]::In.ReadToEnd() | ConvertFrom-Json)
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

public static class LingerWithoutAdministrators {
  [StructLayout(LayoutKind.Sequential)]
  struct SidAndAttributes { public IntPtr Sid; public uint Attributes; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX; public int dwY; public int dwXSize; public int dwYSize;
    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public int dwFlags;
    public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2;
    public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfoEx {
    public StartupInfo StartupInfo;
    public IntPtr lpAttributeList;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInformation { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  struct JobObjectBasicLimitInformation {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct IoCounters {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct JobObjectExtendedLimitInformation {
    public JobObjectBasicLimitInformation BasicLimitInformation;
    public IoCounters IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  const uint CREATE_SUSPENDED = 0x00000004u;
  const uint CREATE_NO_WINDOW = 0x08000000u;
  const int STARTF_USESHOWWINDOW = 0x00000001;
  const int STARTF_USESTDHANDLES = 0x00000100;
  const short SW_HIDE = 0;
  const int JobObjectExtendedLimitInfoClass = 9;
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000u;

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint disableCount, SidAndAttributes[] disable,
    uint deleteCount, IntPtr delete, uint restrictCount, IntPtr restrict, out IntPtr restricted);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool SetTokenInformation(IntPtr token, int infoClass, ref IntPtr info, int length);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessAsUserW(IntPtr token, string application, StringBuilder commandLine,
    IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment,
    string directory, ref StartupInfoEx startup, out ProcessInformation process);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObjectW(IntPtr jobAttributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JobObjectExtendedLimitInformation info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr process, uint exitCode);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetHandleInformation(IntPtr handle, out uint flags);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value,
    IntPtr size, IntPtr previous, IntPtr returnSize);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out int code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  static byte[] Binary(SecurityIdentifier sid) {
    byte[] bytes = new byte[sid.BinaryLength];
    sid.GetBinaryForm(bytes, 0);
    return bytes;
  }

  static IntPtr[] CollectStdHandles(IntPtr stdin, IntPtr stdout, IntPtr stderr) {
    IntPtr invalid = new IntPtr(-1);
    IntPtr[] raw = { stdin, stdout, stderr };
    IntPtr[] unique = new IntPtr[3];
    int count = 0;
    foreach (IntPtr handle in raw) {
      if (handle == IntPtr.Zero || handle == invalid) continue;
      bool duplicate = false;
      for (int i = 0; i < count; i++) if (unique[i] == handle) { duplicate = true; break; }
      if (duplicate) continue;
      uint flags;
      if (!GetHandleInformation(handle, out flags)) continue;
      if ((flags & 1u) == 0 && !SetHandleInformation(handle, 1u, 1u)) continue;
      unique[count++] = handle;
    }
    IntPtr[] result = new IntPtr[count];
    Array.Copy(unique, result, count);
    return result;
  }

  public static int Run(string commandLine) {
    IntPtr token, restricted;
    if (!OpenProcessToken(GetCurrentProcess(), 0xF01FF, out token)) throw new Win32Exception();
    SecurityIdentifier[] disabled = {
      new SecurityIdentifier("S-1-5-32-544"), new SecurityIdentifier("S-1-5-32-547") };
    GCHandle[] pins = new GCHandle[disabled.Length];
    SidAndAttributes[] disable = new SidAndAttributes[disabled.Length];
    try {
      for (int i = 0; i < disabled.Length; i++) {
        pins[i] = GCHandle.Alloc(Binary(disabled[i]), GCHandleType.Pinned);
        disable[i].Sid = pins[i].AddrOfPinnedObject();
      }
      if (!CreateRestrictedToken(token, 0, (uint)disable.Length, disable, 0, IntPtr.Zero, 0, IntPtr.Zero, out restricted))
        throw new Win32Exception();
    } finally {
      foreach (GCHandle pin in pins) if (pin.IsAllocated) pin.Free();
      CloseHandle(token);
    }
    // An elevated token's default DACL grants Administrators, now deny-only,
    // and SYSTEM. PostgreSQL's processes must open each other's objects, so
    // the user is granted too, as pg_ctl does.
    RawAcl acl = new RawAcl(GenericAcl.AclRevision, 3);
    SecurityIdentifier[] granted = {
      WindowsIdentity.GetCurrent().User, new SecurityIdentifier("S-1-5-18"), new SecurityIdentifier("S-1-5-32-544") };
    for (int i = 0; i < granted.Length; i++)
      acl.InsertAce(i, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, 0x10000000, granted[i], false, null));
    byte[] dacl = new byte[acl.BinaryLength];
    acl.GetBinaryForm(dacl, 0);
    GCHandle daclPin = GCHandle.Alloc(dacl, GCHandleType.Pinned);
    try {
      IntPtr defaultDacl = daclPin.AddrOfPinnedObject();
      if (!SetTokenInformation(restricted, 6, ref defaultDacl, IntPtr.Size)) throw new Win32Exception();
    } finally { daclPin.Free(); }
    IntPtr stdIn = GetStdHandle(-10);
    IntPtr stdOut = GetStdHandle(-11);
    IntPtr stdErr = GetStdHandle(-12);
    IntPtr[] inheritList = CollectStdHandles(stdIn, stdOut, stdErr);
    StartupInfoEx startup = new StartupInfoEx();
    bool inheritHandles = inheritList.Length > 0;
    startup.StartupInfo.cb = inheritHandles
      ? Marshal.SizeOf(typeof(StartupInfoEx))
      : Marshal.SizeOf(typeof(StartupInfo));
    startup.StartupInfo.dwFlags = STARTF_USESHOWWINDOW;
    startup.StartupInfo.wShowWindow = SW_HIDE;
    // Bind the child and every descendant it spawns to a non-inheritable Job
    // Object (lpJobAttributes = NULL so children never keep the job handle
    // open despite inheritHandles = true). Closing this handle when the wrapper
    // is terminated or exits atomically terminates postgres and all forked
    // backend processes without PPID-snapshot races.
    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    if (job == IntPtr.Zero) {
      int jobError = Marshal.GetLastWin32Error();
      CloseHandle(restricted);
      throw new Win32Exception(jobError);
    }
    IntPtr attrList = IntPtr.Zero;
    bool attrListInitialized = false;
    GCHandle listPin = default(GCHandle);
    uint creationFlags = 0;
    ProcessInformation child = new ProcessInformation();
    bool assigned = false;
    try {
      JobObjectExtendedLimitInformation limits = new JobObjectExtendedLimitInformation();
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      if (!SetInformationJobObject(job, JobObjectExtendedLimitInfoClass, ref limits, (uint)Marshal.SizeOf(typeof(JobObjectExtendedLimitInformation)))) {
        throw new Win32Exception(Marshal.GetLastWin32Error());
      }
      bool started = false;
      int error = 0;
      try {
        if (inheritHandles) {
          startup.StartupInfo.dwFlags = STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES;
          startup.StartupInfo.hStdInput = stdIn;
          startup.StartupInfo.hStdOutput = stdOut;
          startup.StartupInfo.hStdError = stdErr;
          IntPtr attrSize = IntPtr.Zero;
          InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
          if (attrSize == IntPtr.Zero) throw new Win32Exception();
          attrList = Marshal.AllocHGlobal(attrSize);
          if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize)) throw new Win32Exception();
          attrListInitialized = true;
          listPin = GCHandle.Alloc(inheritList, GCHandleType.Pinned);
          // Restrict inheritance strictly to stdio handles via PROC_THREAD_ATTRIBUTE_HANDLE_LIST.
          if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)0x00020002, listPin.AddrOfPinnedObject(),
            (IntPtr)(inheritList.Length * IntPtr.Size), IntPtr.Zero, IntPtr.Zero))
            throw new Win32Exception();
          startup.lpAttributeList = attrList;
          creationFlags = 0x00080000;
        }
        started = CreateProcessAsUserW(restricted, null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero,
          inheritHandles, creationFlags | CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, null, ref startup, out child);
        error = Marshal.GetLastWin32Error();
      } finally {
        if (listPin.IsAllocated) listPin.Free();
        if (attrListInitialized) DeleteProcThreadAttributeList(attrList);
        if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
        if (restricted != IntPtr.Zero) {
          CloseHandle(restricted);
          restricted = IntPtr.Zero;
        }
      }
      if (!started) throw new Win32Exception(error);
      if (!AssignProcessToJobObject(job, child.hProcess)) {
        int assignError = Marshal.GetLastWin32Error();
        TerminateProcess(child.hProcess, 1);
        throw new Win32Exception(assignError);
      }
      assigned = true;
      if (ResumeThread(child.hThread) == 0xFFFFFFFFu) {
        int resumeError = Marshal.GetLastWin32Error();
        throw new Win32Exception(resumeError);
      }
      CloseHandle(child.hThread);
      child.hThread = IntPtr.Zero;
      WaitForSingleObject(child.hProcess, 0xFFFFFFFFu);
      int code;
      GetExitCodeProcess(child.hProcess, out code);
      return code;
    } finally {
      if (restricted != IntPtr.Zero) CloseHandle(restricted);
      if (assigned) TerminateJobObject(job, 1);
      if (child.hThread != IntPtr.Zero) CloseHandle(child.hThread);
      if (child.hProcess != IntPtr.Zero) CloseHandle(child.hProcess);
      CloseHandle(job);
    }
  }
}
'@
  exit ([LingerWithoutAdministrators]::Run($command))
} catch {
  # Plain output: it reaches the service log even where PowerShell runs in
  # Constrained Language mode and refuses Add-Type.
  'Could not start the service with Administrators disabled: ' + $_.Exception.Message
  exit 1
}
`;

/**
 * The command line that the Microsoft C runtime, which PostgreSQL's tools use,
 * splits back into exactly `executable` and `args`.
 */
export function windowsCommandLine(executable: string, args: string[]) {
  return [executable, ...args]
    .map((value) =>
      value && !/[\s"]/.test(value)
        ? value
        : `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`,
    )
    .join(" ");
}
