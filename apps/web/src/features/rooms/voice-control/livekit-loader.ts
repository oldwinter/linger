export type LiveKitClientModule = typeof import("livekit-client");

let livekitClientForTest: Partial<LiveKitClientModule> | null = null;

export function setLivekitClientForTest(
  override: Partial<LiveKitClientModule> | null,
) {
  livekitClientForTest = override;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    livekitClientForTest = null;
  });
}

export function loadLivekitClient(): Promise<LiveKitClientModule> {
  if (import.meta.env.MODE === "test" && livekitClientForTest !== null) {
    return Promise.resolve(livekitClientForTest as LiveKitClientModule);
  }
  return import("livekit-client");
}
