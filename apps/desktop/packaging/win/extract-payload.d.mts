export declare const ZSTD_WINDOW_LOG_MAX: 27;

export declare function normalizeSafeRelativePath(rawName: string): string;

export interface ExtractPayloadOptions {
  payloadPath: string;
  destDir: string;
  expectedSha256?: string;
  requiredFiles?: readonly string[];
  onProgress?: ((percent: number) => void) | null;
}

export interface ExtractPayloadResult {
  extractedFiles: number;
  extractedBytes: number;
  sha256: string;
}

export declare function extractPayloadArchive(
  options?: ExtractPayloadOptions,
): Promise<ExtractPayloadResult>;
