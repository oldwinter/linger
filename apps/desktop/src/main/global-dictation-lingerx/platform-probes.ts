// Platform focus/secure-input probes and safe OS text injection adapters for
// Global Dictation (Anarlog Wave 2 PR-W2-B2).
// - Guard 3 (Fail-Closed): Detects password / secure input fields across macOS
//   (IsSecureEventInputEnabled + AXSecureTextField), Windows (UI Automation
//   IsPassword), and Linux (AT-SPI password-text role). Any secure detection
//   OR ambiguous probe error fails closed so keystrokes and paste events are
//   NEVER sent into password fields.
// - Atomic TOCTOU defense: macOS JXA and Windows PowerShell paste scripts
//   re-verify secure-input and editable focus inline immediately before
//   emitting Cmd+V / Ctrl+V in the same execution.
// - Clipboard safety: Inspects available formats and reads existing text BEFORE
//   mutating the clipboard; refuses to clobber non-text/rich clipboard formats
//   or unreadable clipboards and retries restore with explicit failure notice.
// - Security hygiene: Never passes dictated text in CLI arguments (`argv`);
//   all child spawns pass explicit `windowsHide: true`.

import {
  execFile,
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { StringDecoder } from "node:string_decoder";

import type { GlobalDictationClipboard } from "./memory-buffer.js";

const PROBE_TIMEOUT_MS = 1_500;
const INJECT_TIMEOUT_MS = 2_500;
// Windows PowerShell 5.1 cold CLR + UIAutomationClient load routinely takes
// 2-6s on real hardware; use an 8s cold/one-shot budget and a 2.5s warm budget.
export const WINDOWS_PROBE_COLD_TIMEOUT_MS = 8_000;
export const WINDOWS_PROBE_WARM_TIMEOUT_MS = 2_500;
export const WINDOWS_INJECT_TIMEOUT_MS = 8_000;
export const WINDOWS_UIA_WORKER_IDLE_TTL_MS = 90_000;
const WINDOWS_UIA_WORKER_SHUTDOWN_GRACE_MS = 500;
const MAX_WORKER_LINE_BYTES = 256 * 1024;
const DEFAULT_RESTORE_RETRY_ATTEMPTS = 2;
const DEFAULT_RESTORE_RETRY_DELAY_MS = 15;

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
  dispose?(): void | Promise<void>;
}

export type GlobalDictationInjectFailureReason =
  | "secure_text_field"
  | "accessibility_permission_missing"
  | "focus_lost"
  | "no_editable_target"
  | "clipboard_preserve_failed"
  | "injection_failed";

export type GlobalDictationInjectResult =
  | {
      readonly ok: true;
      readonly method: "paste_restore" | "accessibility_insert";
      readonly clipboardRestoreFailed?: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: GlobalDictationInjectFailureReason;
      readonly message: string;
      readonly clipboardRestoreFailed?: boolean;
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

export type HiddenExecFileFn = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export type PlatformProbeSpawnImpl = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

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
  "password text",
  "role_password_text",
  "password",
]);

const LINUX_EDITABLE_ROLES = new Set([
  "text",
  "entry",
  "terminal",
  "document-web",
  "document web",
  "document-text",
  "document text",
  "paragraph",
  "combo-box",
  "combo box",
]);

const PLAIN_TEXT_CLIPBOARD_FORMATS = new Set([
  "text/plain",
  "public.utf8-plain-text",
  "public.utf16-plain-text",
  "nsstringpboardtype",
  "cf_unicodetext",
  "cf_text",
  "utf8_string",
  "string",
  "text",
]);

/**
 * Returns true ONLY when every advertised clipboard format can be losslessly
 * preserved and restored via `clipboard.readText()` / `clipboard.writeText()`.
 * Images, files, HTML, RTF, and custom binary/app formats return false so
 * injection fails closed into the RAM fallback instead of clobbering user data.
 */
export function isLosslessPlainTextClipboard(
  formats: readonly string[],
): boolean {
  for (const rawFormat of formats) {
    const normalized = rawFormat.trim().toLowerCase();
    if (!normalized) continue;
    const baseType = normalized.split(";")[0]?.trim() ?? "";
    if (!PLAIN_TEXT_CLIPBOARD_FORMATS.has(baseType)) {
      return false;
    }
  }
  return true;
}

function runHiddenExecFile(
  file: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  if (signal?.aborted) {
    return Promise.reject(new Error("Platform command aborted"));
  }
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

function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function stripUtf8Bom(raw: string): string {
  return raw
    .replace(/^\uFEFF+/, "")
    .trim()
    .replace(/^\uFEFF+/, "");
}

function windowsProbeError(detail: string): GlobalDictationFocusProbeResult {
  return {
    status: "probe_error",
    isSecureInput: true,
    detail,
  };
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
    const candidate: unknown = JSON.parse(stripUtf8Bom(rawStdout));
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
    const candidate: unknown = JSON.parse(stripUtf8Bom(rawStdout));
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

  if (parsed.isPassword !== false) {
    return {
      status: "probe_error",
      isSecureInput: true,
      detail: "Ambiguous Windows UIA password-field state.",
    };
  }

  if (typeof parsed.hasFocus !== "boolean") {
    return {
      status: "probe_error",
      isSecureInput: true,
      detail: "Ambiguous Windows UIA focus state.",
    };
  }

  if (!parsed.hasFocus) {
    if (parsed.editable !== undefined && parsed.editable !== false) {
      return {
        status: "probe_error",
        isSecureInput: true,
        detail: "Contradictory Windows UIA focus and editable state.",
      };
    }
    return {
      status: "no_focus",
      isSecureInput: false,
      detail: "No focused Windows control.",
    };
  }

  if (typeof parsed.editable !== "boolean") {
    return {
      status: "probe_error",
      isSecureInput: true,
      detail: "Ambiguous Windows UIA editable state.",
    };
  }

  if (!parsed.editable) {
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
 * Fails closed on password roles, AT-SPI unavailability, or ambiguous responses.
 */
export function parseLinuxFocusProbeOutput(
  rawStdout: string,
): GlobalDictationFocusProbeResult {
  let parsed: Record<string, unknown>;
  try {
    const candidate: unknown = JSON.parse(stripUtf8Bom(rawStdout));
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

  if (parsed.unavailable === true) {
    return {
      status: "probe_error",
      isSecureInput: true,
      detail:
        "Linux AT-SPI focus inspection is unavailable; failing closed to memory-only fallback.",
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

export type AtomicPasteOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: GlobalDictationInjectFailureReason;
      readonly message: string;
    };

/**
 * Pure parser for the atomic inline re-check + paste output emitted by
 * `MAC_ATOMIC_PASTE_JXA` and `WINDOWS_ATOMIC_PASTE_PS`. Fails closed to
 * `"secure_text_field"` on malformed or unrecognized responses.
 */
export function parseAtomicPasteOutput(rawStdout: string): AtomicPasteOutcome {
  let parsed: Record<string, unknown>;
  try {
    const candidate: unknown = JSON.parse(stripUtf8Bom(rawStdout));
    if (
      !candidate ||
      typeof candidate !== "object" ||
      Array.isArray(candidate)
    ) {
      return {
        ok: false,
        reason: "secure_text_field",
        message: "Atomic secure-field re-check returned an unexpected payload.",
      };
    }
    parsed = candidate as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      reason: "secure_text_field",
      message: "Atomic secure-field re-check output could not be parsed.",
    };
  }

  switch (parsed.status) {
    case "injected":
      return { ok: true };
    case "blocked_secure_input":
      return {
        ok: false,
        reason: "secure_text_field",
        message:
          "Password or secure input field became active before insertion; paste aborted.",
      };
    case "permission_denied":
      return {
        ok: false,
        reason: "accessibility_permission_missing",
        message:
          "Accessibility permission is required to insert text directly.",
      };
    case "focus_lost":
      return {
        ok: false,
        reason: "focus_lost",
        message: "Target window lost focus before insertion.",
      };
    case "not_editable":
      return {
        ok: false,
        reason: "no_editable_target",
        message: "Focused element is no longer editable.",
      };
    case "injection_failed":
      return {
        ok: false,
        reason: "injection_failed",
        message: "Could not insert dictated text into the target app.",
      };
    default:
      return {
        ok: false,
        reason: "secure_text_field",
        message: "Atomic secure-field re-check returned an ambiguous state.",
      };
  }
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

/**
 * Atomic macOS JXA paste script: re-verifies `IsSecureEventInputEnabled` and
 * focused `AXFocusedUIElement` role/subrole in the SAME execution immediately
 * before sending Cmd+V so focus switching into a password box between the
 * initial probe and injection can never receive pasted text.
 */
const MAC_ATOMIC_PASTE_JXA = `
ObjC.import('Carbon');
ObjC.import('AppKit');
(function () {
  if (Boolean($.IsSecureEventInputEnabled())) {
    return JSON.stringify({ status: 'blocked_secure_input' });
  }
  const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (!front) {
    return JSON.stringify({ status: 'focus_lost' });
  }
  let se;
  let role = '';
  let subrole = '';
  try {
    se = Application('System Events');
    const procs = se.applicationProcesses.whose({ frontmost: true })();
    if (procs.length === 0) {
      return JSON.stringify({ status: 'focus_lost' });
    }
    const ui = procs[0].attributes.byName('AXFocusedUIElement').value();
    if (!ui) {
      return JSON.stringify({ status: 'focus_lost' });
    }
    try { role = String(ui.role() || '').toLowerCase(); } catch (e) {}
    try { subrole = String(ui.subrole() || '').toLowerCase(); } catch (e) {}
  } catch (err) {
    const msg = String(err || '');
    if (msg.indexOf('not allowed assistive access') !== -1 || msg.indexOf('-1719') !== -1 || msg.indexOf('-25211') !== -1) {
      return JSON.stringify({ status: 'permission_denied' });
    }
    return JSON.stringify({ status: 'blocked_secure_input' });
  }
  if (
    role === 'axsecuretextfield' ||
    role === 'axpasswordfield' ||
    role === 'axpassword' ||
    subrole === 'axsecuretextfield' ||
    subrole === 'axpasswordfield' ||
    subrole === 'axpassword'
  ) {
    return JSON.stringify({ status: 'blocked_secure_input' });
  }
  const editableRoles = ['axtextfield', 'axtextarea', 'axsearchfield', 'axcombobox', 'axwebarea'];
  if (editableRoles.indexOf(role) === -1) {
    return JSON.stringify({ status: 'not_editable' });
  }
  if (Boolean($.IsSecureEventInputEnabled())) {
    return JSON.stringify({ status: 'blocked_secure_input' });
  }
  try {
    se.keystroke('v', { using: 'command down' });
    return JSON.stringify({ status: 'injected' });
  } catch (e) {
    return JSON.stringify({ status: 'injection_failed' });
  }
})();
`.trim();

const WINDOWS_UIA_EDITABLE_HELPER_PS = `
function Test-LingerEditableElement($target) {
  $cur = $target.Current
  if (-not [bool]$cur.IsEnabled -or [bool]$cur.IsOffscreen) {
    return $false
  }
  $ctrlType = [string]$cur.ControlType.ProgrammaticName
  $isTextControl = ($ctrlType -like '*Edit*' -or $ctrlType -like '*Document*' -or $ctrlType -like '*ComboBox*')
  $valPat = $null
  $txtPat = $null
  if ($target.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valPat)) {
    if ([bool]$valPat.Current.IsReadOnly) {
      return $false
    }
    return $isTextControl -or [bool]$cur.IsKeyboardFocusable
  }
  if ($target.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$txtPat)) {
    return $isTextControl
  }
  return $false
}
`.trim();

// Force UTF-8 across redirected stdin/stdout and PowerShell pipeline encoding
// so non-ASCII window titles (such as CJK on CP936 locales) are never garbled.
const WINDOWS_PS_UTF8_PREAMBLE = [
  "try { [Console]::InputEncoding = [System.Text.Encoding]::UTF8 } catch {}",
  "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}",
  "$OutputEncoding = [System.Text.Encoding]::UTF8",
].join("\n");

export const WINDOWS_UIA_PROBE_PS = `
${WINDOWS_PS_UTF8_PREAMBLE}
Add-Type -AssemblyName UIAutomationClient | Out-Null
${WINDOWS_UIA_EDITABLE_HELPER_PS}
try {
  $el = [System.Windows.Automation.AutomationElement]::FocusedElement
  if ($null -eq $el) {
    @{ hasFocus = $false; isPassword = $false; editable = $false } | ConvertTo-Json -Compress
    exit 0
  }
  $cur = $el.Current
  $isPassword = [bool]$cur.IsPassword
  $ctrlType = $cur.ControlType.ProgrammaticName
  $editable = (-not $isPassword) -and (Test-LingerEditableElement $el)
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

/**
 * Persistent single-flight Windows UIA focus probe worker script: loads
 * `UIAutomationClient` once at startup, accepts newline-delimited `probe:<id>`
 * commands on UTF-8 stdin, writes one flushed UTF-8 JSON line per probe, and
 * exits cleanly on `exit` or stdin EOF so the OS never retains an orphan.
 */
export const WINDOWS_UIA_WORKER_PS = `
${WINDOWS_PS_UTF8_PREAMBLE}
Add-Type -AssemblyName UIAutomationClient | Out-Null
${WINDOWS_UIA_EDITABLE_HELPER_PS}
function Invoke-LingerFocusProbeJson([string]$reqId) {
  try {
    $el = [System.Windows.Automation.AutomationElement]::FocusedElement
    if ($null -eq $el) {
      return (@{ reqId = $reqId; hasFocus = $false; isPassword = $false; editable = $false } | ConvertTo-Json -Compress)
    }
    $cur = $el.Current
    $isPassword = [bool]$cur.IsPassword
    $ctrlType = $cur.ControlType.ProgrammaticName
    $editable = (-not $isPassword) -and (Test-LingerEditableElement $el)
    return (@{
      reqId = $reqId
      hasFocus = $true
      isPassword = $isPassword
      editable = $editable
      controlType = $ctrlType
      appName = $cur.Name
    } | ConvertTo-Json -Compress)
  } catch {
    return (@{ reqId = $reqId; hasFocus = $true; isPassword = $true; editable = $false; error = 'probe_failed' } | ConvertTo-Json -Compress)
  }
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $cmd = $line.Trim().TrimStart([char]0xFEFF)
  if ($cmd -eq 'exit') { break }
  if ($cmd -match '^probe:([A-Za-z0-9_-]+)$') {
    $json = Invoke-LingerFocusProbeJson $Matches[1]
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
  }
}
`.trim();

/**
 * Atomic Windows UIA + SendKeys paste script: re-verifies
 * `AutomationElement.FocusedElement.Current.IsPassword` AND editable focus
 * (`Test-LingerEditableElement`) in the SAME process immediately prior to
 * `SendWait('^v')`.
 */
export const WINDOWS_ATOMIC_PASTE_PS = `
${WINDOWS_PS_UTF8_PREAMBLE}
Add-Type -AssemblyName UIAutomationClient | Out-Null
Add-Type -AssemblyName System.Windows.Forms | Out-Null
${WINDOWS_UIA_EDITABLE_HELPER_PS}
try {
  $el = [System.Windows.Automation.AutomationElement]::FocusedElement
  if ($null -eq $el) {
    @{ status = 'focus_lost' } | ConvertTo-Json -Compress
    exit 0
  }
  if ([bool]$el.Current.IsPassword) {
    @{ status = 'blocked_secure_input' } | ConvertTo-Json -Compress
    exit 0
  }
  if (-not (Test-LingerEditableElement $el)) {
    @{ status = 'not_editable' } | ConvertTo-Json -Compress
    exit 0
  }
  $recheck = [System.Windows.Automation.AutomationElement]::FocusedElement
  if ($null -eq $recheck) {
    @{ status = 'focus_lost' } | ConvertTo-Json -Compress
    exit 0
  }
  if ([bool]$recheck.Current.IsPassword) {
    @{ status = 'blocked_secure_input' } | ConvertTo-Json -Compress
    exit 0
  }
  if (-not (Test-LingerEditableElement $recheck)) {
    @{ status = 'not_editable' } | ConvertTo-Json -Compress
    exit 0
  }
  [System.Windows.Forms.SendKeys]::SendWait('^v')
  @{ status = 'injected' } | ConvertTo-Json -Compress
} catch {
  @{ status = 'blocked_secure_input' } | ConvertTo-Json -Compress
}
`.trim();

/**
 * Bounded read-only Linux AT-SPI2 focus & password-field probe via `pyatspi`.
 * Visits at most a capped number of nodes inside active windows so it stays
 * fast and deterministic; reports `unavailable: true` when AT-SPI or pyatspi
 * is absent so callers fail closed cleanly to the RAM fallback.
 */
const LINUX_ATSPI_PROBE_PY = `
import json
import sys

try:
    import pyatspi
except Exception:
    print(json.dumps({"unavailable": True}))
    sys.exit(0)

MAX_NODES = 256

def find_focused(root, budget):
    stack = [root]
    visited = 0
    while stack and visited < budget:
        node = stack.pop()
        if node is None:
            continue
        visited += 1
        try:
            state = node.getState()
            if state.contains(pyatspi.STATE_FOCUSED):
                return node
        except Exception:
            continue
        try:
            count = min(node.childCount, 32)
            for idx in range(count - 1, -1, -1):
                stack.append(node.getChildAtIndex(idx))
        except Exception:
            pass
    return None

try:
    desktop = pyatspi.Registry.getDesktop(0)
    focused = None
    app_name = ""
    for app in desktop:
        if app is None:
            continue
        try:
            for win in app:
                if win is None:
                    continue
                st = win.getState()
                if st.contains(pyatspi.STATE_ACTIVE) or st.contains(pyatspi.STATE_FOCUSED):
                    app_name = str(app.name or "")
                    focused = find_focused(win, MAX_NODES)
                    if focused is not None:
                        break
            if focused is not None:
                break
        except Exception:
            continue
    if focused is None:
        print(json.dumps({"hasFocus": False, "isPassword": False, "editable": False}))
        sys.exit(0)
    role = str(focused.getRoleName() or "").strip().lower()
    state = focused.getState()
    is_password = role in ("password text", "password-text", "role_password_text", "password")
    editable = (not is_password) and (
        state.contains(pyatspi.STATE_EDITABLE)
        or role in ("text", "entry", "terminal", "document web", "document-web", "document text", "document-text", "paragraph", "combo box", "combo-box")
    )
    print(json.dumps({
        "hasFocus": True,
        "isPassword": is_password,
        "editable": editable,
        "role": role,
        "appName": app_name,
    }))
except Exception:
    print(json.dumps({"unavailable": True}))
`.trim();

interface QueuedProbeTask {
  readonly signal?: AbortSignal;
  readonly resolve: (result: GlobalDictationFocusProbeResult) => void;
  cancelled: boolean;
  onAbort?: () => void;
}

interface PendingWorkerRequest {
  readonly reqId: string;
  readonly signal?: AbortSignal;
  readonly resolve: (result: GlobalDictationFocusProbeResult) => void;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
}

interface ActiveWorkerInstance {
  readonly child: ChildProcess;
  readonly decoder: StringDecoder;
  readonly onProcessExit: () => void;
  warm: boolean;
  exited: boolean;
  terminating: boolean;
  lineBuffer: string;
  activeRequest: PendingWorkerRequest | null;
  idleTimer?: ReturnType<typeof setTimeout>;
  killGraceTimer?: ReturnType<typeof setTimeout>;
}

interface WindowsUiaProbeWorkerOptions {
  readonly spawnImpl?: PlatformProbeSpawnImpl;
  readonly coldTimeoutMs: number;
  readonly warmTimeoutMs: number;
  readonly idleTtlMs: number;
}

class WindowsUiaProbeWorker {
  readonly #spawnImpl: PlatformProbeSpawnImpl;
  readonly #coldTimeoutMs: number;
  readonly #warmTimeoutMs: number;
  readonly #idleTtlMs: number;
  readonly #queue: QueuedProbeTask[] = [];
  readonly #shuttingDown = new Set<ActiveWorkerInstance>();

  #worker: ActiveWorkerInstance | null = null;
  #inFlight = false;
  #disposed = false;
  #nextReqId = 0;

  constructor(options: WindowsUiaProbeWorkerOptions) {
    this.#spawnImpl = options.spawnImpl ?? spawn;
    this.#coldTimeoutMs = Math.max(1, Math.round(options.coldTimeoutMs));
    this.#warmTimeoutMs = Math.max(1, Math.round(options.warmTimeoutMs));
    this.#idleTtlMs = Math.max(1, Math.round(options.idleTtlMs));
  }

  probe(signal?: AbortSignal): Promise<GlobalDictationFocusProbeResult> {
    if (this.#disposed) {
      return Promise.resolve(
        windowsProbeError("Windows UI Automation probe worker was disposed."),
      );
    }
    if (signal?.aborted) {
      return Promise.resolve(
        windowsProbeError("Windows UI Automation secure field check aborted."),
      );
    }

    return new Promise((resolve) => {
      const task: QueuedProbeTask = {
        ...(signal ? { signal } : {}),
        resolve,
        cancelled: false,
      };
      if (signal) {
        const onAbort = (): void => {
          if (task.cancelled) return;
          task.cancelled = true;
          const idx = this.#queue.indexOf(task);
          if (idx !== -1) {
            this.#queue.splice(idx, 1);
          }
          task.resolve(
            windowsProbeError(
              "Windows UI Automation secure field check aborted.",
            ),
          );
        };
        task.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.#queue.push(task);
      this.#drainQueue();
    });
  }

  dispose(): void {
    this.#disposed = true;
    const queued = this.#queue.splice(0);
    for (const task of queued) {
      if (task.signal && task.onAbort) {
        task.signal.removeEventListener("abort", task.onAbort);
        task.onAbort = undefined;
      }
      if (!task.cancelled) {
        task.cancelled = true;
        task.resolve(
          windowsProbeError("Windows UI Automation probe worker was disposed."),
        );
      }
    }
    const active = this.#worker;
    if (active) {
      this.#terminateWorkerImmediately(
        active,
        windowsProbeError("Windows UI Automation probe worker was disposed."),
        { sendExitBeforeKill: true, releaseListeners: true },
      );
    }
    for (const closing of [...this.#shuttingDown]) {
      this.#forceKillClosingWorker(closing, closing.terminating);
    }
  }

  #drainQueue(): void {
    if (this.#inFlight) return;
    while (this.#queue.length > 0) {
      const task = this.#queue.shift()!;
      if (task.signal && task.onAbort) {
        task.signal.removeEventListener("abort", task.onAbort);
        task.onAbort = undefined;
      }
      if (task.cancelled) {
        continue;
      }
      if (task.signal?.aborted) {
        task.cancelled = true;
        task.resolve(
          windowsProbeError(
            "Windows UI Automation secure field check aborted.",
          ),
        );
        continue;
      }
      if (this.#disposed) {
        task.cancelled = true;
        task.resolve(
          windowsProbeError("Windows UI Automation probe worker was disposed."),
        );
        continue;
      }
      this.#inFlight = true;
      this.#executeTask(task);
      return;
    }
  }

  #finishTask(): void {
    this.#inFlight = false;
    if (this.#queue.length > 0) {
      this.#drainQueue();
      return;
    }
    const current = this.#worker;
    if (current && !current.exited && !this.#disposed) {
      this.#armIdleTimer(current);
    }
  }

  #hasChildExited(instance: ActiveWorkerInstance): boolean {
    return (
      instance.exited ||
      instance.child.exitCode !== null ||
      instance.child.signalCode != null
    );
  }

  #isWorkerUsable(instance: ActiveWorkerInstance): boolean {
    if (this.#hasChildExited(instance)) return false;
    const child = instance.child;
    if (child.killed) return false;
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return false;
    }
    if (!child.stdout || child.stdout.destroyed || child.stdout.readableEnded) {
      return false;
    }
    return true;
  }

  #ensureWorker(): ActiveWorkerInstance | null {
    if (this.#worker) {
      if (this.#isWorkerUsable(this.#worker)) {
        return this.#worker;
      }
      this.#terminateWorkerImmediately(this.#worker);
    }

    let child: ChildProcess;
    try {
      child = this.#spawnImpl(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          WINDOWS_UIA_WORKER_PS,
        ],
        {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      );
    } catch {
      return null;
    }

    if (!child.stdin || !child.stdout) {
      try {
        child.stdin?.end();
      } catch {
        // Ignore stdin close error on incomplete spawn handle.
      }
      try {
        child.kill();
      } catch {
        // Ignore kill error on incomplete spawn handle.
      }
      return null;
    }

    const instance: ActiveWorkerInstance = {
      child,
      decoder: new StringDecoder("utf8"),
      onProcessExit: () => {
        try {
          child.kill();
        } catch {
          // Process may have already exited.
        }
      },
      warm: false,
      exited: false,
      terminating: false,
      lineBuffer: "",
      activeRequest: null,
    };

    process.once("exit", instance.onProcessExit);
    child.stderr?.on("error", () => {
      this.#handleStreamError(
        instance,
        "Windows UI Automation probe worker stderr error.",
      );
    });
    child.stderr?.resume?.();
    child.stdin.on("error", () => {
      this.#handleStreamError(
        instance,
        "Windows UI Automation probe worker stdin error.",
      );
    });
    child.stdout.on("error", () => {
      this.#handleStreamError(
        instance,
        "Windows UI Automation probe worker stdout error.",
      );
    });
    child.stdout.on("data", (chunk: Buffer | string) => {
      this.#handleStdoutData(instance, chunk);
    });
    child.stdout.on("end", () => {
      this.#handleStdoutClosed(
        instance,
        "Windows UI Automation probe worker closed stdout unexpectedly.",
      );
    });
    child.stdout.on("close", () => {
      this.#handleStdoutClosed(
        instance,
        "Windows UI Automation probe worker closed stdout unexpectedly.",
      );
    });
    child.on("error", () => {
      this.#handleChildError(
        instance,
        "Windows UI Automation probe worker failed to execute.",
      );
    });
    child.on("exit", () => {
      instance.exited = true;
      this.#handleWorkerExited(
        instance,
        "Windows UI Automation probe worker exited unexpectedly.",
      );
    });
    child.on("close", () => {
      instance.exited = true;
      this.#handleWorkerExited(
        instance,
        "Windows UI Automation probe worker closed unexpectedly.",
      );
    });

    this.#worker = instance;
    return instance;
  }

  #executeTask(task: QueuedProbeTask): void {
    const instance = this.#ensureWorker();
    if (!instance) {
      task.resolve(
        windowsProbeError(
          "Windows UI Automation probe worker failed to start.",
        ),
      );
      this.#finishTask();
      return;
    }

    this.#clearIdleTimer(instance);
    const timeoutMs = instance.warm ? this.#warmTimeoutMs : this.#coldTimeoutMs;
    const reqId = String(++this.#nextReqId);

    const req: PendingWorkerRequest = {
      reqId,
      ...(task.signal ? { signal: task.signal } : {}),
      resolve: task.resolve,
      settled: false,
    };
    instance.activeRequest = req;

    req.timer = setTimeout(() => {
      this.#terminateWorkerImmediately(
        instance,
        windowsProbeError(
          "Windows UI Automation secure field check timed out.",
        ),
      );
    }, timeoutMs);
    req.timer.unref?.();

    if (task.signal) {
      req.onAbort = () => {
        this.#terminateWorkerImmediately(
          instance,
          windowsProbeError(
            "Windows UI Automation secure field check aborted.",
          ),
        );
      };
      task.signal.addEventListener("abort", req.onAbort, { once: true });
    }

    try {
      instance.child.stdin!.write(`probe:${reqId}\n`);
    } catch {
      this.#terminateWorkerImmediately(
        instance,
        windowsProbeError(
          "Windows UI Automation probe worker stdin write failed.",
        ),
      );
    }
  }

  #handleStdoutData(
    instance: ActiveWorkerInstance,
    chunk: Buffer | string,
  ): void {
    if (this.#worker !== instance) return;
    const text =
      typeof chunk === "string"
        ? chunk
        : Buffer.isBuffer(chunk)
          ? instance.decoder.write(chunk)
          : instance.decoder.write(Buffer.from(chunk));
    if (!text) return;

    instance.lineBuffer += text;
    if (
      Buffer.byteLength(instance.lineBuffer, "utf8") > MAX_WORKER_LINE_BYTES
    ) {
      instance.lineBuffer = "";
      this.#terminateWorkerImmediately(
        instance,
        windowsProbeError(
          "Windows UI Automation probe output exceeded maximum size.",
        ),
      );
      return;
    }

    for (;;) {
      const newlineIdx = instance.lineBuffer.indexOf("\n");
      if (newlineIdx === -1) return;
      const rawLine = instance.lineBuffer.slice(0, newlineIdx);
      instance.lineBuffer = instance.lineBuffer.slice(newlineIdx + 1);
      const cleaned = stripUtf8Bom(rawLine);
      if (!cleaned) continue;

      const req = instance.activeRequest;
      if (!req) {
        this.#terminateWorkerImmediately(instance);
        return;
      }

      let candidate: unknown;
      try {
        candidate = JSON.parse(cleaned);
      } catch {
        this.#terminateWorkerImmediately(
          instance,
          windowsProbeError("Failed to parse Windows UIA focus probe output."),
        );
        return;
      }
      if (
        !candidate ||
        typeof candidate !== "object" ||
        Array.isArray(candidate)
      ) {
        this.#terminateWorkerImmediately(
          instance,
          windowsProbeError("Unexpected Windows UIA probe payload."),
        );
        return;
      }
      const parsedObj = candidate as Record<string, unknown>;
      if (
        !Object.hasOwn(parsedObj, "reqId") ||
        typeof parsedObj.reqId !== "string" ||
        parsedObj.reqId !== req.reqId
      ) {
        this.#terminateWorkerImmediately(
          instance,
          windowsProbeError("Windows UIA focus probe response ID mismatch."),
        );
        return;
      }

      const result = parseWindowsFocusProbeOutput(cleaned);
      if (result.status === "probe_error") {
        this.#terminateWorkerImmediately(instance, result);
        return;
      }

      // If unsolicited trailing bytes already follow this response, recycle
      // the worker before the next probe dispatches so stale bytes cannot
      // bleed into subsequent requests.
      const hasUnexpectedTrailing =
        stripUtf8Bom(instance.lineBuffer).length > 0;
      instance.warm = true;
      if (hasUnexpectedTrailing) {
        this.#terminateWorkerImmediately(instance);
      }
      this.#settleActiveRequest(instance, result);
      return;
    }
  }

  #handleStreamError(instance: ActiveWorkerInstance, detail: string): void {
    if (this.#worker === instance || instance.activeRequest !== null) {
      this.#terminateWorkerImmediately(instance, windowsProbeError(detail));
      return;
    }
    if (
      !this.#hasChildExited(instance) &&
      !instance.terminating &&
      !this.#shuttingDown.has(instance)
    ) {
      this.#terminateWorkerImmediately(instance);
    }
  }

  #handleStdoutClosed(instance: ActiveWorkerInstance, detail: string): void {
    // Flush any pending multi-byte UTF-8 state on stream termination.
    instance.decoder.end();
    instance.lineBuffer = "";
    if (this.#hasChildExited(instance)) {
      this.#handleWorkerExited(instance, detail);
      return;
    }
    if (this.#worker === instance || instance.activeRequest !== null) {
      this.#terminateWorkerImmediately(instance, windowsProbeError(detail));
      return;
    }
    // Keep any already-closing worker tracked in `#shuttingDown` with its exit
    // listener and kill grace timer intact until the child actually exits or
    // `dispose()` force-kills it.
  }

  #handleChildError(instance: ActiveWorkerInstance, detail: string): void {
    const neverSpawned = instance.child.pid === undefined;
    if (this.#worker === instance || instance.activeRequest !== null) {
      this.#terminateWorkerImmediately(instance, windowsProbeError(detail), {
        releaseListeners: neverSpawned,
      });
      return;
    }
    if (!this.#hasChildExited(instance) && !instance.terminating) {
      this.#terminateWorkerImmediately(instance, undefined, {
        releaseListeners: neverSpawned,
      });
    } else if (neverSpawned) {
      this.#handleWorkerExited(instance, detail);
    }
  }

  #handleWorkerExited(instance: ActiveWorkerInstance, detail: string): void {
    this.#clearIdleTimer(instance);
    if (instance.killGraceTimer !== undefined) {
      clearTimeout(instance.killGraceTimer);
      instance.killGraceTimer = undefined;
    }
    this.#shuttingDown.delete(instance);
    process.off("exit", instance.onProcessExit);
    if (this.#worker === instance) {
      this.#worker = null;
    }
    // Flush any pending multi-byte UTF-8 state on process exit.
    instance.decoder.end();
    instance.lineBuffer = "";
    this.#closeWorkerStdin(instance, false);
    if (!instance.terminating && instance.activeRequest) {
      this.#settleActiveRequest(instance, windowsProbeError(detail));
    }
  }

  #settleActiveRequest(
    instance: ActiveWorkerInstance,
    result: GlobalDictationFocusProbeResult,
  ): void {
    const req = instance.activeRequest;
    if (!req || req.settled) return;
    req.settled = true;
    instance.activeRequest = null;
    if (req.timer !== undefined) {
      clearTimeout(req.timer);
      req.timer = undefined;
    }
    if (req.signal && req.onAbort) {
      req.signal.removeEventListener("abort", req.onAbort);
      req.onAbort = undefined;
    }
    req.resolve(result);
    this.#finishTask();
  }

  #armIdleTimer(instance: ActiveWorkerInstance): void {
    this.#clearIdleTimer(instance);
    instance.idleTimer = setTimeout(() => {
      instance.idleTimer = undefined;
      this.#shutdownIdleWorker(instance);
    }, this.#idleTtlMs);
    instance.idleTimer.unref?.();
  }

  #clearIdleTimer(instance: ActiveWorkerInstance): void {
    if (instance.idleTimer !== undefined) {
      clearTimeout(instance.idleTimer);
      instance.idleTimer = undefined;
    }
  }

  #closeWorkerStdin(
    instance: ActiveWorkerInstance,
    sendExitCommand: boolean,
  ): void {
    const stdin = instance.child.stdin;
    if (!stdin || stdin.destroyed) return;
    if (sendExitCommand && stdin.writable && !stdin.writableEnded) {
      try {
        stdin.write("exit\n");
      } catch {
        // Ignore stdin write errors during shutdown.
      }
    }
    if (!stdin.writableEnded) {
      try {
        stdin.end();
      } catch {
        // Ignore stdin shutdown errors.
      }
    }
  }

  #shutdownIdleWorker(instance: ActiveWorkerInstance): void {
    if (this.#worker !== instance || instance.activeRequest !== null) {
      return;
    }
    this.#worker = null;
    if (this.#hasChildExited(instance)) {
      process.off("exit", instance.onProcessExit);
      return;
    }
    this.#shuttingDown.add(instance);
    this.#closeWorkerStdin(instance, true);
    if (this.#hasChildExited(instance)) {
      return;
    }
    instance.killGraceTimer = setTimeout(() => {
      this.#forceKillClosingWorker(instance);
    }, WINDOWS_UIA_WORKER_SHUTDOWN_GRACE_MS);
    instance.killGraceTimer.unref?.();
  }

  #forceKillClosingWorker(
    instance: ActiveWorkerInstance,
    escalate = false,
  ): void {
    instance.terminating = true;
    if (instance.killGraceTimer !== undefined) {
      clearTimeout(instance.killGraceTimer);
      instance.killGraceTimer = undefined;
    }
    this.#shuttingDown.delete(instance);
    process.off("exit", instance.onProcessExit);
    this.#closeWorkerStdin(instance, false);
    if (!this.#hasChildExited(instance)) {
      try {
        if (escalate && instance.child.killed) {
          instance.child.kill("SIGKILL");
        } else {
          instance.child.kill();
        }
      } catch {
        // Process may already have exited.
      }
    }
  }

  #terminateWorkerImmediately(
    instance: ActiveWorkerInstance,
    activeResult?: GlobalDictationFocusProbeResult,
    options: {
      readonly sendExitBeforeKill?: boolean;
      readonly releaseListeners?: boolean;
    } = {},
  ): void {
    instance.terminating = true;
    this.#clearIdleTimer(instance);
    if (this.#worker === instance) {
      this.#worker = null;
    }
    instance.decoder.end();
    instance.lineBuffer = "";
    this.#closeWorkerStdin(instance, options.sendExitBeforeKill === true);

    if (!this.#hasChildExited(instance) && !instance.child.killed) {
      try {
        instance.child.kill();
      } catch {
        // Process may already have exited.
      }
    }

    if (this.#hasChildExited(instance) || options.releaseListeners) {
      if (instance.killGraceTimer !== undefined) {
        clearTimeout(instance.killGraceTimer);
        instance.killGraceTimer = undefined;
      }
      this.#shuttingDown.delete(instance);
      process.off("exit", instance.onProcessExit);
    } else {
      // Retain the child until it exits or dispose() runs so a premature
      // stdout EOF or slow-exiting process is never dropped while still alive.
      this.#shuttingDown.add(instance);
      if (instance.killGraceTimer === undefined) {
        instance.killGraceTimer = setTimeout(() => {
          this.#forceKillClosingWorker(instance, true);
        }, WINDOWS_UIA_WORKER_SHUTDOWN_GRACE_MS);
        instance.killGraceTimer.unref?.();
      }
    }

    if (activeResult !== undefined && instance.activeRequest) {
      this.#settleActiveRequest(instance, activeResult);
    }
  }
}

export interface DefaultPlatformProbeOptions {
  readonly platform?: NodeJS.Platform;
  readonly execCommand?: HiddenExecFileFn;
  readonly spawnImpl?: PlatformProbeSpawnImpl;
  readonly timeoutMs?: number;
  readonly warmTimeoutMs?: number;
  readonly idleTtlMs?: number;
}

export function createDefaultPlatformProbe(
  platformOrOptions:
    | NodeJS.Platform
    | DefaultPlatformProbeOptions = process.platform,
): GlobalDictationPlatformProbe {
  const options: DefaultPlatformProbeOptions =
    typeof platformOrOptions === "string"
      ? { platform: platformOrOptions }
      : platformOrOptions;
  const platform = options.platform ?? process.platform;
  const execCommand = options.execCommand ?? runHiddenExecFile;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;

  if (platform === "darwin") {
    return {
      platform,
      secureInputProbeSupported: true,
      textInjectionSupported: true,
      async probeFocusTarget(signal) {
        try {
          const { stdout } = await execCommand(
            "/usr/bin/osascript",
            ["-l", "JavaScript", "-e", MAC_PROBE_JXA],
            timeoutMs,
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
    const windowsColdTimeoutMs =
      options.timeoutMs ?? WINDOWS_PROBE_COLD_TIMEOUT_MS;
    // Preserve one-shot execution when a caller injects a custom execCommand
    // without spawnImpl; otherwise run the warm persistent UIA worker so
    // CLR + UIAutomationClient only pay the cold-start cost once.
    if (options.execCommand && !options.spawnImpl) {
      return {
        platform,
        secureInputProbeSupported: true,
        textInjectionSupported: true,
        async probeFocusTarget(signal) {
          try {
            const { stdout } = await execCommand(
              "powershell.exe",
              [
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                WINDOWS_UIA_PROBE_PS,
              ],
              windowsColdTimeoutMs,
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
        dispose() {
          // One-shot command runner holds no persistent process.
        },
      };
    }

    const windowsWarmTimeoutMs =
      options.warmTimeoutMs ??
      Math.min(windowsColdTimeoutMs, WINDOWS_PROBE_WARM_TIMEOUT_MS);
    const worker = new WindowsUiaProbeWorker({
      ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
      coldTimeoutMs: windowsColdTimeoutMs,
      warmTimeoutMs: windowsWarmTimeoutMs,
      idleTtlMs: options.idleTtlMs ?? WINDOWS_UIA_WORKER_IDLE_TTL_MS,
    });

    return {
      platform,
      secureInputProbeSupported: true,
      textInjectionSupported: true,
      probeFocusTarget(signal) {
        return worker.probe(signal);
      },
      dispose() {
        worker.dispose();
      },
    };
  }

  // Linux: attempts bounded AT-SPI2 inspection for focused password / editable
  // roles and fails closed if AT-SPI or python3/pyatspi is unavailable. Direct
  // cross-app keystroke injection remains disabled (`textInjectionSupported:
  // false`) so dictated text lands safely in RAM `copyLastDictation()`.
  return {
    platform,
    secureInputProbeSupported: true,
    textInjectionSupported: false,
    async probeFocusTarget(signal) {
      try {
        const { stdout } = await execCommand(
          "python3",
          ["-c", LINUX_ATSPI_PROBE_PY],
          timeoutMs,
          signal,
        );
        return parseLinuxFocusProbeOutput(stdout);
      } catch {
        return {
          status: "probe_error",
          isSecureInput: true,
          detail:
            "Linux AT-SPI focus probe failed or timed out; failing closed to memory-only fallback.",
        };
      }
    },
  };
}

export interface DefaultTextInjectorOptions {
  readonly platform?: NodeJS.Platform;
  readonly clipboard: GlobalDictationClipboard;
  readonly execCommand?: HiddenExecFileFn;
  readonly timeoutMs?: number;
  readonly restoreRetryAttempts?: number;
  readonly restoreRetryDelayMs?: number;
}

/**
 * Safe clipboard-preserving atomic paste injector:
 * 1. Inspects available clipboard formats & reads existing plain text BEFORE
 *    mutating the clipboard — fails closed into Guard 4 RAM fallback if reading
 *    fails or if non-plain-text formats (images, files, HTML/RTF) would be lost.
 * 2. Runs an inline secure-field + editable focus re-check inside the SAME OS
 *    script immediately before emitting Cmd+V / Ctrl+V (eliminating probe-to-paste
 *    TOCTOU races).
 * 3. Restores the exact saved clipboard text with bounded retry and surfaces
 *    an explicit warning flag if restore still fails (never overwriting a saved
 *    value with `""`).
 */
export function createDefaultTextInjector(
  options: DefaultTextInjectorOptions,
): GlobalDictationTextInjector {
  const platform = options.platform ?? process.platform;
  const clipboard = options.clipboard;
  const execCommand = options.execCommand ?? runHiddenExecFile;
  const timeoutMs =
    options.timeoutMs ??
    (platform === "win32" ? WINDOWS_INJECT_TIMEOUT_MS : INJECT_TIMEOUT_MS);
  const restoreRetryAttempts = Math.max(
    0,
    options.restoreRetryAttempts ?? DEFAULT_RESTORE_RETRY_ATTEMPTS,
  );
  const restoreRetryDelayMs = Math.max(
    0,
    options.restoreRetryDelayMs ?? DEFAULT_RESTORE_RETRY_DELAY_MS,
  );

  async function restoreClipboardBounded(savedText: string): Promise<boolean> {
    for (let attempt = 0; attempt <= restoreRetryAttempts; attempt += 1) {
      try {
        await clipboard.writeText(savedText);
        return true;
      } catch {
        if (attempt < restoreRetryAttempts) {
          await delayMs(restoreRetryDelayMs);
        }
      }
    }
    return false;
  }

  return {
    async injectText(text, injectOpts): Promise<GlobalDictationInjectResult> {
      const signal = injectOpts?.signal;
      const abortedResult = (): GlobalDictationInjectResult => ({
        ok: false,
        reason: "injection_failed",
        message: "Text injection was aborted.",
      });

      if (signal?.aborted) {
        return abortedResult();
      }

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

      // Verify clipboard formats before touching the clipboard so images,
      // files, or rich formats are never clobbered.
      if (typeof clipboard.availableFormats === "function") {
        let formats: readonly string[];
        try {
          formats = await clipboard.availableFormats();
        } catch {
          if (signal?.aborted) {
            return abortedResult();
          }
          return {
            ok: false,
            reason: "clipboard_preserve_failed",
            message:
              "Could not inspect current clipboard formats; clipboard left untouched.",
          };
        }
        if (signal?.aborted) {
          return abortedResult();
        }
        if (!isLosslessPlainTextClipboard(formats)) {
          return {
            ok: false,
            reason: "clipboard_preserve_failed",
            message:
              "Clipboard contains rich or non-text data; clipboard left untouched.",
          };
        }
      }

      // Fail closed if reading existing plain text throws; never fall
      // back to "" and destroy user clipboard contents.
      let previousClipboard: string;
      try {
        const read = await clipboard.readText();
        if (signal?.aborted) {
          return abortedResult();
        }
        if (typeof read !== "string") {
          return {
            ok: false,
            reason: "clipboard_preserve_failed",
            message:
              "Existing clipboard text could not be read safely; clipboard left untouched.",
          };
        }
        previousClipboard = read;
      } catch {
        if (signal?.aborted) {
          return abortedResult();
        }
        return {
          ok: false,
          reason: "clipboard_preserve_failed",
          message:
            "Existing clipboard text could not be read safely; clipboard left untouched.",
        };
      }

      let wroteDictationText = false;
      let clipboardRestoreFailed = false;
      let outcome: AtomicPasteOutcome;
      try {
        await clipboard.writeText(text);
        wroteDictationText = true;
        if (signal?.aborted) {
          outcome = {
            ok: false,
            reason: "injection_failed",
            message: "Text injection was aborted.",
          };
        } else {
          const { stdout } =
            platform === "darwin"
              ? await execCommand(
                  "/usr/bin/osascript",
                  ["-l", "JavaScript", "-e", MAC_ATOMIC_PASTE_JXA],
                  timeoutMs,
                  signal,
                )
              : await execCommand(
                  "powershell.exe",
                  [
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-Command",
                    WINDOWS_ATOMIC_PASTE_PS,
                  ],
                  timeoutMs,
                  signal,
                );
          outcome = parseAtomicPasteOutput(stdout);
        }
      } catch {
        outcome = {
          ok: false,
          reason: "injection_failed",
          message: signal?.aborted
            ? "Text injection was aborted."
            : "Could not insert dictated text into the target app.",
        };
      } finally {
        if (wroteDictationText && previousClipboard !== text) {
          const restored = await restoreClipboardBounded(previousClipboard);
          if (!restored) {
            clipboardRestoreFailed = true;
          }
        }
      }

      if (outcome.ok) {
        return {
          ok: true,
          method: "paste_restore",
          ...(clipboardRestoreFailed ? { clipboardRestoreFailed: true } : {}),
        };
      }

      return {
        ok: false,
        reason: outcome.reason,
        message: clipboardRestoreFailed
          ? `${outcome.message} Previous clipboard could not be restored automatically.`
          : outcome.message,
        ...(clipboardRestoreFailed ? { clipboardRestoreFailed: true } : {}),
      };
    },
  };
}
