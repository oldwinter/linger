import * as T from "three";
import { disposeTree } from "../../geometry";
import { clamp } from "./score.js";
const PI = Math.PI,
  tau = 2 * PI;

/** @param {HTMLCanvasElement} canvas @param {WebGL2RenderingContext} gl */
export function studio(canvas, gl) {
  const scene = new T.Scene(),
    cam = new T.PerspectiveCamera(18, 16 / 9, 18, 1200);
  const r = new T.WebGLRenderer({ canvas, context: gl });
  r.toneMapping = T.NeutralToneMapping;
  r.shadowMap.enabled = true;
  r.shadowMap.type = T.PCFShadowMap;
  // Custom latlong light tent. Rectangular reflection cards in linear radiance.
  function environment() {
    const W = 768,
      H = 384,
      data = new Uint16Array(W * H * 4);
    const panel = (a, b, w, h, e, l) => [a, b, w, h, e, l];
    const lights = [
      panel(-0.78, 0.81, 0.64, 0.44, 0.035, [4.7, 4.35, 3.96]),
      panel(1.89, 0.35, 0.18, 0.71, 0.024, [2.8, 3.1, 3.3]),
      panel(-2.53, 0.53, 0.34, 0.49, 0.07, [4, 3.16, 2.35]),
      panel(0.43, 0.08, 0.68, 0.085, 0.016, [1.35, 1.15, 0.96]),
      panel(2.98, 1.17, 1.45, 0.075, 0.02, [3.5, 3.3, 3.2]),
      panel(2.44, 0.24, 0.043, 0.62, 0.037, [5.8, 6.6, 7.1]),
      panel(-1.53, 0.2, 0.035, 0.44, 0.01, [3.6, 3.3, 3.0]),
    ];
    lights.push(
      panel(-2.2, 0.41, 0.09, 0.57, 0.11, [3.4, 4.4, 5.0]),
      panel(-0.14, 1.3, 0.91, 0.08, 0.05, [1.8, 1.73, 1.5]),
      panel(0.82, -0.38, 0.48, 0.105, 0.11, [0.89, 0.5, 0.15]),
    );
    // The rectangular softboxes are separable. Compute azimuth weights
    // once, keeping full precision and panel order until the half-float upload.
    const panels = lights.map(([a, b, w, h, e, l]) => {
      const columns = Float64Array.from({ length: W }, (_, i) => {
        const az = (i / W - 0.5) * tau;
        const dx = Math.abs(((az - a + PI * 3) % tau) - PI);
        return clamp(0.5 - (dx - w) / e);
      });
      return { b, h, e, l, columns };
    });
    const row = new Float64Array(W * 3);
    for (let j = 0; j < H; j++) {
      const el = (j / H - 0.5) * PI;
      const base = 0.049 + 0.08 * Math.max(0, Math.sin(el));
      const rgb =
        el < -0.23 ? [0.082, 0.102, 0.102] : [base * 1.07, base, base * 0.96];
      for (let i = 0; i < row.length; i += 3) {
        row[i] = rgb[0];
        row[i + 1] = rgb[1];
        row[i + 2] = rgb[2];
      }
      for (const { b, h, e, l, columns } of panels) {
        const vertical = clamp(0.5 - (Math.abs(el - b) - h) / e);
        if (!vertical) continue;
        for (let i = 0; i < W; i++) {
          const f = columns[i] * vertical;
          if (f > 0) for (let k = 0; k < 3; k++) row[i * 3 + k] += l[k] * f;
        }
      }
      for (let i = 0; i < W; i++) {
        const p = (j * W + i) * 4;
        for (let k = 0; k < 3; k++)
          data[p + k] = T.DataUtils.toHalfFloat(row[i * 3 + k]);
        data[p + 3] = 15360;
      }
    }
    const tx = new T.DataTexture(data, W, H, T.RGBAFormat, T.HalfFloatType);
    tx.mapping = T.EquirectangularReflectionMapping;
    tx.needsUpdate = true;
    const gen = new T.PMREMGenerator(r);
    try {
      return gen.fromEquirectangular(tx);
    } finally {
      gen.dispose();
      tx.dispose();
    }
  }
  const reflections = environment();
  scene.environment = reflections.texture;
  scene.environmentIntensity = 0.55;
  const key = new T.DirectionalLight(0xfff2e2, 2.48);
  key.position.set(-86, 128, 75);
  key.target.position.set(0, 20, 0);
  scene.add(key, key.target);
  key.castShadow = true;
  const sh = key.shadow,
    sz = 2048;
  Object.assign(sh.camera, {
    near: 25,
    far: 260,
    left: -91,
    right: 91,
    top: 86,
    bottom: -86,
  });
  sh.camera.updateProjectionMatrix();
  sh.mapSize.set(sz, sz);
  sh.normalBias = 0.098;
  sh.bias = -0.00019;
  sh.radius = 5.46;
  sh.intensity = 0.88;
  const rim = new T.DirectionalLight(0xffecd8, 0.49);
  rim.position.set(12, 55, -94);
  scene.add(rim);
  const fill = new T.DirectionalLight(0xcde7fa, 0.32);
  fill.position.set(90, 30, 55);
  scene.add(fill);
  scene.add(new T.HemisphereLight(0xfff5ed, 0x82523f, 0.26));
  {
    const edge = new T.DirectionalLight(0xb9e2fa, 0.64);
    edge.position.set(80, 44, -118);
    scene.add(edge);
    const low = new T.DirectionalLight(0xffcc98, 0.16);
    low.position.set(-12, -45, 20);
    scene.add(low);
  }
  // Matte photographic sweep with a pool of light and two physical scales of contact falloff.
  const sweep = new T.Mesh(
    new T.PlaneGeometry(2, 2),
    new T.ShaderMaterial({
      depthWrite: false,
      uniforms: {
        sky: { value: new T.Color(1, 1, 1) },
        ip: { value: cam.projectionMatrixInverse },
        cw: { value: cam.matrixWorld },
      },
      vertexShader:
        "uniform mat4 ip,cw;varying vec3 ws;void main(){ws=mat3(cw)*(ip*vec4(position.xy,0.,1.)).xyz;gl_Position=vec4(position.xy,.99999,1.);}",
      fragmentShader: `uniform vec3 sky; varying vec3 ws;
 float sd(vec2 p){ vec2 v=abs(p)-vec2(50.,19.);return min(max(v.x,v.y),0.)+length(max(v,0.))-7.; }
 void main(){
 vec3 dir=normalize(ws);
 vec2 p=cameraPosition.xz+dir.xz*cameraPosition.y/max(-dir.y,.001);
 float horizon=1.-smoothstep(0.,.055,-dir.y);
 float halo=exp(-dot((p+vec2(66.,90.))/vec2(168.,142.),(p+vec2(66.,90.))/vec2(168.,142.)));
 float d=max(0.,sd(p));float a=max(0.,sd(p-vec2(12.,-14.)));
 float shadow=(1.-.76*exp(-d*.27))*(1.-.56*exp(-a*.05))*(1.-.28*exp(-max(0.,sd(p+vec2(-3.,3.)))*.083));
 float back=1.-smoothstep(.06,.26,-dir.y);
 vec3 col=vec3(.045,.077,.088)+vec3(.094,.155,.145)*halo;
 col+=vec3(.033,.066,.062)*exp(-4.*dot(dir.xy-vec2(-.21,0.),dir.xy-vec2(-.21,0.)));
 gl_FragColor=vec4(sky*(col+vec3(.028,.044,.045)*back)*mix(shadow,1.,horizon),1.);}`,
    }),
  );
  sweep.frustumCulled = false;
  sweep.renderOrder = -100;
  scene.add(sweep);
  const rt = new T.WebGLRenderTarget(1, 1, {
    type: T.HalfFloatType,
    samples: Math.min(4, gl.getParameter(gl.MAX_SAMPLES)),
    depthTexture: new T.DepthTexture(1, 1),
  });
  const pass = new T.Scene(),
    flat = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const grade = new T.ShaderMaterial({
    uniforms: {
      color: { value: rt.texture },
      depth: { value: rt.depthTexture },
      inv: { value: cam.projectionMatrixInverse },
      px: { value: new T.Vector2() },
      scale: { value: 1 },
      focus: { value: 250 },
      aperture: { value: 0 },
    },
    vertexShader:
      "varying vec2 v; void main(){ v=uv; gl_Position=vec4(position.xy,0.,1.);}",
    fragmentShader: `varying vec2 v;
 uniform sampler2D color, depth;uniform mat4 inv;uniform vec2 px;uniform float scale,focus,aperture;
 vec3 xyz(vec2 uv){vec4 q=inv*vec4(uv*2.-1.,texture2D(depth,uv).r*2.-1.,1.);return q.xyz/q.w;}
 void main(){
 vec3 c=texture2D(color,v).rgb;
 vec3 p=xyz(v);vec3 dx=xyz(v+vec2(px.x,0))-p,dy=xyz(v+vec2(0,px.y))-p;
 vec3 lx=p-xyz(v-vec2(px.x,0)),ly=p-xyz(v-vec2(0,px.y));
 vec3 n=normalize(cross(abs(dx.z)<abs(lx.z)?dx:lx,abs(dy.z)<abs(ly.z)?dy:ly));
 float occ=0.;float jitter=0.43;
 vec2 u=vec2(cos(jitter*6.283),sin(jitter*6.283));
 for(int i=0;i<32;i++){
 float f=(float(i)+.55)/32.;
 vec3 q=xyz(v+px*u*(1.6+scale*(.26+5.8*f*f)/-p.z))-p;
 float d=length(q);occ+=max(0.,dot(n,q)/max(.0001,d)-.075)*(1.-smoothstep(.55,7.5,d));
 u=mat2(-.73737,.67549,-.67549,-.73737)*u;}
 float radius=aperture*abs(1.+focus/p.z)*scale/focus;
 if(radius>.4 && -p.z<1000.){
 vec3 atFocus=c;
 float rr=min(radius,17.);float div=1.;
 for(int j=1;j<=22;j++){
 vec2 dv=px*u*rr*sqrt(float(j)/22.);
 float dist=-xyz(v+dv).z;
 float w=smoothstep(-3.,.5,dist+p.z);
 c+=texture2D(color,v+dv).rgb*w;
 div+=w;u=mat2(-.73737,.67549,-.67549,-.73737)*u;
 }
 c=mix(atFocus,c/div,smoothstep(.4,1.12,radius));
 }
 c*=1.-min(.70,occ*.048);
 vec2 dn=v-.5;c*=1.02-.49*dot(dn,dn);
 gl_FragColor=vec4(clamp(c,vec3(0.),vec3(4.5)),1.);
 #include <tonemapping_fragment>
 #include <colorspace_fragment>
 gl_FragColor.rgb+=(jitter-.5)*.006;
 }`,
  });
  pass.add(new T.Mesh(new T.PlaneGeometry(2, 2), grade));

  // Resolve occlusion and depth of field in linear light. Cap the offscreen area,
  // including on Retina displays, and leave the renderer asleep between gestures.
  const viewport = { height: 1 };
  function resize() {
    const width = Math.max(1, canvas.clientWidth),
      height = Math.max(1, canvas.clientHeight);
    const dpr = Math.min(
      Math.max(
        globalThis.devicePixelRatio || 1,
        (globalThis.navigator.hardwareConcurrency || 1) >= 8 ? 1.5 : 1,
      ),
      2,
      Math.sqrt(2350000 / width / height),
    );
    const w = Math.round(width * dpr),
      h = Math.round(height * dpr);
    r.setSize(w, h, false);
    rt.setSize(w, h);
    viewport.height = height;
    cam.aspect = width / height;
    cam.updateProjectionMatrix();
    grade.uniforms.px.value.set(1 / w, 1 / h);
  }
  function render(focus, aperture) {
    grade.uniforms.focus.value = focus;
    grade.uniforms.aperture.value = aperture;
    grade.uniforms.scale.value =
      rt.height * cam.projectionMatrix.elements[5] * 0.5;
    r.setRenderTarget(rt);
    r.render(scene, cam);
    r.setRenderTarget(null);
    r.render(pass, flat);
  }
  function prepare() {
    // Compile for the same linear target used in render(), so the GPU can
    // link the programs before the first upload and shadow pass.
    r.setRenderTarget(rt);
    r.compile(scene, cam);
    r.setRenderTarget(null);
  }
  function dispose() {
    disposeTree(scene);
    disposeTree(pass);
    rt.dispose();
    reflections.dispose();
    r.dispose();
    if (!gl.isContextLost()) r.forceContextLoss();
  }
  return {
    scene,
    cam,
    viewport,
    prepare,
    render,
    resize,
    dispose,
    sky: sweep.material.uniforms.sky.value,
    rim,
  };
}
