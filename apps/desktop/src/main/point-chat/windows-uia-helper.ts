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

import { buildWindowsUiaPowerShellScript } from "./windows-uia-cache-script.js";

export { buildWindowsUiaPowerShellScript };
export type WindowsPowerShellArch = "x64" | "x86" | "arm64";

export const WIN32_POWERSHELL_COLD_READY_TIMEOUT_MS = 40_000;
export const WIN32_POWERSHELL_WARM_READY_TIMEOUT_MS = 8_000;
export const WINDOWS_UIA_CACHE_DIR_ENV = "LINGER_POINT_CHAT_CACHE_DIR";
const WINDOWS_UIA_DLL_PREFIX = "linger-point-uia-";
const WINDOWS_UIA_TMP_DIR_PREFIX = "tmp-";
const MIN_CACHED_DLL_BYTES = 4_096;
const MAX_CACHED_DLL_BYTES = 2 * 1024 * 1024;
const MIN_CACHED_SIG_BYTES = 16;
const MAX_CACHED_SIG_BYTES = 65_536;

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

export const WINDOWS_UIA_PS_SCRIPT = buildWindowsUiaPowerShellScript(
  WINDOWS_UIA_CSHARP_SOURCE,
);

const WIN_DRIVE_ROOTED_RE = /^[a-zA-Z]:[\\/]/;
const WIN_NORMALIZED_ROOTED_RE = /^[a-zA-Z]:\\/;
const DOUBLE_SLASH_PREFIX_RE = /^[\\/]{2}/;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isUncOrRelativePath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!rawPath || hasAsciiControlChar(rawPath)) return true;
  if (DOUBLE_SLASH_PREFIX_RE.test(rawPath)) return true;
  if (rawPath.indexOf(":", 2) !== -1) return true;
  if (rawPath.split(/[\\/]/).includes("..")) return true;
  if (WIN_DRIVE_ROOTED_RE.test(rawPath)) return false;
  if (platform === "win32") return true;
  if (rawPath.startsWith("\\")) return true;
  if (/^[a-zA-Z]:/.test(rawPath)) return true;
  return !rawPath.startsWith("/");
}

export function isSafeWindowsCacheDir(
  cacheDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const trimmed = cacheDir.trim();
  if (isUncOrRelativePath(trimmed, platform)) return false;

  const isWinPath = WIN_DRIVE_ROOTED_RE.test(trimmed);
  const pathOps = isWinPath ? path.win32 : path;
  const normalized = pathOps.normalize(trimmed);
  if (DOUBLE_SLASH_PREFIX_RE.test(normalized)) return false;
  if (normalized.indexOf(":", 2) !== -1) return false;
  if (
    (isWinPath || platform === "win32") &&
    !WIN_NORMALIZED_ROOTED_RE.test(normalized)
  ) {
    return false;
  }

  let current = normalized;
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
  readonly platform?: NodeJS.Platform;
}): string | undefined {
  const platform = options.platform ?? process.platform;
  const explicit = options.cacheDir?.trim();
  if (explicit) {
    return isSafeWindowsCacheDir(explicit, platform) ? explicit : undefined;
  }
  const env = options.env ?? process.env;
  const localAppData = env.LOCALAPPDATA?.trim();
  if (!localAppData || isUncOrRelativePath(localAppData, "win32")) {
    return undefined;
  }
  const candidate = path.win32.join(localAppData, "Linger", "point-chat-cache");
  return isSafeWindowsCacheDir(candidate, "win32") ? candidate : undefined;
}

function isValidCachedSignatureFile(sigPath: string): boolean {
  try {
    const stat = lstatSync(sigPath);
    return (
      !stat.isSymbolicLink() &&
      stat.isFile() &&
      stat.size >= MIN_CACHED_SIG_BYTES &&
      stat.size <= MAX_CACHED_SIG_BYTES
    );
  } catch {
    return false;
  }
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
    if (read !== 2 || header[0] !== 0x4d || header[1] !== 0x5a) {
      return false;
    }
    return isValidCachedSignatureFile(`${filePath}.sig`);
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
  const trimmed = cacheDir?.trim();
  if (trimmed && isSafeWindowsCacheDir(trimmed)) {
    env[WINDOWS_UIA_CACHE_DIR_ENV] = trimmed;
  } else {
    delete env[WINDOWS_UIA_CACHE_DIR_ENV];
  }
  return env;
}
