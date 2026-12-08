import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  WATER_LEVEL,
  SUN_DIRECTION,
  DEFAULT_EXPOSURE,
  BEACH_LIGHT_UNIFORMS,
  BEACH_SHADOW_UNIFORMS,
  applyTextureAnisotropy,
} from './assets.js';
import { NoaaFFTOcean } from './fftOcean.js';
import { createBeachSkyAndHeadland } from './skyBeach.js';
import { createBeachTerrainAndFoliage } from './beachTerrain.js';
import { createBeachOcean } from './beachOcean.js';

// Art-directed camera framing matching reference composition:
// Horizon ~43% from bottom, 4 rolling turquoise surf lines on left,
// glossy wet swash & golden footprints on right, coconut palms + pink bougainvillea
// framing upper-right, distant mesa headland in pastel haze.
const CAMERA_PRESETS = {
  vista:     { label: 'Golden Shore',   pos: [7.6,  5.10, 32.5],  target: [-2.4, 1.75, -24.0] },
  swash:     { label: 'Swash Closeup',  pos: [5.4,  1.65, 22.8],  target: [-3.2, 0.15,  5.5] },
  surf:      { label: 'Breaking Surf',  pos: [-7.5, 3.10, 26.0],  target: [1.5,  0.80, -18.0] },
  palmCove:  { label: 'Palm Overlook',  pos: [15.5, 7.80, 29.0],  target: [-6.0, 1.50, -26.0] },
};

function createBeachAudioEngine() {
  let ctx = null, masterGain = null, surfGain = null, surfFilter = null, hissGain = null;
  let enabled = false, initialized = false, lastSplashMs = 0;

  function makePinkNoise(audioCtx) {
    const len = audioCtx.sampleRate * 5;
    const buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
    const data = buf.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < len; i++) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.045;
      b6 = white * 0.115926;
    }
    return buf;
  }

  function init() {
    if (initialized) return true;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      ctx = new AC();
      masterGain = ctx.createGain();
      masterGain.gain.value = 0.0;
      masterGain.connect(ctx.destination);

      const pinkBuf = makePinkNoise(ctx);

      const surfSrc = ctx.createBufferSource();
      surfSrc.buffer = pinkBuf; surfSrc.loop = true;
      surfFilter = ctx.createBiquadFilter();
      surfFilter.type = 'lowpass'; surfFilter.frequency.value = 320;
      surfGain = ctx.createGain(); surfGain.gain.value = 0.42;
      surfSrc.connect(surfFilter); surfFilter.connect(surfGain); surfGain.connect(masterGain);
      surfSrc.start();

      const hissSrc = ctx.createBufferSource();
      hissSrc.buffer = pinkBuf; hissSrc.loop = true;
      const hissFilter = ctx.createBiquadFilter();
      hissFilter.type = 'bandpass'; hissFilter.frequency.value = 1350; hissFilter.Q.value = 0.7;
      hissGain = ctx.createGain(); hissGain.gain.value = 0.14;
      hissSrc.connect(hissFilter); hissFilter.connect(hissGain); hissGain.connect(masterGain);
      hissSrc.start();

      initialized = true;
      return true;
    } catch (e) { return false; }
  }

  return {
    setEnabled(on) {
      enabled = !!on;
      if (enabled && !init()) return false;
      if (!ctx || !masterGain) return false;
      try {
        if (enabled && ctx.state === 'suspended') ctx.resume();
        const now = ctx.currentTime;
        masterGain.gain.cancelScheduledValues(now);
        masterGain.gain.setTargetAtTime(enabled ? 0.55 : 0.0, now, 0.35);
      } catch (e) {}
      return enabled;
    },
    updateSurfCycle(time) {
      if (!enabled || !ctx || !surfGain || !hissGain || !surfFilter) return;
      const wave = 0.5 + 0.5 * Math.sin(time * 0.80);
      const now = ctx.currentTime;
      surfGain.gain.setTargetAtTime(0.28 + wave * 0.28, now, 0.15);
      surfFilter.frequency.setTargetAtTime(220 + wave * 340, now, 0.15);
      hissGain.gain.setTargetAtTime(0.06 + Math.pow(wave, 2.0) * 0.18, now, 0.12);
    },
    triggerSplash(intensity = 0.6) {
      if (!enabled || !ctx || !masterGain) return;
      const nowMs = performance.now();
      if (nowMs - lastSplashMs < 180) return;
      lastSplashMs = nowMs;
      try {
        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const env = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(540 + Math.random() * 180, now);
        osc.frequency.exponentialRampToValueAtTime(240, now + 0.14);
        env.gain.setValueAtTime(0.0001, now);
        env.gain.linearRampToValueAtTime(0.045 * intensity, now + 0.015);
        env.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
        osc.connect(env); env.connect(masterGain);
        osc.start(now); osc.stop(now + 0.24);
      } catch (e) {}
    },
  };
}

function initBeachTideScene() {
  const root = document.getElementById('root');
  if (!root) return;

  const container = document.createElement('div');
  container.style.cssText = 'width:100%;height:100%;position:relative;overflow:hidden;';
  root.appendChild(container);

  const width = container.clientWidth || window.innerWidth || 1280;
  const height = container.clientHeight || window.innerHeight || 720;

  // Shade Device Lab budget: mobile DPR <= 0.80, desktop DPR <= 1.15, antialias: false
  const isMobileDev = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)
    || Math.min(window.innerWidth || 1280, window.innerHeight || 720) <= 520;
  const renderer = new THREE.WebGLRenderer({
    antialias: false,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: false,
  });
  applyTextureAnisotropy(renderer.capabilities.getMaxAnisotropy());

  const getBaseDpr = () => Math.min(window.devicePixelRatio || 1, isMobileDev ? 0.80 : 1.15);
  let curDpr = getBaseDpr();
  renderer.setPixelRatio(curDpr);
  renderer.setSize(width, height);
  renderer.toneMapping = THREE.NoToneMapping; // Handled cleanly once in postMat ACES filmic pass!
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.BasicShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();

  const getVistaFraming = (w, h) => {
    const isPortrait = (w / Math.max(1, h)) < 0.78;
    return isPortrait
      ? { fov: 54, pos: [8.4, 5.8, 34.5], target: [-2.0, 1.7, -22.0] }
      : { fov: 44, pos: CAMERA_PRESETS.vista.pos, target: CAMERA_PRESETS.vista.target };
  };
  const initVista = getVistaFraming(width, height);
  const camera = new THREE.PerspectiveCamera(initVista.fov, width / height, 0.25, 340);
  camera.position.set(...initVista.pos);
  camera.lookAt(...initVista.target);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(...initVista.target);
  controls.enableDamping = true;
  controls.enabled = false;
  controls.dampingFactor = 0.06;
  controls.maxPolarAngle = Math.PI * 0.492;
  controls.minDistance = 4.0;
  controls.maxDistance = 78.0;
  controls.update();

  // NOAA 2D FFT Ocean Solver (N=64, <0.35ms)
  const fftOcean = new NoaaFFTOcean(64, 92.0);

  // 1. Sky Dome, Pastel Pink-Gold Clouds, Distant Headland & Seabirds
  const skyBeach = createBeachSkyAndHeadland(isMobileDev);
  scene.add(skyBeach.group);

  // Static/On-Demand Sun Shadow Light (baked once at startup + once when scanned 3D greenery mounts -> 0 per-frame shadow passes!)
  const shadowSize = isMobileDev ? 512 : 1024;
  const sunShadowLight = new THREE.DirectionalLight('#ffdfba', 1.0);
  sunShadowLight.position.set(16.0, 0.0, -24.0).addScaledVector(SUN_DIRECTION, 85.0);
  sunShadowLight.target.position.set(16.0, 0.0, -24.0);
  sunShadowLight.castShadow = true;
  sunShadowLight.shadow.mapSize.set(shadowSize, shadowSize);
  Object.assign(sunShadowLight.shadow.camera, {
    left: -58, right: 58, top: 64, bottom: -64, near: 10, far: 175,
  });
  scene.add(sunShadowLight);
  scene.add(sunShadowLight.target);
  BEACH_SHADOW_UNIFORMS.uShadowTexel.value.set(1.0 / shadowSize, 1.0 / shadowSize);

  let shadowDirty = true;
  function syncStaticShadowUniforms() {
    if (sunShadowLight.shadow && sunShadowLight.shadow.map) {
      BEACH_SHADOW_UNIFORMS.uShadowMap.value = sunShadowLight.shadow.map.texture;
      BEACH_SHADOW_UNIFORMS.uShadowMatrix.value.copy(sunShadowLight.shadow.matrix);
      BEACH_SHADOW_UNIFORMS.uHasShadow.value = 1.0;
    }
  }

  // 2. Curved Golden Sand Beach, Synchronized Wet-Sand Swash, Footprints, 3D Palms & Real Scanned Greenery
  const beachTerrain = createBeachTerrainAndFoliage(isMobileDev, () => { shadowDirty = true; });
  scene.add(beachTerrain.group);

  // 3. Shoaling Breaking Surf Waves, Beer-Lambert Turquoise Optics & Multi-Layer Shorefoam
  const beachOcean = createBeachOcean(SUN_DIRECTION, renderer, fftOcean, isMobileDev);
  if (beachOcean.setRefractOnlyHide) {
    beachOcean.setRefractOnlyHide([skyBeach.group]);
  }
  scene.add(beachOcean.mesh);

  // Single-Pass Linear-HDR -> FXAA + Warm Golden Bloom + ACES Filmic -> sRGB
  const rtW = Math.max(1, Math.round(width * curDpr));
  const rtH = Math.max(1, Math.round(height * curDpr));
  const postRT = new THREE.WebGLRenderTarget(rtW, rtH, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    type: THREE.HalfFloatType,
  });
  const postScene = new THREE.Scene();
  const postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const postMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tDiffuse:   { value: postRT.texture },
      uTexelSize: { value: new THREE.Vector2(1.0 / rtW, 1.0 / rtH) },
      uExposure:  { value: DEFAULT_EXPOSURE },
    },
    vertexShader: /* glsl */ `
      out vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform sampler2D tDiffuse;
      uniform vec2 uTexelSize;
      uniform float uExposure;
      in vec2 vUv;
      out vec4 fragColor;

      // Cinema-Grade RRT+ODT ACES Matrix + 3-Way Filmic Golden-Hour Color Grade (from Meadow-Lake + 35mm Film Polish)
      vec3 applyBeachFilmicGrade(vec3 linCol, float exposure) {
        vec3 col = max(linCol, vec3(0.0)) * exposure;
        // True RRT+ODT ACES input/output matrices (richer shadow separation & highlight roll-off!)
        const mat3 acesM1 = mat3(
          0.59719, 0.07600, 0.02840,
          0.35458, 0.90834, 0.13383,
          0.04823, 0.01566, 0.83777
        );
        const mat3 acesM2 = mat3(
           1.60475, -0.10208, -0.00327,
          -0.53108,  1.10813, -0.07276,
          -0.07367, -0.00605,  1.07602
        );
        vec3 av = acesM1 * col;
        col = clamp(acesM2 * ((av * (av + 0.0245786) - 0.000090537) / (av * (0.983729 * av + 0.4329510) + 0.238081)), 0.0, 1.0);

        // Smooth filmic gamma curve
        vec3 cClamped = clamp(col, 0.0, 1.0);
        col = mix(pow(cClamped, vec3(1.0 / 2.2)), cClamped, 0.06);

        // 3-way Golden-Hour Filmic Split Toning:
        //  - Shadows: subtle cool dusty lavender-rose lift
        //  - Midtones: balanced golden warmth
        //  - Highlights: creamy sunlit peach-apricot rolloff
        float luma = dot(col, vec3(0.299, 0.587, 0.114));
        vec3 shadowTint = vec3(0.94, 0.98, 1.05);
        vec3 midTint    = vec3(1.00, 1.00, 1.00);
        vec3 highTint   = vec3(1.02, 1.01, 0.98);
        vec3 grade = mix(shadowTint, midTint, smoothstep(0.05, 0.48, luma));
        grade = mix(grade, highTint, smoothstep(0.48, 0.90, luma));
        col *= grade;

        // Luminance-weighted vibrance + natural green-channel rolloff (eliminates synthetic plastic greens!)
        float maxC = max(col.r, max(col.g, col.b));
        float minC = min(col.r, min(col.g, col.b));
        float sat = (maxC - minC) / max(maxC, 0.001);
        float gLuma = dot(col, vec3(0.299, 0.587, 0.114));
        float vibBoost = 0.085 * (1.0 - sat) * (1.0 - smoothstep(0.76, 0.98, gLuma));
        col = mix(vec3(gLuma), col, 1.0 + vibBoost);

        float greenExcess = max(0.0, col.g - max(col.r, col.b));
        float greenRoll = clamp(greenExcess * 0.72, 0.0, 0.24);
        col = mix(col, vec3(gLuma) * vec3(1.03, 0.99, 0.95), greenRoll);
        col.g -= greenExcess * 0.075;

        // Subtle lifted filmic blacks + gentle cinema S-curve contrast
        col = mix(col + vec3(0.016, 0.024, 0.032), col, smoothstep(0.0, 0.28, gLuma));
        col = mix(col, col * col * (3.0 - 2.0 * col), 0.09);
        return clamp(col, 0.0, 1.0);
      }

      void main() {
        vec3 rgbM  = texture(tDiffuse, vUv).rgb;
        vec3 rgbNW = texture(tDiffuse, vUv + vec2(-1.0, -1.0) * uTexelSize).rgb;
        vec3 rgbNE = texture(tDiffuse, vUv + vec2( 1.0, -1.0) * uTexelSize).rgb;
        vec3 rgbSW = texture(tDiffuse, vUv + vec2(-1.0,  1.0) * uTexelSize).rgb;
        vec3 rgbSE = texture(tDiffuse, vUv + vec2( 1.0,  1.0) * uTexelSize).rgb;

        vec3 lumaW = vec3(0.299, 0.587, 0.114);
        float lM  = dot(rgbM,  lumaW);
        float lNW = dot(rgbNW, lumaW);
        float lNE = dot(rgbNE, lumaW);
        float lSW = dot(rgbSW, lumaW);
        float lSE = dot(rgbSE, lumaW);
        float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
        float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));

        vec2 dir = vec2(-((lNW + lNE) - (lSW + lSE)), ((lNW + lSW) - (lNE + lSE)));
        float dirReduce = max((lNW + lNE + lSW + lSE) * 0.03125, 0.0078125);
        float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
        dir = clamp(dir * rcpDirMin, vec2(-4.0), vec2(4.0)) * uTexelSize;

        vec3 rgbA = 0.5 * (texture(tDiffuse, vUv + dir * -0.1667).rgb + texture(tDiffuse, vUv + dir * 0.1667).rgb);
        vec3 rgbB = rgbA * 0.5 + 0.25 * (texture(tDiffuse, vUv + dir * -0.5).rgb + texture(tDiffuse, vUv + dir * 0.5).rgb);
        float lB = dot(rgbB, lumaW);
        vec3 col = (lB < lMin || lB > lMax) ? rgbA : rgbB;

        // Warm filmic halation bloom on bright sun glow & sunlit volumetric foam crests
        vec3 blur = (rgbNW + rgbNE + rgbSW + rgbSE) * 0.25;
        float bLuma = dot(blur, lumaW);
        vec3 bloom = max(blur - vec3(0.84), vec3(0.0)) * smoothstep(0.82, 1.50, bLuma);
        col += bloom * vec3(1.02, 1.01, 0.98) * 0.16;

        // Apply full RRT+ODT ACES Filmic Color Grade
        col = applyBeachFilmicGrade(col, uExposure * 1.02);

        // Subtle cinema vignette + 35mm IGN micro-dither (eliminates 8-bit sky banding!)
        vec2 q = vUv - 0.5;
        col *= 1.0 - dot(q, q) * 0.14;
        float grain = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
        col += grain * 0.008;

        fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
      }
    `,
  });
  const postQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), postMat);
  postQuad.frustumCulled = false;
  postScene.add(postQuad);

  // Separate Interactive Water Inputs: click/tap radial ripple vs. drag wake
  const raycaster = new THREE.Raycaster();
  const waterPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -WATER_LEVEL);
  const hitPt = new THREE.Vector3();
  const ndc = new THREE.Vector2();
  const audio = createBeachAudioEngine();

  let pointerDown = false;
  let pointerMoved = false;
  let lastWakePt = null;
  let orbitMode = false;

  function screenToWater(clientX, clientY) {
    const rect = renderer.domElement.getBoundingClientRect();
    ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(ndc, camera);
    return raycaster.ray.intersectPlane(waterPlane, hitPt) ? hitPt.clone() : null;
  }

  renderer.domElement.addEventListener('pointerdown', (e) => {
    if (orbitMode) return;
    pointerDown = true;
    pointerMoved = false;
    lastWakePt = screenToWater(e.clientX, e.clientY);
  });

  renderer.domElement.addEventListener('pointermove', (e) => {
    if (orbitMode || !pointerDown) return;
    const pt = screenToWater(e.clientX, e.clientY);
    if (!pt) return;
    if (lastWakePt && pt.distanceTo(lastWakePt) > 0.35) {
      pointerMoved = true;
      if (beachOcean.drop) beachOcean.drop(pt.x, pt.z, 0.030, 0.28);
      lastWakePt = pt;
    }
  });

  window.addEventListener('pointerup', (e) => {
    if (orbitMode || !pointerDown) return;
    if (!pointerMoved) {
      const pt = screenToWater(e.clientX, e.clientY);
      if (pt && beachOcean.drop) {
        beachOcean.drop(pt.x, pt.z, 0.048, 0.62);
        audio.triggerSplash(0.75);
      }
    }
    pointerDown = false;
    lastWakePt = null;
  });

  // Glassmorphic HUD & Scrub Dock
  let activePreset = 'vista';
  let camTargetPos = new THREE.Vector3(...initVista.pos);
  let camTargetLook = new THREE.Vector3(...initVista.target);
  let lerpingCam = false;

  function applyPreset(key) {
    const p = CAMERA_PRESETS[key];
    if (!p) return;
    activePreset = key;
    if (key === 'vista') {
      const v = getVistaFraming(container.clientWidth || width, container.clientHeight || height);
      camTargetPos.set(...v.pos);
      camTargetLook.set(...v.target);
      camera.fov = v.fov;
      camera.updateProjectionMatrix();
    } else {
      camTargetPos.set(...p.pos);
      camTargetLook.set(...p.target);
    }
    lerpingCam = true;
    document.querySelectorAll('.preset-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.preset === key);
    });
  }

  const dock = document.createElement('div');
  dock.className = 'scrub-dock';
  dock.innerHTML = `
    <button class="sound-btn" id="btn-sound">Surf Sound</button>
    <button class="sound-btn" id="btn-orbit">Orbit</button>
    <div class="scrub-wrap">
      <span>Tide</span>
      <input class="scrub-slider" id="dock-tide" type="range" min="-0.22" max="0.22" step="0.01" value="0.00" />
    </div>
    <span class="scrub-hint">Click water for ripple · Drag for wake</span>
  `;
  root.appendChild(dock);

  const hudPill = document.createElement('button');
  hudPill.className = 'hud-pill';
  hudPill.textContent = 'Beach Controls';
  root.appendChild(hudPill);

  const hudPanel = document.createElement('div');
  hudPanel.className = 'hud-panel';
  hudPanel.style.display = 'none';
  hudPanel.innerHTML = `
    <div class="hud-title">Camera Views</div>
    <div class="preset-grid">
      ${Object.entries(CAMERA_PRESETS).map(([k, v]) =>
        `<button class="preset-btn ${k === 'vista' ? 'active' : ''}" data-preset="${k}">${v.label}</button>`
      ).join('')}
    </div>
    <div class="hud-title">Ocean & Tide</div>
    <div class="slider-row">
      <div class="slider-label"><span>Surf Power</span><span id="val-wave">1.00</span></div>
      <input id="sl-wave" type="range" min="0.50" max="1.45" step="0.05" value="1.00" />
    </div>
    <div class="slider-row">
      <div class="slider-label"><span>Shorefoam</span><span id="val-foam">1.00</span></div>
      <input id="sl-foam" type="range" min="0.50" max="1.50" step="0.05" value="1.00" />
    </div>
    <div class="badge-row">
      <span>Beach Tide WebGL2</span>
      <span id="hud-stats">Initializing...</span>
    </div>
  `;
  root.appendChild(hudPanel);

  hudPill.addEventListener('click', () => {
    hudPanel.style.display = hudPanel.style.display === 'none' ? 'block' : 'none';
  });
  hudPanel.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
  });

  const btnSound = document.getElementById('btn-sound');
  btnSound.addEventListener('click', () => {
    const on = !btnSound.classList.contains('on');
    audio.setEnabled(on);
    btnSound.classList.toggle('on', on);
  });

  const btnOrbit = document.getElementById('btn-orbit');
  btnOrbit.addEventListener('click', () => {
    orbitMode = !orbitMode;
    controls.enabled = orbitMode;
    btnOrbit.classList.toggle('on', orbitMode);
  });

  document.getElementById('dock-tide').addEventListener('input', (e) => {
    BEACH_LIGHT_UNIFORMS.uTideLevel.value = parseFloat(e.target.value);
  });
  document.getElementById('sl-wave').addEventListener('input', (e) => {
    const v = parseFloat(e.target.value);
    BEACH_LIGHT_UNIFORMS.uWaveIntensity.value = v;
    document.getElementById('val-wave').textContent = v.toFixed(2);
  });
  document.getElementById('sl-foam').addEventListener('input', (e) => {
    const v = parseFloat(e.target.value);
    BEACH_LIGHT_UNIFORMS.uFoamIntensity.value = v;
    document.getElementById('val-foam').textContent = v.toFixed(2);
  });

  function onResize() {
    const w = container.clientWidth || window.innerWidth || 1280;
    const h = container.clientHeight || window.innerHeight || 720;
    curDpr = getBaseDpr();
    renderer.setPixelRatio(curDpr);
    renderer.setSize(w, h);
    camera.aspect = w / Math.max(1, h);
    if (activePreset === 'vista' && !orbitMode) {
      const v = getVistaFraming(w, h);
      camera.fov = v.fov;
      camera.position.set(...v.pos);
      controls.target.set(...v.target);
    }
    camera.updateProjectionMatrix();
    const nw = Math.max(1, Math.round(w * curDpr));
    const nh = Math.max(1, Math.round(h * curDpr));
    postRT.setSize(nw, nh);
    postMat.uniforms.uTexelSize.value.set(1.0 / nw, 1.0 / nh);
  }
  window.addEventListener('resize', onResize);

  let elapsed = 0.0;
  let lastNow = performance.now();
  let frameCount = 0;
  let avgMs = 16.6;
  let lastMainCalls = 0;
  let lastMainTris = 0;
  const statsEl = document.getElementById('hud-stats');

  window.__beachDebug = {
    setCamera(pos, target, fov) {
      lerpingCam = false;
      camera.position.set(pos[0], pos[1], pos[2]);
      controls.target.set(target[0], target[1], target[2]);
      if (fov) { camera.fov = fov; camera.updateProjectionMatrix(); }
      camera.lookAt(controls.target);
      controls.update();
    },
    setPreset(name) {
      const p = CAMERA_PRESETS[name];
      if (!p) return;
      lerpingCam = false;
      camera.position.set(...p.pos);
      controls.target.set(...p.target);
      camera.lookAt(controls.target);
      controls.update();
    },
    setTime(t) { elapsed = t; },
    setHUDVisible(v) {
      dock.style.display = v ? 'flex' : 'none';
      hudPill.style.display = v ? 'flex' : 'none';
      hudPanel.style.display = 'none';
    },
    drop(x, z, r, s) { if (beachOcean.drop) beachOcean.drop(x, z, r, s); },
    getStats() {
      return {
        mainCalls: lastMainCalls,
        mainTriangles: lastMainTris,
        programs: renderer.info.programs ? renderer.info.programs.length : 0,
        geometries: renderer.info.memory.geometries,
        textures: renderer.info.memory.textures,
        dpr: curDpr,
        canvasPixels: renderer.domElement.width * renderer.domElement.height,
        elapsed,
      };
    },
  };

  function animate(now) {
    requestAnimationFrame(animate);
    const rawDt = (now - lastNow) * 0.001;
    lastNow = now;
    const dt = Math.min(Math.max(rawDt, 0.001), 0.05);
    elapsed += dt;
    frameCount++;

    avgMs = avgMs * 0.94 + (rawDt * 1000) * 0.06;
    if (isMobileDev && frameCount % 90 === 0 && avgMs > 34.0 && curDpr > 0.65) {
      curDpr = Math.max(0.65, curDpr - 0.05);
      renderer.setPixelRatio(curDpr);
      const nw = Math.max(1, Math.round((container.clientWidth || width) * curDpr));
      const nh = Math.max(1, Math.round((container.clientHeight || height) * curDpr));
      postRT.setSize(nw, nh);
      postMat.uniforms.uTexelSize.value.set(1.0 / nw, 1.0 / nh);
    }

    BEACH_LIGHT_UNIFORMS.uTime.value = elapsed;

    if (lerpingCam) {
      camera.position.lerp(camTargetPos, 0.08);
      controls.target.lerp(camTargetLook, 0.08);
      camera.lookAt(controls.target);
      if (camera.position.distanceTo(camTargetPos) < 0.06) lerpingCam = false;
    } else if (orbitMode) {
      controls.update();
    }

    fftOcean.update(elapsed);
    skyBeach.update(elapsed, renderer);
    beachTerrain.update(elapsed);
    beachOcean.update(renderer, scene, camera, elapsed, dt, SUN_DIRECTION);
    audio.updateSurfCycle(elapsed);

    if (shadowDirty) {
      renderer.shadowMap.needsUpdate = true;
      shadowDirty = false;
    }
    renderer.setRenderTarget(postRT);
    renderer.render(scene, camera);
    if (BEACH_SHADOW_UNIFORMS.uHasShadow.value < 0.5 || sunShadowLight.shadow.map) {
      syncStaticShadowUniforms();
    }
    lastMainCalls = renderer.info.render.calls;
    lastMainTris = renderer.info.render.triangles;
    renderer.setRenderTarget(null);
    renderer.render(postScene, postCam);

    if (frameCount % 30 === 0 && statsEl) {
      statsEl.textContent = `${lastMainCalls} draws · ${(lastMainTris / 1000).toFixed(1)}k tris`;
    }
  }

  requestAnimationFrame(animate);
}

initBeachTideScene();
