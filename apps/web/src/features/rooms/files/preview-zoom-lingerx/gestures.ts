export const zoomMessage = "linger-preview-zoom";

export function clampZoom(value: number) {
  return Math.min(3, Math.max(0.5, Math.round(value * 100) / 100));
}

export function zoomStep(key: string) {
  if (key === "+" || key === "=") return 0.1;
  if (key === "-") return -0.1;
  if (key === "0") return 0;
  return undefined;
}

// A script-only sandbox cannot bubble input to the host. Forward only local
// zoom commands through the same source-checked relay used for widget sizing.
export const fragmentZoomScript = `
  const sendZoom = payload => parent.postMessage({type:"${zoomMessage}", ...payload}, "*");
  window.addEventListener("keydown", e => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || !["+", "=", "-", "0"].includes(e.key)) return;
    e.preventDefault();
    sendZoom({key:e.key});
  });
  window.addEventListener("wheel", e => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    sendZoom({delta:e.deltaY});
  }, {passive:false});
  let previousScale = 1;
  window.addEventListener("gesturestart", e => { e.preventDefault(); previousScale = 1; });
  window.addEventListener("gesturechange", e => {
    e.preventDefault();
    sendZoom({ratio:e.scale / previousScale});
    previousScale = e.scale;
  });
`;
