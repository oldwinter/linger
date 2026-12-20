// A drop owns the tenant from tryStart through finish. 0 idle, 1 reading,
// 2 uploading, 3 complete, 4 rejected. A and B run in separate views.
let a = 0,
  b = 0,
  active = false;
export function dropA() {
  if (a !== 0) return;
  a = active ? 4 : 1;
  active = true;
}
export function dropB() {
  if (b !== 0) return;
  b = active ? 4 : 1;
  active = true;
}
export function filesReadA(ok: boolean) {
  if (a !== 1) return;
  a = ok ? 2 : 3;
  if (!ok) active = false;
}
export function filesReadB(ok: boolean) {
  if (b !== 1) return;
  b = ok ? 2 : 3;
  if (!ok) active = false;
}
export function doneA() {
  if (a !== 2) return;
  a = 3;
  active = false;
}
export function doneB() {
  if (b !== 2) return;
  b = 3;
  active = false;
}
export const oneBatchPerTenant = () => a !== 2 || b !== 2;
export const activeWhileUploading = () => active || (a !== 2 && b !== 2);
export const singleOwner = () => {
  const owners = (a === 1 || a === 2 ? 1 : 0) + (b === 1 || b === 2 ? 1 : 0);
  return owners === (active ? 1 : 0);
};
