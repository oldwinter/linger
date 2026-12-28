import { execFile } from "node:child_process";

import type { Rectangle } from "electron";

// The Point & Chat hit-test bridge targets a pointer, not keyboard focus.
// Use only geometry from the front application's top normal window. This
// requires neither Accessibility automation nor a screen capture.
const MAC_BOUNDS = `
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
const pid = $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
const info = $.CGWindowListCopyWindowInfo(
  $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0);
const windows = ObjC.deepUnwrap(ObjC.castRefToObject(info));
const front = windows.find(w => w.kCGWindowOwnerPID === pid &&
  w.kCGWindowLayer === 0 && w.kCGWindowAlpha > 0 &&
  w.kCGWindowBounds.Width > 0 && w.kCGWindowBounds.Height > 0);
const b = front && front.kCGWindowBounds;
b ? [b.X, b.Y, b.Width, b.Height].map(Math.round).join(',') : '';
`;

// UI Automation returns physical screen coordinates. Walk up from the
// focused control without accessing names, values or document content.
const WINDOWS_BOUNDS = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
$node = [System.Windows.Automation.AutomationElement]::FocusedElement
$root = [System.Windows.Automation.AutomationElement]::RootElement
$walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
for ($i = 0; $node -and $i -lt 64; $i++) {
  $parent = $walker.GetParent($node)
  if (!$parent) { break }
  if ($parent.Equals($root)) {
    $r = $node.Current.BoundingRectangle
    @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height) -join ','
    break
  }
  $node = $parent
}
`;

export function foregroundWindowBounds(
  platform: NodeJS.Platform,
): Promise<Rectangle | null> {
  // No portable external-window query is available on Wayland.
  if (platform !== "darwin" && platform !== "win32")
    return Promise.resolve(null);
  const mac = platform === "darwin";
  return new Promise((resolve) => {
    execFile(
      mac ? "/usr/bin/osascript" : "powershell.exe",
      mac
        ? ["-l", "JavaScript", "-e", MAC_BOUNDS]
        : ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_BOUNDS],
      {
        windowsHide: true,
        timeout: mac ? 350 : 800,
        killSignal: "SIGKILL",
        maxBuffer: 1024,
        encoding: "utf8",
      },
      (error, stdout) => {
        const text = stdout.trim();
        if (error || !/^-?\d+,-?\d+,\d+,\d+$/u.test(text)) return resolve(null);
        const [x, y, width, height] = text.split(",").map(Number) as [
          number,
          number,
          number,
          number,
        ];
        resolve(
          width > 0 &&
            height > 0 &&
            [x, y, width, height].every(Number.isSafeInteger)
            ? { x, y, width, height }
            : null,
        );
      },
    );
  });
}
