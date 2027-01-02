import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import {
  windowsPowerShellEnv,
  windowsPowerShellPath,
} from "@linger/service-kit/windows-private";

import type { Logger } from "./log.js";
import { UpdateVerificationError } from "./update-download.js";
import {
  assertCanonicalChildPath,
  getUnpatchedFsPromises,
  realpathNative,
  type UnpatchedFsPromises,
} from "./updater-staged-bundle.js";

const runFile = promisify(execFile);

const BASE_ARGS = ["-NoProfile", "-NonInteractive", "-Command"] as const;
const ISOLATE_PS_MODULE_PATH =
  "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules'); ";
const UTF8_OUTPUT_PREAMBLE =
  "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $OutputEncoding = [Text.UTF8Encoding]::new($false); ";
export const AUTHENTICODE_SCRIPT = `${ISOLATE_PS_MODULE_PATH}${UTF8_OUTPUT_PREAMBLE}$sig = Get-AuthenticodeSignature -LiteralPath $env:LINGER_APP_SIGNATURE_EXE; [PSCustomObject]@{ Status = [string]$sig.Status; Subject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { '' }; Issuer = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Issuer } else { '' }; Thumbprint = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Thumbprint } else { '' } } | ConvertTo-Json -Compress`;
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
  readonly fs?: UnpatchedFsPromises;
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
          encoding: "utf8",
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
  fsOps: UnpatchedFsPromises,
): Promise<readonly { readonly label: string; readonly path: string }[]> {
  const resolvedTarget = path.resolve(stagedTarget);
  const info = await fsOps.lstat(resolvedTarget).catch(() => undefined);
  if (!info || info.isSymbolicLink()) {
    throw new UpdateVerificationError(
      "Staged Windows update target is missing or invalid",
    );
  }
  if (info.isFile()) {
    if (info.nlink !== 1) {
      throw new UpdateVerificationError(
        "Staged Windows setup installer must not be hard-linked",
      );
    }
    if (process.platform === "win32") {
      try {
        const parentReal = await realpathNative(
          path.dirname(resolvedTarget),
          fsOps,
        );
        await assertCanonicalChildPath(
          resolvedTarget,
          parentReal,
          fsOps,
          "Staged Windows update target is missing or invalid",
          "win32",
        );
      } catch {
        throw new UpdateVerificationError(
          "Staged Windows update target is missing or invalid",
        );
      }
    }
    return [{ label: "setup installer", path: stagedTarget }];
  }
  if (info.isDirectory()) {
    let stagedReal = resolvedTarget;
    if (process.platform === "win32") {
      try {
        const parentReal = await realpathNative(
          path.dirname(resolvedTarget),
          fsOps,
        );
        stagedReal = await assertCanonicalChildPath(
          resolvedTarget,
          parentReal,
          fsOps,
          "Staged Windows update target is missing or invalid",
          "win32",
        );
      } catch {
        throw new UpdateVerificationError(
          "Staged Windows update target is missing or invalid",
        );
      }
    }
    const resourcesDir = path.join(stagedTarget, "resources");
    const computerDir = path.join(resourcesDir, "computer");
    const launcherDir = path.join(resourcesDir, "launcher");
    const resourcesInfo = await fsOps
      .lstat(resourcesDir)
      .catch(() => undefined);
    if (
      !resourcesInfo ||
      resourcesInfo.isSymbolicLink() ||
      !resourcesInfo.isDirectory()
    ) {
      throw new UpdateVerificationError(
        "Staged Windows resources directory is missing or invalid",
      );
    }
    let resourcesReal = path.resolve(resourcesDir);
    if (process.platform === "win32") {
      try {
        resourcesReal = await assertCanonicalChildPath(
          resourcesDir,
          stagedReal,
          fsOps,
          "Staged Windows resources directory is missing or invalid",
          "win32",
        );
      } catch {
        throw new UpdateVerificationError(
          "Staged Windows resources directory is missing or invalid",
        );
      }
    }
    const computerInfo = await fsOps.lstat(computerDir).catch(() => undefined);
    if (
      !computerInfo ||
      computerInfo.isSymbolicLink() ||
      !computerInfo.isDirectory()
    ) {
      throw new UpdateVerificationError(
        "Staged Windows helper directory is missing or invalid",
      );
    }
    let computerReal = path.resolve(computerDir);
    if (process.platform === "win32") {
      try {
        computerReal = await assertCanonicalChildPath(
          computerDir,
          resourcesReal,
          fsOps,
          "Staged Windows helper directory is missing or invalid",
          "win32",
        );
      } catch {
        throw new UpdateVerificationError(
          "Staged Windows helper directory is missing or invalid",
        );
      }
    }
    const launcherDirInfo = await fsOps
      .lstat(launcherDir)
      .catch(() => undefined);
    if (
      !launcherDirInfo ||
      launcherDirInfo.isSymbolicLink() ||
      !launcherDirInfo.isDirectory()
    ) {
      throw new UpdateVerificationError(
        "Staged Windows launcher directory is missing or invalid",
      );
    }
    let launcherDirReal = path.resolve(launcherDir);
    if (process.platform === "win32") {
      try {
        launcherDirReal = await assertCanonicalChildPath(
          launcherDir,
          resourcesReal,
          fsOps,
          "Staged Windows launcher directory is missing or invalid",
          "win32",
        );
      } catch {
        throw new UpdateVerificationError(
          "Staged Windows launcher directory is missing or invalid",
        );
      }
    }
    const exePath = path.join(stagedTarget, "LingerX.exe");
    const helperPath = path.join(computerDir, "linger-computer-daemon.exe");
    const launcherPath = path.join(launcherDir, "LingerX.exe");
    const cliShimPath = path.join(launcherDir, "linger-cli.exe");
    const [exeInfo, helperInfo, launcherInfo, cliShimInfo] = await Promise.all([
      fsOps.lstat(exePath).catch(() => undefined),
      fsOps.lstat(helperPath).catch(() => undefined),
      fsOps.lstat(launcherPath).catch(() => undefined),
      fsOps.lstat(cliShimPath).catch(() => undefined),
    ]);
    if (!exeInfo || exeInfo.isSymbolicLink() || !exeInfo.isFile()) {
      throw new UpdateVerificationError(
        "Staged Windows app executable is missing or invalid",
      );
    }
    if (exeInfo.nlink !== 1) {
      throw new UpdateVerificationError(
        "Staged Windows app executable must not be hard-linked",
      );
    }
    if (!helperInfo || helperInfo.isSymbolicLink() || !helperInfo.isFile()) {
      throw new UpdateVerificationError(
        "Staged Windows update helper is missing or invalid",
      );
    }
    if (helperInfo.nlink !== 1) {
      throw new UpdateVerificationError(
        "Staged Windows update helper must not be hard-linked",
      );
    }
    if (
      !launcherInfo ||
      launcherInfo.isSymbolicLink() ||
      !launcherInfo.isFile()
    ) {
      throw new UpdateVerificationError(
        "Staged Windows thin launcher is missing or invalid",
      );
    }
    if (launcherInfo.nlink !== 1) {
      throw new UpdateVerificationError(
        "Staged Windows thin launcher must not be hard-linked",
      );
    }
    if (cliShimInfo) {
      if (cliShimInfo.isSymbolicLink() || !cliShimInfo.isFile()) {
        throw new UpdateVerificationError("Staged Windows CLI shim is invalid");
      }
      if (cliShimInfo.nlink !== 1) {
        throw new UpdateVerificationError(
          "Staged Windows CLI shim must not be hard-linked",
        );
      }
    }
    if (process.platform === "win32") {
      try {
        await assertCanonicalChildPath(
          exePath,
          stagedReal,
          fsOps,
          "Staged Windows app executable is missing or invalid",
          "win32",
        );
      } catch {
        throw new UpdateVerificationError(
          "Staged Windows app executable is missing or invalid",
        );
      }
      try {
        await assertCanonicalChildPath(
          helperPath,
          computerReal,
          fsOps,
          "Staged Windows update helper is missing or invalid",
          "win32",
        );
      } catch {
        throw new UpdateVerificationError(
          "Staged Windows update helper is missing or invalid",
        );
      }
      try {
        await assertCanonicalChildPath(
          launcherPath,
          launcherDirReal,
          fsOps,
          "Staged Windows thin launcher is missing or invalid",
          "win32",
        );
      } catch {
        throw new UpdateVerificationError(
          "Staged Windows thin launcher is missing or invalid",
        );
      }
      if (cliShimInfo) {
        try {
          await assertCanonicalChildPath(
            cliShimPath,
            launcherDirReal,
            fsOps,
            "Staged Windows CLI shim is invalid",
            "win32",
          );
        } catch {
          throw new UpdateVerificationError(
            "Staged Windows CLI shim is invalid",
          );
        }
      }
    }
    return [
      { label: "LingerX.exe", path: exePath },
      { label: "resources/launcher/LingerX.exe", path: launcherPath },
      ...(cliShimInfo
        ? [{ label: "resources/launcher/linger-cli.exe", path: cliShimPath }]
        : []),
      { label: "update helper", path: helperPath },
    ];
  }
  throw new UpdateVerificationError(
    "Staged Windows update target is not a file or directory",
  );
}

function normalizeCertificateField(
  value: string | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function normalizeThumbprint(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toUpperCase();
  return trimmed || undefined;
}

interface VerifiedWindowsSignerIdentity {
  readonly subject: string;
  readonly issuer: string;
  readonly thumbprint: string;
}

function requireValidSignerIdentity(
  info: WindowsAuthenticodeDetails,
  targetDescription: string,
): VerifiedWindowsSignerIdentity {
  const subject = normalizeCertificateField(info.subject);
  const issuer = normalizeCertificateField(info.issuer);
  const thumbprint = normalizeThumbprint(info.thumbprint);
  if (!subject || !issuer || !thumbprint) {
    throw new UpdateVerificationError(
      `${targetDescription} signature is missing subject, issuer, or thumbprint`,
    );
  }
  return { subject, issuer, thumbprint };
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
 * - Every `Valid` host or staged binary signature must carry non-empty
 *   `Subject`, `Issuer`, and `Thumbprint` metadata; missing or blank fields
 *   always fail closed.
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
 * - When `runningExecutable` is omitted, every staged binary must be `Valid`
 *   with complete certificate metadata.
 */
export async function verifyWindowsAppBundleSignature(
  stagedTarget: string,
  runningExecutable?: string,
  runProbe: WindowsAuthenticodeRunner = defaultWindowsAuthenticodeRunner,
  options: VerifyWindowsAppSignatureOptions = {},
): Promise<void> {
  const fsOps = options.fs ?? getUnpatchedFsPromises();
  const targets = await resolveWindowsSignatureTargets(stagedTarget, fsOps);
  const allowedThumbprints = new Set(
    (options.allowedThumbprints ?? [])
      .map((item) => normalizeThumbprint(item))
      .filter((item): item is string => item !== undefined),
  );

  let requireSigned = true;
  let expectedSigner: VerifiedWindowsSignerIdentity | undefined;

  if (runningExecutable !== undefined) {
    const runningInfo = await runProbe(runningExecutable);
    if (runningInfo.status === "Valid") {
      expectedSigner = requireValidSignerIdentity(
        runningInfo,
        "Running Windows executable",
      );
      requireSigned = true;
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
      const stagedSigner = requireValidSignerIdentity(
        stagedInfo,
        `Staged Windows ${target.label}`,
      );
      if (expectedSigner !== undefined) {
        if (stagedSigner.subject !== expectedSigner.subject) {
          throw new UpdateVerificationError(
            `Staged Windows ${target.label} signing subject does not match the running app`,
          );
        }
        if (stagedSigner.issuer !== expectedSigner.issuer) {
          throw new UpdateVerificationError(
            `Staged Windows ${target.label} signing issuer does not match the running app`,
          );
        }
        const thumbprintMatches =
          stagedSigner.thumbprint === expectedSigner.thumbprint ||
          allowedThumbprints.has(stagedSigner.thumbprint);
        if (!thumbprintMatches) {
          throw new UpdateVerificationError(
            `Staged Windows ${target.label} signing certificate thumbprint does not match the running app`,
          );
        }
      } else if (
        allowedThumbprints.size > 0 &&
        !allowedThumbprints.has(stagedSigner.thumbprint)
      ) {
        throw new UpdateVerificationError(
          `Staged Windows ${target.label} signing certificate thumbprint is not allowlisted`,
        );
      }
    } else if (stagedInfo.status === "Valid") {
      const stagedSigner = requireValidSignerIdentity(
        stagedInfo,
        `Staged Windows ${target.label}`,
      );
      if (
        allowedThumbprints.size > 0 &&
        !allowedThumbprints.has(stagedSigner.thumbprint)
      ) {
        throw new UpdateVerificationError(
          `Staged Windows ${target.label} signing certificate thumbprint is not allowlisted`,
        );
      }
    }
  }
}
