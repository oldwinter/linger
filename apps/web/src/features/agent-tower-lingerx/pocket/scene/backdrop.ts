import * as T from "three";

type BlurMesh = T.Mesh<T.PlaneGeometry, T.ShaderMaterial>;

function createBlurMesh(): BlurMesh {
  const mesh = new T.Mesh(
    new T.PlaneGeometry(2, 2),
    new T.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: { room: { value: null }, stepUV: { value: new T.Vector2() } },
      vertexShader: `varying vec2 st;
      void main(){ st=uv; gl_Position=vec4(position.xy,0.,1.); }`,
      fragmentShader: `uniform sampler2D room;
      uniform vec2 stepUV;
      varying vec2 st;
      void main(){
        vec3 c=vec3(0.);
        for(int i=-1;i<=1;i++) for(int j=-1;j<=1;j++){
          float weight=(i==0?2.:1.)*(j==0?2.:1.);
          c+=weight*texture2D(room,st+stepUV*vec2(float(i),float(j))).rgb;
        }
        c*=0.0625;
        float rim=smoothstep(.46,1.,abs(st.y*2.-1.));
        float side=smoothstep(.68,1.,abs(st.x*2.-1.));
        c=mix(c,vec3(dot(c,vec3(.2126,.7152,.0722))),.16);
        gl_FragColor=vec4(c*(1.-.55*rim-.14*side),1.);
      }`,
    }),
  );
  mesh.frustumCulled = false;
  return mesh;
}

// Use the far half of the actual room as a softly focused background. Only
// update this small buffer on camera changes. The foreground stays at native
// resolution, including its original antialiasing and material tone mapping.
export class Backdrop {
  private buffer?: T.WebGLRenderTarget;
  private softened?: T.WebGLRenderTarget;
  private walls = new T.Color();
  private blur?: BlurMesh;
  private view = new T.Matrix4();
  private projection = new T.Matrix4();

  private ensureBlur(): BlurMesh {
    this.blur ??= createBlurMesh();
    return this.blur;
  }

  /**
   * Asynchronously precompile the blur quad shader and the scene's offscreen
   * render-target material variants during an idle slice so entering the first
   * desk or cabinet closeup never blocks the main thread on shader links.
   */
  warmup(renderer: T.WebGLRenderer, scene: T.Scene, camera: T.Camera) {
    const blur = this.ensureBlur();
    const canSwapTarget =
      typeof renderer.getRenderTarget === "function" &&
      typeof renderer.setRenderTarget === "function";
    const prevTarget = canSwapTarget ? renderer.getRenderTarget() : null;
    const tempTarget = canSwapTarget ? new T.WebGLRenderTarget(1, 1) : null;
    try {
      if (tempTarget) renderer.setRenderTarget(tempTarget);
      if (typeof renderer.compileAsync === "function") {
        void renderer.compileAsync(blur, camera).catch(() => {
          // Ignore transient context loss or mock renderer rejections.
        });
        void renderer.compileAsync(scene, camera).catch(() => {
          // Ignore transient context loss or mock renderer rejections.
        });
      } else if (typeof renderer.compile === "function") {
        try {
          renderer.compile(blur, camera);
          renderer.compile(scene, camera);
        } catch {
          // Ignore mock renderer limitations in unit tests.
        }
      }
    } finally {
      if (canSwapTarget) renderer.setRenderTarget(prevTarget);
      tempTarget?.dispose();
    }
  }

  render(
    renderer: T.WebGLRenderer,
    scene: T.Scene,
    camera: T.PerspectiveCamera | T.OrthographicCamera,
    distance: number,
    cabinet: boolean,
  ) {
    const { near, far } = camera;
    const { background, backgroundIntensity } = scene;
    // At the shallow angle of a portrait desk view the top of the rear
    // picture frame is almost half a unit closer than the centre of the wall.
    const split = distance + (cabinet ? 1.02 : 1.18);
    const height = cabinet ? 136 : 256;
    const width = Math.max(
      1,
      Math.min(
        640,
        Math.round(
          (height * renderer.domElement.width) / renderer.domElement.height,
        ),
      ),
    );
    const changed = (m: T.Matrix4, old: T.Matrix4) =>
      m.elements.some((v, i) => Math.abs(v - old.elements[i]!) > 0.0008);
    try {
      if (
        !this.buffer ||
        !this.softened ||
        this.buffer.height !== height ||
        changed(camera.matrixWorld, this.view) ||
        changed(camera.projectionMatrix, this.projection)
      ) {
        const blur = this.ensureBlur();
        this.view.copy(camera.matrixWorld);
        this.projection.copy(camera.projectionMatrix);
        this.buffer ??= new T.WebGLRenderTarget(width, height, { samples: 2 });
        this.buffer.setSize(width, height);
        camera.near = split;
        camera.updateProjectionMatrix();
        // The cutaway exposes the space below the floor on tall displays.
        // Extend the room trim to the edge instead of showing the outdoor sky.
        if (scene.fog)
          scene.background = this.walls
            .set("#926650")
            .lerp(scene.fog.color, 0.68);
        renderer.setRenderTarget(this.buffer);
        renderer.render(scene, camera);
        this.softened ??= new T.WebGLRenderTarget(width, height, {
          depthBuffer: false,
        });
        this.softened.setSize(width, height);
        blur.material.uniforms.room!.value = this.buffer.texture;
        blur.material.uniforms.stepUV!.value.set(1.23 / width, 1.23 / height);
        renderer.setRenderTarget(this.softened);
        renderer.render(blur, camera);
        renderer.setRenderTarget(null);
      }
      camera.near = near;
      camera.far = split;
      camera.updateProjectionMatrix();
      scene.background = this.softened.texture;
      scene.backgroundIntensity = cabinet ? 0.39 : 0.69;
      renderer.render(scene, camera);
    } finally {
      renderer.setRenderTarget(null);
      camera.near = near;
      camera.far = far;
      camera.updateProjectionMatrix();
      scene.background = background;
      scene.backgroundIntensity = backgroundIntensity;
    }
  }

  /**
   * Release render targets when leaving closeup while keeping the blur shader
   * and quad geometry alive for instant, leak-free re-entry.
   */
  release() {
    if (!this.buffer && !this.softened) return;
    this.buffer?.dispose();
    this.softened?.dispose();
    this.buffer = undefined;
    this.softened = undefined;
    if (this.blur) this.blur.material.uniforms.room!.value = null;
  }

  /**
   * Full teardown on controller disposal or WebGL context restore.
   * Subsequent renders lazily recreate the blur quad if needed.
   */
  dispose() {
    this.release();
    if (!this.blur) return;
    this.blur.material.dispose();
    this.blur.geometry.dispose();
    this.blur = undefined;
  }
}
