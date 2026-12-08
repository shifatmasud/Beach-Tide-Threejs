import * as THREE from 'three';
import { GPGPUWater, CausticsGenerator } from './gpgpuWater.js';
import {
  WATER_LEVEL,
  SUN_DIRECTION,
  BEACH_LIGHT_UNIFORMS,
  COASTAL_NOISE_TEX,
  SHORELINE_GLSL,
  clamp,
  getShorelineX,
  getBeachHeight,
} from './assets.js';
import { FFT_OCEAN_GLSL } from './fftOcean.js';

// =========================================================================
// BEACH TIDE THREE.JS — COASTAL SHOALING SURF, TROPICAL OPTICS & SHOREFOAM
// - 144x144 shoreline-aligned non-linear mesh (41,472 tris) concentrated
//   in the surf & swash zone (-35 < d < +8) for crisp 3D breaking crests
// - 4 parallel curved breaking surf wave trains + subtle offshore NOAA FFT
// - Beer-Lambert tropical emerald-turquoise refraction + backlit crest SSS
// - 3-layer domain-warped shorefoam: breaking whitewater, cellular lace,
//   and crisp scalloped swash leading lip with wet-sand contact shadow
// - Mobile-lean 128x128 GPGPU ripples/caustics + 384x216 reflect/refract
// =========================================================================

export function createBeachOcean(sunDir, renderer, fftOcean, isMobile = false) {
  const SEG_X = isMobile ? 104 : 144;
  const SEG_Z = isMobile ? 104 : 144;
  const X_MIN = -155.0;
  const X_MAX = 32.0;
  const Z_MIN = -145.0;
  const Z_MAX = 48.0;

  // Interactive GPGPU ripple domain covering foreground surf & turquoise shallows
  const SIM_W = 48.0;
  const SIM_H = 52.0;
  const SIM_CX = -14.0;
  const SIM_CZ = 6.0;

  // Build 144x144 curvilinear shoreline-aligned ocean mesh (41,472 triangles)
  // Columns follow shoreX(z) + d so breaking wave crests & scalloped swash lip
  // align cleanly with the crescent bay without diagonal grid stair-stepping.
  const geometry = new THREE.PlaneGeometry(1.0, 1.0, SEG_X, SEG_Z);
  geometry.rotateX(-Math.PI * 0.5);

  const pos = geometry.attributes.position;
  const shoreDs = new Float32Array(pos.count);
  const bedYs = new Float32Array(pos.count);

  for (let i = 0; i < pos.count; i++) {
    // u in [0, 1] left (-X offshore) -> right (+X beach)
    // v in [0, 1] back (-Z distant bay) -> front (+Z near camera)
    const u = clamp(pos.getX(i) + 0.5, 0.0, 1.0);
    const v = clamp(pos.getZ(i) + 0.5, 0.0, 1.0);

    // Concentrate Z density in foreground & mid-bay (-45 < z < +48)
    const tBack = 1.0 - v;
    const z = Z_MAX - (Z_MAX - Z_MIN) * (0.42 * tBack + 0.58 * Math.pow(tBack, 1.65));

    const shoreX = getShorelineX(z);
    // Ensure offshore reaches X_MIN = -155 and inland covers swash run-up cleanly
    const dMin = Math.min(-42.0, X_MIN - shoreX);
    const dMax = Math.min(10.5, Math.max(8.5, X_MAX - shoreX + 8.5));

    // Piecewise smooth non-linear distribution concentrating ~70% of columns in -35 < d < +8:
    //  u in [0.00, 0.30]: offshore dMin -> -36.0 (smooth power stretch toward horizon)
    //  u in [0.30, 0.84]: surf zone -36.0 -> -1.0 (~0.45m per vertex for crisp breaking crests)
    //  u in [0.84, 1.00]: swash sheet -1.0 -> dMax (~0.5m per vertex for curving swash lip)
    let d;
    if (u <= 0.30) {
      const s = 1.0 - u / 0.30; // 1 at horizon, 0 at d=-36
      d = -36.0 + (dMin + 36.0) * (0.35 * s + 0.65 * Math.pow(s, 1.85));
    } else if (u <= 0.84) {
      const s = (u - 0.30) / 0.54;
      d = -36.0 + 35.0 * s;
    } else {
      const s = (u - 0.84) / 0.16;
      d = -1.0 + (dMax + 1.0) * s;
    }

    const x = shoreX + d;
    pos.setXYZ(i, x, WATER_LEVEL, z);
    shoreDs[i] = d;
    bedYs[i] = getBeachHeight(x, z);
  }

  geometry.setAttribute('aShoreD', new THREE.BufferAttribute(shoreDs, 1));
  geometry.setAttribute('aBedY', new THREE.BufferAttribute(bedYs, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  // Mobile-lean 128x128 GPGPU wave sim (with idle-sleep governor) & caustics generator
  const gpgpu = renderer ? new GPGPUWater(renderer, 128, SIM_W, SIM_H) : null;
  const causticsGen = renderer
    ? new CausticsGenerator(new THREE.PlaneGeometry(2, 2, 40, 40), 128)
    : null;

  // Shade Device Lab fill-rate headroom: 384x216 planar reflection (mipmapped) & refraction (with depth)
  const reflectTarget = new THREE.WebGLRenderTarget(384, 216, {
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: true,
    type: THREE.HalfFloatType,
  });
  const refractTarget = new THREE.WebGLRenderTarget(384, 216, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    type: THREE.HalfFloatType,
  });
  refractTarget.depthTexture = new THREE.DepthTexture(384, 216);
  refractTarget.depthTexture.type = THREE.UnsignedIntType;

  const reflectCam = new THREE.PerspectiveCamera();
  const waterClipPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -(WATER_LEVEL - 0.04));
  const reflViewProjMat = new THREE.Matrix4();

  const initialSunDir = sunDir ? sunDir.clone().normalize() : SUN_DIRECTION.clone();
  BEACH_LIGHT_UNIFORMS.uSunDir.value.copy(initialSunDir);

  // Shared coastal shoaling + 4-train breaking surf GLSL used identically in vertex & fragment shaders
  const COASTAL_SURF_GLSL = /* glsl */ `
    ${SHORELINE_GLSL}

    struct SurfSample {
      float height;       // Surface Y offset above base water level (or lifted swash)
      float horizShift;   // Shoreward (+d) Gerstner crest pitch
      float breakMask;    // Breaking whitewater intensity on spilling crest front face
      float wakeMask;     // Trailing turbulent bore foam wake behind breaking crests
      float crestThin;    // Elevated thin translucent wave crest (for backlit SSS)
      float swashReach;   // Synchronized swash run-up distance inland (d)
      float distFromEdge; // swashReach - d (> 0 in water, 0 at leading foam lip, < 0 on dry sand)
    };

    SurfSample evalCoastalSurf(vec2 xz, float t, float tide, float waveAmp) {
      SurfSample res;
      float d = getShoreSignedDist(xz);
      float swashReach = getSwashReach(xz.y, t, tide, waveAmp);
      res.swashReach = swashReach;
      res.distFromEdge = swashReach - d;

      float ad = max(0.0, -d);

      // Organic along-shore phase undulation so wave crests bend gracefully along the crescent bay
      float alongPhase = 0.52 * sin(xz.y * 0.045 + 0.7)
                       + 0.26 * cos(xz.y * 0.105 - 1.1)
                       + 0.13 * sin(xz.y * 0.21 + t * 0.14);

      // Non-linear shoaling coordinate: waves slow down and compress as water shallows
      // Produces 3-4 distinct curving parallel surf trains across -42 < d < -2
      float shoalCoord = -ad - 2.65 * sqrt(ad + 1.0);
      float k1 = 0.46;
      float omega1 = 0.96;
      float ph1 = k1 * shoalCoord - omega1 * t + alongPhase;

      // Secondary set-modulation swell for natural wave-to-wave height variety
      float k2 = 0.74;
      float omega2 = 1.38;
      float ph2 = k2 * shoalCoord - omega2 * t + alongPhase * 1.35 + 1.9;

      // Shoaling amplitude envelope: peaks in surf zone (-38 < d < -3), settles in deep water & swash
      float offshoreBuild = smoothstep(-58.0, -24.0, d);
      float innerDecay = 1.0 - smoothstep(-6.5, 0.8, d);
      float sandbarBoost = 1.0 + 0.22 * exp(-pow((d + 14.5) / 6.0, 2.0));
      float shoalEnv = (0.20 + 0.80 * offshoreBuild) * innerDecay * sandbarBoost;

      // Asymmetric shoaling waveform: wide gentle oceanward back, steep pitching shoreward front!
      // sin(ph - skew * sin(ph)) shifts crest shoreward (+d) so front face is steep and spilling.
      float skew = mix(0.18, 0.36, offshoreBuild * (1.0 - smoothstep(-8.0, 0.0, d)));
      float skewed1 = ph1 - skew * sin(ph1);
      float raw1 = 0.5 + 0.5 * sin(skewed1);
      float crest1 = pow(raw1, mix(1.35, 2.15, offshoreBuild));

      // Gentle set modulation (0.76 .. 1.24)
      float setMod = 0.84 + 0.26 * sin(ph1 * 0.31 - t * 0.18 + xz.y * 0.022);
      float raw2 = 0.5 + 0.5 * sin(ph2 - 0.34 * sin(ph2));
      float crest2 = pow(raw2, 1.75);

      float amp = clamp(waveAmp, 0.4, 1.5);
      // Passes 37-39: Organic 3D tumbling surf crests with irregular plunging pockets (ZERO uniform ribbons!)
      float alongMod = 0.65 + 0.35 * sin(xz.y * 0.18 + ph1 * 0.5) + 0.22 * cos(xz.y * 0.43 - t * 0.35);
      float waveLift = (0.07 + 0.34 * shoalEnv) * (crest1 * 0.82 + crest2 * 0.18) * setMod * amp * alongMod;

      float swashPulse = (0.045 + 0.085 * pow(max(0.0, sin(ph1 - 0.55)), 2.2)) * smoothstep(-6.0, 2.5, d) * amp;
      res.height = waveLift + swashPulse;

      // Steeper shoreward Gerstner curl pitch for true 3D wave face silhouettes
      res.horizShift = (0.18 + 0.44 * shoalEnv) * sin(skewed1) * setMod * amp * alongMod;

      // Narrow, irregular, pocketed breaking whitewater mask (breaks in organic tumbling heads!)
      float breakZone = smoothstep(-40.0, -24.0, d) * (1.0 - smoothstep(-2.2, 0.4, d));
      float frontCrest = pow(clamp(sin(skewed1 + 0.06) * 0.5 + 0.5, 0.0, 1.0), 2.8);
      float pocketMod = 0.44 + 0.56 * clamp(0.55 + 0.42 * sin(xz.y * 0.14 + d * 0.08) + 0.35 * cos(xz.y * 0.33 - t * 0.28), 0.0, 1.0);
      res.breakMask = clamp(frontCrest * breakZone * pocketMod * (0.65 + 0.45 * setMod) * amp, 0.0, 1.0);

      // Thin lacy trailing bore wake behind breaking crests
      float boreTrail = pow(clamp(sin(skewed1 - 0.72) * 0.5 + 0.5, 0.0, 1.0), 2.8);
      res.wakeMask = clamp(boreTrail * smoothstep(-30.0, -6.0, d) * (1.0 - smoothstep(-1.5, 1.2, d)) * 0.82 * amp, 0.0, 1.0);

      // Translucent backlit emerald-turquoise wave face right behind each whitewater curl!
      float backFace = pow(clamp(sin(skewed1 - 0.12) * 0.5 + 0.5, 0.0, 1.0), 2.4);
      res.crestThin = clamp(backFace * shoalEnv * (0.60 + 0.55 * setMod) * amp, 0.0, 1.0);

      return res;
    }
  `;

  const vertexShader = /* glsl */ `
    in float aShoreD;
    in float aBedY;

    uniform sampler2D uWaterSim;
    uniform sampler2D uCoastalNoise;
    uniform vec4 uSimBounds;
    uniform mat4 uReflViewProj;
    uniform float uTime;
    uniform float uTideLevel;
    uniform float uWaveIntensity;
    uniform float uFoamIntensity;

    ${FFT_OCEAN_GLSL}
    ${COASTAL_SURF_GLSL}

    out vec3 vWorldPos;
    out vec3 vGeoNormal;
    out vec4 vClipPos;
    out vec4 vReflClip;
    out vec2 vSimUv;
    out float vWaveH;
    out float vBreakMask;
    out float vWakeMask;
    out float vCrestThin;
    out float vShoreD;
    out float vDistFromEdge;
    out float vBedY;

    // Evaluate total 3D displaced ocean + shoaling surf + swash sheet position
    vec3 evalOceanVertex(vec2 xz, float horizFade, float medW, out SurfSample surfOut) {
      surfOut = evalCoastalSurf(xz, uTime, uTideLevel, uWaveIntensity);
      float d = getShoreSignedDist(xz);
      float bedY = getBeachHeightGLSL(xz);

      // Subtle offshore NOAA 2D FFT deep-water swell, damped cleanly in shallow surf & swash
      float fftMask = smoothstep(-4.0, -28.0, d) * horizFade;
      vec3 fftW = sampleNoaaFftOcean(xz, medW * fftMask);
      float fftY = fftW.x * 0.42 * fftMask;
      vec2 fftXZ = -fftW.yz * 0.28 * fftMask;

      // Shoreline normal approximation pointing inland (+X, gentle -Z curve tangent)
      float slopeDxDz = (getShorelineX(xz.y + 0.5) - getShorelineX(xz.y - 0.5));
      vec2 shoreNormal = normalize(vec2(1.0, -slopeDxDz));

      // Combine offshore water level + surf waves + FFT swell
      // Passes 131-132: True 3D vertex deformation from multi-scale traveling water wave textures (uCoastalNoise)!
      float texWaveMask = smoothstep(0.20, 3.2, surfOut.distFromEdge) * horizFade;
      vec2 vCapUv1 = xz * 0.24 + vec2(-uTime * 0.07, uTime * 0.04);
      vec2 vCapUv2 = xz * 0.58 + vec2(-uTime * 0.11, -uTime * 0.06);
      float vC1 = texture(uCoastalNoise, vCapUv1).b - 0.5;
      float vC2 = texture(uCoastalNoise, vCapUv2).b - 0.5;
      float texDispY = (vC1 * 0.085 + vC2 * 0.038) * texWaveMask * clamp(uWaveIntensity, 0.4, 1.5);
      float oceanY = uTideLevel + surfOut.height + fftY + texDispY;

      // Pass 63: 3D Volumetric Breaking Crest Mound + Raised 3D Swash Foam Pillow Lip!
      float foamLump = 0.55 + 0.45 * sin(xz.y * 0.65 + uTime * 1.1) * cos(d * 0.85 - uTime * 0.7);
      float volCrestLift = surfOut.breakMask * (0.20 + 0.22 * foamLump) * clamp(uFoamIntensity, 0.5, 1.5);
      oceanY += volCrestLift;

      float inSwash = smoothstep(-0.35, 0.45, surfOut.distFromEdge);
      // Rounded 3D bubbly swash pillow lip (~4-6cm raised foam ridge at leading tide edge!)
      float lipArch = smoothstep(0.0, 0.08, surfOut.distFromEdge) * (1.0 - smoothstep(0.10, 0.36, surfOut.distFromEdge));
      float swashLipLift = lipArch * (0.048 + 0.024 * sin(xz.y * 1.4 + uTime * 0.8)) * clamp(uFoamIntensity, 0.5, 1.5);
      float swashThickness = (0.014 + 0.026 * smoothstep(0.0, 2.6, surfOut.distFromEdge) + swashLipLift) * inSwash;
      float swashY = bedY + swashThickness;

      // Smoothly transition from deeper ocean surface to the thin swash lens over the beach
      float swashBlend = smoothstep(-3.2, 0.6, d);
      float finalY = mix(max(oceanY, bedY + 0.014), max(oceanY, swashY), swashBlend);
      // Beyond the leading foam lip (dry sand), keep surface just above sand so contact shadow can feather cleanly
      if (surfOut.distFromEdge < 0.0) {
        finalY = bedY + 0.012;
      }

      // Apply horizontal Gerstner crest pitch toward shore + subtle FFT orbital shift
      float horizDamp = smoothstep(-0.2, 2.5, surfOut.distFromEdge) * horizFade;
      vec2 dispXZ = xz + shoreNormal * (surfOut.horizShift * horizDamp) + fftXZ;
      return vec3(dispXZ.x, finalY, dispXZ.y);
    }

    void main() {
      vec3 p = position;

      vec2 simUv = vec2(
        (p.x - uSimBounds.x) * uSimBounds.z + 0.5,
        0.5 - (p.z - uSimBounds.y) * uSimBounds.w
      );
      vSimUv = simUv;

      float inSim = step(0.01, simUv.x) * step(simUv.x, 0.99)
                  * step(0.01, simUv.y) * step(simUv.y, 0.99);
      vec4 sim = texture(uWaterSim, clamp(simUv, vec2(0.01), vec2(0.99)));

      float rDist = length(p.xz - vec2(0.0, 12.0));
      float horizFade = 1.0 - smoothstep(82.0, 162.0, rDist);
      float medW = 1.0 - smoothstep(28.0, 95.0, rDist);

      SurfSample s0, sX, sZ;
      vec3 p0 = evalOceanVertex(p.xz, horizFade, medW, s0);

      // Finite-difference geometric normal from exact 3D displaced shoaling mesh
      float eps = 0.35;
      vec3 pX = evalOceanVertex(p.xz + vec2(eps, 0.0), horizFade, medW, sX);
      vec3 pZ = evalOceanVertex(p.xz + vec2(0.0, eps), horizFade, medW, sZ);
      vec3 geoN = normalize(cross(pZ - p0, pX - p0));

      // Add interactive GPGPU ripple height inside water (damped at swash edge)
      float simHeightMask = inSim * smoothstep(0.0, 1.2, s0.distFromEdge);
      p0.y += sim.r * 0.14 * simHeightMask;

      vWaveH = s0.height;
      vBreakMask = s0.breakMask;
      vWakeMask = s0.wakeMask;
      vCrestThin = s0.crestThin;
      vShoreD = getShoreSignedDist(p0.xz);
      vDistFromEdge = s0.distFromEdge;
      vBedY = getBeachHeightGLSL(p0.xz);
      vGeoNormal = geoN;

      vec4 worldPos = modelMatrix * vec4(p0, 1.0);
      vWorldPos = worldPos.xyz;
      vClipPos = projectionMatrix * viewMatrix * worldPos;
      // Lock planar reflection projection to mean waterline plane (y = uTideLevel)
      vReflClip = uReflViewProj * vec4(worldPos.x, uTideLevel, worldPos.z, 1.0);
      gl_Position = vClipPos;
    }
  `;

  const fragmentShader = /* glsl */ `
    precision highp float;

    uniform sampler2D uWaterSim;
    uniform sampler2D uCausticsMap;
    uniform sampler2D uReflectionMap;
    uniform sampler2D uRefractMap;
    uniform sampler2D uRefractDepth;
    uniform sampler2D uCoastalNoise;

    uniform vec3 uSunDir;
    uniform vec2 uCamNearFar;
    uniform float uTime;
    uniform float uTideLevel;
    uniform float uWaveIntensity;
    uniform float uFoamIntensity;
    uniform float uSunElevation;
    uniform float uReflectStrength;

    ${FFT_OCEAN_GLSL}
    ${COASTAL_SURF_GLSL}

    in vec3 vWorldPos;
    in vec3 vGeoNormal;
    in vec4 vClipPos;
    in vec4 vReflClip;
    in vec2 vSimUv;
    in float vWaveH;
    in float vBreakMask;
    in float vWakeMask;
    in float vCrestThin;
    in float vShoreD;
    in float vDistFromEdge;
    in float vBedY;

    out vec4 fragColor;

    // Exact dielectric Fresnel for Air (n1=1.0) -> Seawater (n2=1.333)
    float evalDielectricFresnel(float cosThetaI) {
      float n1 = 1.0, n2 = 1.333;
      float ci = clamp(cosThetaI, 0.0, 1.0);
      float sin2T = (n1 / n2) * (n1 / n2) * max(0.0, 1.0 - ci * ci);
      float ct = sqrt(max(0.0, 1.0 - sin2T));
      float rs = (n1 * ci - n2 * ct) / max(n1 * ci + n2 * ct, 1e-5);
      float rp = (n1 * ct - n2 * ci) / max(n1 * ct + n2 * ci, 1e-5);
      return clamp(0.5 * (rs * rs + rp * rp), 0.02, 1.0);
    }

    // Pastel golden-hour tropical sky fallback for screen edges & horizon grazing reflections
    vec3 evalBeachSkyReflection(vec3 dir, vec3 sunDir) {
      float h = clamp(dir.y, 0.0, 1.0);
      float sunDot = max(dot(dir, sunDir), 0.0);
      float sunAz = smoothstep(-0.45, 0.88, dot(normalize(vec2(dir.x, dir.z)), normalize(vec2(sunDir.x, sunDir.z))));

      vec3 horizCool  = vec3(0.42, 0.74, 0.96);
      vec3 horizWarm  = vec3(0.66, 0.86, 0.98);
      vec3 horizCol   = mix(horizCool, horizWarm, sunAz * 0.72);

      vec3 midCool    = vec3(0.12, 0.45, 0.87);
      vec3 midWarm    = vec3(0.24, 0.58, 0.91);
      vec3 midCol     = mix(midCool, midWarm, sunAz * 0.55);

      vec3 zenithCool = vec3(0.018, 0.20, 0.68);
      vec3 zenithWarm = vec3(0.048, 0.28, 0.75);
      vec3 zenithCol  = mix(zenithCool, zenithWarm, sunAz * 0.45);

      vec3 sky = mix(horizCol, midCol, smoothstep(0.01, 0.22, h));
      sky = mix(sky, zenithCol, smoothstep(0.16, 0.62, h));

      sky += vec3(1.00, 0.96, 0.86) * pow(sunDot, 10.0) * 0.26;
      return sky;
    }

    float linearizeDepth(float zRaw) {
      float nCam = uCamNearFar.x;
      float fCam = uCamNearFar.y;
      return (2.0 * nCam * fCam) / (fCam + nCam - (zRaw * 2.0 - 1.0) * (fCam - nCam));
    }

    void main() {
      // Per-pixel exact surf & scalloped swash evaluation so edges are razor-crisp!
      SurfSample surf = evalCoastalSurf(vWorldPos.xz, uTime, uTideLevel, uWaveIntensity);
      float d = getShoreSignedDist(vWorldPos.xz);
      float dist = length(cameraPosition - vWorldPos);

      // Organic micro-scalloping of the swash leading edge using COASTAL_NOISE_TEX.b
      vec2 edgeNoiseUv1 = vec2(vWorldPos.z * 0.065, uTime * 0.015);
      vec2 edgeNoiseUv2 = vec2(vWorldPos.z * 0.19 - uTime * 0.02, vWorldPos.x * 0.14);
      float edgeScallop = (texture(uCoastalNoise, edgeNoiseUv1).b - 0.5) * 0.52
                        + (texture(uCoastalNoise, edgeNoiseUv2).b - 0.5) * 0.22;
      float distFromEdge = surf.distFromEdge + edgeScallop;

      // Discard cleanly beyond the subtle leading-edge contact shadow on dry sand
      if (distFromEdge < -0.18) discard;

      // =========================================================================
      // 1. MULTI-SCALE SURFACE NORMAL (3D SHOALING MESH + FFT + MICRO-RIPPLES + GPGPU)
      // =========================================================================
      float simEdgeFade = smoothstep(0.01, 0.08, vSimUv.x) * smoothstep(0.99, 0.92, vSimUv.x)
                        * smoothstep(0.01, 0.08, vSimUv.y) * smoothstep(0.99, 0.92, vSimUv.y);
      vec4 sim = texture(uWaterSim, clamp(vSimUv, vec2(0.01), vec2(0.99)));
      vec2 simN = sim.ba * simEdgeFade * smoothstep(0.0, 0.9, distFromEdge);

      float hFadeN = 1.0 - smoothstep(75.0, 160.0, dist);
      float medWN  = (1.0 - smoothstep(26.0, 95.0, dist)) * smoothstep(-2.0, -24.0, d);
      vec3 wCont   = sampleNoaaFftOcean(vWorldPos.xz, medWN);
      vec2 fftSlope = wCont.yz * 0.72 * smoothstep(-3.0, -24.0, d) * hFadeN;

      // Pass 133: Continuous sub-triangle normal locked 1:1 to the 3D vertex-deformed water wave textures!
      float capMask = (1.0 - smoothstep(14.0, 72.0, dist)) * smoothstep(0.25, 3.2, distFromEdge);
      vec2 capUv1 = vWorldPos.xz * 0.24 + vec2(-uTime * 0.07, uTime * 0.04);
      vec2 capUv2 = vWorldPos.xz * 0.58 + vec2(-uTime * 0.11, -uTime * 0.06);
      float c1  = texture(uCoastalNoise, capUv1).b;
      float c1x = texture(uCoastalNoise, capUv1 + vec2(0.025, 0.0)).b;
      float c1z = texture(uCoastalNoise, capUv1 + vec2(0.0, 0.025)).b;
      float c2  = texture(uCoastalNoise, capUv2).b;
      float c2x = texture(uCoastalNoise, capUv2 + vec2(0.03, 0.0)).b;
      float c2z = texture(uCoastalNoise, capUv2 + vec2(0.0, 0.03)).b;
      vec2 capSlope = (vec2(c1x - c1, c1z - c1) * 1.15 + vec2(c2x - c2, c2z - c2) * 0.55) * capMask;

      vec3 geoN = normalize(vGeoNormal);
      vec3 N = normalize(
        geoN + vec3(-fftSlope.x - capSlope.x + simN.x * 1.35, 0.0, -fftSlope.y - capSlope.y + simN.y * 1.35)
      );
      vec3 V = normalize(cameraPosition - vWorldPos);
      vec3 L = normalize(uSunDir);

      // =========================================================================
      // 2. SCREEN-SPACE SNELL REFRACTION & BEER-LAMBERT TROPICAL WATER OPTICS
      // =========================================================================
      vec2 screenUV = (vClipPos.xy / max(vClipPos.w, 1e-4)) * 0.5 + 0.5;
      float waterLinD = linearizeDepth(gl_FragCoord.z);
      float bgZRaw = texture(uRefractDepth, clamp(screenUV, vec2(0.004), vec2(0.996))).r;
      float bgLinD = linearizeDepth(bgZRaw);
      float rawThick = max(0.0, bgLinD - waterLinD);

      // Passes 127-130: Crystal-Clear Snell Refraction of Real Shore Seabed + Physical Beer-Lambert Absorption!
      // ZERO fake painted water dye, ZERO fake caustic noise texture!
      float contactSafe = smoothstep(0.03, 0.55, rawThick) * smoothstep(0.0, 0.85, distFromEdge);
      vec2 refrOffset = (N.xz * 0.046 + simN * 0.10) * contactSafe;
      vec2 refrUV = clamp(screenUV + refrOffset, vec2(0.004), vec2(0.996));
      float refrSampleZ = texture(uRefractDepth, refrUV).r;
      float refrSampleD = linearizeDepth(refrSampleZ);
      float validSample = step(waterLinD - 0.03, refrSampleD);
      refrUV = mix(clamp(screenUV, vec2(0.004), vec2(0.996)), refrUV, validSample);
      float finalD = mix(bgLinD, refrSampleD, validSample);
      float validThickness = max(0.0, finalD - waterLinD);

      float geoDepth = max(0.0, vWorldPos.y - vBedY);
      float opticalDepth = mix(validThickness, max(validThickness, geoDepth * 1.10), smoothstep(32.0, 98.0, dist));
      float effectivePath = min(opticalDepth, 14.0);

      // True linear HDR Snell-refracted real shore & seabed sand!
      vec3 submergedLinear = max(texture(uRefractMap, refrUV).rgb, vec3(0.0));

      // Pass 136: Sunlit dancing underwater caustics + Passes 115-119 luminous Caribbean aqua-turquoise optics!
      if (opticalDepth > 0.02 && opticalDepth < 3.6 && dist < 58.0) {
        float depthFade = smoothstep(0.02, 0.28, opticalDepth) * exp(-opticalDepth * 0.72) * (1.0 - smoothstep(24.0, 56.0, dist));
        vec2 cUvA = vWorldPos.xz * 0.28 + vec2(-uTime * 0.055, uTime * 0.035) + N.xz * 0.14;
        vec2 cUvB = vWorldPos.xz * 0.37 + vec2(-uTime * 0.042, -uTime * 0.048) - N.xz * 0.12;
        float ambCaus = pow(texture(uCoastalNoise, cUvA).r * texture(uCoastalNoise, cUvB).r, 1.35) * 0.85;
        float gpgpuCaus = 0.0;
        if (simEdgeFade > 0.05) {
          float cVal = max(0.0, texture(uCausticsMap, clamp(vSimUv, vec2(0.02), vec2(0.98))).r - 0.18);
          gpgpuCaus = (cVal * 0.85) / (1.0 + cVal * 1.8) * simEdgeFade;
        }
        submergedLinear += vec3(0.68, 0.94, 0.88) * (ambCaus * 0.24 + gpgpuCaus * 0.44) * depthFade;
      }

      // Passes 115-119 radiant Caribbean aqua-turquoise Beer-Lambert depth optics (see-through at shore -> glowing aqua -> deep cerulean!)
      vec3 sigmaA = vec3(1.38, 0.165, 0.145);
      vec3 transmittance = exp(-effectivePath * sigmaA);

      vec3 shallowTurquoise = vec3(0.042, 0.48, 0.50);
      vec3 midTealAqua      = vec3(0.020, 0.30, 0.42);
      vec3 deepCoastalTeal  = vec3(0.015, 0.15, 0.34);

      float midBlend  = smoothstep(0.55, 2.4, effectivePath);
      float deepBlend = smoothstep(2.2, 6.0, effectivePath);
      vec3 waterBodyLinear = mix(shallowTurquoise, midTealAqua, midBlend);
      waterBodyLinear = mix(waterBodyLinear, deepCoastalTeal, deepBlend);
      waterBodyLinear *= (0.74 + 0.40 * max(dot(N, L), 0.0));

      // Luminous sunlit aqua backlit SSS inside elevated rolling wave crests!
      float backLight = pow(clamp(dot(V, normalize(-L + N * 0.42)), 0.0, 1.0), 2.4);
      float sssMask = surf.crestThin * (0.55 + 1.15 * backLight) * (1.0 - smoothstep(35.0, 105.0, dist));
      vec3 sssGlow = vec3(0.045, 0.46, 0.44) * sssMask * 0.60;

      vec3 refractedLinear = submergedLinear * transmittance + waterBodyLinear * (1.0 - transmittance) + sssGlow;

      // 3. DIELECTRIC FRESNEL REFLECTIONS & GOLDEN-HOUR SUN GLITTER
      float NoV = clamp(dot(N, V), 0.0, 1.0);
      float exactFresnel = evalDielectricFresnel(NoV);

      vec2 baseReflUV = (vReflClip.xy / max(vReflClip.w, 1e-4)) * 0.5 + 0.5;
      vec2 reflShift = vec2(
        N.x * (0.028 + 0.026 * NoV) + simN.x * 0.08,
        N.z * 0.145 + simN.y * 0.12
      );
      vec2 rawReflUV = baseReflUV + reflShift;
      float edgeValid = smoothstep(0.02, 0.12, rawReflUV.x) * smoothstep(0.98, 0.88, rawReflUV.x)
                      * smoothstep(0.02, 0.12, rawReflUV.y) * smoothstep(0.98, 0.88, rawReflUV.y);

      float reflLod = mix(0.50, 1.60, pow(1.0 - NoV, 1.15)) + smoothstep(24.0, 88.0, dist) * 0.65;
      float vSpread = mix(0.003, 0.011, 1.0 - NoV);
      vec2 uvC = clamp(rawReflUV, vec2(0.010), vec2(0.990));
      vec3 rC  = max(textureLod(uReflectionMap, uvC, reflLod).rgb, vec3(0.0));
      vec3 rU  = max(textureLod(uReflectionMap, clamp(uvC + vec2(0.0,  vSpread), vec2(0.010), vec2(0.990)), reflLod + 0.3).rgb, vec3(0.0));
      vec3 rD  = max(textureLod(uReflectionMap, clamp(uvC + vec2(0.0, -vSpread), vec2(0.010), vec2(0.990)), reflLod + 0.3).rgb, vec3(0.0));
      vec3 planarLinear = rC * 0.56 + (rU + rD) * 0.22;

      vec3 R = reflect(-V, N);
      vec3 skyFallbackLinear = evalBeachSkyReflection(R, L);
      vec3 reflLinear = mix(skyFallbackLinear, planarLinear, edgeValid * 0.84);

      // Shallow turquoise stays clear & vivid at steep angles; distant troughs mirror the pastel sky!
      float shallowClear = smoothstep(0.18, 2.4, effectivePath);
      float reflWeight = clamp(
        mix(exactFresnel * 0.42, exactFresnel * 0.96, shallowClear) * uReflectStrength,
        0.020,
        0.86
      );
      // Glassy wet swash mirror sheen right over the wet sand
      // Thin glassy swash over sand is crystal-clear transparent (no solid blue reflection band!)
      float swashClearFade = smoothstep(0.0, 3.6, distFromEdge);
      reflWeight *= mix(0.22, 1.0, swashClearFade);

      vec3 waterLinear = mix(refractedLinear, reflLinear, reflWeight);

      // Golden-hour sun glitter path on the left
      vec3 H = normalize(L + V);
      float NoH = max(dot(N, H), 0.0);
      float sunGlintTight = pow(NoH, 380.0) * 1.65;
      float sunGlintSoft  = pow(NoH, 36.0)  * 0.14;
      vec3 sunGlintCol = vec3(1.30, 1.24, 1.10);
      waterLinear += sunGlintCol * (sunGlintTight + sunGlintSoft) * (0.30 + 0.70 * exactFresnel);

      // =========================================================================
      // 4. MULTI-LAYER ORGANIC SHOREFOAM & TURBULENT BREAKING WHITEWATER
      //    (Pure FBM domain warp — ZERO concentric Voronoi rings!)
      // =========================================================================
      float foamAmt = clamp(uFoamIntensity, 0.5, 1.5);
      vec2 flowCoord = vec2(d, vWorldPos.z);

      // Smooth 2-channel FBM domain warp (sampled from .b at two independent offsets!)
      float warpX = texture(uCoastalNoise, flowCoord * 0.042 + vec2(-uTime * 0.018,  0.006 * uTime)).b - 0.5;
      float warpZ = texture(uCoastalNoise, flowCoord * 0.048 + vec2( 0.43 - uTime * 0.014, 0.27 - 0.005 * uTime)).b - 0.5;
      vec2 fbmWarp = vec2(warpX, warpZ);
      vec2 warpedUv = flowCoord + fbmWarp * 2.1;

      // Passes 33-36: Ultra-fine frothy sunlit whitewater + delicate lacy swash webbing (zero polka-dots!)
      vec4 nMacro = texture(uCoastalNoise, warpedUv * 0.11 + vec2(-uTime * 0.028,  0.005 * uTime));
      vec4 nMed   = texture(uCoastalNoise, warpedUv * 0.34 + vec2(-uTime * 0.048, -0.009 * uTime));
      vec4 nFine  = texture(uCoastalNoise, flowCoord * 0.95 + fbmWarp * 0.45 + vec2(-uTime * 0.068, 0.012 * uTime));
      vec4 nMicro = texture(uCoastalNoise, flowCoord * 2.35 + fbmWarp * 0.25 + vec2(-uTime * 0.092, -0.018 * uTime));

      // --- LAYER A: Frothy 3D Breaking Wave Crest Whitewater ---
      // Organic along-shore break pockets so waves plunge & spill naturally like real ocean surf!
      float zBreakVar = 0.32 + 0.96 * texture(uCoastalNoise, vec2(d * 0.04, vWorldPos.z * 0.065 + 0.15)).b;
      float fineFroth = nMacro.b * 0.38 + nMed.r * 0.28 + nFine.g * 0.22 + nMicro.a * 0.12;
      float crestCore = smoothstep(0.28, 0.68, surf.breakMask * zBreakVar * (0.50 + 1.02 * fineFroth) * foamAmt);
      // Feathered frothy spilling tongue right in front of each breaking curl
      float crestLace = smoothstep(0.32, 0.78, surf.breakMask * zBreakVar * (nMed.r * 0.48 + nFine.r * 0.52) * 1.48 * foamAmt);
      float layerA = clamp(max(crestCore, crestLace * 0.80), 0.0, 1.0);

      // --- LAYER B: Delicate Trailing Cellular Foam Webs Over Turquoise Water ---
      vec2 laceUv1 = warpedUv * 0.24 + vec2(-uTime * 0.036, 0.005 * uTime);
      vec2 laceUv2 = (flowCoord + fbmWarp * 0.9) * 0.56 + vec2(-uTime * 0.052, -0.008 * uTime);
      float web1 = texture(uCoastalNoise, laceUv1).r;
      float web2 = texture(uCoastalNoise, laceUv2).r;
      float patchMask = smoothstep(0.32, 0.76, nMacro.b * 0.62 + nMed.b * 0.38);
      float laceFilaments = smoothstep(0.46, 0.86, (web1 * 0.52 + web2 * 0.54) * (0.35 + 0.92 * patchMask));
      float layerB = clamp(laceFilaments * surf.wakeMask * 0.74 * foamAmt, 0.0, 0.84);

      // --- LAYER C (Passes 123-124): Soft Organically Broken Bubbly Swash Edge & Delicate Foam Lace ---
      // Real shorefoam breaks into frothy bubbly clusters & wispy lace, NEVER a sharp uniform white tape!
      float edgeBreakup = smoothstep(0.22, 0.80, nMacro.b * 0.52 + nMed.b * 0.30 + nFine.r * 0.18);
      float lipWidth = 0.18 + 0.38 * edgeBreakup;
      float lipCore = smoothstep(0.00, 0.09, distFromEdge) * (1.0 - smoothstep(0.09, lipWidth, distFromEdge));
      float lipBubbles = (0.30 + 0.95 * (nFine.r * 0.48 + nMicro.g * 0.52)) * (0.38 + 0.78 * edgeBreakup);
      float swashLip = smoothstep(0.24, 0.76, lipCore * lipBubbles * 1.45 * foamAmt);

      // Delicate lacy foam webs trailing organically behind the swash edge over clear warm sand
      float swashTrailEnv = smoothstep(0.06, 0.36, distFromEdge) * (1.0 - smoothstep(0.95, 3.8, distFromEdge));
      float swashLace = smoothstep(0.40, 0.82, (web1 * 0.50 + web2 * 0.56) * (0.36 + 0.86 * nMed.b));
      float layerC = clamp(max(swashLip * 0.88, swashLace * swashTrailEnv * 0.74 * foamAmt), 0.0, 1.0);

      float totalFoam = clamp(max(max(layerA, layerC), layerB), 0.0, 1.0);
      float foamDistFade = 1.0 - smoothstep(78.0, 150.0, dist) * 0.36;
      totalFoam *= foamDistFade;

      // =========================================================================
      // PASSES 64-66: TRUE 3D VOLUMETRIC SHORE WAVE & TIDE FOAM (4-STEP PARALLAX + BEER-POWDER SSS!)
      // =========================================================================
      if (totalFoam > 0.005) {
        // Foam thickness heightfield: thick tumbling breaking crests (0.34m) + raised swash pillow lip (0.16m) + thin lace (0.04m)
        float foamHeight = max(layerA * 0.34, max(swashLip * 0.16, layerB * 0.04));

        // 4-step view-ray volumetric parallax march through the 3D bubbly foam layer!
        vec2 viewDirXZ = normalize(V.xz + vec2(1e-4));
        vec2 sunDirXZ  = normalize(L.xz + vec2(1e-4));
        float accumDens = 0.0;
        float accumSunOd = 0.0;
        float topRelief = 0.0;

        for (int s = 0; s < 4; s++) {
          float frac = (float(s) + 0.5) * 0.25;
          vec2 pUv = flowCoord - viewDirXZ * (frac * foamHeight * 0.78);
          vec4 fS  = texture(uCoastalNoise, pUv * 0.72 + fbmWarp * 0.38 + vec2(-uTime * 0.062, 0.01 * uTime));
          vec4 fMi = texture(uCoastalNoise, pUv * 2.10 + vec2(-uTime * 0.088, -0.015 * uTime));
          float layerD = clamp((fS.b * 0.45 + fS.g * 0.35 + fMi.g * 0.20) - (1.0 - frac) * 0.22, 0.0, 1.0);
          accumDens += layerD * 0.25;
          if (s == 0) topRelief = fS.g * 0.55 + fMi.a * 0.45;

          vec2 sunUv = pUv + sunDirXZ * (0.28 * foamHeight + 0.06);
          float sD = texture(uCoastalNoise, sunUv * 0.72 + fbmWarp * 0.38 + vec2(-uTime * 0.062, 0.01 * uTime)).b;
          accumSunOd += sD * 0.32;
        }

        // Volumetric micro-bubble normal from high-frequency foam relief
        float bX = texture(uCoastalNoise, flowCoord * 0.95 + fbmWarp * 0.45 + vec2(0.022 - uTime * 0.068, 0.012 * uTime)).g;
        float bZ = texture(uCoastalNoise, flowCoord * 0.95 + fbmWarp * 0.45 + vec2(-uTime * 0.068, 0.022 + 0.012 * uTime)).g;
        vec3 foamN = normalize(N + vec3((topRelief - bX) * 2.4, 0.32, (topRelief - bZ) * 2.4));

        // Beer-Lambert + Powder-Sugar volumetric scattering inside seafoam (matches real sunlit whitewater!)
        float od = accumSunOd * (0.75 + 1.45 * layerA + 0.85 * swashLip);
        float beerDirect = exp(-od * 1.15);
        float beerPowder = (1.0 - exp(-od * 2.4)) * exp(-od * 0.65);
        float sunLit = clamp(dot(foamN, L) * 0.55 + 0.50, 0.0, 1.0);
        float volEnergy = clamp((beerDirect * 0.68 + beerPowder * 1.48) * (0.50 + 0.68 * sunLit), 0.18, 1.35);

        // Deep shadowed underside & bubble crevices (cool sea-aqua-lavender) -> sunlit frothy upper billows (warm cream-white)
        vec3 foamShadowLinear = mix(vec3(0.36, 0.54, 0.66), vec3(0.46, 0.58, 0.68), swashLip);
        vec3 foamLitLinear    = vec3(1.32, 1.34, 1.36);
        vec3 foamColor = mix(foamShadowLinear, foamLitLinear, smoothstep(0.12, 0.92, volEnergy));

        // Warm golden-peach backlit forward-scattering through thin airy foam crests!
        float foamBackScatter = pow(clamp(dot(V, -L), 0.0, 1.0), 3.0);
        foamColor += vec3(0.22, 0.24, 0.22) * foamBackScatter * (layerA * 0.75 + swashLip * 0.55) * (1.0 - accumDens * 0.35);

        // Crisp wet micro-bubble specular glints catching the golden-hour sun!
        vec3 fH = normalize(L + V);
        float bubbleGlint = pow(max(dot(foamN, fH), 0.0), 96.0) * (0.45 + 0.55 * nMicro.a);
        foamColor += vec3(1.35, 1.32, 1.24) * bubbleGlint * 0.48;

        float volAlpha = clamp(totalFoam * (0.68 + 0.55 * accumDens), 0.0, 1.0);
        float foamOpacity = clamp(max(layerA * 0.97, max(swashLip * 0.96, volAlpha * 0.78)), 0.0, 0.98);
        waterLinear = mix(waterLinear, foamColor, foamOpacity);
      }

      // 5. PASS 125: SOFT FEATHERED GLASSY SHORELINE TRANSITION & SUBTLE FOAM CONTACT OCCLUSION
      // Ultra-thin swash lens feathers softly over 0.45m into the warm wet sand (zero harsh razor border!)
      float waterAlpha = smoothstep(-0.06, 0.48, distFromEdge);
      float finalAlpha = clamp(max(waterAlpha, swashLip * 0.86), 0.0, 1.0);

      // Subtle soft contact occlusion ONLY directly beneath thicker bubbly foam clusters
      float shadowBand = smoothstep(-0.12, 0.01, distFromEdge) * (1.0 - smoothstep(0.02, 0.10, distFromEdge)) * edgeBreakup;
      if (distFromEdge < 0.10 && shadowBand > 0.01) {
        vec3 contactShadowCol = vec3(0.24, 0.18, 0.12);
        float shadowAlpha = shadowBand * 0.28 * (1.0 - finalAlpha) * (1.0 - smoothstep(26.0, 62.0, dist));
        waterLinear = mix(contactShadowCol, waterLinear, clamp(finalAlpha / max(finalAlpha + shadowAlpha, 1e-4), 0.0, 1.0));
        finalAlpha = clamp(finalAlpha + shadowAlpha, 0.0, 1.0);
      }

      if (finalAlpha < 0.004) discard;

      // 6. TRUE LINEAR-HDR GOLDEN-HOUR HORIZON HAZE (matched 1:1 with skyBeach.js!)
      float mistD = max(0.0, dist - 28.0);
      float expoMist = 1.0 - exp(-pow(mistD * 0.0072, 1.35));
      vec3 viewDir = normalize(vWorldPos - cameraPosition);
      float sunAz = smoothstep(-0.45, 0.88, dot(normalize(vec2(viewDir.x, viewDir.z)), normalize(vec2(L.x, L.z))));
      vec3 hazeLinear = mix(vec3(0.42, 0.74, 0.96), vec3(0.66, 0.86, 0.98), sunAz * 0.65);
      waterLinear = mix(waterLinear, hazeLinear, clamp(expoMist, 0.0, 0.88));

      fragColor = vec4(max(waterLinear, vec3(0.0)), finalAlpha);
    }
  `;

  const material = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader,
    fragmentShader,
    uniforms: {
      uFftOcean: { value: fftOcean ? fftOcean.texture : null },
      uFftDomains: {
        value: fftOcean
          ? new THREE.Vector3(fftOcean.L, fftOcean.L2, fftOcean.L3)
          : new THREE.Vector3(92.0, 53.7, 14.8),
      },
      uWaveScale: BEACH_LIGHT_UNIFORMS.uWaveIntensity,
      uWaterSim: { value: gpgpu ? gpgpu.getTexture() : null },
      uCausticsMap: { value: causticsGen ? causticsGen.getTexture() : null },
      uReflectionMap: { value: reflectTarget.texture },
      uRefractMap: { value: refractTarget.texture },
      uRefractDepth: { value: refractTarget.depthTexture },
      uCoastalNoise: { value: COASTAL_NOISE_TEX },
      uSimBounds: { value: new THREE.Vector4(SIM_CX, SIM_CZ, 1.0 / SIM_W, 1.0 / SIM_H) },
      uSunDir: BEACH_LIGHT_UNIFORMS.uSunDir,
      uTime: BEACH_LIGHT_UNIFORMS.uTime,
      uTideLevel: BEACH_LIGHT_UNIFORMS.uTideLevel,
      uWaveIntensity: BEACH_LIGHT_UNIFORMS.uWaveIntensity,
      uFoamIntensity: BEACH_LIGHT_UNIFORMS.uFoamIntensity,
      uSunElevation: BEACH_LIGHT_UNIFORMS.uSunElevation,
      uReflectStrength: { value: 0.92 },
      uReflViewProj: { value: reflViewProjMat },
      uCamNearFar: { value: new THREE.Vector2(0.25, 340.0) },
    },
    transparent: true,
    depthWrite: true,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.renderOrder = 4;
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();

  // Subtle interactive golden-white surf spray droplets on click/tap
  const MAX_SPRAY = 180;
  let hasActiveSpray = false;
  const sprayPos = new Float32Array(MAX_SPRAY * 3);
  const sprayVel = new Float32Array(MAX_SPRAY * 3);
  const sprayLife = new Float32Array(MAX_SPRAY);
  const sprayMaxLife = new Float32Array(MAX_SPRAY);
  const spraySize = new Float32Array(MAX_SPRAY);
  for (let i = 0; i < MAX_SPRAY; i++) {
    sprayPos[i * 3 + 1] = -99.0;
    sprayLife[i] = 0.0;
    sprayMaxLife[i] = 1.0;
    spraySize[i] = 0.0;
  }
  let sprayCursor = 0;

  const sprayGeo = new THREE.BufferGeometry();
  sprayGeo.setAttribute('position', new THREE.BufferAttribute(sprayPos, 3));
  sprayGeo.setAttribute('aLife', new THREE.BufferAttribute(sprayLife, 1));
  sprayGeo.setAttribute('aSize', new THREE.BufferAttribute(spraySize, 1));
  const sprayMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uPixelRatio: {
        value: typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 1.2) : 1.0,
      },
    },
    vertexShader: /* glsl */ `
      in float aLife;
      in float aSize;
      uniform float uPixelRatio;
      out float vAlpha;
      void main() {
        vAlpha = clamp(aLife, 0.0, 1.0);
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = clamp(aSize * uPixelRatio * (8.5 / max(-mvPos.z, 1.0)), 1.2, 3.6 * uPixelRatio);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      in float vAlpha;
      out vec4 fragColor;
      void main() {
        if (vAlpha <= 0.01) discard;
        vec2 c = gl_PointCoord - 0.5;
        float r2 = dot(c, c);
        if (r2 > 0.25) discard;
        float core = exp(-r2 * 14.0);
        vec3 col = mix(vec3(0.68, 0.88, 0.86), vec3(1.0, 0.96, 0.90), core);
        fragColor = vec4(col * 0.72, core * vAlpha * 0.68);
      }
    `,
  });
  const sprayPoints = new THREE.Points(sprayGeo, sprayMat);
  sprayPoints.frustumCulled = false;
  sprayPoints.renderOrder = 9;
  mesh.add(sprayPoints);

  function worldToSimUv(wx, wz) {
    const u = ((wx - SIM_CX) / SIM_W) + 0.5;
    const v = 0.5 - ((wz - SIM_CZ) / SIM_H);
    return [clamp(u, 0.04, 0.96), clamp(v, 0.04, 0.96)];
  }

  let simWakeTimer = 0.6;
  function drop(wx, wz, radius = 0.95, strength = -0.26) {
    if (!gpgpu) return;
    simWakeTimer = Math.max(simWakeTimer, 4.5);
    const [u, v] = worldToSimUv(wx, wz);
    gpgpu.addDrop(u, v, radius, strength);
  }

  function addWakeWorld(x0, z0, x1, z1, strength = -0.14, radius = 0.48) {
    if (!gpgpu) return;
    simWakeTimer = Math.max(simWakeTimer, 4.5);
    const [u0, v0] = worldToSimUv(x0, z0);
    const [u1, v1] = worldToSimUv(x1, z1);
    gpgpu.addCapsuleWake(u0, v0, u1, v1, radius, strength);
  }

  function spawnSpray(wx, wz, count = 12, energy = 0.82, dirX = 0, dirZ = 0) {
    const baseY = WATER_LEVEL + BEACH_LIGHT_UNIFORMS.uTideLevel.value;
    for (let k = 0; k < count; k++) {
      const idx = sprayCursor;
      sprayCursor = (sprayCursor + 1) % MAX_SPRAY;
      const ang = Math.random() * Math.PI * 2.0;
      const spd = (0.18 + Math.random() * 0.95) * energy;
      sprayPos[idx * 3]     = wx + (Math.random() - 0.5) * 0.22;
      sprayPos[idx * 3 + 1] = baseY + 0.05 + Math.random() * 0.06;
      sprayPos[idx * 3 + 2] = wz + (Math.random() - 0.5) * 0.22;
      sprayVel[idx * 3]     = Math.cos(ang) * spd + dirX * 0.65;
      sprayVel[idx * 3 + 1] = (0.70 + Math.random() * 1.15) * energy;
      sprayVel[idx * 3 + 2] = Math.sin(ang) * spd + dirZ * 0.65;
      sprayMaxLife[idx] = 0.34 + Math.random() * 0.38;
      sprayLife[idx] = 1.0;
      spraySize[idx] = (0.72 + Math.random() * 1.15) * (0.75 + energy * 0.28);
    }
    if (count > 0) hasActiveSpray = true;
  }

  function updateSpray(dt) {
    if (!hasActiveSpray) return;
    const step = Math.min(dt, 0.05);
    const floorY = WATER_LEVEL + BEACH_LIGHT_UNIFORMS.uTideLevel.value - 0.02;
    let anyActive = false;
    for (let i = 0; i < MAX_SPRAY; i++) {
      if (sprayLife[i] <= 0.0) continue;
      anyActive = true;
      sprayLife[i] = Math.max(0.0, sprayLife[i] - step / sprayMaxLife[i]);
      sprayVel[i * 3]     *= (1.0 - step * 0.65);
      sprayVel[i * 3 + 1] -= 6.4 * step;
      sprayVel[i * 3 + 2] *= (1.0 - step * 0.65);
      sprayPos[i * 3]     += sprayVel[i * 3] * step;
      sprayPos[i * 3 + 1] += sprayVel[i * 3 + 1] * step;
      sprayPos[i * 3 + 2] += sprayVel[i * 3 + 2] * step;
      if (sprayPos[i * 3 + 1] < floorY) {
        sprayLife[i] = 0.0;
        sprayPos[i * 3 + 1] = -99.0;
      }
    }
    hasActiveSpray = anyActive;
    if (anyActive) {
      sprayGeo.attributes.position.needsUpdate = true;
      sprayGeo.attributes.aLife.needsUpdate = true;
      sprayGeo.attributes.aSize.needsUpdate = true;
    }
  }

  const causLightVec = new THREE.Vector3(
    initialSunDir.x * 0.35,
    Math.max(0.76, initialSunDir.y + 0.52),
    initialSunDir.z * 0.35
  ).normalize();

  if (gpgpu) {
    for (let s = 0; s < 3; s++) gpgpu.step();
    gpgpu.updateNormals();
    if (causticsGen) causticsGen.update(renderer, gpgpu.getTexture(), causLightVec);
  }

  const lookDir = new THREE.Vector3();
  const targetPt = new THREE.Vector3();
  const prevCamPos = new THREE.Vector3(1e9, 1e9, 1e9);
  const prevCamQuat = new THREE.Quaternion(0, 0, 0, 1);
  let frameIdx = 0;
  let reflectionRenderCount = 0;
  let causFrame = 0;
  let refractOnlyHide = null;

  function update(rend, scene, camera, time, dt, currentSunDir) {
    const safeDt = typeof dt === 'number' ? dt : 1.0 / 60.0;
    if (typeof time === 'number') {
      BEACH_LIGHT_UNIFORMS.uTime.value = time;
    }
    if (currentSunDir) {
      BEACH_LIGHT_UNIFORMS.uSunDir.value.copy(currentSunDir).normalize();
      causLightVec.set(
        currentSunDir.x * 0.35,
        Math.max(0.76, currentSunDir.y + 0.52),
        currentSunDir.z * 0.35
      ).normalize();
    }

    material.uniforms.uCamNearFar.value.set(camera.near, camera.far);
    updateSpray(safeDt);

    // Idle-sleep governed GPGPU wave & caustics solver (0 GPU cost when calm)
    if (gpgpu && simWakeTimer > 0) {
      simWakeTimer = Math.max(0, simWakeTimer - safeDt);
      const stepped = gpgpu.advance(safeDt);
      material.uniforms.uWaterSim.value = gpgpu.getTexture();
      if (stepped && causticsGen && ((causFrame++ & 1) === 0)) {
        causticsGen.update(rend, gpgpu.getTexture(), causLightVec);
        material.uniforms.uCausticsMap.value = causticsGen.getTexture();
      }
    }

    const f = frameIdx++;
    camera.updateMatrixWorld(true);
    const camMoved = prevCamPos.distanceToSquared(camera.position) > 1e-8
                  || Math.abs(prevCamQuat.dot(camera.quaternion)) < 0.9999999;
    if (camMoved) {
      prevCamPos.copy(camera.position);
      prevCamQuat.copy(camera.quaternion);
    }

    const tideY = WATER_LEVEL + BEACH_LIGHT_UNIFORMS.uTideLevel.value;
    waterClipPlane.constant = -(tideY - 0.04);

    // Zero-lag lock during camera motion; gently throttle while stationary for mobile headroom
    const doRefract = (f === 0) || camMoved || ((f % 4) === 0);
    const doReflect = (f === 0) || camMoved || ((f % 3) === 0);

    if (doRefract) {
      mesh.visible = false;
      if (refractOnlyHide) {
        for (let i = 0; i < refractOnlyHide.length; i++) refractOnlyHide[i].visible = false;
      }
      const prevTarget = rend.getRenderTarget();
      const prevShadow = rend.shadowMap.needsUpdate;
      rend.shadowMap.needsUpdate = false;
      rend.setRenderTarget(refractTarget);
      rend.clear();
      rend.render(scene, camera);
      rend.shadowMap.needsUpdate = prevShadow;
      rend.setRenderTarget(prevTarget);
      if (refractOnlyHide) {
        for (let i = 0; i < refractOnlyHide.length; i++) refractOnlyHide[i].visible = true;
      }
      mesh.visible = true;
    }

    if (doReflect) {
      reflectionRenderCount++;
      reflectCam.fov = camera.fov;
      reflectCam.aspect = camera.aspect;
      reflectCam.near = camera.near;
      reflectCam.far = camera.far;
      reflectCam.projectionMatrix.copy(camera.projectionMatrix);
      reflectCam.position.set(camera.position.x, 2.0 * tideY - camera.position.y, camera.position.z);
      camera.getWorldDirection(lookDir);
      lookDir.y = -lookDir.y;
      targetPt.copy(reflectCam.position).add(lookDir);
      reflectCam.up.set(0, 1, 0);
      reflectCam.lookAt(targetPt);
      reflectCam.updateMatrixWorld(true);
      reflViewProjMat.multiplyMatrices(reflectCam.projectionMatrix, reflectCam.matrixWorldInverse);

      mesh.visible = false;
      const prevTarget = rend.getRenderTarget();
      const prevShadow = rend.shadowMap.needsUpdate;
      const prevClips = rend.clippingPlanes;
      rend.shadowMap.needsUpdate = false;
      rend.clippingPlanes = [waterClipPlane];
      rend.setRenderTarget(reflectTarget);
      rend.clear();
      rend.render(scene, reflectCam);
      rend.clippingPlanes = prevClips;
      rend.shadowMap.needsUpdate = prevShadow;
      rend.setRenderTarget(prevTarget);
      mesh.visible = true;
    }
  }

  mesh.update = update;

  return {
    mesh,
    material,
    gpgpu,
    setRefractOnlyHide: (arr) => { refractOnlyHide = arr; },
    drop,
    addDropWorld: drop,
    addWakeWorld,
    wake: addWakeWorld,
    spawnSpray,
    isSimAwake: () => simWakeTimer > 0,
    getReflectionRenderCount: () => reflectionRenderCount,
    update,
  };
}
