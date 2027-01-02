import type { BigIntStats } from "node:fs";

import {
  readConfinedRegularFileSync,
  statConfinedRegularFileSync,
  type ConfinedReadResult,
  type ConfinedStatResult,
  type PinnedParentDir,
} from "../confined-file-io.js";
import { hasAsciiControlChars } from "../confined-path-pin.js";

const MAX_OMLX_DESCRIPTOR_BYTES = 64 * 1024;
const MAX_OMLX_API_KEY_FILE_BYTES = 8 * 1024;

const OMLX_DESCRIPTOR_OPTS = {
  maxBytes: MAX_OMLX_DESCRIPTOR_BYTES,
  allowEmpty: false,
  label: "oMLX descriptor",
} as const;

const OMLX_API_KEY_OPTS = {
  maxBytes: MAX_OMLX_API_KEY_FILE_BYTES,
  allowEmpty: false,
  label: "oMLX API key file",
} as const;

export interface OmlxFileFingerprint {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly parentCanonicalPath?: string;
  readonly parentDev?: bigint;
  readonly parentIno?: bigint;
}

export function omlxFileFingerprint(
  stat: BigIntStats,
  parent?: PinnedParentDir,
): OmlxFileFingerprint {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
    ...(parent
      ? {
          parentCanonicalPath: parent.canonicalPath,
          parentDev: parent.dev,
          parentIno: parent.ino,
        }
      : {}),
  };
}

export function sameOmlxFileFingerprint(
  left: OmlxFileFingerprint | undefined,
  right: OmlxFileFingerprint | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.parentCanonicalPath === right.parentCanonicalPath &&
    left.parentDev === right.parentDev &&
    left.parentIno === right.parentIno
  );
}

export function statConfinedOmlxDescriptorSync(
  descriptorPath: string,
): ConfinedStatResult | undefined {
  const trimmed = descriptorPath.trim();
  if (!trimmed || hasAsciiControlChars(trimmed)) return undefined;
  try {
    return statConfinedRegularFileSync(trimmed, OMLX_DESCRIPTOR_OPTS);
  } catch {
    return undefined;
  }
}

export function readConfinedOmlxDescriptorSync(
  descriptorPath: string,
  pinnedParent?: PinnedParentDir,
): ConfinedReadResult | undefined {
  const trimmed = descriptorPath.trim();
  if (!trimmed || hasAsciiControlChars(trimmed)) return undefined;
  try {
    return readConfinedRegularFileSync(trimmed, {
      ...OMLX_DESCRIPTOR_OPTS,
      ...(pinnedParent ? { pinnedParent } : {}),
    });
  } catch {
    return undefined;
  }
}

export function statConfinedOmlxApiKeyFingerprintSync(
  keyFilePath: string,
  confinedRoot: PinnedParentDir,
): OmlxFileFingerprint | undefined {
  const trimmed = keyFilePath.trim();
  if (!trimmed || hasAsciiControlChars(trimmed)) return undefined;
  try {
    const res = statConfinedRegularFileSync(trimmed, {
      ...OMLX_API_KEY_OPTS,
      confinedRoot,
    });
    return omlxFileFingerprint(res.stat, res.pinnedParent);
  } catch {
    return undefined;
  }
}

export function readConfinedOmlxApiKeyFileSync(
  keyFilePath: string,
  confinedRoot: PinnedParentDir,
): { readonly apiKey?: string; readonly fingerprint?: OmlxFileFingerprint } {
  const trimmed = keyFilePath.trim();
  if (!trimmed || hasAsciiControlChars(trimmed)) return {};
  try {
    const result = readConfinedRegularFileSync(trimmed, {
      ...OMLX_API_KEY_OPTS,
      confinedRoot,
    });
    const raw = result.content.trim();
    const apiKey = raw && !hasAsciiControlChars(raw) ? raw : undefined;
    return {
      apiKey,
      fingerprint: omlxFileFingerprint(result.stat, result.pinnedParent),
    };
  } catch {
    return {};
  }
}
