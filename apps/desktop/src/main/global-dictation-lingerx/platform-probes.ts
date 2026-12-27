// Platform focus/secure-input probes and safe OS text injection adapters for
// Global Dictation (Anarlog Wave 2 PR-W2-B2).
// - Guard 3 (Fail-Closed): Detects password / secure input fields across macOS
//   (IsSecureEventInputEnabled + AXSecureTextField), Windows (UI Automation
//   IsPassword), and Linux (AT-SPI password role / honest capability check).
//   Any secure detection OR ambiguous probe error fails closed so keystrokes
//   and paste events are NEVER sent into password fields.
// - Security hygiene: Never passes dictated text in CLI arguments (`argv`);
//   all child spawns pass explicit `windowsHide: true`.

import { execFile } from "node:child_process";

import type { GlobalDictationClipboard } from "./memory-buffer.js";

const PROBE_TIMEOUT_MS = 1_500;
const INJECT_TIMEOUT_MS = 2_500;

export type GlobalDictationFocusStatus =
  | "editable"
  | "secure_field"
  | "not_editable"
  | "no_focus"
  | "permission_denied"
  | "probe_error";

export interface GlobalDictationFocusProbeResult {
  readonly status: GlobalDictationFocusStatus;
  readonly isSecureInput: boolean;
  readonly appName?: string;
  readonly role?: string;
  readonly detail?: string;
}

export interface GlobalDictationPlatformProbe {
  readonly platform: NodeJS.Platform;
  readonly secureInputProbeSupported: boolean;
  readonly textInjectionSupported: boolean;
  probeFocusTarget(
    signal?: AbortSignal,
  ): Promise<GlobalDictationFocusProbeResult>;
}

export type GlobalDictationInjectFailureReason =
  | "secure_text_field"
  | "accessibility_permission_missing"
  | "focus_lost"
  | "no_editable_target"
  | "injection_failed";

export type GlobalDictationInjectResult =
  | {
      readonly ok: true;
      readonly method: "paste_restore" | "accessibility_insert";
    }
  | {
      readonly ok: false;
      readonly reason: GlobalDictationInjectFailureReason;
      readonly message: string;
    };

export interface GlobalDictationTextInjector {
  injectText(
    text: string,
    options?: {
      readonly targetAppName?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<GlobalDictationInjectResult>;
}

const MAC_SECURE_ROLES = new Set([
  "axsecuretextfield",
  "axpasswordfield",
  "axpassword",
]);

const MAC_EDITABLE_ROLES = new Set([
  "axtextfield",
  "axtextarea",
  "axsearchfield",
  "axcombobox",
  "axwebarea",
]);

const LINUX_SECURE_ROLES = new Set([
  "password-text",
  "role_password_text",
  "password",
]);

const LINUX_EDITABLE_ROLES = new Set([
  "text",
  "entry",
  "terminal",
  "document-web",
  "paragraph",
  "combo-box",
]);

function runHiddenExecFile(
  file: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
        ...(signal ? { signal } : {}),
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(error.message || "Platform command failed"));
          return;
        }
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

/**
 * Pure parser for macOS secure-input & focused AX role JSON output.
 * Fails closed (`isSecureInput: true`, `status: "probe_error"`) on any
 * malformed, ambiguous, or missing secure-input response.
 */
export function parseMacFocusProbeOutput(
  rawStdout: string,
): GlobalDictationFocusProbeResult {
  let parsed: Record<string, unknown>;
  try {
    const candidate: unknown = JSON.parse(rawStdout.trim());
    if (
      !candidate ||
      typeof candidate !== "object" ||
      Array.isArray(candidate)
    ) {
      return {
        status: "probe_error",
        isSecureInput: true,
        detail: "Unexpected macOS focus probe payload.",
      };
    }
    parsed = candidate as Record<string, unknown>;
  } catch {
    return {
      status: "probe_error",
      isSecureInput: true,
      detail: "Failed to parse macOS focus probe output.",
    };
  }

  if (parsed.secureEventInput === true) {
    return {
      status: "secure_field",
      isSecureInput: true,
      ...(typeof parsed.appName === "string"
        ? { appName: parsed.appName }
        : {}),
      role: "IsSecureEventInputEnabled",
      detail: "macOS Secure Event Input is active.",
    };
  }

  if (parsed.permissionDenied === true) {
    return {
      status: "permission_denied",
      isSecureInput: false,
      detail: "macOS Accessibility permission is required.",
    };
  }

  if (parsed.secureEventInput !== false) {
    // Ambiguous probe result: fail closed rather than risking password typing.
    return {
      status: "probe_error",
      isSecureInput: true,
      detail: "Ambiguous macOS Secure Event Input state.",
    };
  }

  const role = typeof parsed.role === "string" ? parsed.role.trim() : "";
  const subrole =
    typeof parsed.subrole === "string" ? parsed.subrole.trim() : "";
  const appName =
    typeof parsed.appName === "string" && parsed.appName.trim()
      ? parsed.appName.trim()
      : undefined;

  if (
    MAC_SECURE_ROLES.has(role.toLowerCase()) ||
    MAC_SECURE_ROLES.has(subrole.toLowerCase())
  ) {
    return {
      status: "secure_field",
      isSecureInput: true,
      ...(appName ? { appName } : {}),
      role: role || subrole,
      detail: "Focused macOS element is a secure password field.",
    };
  }

  if (parsed.hasFocus === false) {
    return {
      status: "no_focus",
      isSecureInput: false,
      ...(appName ? { appName } : {}),
      detail: "No focused target application.",
    };
  }

  const editable =
    parsed.editable === true || MAC_EDITABLE_ROLES.has(role.toLowerCase());
  if (!editable) {
    return {
      status: "not_editable",
      isSecureInput: false,
      ...(appName ? { appName } : {}),
      ...(role ? { role } : {}),
      detail: "Focused element does not accept text input.",
    };
  }

  return {
    status: "editable",
    isSecureInput: false,
    ...(appName ? { appName } : {}),
    ...(role ? { role } : {}),
  };
}

/**
 * Pure parser for Windows UI Automation focused-element JSON output.
 * Fails closed on `isPassword === true` OR any ambiguous/corrupt payload.
 */
export function parseWindowsFocusProbeOutput(
  rawStdout: string,
): GlobalDictationFocusProbeResult {
  let parsed: Record<string, unknown>;
  try {
    const candidate: unknown = JSON.parse(rawStdout.trim());
    if (
      !candidate ||
      typeof candidate !== "object" ||
      Array.isArray(candidate)
    ) {
      return {
        status: "probe_error",
        isSecureInput: true,
        detail: "Unexpected Windows UIA probe payload.",
      };
    }
    parsed = candidate as Record<string, unknown>;
  } catch {
    return {
      status: "probe_error",
      isSecureInput: true,
      detail: "Failed to parse Windows UIA focus probe output.",
    };
  }

  const appName =
    typeof parsed.appName === "string" && parsed.appName.trim()
      ? parsed.appName.trim()
      : undefined;
  const role =
    typeof parsed.controlType === "string" && parsed.controlType.trim()
      ? parsed.controlType.trim()
      : undefined;

  if (parsed.isPassword === true) {
    return {
      status: "secure_field",
      isSecureInput: true,
      ...(appName ? { appName } : {}),
      ...(role ? { role } : {}),
      detail: "Focused Windows control is a password field.",
    };
  }

  if (parsed.hasFocus === false) {
    return {
      status: "no_focus",
      isSecureInput: false,
      detail: "No focused Windows control.",
    };
  }

  if (parsed.isPassword !== false) {
    return {
      status: "probe_error",
      isSecureInput: true,
      detail: "Ambiguous Windows UIA password-field state.",
    };
  }

  if (parsed.editable !== true) {
    return {
      status: "not_editable",
      isSecureInput: false,
      ...(appName ? { appName } : {}),
      ...(role ? { role } : {}),
      detail: "Focused Windows element is not editable.",
    };
  }

  return {
    status: "editable",
    isSecureInput: false,
    ...(appName ? { appName } : {}),
    ...(role ? { role } : {}),
  };
}

/**
 * Pure parser for Linux AT-SPI focused-element JSON output.
 * Fails closed on password roles or ambiguous responses.
 */
export function parseLinuxFocusProbeOutput(
  rawStdout: string,
): GlobalDictationFocusProbeResult {
  let parsed: Record<string, unknown>;
  try {
    const candidate: unknown = JSON.parse(rawStdout.trim());
    if (
      !candidate ||
      typeof candidate !== "object" ||
      Array.isArray(candidate)
    ) {
      return {
        status: "probe_error",
        isSecureInput: true,
        detail: "Unexpected Linux focus probe payload.",
      };
    }
    parsed = candidate as Record<string, unknown>;
  } catch {
    return {
      status: "probe_error",
      isSecureInput: true,
      detail: "Failed to parse Linux focus probe output.",
    };
  }

  const role =
    typeof parsed.role === "string" ? parsed.role.trim().toLowerCase() : "";
  const appName =
    typeof parsed.appName === "string" && parsed.appName.trim()
      ? parsed.appName.trim()
      : undefined;

  if (parsed.isPassword === true || LINUX_SECURE_ROLES.has(role)) {
    return {
      status: "secure_field",
      isSecureInput: true,
      ...(appName ? { appName } : {}),
      ...(role ? { role } : {}),
      detail: "Focused Linux accessibility element is a password field.",
    };
  }

  if (parsed.hasFocus === false) {
    return {
      status: "no_focus",
      isSecureInput: false,
      detail: "No focused Linux window.",
    };
  }

  if (parsed.isPassword !== false) {
    return {
      status: "probe_error",
      isSecureInput: true,
      detail: "Ambiguous Linux accessibility password-field state.",
    };
  }

  const editable = parsed.editable === true || LINUX_EDITABLE_ROLES.has(role);
  if (!editable) {
    return {
      status: "not_editable",
      isSecureInput: false,
      ...(appName ? { appName } : {}),
      ...(role ? { role } : {}),
      detail: "Focused Linux element does not advertise editable text input.",
    };
  }

  return {
    status: "editable",
    isSecureInput: false,
    ...(appName ? { appName } : {}),
    ...(role ? { role } : {}),
  };
}

const MAC_PROBE_JXA = `
ObjC.import('Carbon');
ObjC.import('AppKit');
const secure = Boolean($.IsSecureEventInputEnabled());
const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
const appName = front ? ObjC.unwrap(front.localizedName) : '';
if (secure) {
  JSON.stringify({ secureEventInput: true, appName, hasFocus: Boolean(appName), editable: false });
} else {
  let role = '';
  let subrole = '';
  let editable = false;
  let hasFocus = Boolean(appName);
  let permissionDenied = false;
  try {
    const se = Application('System Events');
    const procs = se.applicationProcesses.whose({ frontmost: true })();
    if (procs.length > 0) {
      const ui = procs[0].attributes.byName('AXFocusedUIElement').value();
      if (ui) {
        try { role = String(ui.role() || ''); } catch (e) {}
        try { subrole = String(ui.subrole() || ''); } catch (e) {}
        const lowerRole = role.toLowerCase();
        const lowerSubrole = subrole.toLowerCase();
        if (lowerRole === 'axsecuretextfield' || lowerSubrole === 'axsecuretextfield') {
          editable = false;
        } else if (
          lowerRole === 'axtextfield' ||
          lowerRole === 'axtextarea' ||
          lowerRole === 'axsearchfield' ||
          lowerRole === 'axcombobox' ||
          lowerRole === 'axwebarea'
        ) {
          editable = true;
        }
      } else {
        hasFocus = false;
      }
    } else {
      hasFocus = false;
    }
  } catch (err) {
    const msg = String(err || '');
    if (msg.indexOf('not allowed assistive access') !== -1 || msg.indexOf('-1719') !== -1 || msg.indexOf('-25211') !== -1) {
      permissionDenied = true;
    }
  }
  JSON.stringify({ secureEventInput: false, permissionDenied, hasFocus, appName, role, subrole, editable });
}
`.trim();

const WINDOWS_UIA_PROBE_PS = `
Add-Type -AssemblyName UIAutomationClient | Out-Null
try {
  $el = [System.Windows.Automation.AutomationElement]::FocusedElement
  if ($null -eq $el) {
    @{ hasFocus = $false; isPassword = $false; editable = $false } | ConvertTo-Json -Compress
    exit 0
  }
  $cur = $el.Current
  $isPassword = [bool]$cur.IsPassword
  $ctrlType = $cur.ControlType.ProgrammaticName
  $editable = $false
  if (-not $isPassword -and $cur.IsEnabled) {
    $valPat = $null
    $txtPat = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valPat)) {
      $editable = -not [bool]$valPat.Current.IsReadOnly
    } elseif ($el.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$txtPat)) {
      $editable = $ctrlType -like '*Edit*' -or $ctrlType -like '*Document*'
    }
  }
  @{
    hasFocus = $true
    isPassword = $isPassword
    editable = $editable
    controlType = $ctrlType
    appName = $cur.Name
  } | ConvertTo-Json -Compress
} catch {
  @{ hasFocus = $true; isPassword = $true; editable = $false; error = 'probe_failed' } | ConvertTo-Json -Compress
}
`.trim();

export function createDefaultPlatformProbe(
  platform: NodeJS.Platform = process.platform,
): GlobalDictationPlatformProbe {
  if (platform === "darwin") {
    return {
      platform,
      secureInputProbeSupported: true,
      textInjectionSupported: true,
      async probeFocusTarget(signal) {
        try {
          const { stdout } = await runHiddenExecFile(
            "/usr/bin/osascript",
            ["-l", "JavaScript", "-e", MAC_PROBE_JXA],
            PROBE_TIMEOUT_MS,
            signal,
          );
          return parseMacFocusProbeOutput(stdout);
        } catch {
          return {
            status: "probe_error",
            isSecureInput: true,
            detail: "macOS secure input check failed closed.",
          };
        }
      },
    };
  }

  if (platform === "win32") {
    return {
      platform,
      secureInputProbeSupported: true,
      textInjectionSupported: true,
      async probeFocusTarget(signal) {
        try {
          const { stdout } = await runHiddenExecFile(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-Command",
              WINDOWS_UIA_PROBE_PS,
            ],
            PROBE_TIMEOUT_MS,
            signal,
          );
          return parseWindowsFocusProbeOutput(stdout);
        } catch {
          return {
            status: "probe_error",
            isSecureInput: true,
            detail: "Windows UI Automation secure field check failed closed.",
          };
        }
      },
    };
  }

  // Linux: AT-SPI accessibility / Wayland secure-input probing is not
  // guaranteed across compositors; report capability honestly and fail closed
  // into the safe RAM-only copy fallback rather than injecting blindly.
  return {
    platform,
    secureInputProbeSupported: false,
    textInjectionSupported: false,
    async probeFocusTarget() {
      return {
        status: "not_editable",
        isSecureInput: false,
        detail:
          "Direct cross-app text injection is unavailable on this Linux desktop session; use Copy Last Dictation.",
      };
    },
  };
}

/**
 * Safe clipboard-preserving paste injector. Never passes dictated text through
 * command-line arguments (`argv`), restores the prior clipboard contents after
 * pasting, and fails gracefully into Guard 4 RAM fallback on any OS error.
 */
export function createDefaultTextInjector(options: {
  readonly platform?: NodeJS.Platform;
  readonly clipboard: GlobalDictationClipboard;
}): GlobalDictationTextInjector {
  const platform = options.platform ?? process.platform;
  const clipboard = options.clipboard;

  return {
    async injectText(text, injectOpts): Promise<GlobalDictationInjectResult> {
      if (!text) {
        return { ok: true, method: "paste_restore" };
      }

      if (platform !== "darwin" && platform !== "win32") {
        return {
          ok: false,
          reason: "injection_failed",
          message:
            "Direct cross-app text injection is unavailable on this platform.",
        };
      }

      let previousClipboard: string;
      try {
        previousClipboard = await clipboard.readText();
      } catch {
        previousClipboard = "";
      }

      try {
        await clipboard.writeText(text);
        if (platform === "darwin") {
          await runHiddenExecFile(
            "/usr/bin/osascript",
            [
              "-e",
              'tell application "System Events" to keystroke "v" using command down',
            ],
            INJECT_TIMEOUT_MS,
            injectOpts?.signal,
          );
        } else {
          await runHiddenExecFile(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^v')",
            ],
            INJECT_TIMEOUT_MS,
            injectOpts?.signal,
          );
        }
        return { ok: true, method: "paste_restore" };
      } catch {
        return {
          ok: false,
          reason: "injection_failed",
          message: "Could not insert dictated text into the target app.",
        };
      } finally {
        // Restore the user's previous clipboard contents best-effort.
        try {
          if (previousClipboard !== text) {
            await clipboard.writeText(previousClipboard);
          }
        } catch {
          // Best-effort restore.
        }
      }
    },
  };
}
