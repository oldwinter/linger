import { geoContains, type GeoPermissibleObjects } from "d3-geo";
import { feature } from "topojson-client";

import { numericIsoToAlpha2 } from "./geo-math";

type TopoInput = Parameters<typeof feature>[0];
type TopoObject = Parameters<typeof feature>[1];

export interface CountryFeature {
  readonly type: "Feature";
  readonly id?: string | number;
  readonly alpha2: string | null;
  readonly geometry: GeoJSON.Geometry;
  readonly properties: Record<string, unknown>;
}

export interface WorldRadioAtlasData {
  readonly countries: readonly CountryFeature[];
  readonly countriesCollection: GeoJSON.FeatureCollection;
  readonly landGeometry: GeoPermissibleObjects;
}

let atlasCache: WorldRadioAtlasData | null = null;
let atlasPromise: Promise<WorldRadioAtlasData> | null = null;
let fibonacciDotsCache: readonly (readonly [number, number])[] | null = null;

/**
 * Lazily loads and decodes world-atlas/countries-110m.json (~35 KiB gzipped)
 * into reusable GeoJSON features mapped to 2-letter ISO country codes.
 */
export async function loadWorldRadioAtlas(): Promise<WorldRadioAtlasData> {
  if (atlasCache) return atlasCache;
  if (!atlasPromise) {
    atlasPromise = Promise.all([
      import("world-atlas/countries-110m.json"),
      import("world-atlas/land-110m.json"),
    ]).then(([countriesMod, landMod]) => {
      const countriesTopo = (countriesMod.default ??
        countriesMod) as unknown as TopoInput & {
        objects: { countries: TopoObject };
      };
      const landTopo = (landMod.default ?? landMod) as unknown as TopoInput & {
        objects: { land: TopoObject };
      };
      const collection = feature(
        countriesTopo,
        countriesTopo.objects.countries,
      ) as unknown as GeoJSON.FeatureCollection;
      const landGeometry = feature(
        landTopo,
        landTopo.objects.land,
      ) as unknown as GeoPermissibleObjects;

      const countries: CountryFeature[] = collection.features.map((f) => ({
        type: "Feature",
        id: f.id,
        alpha2: numericIsoToAlpha2(f.id),
        geometry: f.geometry,
        properties: f.properties ?? {},
      }));

      atlasCache = {
        countries,
        countriesCollection: collection,
        landGeometry,
      };
      return atlasCache;
    });
  }
  return await atlasPromise;
}

/**
 * Generates and caches a 2.2-degree Fibonacci sphere dot lattice filtered to
 * land polygons for the Dotscape Glass theme. Computed once lazily (~15ms).
 */
export function getFibonacciLandDots(
  atlas: WorldRadioAtlasData,
): readonly (readonly [number, number])[] {
  if (fibonacciDotsCache) return fibonacciDotsCache;

  // 4*pi / (2.2 deg)^2 ≈ 8,500 isotropic sphere samples -> ~2,500 crisp land dots.
  const totalSamples = 8_500;
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const dots: [number, number][] = [];

  for (let i = 0; i < totalSamples; i += 1) {
    const y = 1 - (i / (totalSamples - 1)) * 2;
    const lat = Math.asin(Math.max(-1, Math.min(1, y))) * (180 / Math.PI);
    const theta = goldenAngle * i;
    const lon = ((((theta * (180 / Math.PI)) % 360) + 540) % 360) - 180;
    if (geoContains(atlas.landGeometry, [lon, lat])) {
      dots.push([lon, lat]);
    }
  }

  fibonacciDotsCache = dots;
  return fibonacciDotsCache;
}

export function findCountryAlpha2AtPoint(
  atlas: WorldRadioAtlasData,
  lon: number,
  lat: number,
): string | null {
  for (const country of atlas.countries) {
    if (!country.alpha2) continue;
    if (geoContains(country, [lon, lat])) {
      return country.alpha2;
    }
  }
  return null;
}
