import { createHash } from "node:crypto";
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
} from "node:fs";
import path from "node:path";

export type WindowsPowerShellArch = "x64" | "x86" | "arm64";

export const WIN32_POWERSHELL_COLD_READY_TIMEOUT_MS = 40_000;
export const WIN32_POWERSHELL_WARM_READY_TIMEOUT_MS = 8_000;
export const WINDOWS_UIA_CACHE_DIR_ENV = "LINGER_POINT_CHAT_CACHE_DIR";
const WINDOWS_UIA_DLL_PREFIX = "linger-point-uia-";
const WINDOWS_UIA_TMP_DIR_PREFIX = "tmp-";
const MIN_CACHED_DLL_BYTES = 4_096;
const MAX_CACHED_DLL_BYTES = 2 * 1024 * 1024;

export const WINDOWS_UIA_CSHARP_SOURCE = String.raw`using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows;
using System.Windows.Automation;
public static class LingerPointUIA {
  [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
  private const int DWMWA_CLOAKED = 14;
  [StructLayout(LayoutKind.Sequential)] private struct RECT { public int Left, Top, Right, Bottom; }
  private class WinInfo { public IntPtr Hwnd; public int Pid; public string AppName; public string AppPath; public string Title; public Rect Bounds; }
  private class Entry { public string Token; public WinInfo Win; public List<AutomationElement> Chain; public int Depth; }
  private static readonly Dictionary<string, Entry> Cache = new Dictionary<string, Entry>();
  private static readonly List<string> Order = new List<string>();
  private static long _seq = 0;
  public static void InitDpi() {
    try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); } catch { try { SetProcessDPIAware(); } catch {} }
  }
  private static string Trunc(string s, int max, out bool hit) {
    hit = false; if (string.IsNullOrEmpty(s)) return "";
    string t = s.Trim(); if (max <= 0) { hit = t.Length > 0; return ""; }
    if (t.Length <= max) return t; hit = true; return t.Substring(0, max);
  }
  private static double Fin(double v) {
    return (!double.IsNaN(v) && !double.IsInfinity(v)) ? v : 0.0;
  }
  private static Dictionary<string, object> RectMap(Rect r) {
    return new Dictionary<string, object> {
      {"x", Fin(r.X)}, {"y", Fin(r.Y)},
      {"width", Fin(r.Width)}, {"height", Fin(r.Height)}
    };
  }
  private static WinInfo FindWindowAt(double x, double y, HashSet<int> excluded) {
    WinInfo found = null; int selfPid = Process.GetCurrentProcess().Id;
    EnumWindows((hwnd, lp) => {
      if (!IsWindowVisible(hwnd)) return true;
      int cloaked = 0;
      try { if (DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out cloaked, sizeof(int)) == 0 && cloaked != 0) return true; } catch {}
      uint pidRaw; GetWindowThreadProcessId(hwnd, out pidRaw); int pid = (int)pidRaw;
      if (pid <= 0 || pid == selfPid || excluded.Contains(pid)) return true;
      RECT rc; if (!GetWindowRect(hwnd, out rc)) return true;
      int w = rc.Right - rc.Left; int h = rc.Bottom - rc.Top;
      if (w <= 4 || h <= 4) return true;
      if (x < rc.Left || x >= rc.Right || y < rc.Top || y >= rc.Bottom) return true;
      var sb = new StringBuilder(512); GetWindowText(hwnd, sb, sb.Capacity);
      string appName = ""; string appPath = "";
      try { var p = Process.GetProcessById(pid); appName = p.ProcessName; try { appPath = p.MainModule.FileName; } catch {} } catch {}
      found = new WinInfo { Hwnd = hwnd, Pid = pid, AppName = appName, AppPath = appPath, Title = sb.ToString(), Bounds = new Rect(rc.Left, rc.Top, w, h) };
      return false;
    }, IntPtr.Zero);
    return found;
  }
  public static Dictionary<string, object> ListVisibleWindows(object id, double x, double y, double width, double height, int[] excludePids) {
    var ex = new HashSet<int>(excludePids ?? new int[0]);
    int selfPid = Process.GetCurrentProcess().Id;
    var windows = new List<Dictionary<string, object>>();
    bool complete = true;
    double rx2 = x + width; double ry2 = y + height;
    bool hasFilter = width > 0 && height > 0;
    bool enumOk = EnumWindows((hwnd, lp) => {
      if (!IsWindowVisible(hwnd)) return true;
      int cloaked = 0;
      try { if (DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out cloaked, sizeof(int)) == 0 && cloaked != 0) return true; } catch {}
      RECT rc; if (!GetWindowRect(hwnd, out rc)) { complete = false; return true; }
      int w = rc.Right - rc.Left; int h = rc.Bottom - rc.Top;
      if (w <= 0 || h <= 0) return true;
      if (hasFilter && (rc.Right <= x || rc.Left >= rx2 || rc.Bottom <= y || rc.Top >= ry2)) return true;
      uint pidRaw; GetWindowThreadProcessId(hwnd, out pidRaw); int pid = (int)pidRaw;
      if (pid == selfPid || ex.Contains(pid)) return true;
      if (pid <= 0) { complete = false; return true; }
      var sb = new StringBuilder(512); GetWindowText(hwnd, sb, sb.Capacity);
      string appName = ""; string appPath = "";
      try { var p = Process.GetProcessById(pid); appName = p.ProcessName ?? ""; try { appPath = p.MainModule.FileName ?? ""; } catch {} } catch { complete = false; }
      if (string.IsNullOrWhiteSpace(appName) && string.IsNullOrWhiteSpace(appPath)) complete = false;
      windows.Add(new Dictionary<string, object> {
        {"window_id", hwnd.ToInt64()}, {"pid", pid}, {"app_name", appName},
        {"app_path", appPath}, {"window_title", sb.ToString()},
        {"bounds", RectMap(new Rect(rc.Left, rc.Top, w, h))}
      });
      return true;
    }, IntPtr.Zero);
    if (!enumOk) complete = false;
    return new Dictionary<string, object> { {"id", id}, {"ok", true}, {"complete", complete}, {"windows", windows.ToArray()} };
  }
  private static AutomationElement FindDeepestAt(AutomationElement root, double x, double y, int maxNodes, int budgetMs) {
    if (root == null) return null;
    var sw = Stopwatch.StartNew();
    var walker = TreeWalker.ControlViewWalker;
    AutomationElement best = root;
    double bestArea = double.MaxValue;
    try {
      var rr = root.Current.BoundingRectangle;
      if (!rr.IsEmpty && rr.Width >= 4 && rr.Height >= 4) bestArea = rr.Width * rr.Height;
    } catch {}
    var queue = new Queue<Tuple<AutomationElement, int>>();
    queue.Enqueue(Tuple.Create(root, 0));
    int visited = 0;
    while (queue.Count > 0 && visited < maxNodes && sw.ElapsedMilliseconds < budgetMs) {
      var item = queue.Dequeue();
      var cur = item.Item1;
      int depth = item.Item2;
      if (depth >= 12) continue;
      AutomationElement child = null;
      try { child = walker.GetFirstChild(cur); } catch {}
      while (child != null && visited < maxNodes && sw.ElapsedMilliseconds < budgetMs) {
        visited++;
        AutomationElement next = null;
        try { next = walker.GetNextSibling(child); } catch {}
        try {
          if (!child.Current.IsOffscreen) {
            var r = child.Current.BoundingRectangle;
            if (!r.IsEmpty && r.Width >= 4 && r.Height >= 4 && x >= r.Left && x < r.Right && y >= r.Top && y < r.Bottom) {
              double area = r.Width * r.Height;
              if (area <= bestArea) { best = child; bestArea = area; }
              queue.Enqueue(Tuple.Create(child, depth + 1));
            }
          }
        } catch {}
        child = next;
      }
    }
    return best;
  }
  private static bool IsElemSecure(AutomationElement el) {
    try { return el.Current.IsPassword; } catch { return true; }
  }
  private static bool IsChainSecure(List<AutomationElement> chain) {
    for (int i = 0; i < chain.Count; i++) if (IsElemSecure(chain[i])) return true;
    return false;
  }
  private static List<AutomationElement> CollectChain(AutomationElement hit) {
    var chain = new List<AutomationElement>(); var walker = TreeWalker.ControlViewWalker;
    var cur = hit;
    for (int i = 0; i < 16 && cur != null; i++) {
      try { if (Automation.Compare(cur, AutomationElement.RootElement)) break; } catch { break; }
      chain.Add(cur);
      try {
        if (cur.Current.ControlType == ControlType.Window) break;
        cur = walker.GetParent(cur);
      } catch { break; }
    }
    return chain;
  }
  private static string ReadVal(AutomationElement el, int maxChars, out bool truncated) {
    truncated = false; object pat;
    try {
      if (el.TryGetCurrentPattern(ValuePattern.Pattern, out pat)) {
        return Trunc(((ValuePattern)pat).Current.Value ?? "", maxChars, out truncated);
      }
    } catch {}
    try {
      if (el.TryGetCurrentPattern(TextPattern.Pattern, out pat)) {
        string txt = ((TextPattern)pat).DocumentRange.GetText(maxChars + 1);
        return Trunc(txt ?? "", maxChars, out truncated);
      }
    } catch {}
    return "";
  }
  private static string ReadSelected(AutomationElement el, int maxChars, out bool truncated) {
    truncated = false; object pat;
    try {
      if (el.TryGetCurrentPattern(TextPattern.Pattern, out pat)) {
        var ranges = ((TextPattern)pat).GetSelection();
        if (ranges != null && ranges.Length > 0) return Trunc(ranges[0].GetText(maxChars + 1) ?? "", maxChars, out truncated);
      }
    } catch {}
    return "";
  }
  private static Dictionary<string, object> HoverPayload(object id, Entry e) {
    int idx = Math.Max(0, Math.Min(e.Chain.Count - 1, e.Depth));
    var el = e.Chain[idx]; bool secure = IsChainSecure(e.Chain);
    string role = ""; string desc = ""; string title = ""; Rect rect = e.Win.Bounds;
    try { role = el.Current.ControlType.ProgrammaticName ?? ""; } catch {}
    try { title = el.Current.Name ?? ""; } catch {}
    try { desc = el.Current.HelpText ?? ""; } catch {}
    try { var r = el.Current.BoundingRectangle; if (!r.IsEmpty && r.Width >= 4 && r.Height >= 4) rect = r; } catch {}
    bool dummy; string preview = secure ? "" : ReadVal(el, 240, out dummy);
    return new Dictionary<string, object> {
      {"id", id}, {"ok", true}, {"found", true}, {"kind", "ax_element"}, {"token", e.Token},
      {"pid", e.Win.Pid}, {"window_id", e.Win.Hwnd.ToInt64()}, {"app_name", e.Win.AppName},
      {"app_path", e.Win.AppPath}, {"window_title", e.Win.Title}, {"role", role},
      {"title", title}, {"description", desc}, {"value_preview", preview}, {"is_secure", secure},
      {"bounds", RectMap(rect)}, {"depth_index", idx}, {"max_depth_index", Math.Max(0, e.Chain.Count - 1)}
    };
  }
  private static Entry Store(WinInfo win, List<AutomationElement> chain) {
    _seq++; string tok = "pt_" + _seq;
    var entry = new Entry { Token = tok, Win = win, Chain = chain, Depth = 0 };
    Cache[tok] = entry; Order.Add(tok);
    while (Order.Count > 8) { Cache.Remove(Order[0]); Order.RemoveAt(0); }
    return entry;
  }
  private static Entry Lookup(string tok) {
    Entry e; if (string.IsNullOrEmpty(tok) || !Cache.TryGetValue(tok, out e)) return null;
    Order.Remove(tok); Order.Add(tok); return e;
  }
  public static Dictionary<string, object> ElementAt(object id, double x, double y, int[] excludePids) {
    var ex = new HashSet<int>(excludePids ?? new int[0]);
    var win = FindWindowAt(x, y, ex);
    if (win == null) return new Dictionary<string, object> { {"id", id}, {"ok", true}, {"found", false} };
    try {
      var winEl = AutomationElement.FromHandle(win.Hwnd);
      var hit = FindDeepestAt(winEl, x, y, 160, 180);
      if (hit != null) {
        var chain = CollectChain(hit);
        if (chain.Count > 0) return HoverPayload(id, Store(win, chain));
      }
    } catch {}
    return new Dictionary<string, object> {
      {"id", id}, {"ok", true}, {"found", true}, {"kind", "window_fallback"},
      {"pid", win.Pid}, {"window_id", win.Hwnd.ToInt64()}, {"app_name", win.AppName},
      {"app_path", win.AppPath}, {"window_title", win.Title}, {"is_secure", false},
      {"bounds", RectMap(win.Bounds)}, {"depth_index", 0}, {"max_depth_index", 0}
    };
  }
  public static Dictionary<string, object> AdjustDepth(object id, string token, int delta) {
    var e = Lookup(token);
    if (e == null || e.Chain.Count == 0) return new Dictionary<string, object> { {"id", id}, {"ok", true}, {"found", false} };
    e.Depth = Math.Max(0, Math.Min(e.Chain.Count - 1, e.Depth + delta));
    return HoverPayload(id, e);
  }
  public static Dictionary<string, object> ExtractContext(object id, string token, double x, double y, int[] excludePids, int maxChars, int maxSiblings) {
    var sw = Stopwatch.StartNew();
    maxChars = Math.Max(64, Math.Min(32000, maxChars > 0 ? maxChars : 3200));
    maxSiblings = Math.Max(0, Math.Min(64, maxSiblings >= 0 ? maxSiblings : 12));
    var e = Lookup(token);
    if (e == null) {
      var ex = new HashSet<int>(excludePids ?? new int[0]);
      var win = FindWindowAt(x, y, ex);
      if (win == null) return new Dictionary<string, object> { {"id", id}, {"ok", true}, {"found", false} };
      try {
        var winEl = AutomationElement.FromHandle(win.Hwnd);
        var hit = FindDeepestAt(winEl, x, y, 160, 180);
        if (hit != null) { var chain = CollectChain(hit); if (chain.Count > 0) e = Store(win, chain); }
      } catch {}
      if (e == null) {
        return new Dictionary<string, object> {
          {"id", id}, {"ok", true}, {"found", true}, {"kind", "window_fallback"}, {"pid", win.Pid},
          {"window_id", win.Hwnd.ToInt64()}, {"app_name", win.AppName}, {"app_path", win.AppPath},
          {"window_title", win.Title}, {"is_secure", false}, {"bounds", RectMap(win.Bounds)},
          {"surrounding", new object[0]}, {"truncated", false}
        };
      }
    }
    int idx = Math.Max(0, Math.Min(e.Chain.Count - 1, e.Depth));
    var el = e.Chain[idx]; bool secure = IsChainSecure(e.Chain);
    string role = ""; string title = ""; string desc = ""; Rect rect = e.Win.Bounds;
    try { role = el.Current.ControlType.ProgrammaticName ?? ""; } catch {}
    try { title = el.Current.Name ?? ""; } catch {}
    try { desc = el.Current.HelpText ?? ""; } catch {}
    try { var r = el.Current.BoundingRectangle; if (!r.IsEmpty && r.Width >= 4 && r.Height >= 4) rect = r; } catch {}
    bool valTrunc = false; bool selTrunc = false;
    string val = secure ? "" : ReadVal(el, maxChars, out valTrunc);
    string sel = secure ? "" : ReadSelected(el, maxChars, out selTrunc);
    bool truncated = valTrunc || selTrunc;
    var surrounding = new List<Dictionary<string, string>>();
    int remChars = Math.Max(0, maxChars - val.Length);
    if (!secure && maxSiblings > 0) {
      var walker = TreeWalker.ControlViewWalker;
      var containers = new List<Tuple<AutomationElement, AutomationElement>>();
      AutomationElement parent = idx + 1 < e.Chain.Count ? e.Chain[idx + 1] : null;
      if (parent != null) {
        containers.Add(Tuple.Create<AutomationElement, AutomationElement>(parent, null));
        AutomationElement gp = idx + 2 < e.Chain.Count ? e.Chain[idx + 2] : null;
        if (gp != null) containers.Add(Tuple.Create(gp, parent));
      }
      foreach (var spec in containers) {
        if (sw.ElapsedMilliseconds >= 180) { truncated = true; break; }
        AutomationElement child = null;
        try { child = walker.GetFirstChild(spec.Item1); } catch {}
        while (child != null) {
          if (sw.ElapsedMilliseconds >= 180) { truncated = true; break; }
          AutomationElement next = null;
          try { next = walker.GetNextSibling(child); } catch {}
          bool skip = false;
          try { skip = Automation.Compare(child, el) || (spec.Item2 != null && Automation.Compare(child, spec.Item2)); } catch {}
          if (!skip && !IsElemSecure(child)) {
            if (surrounding.Count >= maxSiblings || remChars <= 0) { truncated = true; break; }
            bool itemTrunc; string t = ""; string v = ReadVal(child, Math.Min(320, remChars), out itemTrunc);
            try { t = child.Current.Name ?? ""; } catch {}
            string text = string.IsNullOrWhiteSpace(t) ? v : (string.IsNullOrWhiteSpace(v) || t == v ? t : t + " " + v);
            bool clipped; text = Trunc(text, Math.Min(320, remChars), out clipped);
            if (!string.IsNullOrEmpty(text)) {
              if (itemTrunc || clipped) truncated = true;
              string cRole = ""; try { cRole = child.Current.ControlType.ProgrammaticName ?? ""; } catch {}
              surrounding.Add(new Dictionary<string, string> { {"role", cRole}, {"text", text} });
              remChars = Math.Max(0, remChars - text.Length);
            }
          }
          child = next;
        }
      }
    }
    return new Dictionary<string, object> {
      {"id", id}, {"ok", true}, {"found", true}, {"kind", "ax_element"}, {"pid", e.Win.Pid},
      {"window_id", e.Win.Hwnd.ToInt64()}, {"app_name", e.Win.AppName}, {"app_path", e.Win.AppPath},
      {"window_title", e.Win.Title}, {"browser_url", ""}, {"role", role}, {"subrole", ""},
      {"role_description", ""}, {"title", title}, {"description", desc}, {"value", val},
      {"selected_text", sel}, {"is_secure", secure}, {"bounds", RectMap(rect)},
      {"surrounding", surrounding.ToArray()}, {"truncated", truncated}
    };
  }
}`;

export function computeWindowsUiaSourceHash(
  source: string = WINDOWS_UIA_CSHARP_SOURCE,
): string {
  const normalized = source.replace(/\r\n/g, "\n").trim();
  return createHash("sha256")
    .update(normalized, "utf8")
    .digest("hex")
    .slice(0, 16);
}

export const WINDOWS_UIA_SOURCE_HASH = computeWindowsUiaSourceHash(
  WINDOWS_UIA_CSHARP_SOURCE,
);

export function buildWindowsUiaPowerShellScript(
  csharpSource: string = WINDOWS_UIA_CSHARP_SOURCE,
): string {
  const safeSource = csharpSource.replace(/\r\n/g, "\n").trim();
  return (
    String.raw`& {
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  [void][System.Reflection.Assembly]::Load('WindowsBase, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
  [void][System.Reflection.Assembly]::Load('UIAutomationClient, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
  [void][System.Reflection.Assembly]::Load('UIAutomationTypes, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
} catch {
  Add-Type -AssemblyName WindowsBase
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
}
$src = @'
` +
    safeSource +
    String.raw`
'@
function Test-SafePathNoReparse([string]$targetPath) {
  if ([string]::IsNullOrWhiteSpace($targetPath)) { return $false }
  if ($targetPath.IndexOf([char]0) -ge 0) { return $false }
  if ($targetPath.StartsWith('\\') -or $targetPath.StartsWith('//')) { return $false }
  if (-not [System.IO.Path]::IsPathRooted($targetPath)) { return $false }
  $parts = $targetPath -split '[\\/]'
  foreach ($part in $parts) {
    if ($part -eq '..') { return $false }
  }
  $cur = $targetPath
  while (-not [string]::IsNullOrEmpty($cur)) {
    if ([System.IO.File]::Exists($cur) -or [System.IO.Directory]::Exists($cur)) {
      try {
        $attr = [System.IO.File]::GetAttributes($cur)
        if (($attr -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
      } catch {
        return $false
      }
    }
    $parent = [System.IO.Path]::GetDirectoryName($cur)
    if ($parent -eq $cur) { break }
    $cur = $parent
  }
  return $true
}
function Test-LingerTypeLoaded([System.Reflection.Assembly]$asm) {
  if ($null -eq $asm) { return $false }
  $t = $asm.GetType('LingerPointUIA', $false)
  if ($null -eq $t) { return $false }
  foreach ($m in @('InitDpi', 'ElementAt', 'ListVisibleWindows', 'AdjustDepth', 'ExtractContext')) {
    if ($null -eq $t.GetMethod($m)) { return $false }
  }
  return $true
}
function Test-PidAlive([int]$ownerPid) {
  if ($ownerPid -le 0) { return $false }
  try {
    $null = [System.Diagnostics.Process]::GetProcessById($ownerPid)
    return $true
  } catch {
    return $false
  }
}
function Remove-StaleCacheArtifacts([string]$dirPath, [string]$currentSrcHash) {
  try {
    $staleCutoff = [System.DateTime]::UtcNow.AddMinutes(-2)
    foreach ($subDir in [System.IO.Directory]::GetDirectories($dirPath, 'tmp-*')) {
      if (-not (Test-SafePathNoReparse $subDir)) { continue }
      $leaf = [System.IO.Path]::GetFileName($subDir)
      $removeDir = $false
      if ($leaf -match '^tmp-(\d+)-') {
        $ownerPid = [int]$Matches[1]
        if ($ownerPid -ne $PID -and (-not (Test-PidAlive $ownerPid) -or [System.IO.Directory]::GetLastWriteTimeUtc($subDir) -lt $staleCutoff)) {
          $removeDir = $true
        }
      } elseif ([System.IO.Directory]::GetLastWriteTimeUtc($subDir) -lt $staleCutoff) {
        $removeDir = $true
      }
      if ($removeDir) {
        try { [System.IO.Directory]::Delete($subDir, $true) } catch {}
      }
    }
    $currentPrefix = "linger-point-uia-$currentSrcHash-"
    foreach ($entry in [System.IO.Directory]::GetFiles($dirPath, 'linger-point-uia-*')) {
      if (-not (Test-SafePathNoReparse $entry)) { continue }
      $leaf = [System.IO.Path]::GetFileName($entry)
      if ($leaf.EndsWith('.tmp', [System.StringComparison]::OrdinalIgnoreCase)) {
        $removeTmp = $false
        if ($leaf -match '\.(\d+)\.[0-9a-f]+\.tmp$') {
          $ownerPid = [int]$Matches[1]
          if ($ownerPid -ne $PID -and (-not (Test-PidAlive $ownerPid) -or [System.IO.File]::GetLastWriteTimeUtc($entry) -lt $staleCutoff)) {
            $removeTmp = $true
          }
        } elseif ([System.IO.File]::GetLastWriteTimeUtc($entry) -lt $staleCutoff) {
          $removeTmp = $true
        }
        if ($removeTmp) {
          try { [System.IO.File]::Delete($entry) } catch {}
        }
      } elseif ($leaf.EndsWith('.dll', [System.StringComparison]::OrdinalIgnoreCase) -and -not $leaf.StartsWith($currentPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        try { [System.IO.File]::Delete($entry) } catch {}
      }
    }
  } catch {}
}
$loaded = $false
$cacheDir = $env:LINGER_POINT_CHAT_CACHE_DIR
if (-not [string]::IsNullOrWhiteSpace($cacheDir) -and (Test-SafePathNoReparse $cacheDir)) {
  try {
    if (-not [System.IO.Directory]::Exists($cacheDir)) {
      [void][System.IO.Directory]::CreateDirectory($cacheDir)
    }
    if ([System.IO.Directory]::Exists($cacheDir) -and (Test-SafePathNoReparse $cacheDir)) {
      $sha = [System.Security.Cryptography.SHA256]::Create()
      try {
        $srcNorm = $src.Replace("` +
    "`r`n" +
    String.raw`", "` +
    "`n" +
    String.raw`").Trim()
        $srcBytes = [System.Text.Encoding]::UTF8.GetBytes($srcNorm)
        $srcHash = ([System.BitConverter]::ToString($sha.ComputeHash($srcBytes)).Replace('-', '').ToLowerInvariant()).Substring(0, 16)
        $clrVer = [System.Environment]::Version.ToString()
        $psVer = if ($null -ne $PSVersionTable -and $null -ne $PSVersionTable.PSVersion) { $PSVersionTable.PSVersion.ToString() } else { 'unknown' }
        $procArch = try { [System.Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture.ToString().ToLowerInvariant() } catch { '' }
        if ($procArch -notin @('x64', 'x86', 'arm64')) {
          $procArch = if ([IntPtr]::Size -eq 8) { 'x64' } else { 'x86' }
        }
        $ptrBits = [string]([IntPtr]::Size * 8)
        $envBytes = [System.Text.Encoding]::UTF8.GetBytes("v2|$clrVer|$psVer|$procArch|$ptrBits|$srcNorm")
        $envHash = ([System.BitConverter]::ToString($sha.ComputeHash($envBytes)).Replace('-', '').ToLowerInvariant()).Substring(0, 16)
      } finally {
        $sha.Dispose()
      }
      Remove-StaleCacheArtifacts $cacheDir $srcHash
      $dllName = "linger-point-uia-$srcHash-$procArch-$envHash.dll"
      $dllPath = [System.IO.Path]::Combine($cacheDir, $dllName)
      $corruptTarget = $false
      if ([System.IO.File]::Exists($dllPath) -and (Test-SafePathNoReparse $dllPath)) {
        try {
          $dllAttr = [System.IO.File]::GetAttributes($dllPath)
          if (($dllAttr -band [System.IO.FileAttributes]::Directory) -eq 0) {
            $raw = [System.IO.File]::ReadAllBytes($dllPath)
            if ($raw.Length -ge 4096 -and $raw.Length -le 2097152 -and $raw[0] -eq 77 -and $raw[1] -eq 90) {
              $asm = [System.Reflection.Assembly]::Load($raw)
              if (Test-LingerTypeLoaded $asm) {
                $loaded = $true
              } else {
                $corruptTarget = $true
              }
            } else {
              $corruptTarget = $true
            }
          }
        } catch {
          $corruptTarget = $true
        }
      }
      if ($corruptTarget -and [System.IO.File]::Exists($dllPath) -and (Test-SafePathNoReparse $dllPath)) {
        try { [System.IO.File]::Delete($dllPath) } catch {}
      }
      if (-not $loaded) {
        $compileTmpDir = [System.IO.Path]::Combine($cacheDir, "tmp-$PID-$([System.Guid]::NewGuid().ToString('N'))")
        $tmpDll = [System.IO.Path]::Combine($compileTmpDir, "linger-point-uia-$srcHash-$procArch-$envHash.tmp")
        $prevTemp = $env:TEMP
        $prevTmp = $env:TMP
        try {
          [void][System.IO.Directory]::CreateDirectory($compileTmpDir)
          if (Test-SafePathNoReparse $compileTmpDir) {
            $env:TEMP = $compileTmpDir
            $env:TMP = $compileTmpDir
            $provider = New-Object Microsoft.CSharp.CSharpCodeProvider
            try {
              $cp = New-Object System.CodeDom.Compiler.CompilerParameters
              $cp.GenerateExecutable = $false
              $cp.GenerateInMemory = $false
              $cp.IncludeDebugInformation = $false
              $cp.CompilerOptions = '/optimize+'
              $cp.OutputAssembly = $tmpDll
              $cp.TempFiles = New-Object System.CodeDom.Compiler.TempFileCollection($compileTmpDir, $false)
              [void]$cp.ReferencedAssemblies.Add([System.Diagnostics.Process].Assembly.Location)
              [void]$cp.ReferencedAssemblies.Add([System.Collections.Generic.HashSet[int]].Assembly.Location)
              [void]$cp.ReferencedAssemblies.Add([System.Windows.Rect].Assembly.Location)
              [void]$cp.ReferencedAssemblies.Add([System.Windows.Automation.AutomationElement].Assembly.Location)
              [void]$cp.ReferencedAssemblies.Add([System.Windows.Automation.ControlType].Assembly.Location)
              $cr = $provider.CompileAssemblyFromSource($cp, $src)
              if (-not $cr.Errors.HasErrors -and [System.IO.File]::Exists($tmpDll) -and (Test-SafePathNoReparse $tmpDll)) {
                $compiledBytes = [System.IO.File]::ReadAllBytes($tmpDll)
                if (Test-SafePathNoReparse $dllPath) {
                  try {
                    [System.IO.File]::Move($tmpDll, $dllPath)
                  } catch {
                    try { [System.IO.File]::Delete($tmpDll) } catch {}
                  }
                }
                $asm = [System.Reflection.Assembly]::Load($compiledBytes)
                if (Test-LingerTypeLoaded $asm) {
                  $loaded = $true
                }
              }
            } finally {
              $provider.Dispose()
            }
          }
        } catch {
          # Fall back to in-memory compilation below.
        } finally {
          $env:TEMP = $prevTemp
          $env:TMP = $prevTmp
          if ([System.IO.File]::Exists($tmpDll)) {
            try { [System.IO.File]::Delete($tmpDll) } catch {}
          }
          if ([System.IO.Directory]::Exists($compileTmpDir) -and (Test-SafePathNoReparse $compileTmpDir)) {
            try { [System.IO.Directory]::Delete($compileTmpDir, $true) } catch {}
          }
        }
      }
    }
  } catch {
    # Fall back to in-memory compilation below.
  }
}
if (-not $loaded) {
  try {
    Add-Type -TypeDefinition $src -ReferencedAssemblies WindowsBase,UIAutomationClient,UIAutomationTypes -ErrorAction Stop
  } catch {
    [Console]::Error.WriteLine("point-chat uia compile fallback failed: " + $_.Exception.Message)
    exit 1
  }
}
$uiaType = 'LingerPointUIA' -as [type]
if ($null -eq $uiaType -or $null -eq $uiaType.GetMethod('InitDpi') -or $null -eq $uiaType.GetMethod('ElementAt')) {
  [Console]::Error.WriteLine('point-chat uia helper type unavailable after load/compile')
  exit 1
}
try {
  [LingerPointUIA]::InitDpi()
} catch {
  [Console]::Error.WriteLine("point-chat uia InitDpi failed: " + $_.Exception.Message)
  exit 1
}
[Console]::Out.WriteLine('{"ready":"linger-cg-query-v1"}')
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $id = $null
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    $op = [string]$req.op
    $ex = @()
    if ($null -ne $req.exclude_pids) { $ex = [int[]]@($req.exclude_pids) }
    if ($op -eq 'point_element_at') {
      $res = [LingerPointUIA]::ElementAt($id, [double]$req.x, [double]$req.y, $ex)
    } elseif ($op -eq 'point_list_windows') {
      $bx = if ($null -ne $req.bounds) { [double]$req.bounds.x } else { 0.0 }
      $by = if ($null -ne $req.bounds) { [double]$req.bounds.y } else { 0.0 }
      $bw = if ($null -ne $req.bounds) { [double]$req.bounds.width } else { 0.0 }
      $bh = if ($null -ne $req.bounds) { [double]$req.bounds.height } else { 0.0 }
      $res = [LingerPointUIA]::ListVisibleWindows($id, $bx, $by, $bw, $bh, $ex)
    } elseif ($op -eq 'point_adjust_depth') {
      $res = [LingerPointUIA]::AdjustDepth($id, [string]$req.token, [int]$req.delta)
    } elseif ($op -eq 'point_extract_context') {
      $mc = if ($null -ne $req.max_chars) { [int]$req.max_chars } else { 3200 }
      $ms = if ($null -ne $req.max_siblings) { [int]$req.max_siblings } else { 12 }
      $tok = if ($null -ne $req.token) { [string]$req.token } else { '' }
      $res = [LingerPointUIA]::ExtractContext($id, $tok, [double]$req.x, [double]$req.y, $ex, $mc, $ms)
    } else {
      $res = @{ id = $id; ok = $false; error = 'unsupported_op' }
    }
    [Console]::Out.WriteLine(($res | ConvertTo-Json -Compress -Depth 6))
    [Console]::Out.Flush()
  } catch {
    [Console]::Out.WriteLine((@{ id = $id; ok = $true; found = $false } | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
  }
}
}

`
  );
}

export const WINDOWS_UIA_PS_SCRIPT = buildWindowsUiaPowerShellScript(
  WINDOWS_UIA_CSHARP_SOURCE,
);

function isUncOrRelativePath(rawPath: string): boolean {
  if (!rawPath || rawPath.includes("\0")) return true;
  if (rawPath.startsWith("\\\\") || rawPath.startsWith("//")) return true;
  if (rawPath.split(/[\\/]/).includes("..")) return true;
  const isWinDrive = /^[a-zA-Z]:[\\/]/.test(rawPath);
  const isPosixRoot = rawPath.startsWith("/");
  return !isWinDrive && !isPosixRoot;
}

export function isSafeWindowsCacheDir(cacheDir: string): boolean {
  const trimmed = cacheDir.trim();
  if (isUncOrRelativePath(trimmed)) return false;

  const pathOps = /^[a-zA-Z]:[\\/]/.test(trimmed) ? path.win32 : path;
  let current = pathOps.normalize(trimmed);
  for (;;) {
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        return false;
      }
    }
    const parent = pathOps.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return true;
}

export function resolveWindowsUiaCacheDir(options: {
  readonly cacheDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}): string | undefined {
  const explicit = options.cacheDir?.trim();
  if (explicit) {
    return isSafeWindowsCacheDir(explicit) ? explicit : undefined;
  }
  const env = options.env ?? process.env;
  const localAppData = env.LOCALAPPDATA?.trim();
  if (!localAppData || isUncOrRelativePath(localAppData)) {
    return undefined;
  }
  const candidate = path.win32.join(localAppData, "Linger", "point-chat-cache");
  return isSafeWindowsCacheDir(candidate) ? candidate : undefined;
}

function isValidCachedAssemblyFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    if (stat.size < MIN_CACHED_DLL_BYTES || stat.size > MAX_CACHED_DLL_BYTES) {
      return false;
    }
    fd = openSync(filePath, "r");
    const header = Buffer.alloc(2);
    const read = readSync(fd, header, 0, 2, 0);
    return read === 2 && header[0] === 0x4d && header[1] === 0x5a;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function resolveExpectedWindowsPowerShellArch(
  processArch: string = process.arch,
): WindowsPowerShellArch {
  const normalized = processArch.trim().toLowerCase();
  if (normalized === "ia32" || normalized === "x86") return "x86";
  if (normalized === "arm64") return "arm64";
  return "x64";
}

export function hasValidWindowsUiaCacheEntry(
  cacheDir: string | undefined,
  sourceHash: string = WINDOWS_UIA_SOURCE_HASH,
  expectedArch: WindowsPowerShellArch = resolveExpectedWindowsPowerShellArch(),
): boolean {
  if (!cacheDir || !isSafeWindowsCacheDir(cacheDir)) return false;
  const prefix = `${WINDOWS_UIA_DLL_PREFIX}${sourceHash}-${expectedArch}-`;
  let entries: string[];
  try {
    entries = readdirSync(cacheDir);
  } catch {
    return false;
  }
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.endsWith(".dll")) continue;
    const envHash = name.slice(prefix.length, -".dll".length);
    if (!/^[0-9a-f]{16}$/.test(envHash)) continue;
    if (isValidCachedAssemblyFile(path.join(cacheDir, name))) {
      return true;
    }
  }
  return false;
}

export function cleanupWindowsUiaCacheArtifactsForPid(
  cacheDir: string | undefined,
  pid: number,
): void {
  if (
    !cacheDir ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    !isSafeWindowsCacheDir(cacheDir)
  ) {
    return;
  }
  let entries: string[];
  try {
    entries = readdirSync(cacheDir);
  } catch {
    return;
  }
  const tmpDirPrefix = `${WINDOWS_UIA_TMP_DIR_PREFIX}${pid}-`;
  const tmpFileToken = `.${pid}.`;
  for (const name of entries) {
    const isOwnedTmpDir = name.startsWith(tmpDirPrefix);
    const isOwnedTmpFile =
      name.startsWith(WINDOWS_UIA_DLL_PREFIX) &&
      name.includes(tmpFileToken) &&
      name.endsWith(".tmp");
    if (!isOwnedTmpDir && !isOwnedTmpFile) continue;
    const fullPath = path.join(cacheDir, name);
    try {
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) continue;
      rmSync(fullPath, {
        recursive: stat.isDirectory(),
        force: true,
        maxRetries: 3,
        retryDelay: 25,
      });
    } catch {
      // Ignore concurrent cleanup or transient Windows lock errors.
    }
  }
}

export function resolveWindowsUiaReadyTimeoutMs(options: {
  readonly cacheDir?: string;
  readonly sourceHash?: string;
  readonly expectedArch?: WindowsPowerShellArch;
  readonly forceCold?: boolean;
  readonly readyTimeoutMs?: number;
  readonly coldReadyTimeoutMs?: number;
  readonly warmReadyTimeoutMs?: number;
}): { readonly timeoutMs: number; readonly budgetKind: "cold" | "warm" } {
  if (
    typeof options.readyTimeoutMs === "number" &&
    Number.isFinite(options.readyTimeoutMs)
  ) {
    return {
      timeoutMs: Math.max(50, Math.trunc(options.readyTimeoutMs)),
      budgetKind: options.forceCold ? "cold" : "warm",
    };
  }
  const coldTimeoutMs =
    typeof options.coldReadyTimeoutMs === "number" &&
    Number.isFinite(options.coldReadyTimeoutMs)
      ? Math.max(50, Math.trunc(options.coldReadyTimeoutMs))
      : WIN32_POWERSHELL_COLD_READY_TIMEOUT_MS;
  const warmTimeoutMs =
    typeof options.warmReadyTimeoutMs === "number" &&
    Number.isFinite(options.warmReadyTimeoutMs)
      ? Math.max(50, Math.trunc(options.warmReadyTimeoutMs))
      : WIN32_POWERSHELL_WARM_READY_TIMEOUT_MS;
  const isWarm =
    options.forceCold !== true &&
    hasValidWindowsUiaCacheEntry(
      options.cacheDir,
      options.sourceHash,
      options.expectedArch,
    );
  return isWarm
    ? { timeoutMs: warmTimeoutMs, budgetKind: "warm" }
    : { timeoutMs: coldTimeoutMs, budgetKind: "cold" };
}

export function buildWindowsUiaChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  cacheDir: string | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (cacheDir && isSafeWindowsCacheDir(cacheDir)) {
    env[WINDOWS_UIA_CACHE_DIR_ENV] = cacheDir;
  } else {
    delete env[WINDOWS_UIA_CACHE_DIR_ENV];
  }
  return env;
}
