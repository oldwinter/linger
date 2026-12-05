export const PI_MAX_INVALID_TOOL_CALL_RETRIES: number;

export interface ToolCallingRegressionCase {
  id: string;
  category: string;
  title: string;
  run: () => Promise<void>;
}

export interface ToolCallingCaseResult {
  id: string;
  category: string;
  title: string;
  passed: boolean;
  durationMs: number;
  error?: string;
}

export interface ToolCallingCategoryStats {
  total: number;
  passed: number;
  failed: number;
}

export interface ToolCallingRegressionSummary {
  total: number;
  passed: number;
  failed: number;
  passRate: number;
  durationMs: number;
  byCategory: Record<string, ToolCallingCategoryStats>;
  cases: ToolCallingCaseResult[];
}

export class PiStreamingMarkupFilter {
  push(chunk: string): string;
  flush(): string;
}

export function filterPiStreamChunks(chunks: readonly string[]): string;

export const TOOL_CALLING_REGRESSION_CASES: readonly ToolCallingRegressionCase[];

export function runPiLocalToolCallingRegressionSuite(): Promise<ToolCallingRegressionSummary>;
