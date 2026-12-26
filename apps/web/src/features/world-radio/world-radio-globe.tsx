import { geoCircle, geoGraticule10, geoOrthographic, geoPath } from "d3-geo";
import { memo, useEffect, useRef, useState } from "react";

import { computeSubsolarPoint, findNearestStation } from "./geo-math";
import type {
  WorldRadioFavoriteStation,
  WorldRadioResolvedGlobeTheme,
  WorldRadioStation,
} from "./types";
import {
  findCountryAlpha2AtPoint,
  getFibonacciLandDots,
  loadWorldRadioAtlas,
  type WorldRadioAtlasData,
} from "./world-radio-atlas";
import { WORLD_RADIO_THEME_PALETTES } from "./world-radio-themes";

export interface WorldRadioGlobeProps {
  readonly stations: readonly WorldRadioStation[];
  readonly favorites?: readonly WorldRadioFavoriteStation[];
  readonly activeStation: WorldRadioStation | null;
  readonly theme: WorldRadioResolvedGlobeTheme;
  readonly countryLock?: string | null;
  readonly favoritesOnly?: boolean;
  readonly interactive?: boolean;
  readonly showReticle?: boolean;
  readonly compact?: boolean;
  readonly active?: boolean;
  readonly externalRotationLon?: number | null;
  readonly onRotationChange?: (lon: number, lat: number) => void;
  readonly onSelectStation?: (station: WorldRadioStation) => void;
  readonly onClickCountry?: (countryCode: string) => void;
  readonly ariaLabel: string;
}

const DEG_TO_RAD = Math.PI / 180;
const GRATICULE = geoGraticule10();

function isPointVisible(
  lon: number,
  lat: number,
  rotLon: number,
  rotLat: number,
): boolean {
  const lambda = lon * DEG_TO_RAD;
  const phi = lat * DEG_TO_RAD;
  const centerLambda = -rotLon * DEG_TO_RAD;
  const centerPhi = -rotLat * DEG_TO_RAD;
  const cosAngle =
    Math.sin(centerPhi) * Math.sin(phi) +
    Math.cos(centerPhi) * Math.cos(phi) * Math.cos(lambda - centerLambda);
  return cosAngle > 0.02;
}

function isInDaylight(
  lon: number,
  lat: number,
  sunLon: number,
  sunLat: number,
): boolean {
  const cosAngle =
    Math.sin(lat * DEG_TO_RAD) * Math.sin(sunLat * DEG_TO_RAD) +
    Math.cos(lat * DEG_TO_RAD) *
      Math.cos(sunLat * DEG_TO_RAD) *
      Math.cos((lon - sunLon) * DEG_TO_RAD);
  return cosAngle >= 0;
}

function normalizeLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

function clampLat(lat: number): number {
  return Math.max(-72, Math.min(72, lat));
}

function prefersReducedMotion(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Artistic Canvas2D d3-geo Orthographic Globe for World Radio.
 * Supports Nocturne Brass, Dotscape Glass (2.2-deg Fibonacci land dot lattice),
 * and Porcelain Ink themes, astronomical solar terminator, inertial spin & zoom,
 * central magnetic reticle snap, click-on-country locking, and strict zero-leak
 * RAF + canvas memory release on unmount, close, or hidden visibility.
 */
let globeRenderObserverForTest: (() => void) | null = null;

export function setWorldRadioGlobeRenderObserverForTest(
  observer: (() => void) | null,
): void {
  globeRenderObserverForTest = observer;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    globeRenderObserverForTest = null;
  });
}

export const WorldRadioGlobe = memo(function WorldRadioGlobe(
  props: WorldRadioGlobeProps,
) {
  const {
    active = true,
    activeStation,
    ariaLabel,
    compact = false,
    countryLock = null,
    externalRotationLon = null,
    favorites = [],
    favoritesOnly = false,
    interactive = true,
    onClickCountry,
    onRotationChange,
    onSelectStation,
    showReticle = false,
    stations,
    theme,
  } = props;
  const lastObservedPropsRef = useRef<WorldRadioGlobeProps | null>(null);
  if (
    import.meta.env.MODE === "test" &&
    globeRenderObserverForTest &&
    lastObservedPropsRef.current !== props
  ) {
    lastObservedPropsRef.current = props;
    globeRenderObserverForTest();
  }
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [atlas, setAtlas] = useState<WorldRadioAtlasData | null>(null);
  const [hoveredCity, setHoveredCity] = useState<string | null>(null);

  const rotationRef = useRef<[number, number]>([
    activeStation ? -activeStation.lon : -139.69,
    activeStation ? clampLat(-activeStation.lat) : -35.68,
  ]);
  const targetRotationRef = useRef<[number, number] | null>(null);
  const velocityRef = useRef<[number, number]>([0, 0]);
  const zoomRef = useRef<number>(1);
  const draggingRef = useRef(false);
  const dragMovedRef = useRef(false);
  const dragStartRef = useRef<[number, number]>([0, 0]);
  const lastPointerRef = useRef<[number, number]>([0, 0]);
  const rafRef = useRef<number | null>(null);
  const drawRef = useRef<() => void>(() => {});
  const scheduleFrameRef = useRef<() => void>(() => {});
  const propsRef = useRef({
    active,
    activeStation,
    atlas,
    compact,
    countryLock,
    favorites,
    favoritesOnly,
    onClickCountry,
    onRotationChange,
    onSelectStation,
    showReticle,
    stations,
    theme,
  });

  useEffect(() => {
    propsRef.current = {
      active,
      activeStation,
      atlas,
      compact,
      countryLock,
      favorites,
      favoritesOnly,
      onClickCountry,
      onRotationChange,
      onSelectStation,
      showReticle,
      stations,
      theme,
    };
  });

  // Load world-atlas lazily only when mounted & active.
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void loadWorldRadioAtlas().then((loaded) => {
      if (!cancelled) setAtlas(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [active]);

  // Smoothly fly globe to newly tuned station.
  useEffect(() => {
    if (!activeStation || draggingRef.current) return;
    const targetLon = normalizeLon(-activeStation.lon);
    const targetLat = clampLat(-activeStation.lat);
    if (prefersReducedMotion()) {
      rotationRef.current = [targetLon, targetLat];
      targetRotationRef.current = null;
      drawRef.current();
    } else {
      targetRotationRef.current = [targetLon, targetLat];
    }
  }, [activeStation]);

  // Sync longitude when user scrubs the Braun/OB-4 shortwave vernier dial.
  useEffect(() => {
    if (externalRotationLon === null || draggingRef.current) return;
    rotationRef.current = [
      normalizeLon(-externalRotationLon),
      rotationRef.current[1],
    ];
    targetRotationRef.current = null;
    drawRef.current();
  }, [externalRotationLon]);

  // Primary render & lifecycle controller with strict zero-leak teardown.
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const releaseCanvas = () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      canvas.width = 0;
      canvas.height = 0;
    };

    if (!active) {
      releaseCanvas();
      return releaseCanvas;
    }

    const renderFrame = () => {
      if (
        !propsRef.current.active ||
        (typeof document !== "undefined" &&
          document.visibilityState === "hidden")
      ) {
        releaseCanvas();
        return;
      }

      const rect = container.getBoundingClientRect();
      const width = Math.max(120, Math.floor(rect.width));
      const height = Math.max(120, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      const targetW = Math.floor(width * dpr);
      const targetH = Math.floor(height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const current = propsRef.current;
      const palette = WORLD_RADIO_THEME_PALETTES[current.theme];
      const [rotLon, rotLat] = rotationRef.current;
      const baseRadius =
        Math.min(width, height) * (current.compact ? 0.42 : 0.385);
      const radius = baseRadius * zoomRef.current;
      const cx = width / 2;
      const cy = height / 2;

      const projection = geoOrthographic()
        .translate([cx, cy])
        .scale(radius)
        .rotate([rotLon, rotLat, 0])
        .clipAngle(90);
      const path = geoPath(projection, ctx);

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      // Sphere ocean fill
      const sphereGrad = ctx.createRadialGradient(
        cx - radius * 0.25,
        cy - radius * 0.25,
        radius * 0.1,
        cx,
        cy,
        radius,
      );
      sphereGrad.addColorStop(0, palette.oceanCenter);
      sphereGrad.addColorStop(1, palette.oceanEdge);

      ctx.beginPath();
      path({ type: "Sphere" });
      ctx.fillStyle = sphereGrad;
      ctx.fill();

      // Clip interior layers to globe disk
      ctx.save();
      ctx.beginPath();
      path({ type: "Sphere" });
      ctx.clip();

      // Fine cartographic graticule
      ctx.beginPath();
      path(GRATICULE);
      ctx.strokeStyle = palette.graticule;
      ctx.lineWidth = current.compact ? 0.45 : 0.6;
      ctx.stroke();

      const now = new Date();
      const sun = computeSubsolarPoint(now);

      // Continents: Dotscape Glass uses pre-baked 2.2-deg Fibonacci land dots;
      // Nocturne Brass & Porcelain Ink draw architectural filled vector landmasses.
      if (current.atlas) {
        if (current.theme === "dotscape-glass") {
          // Subtle country fills for locked region + quiet outline
          if (current.countryLock) {
            for (const c of current.atlas.countries) {
              if (c.alpha2 === current.countryLock) {
                ctx.beginPath();
                path(c);
                ctx.fillStyle = palette.lockedCountryFill;
                ctx.fill();
                ctx.strokeStyle = palette.lockedCountryStroke;
                ctx.lineWidth = 0.9;
                ctx.stroke();
              }
            }
          }
          ctx.beginPath();
          path(current.atlas.countriesCollection);
          ctx.strokeStyle = palette.landStroke;
          ctx.lineWidth = 0.5;
          ctx.stroke();

          const dots = getFibonacciLandDots(current.atlas);
          const dotSize = current.compact ? 1.05 : 1.55;
          const dayPath = new Path2D();
          const nightPath = new Path2D();
          for (let i = 0; i < dots.length; i += 1) {
            const dot = dots[i]!;
            if (!isPointVisible(dot[0], dot[1], rotLon, rotLat)) continue;
            const projected = projection([dot[0], dot[1]]);
            if (!projected) continue;
            const targetPath = isInDaylight(dot[0], dot[1], sun.lon, sun.lat)
              ? dayPath
              : nightPath;
            targetPath.rect(
              projected[0] - dotSize * 0.5,
              projected[1] - dotSize * 0.5,
              dotSize,
              dotSize,
            );
          }
          ctx.fillStyle = palette.landDotDay;
          ctx.fill(dayPath);
          ctx.fillStyle = palette.landDotNight;
          ctx.fill(nightPath);
        } else {
          ctx.beginPath();
          path(current.atlas.countriesCollection);
          ctx.fillStyle = palette.landFill;
          ctx.fill();
          ctx.strokeStyle = palette.landStroke;
          ctx.lineWidth = current.compact ? 0.55 : 0.72;
          ctx.stroke();

          if (current.countryLock) {
            for (const c of current.atlas.countries) {
              if (c.alpha2 === current.countryLock) {
                ctx.beginPath();
                path(c);
                ctx.fillStyle = palette.lockedCountryFill;
                ctx.fill();
                ctx.strokeStyle = palette.lockedCountryStroke;
                ctx.lineWidth = 1.1;
                ctx.stroke();
              }
            }
          }
        }
      }

      // Real-time astronomical solar day/night terminator
      const antipodeLon = normalizeLon(sun.lon + 180);
      const antipodeLat = -sun.lat;
      const nightPoly = geoCircle()
        .center([antipodeLon, antipodeLat])
        .radius(90)();
      ctx.beginPath();
      path(nightPoly);
      ctx.fillStyle = palette.nightOverlay;
      ctx.fill();
      ctx.strokeStyle = palette.terminatorStroke;
      ctx.lineWidth = 0.85;
      ctx.setLineDash(current.theme === "porcelain-ink" ? [3, 4] : []);
      ctx.stroke();
      ctx.setLineDash([]);

      // Station micro-dots (thinned gracefully by stride for smooth 60fps Canvas2D)
      const favIds = new Set(current.favorites.map((f) => f.id));
      const drawList = current.favoritesOnly
        ? current.favorites
        : current.stations;
      const maxDots = current.compact ? 650 : 1_800;
      const stride = Math.max(1, Math.ceil(drawList.length / maxDots));

      ctx.fillStyle = palette.stationDot;
      for (let i = 0; i < drawList.length; i += stride) {
        const s = drawList[i]!;
        if (s.lat === 0 && s.lon === 0) continue;
        if (!isPointVisible(s.lon, s.lat, rotLon, rotLat)) continue;
        const p = projection([s.lon, s.lat]);
        if (!p) continue;
        const isFav = favIds.has(s.id);
        if (isFav) continue;
        const r = current.compact ? 1.05 : 1.35;
        ctx.beginPath();
        ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
        ctx.fill();
      }

      // Favorite pin diamonds
      if (current.favorites.length > 0) {
        ctx.fillStyle = palette.favoritePin;
        for (const fav of current.favorites) {
          if (fav.lat === 0 && fav.lon === 0) continue;
          if (!isPointVisible(fav.lon, fav.lat, rotLon, rotLat)) continue;
          const p = projection([fav.lon, fav.lat]);
          if (!p) continue;
          const sz = current.compact ? 2.4 : 3.4;
          ctx.beginPath();
          ctx.moveTo(p[0], p[1] - sz);
          ctx.lineTo(p[0] + sz, p[1]);
          ctx.lineTo(p[0], p[1] + sz);
          ctx.lineTo(p[0] - sz, p[1]);
          ctx.closePath();
          ctx.fill();
        }
      }

      // Active tuned station marker (crisp concentric architectural rings, zero neon blur)
      if (
        current.activeStation &&
        !(current.activeStation.lat === 0 && current.activeStation.lon === 0) &&
        isPointVisible(
          current.activeStation.lon,
          current.activeStation.lat,
          rotLon,
          rotLat,
        )
      ) {
        const p = projection([
          current.activeStation.lon,
          current.activeStation.lat,
        ]);
        if (p) {
          ctx.beginPath();
          ctx.arc(p[0], p[1], current.compact ? 6.5 : 9.5, 0, Math.PI * 2);
          ctx.strokeStyle = palette.activeRing;
          ctx.lineWidth = 1;
          ctx.stroke();

          ctx.beginPath();
          ctx.arc(p[0], p[1], current.compact ? 2.6 : 3.6, 0, Math.PI * 2);
          ctx.fillStyle = palette.activeDot;
          ctx.fill();
        }
      }

      ctx.restore();

      // Precision outer rim hairline
      ctx.beginPath();
      path({ type: "Sphere" });
      ctx.strokeStyle = palette.rimStroke;
      ctx.lineWidth = 1;
      ctx.stroke();

      // 44px ultra-thin central magnetic reticle (Break Stage mode)
      if (current.showReticle) {
        const rr = 22;
        ctx.save();
        ctx.strokeStyle = palette.reticleStroke;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, rr, 0, Math.PI * 2);
        ctx.stroke();
        // Cardinal hairline ticks
        const tick = 5;
        ctx.beginPath();
        ctx.moveTo(cx - rr - tick, cy);
        ctx.lineTo(cx - rr + 3, cy);
        ctx.moveTo(cx + rr - 3, cy);
        ctx.lineTo(cx + rr + tick, cy);
        ctx.moveTo(cx, cy - rr - tick);
        ctx.lineTo(cx, cy - rr + 3);
        ctx.moveTo(cx, cy + rr - 3);
        ctx.lineTo(cx, cy + rr + tick);
        ctx.stroke();
        ctx.restore();
      }

      ctx.restore();
    };

    drawRef.current = renderFrame;

    const tick = () => {
      rafRef.current = null;
      if (
        !propsRef.current.active ||
        (typeof document !== "undefined" &&
          document.visibilityState === "hidden")
      ) {
        releaseCanvas();
        return;
      }

      let needsNextFrame = false;

      if (targetRotationRef.current) {
        const [curLon, curLat] = rotationRef.current;
        const [tgtLon, tgtLat] = targetRotationRef.current;
        const dLon = normalizeLon(tgtLon - curLon);
        const dLat = tgtLat - curLat;
        if (Math.abs(dLon) < 0.08 && Math.abs(dLat) < 0.08) {
          rotationRef.current = [tgtLon, tgtLat];
          targetRotationRef.current = null;
        } else {
          rotationRef.current = [
            normalizeLon(curLon + dLon * 0.14),
            clampLat(curLat + dLat * 0.14),
          ];
          needsNextFrame = true;
        }
        propsRef.current.onRotationChange?.(
          normalizeLon(-rotationRef.current[0]),
          -rotationRef.current[1],
        );
      } else if (!draggingRef.current) {
        const [vx, vy] = velocityRef.current;
        if (Math.abs(vx) > 0.02 || Math.abs(vy) > 0.02) {
          rotationRef.current = [
            normalizeLon(rotationRef.current[0] + vx),
            clampLat(rotationRef.current[1] + vy),
          ];
          velocityRef.current = [vx * 0.91, vy * 0.91];
          propsRef.current.onRotationChange?.(
            normalizeLon(-rotationRef.current[0]),
            -rotationRef.current[1],
          );
          needsNextFrame = true;
        } else if (vx !== 0 || vy !== 0) {
          velocityRef.current = [0, 0];
          // Magnetic reticle snap on drag deceleration settle
          if (
            propsRef.current.showReticle &&
            propsRef.current.onSelectStation
          ) {
            const centerLon = normalizeLon(-rotationRef.current[0]);
            const centerLat = -rotationRef.current[1];
            const pool = propsRef.current.favoritesOnly
              ? propsRef.current.favorites
              : propsRef.current.stations;
            const nearest = findNearestStation(pool, centerLat, centerLon, 18);
            if (nearest && nearest.id !== propsRef.current.activeStation?.id) {
              propsRef.current.onSelectStation(nearest);
            }
          }
        }
      }

      renderFrame();
      if (needsNextFrame) {
        rafRef.current = requestAnimationFrame(tick);
      }
    };

    const scheduleFrame = () => {
      if (rafRef.current === null && propsRef.current.active) {
        rafRef.current = requestAnimationFrame(tick);
      }
    };

    scheduleFrame();

    const resizeObserver =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => scheduleFrame())
        : null;
    resizeObserver?.observe(container);

    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        releaseCanvas();
      } else if (propsRef.current.active) {
        scheduleFrame();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    scheduleFrameRef.current = scheduleFrame;

    return () => {
      scheduleFrameRef.current = () => {};
      resizeObserver?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      releaseCanvas();
    };
  }, [active]);

  // Schedule a repaint (without tearing down Canvas or ResizeObserver) when visual data changes.
  useEffect(() => {
    if (!active) return;
    scheduleFrameRef.current();
  }, [
    active,
    activeStation,
    atlas,
    compact,
    countryLock,
    externalRotationLon,
    favorites,
    favoritesOnly,
    showReticle,
    stations,
    theme,
  ]);

  function scheduleRender(): void {
    scheduleFrameRef.current();
  }

  function invertCanvasPoint(
    clientX: number,
    clientY: number,
  ): [number, number] | null {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const width = rect.width;
    const height = rect.height;
    const radius =
      Math.min(width, height) * (compact ? 0.42 : 0.385) * zoomRef.current;
    const dx = x - width / 2;
    const dy = y - height / 2;
    if (dx * dx + dy * dy > radius * radius) return null;

    const projection = geoOrthographic()
      .translate([width / 2, height / 2])
      .scale(radius)
      .rotate([rotationRef.current[0], rotationRef.current[1], 0])
      .clipAngle(90);
    const inverted = projection.invert?.([x, y]);
    if (
      !inverted ||
      !Number.isFinite(inverted[0]) ||
      !Number.isFinite(inverted[1])
    ) {
      return null;
    }
    return [inverted[0], inverted[1]];
  }

  function handlePointerDown(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!interactive) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    draggingRef.current = true;
    dragMovedRef.current = false;
    targetRotationRef.current = null;
    velocityRef.current = [0, 0];
    dragStartRef.current = [event.clientX, event.clientY];
    lastPointerRef.current = [event.clientX, event.clientY];
  }

  function handlePointerMove(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!interactive) return;
    if (draggingRef.current) {
      const dx = event.clientX - lastPointerRef.current[0];
      const dy = event.clientY - lastPointerRef.current[1];
      lastPointerRef.current = [event.clientX, event.clientY];

      if (
        Math.hypot(
          event.clientX - dragStartRef.current[0],
          event.clientY - dragStartRef.current[1],
        ) > 4
      ) {
        dragMovedRef.current = true;
      }

      const sensitivity = 0.28 / Math.max(0.75, zoomRef.current);
      const dLon = dx * sensitivity;
      const dLat = -dy * sensitivity;
      rotationRef.current = [
        normalizeLon(rotationRef.current[0] + dLon),
        clampLat(rotationRef.current[1] + dLat),
      ];
      velocityRef.current = [dLon * 0.75, dLat * 0.75];
      onRotationChange?.(
        normalizeLon(-rotationRef.current[0]),
        -rotationRef.current[1],
      );
      scheduleRender();
      return;
    }

    // Quiet hover city cue without forcing re-render of canvas
    const coords = invertCanvasPoint(event.clientX, event.clientY);
    if (!coords) {
      if (hoveredCity !== null) setHoveredCity(null);
      return;
    }
    const pool = favoritesOnly ? favorites : stations;
    const near = findNearestStation(pool, coords[1], coords[0], 4.5);
    const label = near ? `${near.city} \u00b7 ${near.countryCode}` : null;
    if (label !== hoveredCity) setHoveredCity(label);
  }

  function handlePointerUp(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!interactive || !draggingRef.current) return;
    draggingRef.current = false;
    event.currentTarget.releasePointerCapture?.(event.pointerId);

    if (!dragMovedRef.current) {
      // Crisp click: select nearby station or lock clicked country polygon
      const coords = invertCanvasPoint(event.clientX, event.clientY);
      if (coords) {
        const pool = favoritesOnly ? favorites : stations;
        const nearStation = findNearestStation(pool, coords[1], coords[0], 5.5);
        if (nearStation && onSelectStation && !compact) {
          onSelectStation(nearStation);
          return;
        }
        if (atlas && onClickCountry) {
          const alpha2 = findCountryAlpha2AtPoint(atlas, coords[0], coords[1]);
          if (alpha2) {
            onClickCountry(alpha2);
            return;
          }
        }
        if (nearStation && onSelectStation) {
          onSelectStation(nearStation);
        }
      }
      return;
    }

    // Trigger inertial decay + reticle snap
    if (
      Math.abs(velocityRef.current[0]) < 0.05 &&
      Math.abs(velocityRef.current[1]) < 0.05
    ) {
      velocityRef.current = [0.001, 0];
    }
    scheduleRender();
  }

  function handlePointerCancel(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    dragMovedRef.current = false;
    velocityRef.current = [0, 0];
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      }
    } catch {
      // Pointer capture may already have been released.
    }
  }

  // Attach native non-passive wheel listener so preventDefault() never warns
  // or leaks scroll to the underlying page.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !interactive || compact) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.07 : 0.93;
      zoomRef.current = Math.max(0.78, Math.min(2.8, zoomRef.current * factor));
      scheduleFrameRef.current();
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      canvas.removeEventListener("wheel", onWheel);
    };
  }, [compact, interactive]);

  function handleKeyDown(event: React.KeyboardEvent<HTMLCanvasElement>) {
    if (!interactive) return;
    const step = 8;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      rotationRef.current = [
        normalizeLon(rotationRef.current[0] + step),
        rotationRef.current[1],
      ];
      onRotationChange?.(
        normalizeLon(-rotationRef.current[0]),
        -rotationRef.current[1],
      );
      scheduleRender();
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      rotationRef.current = [
        normalizeLon(rotationRef.current[0] - step),
        rotationRef.current[1],
      ];
      onRotationChange?.(
        normalizeLon(-rotationRef.current[0]),
        -rotationRef.current[1],
      );
      scheduleRender();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      rotationRef.current = [
        rotationRef.current[0],
        clampLat(rotationRef.current[1] - step),
      ];
      scheduleRender();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      rotationRef.current = [
        rotationRef.current[0],
        clampLat(rotationRef.current[1] + step),
      ];
      scheduleRender();
    } else if (event.key === "Enter" && showReticle && onSelectStation) {
      const centerLon = normalizeLon(-rotationRef.current[0]);
      const centerLat = -rotationRef.current[1];
      const nearest = findNearestStation(stations, centerLat, centerLon, 45);
      if (nearest) onSelectStation(nearest);
    }
  }

  return (
    <div
      className={
        compact ? "wr-globe-box wr-globe-box--compact" : "wr-globe-box"
      }
      data-globe-theme={theme}
      ref={containerRef}
    >
      <canvas
        aria-label={ariaLabel}
        className="wr-globe-canvas"
        data-testid={
          compact ? "world-radio-mini-globe" : "world-radio-stage-globe"
        }
        onKeyDown={handleKeyDown}
        onLostPointerCapture={handlePointerCancel}
        onPointerCancel={handlePointerCancel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        ref={canvasRef}
        role="img"
        tabIndex={interactive ? 0 : -1}
      />
      {hoveredCity && !compact ? (
        <div className="wr-globe-hover-pill" aria-hidden="true">
          {hoveredCity}
        </div>
      ) : null}
    </div>
  );
});
