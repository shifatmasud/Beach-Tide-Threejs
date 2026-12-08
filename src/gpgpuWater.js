import * as THREE from 'three';

// =========================================================================
// UNIFIED 256x256 GPGPU 2D WAVE SOLVER & EXACT WATER-SIM CAUSTICS GENERATOR
// Reused from shifatmasud/desert-oasis-threejs (ported from Water-Sim)
// Idle-aware sleep governor (0 GPU cost when calm, instant 60Hz wake on tap/drag)
// =========================================================================

const commonVertexShader = /* glsl */ `
  varying vec2 v_uv;
  void main() {
    v_uv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const dropShaderFs = /* glsl */ `
  uniform sampler2D u_texture;
  uniform vec2 u_center;
  uniform vec2 u_worldSize;
  uniform float u_radius;
  uniform float u_strength;
  varying vec2 v_uv;

  void main() {
    vec4 info = texture2D(u_texture, v_uv);
    float d = length((v_uv - u_center) * u_worldSize);
    float r = d / max(u_radius, 0.01);
    if (r < 2.8) {
      float env = exp(-0.52 * r * r);
      float rings = sin(r * 4.6) * env * smoothstep(0.0, 0.38, r);
      info.g += rings * u_strength;
      info.r += rings * u_strength * 0.30;
    }
    info.r = clamp(info.r, -0.85, 0.85);
    info.g = clamp(info.g, -0.42, 0.42);
    gl_FragColor = info;
  }
`;

const wakeShaderFs = /* glsl */ `
  uniform sampler2D u_texture;
  uniform vec2 u_p0;
  uniform vec2 u_p1;
  uniform vec2 u_worldSize;
  uniform float u_radius;
  uniform float u_strength;
  varying vec2 v_uv;

  void main() {
    vec4 info = texture2D(u_texture, v_uv);
    vec2 p = v_uv * u_worldSize;
    vec2 a = u_p0 * u_worldSize;
    vec2 b = u_p1 * u_worldSize;
    vec2 pa = p - a;
    vec2 ba = b - a;
    float segLen = length(ba);
    float h = clamp(dot(pa, ba) / max(segLen * segLen, 1e-6), 0.0, 1.0);
    float d = length(pa - ba * h);
    float r = d / max(u_radius, 0.01);
    if (r < 2.6) {
      vec2 dir = ba / max(segLen, 1e-5);
      float along = dot(p, dir);
      float env = exp(-0.98 * r * r);
      float chevron = 0.68 + 0.32 * sin(along * 8.5 - d * 10.5);
      float profile = (1.0 - 0.64 * r * r) * env * chevron;
      float tipTaper = smoothstep(0.0, 0.16, h) * mix(1.0, 0.88, smoothstep(0.84, 1.0, h));
      info.g += profile * u_strength * tipTaper;
      info.r += profile * u_strength * 0.22 * tipTaper;
    }
    info.r = clamp(info.r, -0.85, 0.85);
    info.g = clamp(info.g, -0.42, 0.42);
    gl_FragColor = info;
  }
`;

const updateShaderFs = /* glsl */ `
  uniform sampler2D u_texture;
  uniform vec2 u_delta;
  uniform vec2 u_c2;
  uniform float u_damping;
  varying vec2 v_uv;

  void main() {
    vec4 info = texture2D(u_texture, v_uv);
    vec2 dx = vec2(u_delta.x, 0.0);
    vec2 dy = vec2(0.0, u_delta.y);

    float hC  = info.r;
    float hL  = texture2D(u_texture, v_uv - dx).r;
    float hR  = texture2D(u_texture, v_uv + dx).r;
    float hD  = texture2D(u_texture, v_uv - dy).r;
    float hU  = texture2D(u_texture, v_uv + dy).r;
    float hUL = texture2D(u_texture, v_uv - dx + dy).r;
    float hUR = texture2D(u_texture, v_uv + dx + dy).r;
    float hDL = texture2D(u_texture, v_uv - dx - dy).r;
    float hDR = texture2D(u_texture, v_uv + dx - dy).r;

    float d2x = hR - 2.0 * hC + hL;
    float d2z = hU - 2.0 * hC + hD;
    float diagLap = 0.5 * (hUL + hUR + hDL + hDR - 4.0 * hC);
    float cAvg = 0.5 * (u_c2.x + u_c2.y);

    float lap = 0.84 * (u_c2.x * d2x + u_c2.y * d2z) + 0.16 * cAvg * diagLap;

    float avgN = (hL + hR + hD + hU) * 0.25;
    info.g += lap;
    info.g *= u_damping;
    info.r = mix(info.r + info.g, avgN, 0.002);

    // Smooth boundary absorption along outer simulation domain
    float edge = min(min(v_uv.x, 1.0 - v_uv.x), min(v_uv.y, 1.0 - v_uv.y));
    float boxAbsorb = smoothstep(0.0, 0.07, edge);
    float absorb = mix(0.84, 1.0, boxAbsorb);

    info.r = clamp(info.r * absorb, -0.85, 0.85);
    info.g = clamp(info.g * absorb, -0.42, 0.42);
    gl_FragColor = info;
  }
`;

const normalShaderFs = /* glsl */ `
  uniform sampler2D u_texture;
  uniform vec2 u_delta;
  uniform vec2 u_cellSize;
  uniform float u_heightScale;
  varying vec2 v_uv;

  void main() {
    vec4 info = texture2D(u_texture, v_uv);
    vec2 dx = vec2(u_delta.x, 0.0);
    vec2 dy = vec2(0.0, u_delta.y);

    float hL  = texture2D(u_texture, v_uv - dx).r;
    float hR  = texture2D(u_texture, v_uv + dx).r;
    float hD  = texture2D(u_texture, v_uv - dy).r;
    float hU  = texture2D(u_texture, v_uv + dy).r;
    float hUL = texture2D(u_texture, v_uv - dx + dy).r;
    float hUR = texture2D(u_texture, v_uv + dx + dy).r;
    float hDL = texture2D(u_texture, v_uv - dx - dy).r;
    float hDR = texture2D(u_texture, v_uv + dx - dy).r;

    float gx = (hUR + 2.0 * hR + hDR) - (hUL + 2.0 * hL + hDL);
    float gv = (hUL + 2.0 * hU + hUR) - (hDL + 2.0 * hD + hDR);

    float dhdx =  gx * u_heightScale / (8.0 * u_cellSize.x);
    float dhdz = -gv * u_heightScale / (8.0 * u_cellSize.y);

    vec2 g = vec2(dhdx, dhdz);
    float gm = length(g);
    float maxSlope = 0.38;
    if (gm > 1e-5) {
      g *= (maxSlope * tanh(gm / maxSlope)) / gm;
    }

    vec3 n = normalize(vec3(-g.x, 1.0, -g.y));
    info.ba = n.xz;
    gl_FragColor = info;
  }
`;

const causticsVertexShader = /* glsl */ `
  uniform sampler2D u_waterTexture;
  uniform vec3 u_lightDir;
  uniform float u_poolHeight;

  varying vec3 v_oldPos;
  varying vec3 v_newPos;

  vec3 project(vec3 origin, vec3 ray) {
    float t = (-origin.y - u_poolHeight) / ray.y;
    return origin + ray * t;
  }

  void main() {
    vec4 info = texture2D(u_waterTexture, uv);
    vec3 normal = normalize(vec3(info.b, sqrt(max(0.0, 1.0 - dot(info.ba, info.ba))), info.a));
    vec3 refractedLight = refract(-u_lightDir, vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
    vec3 refractedRay = refract(-u_lightDir, normal, 1.0 / 1.333);
    vec3 origin = vec3(position.x, 0.0, -position.y);
    v_oldPos = project(origin, refractedLight);
    origin.y += info.r;
    v_newPos = project(origin, refractedRay);
    gl_Position = vec4(v_newPos.xz, 0.0, 1.0);
  }
`;

const causticsFragmentShader = /* glsl */ `
  varying vec3 v_oldPos;
  varying vec3 v_newPos;

  void main() {
    float oldArea = length(dFdx(v_oldPos)) * length(dFdy(v_oldPos));
    float newArea = length(dFdx(v_newPos)) * length(dFdy(v_newPos));
    gl_FragColor = vec4(oldArea / max(newArea, 1e-6) * 0.2, 1.0, 0.0, 1.0);
  }
`;

const blurVertexShader = /* glsl */ `
  varying vec2 v_uv;
  void main() {
    v_uv = uv;
    gl_Position = vec4(position, 1.0);
  }
`;

const blurFragmentShader = /* glsl */ `
  uniform sampler2D u_texture;
  uniform vec2 u_delta;
  varying vec2 v_uv;

  const float weights[5] = float[5](0.227027, 0.1945946, 0.1216216, 0.054054, 0.016216);

  void main() {
    vec4 original = texture2D(u_texture, v_uv);
    float blurredCaustic = original.r * weights[0];
    for (int i = 1; i < 5; i++) {
      vec2 offset = float(i) * u_delta;
      blurredCaustic += texture2D(u_texture, v_uv + offset).r * weights[i];
      blurredCaustic += texture2D(u_texture, v_uv - offset).r * weights[i];
    }
    gl_FragColor = vec4(blurredCaustic, original.gba);
  }
`;

export class GPGPUWater {
  constructor(renderer, size = 256, worldW = 24.0, worldH = 56.0) {
    this.size = size;
    this.worldW = worldW;
    this.worldH = worldH;
    this.renderer = renderer;
    this._accum = 0;
    this._energy = 1.0;
    this.scene = new THREE.Scene();
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    const rtOpts = {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
    };
    this.targets = {
      read: new THREE.WebGLRenderTarget(size, size, rtOpts),
      write: new THREE.WebGLRenderTarget(size, size, rtOpts),
      swap() { const t = this.read; this.read = this.write; this.write = t; },
    };

    const cellX = worldW / size;
    const cellZ = worldH / size;
    const waveSpeed = 2.0;
    const fixedDt = 1.0 / 60.0;
    const cx = Math.min(0.45, Math.pow((waveSpeed * fixedDt) / cellX, 2));
    const cz = Math.min(0.45, Math.pow((waveSpeed * fixedDt) / cellZ, 2));

    this.dropMat = new THREE.ShaderMaterial({
      uniforms: {
        u_texture: { value: null },
        u_center: { value: new THREE.Vector2() },
        u_worldSize: { value: new THREE.Vector2(worldW, worldH) },
        u_radius: { value: 0.56 },
        u_strength: { value: 0.0 },
      },
      vertexShader: commonVertexShader,
      fragmentShader: dropShaderFs,
      depthTest: false,
      depthWrite: false,
    });
    this.wakeMat = new THREE.ShaderMaterial({
      uniforms: {
        u_texture: { value: null },
        u_p0: { value: new THREE.Vector2() },
        u_p1: { value: new THREE.Vector2() },
        u_worldSize: { value: new THREE.Vector2(worldW, worldH) },
        u_radius: { value: 0.28 },
        u_strength: { value: 0.0 },
      },
      vertexShader: commonVertexShader,
      fragmentShader: wakeShaderFs,
      depthTest: false,
      depthWrite: false,
    });
    this.updateMat = new THREE.ShaderMaterial({
      uniforms: {
        u_texture: { value: null },
        u_delta: { value: new THREE.Vector2(1 / size, 1 / size) },
        u_c2: { value: new THREE.Vector2(cx, cz) },
        u_damping: { value: 0.990 },
      },
      vertexShader: commonVertexShader,
      fragmentShader: updateShaderFs,
      depthTest: false,
      depthWrite: false,
    });
    this.normalMat = new THREE.ShaderMaterial({
      uniforms: {
        u_texture: { value: null },
        u_delta: { value: new THREE.Vector2(1 / size, 1 / size) },
        u_cellSize: { value: new THREE.Vector2(cellX, cellZ) },
        u_heightScale: { value: 0.24 },
      },
      vertexShader: commonVertexShader,
      fragmentShader: normalShaderFs,
      depthTest: false,
      depthWrite: false,
    });

    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.updateMat);
    this.scene.add(this.mesh);
  }

  _renderPass() {
    const prevTarget = this.renderer.getRenderTarget();
    const prevTone = this.renderer.toneMapping;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.setRenderTarget(this.targets.write);
    this.renderer.render(this.scene, this.camera);
    this.renderer.setRenderTarget(prevTarget);
    this.renderer.toneMapping = prevTone;
    this.targets.swap();
  }

  addDrop(u, v, radiusMeters = 0.56, strength = -0.22) {
    this._energy = Math.min(2.5, this._energy + 1.4);
    this.mesh.material = this.dropMat;
    this.dropMat.uniforms.u_center.value.set(u, v);
    this.dropMat.uniforms.u_radius.value = radiusMeters;
    this.dropMat.uniforms.u_strength.value = strength;
    this.dropMat.uniforms.u_texture.value = this.targets.read.texture;
    this._renderPass();
  }

  addCapsuleWake(u0, v0, u1, v1, radiusMeters = 0.28, strength = -0.122) {
    this._energy = Math.min(2.5, this._energy + 0.85);
    this.mesh.material = this.wakeMat;
    this.wakeMat.uniforms.u_p0.value.set(u0, v0);
    this.wakeMat.uniforms.u_p1.value.set(u1, v1);
    this.wakeMat.uniforms.u_radius.value = radiusMeters;
    this.wakeMat.uniforms.u_strength.value = strength;
    this.wakeMat.uniforms.u_texture.value = this.targets.read.texture;
    this._renderPass();
  }

  step() {
    this.mesh.material = this.updateMat;
    this.updateMat.uniforms.u_texture.value = this.targets.read.texture;
    this._renderPass();
  }

  updateNormals() {
    this.mesh.material = this.normalMat;
    this.normalMat.uniforms.u_texture.value = this.targets.read.texture;
    this._renderPass();
  }

  advance(dt) {
    if (this._energy <= 0.002) return false;
    this._energy = Math.max(0.0, this._energy - dt * 0.28);
    const FIXED_DT = 1.0 / 60.0;
    // Cap accumulator to 1.5x FIXED_DT so a slow frame never triggers a 3-step cascade spike
    this._accum = Math.min(this._accum + dt, FIXED_DT * 1.5);
    let stepped = false;
    if (this._accum >= FIXED_DT) {
      this.step();
      this._accum -= FIXED_DT;
      stepped = true;
    }
    if (stepped) this.updateNormals();
    return stepped;
  }

  getTexture() { return this.targets.read.texture; }

  dispose() {
    this.targets.read.dispose();
    this.targets.write.dispose();
    this.mesh.geometry.dispose();
    this.dropMat.dispose();
    this.wakeMat.dispose();
    this.updateMat.dispose();
    this.normalMat.dispose();
  }
}

export class CausticsGenerator {
  constructor(waterGeometry = new THREE.PlaneGeometry(2, 2, 64, 64), size = 512) {
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.scene = new THREE.Scene();
    this.target = new THREE.WebGLRenderTarget(size, size, { type: THREE.HalfFloatType });
    this.blurTarget = new THREE.WebGLRenderTarget(size, size, { type: THREE.HalfFloatType });

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        u_waterTexture: { value: null },
        u_lightDir: { value: new THREE.Vector3(0, 1, 0) },
        u_poolHeight: { value: 1.0 },
      },
      vertexShader: causticsVertexShader,
      fragmentShader: causticsFragmentShader,
    });

    this.mesh = new THREE.Mesh(waterGeometry, this.material);
    this.scene.add(this.mesh);

    this.blurMaterial = new THREE.ShaderMaterial({
      uniforms: {
        u_texture: { value: null },
        u_delta: { value: new THREE.Vector2() },
      },
      vertexShader: blurVertexShader,
      fragmentShader: blurFragmentShader,
    });
    this.blurScene = new THREE.Scene();
    this.blurPlane = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.blurMaterial);
    this.blurScene.add(this.blurPlane);
  }

  update(renderer, waterTexture, lightDir) {
    const oldRenderTarget = renderer.getRenderTarget();
    const prevTone = renderer.toneMapping;
    renderer.toneMapping = THREE.NoToneMapping;

    this.material.uniforms.u_waterTexture.value = waterTexture;
    this.material.uniforms.u_lightDir.value.copy(lightDir).normalize();
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 1.0);
    renderer.clear();
    renderer.render(this.scene, this.camera);

    this.blurMaterial.uniforms.u_texture.value = this.target.texture;
    this.blurMaterial.uniforms.u_delta.value.set(1.0 / this.target.width, 0.0);
    renderer.setRenderTarget(this.blurTarget);
    renderer.render(this.blurScene, this.camera);

    this.blurMaterial.uniforms.u_texture.value = this.blurTarget.texture;
    this.blurMaterial.uniforms.u_delta.value.set(0.0, 1.0 / this.target.height);
    renderer.setRenderTarget(this.target);
    renderer.render(this.blurScene, this.camera);

    renderer.setRenderTarget(oldRenderTarget);
    renderer.toneMapping = prevTone;
  }

  getTexture() {
    return this.target.texture;
  }

  dispose() {
    this.target.dispose();
    this.blurTarget.dispose();
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.blurPlane.geometry.dispose();
    this.blurMaterial.dispose();
  }
}
