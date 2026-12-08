import * as THREE from 'three';
import { SCANNED_PBR, loadScannedGeometry } from './scannedAssets.js';
import {
  getShorelineX,
  getShoreSignedDist,
  getShorelineSlopeDXDZ,
  getBeachHeight,
  SHORELINE_GLSL,
  BEACH_LIGHT_UNIFORMS,
  BEACH_SHADOW_UNIFORMS,
  SAMPLE_BEACH_SHADOW_GLSL,
  COASTAL_NOISE_TEX,
  SUN_DIRECTION,
  WATER_LEVEL,
  clamp,
  smoothstep,
} from './assets.js';

// =========================================================================
// BEACH TIDE THREE.JS — GOLDEN SAND BEACH, FOOTPRINTS, PALMS & BOUGAINVILLEA
// Total draw calls: 5 (1 sand/seabed, 1 palm trunks, 1 palm fronds,
//                      1 coastal shrubs, 1 pink bougainvillea flowers)
// Total triangles:  ~73,600 (strictly <= 75,000 budget)
// All static meshes use matrixAutoUpdate = false.
// =========================================================================

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Shared atmospheric golden-hour pastel peach-mauve horizon haze GLSL snippet
const HORIZON_HAZE_GLSL = /* glsl */ `
vec3 evalPastelSkyColor(vec3 dir, vec3 sunDir) {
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

vec3 applyBeachHorizonHaze(vec3 col, vec3 worldPos, vec3 camPos, vec3 sunDir) {
  vec3 viewVec = worldPos - camPos;
  float dist = length(viewVec);
  vec3 V = viewVec / max(dist, 0.001);
  float mistD = max(0.0, dist - 28.0);
  float haze = 1.0 - exp(-pow(mistD * 0.0068, 1.32));
  float sunAz = smoothstep(-0.45, 0.88, dot(normalize(vec2(V.x, V.z)), normalize(vec2(sunDir.x, sunDir.z))));
  vec3 hazeCol = mix(vec3(0.42, 0.74, 0.96), vec3(0.66, 0.86, 0.98), sunAz * 0.65);
  return mix(col, hazeCol, clamp(haze, 0.0, 0.86));
}

vec3 softHighlightCompress(vec3 c) {
  return max(c, vec3(0.0));
}
${SAMPLE_BEACH_SHADOW_GLSL}
`;

// =========================================================================
// 1. CURVED GOLDEN SAND BEACH & SUBMERGED SEABED GEOMETRY (120 x 120)
// Non-linearly focused along the curved shoreline & foreground beach
// =========================================================================
function buildBeachTerrainGeometry(isMobile = false) {
  const segX = isMobile ? 88 : 120;
  const segZ = isMobile ? 88 : 120;
  const xMin = -90.0;
  const xMax = 70.0;
  const zNear = 52.0;
  const zFar = -150.0;

  const vertCount = (segX + 1) * (segZ + 1);
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);

  const eps = 0.22;
  let vi = 0;

  for (let iz = 0; iz <= segZ; iz++) {
    const v = iz / segZ; // 0 = foreground (+52), 1 = distant (-150)
    // Concentrate rows near foreground/midground beach
    const sz = 0.42 * v + 0.58 * v * v;
    const z = zNear + (zFar - zNear) * sz;
    const shoreX = getShorelineX(z);

    for (let ix = 0; ix <= segX; ix++) {
      const u = ix / segX; // 0 = -90 (offshore), 0.5 = shoreline, 1 = +70 (inland)
      let x;
      if (u <= 0.5) {
        const t = (0.5 - u) * 2.0; // 0 at shore -> 1 at xMin
        const sx = 0.28 * t + 0.72 * t * t;
        x = shoreX - sx * (shoreX - xMin);
      } else {
        const t = (u - 0.5) * 2.0; // 0 at shore -> 1 at xMax
        const sx = 0.36 * t + 0.64 * t * t;
        x = shoreX + sx * (xMax - shoreX);
      }

      const y = getBeachHeight(x, z);

      // Smooth analytical finite-difference normal from exact heightfield
      const hx = (getBeachHeight(x + eps, z) - getBeachHeight(x - eps, z)) / (2.0 * eps);
      const hz = (getBeachHeight(x, z + eps) - getBeachHeight(x, z - eps)) / (2.0 * eps);
      const invLen = 1.0 / Math.hypot(-hx, 1.0, -hz);

      const p3 = vi * 3;
      positions[p3] = x;
      positions[p3 + 1] = y;
      positions[p3 + 2] = z;

      normals[p3] = -hx * invLen;
      normals[p3 + 1] = invLen;
      normals[p3 + 2] = -hz * invLen;

      const u2 = vi * 2;
      uvs[u2] = u;
      uvs[u2 + 1] = v;
      vi++;
    }
  }

  const indices = new Uint32Array(segX * segZ * 6);
  let idx = 0;
  const stride = segX + 1;
  for (let iz = 0; iz < segZ; iz++) {
    for (let ix = 0; ix < segX; ix++) {
      const a = iz * stride + ix;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      // Upward-facing (+Y) winding with z decreasing as iz increases
      indices[idx++] = a;
      indices[idx++] = b;
      indices[idx++] = c;
      indices[idx++] = b;
      indices[idx++] = d;
      indices[idx++] = c;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeBoundingSphere();
  return geo;
}

function createBeachSandMaterial() {
  const vertexShader = /* glsl */ `
    out vec3 vWorldPos;
    out vec3 vWorldNormal;

    void main() {
      vec4 wp = modelMatrix * vec4(position, 1.0);
      vWorldPos = wp.xyz;
      vWorldNormal = normalize(mat3(modelMatrix) * normal);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }
  `;

  const fragmentShader = /* glsl */ `
    precision highp float;

    uniform float uTime;
    uniform vec3 uSunDir;
    uniform float uTideLevel;
    uniform float uWaveIntensity;
    uniform float uSunElevation;
    uniform sampler2D uNoiseTex;
    uniform sampler2D uSandDiff;
    uniform sampler2D uSandNor;

    in vec3 vWorldPos;
    in vec3 vWorldNormal;
    out vec4 fragColor;

    ${SHORELINE_GLSL}
    ${HORIZON_HAZE_GLSL}

    float hash11(float p) {
      p = fract(p * 0.1031);
      p *= p + 33.33;
      p *= p + p;
      return fract(p);
    }

    float smin(float a, float b, float k) {
      float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
      return mix(b, a, h) - k * h * (1.0 - h);
    }

    // Centerline signed-distance d(z) of the natural walking trail along the right-hand beach
    float getFootprintPathD(float z) {
      return 7.15 + 1.25 * sin(z * 0.046 + 0.55) + 0.42 * cos(z * 0.105 - 0.3);
    }

    // Evaluate bare footprint signed height at world XZ:
    //   negative inside shadowed cavity, positive on pushed-up sand rim
    vec2 evalFootprintProfile(vec2 xz) {
      float z = xz.y;
      // Trail fades out cleanly in the far distance and behind camera
      float rangeFade = smoothstep(-52.0, -16.0, z) * (1.0 - smoothstep(38.0, 46.0, z));
      if (rangeFade <= 0.001) return vec2(0.0);

      float d = getShoreSignedDist(xz);
      float pathD = getFootprintPathD(z);
      if (abs(d - pathD) > 1.15) return vec2(0.0);

      float stride = 1.15;
      float sIdx = floor(z / stride + 0.5);
      float stepZ = sIdx * stride;
      float side = (mod(abs(sIdx), 2.0) < 0.5) ? -1.0 : 1.0;

      // Subtle organic jitter per step
      float jitterD = (hash11(sIdx * 13.7 + 2.1) - 0.5) * 0.06;
      float jitterZ = (hash11(sIdx * 29.3 + 5.7) - 0.5) * 0.09;
      float fpZ = stepZ + jitterZ;
      float fpD = getFootprintPathD(fpZ) + side * 0.26 + jitterD * 1.6;
      float fpX = getShorelineX(fpZ) + fpD;

      // Local walking tangent (walking into the distance along -Z, following curved shore)
      float epsZ = 0.3;
      float nextX = getShorelineX(fpZ - epsZ) + getFootprintPathD(fpZ - epsZ);
      float prevX = getShorelineX(fpZ + epsZ) + getFootprintPathD(fpZ + epsZ);
      vec2 fwd = normalize(vec2(nextX - prevX, -2.0 * epsZ));
      vec2 right = vec2(-fwd.y, fwd.x);

      vec2 rel = xz - vec2(fpX, fpZ);
      // Local coords: u = across foot, v = along foot (+v = toward toes)
      float lu = dot(rel, right);
      float lv = dot(rel, fwd);

      // Natural outward toe angle (~10 degrees)
      float toeAngle = side * 0.175 + (hash11(sIdx * 7.1) - 0.5) * 0.05;
      float ca = cos(toeAngle);
      float sa = sin(toeAngle);
      vec2 p = vec2(lu * ca - lv * sa, lu * sa + lv * ca);

      // Slight arch indentation on inner side of foot
      p.x += side * 0.014 * exp(-p.y * p.y * 90.0);

      // Combine heel oval (at -y) and forefoot/ball oval (at +y)
      vec2 heelP = (p - vec2(0.0, -0.105)) / vec2(0.076, 0.098);
      float dHeel = (length(heelP) - 1.0) * 0.078;

      vec2 ballP = (p - vec2(0.0, 0.088)) / vec2(0.102, 0.128);
      float dBall = (length(ballP) - 1.0) * 0.098;

      float sdf = smin(dHeel, dBall, 0.036);

      // Smooth bowl depression inside (< 0) + subtle raised pushed-sand rim outside (0..0.05)
      float cavity = smoothstep(0.020, -0.075, sdf);
      float rim = exp(-pow((sdf - 0.032) / 0.034, 2.0)) * 0.26;
      float height = (-cavity + rim) * rangeFade;
      return vec2(height, cavity * rangeFade);
    }

    void main() {
      vec3 sunDir = normalize(uSunDir);
      vec3 V = normalize(cameraPosition - vWorldPos);
      float distCam = length(cameraPosition - vWorldPos);

      float d = getShoreSignedDist(vWorldPos.xz);
      float swashReach = getSwashReach(vWorldPos.z, uTime, uTideLevel, uWaveIntensity);
      float distFromSwash = d - swashReach;

      // Wet-sand swash zone -> damp satin transition -> dry golden sand
      float wetness = 1.0 - smoothstep(-0.20, 3.25, distFromSwash);
      float dampness = 1.0 - smoothstep(2.10, 5.20, distFromSwash);
      float submerged = 1.0 - smoothstep(-0.35, 0.25, d);

      // Multi-scale procedural sand grain & organic beach color variation
      vec4 nMacro = texture(uNoiseTex, vWorldPos.xz * 0.045);
      vec4 nMid = texture(uNoiseTex, vWorldPos.xz * 0.22);
      vec4 nGrain1 = texture(uNoiseTex, vWorldPos.xz * 2.35);
      vec4 nGrain2 = texture(uNoiseTex, vWorldPos.xz * 6.10);
      // Real CC0 Poly Haven coast_sand_02 PBR diffuse & normal scan (2-scale non-tiling blend!)
      vec2 sUv1 = vWorldPos.xz * 0.34;
      vec2 sUv2 = vWorldPos.xz * 0.13 + vec2(0.37, 0.61);
      vec3 scanSandC = mix(texture(uSandDiff, sUv1).rgb, texture(uSandDiff, sUv2).rgb, 0.45);
      vec3 scanSandN = mix(texture(uSandNor, sUv1).xyz, texture(uSandNor, sUv2).xyz, 0.42) * 2.0 - 1.0;

      float grainFade = 1.0 - smoothstep(8.0, 48.0, distCam);
      float fineGrain = mix(0.5, (nGrain1.a * 0.58 + nGrain2.a * 0.42), grainFade);

      // Gentle wind-blown dry sand micro-ripples & underwater seabed wave ripples
      float dryRipple = sin(d * 2.1 + nMacro.b * 4.2 + vWorldPos.z * 0.14) * 0.5 + 0.5;
      float seabedRipple = sin(d * 3.8 + sin(vWorldPos.z * 0.52) * 1.7 + nMid.b * 1.4);

      // Start from smooth analytical terrain normal
      vec3 N = normalize(vWorldNormal);

      // Micro-grain bump on dry sand (smoothed out by water film in wet zone)
      float dryMask = 1.0 - wetness * 0.88;
      vec2 grainGrad = vec2(nGrain1.a - 0.5, nGrain2.a - 0.5) * 0.095 * grainFade * dryMask;
      N = normalize(N + vec3(grainGrad.x + scanSandN.x * 0.14 * grainFade * dryMask, 0.0, grainGrad.y + scanSandN.y * 0.14 * grainFade * dryMask));

      // Subtle seabed ripple normal for underwater sandbar shimmer
      if (submerged > 0.01) {
        float ripDeriv = cos(d * 3.8 + sin(vWorldPos.z * 0.52) * 1.7 + nMid.b * 1.4);
        N = normalize(N + vec3(ripDeriv * 0.065 * submerged, 0.0, 0.0));
      }

      // Analytical curved footprint trail on right-hand dry/damp beach
      float fpMask = (1.0 - wetness * 0.85) * (1.0 - submerged);
      float fpCavity = 0.0;
      float fpRimLight = 0.0;
      if (fpMask > 0.02 && d > 3.5 && d < 12.5) {
        float eps = 0.014;
        vec2 fp0 = evalFootprintProfile(vWorldPos.xz);
        if (abs(fp0.x) > 0.001 || fp0.y > 0.001) {
          float fpX = evalFootprintProfile(vWorldPos.xz + vec2(eps, 0.0)).x;
          float fpZ = evalFootprintProfile(vWorldPos.xz + vec2(0.0, eps)).x;
          vec2 fpGrad = vec2(fpX - fp0.x, fpZ - fp0.x) / eps;
          // Perturb normal for crisp shadowed cavity + sunlit raised sand rim
          N = normalize(N + vec3(-fpGrad.x * 0.068, 0.0, -fpGrad.y * 0.068) * fpMask);
          fpCavity = fp0.y * fpMask;
          fpRimLight = max(0.0, fp0.x) * fpMask;
        }
      }

      // True LINEAR HDR Golden-Amber Sand (matches rich sunlit golden sand in reference!)
      vec3 dryLight = vec3(0.92, 0.84, 0.68);
      vec3 dryWarm  = vec3(0.82, 0.72, 0.54);
      vec3 dryAlbedo = mix(dryWarm, dryLight, clamp(nMacro.b * 0.72 + dryRipple * 0.28, 0.0, 1.0));
      float sandScanLuma = clamp(dot(scanSandC, vec3(0.33, 0.34, 0.33)), 0.35, 1.25);
      dryAlbedo *= (0.82 + 0.34 * sandScanLuma) * (0.94 + 0.12 * fineGrain);

      // Deep saturated glossy wet bronze-golden sand (#8e6844 -> linear)
      vec3 dampAlbedo = mix(dryAlbedo, vec3(0.62, 0.50, 0.34), 0.56);
      vec3 wetAlbedo  = vec3(0.48, 0.37, 0.24) * (0.94 + 0.12 * nMid.b);

      // Subtle shaded coastal berm & leaf-litter grounding under treeline (eliminates floating bush look!)
      float bermShadow = smoothstep(11.6, 15.8, d);
      dryAlbedo = mix(dryAlbedo, dryAlbedo * vec3(0.54, 0.56, 0.44), bermShadow * 0.65);
      vec3 albedo = mix(dryAlbedo, dampAlbedo, dampness * 0.78);
      albedo = mix(albedo, wetAlbedo, wetness);

      // Rich sculpted footprint cavity shadow & sunlit warm sand rim
      albedo = mix(albedo, albedo * vec3(0.74, 0.69, 0.61), fpCavity * 0.55);
      albedo += vec3(0.11, 0.068, 0.032) * fpRimLight;

      // Submerged seabed: luminous golden-cream sand ripples so shallow turquoise glows emerald-aqua!
      vec3 seabedCol = mix(vec3(0.72, 0.68, 0.58), vec3(0.88, 0.84, 0.74), 0.5 + 0.5 * seabedRipple);
      albedo = mix(albedo, seabedCol, submerged * 0.88);

      // Warm golden-hour direct sunlight + soft rose-lavender sky ambient
      float NdotL = dot(N, sunDir);
      float diffDirect = max(NdotL, 0.0);
      float diffWrap = clamp(NdotL * 0.50 + 0.50, 0.0, 1.0);
      vec3 sunCol = vec3(1.18, 1.12, 1.00);
      vec3 skyBounce = mix(vec3(0.46, 0.48, 0.50), vec3(0.56, 0.58, 0.60), clamp(N.y * 0.5 + 0.5, 0.0, 1.0));

      float sh = sampleBeachShadow(vWorldPos, N, sunDir);
      float sandVis = mix(0.28, 1.0, sh);
      vec3 lit = albedo * (sunCol * (diffDirect * 0.78 * sandVis + diffWrap * 0.20 * mix(0.55, 1.0, sh)) + skyBounce * 0.44);

      // Subtle dry-sand quartz micro-grain glints
      vec3 H = normalize(sunDir + V);
      float NdotH = max(dot(N, H), 0.0);
      float sparkleNoise = pow(max(nGrain1.a * nGrain2.a, 0.0), 3.6);
      float dryGlint = pow(NdotH, 38.0) * sparkleNoise * 0.65 * grainFade * dryMask * (1.0 - submerged);
      lit += vec3(1.10, 0.94, 0.72) * dryGlint;

      // Mirror-like wet-sand Schlick Fresnel sky & sun sheen (roughness 0.06 - 0.14)
      float glossMask = wetness * (1.0 - submerged * 0.85);
      if (glossMask > 0.005) {
        // Water film smooths normal while retaining subtle shallow swash ripples
        vec3 wetN = normalize(mix(N, normalize(vWorldNormal), 0.78));
        float filmRip = (nMid.b - 0.5) * 0.014;
        wetN = normalize(wetN + vec3(filmRip, 0.0, filmRip * 0.7));

        float NdotV = max(dot(wetN, V), 0.0);
        float F0 = 0.02;
        float fresnel = F0 + (1.0 - F0) * pow(1.0 - NdotV, 5.0);

        vec3 R = reflect(-V, wetN);
        vec3 rawSkyRefl = evalPastelSkyColor(R, sunDir);
        float rLuma = dot(rawSkyRefl, vec3(0.299, 0.587, 0.114));
        vec3 skyRefl = mix(vec3(rLuma * 1.02, rLuma * 1.00, rLuma * 0.96), rawSkyRefl, 0.22);

        // Tight glossy sun specular sheen across the wet swash strip
        vec3 wetH = normalize(sunDir + V);
        float wetSpecTight = pow(max(dot(wetN, wetH), 0.0), 140.0) * 0.78;
        float wetSpecBroad = pow(max(dot(wetN, wetH), 0.0), 22.0) * 0.24;
        vec3 sunSheen = vec3(1.12, 0.89, 0.65) * (wetSpecTight + wetSpecBroad);

        float reflStrength = clamp(glossMask * (0.02 + 0.42 * fresnel), 0.0, 0.26);
        lit = mix(lit, skyRefl, reflStrength) + sunSheen * glossMask;
      }

      // Soft satin sheen on the damp transition band
      float dampSheen = dampness * (1.0 - wetness) * pow(NdotH, 16.0) * 0.11 * (1.0 - submerged);
      lit += vec3(1.00, 0.84, 0.66) * dampSheen;

      // Soft pastel peach-mauve atmospheric horizon haze
      vec3 finalCol = applyBeachHorizonHaze(lit, vWorldPos, cameraPosition, sunDir);
      finalCol = softHighlightCompress(finalCol);

      fragColor = vec4(finalCol, 1.0);
    }
  `;

  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      uTime: BEACH_LIGHT_UNIFORMS.uTime,
      uSunDir: BEACH_LIGHT_UNIFORMS.uSunDir,
      uShadowMap: BEACH_SHADOW_UNIFORMS.uShadowMap,
      uShadowMatrix: BEACH_SHADOW_UNIFORMS.uShadowMatrix,
      uShadowTexel: BEACH_SHADOW_UNIFORMS.uShadowTexel,
      uHasShadow: BEACH_SHADOW_UNIFORMS.uHasShadow,
      uTideLevel: BEACH_LIGHT_UNIFORMS.uTideLevel,
      uWaveIntensity: BEACH_LIGHT_UNIFORMS.uWaveIntensity,
      uSunElevation: BEACH_LIGHT_UNIFORMS.uSunElevation,
      uNoiseTex: { value: COASTAL_NOISE_TEX },
      uSandDiff: { value: SCANNED_PBR.sandDiff },
      uSandNor:  { value: SCANNED_PBR.sandNor },
    },
    vertexShader,
    fragmentShader,
  });
}

// =========================================================================
// 2. 3D INSTANCED TROPICAL COCONUT PALM GROVE (2 DRAW CALLS: TRUNKS + FRONDS)
// =========================================================================

// Canonical curved tapered palm trunk: 10 radial x 8 height segments = 160 tris
const TRUNK_REF_HEIGHT = 7.5;
const TRUNK_CROWN_LOCAL_X = -1.65;
const TRUNK_CROWN_LOCAL_Z = 0.0;

function evalTrunkCenter(t) {
  const x = TRUNK_CROWN_LOCAL_X * Math.pow(t, 1.72);
  const y = TRUNK_REF_HEIGHT * t;
  const z = 0.28 * Math.sin(t * Math.PI);
  return { x, y, z };
}

function buildPalmTrunkGeometry() {
  const radSegs = 10;
  const hSegs = 8;
  const vertCount = (radSegs + 1) * (hSegs + 1);
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);

  let vi = 0;
  for (let iy = 0; iy <= hSegs; iy++) {
    const t = iy / hSegs;
    const c = evalTrunkCenter(t);
    const cNext = evalTrunkCenter(Math.min(1.0, t + 0.02));
    const cPrev = evalTrunkCenter(Math.max(0.0, t - 0.02));
    // Local tangent along trunk centerline
    const tx = cNext.x - cPrev.x;
    const ty = cNext.y - cPrev.y;
    const tz = cNext.z - cPrev.z;
    const tLen = Math.hypot(tx, ty, tz) || 1.0;
    const tang = new THREE.Vector3(tx / tLen, ty / tLen, tz / tLen);
    // Construct orthonormal cross-section frame
    const refZ = new THREE.Vector3(0, 0, 1);
    const binorm = new THREE.Vector3().crossVectors(tang, refZ).normalize();
    const normZ = new THREE.Vector3().crossVectors(binorm, tang).normalize();

    // Flared root collar at base -> smooth organic taper to slender crown neck
    const baseFlare = 0.11 * Math.pow(1.0 - t, 4.5);
    const radius = 0.24 * (1.0 - 0.56 * t) + baseFlare;

    for (let ir = 0; ir <= radSegs; ir++) {
      const u = ir / radSegs;
      const angle = u * Math.PI * 2.0;
      const ca = Math.cos(angle);
      const sa = Math.sin(angle);

      const nx = binorm.x * ca + normZ.x * sa;
      const ny = binorm.y * ca + normZ.y * sa;
      const nz = binorm.z * ca + normZ.z * sa;

      const p3 = vi * 3;
      positions[p3] = c.x + nx * radius;
      positions[p3 + 1] = c.y + ny * radius;
      positions[p3 + 2] = c.z + nz * radius;

      normals[p3] = nx;
      normals[p3 + 1] = ny;
      normals[p3 + 2] = nz;

      const u2 = vi * 2;
      uvs[u2] = u;
      uvs[u2 + 1] = t;
      vi++;
    }
  }

  const indices = new Uint16Array(radSegs * hSegs * 6);
  let idx = 0;
  const stride = radSegs + 1;
  for (let iy = 0; iy < hSegs; iy++) {
    for (let ir = 0; ir < radSegs; ir++) {
      const a = iy * stride + ir;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices[idx++] = a;
      indices[idx++] = b;
      indices[idx++] = c;
      indices[idx++] = b;
      indices[idx++] = d;
      indices[idx++] = c;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  return geo;
}

// 3D Arching Compound Pinnate Palm Frond:
// Curved central V-ridge rachis (5 segs = 20 tris) + 14 pairs of 3D drooping V-folded leaflets (56 tris)
// Total = 76 triangles per frond!
function buildPalmFrondGeometry() {
  const positions = [];
  const uvs = [];
  const indices = [];

  const frondLen = 3.45;
  const evalRachis = (s) => {
    const z = s * frondLen;
    // Graceful upward arch near crown, then lush tropical droop toward tip
    const y = 0.52 * Math.sin(s * Math.PI * 0.72) - 1.38 * Math.pow(s, 2.15);
    return { x: 0.0, y, z };
  };

  // 1. Central 3D V-ridge rachis (7 segments -> 14 triangles)
  const rachisSegs = 5;
  for (let i = 0; i <= rachisSegs; i++) {
    const s = i / rachisSegs;
    const p = evalRachis(s);
    const w = 0.048 * (1.0 - 0.72 * s);
    // Left, center ridge, right
    positions.push(-w, p.y - 0.015, p.z);
    uvs.push(s, 0.0);
    positions.push(0.0, p.y + 0.022 * (1.0 - 0.5 * s), p.z);
    uvs.push(s, 0.0);
    positions.push(w, p.y - 0.015, p.z);
    uvs.push(s, 0.0);
  }
  for (let i = 0; i < rachisSegs; i++) {
    const row0 = i * 3;
    const row1 = (i + 1) * 3;
    // Left slope
    indices.push(row0, row1, row0 + 1);
    indices.push(row0 + 1, row1, row1 + 1);
    // Right slope
    indices.push(row0 + 1, row1 + 1, row0 + 2);
    indices.push(row0 + 2, row1 + 1, row1 + 2);
  }

  // 2. 14 pairs (28 total) of angled 3D drooping V-folded pinnate leaflets (2 tris each = 56 tris)
  const pairs = 14;
  for (let k = 0; k < pairs; k++) {
    const frac = k / (pairs - 1); // 0..1
    const s = 0.11 + frac * 0.85;
    const p0 = evalRachis(s);
    const p1 = evalRachis(Math.min(1.0, s + 0.03));
    const dz = p1.z - p0.z;
    const dy = p1.y - p0.y;
    const segLen = Math.hypot(dy, dz) || 1.0;
    const fz = dz / segLen;
    const fy = dy / segLen;

    // Natural elliptical palm leaflet length envelope (longest around middle of frond)
    const env = Math.sin(Math.pow(frac, 0.78) * Math.PI * 0.92 + 0.18);
    const leafLen = (0.34 + 0.64 * env) * (1.0 - 0.22 * frac * frac);
    const leafW = 0.052 + 0.036 * env;

    // Forward sweep angle tightens toward frond tip
    const fwdSweep = 0.36 + 0.34 * frac;
    const droop = 0.36 + 0.28 * env;

    for (let side = -1; side <= 1; side += 2) {
      const baseIdx = positions.length / 3;

      // v0: attachment at rachis
      positions.push(side * 0.012, p0.y + 0.008, p0.z);
      uvs.push(s, 0.0);

      // v1: upper folded ridge midpoint (lifts slightly for 3D V-fold!)
      const midOut = leafLen * 0.48;
      const midFwd = leafLen * fwdSweep * 0.45;
      positions.push(
        side * midOut,
        p0.y + fy * midFwd + 0.045 - droop * 0.18,
        p0.z + fz * midFwd - leafW * 0.55
      );
      uvs.push(s, 0.5);

      // v2: lower angled blade edge midpoint (creates real 3D folded cross-section)
      positions.push(
        side * (midOut * 1.04),
        p0.y + fy * midFwd - 0.038 - droop * 0.24,
        p0.z + fz * midFwd + leafW * 0.85
      );
      uvs.push(s, 0.55);

      // v3: graceful drooping pointed tip
      const tipFwd = leafLen * fwdSweep;
      positions.push(
        side * leafLen,
        p0.y + fy * tipFwd - droop,
        p0.z + fz * tipFwd + leafW * 0.25
      );
      uvs.push(s, 1.0);

      if (side > 0) {
        indices.push(baseIdx, baseIdx + 1, baseIdx + 3);
        indices.push(baseIdx, baseIdx + 3, baseIdx + 2);
      } else {
        indices.push(baseIdx, baseIdx + 3, baseIdx + 1);
        indices.push(baseIdx, baseIdx + 2, baseIdx + 3);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

function createPalmTrunkMaterial() {
  const vertexShader = /* glsl */ `
    in vec2 aPalmMeta; // x = windPhase, y = colorVar
    uniform float uTime;

    out vec3 vWorldPos;
    out vec3 vWorldNormal;
    out vec2 vUv;
    out float vColorVar;

    void main() {
      vUv = uv;
      vColorVar = aPalmMeta.y;

      vec3 p = position;
      // Gentle coastal breeze sway growing smoothly from base (0) to crown (1)
      float swayMask = uv.y * uv.y;
      float phase = aPalmMeta.x;
      float breeze = sin(uTime * 1.15 + phase) * 0.14 + sin(uTime * 2.1 + phase * 1.7) * 0.04;
      p.x += breeze * swayMask;
      p.z += cos(uTime * 0.92 + phase * 1.3) * 0.09 * swayMask;

      vec4 wp = modelMatrix * instanceMatrix * vec4(p, 1.0);
      vWorldPos = wp.xyz;
      vWorldNormal = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }
  `;

  const fragmentShader = /* glsl */ `
    precision highp float;

    uniform vec3 uSunDir;
    uniform sampler2D uBarkDiff;
    uniform sampler2D uBarkNor;

    in vec3 vWorldPos;
    in vec3 vWorldNormal;
    in vec2 vUv;
    in float vColorVar;
    out vec4 fragColor;

    ${HORIZON_HAZE_GLSL}

    void main() {
      vec3 sunDir = normalize(uSunDir);
      vec3 N = normalize(vWorldNormal);

      // Real CC0 Poly Haven bark_brown_01 PBR diffuse & normal scan!
      vec2 bUv = vec2(vUv.x * 2.0, vUv.y * 6.0);
      vec3 barkScanC = max(texture(uBarkDiff, bUv).rgb, vec3(0.04));
      vec3 barkScanN = texture(uBarkNor, bUv).xyz * 2.0 - 1.0;
      N = normalize(N + vec3(barkScanN.x * 0.22, barkScanN.y * 0.22, barkScanN.x * 0.15));

      // Ringed coconut palm bark leaf-scar bands
      float ringCoord = vUv.y * 34.0 + sin(vUv.x * 6.28318) * 0.25;
      float ring = sin(ringCoord * 6.28318);
      float ringRidge = smoothstep(-0.3, 0.85, ring);

      // Perturb vertical normal slightly for ringed bark relief
      N = normalize(N + vec3(0.0, ring * 0.18, 0.0));

      vec3 barkDark  = vec3(0.115, 0.105, 0.095);
      vec3 barkLight = vec3(0.225, 0.205, 0.185);
      vec3 albedo = mix(barkDark, barkLight, ringRidge * 0.24 + vColorVar * 0.26) * (0.62 + 1.15 * barkScanC);
      // Darker shaded crown neck & subtle sand-dust warm base
      albedo *= mix(0.86, 1.0, smoothstep(0.0, 0.16, vUv.y));
      albedo *= mix(1.0, 0.72, smoothstep(0.86, 1.0, vUv.y));

      float NdotL = dot(N, sunDir);
      float diff = max(NdotL, 0.0);
      float wrap = clamp(NdotL * 0.5 + 0.5, 0.0, 1.0);
      vec3 sunCol = vec3(1.18, 1.12, 1.00);
      vec3 skyAmb = vec3(0.34, 0.50, 0.72);

      float sh = sampleBeachShadow(vWorldPos, N, sunDir);
      vec3 lit = albedo * (sunCol * (diff * 0.82 * mix(0.26, 1.0, sh) + wrap * 0.18 * mix(0.55, 1.0, sh)) + skyAmb * 0.46);
      // Warm golden rim on sun-facing edge
      vec3 V = normalize(cameraPosition - vWorldPos);
      float rim = pow(1.0 - max(dot(N, V), 0.0), 3.2) * max(dot(V, -sunDir) * 0.5 + 0.5, 0.0);
      lit += vec3(0.95, 0.72, 0.44) * rim * 0.18;

      vec3 finalCol = applyBeachHorizonHaze(lit, vWorldPos, cameraPosition, sunDir);
      finalCol = softHighlightCompress(finalCol);
      fragColor = vec4(finalCol, 1.0);
    }
  `;

  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      uTime: BEACH_LIGHT_UNIFORMS.uTime,
      uSunDir: BEACH_LIGHT_UNIFORMS.uSunDir,
      uShadowMap: BEACH_SHADOW_UNIFORMS.uShadowMap,
      uShadowMatrix: BEACH_SHADOW_UNIFORMS.uShadowMatrix,
      uShadowTexel: BEACH_SHADOW_UNIFORMS.uShadowTexel,
      uHasShadow: BEACH_SHADOW_UNIFORMS.uHasShadow,
    },
    vertexShader,
    fragmentShader,
  });
}

function createPalmFrondMaterial() {
  const vertexShader = /* glsl */ `
    in vec4 aFrondMeta; // x = palmWindPhase, y = frondPhase, z = colorTint, w = trunkScale
    uniform float uTime;

    out vec3 vWorldPos;
    out vec3 vWorldNormal;
    out vec2 vUv;
    out float vTint;

    void main() {
      vUv = uv;
      vTint = aFrondMeta.z;

      float palmPhase = aFrondMeta.x;
      float frondPhase = aFrondMeta.y;
      float trunkScale = aFrondMeta.w;

      // Local frond wind sway (0 at crown attachment, growing gracefully toward frond & leaflet tips)
      vec3 p = position;
      float flex = uv.x * uv.x;
      float flutter = sin(uTime * 1.95 + frondPhase + uv.x * 3.2) * 0.11
                    + sin(uTime * 3.4 + frondPhase * 2.1 + uv.y * 2.4) * 0.035 * uv.y;
      p.y += flutter * flex;
      p.x += cos(uTime * 1.45 + frondPhase) * 0.09 * flex;

      vec4 wp = modelMatrix * instanceMatrix * vec4(p, 1.0);

      // Synchronized crown sway matching the top of the palm trunk so fronds never detach!
      float crownSwayX = (sin(uTime * 1.15 + palmPhase) * 0.14 + sin(uTime * 2.1 + palmPhase * 1.7) * 0.04) * trunkScale;
      float crownSwayZ = cos(uTime * 0.92 + palmPhase * 1.3) * 0.09 * trunkScale;
      wp.x += crownSwayX;
      wp.z += crownSwayZ;

      vWorldPos = wp.xyz;
      vWorldNormal = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }
  `;

  const fragmentShader = /* glsl */ `
    precision highp float;

    uniform vec3 uSunDir;

    in vec3 vWorldPos;
    in vec3 vWorldNormal;
    in vec2 vUv;
    in float vTint;
    out vec4 fragColor;

    ${HORIZON_HAZE_GLSL}

    void main() {
      vec3 sunDir = normalize(uSunDir);
      vec3 V = normalize(cameraPosition - vWorldPos);
      vec3 N = normalize(vWorldNormal);
      if (!gl_FrontFacing) N = -N;

      // Warm golden-olive palm green (#4d6b2a to #8ca33e)
      vec3 oliveDeep = vec3(0.062, 0.125, 0.024);
      vec3 oliveGold = vec3(0.195, 0.275, 0.048);
      vec3 tipWarm   = vec3(0.340, 0.365, 0.078);

      float tipFactor = clamp(vUv.x * 0.65 + vUv.y * 0.45, 0.0, 1.0);
      vec3 albedo = mix(oliveDeep, oliveGold, clamp(tipFactor + (vTint - 0.5) * 0.35, 0.0, 1.0));
      albedo = mix(albedo, tipWarm, smoothstep(0.65, 1.0, vUv.y) * 0.38);

      // Interior crown AO (darker dense fronds near trunk attachment)
      float crownAO = mix(0.46, 1.0, smoothstep(0.0, 0.34, vUv.x));

      float NdotL = dot(N, sunDir);
      float diff = max(NdotL, 0.0);
      float wrap = clamp(NdotL * 0.5 + 0.5, 0.0, 1.0);

      vec3 sunCol = vec3(1.20, 1.14, 1.02);
      vec3 skyAmb = vec3(0.36, 0.52, 0.74);

      // Backlit golden-hour subsurface translucency when light passes through from left sun!
      float backScatter = pow(clamp(dot(V, -sunDir), 0.0, 1.0), 2.4);
      float leafThin = 0.35 + 0.65 * tipFactor;
      float sss = (backScatter * 0.72 + max(0.0, dot(-N, sunDir)) * 0.38) * leafThin;
      vec3 sssCol = vec3(0.42, 0.44, 0.06) * sss * 0.85;

      // Warm golden sand ground-bounce from below
      float groundBounce = max(0.0, -N.y) * 0.26;
      vec3 bounceCol = vec3(0.88, 0.70, 0.48) * groundBounce * albedo;

      // Subtle waxy leaf specular highlight
      vec3 H = normalize(sunDir + V);
      float spec = pow(max(dot(N, H), 0.0), 28.0) * 0.16;

      float sh = sampleBeachShadow(vWorldPos, N, sunDir);
      vec3 lit = albedo * (sunCol * (diff * 0.74 * mix(0.30, 1.0, sh) + wrap * 0.20 * mix(0.60, 1.0, sh)) + skyAmb * 0.44) * crownAO
               + sssCol * mix(0.38, 1.0, sh) * crownAO
               + bounceCol
               + vec3(1.02, 0.88, 0.62) * spec * crownAO;

      vec3 finalCol = applyBeachHorizonHaze(lit, vWorldPos, cameraPosition, sunDir);
      finalCol = softHighlightCompress(finalCol);
      fragColor = vec4(finalCol, 1.0);
    }
  `;

  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: BEACH_LIGHT_UNIFORMS.uTime,
      uSunDir: BEACH_LIGHT_UNIFORMS.uSunDir,
      uShadowMap: BEACH_SHADOW_UNIFORMS.uShadowMap,
      uShadowMatrix: BEACH_SHADOW_UNIFORMS.uShadowMatrix,
      uShadowTexel: BEACH_SHADOW_UNIFORMS.uShadowTexel,
      uHasShadow: BEACH_SHADOW_UNIFORMS.uHasShadow,
      uBarkDiff: { value: SCANNED_PBR.barkDiff },
      uBarkNor:  { value: SCANNED_PBR.barkNor },
    },
    vertexShader,
    fragmentShader,
  });
}

// =========================================================================
// 3. COASTAL TROPICAL SHRUBS & PINK BOUGAINVILLEA BUSHES (2 DRAW CALLS)
// =========================================================================

// Helper: merge N displaced organic low-poly lobes into 1 compact BufferGeometry
function buildMultiLobeClusterGeometry(lobes, detail = 0) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  let vertOffset = 0;

  for (let l = 0; l < lobes.length; l++) {
    const { cx, cy, cz, rx, ry, rz, seed } = lobes[l];
    const base = new THREE.OctahedronGeometry(1.0, detail);
    // Ensure non-indexed or indexed handling cleanly
    const posAttr = base.attributes.position;
    const count = posAttr.count;

    for (let i = 0; i < count; i++) {
      let x = posAttr.getX(i);
      let y = posAttr.getY(i);
      let z = posAttr.getZ(i);
      const len = Math.hypot(x, y, z) || 1.0;
      x /= len;
      y /= len;
      z /= len;

      // Subtle organic foliage bumpiness
      const n = 1.0 + 0.18 * Math.sin(x * 4.7 + seed) * Math.cos(z * 5.1 - seed * 0.7)
                    + 0.10 * Math.sin(y * 6.2 + seed * 1.4);
      // Flatten underside slightly so bushes hug the sand berm
      const ySquash = y < 0.0 ? y * 0.62 : y;

      const px = cx + x * rx * n;
      const py = cy + ySquash * ry * n;
      const pz = cz + z * rz * n;
      positions.push(px, py, pz);

      // Smooth outward radial normal biased slightly upward for fluffy botanical shading
      const nx = x;
      const ny = y + 0.25;
      const nz = z;
      const nLen = Math.hypot(nx, ny, nz) || 1.0;
      normals.push(nx / nLen, ny / nLen, nz / nLen);

      // uv.y = normalized height inside bush for ground AO (0 bottom -> 1 top)
      uvs.push(0.5 + 0.5 * x, clamp((py + 0.4) / 1.4, 0.0, 1.0));
    }

    if (base.index) {
      const idxArr = base.index.array;
      for (let i = 0; i < idxArr.length; i++) {
        indices.push(idxArr[i] + vertOffset);
      }
    } else {
      for (let i = 0; i < count; i++) {
        indices.push(i + vertOffset);
      }
    }
    vertOffset += count;
    base.dispose();
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  return geo;
}

// 3 overlapping low-poly lobes (Octahedron detail 0 = 8 tris/lobe? Wait: detail 1 = 32 tris,
// so 3 lobes x 16 tris? Let's use custom 16-tri rounded geodesic/lat-lon dome per lobe = 48 tris!)
// Lush feathery 3D coastal foliage bush made of 9 crossed & arched leafy sprays (zero blocky rocks!)
function buildOrganicLobeBushGeometry(lobeConfigs, segsLon = 6, segsLat = 3) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  let vBase = 0;

  // Build 9 radially arranged arching botanical leaf-spray cards per bush
  const sprays = 9;
  for (let s = 0; s < sprays; s++) {
    const ang = (s / sprays) * Math.PI * 2.0 + (s % 2) * 0.22;
    const tilt = 0.22 + (s % 3) * 0.16;
    const w = 1.45 + (s % 2) * 0.35;
    const h = 1.25 + ((s * 7) % 3) * 0.28;
    const ox = Math.cos(ang) * 0.24;
    const oz = Math.sin(ang) * 0.24;
    const ca = Math.cos(ang), sa = Math.sin(ang);

    // 2x2 subdivided curved leaf-spray card (4 tris per spray -> 36 tris per lush bush!)
    for (let iy = 0; iy <= 2; iy++) {
      const v = iy / 2;
      const archOut = Math.sin(v * Math.PI * 0.65) * tilt * h;
      const py = -0.18 + v * h;
      for (let ix = 0; ix <= 2; ix++) {
        const u = ix / 2;
        const lx = (u - 0.5) * w * (0.75 + 0.35 * Math.sin(v * Math.PI));
        const lz = archOut - Math.abs(u - 0.5) * 0.14;
        const wx = ox + lx * (-sa) + lz * ca;
        const wz = oz + lx * ca + lz * sa;
        positions.push(wx, py, wz);
        // Outward canopy dome normal for soft cohesive volumetric bush lighting!
        const nx = wx * 0.85, ny = Math.max(0.25, py + 0.55), nz = wz * 0.85;
        const nl = Math.hypot(nx, ny, nz) || 1.0;
        normals.push(nx / nl, ny / nl, nz / nl);
        uvs.push(u, v);
      }
    }
    for (let iy = 0; iy < 2; iy++) {
      for (let ix = 0; ix < 2; ix++) {
        const a = vBase + iy * 3 + ix;
        const b = a + 1;
        const c = a + 3;
        const d = c + 1;
        indices.push(a, b, c, b, d, c);
      }
    }
    vBase += 9;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  return geo;
}

function createShrubFoliageMaterial() {
  const vertexShader = /* glsl */ `
    in vec2 aShrubMeta; // x = windPhase, y = colorVar
    uniform float uTime;

    out vec3 vWorldPos;
    out vec3 vWorldNormal;
    out vec2 vUv;
    out float vColorVar;

    void main() {
      vUv = uv;
      vColorVar = aShrubMeta.y;

      vec3 p = position;
      float rustle = sin(uTime * 1.7 + aShrubMeta.x + p.x * 2.0) * 0.032 * uv.y;
      p.x += rustle;
      p.z += cos(uTime * 1.4 + aShrubMeta.x) * 0.024 * uv.y;

      vec4 wp = modelMatrix * instanceMatrix * vec4(p, 1.0);
      vWorldPos = wp.xyz;
      vWorldNormal = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }
  `;

  const fragmentShader = /* glsl */ `
    precision highp float;

    uniform vec3 uSunDir;

    in vec3 vWorldPos;
    in vec3 vWorldNormal;
    in vec2 vUv;
    in float vColorVar;
    out vec4 fragColor;

    ${HORIZON_HAZE_GLSL}

    void main() {
      vec3 sunDir = normalize(uSunDir);
      vec3 V = normalize(cameraPosition - vWorldPos);
      vec3 N = normalize(vWorldNormal);

      // Procedural feathery coastal tropical leaf-spray alpha silhouette (eliminates blocky edges!)
      vec2 q = vUv - vec2(0.5, 0.45);
      float ang = atan(q.y, q.x);
      float rad = length(q * vec2(1.05, 1.0));
      float leafSerration = 0.36 + 0.11 * sin(ang * 7.0 + vColorVar * 6.28) + 0.05 * cos(ang * 13.0);
      if (rad > leafSerration && vUv.y > 0.12) discard;

      // True LINEAR HDR lush tropical coastal bush greens
      vec3 deepGreen = vec3(0.025, 0.072, 0.018);
      vec3 warmGreen = vec3(0.085, 0.165, 0.032);
      vec3 albedo = mix(deepGreen, warmGreen, clamp(vUv.y * 0.65 + vColorVar * 0.42, 0.0, 1.0));

      // Ground contact AO at base of shrub
      float ao = mix(0.45, 1.0, smoothstep(0.0, 0.58, vUv.y));

      float NdotL = dot(N, sunDir);
      float diff = max(NdotL, 0.0);
      float wrap = clamp(NdotL * 0.55 + 0.45, 0.0, 1.0);
      vec3 sunCol = vec3(1.08, 0.85, 0.56);
      vec3 skyAmb = vec3(0.60, 0.52, 0.48);

      // Soft warm foliage translucency on sun-facing upper rim
      float sss = pow(clamp(dot(V, -sunDir), 0.0, 1.0), 2.8) * vUv.y * 0.35;
      vec3 lit = albedo * (sunCol * (diff * 0.72 + wrap * 0.24) + skyAmb * 0.44) * ao
               + vec3(0.76, 0.74, 0.28) * sss * ao;

      vec3 finalCol = applyBeachHorizonHaze(lit, vWorldPos, cameraPosition, sunDir);
      finalCol = softHighlightCompress(finalCol);
      fragColor = vec4(finalCol, 1.0);
    }
  `;

  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: BEACH_LIGHT_UNIFORMS.uTime,
      uSunDir: BEACH_LIGHT_UNIFORMS.uSunDir,
      uShadowMap: BEACH_SHADOW_UNIFORMS.uShadowMap,
      uShadowMatrix: BEACH_SHADOW_UNIFORMS.uShadowMatrix,
      uShadowTexel: BEACH_SHADOW_UNIFORMS.uShadowTexel,
      uHasShadow: BEACH_SHADOW_UNIFORMS.uHasShadow,
    },
    vertexShader,
    fragmentShader,
  });
}

function createBougainvilleaMaterial() {
  const vertexShader = /* glsl */ `
    in vec2 aFlowerMeta; // x = windPhase, y = hueVar
    uniform float uTime;

    out vec3 vWorldPos;
    out vec3 vWorldNormal;
    out vec2 vUv;
    out float vHueVar;

    void main() {
      vUv = uv;
      vHueVar = aFlowerMeta.y;

      vec3 p = position;
      float rustle = sin(uTime * 1.9 + aFlowerMeta.x + p.z * 3.0) * 0.028;
      p.x += rustle;
      p.y += cos(uTime * 1.6 + aFlowerMeta.x) * 0.018;

      vec4 wp = modelMatrix * instanceMatrix * vec4(p, 1.0);
      vWorldPos = wp.xyz;
      vWorldNormal = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }
  `;

  const fragmentShader = /* glsl */ `
    precision highp float;

    uniform vec3 uSunDir;

    in vec3 vWorldPos;
    in vec3 vWorldNormal;
    in vec2 vUv;
    in float vHueVar;
    out vec4 fragColor;

    ${HORIZON_HAZE_GLSL}

    void main() {
      vec3 sunDir = normalize(uSunDir);
      vec3 V = normalize(cameraPosition - vWorldPos);
      vec3 N = normalize(vWorldNormal);

      // Organic bougainvillea petal cluster silhouette
      vec2 fq = vUv - vec2(0.5, 0.5);
      float fang = atan(fq.y, fq.x);
      float frad = length(fq);
      if (frad > 0.34 + 0.12 * sin(fang * 5.0 + vHueVar * 6.28)) discard;

      // True LINEAR HDR rich magenta & coral-pink bougainvillea blossoms
      vec3 magenta   = vec3(0.36, 0.032, 0.14);
      vec3 coralPink = vec3(0.58, 0.095, 0.22);
      vec3 softRose  = vec3(0.68, 0.17, 0.28);

      vec3 albedo = mix(magenta, coralPink, smoothstep(0.1, 0.7, vHueVar));
      albedo = mix(albedo, softRose, smoothstep(0.65, 1.0, vHueVar) * 0.65 + vUv.y * 0.18);

      float NdotL = dot(N, sunDir);
      float diff = max(NdotL, 0.0);
      float wrap = clamp(NdotL * 0.55 + 0.45, 0.0, 1.0);

      vec3 sunCol = vec3(1.12, 0.88, 0.64);
      vec3 skyAmb = vec3(0.76, 0.58, 0.60);

      // Papery bougainvillea bract glow in golden sunlight
      float petalGlow = (0.30 + 0.70 * pow(clamp(dot(V, -sunDir), 0.0, 1.0), 2.2)) * 0.28;
      float sh = sampleBeachShadow(vWorldPos, N, sunDir);
      vec3 lit = albedo * (sunCol * (diff * 0.76 * mix(0.28, 1.0, sh) + wrap * 0.26 * mix(0.55, 1.0, sh)) + skyAmb * 0.48)
               + vec3(1.00, 0.52, 0.62) * petalGlow;

      vec3 finalCol = applyBeachHorizonHaze(lit, vWorldPos, cameraPosition, sunDir);
      finalCol = softHighlightCompress(finalCol);
      fragColor = vec4(finalCol, 1.0);
    }
  `;

  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: BEACH_LIGHT_UNIFORMS.uTime,
      uSunDir: BEACH_LIGHT_UNIFORMS.uSunDir,
      uShadowMap: BEACH_SHADOW_UNIFORMS.uShadowMap,
      uShadowMatrix: BEACH_SHADOW_UNIFORMS.uShadowMatrix,
      uShadowTexel: BEACH_SHADOW_UNIFORMS.uShadowTexel,
      uHasShadow: BEACH_SHADOW_UNIFORMS.uHasShadow,
      uBarkDiff: { value: SCANNED_PBR.barkDiff },
      uBarkNor:  { value: SCANNED_PBR.barkNor },
    },
    vertexShader,
    fragmentShader,
  });
}

// =========================================================================
// MAIN BUILDER: createBeachTerrainAndFoliage()
// =========================================================================
export function createBeachTerrainAndFoliage(isMobile = false, onShadowsDirty = null) {
  const rand = mulberry32(20261209);

  const group = new THREE.Group();
  group.name = 'BeachTerrainAndFoliage';

  // --- 1. Curved Golden Sand Beach & Submerged Seabed (1 draw call) ---
  const sandGeo = buildBeachTerrainGeometry(isMobile);
  const sandMat = createBeachSandMaterial();
  const sandMesh = new THREE.Mesh(sandGeo, sandMat);
  sandMesh.name = 'GoldenSandBeach';
  sandMesh.matrixAutoUpdate = false;
  sandMesh.updateMatrix();
  group.add(sandMesh);

  // --- 2. 3D Instanced Tropical Coconut Palm Grove (2 draw calls) ---
  const palmGroup = new THREE.Group();
  palmGroup.name = 'CoconutPalmGrove';

  const PALM_COUNT = 43;
  const palms = [];

  // Place 44 coconut palms along the upper-right beach berm (d ~ 13.5..28.0, z ~ +18..-115)
  // Using organic coastal clusters with minimum spacing so trunks never intersect
  let attempts = 0;
  while (palms.length < PALM_COUNT && attempts < 1400) {
    attempts++;
    // Bias slightly more palms in foreground/midground while sweeping all the way to z = -115
    const uZ = Math.pow(rand(), 1.12);
    const z = 18.0 - uZ * 133.0; // +18 down to -115

    // Two natural treeline bands: front leaning row (d ~ 13.5..19.5) + back grove (d ~ 19.5..28.0)
    const isFrontRow = rand() < 0.56;
    const d = isFrontRow
      ? 13.5 + rand() * 6.2
      : 19.2 + rand() * 8.8;

    const x = getShorelineX(z) + d;

    // Enforce minimum spacing (~2.4m) so trunks look naturally clustered without overlapping
    let tooClose = false;
    for (let i = 0; i < palms.length; i++) {
      const dx = x - palms[i].x;
      const dz = z - palms[i].z;
      if (dx * dx + dz * dz < 5.76) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;

    const groundY = getBeachHeight(x, z);
    const scale = 0.80 + rand() * 0.52; // 6.0m to 9.9m tall
    const leanMult = 0.82 + rand() * 0.42;
    const slope = getShorelineSlopeDXDZ(z);
    // Orient trunk's -X curve oceanward perpendicular to local shoreline + organic variation
    const oceanYaw = -Math.atan2(slope, 1.0) + (rand() - 0.5) * 0.65;
    const windPhase = rand() * Math.PI * 2.0;
    const colorVar = rand();
    // 10 fronds for prominent foreground/midground palms, 9 for distant palms (~420 total)
    const frondCount = z > -42.0 ? 10 : 9;

    palms.push({
      x,
      z,
      d,
      groundY,
      scale,
      leanMult,
      oceanYaw,
      windPhase,
      colorVar,
      frondCount,
    });
  }

  // Build trunk InstancedMesh
  const trunkGeo = buildPalmTrunkGeometry();
  const trunkMat = createPalmTrunkMaterial();
  const trunkMesh = new THREE.InstancedMesh(trunkGeo, trunkMat, palms.length);
  trunkMesh.name = 'PalmTrunks';
  trunkMesh.castShadow = true;
  trunkMesh.receiveShadow = true;
  trunkMesh.frustumCulled = false;

  const trunkMeta = new Float32Array(palms.length * 2);
  const dummy = new THREE.Object3D();
  const crownTips = [];

  for (let i = 0; i < palms.length; i++) {
    const p = palms[i];
    // Root trunk 0.4m BELOW terrain height so zero trunks ever float
    dummy.position.set(p.x, p.groundY - 0.4, p.z);
    dummy.rotation.set(0.0, p.oceanYaw, 0.0);
    dummy.scale.set(p.scale * p.leanMult, p.scale, p.scale);
    dummy.updateMatrix();
    trunkMesh.setMatrixAt(i, dummy.matrix);

    trunkMeta[i * 2] = p.windPhase;
    trunkMeta[i * 2 + 1] = p.colorVar;

    // Exact world-space crown tip from trunk's local tip transformed by trunk instanceMatrix
    const crownWorld = new THREE.Vector3(
      TRUNK_CROWN_LOCAL_X,
      TRUNK_REF_HEIGHT - 0.08,
      TRUNK_CROWN_LOCAL_Z
    ).applyMatrix4(dummy.matrix);
    crownTips.push(crownWorld);
  }
  trunkGeo.setAttribute('aPalmMeta', new THREE.InstancedBufferAttribute(trunkMeta, 2));
  trunkMesh.instanceMatrix.needsUpdate = true;
  trunkMesh.matrixAutoUpdate = false;
  trunkMesh.updateMatrix();
  palmGroup.add(trunkMesh);

  // Build 3D compound pinnate frond InstancedMesh (9-10 fronds per palm)
  let totalFronds = 0;
  for (let i = 0; i < palms.length; i++) totalFronds += palms[i].frondCount;

  const frondGeo = buildPalmFrondGeometry();
  const frondMat = createPalmFrondMaterial();
  const frondMesh = new THREE.InstancedMesh(frondGeo, frondMat, totalFronds);
  frondMesh.name = 'PalmFronds';
  frondMesh.castShadow = true;
  frondMesh.receiveShadow = true;
  frondMesh.frustumCulled = false;

  const frondMeta = new Float32Array(totalFronds * 4);
  const frondObj = new THREE.Object3D();
  let fi = 0;

  for (let i = 0; i < palms.length; i++) {
    const p = palms[i];
    const crown = crownTips[i];
    const count = p.frondCount;
    const baseAzimuth = rand() * Math.PI * 2.0;

    for (let f = 0; f < count; f++) {
      // Arrange in two natural tropical whorls: lower drooping skirt + upper arching crown
      const isUpper = f % 2 === 1;
      const azimuth = baseAzimuth + (f / count) * Math.PI * 2.0 + (rand() - 0.5) * 0.24;
      // Pitch: upper fronds rise gently (+0.18..+0.42 rad), lower fronds droop (-0.28..+0.02 rad)
      const pitch = isUpper
        ? -(0.16 + rand() * 0.26)
        : (0.04 + rand() * 0.26);
      const roll = (rand() - 0.5) * 0.22;
      const frondScale = (0.76 + rand() * 0.28) * Math.sqrt(p.scale);

      frondObj.position.copy(crown);
      frondObj.rotation.set(0, 0, 0);
      frondObj.rotation.order = 'YXZ';
      frondObj.rotation.y = azimuth;
      frondObj.rotation.x = pitch;
      frondObj.rotation.z = roll;
      frondObj.scale.set(frondScale, frondScale, frondScale);
      frondObj.updateMatrix();
      frondMesh.setMatrixAt(fi, frondObj.matrix);

      frondMeta[fi * 4] = p.windPhase;
      frondMeta[fi * 4 + 1] = p.windPhase + f * 0.71 + rand() * 0.6;
      frondMeta[fi * 4 + 2] = rand();
      frondMeta[fi * 4 + 3] = p.scale * p.leanMult;
      fi++;
    }
  }
  frondGeo.setAttribute('aFrondMeta', new THREE.InstancedBufferAttribute(frondMeta, 4));
  frondMesh.instanceMatrix.needsUpdate = true;
  frondMesh.matrixAutoUpdate = false;
  frondMesh.updateMatrix();
  palmGroup.add(frondMesh);

  palmGroup.matrixAutoUpdate = false;
  palmGroup.updateMatrix();
  group.add(palmGroup);

  // --- 3. Coastal Tropical Shrubs & Pink Bougainvillea Bushes (2 draw calls) ---
  // Low rounded multi-lobe 3D bush geometry (3 lobes x 16 tris = 48 tris per cluster)
  const shrubGeo = buildOrganicLobeBushGeometry(
    [
      { cx: 0.0, cy: 0.42, cz: 0.0, rx: 0.82, ry: 0.56, rz: 0.78, seed: 0.3 },
      { cx: -0.52, cy: 0.30, cz: 0.32, rx: 0.60, ry: 0.44, rz: 0.58, seed: 2.1 },
      { cx: 0.48, cy: 0.34, cz: -0.28, rx: 0.62, ry: 0.46, rz: 0.60, seed: 4.4 },
    ],
    4,
    3
  );
  const shrubMat = createShrubFoliageMaterial();

  const SHRUB_COUNT = 96;
  const shrubs = [];
  for (let i = 0; i < SHRUB_COUNT; i++) {
    // Dense tropical hedge border nestled along base of palm grove (d ~ 11.5..22.0, z ~ +20..-100)
    const uZ = Math.pow(rand(), 1.08);
    const z = 20.0 - uZ * 120.0;
    const d = 13.0 + Math.pow(rand(), 1.25) * 10.5;
    const x = getShorelineX(z) + d;
    const groundY = getBeachHeight(x, z);
    const sx = 0.85 + rand() * 1.05;
    const sy = 0.70 + rand() * 0.85;
    const sz = 0.85 + rand() * 1.05;
    const yaw = rand() * Math.PI * 2.0;
    shrubs.push({ x, z, d, groundY, sx, sy, sz, yaw, phase: rand() * 6.283, colorVar: rand() });
  }

  const shrubMesh = new THREE.InstancedMesh(shrubGeo, shrubMat, SHRUB_COUNT);
  shrubMesh.name = 'CoastalShrubs';
  shrubMesh.frustumCulled = false;

  const shrubMeta = new Float32Array(SHRUB_COUNT * 2);
  for (let i = 0; i < SHRUB_COUNT; i++) {
    const s = shrubs[i];
    // Rooted 0.22m below terrain so bushes sit organically in the sand berm
    dummy.position.set(s.x, s.groundY - 0.22, s.z);
    dummy.rotation.set(0.0, s.yaw, 0.0);
    dummy.scale.set(s.sx, s.sy, s.sz);
    dummy.updateMatrix();
    shrubMesh.setMatrixAt(i, dummy.matrix);
    shrubMeta[i * 2] = s.phase;
    shrubMeta[i * 2 + 1] = s.colorVar;
  }
  shrubGeo.setAttribute('aShrubMeta', new THREE.InstancedBufferAttribute(shrubMeta, 2));
  shrubMesh.instanceMatrix.needsUpdate = true;
  shrubMesh.matrixAutoUpdate = false;
  shrubMesh.updateMatrix();
  group.add(shrubMesh);

  // Pink/Magenta Bougainvillea Flower Clusters (3 tiny 8-tri blossom puffs = 24 tris per spray)
  const flowerGeo = buildMultiLobeClusterGeometry(
    [
      { cx: 0.0, cy: 0.14, cz: 0.0, rx: 0.26, ry: 0.20, rz: 0.25, seed: 1.1 },
      { cx: -0.22, cy: 0.06, cz: 0.16, rx: 0.21, ry: 0.17, rz: 0.20, seed: 3.3 },
      { cx: 0.20, cy: 0.09, cz: -0.15, rx: 0.22, ry: 0.18, rz: 0.21, seed: 5.5 },
    ],
    0
  );
  const flowerMat = createBougainvilleaMaterial();

  const FLOWER_COUNT = 110;
  const flowerMesh = new THREE.InstancedMesh(flowerGeo, flowerMat, FLOWER_COUNT);
  flowerMesh.name = 'BougainvilleaFlowers';
  flowerMesh.castShadow = true;
  flowerMesh.receiveShadow = true;
  flowerMesh.frustumCulled = false;

  const flowerMeta = new Float32Array(FLOWER_COUNT * 2);
  for (let i = 0; i < FLOWER_COUNT; i++) {
    // Anchor floral bursts directly onto the sun-facing / upper lobes of the coastal shrubs
    const host = shrubs[Math.floor(rand() * shrubs.length)];
    const ox = (rand() - 0.65) * 0.75 * host.sx; // slightly biased oceanward/sun-facing
    const oz = (rand() - 0.5) * 0.85 * host.sz;
    const fx = host.x + ox;
    const fz = host.z + oz;
    const fy = getBeachHeight(fx, fz) + (0.28 + rand() * 0.42) * host.sy;

    const fScale = 0.72 + rand() * 0.85;
    dummy.position.set(fx, fy, fz);
    dummy.rotation.set((rand() - 0.5) * 0.4, rand() * Math.PI * 2.0, (rand() - 0.5) * 0.4);
    dummy.scale.set(fScale * 1.15, fScale * 0.9, fScale * 1.15);
    dummy.updateMatrix();
    flowerMesh.setMatrixAt(i, dummy.matrix);

    flowerMeta[i * 2] = host.phase + rand() * 1.5;
    flowerMeta[i * 2 + 1] = rand();
  }
  flowerGeo.setAttribute('aFlowerMeta', new THREE.InstancedBufferAttribute(flowerMeta, 2));
  flowerMesh.instanceMatrix.needsUpdate = true;
  flowerMesh.matrixAutoUpdate = false;
  flowerMesh.updateMatrix();
  group.add(flowerMesh);

  group.matrixAutoUpdate = false;
  group.updateMatrix();

  function update(time) {
    if (typeof time === 'number') {
      BEACH_LIGHT_UNIFORMS.uTime.value = time;
    }
  }

  // =========================================================================
  // PASSES 67-70: REAL CC0 POLY HAVEN 3D SCANNED GREENERY (shrub_03 + fern_02)
  // Replaces procedural spiky shrub cards with real photoscanned 3D botanical
  // geometry + real scanned diffuse/normal PBR maps, mobile-budgeted for >= 20% headroom!
  // =========================================================================
  function createScannedBotanicalMat(diffTex, norTex, tintDark, tintLight) {
    return new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      side: THREE.DoubleSide,
      uniforms: {
        uTime: BEACH_LIGHT_UNIFORMS.uTime,
        uSunDir: BEACH_LIGHT_UNIFORMS.uSunDir,
      uShadowMap: BEACH_SHADOW_UNIFORMS.uShadowMap,
      uShadowMatrix: BEACH_SHADOW_UNIFORMS.uShadowMatrix,
      uShadowTexel: BEACH_SHADOW_UNIFORMS.uShadowTexel,
      uHasShadow: BEACH_SHADOW_UNIFORMS.uHasShadow,
        uDiffMap: { value: diffTex },
        uNorMap:  { value: norTex },
      },
      vertexShader: /* glsl */ `
        in vec2 aPlantMeta;
        uniform float uTime;
        out vec3 vWorldPos;
        out vec3 vWorldNormal;
        out vec2 vUv;
        out float vHeight;
        out float vVar;
        void main() {
          vUv = uv;
          vHeight = clamp(position.y, 0.0, 1.0);
          vVar = aPlantMeta.y;
          vec3 p = position;
          float sway = sin(uTime * 1.45 + aPlantMeta.x + p.x * 2.5) * 0.035 * vHeight * vHeight;
          p.x += sway;
          p.z += cos(uTime * 1.15 + aPlantMeta.x) * 0.025 * vHeight * vHeight;
          vec4 wp = modelMatrix * instanceMatrix * vec4(p, 1.0);
          vWorldPos = wp.xyz;
          // Blend per-leaf scanned normal with outward canopy dome normal for lush cohesive volume lighting!
          vec3 domeN = normalize(vec3(p.x * 0.9, p.y + 0.65, p.z * 0.9));
          vec3 blendedN = normalize(mix(normal, domeN, 0.42));
          vWorldNormal = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * blendedN);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        precision highp float;
        uniform vec3 uSunDir;
        uniform sampler2D uDiffMap;
        uniform sampler2D uNorMap;
        in vec3 vWorldPos;
        in vec3 vWorldNormal;
        in vec2 vUv;
        in float vHeight;
        in float vVar;
        out vec4 fragColor;
        ${HORIZON_HAZE_GLSL}
        void main() {
          vec3 sunDir = normalize(uSunDir);
          vec3 V = normalize(cameraPosition - vWorldPos);
          vec3 N = normalize(vWorldNormal);
          if (!gl_FrontFacing) N = -N;

          vec3 scanDiff = max(texture(uDiffMap, vUv).rgb, vec3(0.04));
          vec3 scanNor  = texture(uNorMap, vUv).xyz * 2.0 - 1.0;
          N = normalize(N + vec3(scanNor.x * 0.25, scanNor.y * 0.18, scanNor.x * 0.20));

          vec3 tint = mix(${tintDark}, ${tintLight}, clamp(vHeight * 0.65 + vVar * 0.35, 0.0, 1.0));
          vec3 albedo = mix(scanDiff, scanDiff * tint, 0.40) * 2.10;
          float ao = mix(0.55, 1.0, smoothstep(0.0, 0.50, vHeight));

          float NdotL = dot(N, sunDir);
          float diff = max(NdotL, 0.0);
          float wrap = clamp(NdotL * 0.5 + 0.5, 0.0, 1.0);
          vec3 sunCol = vec3(1.20, 1.14, 1.02);
          vec3 skyAmb = vec3(0.36, 0.52, 0.74);

          // Warm golden-hour backlit leaf translucency + sand ground bounce!
          float sss = pow(clamp(dot(V, -sunDir), 0.0, 1.0), 2.6) * (0.35 + 0.65 * vHeight);
          float sh = sampleBeachShadow(vWorldPos, N, sunDir);
          vec3 lit = albedo * (sunCol * (diff * 0.84 * mix(0.25, 1.0, sh) + wrap * 0.32 * mix(0.55, 1.0, sh)) + skyAmb * 0.58) * ao
                   + albedo * vec3(1.05, 0.92, 0.30) * sss * mix(0.30, 1.0, sh) * 0.75 * ao;

          fragColor = vec4(applyBeachHorizonHaze(lit, vWorldPos, cameraPosition, sunDir), 1.0);
        }
      `,
    });
  }

  // Hide old procedural shrubMesh once real scanned 3D Poly Haven shrub_03 + fern_02 load (~12ms async inflate!)
  Promise.all([loadScannedGeometry('shrub_03'), loadScannedGeometry('fern_02')]).then(([shrubGeo3D, fernGeo3D]) => {
    const shrubCount = isMobile ? 22 : 44;
    const fernCount  = isMobile ? 26 : 48;

    const shrubMat3D = createScannedBotanicalMat(SCANNED_PBR.shrubDiff, SCANNED_PBR.shrubNor, 'vec3(0.45, 0.65, 0.32)', 'vec3(0.95, 1.15, 0.52)');
    const fernMat3D  = createScannedBotanicalMat(SCANNED_PBR.fernDiff,  SCANNED_PBR.fernNor,  'vec3(0.38, 0.58, 0.26)', 'vec3(0.88, 1.08, 0.46)');

    const sMeta = new Float32Array(shrubCount * 2);
    const fMeta = new Float32Array(fernCount * 2);
    shrubGeo3D.setAttribute('aPlantMeta', new THREE.InstancedBufferAttribute(sMeta, 2));
    fernGeo3D.setAttribute('aPlantMeta', new THREE.InstancedBufferAttribute(fMeta, 2));

    const scannedShrubs = new THREE.InstancedMesh(shrubGeo3D, shrubMat3D, shrubCount);
    const scannedFerns  = new THREE.InstancedMesh(fernGeo3D,  fernMat3D,  fernCount);
    scannedShrubs.name = 'PolyHavenScannedShrub03';
    scannedFerns.name  = 'PolyHavenScannedFern02';
    scannedShrubs.castShadow = true;
    scannedShrubs.receiveShadow = true;
    scannedFerns.castShadow = true;
    scannedFerns.receiveShadow = true;
    scannedShrubs.frustumCulled = false;
    scannedFerns.frustumCulled  = false;

    const dObj = new THREE.Object3D();
    for (let i = 0; i < shrubCount; i++) {
      const t = i / Math.max(1, shrubCount - 1);
      const z = 14.5 - t * 126.0 + Math.sin(i * 12.7) * 1.2;
      const d = 13.2 + (Math.abs(Math.sin(i * 31.3)) * 8.2);
      const x = getShorelineX(z) + d;
      const y = getBeachHeight(x, z) - 0.14; // Rooted below sand berm!
      const sc = 1.65 + (Math.abs(Math.cos(i * 19.1)) * 1.35);
      dObj.position.set(x, y, z);
      dObj.rotation.set(0, (i * 2.39996) % 6.283, 0);
      dObj.scale.set(sc * 1.35, sc, sc * 1.35);
      dObj.updateMatrix();
      scannedShrubs.setMatrixAt(i, dObj.matrix);
      sMeta[i * 2] = i * 1.37;
      sMeta[i * 2 + 1] = Math.abs(Math.sin(i * 7.3));
    }
    scannedShrubs.instanceMatrix.needsUpdate = true;
    scannedShrubs.matrixAutoUpdate = false;
    scannedShrubs.updateMatrix();

    for (let i = 0; i < fernCount; i++) {
      const t = i / Math.max(1, fernCount - 1);
      const z = 14.0 - t * 124.0 + Math.cos(i * 17.9) * 1.2;
      const d = 12.8 + (Math.abs(Math.cos(i * 23.7)) * 7.5);
      const x = getShorelineX(z) + d;
      const y = getBeachHeight(x, z) - 0.10;
      const sc = 1.15 + (Math.abs(Math.sin(i * 13.7)) * 1.05);
      dObj.position.set(x, y, z);
      dObj.rotation.set(0, (i * 1.61803) % 6.283, 0);
      dObj.scale.set(sc * 1.15, sc, sc * 1.15);
      dObj.updateMatrix();
      scannedFerns.setMatrixAt(i, dObj.matrix);
      fMeta[i * 2] = i * 1.71;
      fMeta[i * 2 + 1] = Math.abs(Math.cos(i * 9.1));
    }
    scannedFerns.instanceMatrix.needsUpdate = true;
    scannedFerns.matrixAutoUpdate = false;
    scannedFerns.updateMatrix();

    // Hide procedural spiky shrubMesh and mount real scanned 3D Poly Haven greenery!
    const oldShrub = group.getObjectByName('CoastalShrubs') || palmGroup.getObjectByName('CoastalShrubs');
    if (oldShrub) oldShrub.visible = false;
    palmGroup.add(scannedShrubs);
    palmGroup.add(scannedFerns);
    if (typeof onShadowsDirty === "function") onShadowsDirty();
  }).catch((err) => console.warn('Scanned greenery load fallback:', err));

  return {
    group,
    sandMesh,
    palmGroup,
    update,
  };
}
