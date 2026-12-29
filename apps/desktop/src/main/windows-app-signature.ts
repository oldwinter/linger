import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import {
  windowsPowerShellEnv,
  windowsPowerShellPath,
} from "@linger/service-kit/windows-private";

import type { Logger } from "./log.js";
import { UpdateVerificationError } from "./update-download.js";

const runFile = promisify(execFile);

const BASE_ARGS = ["-NoProfile", "-NonInteractive", "-Command"] as const;
const ISOLATE_PS_MODULE_PATH =
  "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules'); ";
const AUTHENTICODE_SCRIPT = `${ISOLATE_PS_MODULE_PATH}$sig = Get-AuthenticodeSignature -LiteralPath $env:LINGER_APP_SIGNATURE_EXE; [PSCustomObject]@{ Status = [string]$sig.Status; Subject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { '' }; Issuer = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Issuer } else { '' }; Thumbprint = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Thumbprint } else { '' } } | ConvertTo-Json -Compress`;
const AUTHENTICODE_TIMEOUT_MS = 30_000;

export const MAX_SIGNATURE_OUTPUT_BYTES = 1024 * 1024;

export interface WindowsAuthenticodeDetails {
  readonly status: string;
  readonly subject: string | undefined;
  readonly issuer?: string | undefined;
  readonly thumbprint: string | undefined;
}

export type WindowsAuthenticodeRunner = (
  exePath: string,
) => Promise<WindowsAuthenticodeDetails>;

export interface VerifyWindowsAppSignatureOptions {
  /**
   * When true, unconditionally requires every staged binary to have a `Valid`
   * Authenticode signature even if `runningExecutable` is `NotSigned`.
   */
  readonly requireSigned?: boolean;
  /**
   * Optional uppercase SHA-1/SHA-256 certificate thumbprint allowlist for
   * explicit code-signing certificate rotation with matching `Subject` and
   * `Issuer`.
   */
  readonly allowedThumbprints?: readonly string[];
  readonly log?: Logger;
}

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
    readonly Issuer?: unknown;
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
  const issuerRaw =
    typeof record.Issuer === "string" ? record.Issuer.trim() : "";
  const thumbprintRaw =
    typeof record.Thumbprint === "string"
      ? record.Thumbprint.trim().toUpperCase()
      : "";
  return {
    status,
    subject: subjectRaw || undefined,
    issuer: issuerRaw || undefined,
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
          maxBuffer: MAX_SIGNATURE_OUTPUT_BYTES,
          shell: false,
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

function normalizeThumbprint(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toUpperCase();
  return trimmed || undefined;
}

/**
 * Verifies Authenticode signatures on a staged Windows update (either a staged
 * portable archive directory containing `LingerX.exe` and
 * `resources/computer/linger-computer-daemon.exe`, or a staged setup `.exe`),
 * mirroring macOS `verifyMacAppBundleSignature`:
 * - Any invalid, tampered, untrusted, or unreadable signature (`HashMismatch`,
 *   `NotTrusted`, `UnknownError`, `Incompatible`, `NotSupportedFileFormat`,
 *   etc.) ALWAYS fails closed (`UpdateVerificationError`), regardless of
 *   whether `runningExecutable` is signed.
 * - When `runningExecutable` is Authenticode-signed (`Status === "Valid"`),
 *   every staged binary must also be `Valid` and match `Subject`, `Issuer`,
 *   and `Thumbprint` (or an explicitly allowlisted rotation thumbprint with
 *   matching `Subject` and `Issuer`), never comparing `Subject` alone.
 * - When `runningExecutable` is explicitly `NotSigned` (unsigned local/CI
 *   `package.py` builds where Ed25519 signed manifests + SHA-256 already
 *   enforce provenance), setting `options.requireSigned: true` fails closed
 *   unconditionally; otherwise staged binaries must be strictly `NotSigned`
 *   (or `Valid` with complete certificate metadata and matching
 *   `allowedThumbprints` if supplied), emitting a structured warning when
 *   Authenticode parity is deferred solely because the running binary is
 *   unsigned.
 * - When `runningExecutable` is omitted, every staged binary must be `Valid`.
 */
export async function verifyWindowsAppBundleSignature(
  stagedTarget: string,
  runningExecutable?: string,
  runProbe: WindowsAuthenticodeRunner = defaultWindowsAuthenticodeRunner,
  options: VerifyWindowsAppSignatureOptions = {},
): Promise<void> {
  const targets = await resolveWindowsSignatureTargets(stagedTarget);
  const allowedThumbprints = new Set(
    (options.allowedThumbprints ?? [])
      .map((item) => normalizeThumbprint(item))
      .filter((item): item is string => item !== undefined),
  );

  let requireSigned = true;
  let expectedSubject: string | undefined;
  let expectedIssuer: string | undefined;
  let expectedThumbprint: string | undefined;

  if (runningExecutable !== undefined) {
    const runningInfo = await runProbe(runningExecutable);
    if (runningInfo.status === "Valid") {
      const runningThumbprint = normalizeThumbprint(runningInfo.thumbprint);
      if (!runningInfo.subject || !runningThumbprint) {
        throw new UpdateVerificationError(
          "Running Windows executable signature is missing subject or thumbprint",
        );
      }
      requireSigned = true;
      expectedSubject = runningInfo.subject;
      expectedIssuer = runningInfo.issuer;
      expectedThumbprint = runningThumbprint;
    } else if (runningInfo.status === "NotSigned") {
      if (options.requireSigned === true) {
        requireSigned = true;
      } else {
        requireSigned = false;
        options.log?.warn(
          "update.windows_authenticode_deferred_unsigned_host",
          {
            reason: "running_executable_not_signed",
            running_executable: path.basename(runningExecutable),
            staged_targets: targets.map((target) => target.label),
          },
        );
      }
    } else {
      throw new UpdateVerificationError(
        `Running Windows executable failed Authenticode inspection (${runningInfo.status})`,
      );
    }
  }

  for (const target of targets) {
    const stagedInfo = await runProbe(target.path);
    if (stagedInfo.status !== "Valid" && stagedInfo.status !== "NotSigned") {
      throw new UpdateVerificationError(
        `Staged Windows ${target.label} failed Authenticode verification (${stagedInfo.status})`,
      );
    }
    if (requireSigned) {
      if (stagedInfo.status !== "Valid") {
        throw new UpdateVerificationError(
          `Staged Windows ${target.label} failed Authenticode verification (${stagedInfo.status})`,
        );
      }
      const stagedThumbprint = normalizeThumbprint(stagedInfo.thumbprint);
      if (!stagedInfo.subject || !stagedThumbprint) {
        throw new UpdateVerificationError(
          `Staged Windows ${target.label} signature is missing subject or thumbprint`,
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
      if (
        expectedIssuer !== undefined &&
        stagedInfo.issuer !== expectedIssuer
      ) {
        throw new UpdateVerificationError(
          `Staged Windows ${target.label} signing issuer does not match the running app`,
        );
      }
      if (expectedThumbprint !== undefined) {
        const thumbprintMatches =
          stagedThumbprint === expectedThumbprint ||
          allowedThumbprints.has(stagedThumbprint);
        if (!thumbprintMatches) {
          throw new UpdateVerificationError(
            `Staged Windows ${target.label} signing certificate thumbprint does not match the running app`,
          );
        }
      } else if (
        allowedThumbprints.size > 0 &&
        !allowedThumbprints.has(stagedThumbprint)
      ) {
        throw new UpdateVerificationError(
          `Staged Windows ${target.label} signing certificate thumbprint is not allowlisted`,
        );
      }
    } else if (stagedInfo.status === "Valid") {
      const stagedThumbprint = normalizeThumbprint(stagedInfo.thumbprint);
      if (!stagedInfo.subject || !stagedThumbprint) {
        throw new UpdateVerificationError(
          `Staged Windows ${target.label} signature is missing subject or thumbprint`,
        );
      }
      if (
        allowedThumbprints.size > 0 &&
        !allowedThumbprints.has(stagedThumbprint)
      ) {
        throw new UpdateVerificationError(
          `Staged Windows ${target.label} signing certificate thumbprint is not allowlisted`,
        );
      }
    }
  }
}
