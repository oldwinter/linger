// RAM-only buffer for the single most recent fallback dictation string
// (Guard 4). Strictly never writes to disk, config, SQLite, or logs, and
// overwrites its backing byte buffer with zeros on clear, disable, or quit.

import type {
  GlobalDictationBlockedReason,
  GlobalDictationCopyResult,
} from "../../shared/global-dictation-api.js";

export interface GlobalDictationClipboard {
  readText(): string | Promise<string>;
  writeText(text: string): void | Promise<void>;
  availableFormats?(): readonly string[] | Promise<readonly string[]>;
}

export interface LastDictationMemoryMetadata {
  readonly storedAtMs: number;
  readonly reason: GlobalDictationBlockedReason;
}

export interface LastDictationMemoryBufferOptions {
  /** Optional allocator hook for deterministic zeroization tests. */
  readonly allocate?: (byteLength: number) => Uint8Array;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export class LastDictationMemoryBuffer {
  readonly #allocate: (byteLength: number) => Uint8Array;
  #bytes: Uint8Array | null = null;
  #charCount = 0;
  #reason: GlobalDictationBlockedReason | null = null;
  #storedAtMs: number | null = null;

  constructor(options?: LastDictationMemoryBufferOptions) {
    this.#allocate = options?.allocate ?? ((size) => new Uint8Array(size));
  }

  store(text: string, meta: LastDictationMemoryMetadata): void {
    this.zeroize();
    if (!text) return;
    const encoded = textEncoder.encode(text);
    const backing = this.#allocate(encoded.byteLength);
    backing.set(encoded);
    encoded.fill(0);
    this.#bytes = backing;
    this.#charCount = text.length;
    this.#reason = meta.reason;
    this.#storedAtMs = meta.storedAtMs;
  }

  hasValue(): boolean {
    return this.#bytes !== null && this.#bytes.byteLength > 0;
  }

  charCount(): number {
    return this.#charCount;
  }

  reason(): GlobalDictationBlockedReason | null {
    return this.#reason;
  }

  storedAtMs(): number | null {
    return this.#storedAtMs;
  }

  async copyToClipboard(
    clipboard: GlobalDictationClipboard | undefined,
  ): Promise<GlobalDictationCopyResult> {
    if (!this.#bytes || this.#bytes.byteLength === 0) {
      return {
        ok: false,
        copiedChars: 0,
        hasLastDictation: false,
        error: "No recent dictation is stored in memory.",
      };
    }
    if (!clipboard) {
      return {
        ok: false,
        copiedChars: 0,
        hasLastDictation: true,
        error: "System clipboard is unavailable.",
      };
    }
    try {
      const decoded = textDecoder.decode(this.#bytes);
      await clipboard.writeText(decoded);
      return {
        ok: true,
        copiedChars: this.#charCount,
        hasLastDictation: true,
      };
    } catch {
      return {
        ok: false,
        copiedChars: 0,
        hasLastDictation: true,
        error: "Failed to write last dictation to the clipboard.",
      };
    }
  }

  zeroize(): boolean {
    const hadValue = this.hasValue();
    if (this.#bytes) {
      this.#bytes.fill(0);
      this.#bytes = null;
    }
    this.#charCount = 0;
    this.#reason = null;
    this.#storedAtMs = null;
    return hadValue;
  }
}
