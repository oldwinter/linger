// Only URLs enter the module graph. A selection, never the roster, loads a GLB.
const assets = import.meta.glob<string>("./figures/*.glb", {
  import: "default",
  eager: true,
  query: "?url",
});

export function figureUrl(id: string): string | undefined {
  if (!/^(?:band|beat|note)_(?:0[1-9]|1[0-9]|2[0-7])$/.test(id)) return;
  return assets[`./figures/${id}.glb`];
}
