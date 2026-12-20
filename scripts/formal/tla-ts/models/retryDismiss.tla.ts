// library-folder-listing:252-327. During a retry, only the retry buttons
// are disabled. Dismiss one is available iff at least two failures remain.
// A=1 (retry target), B=2 and C=4. Failures remain in tenant state.
// use-my-documents-uploads.ts:115,138,202-203,240-255,291-293
let phase = 0,
  visible = 0,
  dismissed = 0;
export function initialBatchFails(size: 2 | 3) {
  if (phase !== 0) return;
  visible = size === 3 ? 7 : 3;
  phase = 1;
}
export function retryA() {
  if (phase !== 1 || !(visible & 1)) return;
  visible = visible & ~1;
  phase = 2;
}
export function dismissError() {
  if (!visible) return;
  dismissed |= visible & 6;
  visible = 0;
}
export function dismissOne(other: 2 | 4) {
  if (!(visible & other) || !(visible & ~other)) return;
  visible &= ~other;
  dismissed |= other;
}
export function finishA(ok: boolean) {
  if (phase !== 2) return;
  const failures = visible | (ok ? 0 : 1);
  if (failures) visible = failures;
  phase = 3;
}
export const dismissedOthersStayGone = () => (visible & dismissed) === 0;
