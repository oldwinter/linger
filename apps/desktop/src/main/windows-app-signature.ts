import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import {
  windowsPowerShellEnv,
  windowsPowerShellPath,
} from "@linger/service-kit/windows-private";

import { UpdateVerificationError } from "./update-download.js";

const runFile = promisify(execFile);

const BASE_ARGS = ["-NoProfile", "-NonInteractive", "-Command"] as const;
const ISOLATE_PS_MODULE_PATH =
  "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules'); ";
const AUTHENTICODE_SCRIPT = `${ISOLATE_PS_MODULE_PATH}$sig = Get-AuthenticodeSignature -LiteralPath $env:LINGER_APP_SIGNATURE_EXE; [PSCustomObject]@{ Status = [string]$sig.Status; Subject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { '' }; Thumbprint = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Thumbprint } else { '' } } | ConvertTo-Json -Compress`;
const AUTHENTICODE_TIMEOUT_MS = 30_000;

export interface WindowsAuthenticodeDetails {
  readonly status: string;
  readonly subject: string | undefined;
  readonly thumbprint: string | undefined;
}

export type WindowsAuthenticodeRunner = (
  exePath: string,
) => Promise<WindowsAuthenticodeDetails>;

export function parseWindowsAuthenticodeSignature(
  stdout: string,
): WindowsAuthenticodeDetails {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new UpdateVerificationError(
      "Windows Authenticode signature probe returned invalid JSON",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UpdateVerificationError(
      "Windows Authenticode signature probe returned invalid output",
    );
  }
  const record = parsed as {
    readonly Status?: unknown;
    readonly Subject?: unknown;
    readonly Thumbprint?: unknown;
  };
  const status = typeof record.Status === "string" ? record.Status.trim() : "";
  if (!status) {
    throw new UpdateVerificationError(
      "Windows Authenticode signature probe omitted status",
    );
  }
  const subjectRaw =
    typeof record.Subject === "string" ? record.Subject.trim() : "";
  const thumbprintRaw =
    typeof record.Thumbprint === "string"
      ? record.Thumbprint.trim().toUpperCase()
      : "";
  return {
    status,
    subject: subjectRaw || undefined,
    thumbprint: thumbprintRaw || undefined,
  };
}

export const defaultWindowsAuthenticodeRunner: WindowsAuthenticodeRunner =
  async (exePath) => {
    try {
      const { stdout } = await runFile(
        windowsPowerShellPath(process.env),
        [...BASE_ARGS, AUTHENTICODE_SCRIPT],
        {
          env: {
            ...windowsPowerShellEnv(process.env),
            LINGER_APP_SIGNATURE_EXE: exePath,
          },
          timeout: AUTHENTICODE_TIMEOUT_MS,
          windowsHide: true,
        },
      );
      return parseWindowsAuthenticodeSignature(String(stdout ?? ""));
    } catch (error) {
      if (error instanceof UpdateVerificationError) throw error;
      throw new UpdateVerificationError(
        "Windows Authenticode signature verification failed",
      );
    }
  };

async function resolveWindowsSignatureTargets(
  stagedTarget: string,
): Promise<readonly { readonly label: string; readonly path: string }[]> {
  const info = await lstat(stagedTarget).catch(() => undefined);
  if (!info || info.isSymbolicLink()) {
    throw new UpdateVerificationError(
      "Staged Windows update target is missing or invalid",
    );
  }
  if (info.isFile()) {
    return [{ label: "setup installer", path: stagedTarget }];
  }
  if (info.isDirectory()) {
    const exePath = path.join(stagedTarget, "LingerX.exe");
    const helperPath = path.join(
      stagedTarget,
      "resources",
      "computer",
      "linger-computer-daemon.exe",
    );
    const [exeInfo, helperInfo] = await Promise.all([
      lstat(exePath).catch(() => undefined),
      lstat(helperPath).catch(() => undefined),
    ]);
    if (!exeInfo || exeInfo.isSymbolicLink() || !exeInfo.isFile()) {
      throw new UpdateVerificationError(
        "Staged Windows app executable is missing or invalid",
      );
    }
    if (!helperInfo || helperInfo.isSymbolicLink() || !helperInfo.isFile()) {
      throw new UpdateVerificationError(
        "Staged Windows update helper is missing or invalid",
      );
    }
    return [
      { label: "LingerX.exe", path: exePath },
      { label: "update helper", path: helperPath },
    ];
  }
  throw new UpdateVerificationError(
    "Staged Windows update target is not a file or directory",
  );
}

/**
 * Verifies Authenticode signatures on a staged Windows update (either a staged
 * portable archive directory containing `LingerX.exe` and
 * `resources/computer/linger-computer-daemon.exe`, or a staged setup `.exe`),
 * mirroring macOS `verifyMacAppBundleSignature`:
 * - Any corrupt, tampered, untrusted, or unreadable signature always fails
 *   closed (`UpdateVerificationError`).
 * - When `runningExecutable` is Authenticode-signed (`Status === "Valid"`),
 *   every staged binary must also be `Valid` and match the exact signer
 *   `Subject` (blocking unsigned downgrades and publisher substitution).
 * - When `runningExecutable` is explicitly `NotSigned` (unsigned local/CI
 *   build), staged binaries must be either `Valid` or `NotSigned` (never
 *   `HashMismatch` / `NotTrusted` / `UnknownError`).
 * - When `runningExecutable` is omitted, every staged binary must be `Valid`.
 */
export async function verifyWindowsAppBundleSignature(
  stagedTarget: string,
  runningExecutable?: string,
  runProbe: WindowsAuthenticodeRunner = defaultWindowsAuthenticodeRunner,
): Promise<void> {
  const targets = await resolveWindowsSignatureTargets(stagedTarget);

  let requireSigned = true;
  let expectedSubject: string | undefined;

  if (runningExecutable !== undefined) {
    const runningInfo = await runProbe(runningExecutable);
    if (runningInfo.status === "Valid") {
      if (!runningInfo.subject) {
        throw new UpdateVerificationError(
          "Running Windows executable signature has no signer subject",
        );
      }
      requireSigned = true;
      expectedSubject = runningInfo.subject;
    } else if (runningInfo.status === "NotSigned") {
      requireSigned = false;
    } else {
      throw new UpdateVerificationError(
        `Running Windows executable failed Authenticode inspection (${runningInfo.status})`,
      );
    }
  }

  for (const target of targets) {
    const stagedInfo = await runProbe(target.path);
    if (requireSigned) {
      if (stagedInfo.status !== "Valid") {
        throw new UpdateVerificationError(
          `Staged Windows ${target.label} failed Authenticode verification (${stagedInfo.status})`,
        );
      }
      if (!stagedInfo.subject) {
        throw new UpdateVerificationError(
          `Staged Windows ${target.label} signature has no signer subject`,
        );
      }
      if (
        expectedSubject !== undefined &&
        stagedInfo.subject !== expectedSubject
      ) {
        throw new UpdateVerificationError(
          `Staged Windows ${target.label} signing subject does not match the running app`,
        );
      }
    } else if (stagedInfo.status === "Valid") {
      if (!stagedInfo.subject) {
        throw new UpdateVerificationError(
          `Staged Windows ${target.label} signature has no signer subject`,
        );
      }
    } else if (stagedInfo.status !== "NotSigned") {
      throw new UpdateVerificationError(
        `Staged Windows ${target.label} failed Authenticode verification (${stagedInfo.status})`,
      );
    }
  }
}
