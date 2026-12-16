import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FlutedRibbonRenderer,
  SHADER_PRESETS,
  renderFlutedWallpaperDataURL,
} from "./wrapped-shaders";

function createMockCanvas2DContext(drawnTexts: string[]) {
  const gradient = { addColorStop: vi.fn() };
  return {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    arcTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    drawImage: vi.fn(),
    createLinearGradient: vi.fn(() => gradient),
    createRadialGradient: vi.fn(() => gradient),
    measureText: vi.fn((text: string) => ({ width: text.length * 14 })),
    fillText: vi.fn((text: string) => {
      drawnTexts.push(String(text));
    }),
  } as unknown as CanvasRenderingContext2D;
}

describe("WebGL shaders, reduced motion, context loss & 2D fallback invariants", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("synchronously paints updated target palette under immediate mode, cleans up GL buffers/programs, and handles context loss/restore", () => {
    const loseContext = vi.fn();
    const deleteBuffer = vi.fn();
    const deleteProgram = vi.fn();
    const deleteShader = vi.fn();
    const uniform3fv = vi.fn();
    const drawArrays = vi.fn();
    const fakeGL = {
      VERTEX_SHADER: 35633,
      FRAGMENT_SHADER: 35632,
      COMPILE_STATUS: 35713,
      LINK_STATUS: 35714,
      ARRAY_BUFFER: 34962,
      STATIC_DRAW: 35044,
      FLOAT: 5126,
      TRIANGLE_STRIP: 5,
      createShader: vi.fn(() => ({})),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn(() => true),
      deleteShader,
      createProgram: vi.fn(() => ({})),
      attachShader: vi.fn(),
      detachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: vi.fn(() => true),
      deleteProgram,
      createBuffer: vi.fn(() => ({})),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      deleteBuffer,
      getAttribLocation: vi.fn(() => 0),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      getUniformLocation: vi.fn((_p: unknown, name: string) => name),
      viewport: vi.fn(),
      useProgram: vi.fn(),
      uniform1f: vi.fn(),
      uniform2f: vi.fn(),
      uniform3fv,
      drawArrays,
      isContextLost: vi.fn(() => false),
      getExtension: vi.fn(() => ({ loseContext })),
    } as unknown as WebGLRenderingContext;

    const canvas = document.createElement("canvas");
    vi.spyOn(canvas, "getContext").mockImplementation((kind: string) =>
      kind === "webgl" ? fakeGL : null,
    );

    const renderer = new FlutedRibbonRenderer(canvas, SHADER_PRESETS.rhythm);
    expect(renderer.needs2DFallback()).toBe(false);
    // Shaders deleted immediately after linking.
    expect(deleteShader).toHaveBeenCalledTimes(2);

    // P1-7: immediate config update (prefers-reduced-motion) immediately syncs and renders target colorA.
    renderer.setConfig(SHADER_PRESETS.local, true);
    expect(uniform3fv).toHaveBeenCalledWith(
      "uColorA",
      SHADER_PRESETS.local.colorA,
    );
    expect(drawArrays).toHaveBeenCalledTimes(1);

    // P1-8: webglcontextlost calls preventDefault and pauses draws until webglcontextrestored.
    const lostEvent = new Event("webglcontextlost", { cancelable: true });
    canvas.dispatchEvent(lostEvent);
    expect(lostEvent.defaultPrevented).toBe(true);
    renderer.render(0.016);
    expect(drawArrays).toHaveBeenCalledTimes(1);

    canvas.dispatchEvent(new Event("webglcontextrestored"));
    expect(drawArrays).toHaveBeenCalledTimes(2);

    renderer.dispose();
    expect(deleteBuffer).toHaveBeenCalledTimes(1);
    expect(deleteProgram).toHaveBeenCalledTimes(1);
    expect(loseContext).toHaveBeenCalledTimes(1);
  });

  it("never calls getContext('2d') on a WebGL-bound canvas after shader compile failure and outputs exact 2560x1440 fallback PNG", () => {
    const loseContext = vi.fn();
    const brokenGL = {
      VERTEX_SHADER: 35633,
      FRAGMENT_SHADER: 35632,
      COMPILE_STATUS: 35713,
      createShader: vi.fn(() => ({})),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn(() => false),
      deleteShader: vi.fn(),
      bindBuffer: vi.fn(),
      useProgram: vi.fn(),
      isContextLost: vi.fn(() => false),
      getExtension: vi.fn(() => ({ loseContext })),
    } as unknown as WebGLRenderingContext;

    // 1. Live renderer flags needs2DFallback() without requesting 2d on the same canvas.
    const liveCanvas = document.createElement("canvas");
    const liveGetContext = vi
      .spyOn(liveCanvas, "getContext")
      .mockImplementation((kind: string) =>
        kind === "webgl" ? brokenGL : null,
      );
    const liveRenderer = new FlutedRibbonRenderer(
      liveCanvas,
      SHADER_PRESETS.intro,
    );
    expect(liveRenderer.needs2DFallback()).toBe(true);
    expect(liveGetContext).toHaveBeenCalledWith("webgl", expect.any(Object));
    expect(liveGetContext).not.toHaveBeenCalledWith("2d");
    liveRenderer.dispose();

    // 2. Offscreen wallpaper export allocates a brand-new 2560x1440 canvas for 2D fallback.
    const seenCanvases: HTMLCanvasElement[] = [];
    const drawnTexts: string[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      function (this: HTMLCanvasElement, kind: string) {
        if (!seenCanvases.includes(this)) {
          seenCanvases.push(this);
        }
        const idx = seenCanvases.indexOf(this) + 1;
        if (idx === 1 && kind === "webgl") return brokenGL;
        if (idx === 1 && kind === "2d") {
          throw new Error("Must never request 2d on WebGL-bound canvas");
        }
        if (idx === 2 && kind === "2d") {
          return createMockCanvas2DContext(drawnTexts);
        }
        return null;
      } as typeof HTMLCanvasElement.prototype.getContext,
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
    );

    const dataUrl = renderFlutedWallpaperDataURL(
      SHADER_PRESETS.summary,
      2560,
      1440,
    );
    expect(dataUrl).toBe("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==");
    expect(seenCanvases).toHaveLength(2);
    expect(seenCanvases[1]!.width).toBe(2560);
    expect(seenCanvases[1]!.height).toBe(1440);

    // 3. R2-P2-2: null createBuffer() AND thrown drawArrays() BOTH release GL resources + loseContext and fall back to fresh 2D canvas.
    for (const mode of ["nullBuffer", "drawThrows"] as const) {
      vi.restoreAllMocks();
      const modeCanvases: HTMLCanvasElement[] = [];
      const modeTexts: string[] = [];
      const modeLose = vi.fn();
      const modeDeleteProgram = vi.fn();
      const modeDeleteBuffer = vi.fn();
      const mockProgram = {} as WebGLProgram;
      const mockBuffer = {} as WebGLBuffer;
      const faultyGL = {
        VERTEX_SHADER: 35633,
        FRAGMENT_SHADER: 35632,
        COMPILE_STATUS: 35713,
        LINK_STATUS: 35714,
        ARRAY_BUFFER: 34962,
        STATIC_DRAW: 35044,
        FLOAT: 5126,
        TRIANGLE_STRIP: 5,
        isContextLost: vi.fn(() => false),
        createShader: vi.fn(() => ({})),
        shaderSource: vi.fn(),
        compileShader: vi.fn(),
        getShaderParameter: vi.fn(() => true),
        deleteShader: vi.fn(),
        createProgram: vi.fn(() => mockProgram),
        attachShader: vi.fn(),
        detachShader: vi.fn(),
        linkProgram: vi.fn(),
        getProgramParameter: vi.fn(() => true),
        deleteProgram: modeDeleteProgram,
        createBuffer: vi.fn(() => (mode === "nullBuffer" ? null : mockBuffer)),
        bindBuffer: vi.fn(),
        bufferData: vi.fn(),
        deleteBuffer: modeDeleteBuffer,
        getAttribLocation: vi.fn(() => 0),
        enableVertexAttribArray: vi.fn(),
        vertexAttribPointer: vi.fn(),
        viewport: vi.fn(),
        useProgram: vi.fn(),
        getUniformLocation: vi.fn(() => ({})),
        uniform1f: vi.fn(),
        uniform2f: vi.fn(),
        uniform3fv: vi.fn(),
        drawArrays: vi.fn(() => {
          if (mode === "drawThrows") {
            throw new Error("GPU draw fault");
          }
        }),
        getExtension: vi.fn(() => ({ loseContext: modeLose })),
      } as unknown as WebGLRenderingContext;

      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
        function (this: HTMLCanvasElement, kind: string) {
          if (!modeCanvases.includes(this)) modeCanvases.push(this);
          const idx = modeCanvases.indexOf(this) + 1;
          if (idx === 1 && kind === "webgl") return faultyGL;
          if (idx === 2 && kind === "2d") {
            return createMockCanvas2DContext(modeTexts);
          }
          return null;
        } as typeof HTMLCanvasElement.prototype.getContext,
      );
      vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
      );

      const fallbackUrl = renderFlutedWallpaperDataURL(
        SHADER_PRESETS.summary,
        2560,
        1440,
      );
      expect(fallbackUrl).toBe(
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
      );
      expect(modeCanvases).toHaveLength(2);
      expect(modeDeleteProgram).toHaveBeenCalledWith(mockProgram);
      if (mode === "drawThrows") {
        expect(modeDeleteBuffer).toHaveBeenCalledWith(mockBuffer);
      }
      expect(modeLose).toHaveBeenCalledTimes(1);
    }
  });
});
