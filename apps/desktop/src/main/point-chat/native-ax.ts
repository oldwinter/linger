import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import { isSensitivePrivacyTarget } from "./context-envelope.js";

export interface NativePointRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface NativeHoverResult {
  readonly found: boolean;
  readonly kind: "ax_element" | "window_fallback";
  readonly token?: string;
  readonly pid?: number;
  readonly windowId?: number;
  readonly appName: string;
  readonly bundleId?: string;
  readonly appPath?: string;
  readonly windowTitle?: string;
  readonly role?: string;
  readonly subrole?: string;
  readonly roleDescription?: string;
  readonly title?: string;
  readonly description?: string;
  readonly valuePreview?: string;
  readonly isSecure: boolean;
  readonly bounds: NativePointRect;
  readonly depthIndex: number;
  readonly maxDepthIndex: number;
  readonly browserUrl?: string;
}

export interface NativeSurroundingItem {
  readonly role?: string;
  readonly text: string;
}

export interface NativeExtractedContext {
  readonly found: boolean;
  readonly kind: "ax_element" | "window_fallback";
  readonly pid?: number;
  readonly windowId?: number;
  readonly appName: string;
  readonly bundleId?: string;
  readonly appPath?: string;
  readonly windowTitle?: string;
  readonly browserUrl?: string;
  readonly role?: string;
  readonly subrole?: string;
  readonly roleDescription?: string;
  readonly title?: string;
  readonly description?: string;
  readonly value?: string;
  readonly selectedText?: string;
  readonly isSecure: boolean;
  readonly bounds: NativePointRect;
  readonly surrounding: readonly NativeSurroundingItem[];
  readonly truncated: boolean;
}

export interface PointNativeBridge {
  warmup(): Promise<void>;
  hoverAt(input: {
    x: number;
    y: number;
    excludePids: readonly number[];
  }): Promise<NativeHoverResult | null>;
  adjustDepth(input: {
    token: string;
    delta: -1 | 1;
  }): Promise<NativeHoverResult | null>;
  extractContext(input: {
    token?: string;
    x: number;
    y: number;
    excludePids: readonly number[];
    maxChars?: number;
    maxSiblings?: number;
  }): Promise<NativeExtractedContext | null>;
  dispose(): void;
}

export interface PointNativeBridgeOptions {
  readonly platform: NodeJS.Platform;
  readonly helperBinaryPath?: string | null;
  readonly log?: {
    readonly info: (...args: unknown[]) => void;
    readonly warn: (...args: unknown[]) => void;
  };
  readonly dipToPhysicalPoint?: (pt: { x: number; y: number }) => {
    x: number;
    y: number;
  };
  readonly physicalToDipRect?: (rect: NativePointRect) => NativePointRect;
  readonly idleTimeoutMs?: number;
  readonly hoverTimeoutMs?: number;
  readonly maxConsecutiveTimeouts?: number;
}

interface BridgeLogger {
  readonly info: (...args: unknown[]) => void;
  readonly warn: (...args: unknown[]) => void;
}

interface HelperSpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly bootstrapStdin?: string;
  readonly readyTimeoutMs: number;
  readonly failPermanentlyOnSpawnError: boolean;
}

interface PendingRpc {
  readonly resolve: (value: Record<string, unknown> | null) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface QueuedHoverRequest {
  readonly input: {
    readonly x: number;
    readonly y: number;
    readonly excludePids: readonly number[];
  };
  readonly resolve: (result: NativeHoverResult | null) => void;
}

const READY_PROTOCOL = "linger-cg-query-v1";
const DARWIN_READY_TIMEOUT_MS = 2_000;
const WIN32_POWERSHELL_READY_TIMEOUT_MS = 4_000;
const DARWIN_HOVER_TIMEOUT_MS = 300;
const WIN32_HOVER_TIMEOUT_MS = 550;
const LINUX_HOVER_TIMEOUT_MS = 300;
const DEFAULT_MAX_CONSECUTIVE_TIMEOUTS = 3;
const EXTRACT_CONTEXT_TIMEOUT_MS = 350;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const MAX_STDOUT_BUFFER_BYTES = 4 * 1024 * 1024;
const NODE_SCRIPT_EXTENSIONS = new Set([".mjs", ".cjs", ".js"]);

const SECURE_ROLES = new Set([
  "axsecuretextfield",
  "axsecuretextarea",
  "axpasswordfield",
  "password text",
  "password",
]);

const WINDOWS_UIA_PS_SCRIPT = String.raw`& {
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$src = @'
using System;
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
}
'@
Add-Type -TypeDefinition $src -ReferencedAssemblies WindowsBase,UIAutomationClient,UIAutomationTypes
[LingerPointUIA]::InitDpi()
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

`;

const LINUX_ATSPI_PYTHON_SCRIPT = String.raw`
import json, sys, time
try:
    import pyatspi
except Exception:
    sys.exit(1)

cache = {}
order = []
seq = 0

def is_secure(acc):
    try:
        role = (acc.getRoleName() or "").lower()
    except Exception:
        return True
    return role in ("password text", "password") or "password" in role

def get_bounds(acc):
    try:
        c = acc.queryComponent()
        ext = c.getExtents(pyatspi.DESKTOP_COORDS)
        return {"x": float(ext.x), "y": float(ext.y), "width": float(ext.width), "height": float(ext.height)}
    except Exception:
        return {"x": 0.0, "y": 0.0, "width": 0.0, "height": 0.0}

def get_text(acc, limit):
    try:
        t = acc.queryText()
        s = t.getText(0, min(t.characterCount, limit + 1)) or ""
        return (s[:limit], len(s) > limit)
    except Exception:
        return ("", False)

def get_selected(acc, limit):
    try:
        t = acc.queryText()
        if t.getNSelections() > 0:
            a, b = t.getSelection(0)
            s = t.getText(a, min(b, a + limit + 1)) or ""
            return (s[:limit], len(s) > limit)
    except Exception:
        pass
    return ("", False)

def find_at(x, y, exclude_pids):
    desktop = pyatspi.Registry.getDesktop(0)
    for app in desktop:
        if app is None:
            continue
        try:
            pid = app.get_process_id()
            if pid in exclude_pids:
                continue
        except Exception:
            pid = 0
        for frame in app:
            if frame is None:
                continue
            try:
                st = frame.getState()
                if not (st.contains(pyatspi.STATE_SHOWING) and st.contains(pyatspi.STATE_VISIBLE)):
                    continue
                hit = frame.queryComponent().getAccessibleAtPoint(int(x), int(y), pyatspi.DESKTOP_COORDS)
                if hit is None:
                    continue
                cur = hit
                for _ in range(16):
                    nxt = None
                    try:
                        nxt = cur.queryComponent().getAccessibleAtPoint(int(x), int(y), pyatspi.DESKTOP_COORDS)
                    except Exception:
                        nxt = None
                    if nxt is None or nxt == cur:
                        break
                    cur = nxt
                chain = []
                node = cur
                while node is not None and len(chain) < 16:
                    chain.append(node)
                    if node == frame:
                        break
                    node = node.parent
                return (app, frame, pid, chain)
            except Exception:
                continue
    return None

def store_entry(app, frame, pid, chain):
    global seq
    seq += 1
    tok = f"pt_{seq}"
    entry = {"token": tok, "app": app, "frame": frame, "pid": pid, "chain": chain, "depth": 0}
    cache[tok] = entry
    order.append(tok)
    while len(order) > 8:
        cache.pop(order.pop(0), None)
    return entry

def lookup_entry(tok):
    e = cache.get(tok)
    if e is not None:
        order.remove(tok)
        order.append(tok)
    return e

def chain_secure(chain):
    return any(is_secure(n) for n in chain)

def hover_payload(rid, e):
    idx = max(0, min(len(e["chain"]) - 1, e["depth"]))
    el = e["chain"][idx]
    sec = chain_secure(e["chain"])
    val = "" if sec else get_text(el, 240)[0]
    return {
        "id": rid, "ok": True, "found": True, "kind": "ax_element", "token": e["token"],
        "pid": e["pid"], "app_name": getattr(e["app"], "name", "") or "",
        "window_title": getattr(e["frame"], "name", "") or "",
        "role": el.getRoleName() or "", "title": getattr(el, "name", "") or "",
        "description": getattr(el, "description", "") or "", "value_preview": val,
        "is_secure": sec, "bounds": get_bounds(el), "depth_index": idx,
        "max_depth_index": max(0, len(e["chain"]) - 1),
    }

sys.stdout.write(json.dumps({"ready": "linger-cg-query-v1"}) + "\n")
sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
        rid = req.get("id")
        op = req.get("op", "")
        ex = set(req.get("exclude_pids") or [])
        if op == "point_element_at":
            hit = find_at(req.get("x", 0), req.get("y", 0), ex)
            if hit is None:
                out = {"id": rid, "ok": True, "found": False}
            else:
                out = hover_payload(rid, store_entry(*hit))
        elif op == "point_adjust_depth":
            e = lookup_entry(req.get("token", ""))
            if e is None:
                out = {"id": rid, "ok": True, "found": False}
            else:
                e["depth"] = max(0, min(len(e["chain"]) - 1, e["depth"] + int(req.get("delta", 0))))
                out = hover_payload(rid, e)
        elif op == "point_extract_context":
            deadline = time.monotonic() + 0.18
            max_chars = max(64, min(32000, int(req.get("max_chars") or 3200)))
            max_sibs = max(0, min(64, int(req.get("max_siblings") if req.get("max_siblings") is not None else 12)))
            e = lookup_entry(req.get("token") or "")
            if e is None:
                hit = find_at(req.get("x", 0), req.get("y", 0), ex)
                e = store_entry(*hit) if hit is not None else None
            if e is None:
                out = {"id": rid, "ok": True, "found": False}
            else:
                idx = max(0, min(len(e["chain"]) - 1, e["depth"]))
                el = e["chain"][idx]
                sec = chain_secure(e["chain"])
                val, vt = ("", False) if sec else get_text(el, max_chars)
                sel, st = ("", False) if sec else get_selected(el, max_chars)
                trunc = vt or st
                surrounding = []
                rem = max(0, max_chars - len(val))
                if not sec and max_sibs > 0:
                    containers = []
                    if idx + 1 < len(e["chain"]):
                        containers.append((e["chain"][idx + 1], None))
                    if idx + 2 < len(e["chain"]):
                        containers.append((e["chain"][idx + 2], e["chain"][idx + 1]))
                    for cont, skip_node in containers:
                        if time.monotonic() >= deadline:
                            trunc = True
                            break
                        for child in cont:
                            if time.monotonic() >= deadline:
                                trunc = True
                                break
                            if child is None or child == el or (skip_node is not None and child == skip_node):
                                continue
                            if is_secure(child):
                                continue
                            if len(surrounding) >= max_sibs or rem <= 0:
                                trunc = True
                                break
                            cap = min(320, rem)
                            cval, ct = get_text(child, cap)
                            cname = (getattr(child, "name", "") or "").strip()
                            txt = (cname if cname else cval.strip())[:cap]
                            if txt:
                                if ct or len(cname) > cap:
                                    trunc = True
                                surrounding.append({"role": child.getRoleName() or "", "text": txt})
                                rem = max(0, rem - len(txt))
                out = {
                    "id": rid, "ok": True, "found": True, "kind": "ax_element", "pid": e["pid"],
                    "app_name": getattr(e["app"], "name", "") or "",
                    "window_title": getattr(e["frame"], "name", "") or "",
                    "browser_url": "", "role": el.getRoleName() or "", "subrole": "",
                    "role_description": "", "title": getattr(el, "name", "") or "",
                    "description": getattr(el, "description", "") or "", "value": val,
                    "selected_text": sel, "is_secure": sec, "bounds": get_bounds(el),
                    "surrounding": surrounding, "truncated": trunc,
                }
        else:
            out = {"id": rid, "ok": False, "error": "unsupported_op"}
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()
    except Exception:
        sys.stdout.write(json.dumps({"id": None, "ok": True, "found": False}) + "\n")
        sys.stdout.flush()
`;

function isWaylandSession(env: NodeJS.ProcessEnv): boolean {
  const sessionType = env.XDG_SESSION_TYPE?.trim().toLowerCase();
  if (sessionType === "wayland") return true;
  if (sessionType === "x11") return false;
  return Boolean(env.WAYLAND_DISPLAY) && !env.DISPLAY;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? value : undefined;
}

function readFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function readOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function isSecureMetadata(raw: Record<string, unknown>): boolean {
  if (raw.is_secure === true || raw.isSecure === true) {
    return true;
  }
  const role = (readOptionalString(raw.role) ?? "").trim().toLowerCase();
  const subrole = (readOptionalString(raw.subrole) ?? "").trim().toLowerCase();
  if (SECURE_ROLES.has(role) || SECURE_ROLES.has(subrole)) {
    return true;
  }
  if (
    subrole.includes("secure") ||
    subrole.includes("password") ||
    role.includes("secure") ||
    role.includes("password")
  ) {
    return true;
  }
  const appName = readOptionalString(raw.app_name);
  const bundleId = readOptionalNonEmptyString(raw.bundle_id);
  const windowTitle = readOptionalNonEmptyString(raw.window_title);
  return isSensitivePrivacyTarget({
    ...(appName !== undefined ? { appName } : {}),
    ...(bundleId !== undefined ? { bundleId } : {}),
    ...(windowTitle !== undefined ? { windowTitle } : {}),
  });
}

function parseRect(
  raw: unknown,
  convert?: (rect: NativePointRect) => NativePointRect,
): NativePointRect {
  const rec =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const base: NativePointRect = {
    x: readFiniteNumber(rec.x, 0),
    y: readFiniteNumber(rec.y, 0),
    width: Math.max(0, readFiniteNumber(rec.width, 0)),
    height: Math.max(0, readFiniteNumber(rec.height, 0)),
  };
  if (!convert) return base;
  const mapped = convert(base);
  return {
    x: readFiniteNumber(mapped.x, base.x),
    y: readFiniteNumber(mapped.y, base.y),
    width: Math.max(0, readFiniteNumber(mapped.width, base.width)),
    height: Math.max(0, readFiniteNumber(mapped.height, base.height)),
  };
}

function parseHoverResult(
  raw: Record<string, unknown>,
  physicalToDipRect?: (rect: NativePointRect) => NativePointRect,
): NativeHoverResult | null {
  if (raw.found !== true) return null;
  const isSecure = isSecureMetadata(raw);
  const kind: "ax_element" | "window_fallback" =
    raw.kind === "ax_element" ? "ax_element" : "window_fallback";
  const depthIndex = Math.max(
    0,
    Math.trunc(readFiniteNumber(raw.depth_index, 0)),
  );
  const maxDepthIndex = Math.max(
    depthIndex,
    Math.trunc(readFiniteNumber(raw.max_depth_index, 0)),
  );
  return {
    found: true,
    kind,
    token: readOptionalNonEmptyString(raw.token),
    pid: readOptionalFiniteNumber(raw.pid),
    windowId: readOptionalFiniteNumber(raw.window_id),
    appName: readOptionalString(raw.app_name) ?? "",
    bundleId: readOptionalNonEmptyString(raw.bundle_id),
    appPath: readOptionalNonEmptyString(raw.app_path),
    windowTitle: readOptionalNonEmptyString(raw.window_title),
    role: readOptionalNonEmptyString(raw.role),
    subrole: readOptionalNonEmptyString(raw.subrole),
    roleDescription: readOptionalNonEmptyString(raw.role_description),
    title: readOptionalNonEmptyString(raw.title),
    description: readOptionalNonEmptyString(raw.description),
    valuePreview: isSecure ? "" : readOptionalString(raw.value_preview),
    isSecure,
    bounds: parseRect(raw.bounds, physicalToDipRect),
    depthIndex,
    maxDepthIndex,
    browserUrl: readOptionalNonEmptyString(raw.browser_url),
  };
}

function parseExtractedContext(
  raw: Record<string, unknown>,
  physicalToDipRect?: (rect: NativePointRect) => NativePointRect,
): NativeExtractedContext | null {
  if (raw.found !== true) return null;
  const isSecure = isSecureMetadata(raw);
  const kind: "ax_element" | "window_fallback" =
    raw.kind === "ax_element" ? "ax_element" : "window_fallback";
  const rawSurrounding =
    !isSecure && Array.isArray(raw.surrounding) ? raw.surrounding : [];
  const surrounding: NativeSurroundingItem[] = [];
  for (const item of rawSurrounding) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (isSecureMetadata(rec)) continue;
    const text = readOptionalString(rec.text);
    if (!text) continue;
    const role = readOptionalNonEmptyString(rec.role);
    surrounding.push(role !== undefined ? { role, text } : { text });
  }
  return {
    found: true,
    kind,
    pid: readOptionalFiniteNumber(raw.pid),
    windowId: readOptionalFiniteNumber(raw.window_id),
    appName: readOptionalString(raw.app_name) ?? "",
    bundleId: readOptionalNonEmptyString(raw.bundle_id),
    appPath: readOptionalNonEmptyString(raw.app_path),
    windowTitle: readOptionalNonEmptyString(raw.window_title),
    browserUrl: readOptionalNonEmptyString(raw.browser_url),
    role: readOptionalNonEmptyString(raw.role),
    subrole: readOptionalNonEmptyString(raw.subrole),
    roleDescription: readOptionalNonEmptyString(raw.role_description),
    title: readOptionalNonEmptyString(raw.title),
    description: readOptionalNonEmptyString(raw.description),
    value: isSecure ? "" : readOptionalString(raw.value),
    selectedText: isSecure ? "" : readOptionalString(raw.selected_text),
    isSecure,
    bounds: parseRect(raw.bounds, physicalToDipRect),
    surrounding,
    truncated: raw.truncated === true,
  };
}

function spawnSpecForBinary(
  binaryPath: string,
  readyTimeoutMs: number,
): HelperSpawnSpec {
  const ext = path.extname(binaryPath).toLowerCase();
  if (NODE_SCRIPT_EXTENSIONS.has(ext)) {
    return {
      command: process.execPath,
      args: [binaryPath, "--query-daemon"],
      readyTimeoutMs,
      failPermanentlyOnSpawnError: true,
    };
  }
  return {
    command: binaryPath,
    args: ["--query-daemon"],
    readyTimeoutMs,
    failPermanentlyOnSpawnError: true,
  };
}

function resolveSpawnSpec(
  options: PointNativeBridgeOptions,
): HelperSpawnSpec | null {
  const helperPath = options.helperBinaryPath?.trim() ?? "";
  if (options.platform === "darwin") {
    if (!helperPath || !existsSync(helperPath)) {
      return null;
    }
    return spawnSpecForBinary(helperPath, DARWIN_READY_TIMEOUT_MS);
  }
  if (options.platform === "win32") {
    if (helperPath && existsSync(helperPath)) {
      return spawnSpecForBinary(helperPath, DARWIN_READY_TIMEOUT_MS);
    }
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-STA", "-Command", "-"],
      bootstrapStdin: WINDOWS_UIA_PS_SCRIPT,
      readyTimeoutMs: WIN32_POWERSHELL_READY_TIMEOUT_MS,
      failPermanentlyOnSpawnError: true,
    };
  }
  if (options.platform === "linux") {
    if (isWaylandSession(process.env)) {
      return null;
    }
    if (helperPath && existsSync(helperPath)) {
      return spawnSpecForBinary(helperPath, DARWIN_READY_TIMEOUT_MS);
    }
    return {
      command: "python3",
      args: ["-u", "-c", LINUX_ATSPI_PYTHON_SCRIPT],
      readyTimeoutMs: DARWIN_READY_TIMEOUT_MS,
      failPermanentlyOnSpawnError: true,
    };
  }
  return null;
}

class JsonLinePointBridge implements PointNativeBridge {
  private readonly spec: HelperSpawnSpec;
  private readonly log?: BridgeLogger;
  private readonly dipToPhysicalPoint?: (pt: { x: number; y: number }) => {
    x: number;
    y: number;
  };
  private readonly physicalToDipRect?: (
    rect: NativePointRect,
  ) => NativePointRect;
  private readonly idleTimeoutMs: number;
  private readonly hoverTimeoutMs: number;
  private readonly maxConsecutiveTimeouts: number;

  private child: ChildProcessWithoutNullStreams | null = null;
  private ready = false;
  private startPromise: Promise<boolean> | null = null;
  private stdoutBuffer = "";
  private nextRequestSeq = 0;
  private consecutiveTimeouts = 0;
  private readonly pending = new Map<string, PendingRpc>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private disabled = false;

  private hoverInFlight = false;
  private queuedHover: QueuedHoverRequest | null = null;

  constructor(
    spec: HelperSpawnSpec,
    options: {
      readonly log?: BridgeLogger;
      readonly dipToPhysicalPoint?: (pt: { x: number; y: number }) => {
        x: number;
        y: number;
      };
      readonly physicalToDipRect?: (rect: NativePointRect) => NativePointRect;
      readonly idleTimeoutMs: number;
      readonly hoverTimeoutMs: number;
      readonly maxConsecutiveTimeouts: number;
    },
  ) {
    this.spec = spec;
    this.log = options.log;
    this.dipToPhysicalPoint = options.dipToPhysicalPoint;
    this.physicalToDipRect = options.physicalToDipRect;
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.hoverTimeoutMs = options.hoverTimeoutMs;
    this.maxConsecutiveTimeouts = options.maxConsecutiveTimeouts;
  }

  async warmup(): Promise<void> {
    if (this.disposed || this.disabled) return;
    await this.ensureReady();
  }

  hoverAt(input: {
    x: number;
    y: number;
    excludePids: readonly number[];
  }): Promise<NativeHoverResult | null> {
    if (
      this.disposed ||
      this.disabled ||
      !Number.isFinite(input.x) ||
      !Number.isFinite(input.y)
    ) {
      return Promise.resolve(null);
    }
    return new Promise<NativeHoverResult | null>((resolve) => {
      if (this.hoverInFlight) {
        if (this.queuedHover) {
          this.queuedHover.resolve(null);
        }
        this.queuedHover = { input, resolve };
        return;
      }
      this.hoverInFlight = true;
      void this.runHoverLoop({ input, resolve });
    });
  }

  async adjustDepth(input: {
    token: string;
    delta: -1 | 1;
  }): Promise<NativeHoverResult | null> {
    if (this.disposed || this.disabled || !input.token) {
      return null;
    }
    const raw = await this.sendRequest(
      {
        op: "point_adjust_depth",
        token: input.token,
        delta: input.delta,
      },
      this.hoverTimeoutMs,
    );
    return raw ? parseHoverResult(raw, this.physicalToDipRect) : null;
  }

  async extractContext(input: {
    token?: string;
    x: number;
    y: number;
    excludePids: readonly number[];
    maxChars?: number;
    maxSiblings?: number;
  }): Promise<NativeExtractedContext | null> {
    if (
      this.disposed ||
      this.disabled ||
      !Number.isFinite(input.x) ||
      !Number.isFinite(input.y)
    ) {
      return null;
    }
    const pt = this.toPhysicalPoint(input.x, input.y);
    const payload: Record<string, unknown> = {
      op: "point_extract_context",
      x: pt.x,
      y: pt.y,
      exclude_pids: input.excludePids,
    };
    if (input.token) {
      payload.token = input.token;
    }
    if (typeof input.maxChars === "number" && Number.isFinite(input.maxChars)) {
      payload.max_chars = input.maxChars;
    }
    if (
      typeof input.maxSiblings === "number" &&
      Number.isFinite(input.maxSiblings)
    ) {
      payload.max_siblings = input.maxSiblings;
    }
    const raw = await this.sendRequest(payload, EXTRACT_CONTEXT_TIMEOUT_MS);
    return raw ? parseExtractedContext(raw, this.physicalToDipRect) : null;
  }

  dispose(): void {
    this.disposed = true;
    this.clearIdleTimer();
    this.dropQueuedHover();
    this.teardownChild(true);
  }

  private toPhysicalPoint(x: number, y: number): { x: number; y: number } {
    if (!this.dipToPhysicalPoint) return { x, y };
    const converted = this.dipToPhysicalPoint({ x, y });
    return {
      x: readFiniteNumber(converted.x, x),
      y: readFiniteNumber(converted.y, y),
    };
  }

  private async runHoverLoop(first: QueuedHoverRequest): Promise<void> {
    let current: QueuedHoverRequest | null = first;
    try {
      while (current) {
        if (this.disposed || this.disabled) {
          current.resolve(null);
          break;
        }
        const started = await this.ensureReady();
        if (!started || this.disposed || this.disabled) {
          current.resolve(null);
          break;
        }
        if (this.queuedHover) {
          current.resolve(null);
          current = this.queuedHover;
          this.queuedHover = null;
          continue;
        }
        const pt = this.toPhysicalPoint(current.input.x, current.input.y);
        const raw = await this.sendRequest(
          {
            op: "point_element_at",
            x: pt.x,
            y: pt.y,
            exclude_pids: current.input.excludePids,
          },
          this.hoverTimeoutMs,
        );
        const parsed = raw
          ? parseHoverResult(raw, this.physicalToDipRect)
          : null;
        current.resolve(parsed);
        current = this.queuedHover;
        this.queuedHover = null;
      }
    } finally {
      this.hoverInFlight = false;
      this.dropQueuedHover();
      this.scheduleIdleShutdown();
    }
  }

  private dropQueuedHover(): void {
    if (!this.queuedHover) return;
    const dropped = this.queuedHover;
    this.queuedHover = null;
    dropped.resolve(null);
  }

  private async ensureReady(): Promise<boolean> {
    if (this.disposed || this.disabled) return false;
    if (this.child && this.ready) {
      this.scheduleIdleShutdown();
      return true;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.spawnHelper().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private spawnHelper(): Promise<boolean> {
    if (this.disposed || this.disabled) return Promise.resolve(false);
    this.clearIdleTimer();

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean, disableSession = false): void => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        if (disableSession) {
          this.disabled = true;
          this.dropQueuedHover();
        }
        if (!ok) {
          this.teardownChild(true);
        } else {
          this.ready = true;
          this.scheduleIdleShutdown();
        }
        resolve(ok);
      };

      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.spec.command, [...this.spec.args], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        this.log?.warn("point-chat native helper spawn failed", {
          command: this.spec.command,
          error: err instanceof Error ? err.message : String(err),
        });
        finish(false, this.spec.failPermanentlyOnSpawnError);
        return;
      }

      this.child = child;
      this.ready = false;
      this.consecutiveTimeouts = 0;
      this.stdoutBuffer = "";

      const readyTimer = setTimeout(() => {
        this.log?.warn("point-chat native helper ready banner timed out", {
          command: this.spec.command,
          timeoutMs: this.spec.readyTimeoutMs,
        });
        finish(false);
      }, this.spec.readyTimeoutMs);
      readyTimer.unref();

      child.stdin.on("error", () => {
        // Ignore broken pipe errors when the helper exits concurrently.
      });
      child.stdout.on("error", () => {
        // Handled by close/exit cleanup.
      });
      child.stderr.on("error", () => {
        // Handled by close/exit cleanup.
      });
      child.stderr.on("data", () => {
        // Drain stderr continuously so the child process can never block on pipe backpressure.
      });

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (this.child !== child) return;
        this.handleStdoutChunk(chunk, (bannerOk) => finish(bannerOk));
      });

      child.on("error", (err: NodeJS.ErrnoException) => {
        if (this.child !== child && settled) return;
        this.log?.warn("point-chat native helper process error", {
          command: this.spec.command,
          code: err.code,
          error: err.message,
        });
        const permanent =
          this.spec.failPermanentlyOnSpawnError &&
          (err.code === "ENOENT" || err.code === "EACCES");
        if (!settled) {
          finish(false, permanent);
        } else {
          this.handleChildExit(child);
        }
      });

      child.on("exit", (code) => {
        if (!settled) {
          const disableOnEarlyExit =
            code !== null && code !== 0 && this.spec.command === "python3";
          finish(false, disableOnEarlyExit);
          return;
        }
        this.handleChildExit(child);
      });

      if (this.spec.bootstrapStdin) {
        try {
          child.stdin.write(this.spec.bootstrapStdin);
        } catch {
          finish(false);
        }
      }
    });
  }

  private handleStdoutChunk(
    chunk: string,
    onReadyResult: (ok: boolean) => void,
  ): void {
    this.stdoutBuffer += chunk;
    if (
      Buffer.byteLength(this.stdoutBuffer, "utf8") > MAX_STDOUT_BUFFER_BYTES
    ) {
      this.log?.warn("point-chat native helper stdout exceeded max line size");
      if (!this.ready) {
        onReadyResult(false);
      } else {
        this.teardownChild(true);
      }
      return;
    }

    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0 && !this.disposed && !this.disabled) {
      const rawLine = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (rawLine.length > 0) {
        this.handleLine(rawLine, onReadyResult);
      }
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string, onReadyResult: (ok: boolean) => void): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const msg = parsed as Record<string, unknown>;

    if (!this.ready) {
      if (msg.ready === READY_PROTOCOL) {
        onReadyResult(true);
      }
      return;
    }

    const rawId = msg.id;
    const idKey =
      typeof rawId === "string"
        ? rawId
        : typeof rawId === "number"
          ? String(rawId)
          : null;
    if (!idKey) return;

    const entry = this.pending.get(idKey);
    if (!entry) return;
    this.pending.delete(idKey);
    clearTimeout(entry.timer);
    this.consecutiveTimeouts = 0;

    if (msg.ok === false) {
      if (msg.error === "unsupported_op") {
        this.log?.warn(
          "point-chat native helper reported unsupported_op; disabling AX snapping for this session",
        );
        this.disabled = true;
        this.dropQueuedHover();
        entry.resolve(null);
        this.teardownChild(true);
        return;
      }
      entry.resolve(null);
      this.scheduleIdleShutdown();
      return;
    }

    const payload =
      msg.result && typeof msg.result === "object"
        ? (msg.result as Record<string, unknown>)
        : msg;
    entry.resolve(payload);
    this.scheduleIdleShutdown();
  }

  private async sendRequest(
    body: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | null> {
    if (this.disposed || this.disabled) return null;
    const started = await this.ensureReady();
    if (!started || !this.child || !this.ready) return null;

    const activeChild = this.child;
    this.clearIdleTimer();
    const id = `pt_req_${++this.nextRequestSeq}`;
    const line = `${JSON.stringify({ ...body, id })}\n`;

    return new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        this.consecutiveTimeouts += 1;
        this.log?.warn("point-chat native helper request timed out", {
          op: body.op,
          timeoutMs,
          consecutiveTimeouts: this.consecutiveTimeouts,
        });
        resolve(null);
        if (
          this.child === activeChild &&
          this.consecutiveTimeouts >= this.maxConsecutiveTimeouts
        ) {
          this.teardownChild(true);
        }
      }, timeoutMs);
      timer.unref();

      this.pending.set(id, { resolve, timer });
      try {
        activeChild.stdin.write(line, "utf8");
      } catch {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          resolve(null);
        }
        if (this.child === activeChild) {
          this.teardownChild(true);
        }
      }
    });
  }

  private handleChildExit(exited: ChildProcessWithoutNullStreams): void {
    if (this.child !== exited) return;
    this.child = null;
    this.ready = false;
    this.consecutiveTimeouts = 0;
    this.stdoutBuffer = "";
    this.clearIdleTimer();
    this.failAllPending();
  }

  private failAllPending(): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
  }

  private teardownChild(forceKill: boolean): void {
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.ready = false;
    this.consecutiveTimeouts = 0;
    this.stdoutBuffer = "";
    this.failAllPending();
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    if (forceKill && child.exitCode === null && !child.killed) {
      try {
        child.kill();
      } catch {
        // Process already exited.
      }
    }
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (
      this.disposed ||
      !this.child ||
      !this.ready ||
      this.pending.size > 0 ||
      this.hoverInFlight
    ) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size > 0 || this.hoverInFlight) return;
      this.log?.info("point-chat native helper idle shutdown");
      this.teardownChild(true);
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }
}

const NOOP_BRIDGE: PointNativeBridge = {
  warmup: () => Promise.resolve(),
  hoverAt: () => Promise.resolve(null),
  adjustDepth: () => Promise.resolve(null),
  extractContext: () => Promise.resolve(null),
  dispose: () => {},
};

export function createPointNativeBridge(
  options: PointNativeBridgeOptions,
): PointNativeBridge {
  const spec = resolveSpawnSpec(options);
  if (!spec) {
    return NOOP_BRIDGE;
  }
  const idleTimeoutMs =
    typeof options.idleTimeoutMs === "number" &&
    Number.isFinite(options.idleTimeoutMs)
      ? Math.max(10, Math.trunc(options.idleTimeoutMs))
      : DEFAULT_IDLE_TIMEOUT_MS;
  const defaultHoverTimeoutMs =
    options.platform === "win32"
      ? WIN32_HOVER_TIMEOUT_MS
      : options.platform === "linux"
        ? LINUX_HOVER_TIMEOUT_MS
        : DARWIN_HOVER_TIMEOUT_MS;
  const hoverTimeoutMs =
    typeof options.hoverTimeoutMs === "number" &&
    Number.isFinite(options.hoverTimeoutMs)
      ? Math.max(20, Math.trunc(options.hoverTimeoutMs))
      : defaultHoverTimeoutMs;
  const maxConsecutiveTimeouts =
    typeof options.maxConsecutiveTimeouts === "number" &&
    Number.isFinite(options.maxConsecutiveTimeouts)
      ? Math.max(1, Math.trunc(options.maxConsecutiveTimeouts))
      : DEFAULT_MAX_CONSECUTIVE_TIMEOUTS;
  const applyCoordTransforms =
    options.platform === "win32" || options.platform === "linux";
  return new JsonLinePointBridge(spec, {
    log: options.log,
    dipToPhysicalPoint: applyCoordTransforms
      ? options.dipToPhysicalPoint
      : undefined,
    physicalToDipRect: applyCoordTransforms
      ? options.physicalToDipRect
      : undefined,
    idleTimeoutMs,
    hoverTimeoutMs,
    maxConsecutiveTimeouts,
  });
}
