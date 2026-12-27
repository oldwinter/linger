import { LoadingManager, type Group } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { withLocalPreloadRetry } from "@/app/vite-preload-recovery";
import { figureUrl } from "./figures";

// Each caller owns the full-scale scene, including its materials and geometry.
// These GLBs are self-contained. Reject external references even inside a model.
export async function loadFigure(id: string): Promise<Group> {
  const asset = figureUrl(id);
  if (!asset) throw Error("Unknown figure");
  const manager = new LoadingManager().setURLModifier((url) => {
    if (url !== asset || new URL(url, location.href).origin !== location.origin)
      throw Error("Only bundled figures are allowed");
    return url;
  });
  const loader = new GLTFLoader(manager);
  if (id !== "band_01" && id !== "beat_12" && id !== "note_01") {
    const { MeshoptDecoder } = await withLocalPreloadRetry(
      () => import("three/examples/jsm/libs/meshopt_decoder.module.js"),
    );
    loader.setMeshoptDecoder(MeshoptDecoder);
  }
  return (await loader.loadAsync(asset)).scene;
}
