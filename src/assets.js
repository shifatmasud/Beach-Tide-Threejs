import * as THREE from 'three';

// =========================================================================
// BEACH TIDE THREE.JS — SHARED SHORELINE, BATHYMETRY & GOLDEN-HOUR CONTRACT
// All scene modules (beachTerrain, beachOcean, skyBeach, app) import from
// here so shoreline curves, wave swash phases, wet sand, footprints, and
// palm rooting stay 100% mathematically locked together.
// =========================================================================

export const WATER_LEVEL = 0.0;
export const DEFAULT_EXPOSURE = 1.04;

// Low warm golden-hour / pastel dawn sun off to the left-horizon (matches reference!)
export const SUN_DIRECTION = new THREE.Vector3(-0.76, 0.21, -0.61).normalize();
export const SKY_FILL_DIR = new THREE.Vector3(0.45, 0.72, 0.52).normalize();

export const BEACH_LIGHT_UNIFORMS = {
  uTime: { value: 0.0 },
  uSunDir: { value: SUN_DIRECTION.clone() },
  uTideLevel: { value: 0.0 },       // -0.25 (low) to +0.25 (high)
  uWaveIntensity: { value: 1.0 },   // 0.4 to 1.5
  uFoamIntensity: { value: 1.0 },   // 0.5 to 1.5
  uSunElevation: { value: 0.21 },   // Golden-hour glow control
};

export function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

export function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

// =========================================================================
// CRESCENT BAY SHORELINE CURVE x = getShorelineX(z)
// Water is on the LEFT (x < shoreX), golden beach sand is on the RIGHT (x > shoreX).
// Near camera (z ~ +24): shoreX ~ -1.8 so turquoise water fills left/bottom-left
// and wide golden sand + footprints fill bottom-right.
// Sweeps gracefully rightward into the mid-distance bay (z ~ -55: shoreX ~ +11)
// before curving toward the distant hazy headland (z ~ -125).
// =========================================================================
export function getShorelineX(z) {
  // Smooth crescent bay + subtle organic coastal scallops
  const bayCurve = 2.6 - 0.195 * z + 0.00125 * z * z;
  const scallop = 1.15 * Math.sin(z * 0.058 + 0.4) + 0.45 * Math.cos(z * 0.13 - 0.7);
  return bayCurve + scallop;
}

export function getShorelineSlopeDXDZ(z) {
  const eps = 0.25;
  return (getShorelineX(z + eps) - getShorelineX(z - eps)) / (2.0 * eps);
}

// Signed distance inland from mean shoreline:
//   d > 0 : dry/wet beach sand (inland, +X side)
//   d = 0 : mean waterline
//   d < 0 : ocean / submerged seabed (-X side)
export function getShoreSignedDist(x, z) {
  return x - getShorelineX(z);
}

// =========================================================================
// CONTINUOUS BEACH & SEABED ELEVATION PROFILE y = getBeachHeight(x, z)
// Matches a real gently-sloping tropical crescent beach:
//  - Swash & surf zone (-16 < d < +8): gentle ~4.2% grade for wide turquoise shallows
//  - Offshore (d < -16): descends smoothly to -7.5m for rich Beer-Lambert depth gradient
//  - Backshore berm (d > +8): rises gently to +1.35m for palms & flowering shrubs
// =========================================================================
export function getBeachHeight(x, z) {
  const d = getShoreSignedDist(x, z);
  let y = 0.0;
  if (d >= 0.0) {
    // Wet swash ramp -> gentle dry beach -> soft coastal dune berm
    const ramp = d * 0.044;
    const berm = 0.72 * smoothstep(8.0, 26.0, d) + 0.55 * smoothstep(22.0, 48.0, d);
    // Subtle natural beach micro-undulation (very gentle so sand stays silky smooth)
    const undul = 0.04 * Math.sin(z * 0.09 + d * 0.15) * smoothstep(2.0, 12.0, d);
    y = ramp + berm + undul;
  } else {
    // Shallow turquoise sandbar shelf -> gentle slope into deeper water
    const ad = -d;
    const shallowSlope = -ad * 0.042;
    const deepDrop = -5.8 * smoothstep(14.0, 62.0, ad);
    // Subtle offshore sandbar ridge around d = -14m (causes realistic secondary surf break!)
    const sandbar = 0.14 * Math.exp(-Math.pow((ad - 14.5) / 5.5, 2.0));
    y = shallowSlope + deepDrop + sandbar;
  }
  return y;
}

// Shared GLSL snippet so terrain & water shaders evaluate the EXACT same
// shoreline curve, bathymetry, and synchronized swash run-up!
export const SHORELINE_GLSL = /* glsl */ `
float getShorelineX(float z) {
  float bayCurve = 2.6 - 0.195 * z + 0.00125 * z * z;
  float scallop = 1.15 * sin(z * 0.058 + 0.4) + 0.45 * cos(z * 0.13 - 0.7);
  return bayCurve + scallop;
}

float getShoreSignedDist(vec2 xz) {
  return xz.x - getShorelineX(xz.y);
}

float getBeachHeightGLSL(vec2 xz) {
  float d = getShoreSignedDist(xz);
  if (d >= 0.0) {
    float ramp = d * 0.044;
    float berm = 0.72 * smoothstep(8.0, 26.0, d) + 0.55 * smoothstep(22.0, 48.0, d);
    float undul = 0.04 * sin(xz.y * 0.09 + d * 0.15) * smoothstep(2.0, 12.0, d);
    return ramp + berm + undul;
  } else {
    float ad = -d;
    float shallowSlope = -ad * 0.042;
    float deepDrop = -5.8 * smoothstep(14.0, 62.0, ad);
    float sandbar = 0.14 * exp(-pow((ad - 14.5) / 5.5, 2.0));
    return shallowSlope + deepDrop + sandbar;
  }
}

// Synchronized swash run-up distance inland (meters) along the shoreline at time t.
// Used by BOTH beachTerrain (dynamic wet sand darkening/mirror sheen) and
// beachOcean (animated swash sheet + lacy foam lip) so they stay 100% locked!
float getSwashReach(float z, float t, float tideLevel, float waveAmp) {
  // Primary slow swash cycle (~7.8s period) with organic along-shore phase lag
  float phase1 = t * 0.80 - z * 0.036 + 0.55 * sin(z * 0.09);
  float phase2 = t * 0.51 + z * 0.022 + 1.4;
  // Asymmetric swash waveform: faster push up the beach, slower glassy retreat
  float s1 = 0.5 + 0.5 * sin(phase1 + 0.32 * sin(phase1));
  float s2 = 0.5 + 0.5 * sin(phase2);
  float baseReach = 1.8 + tideLevel * 6.5;
  float surge = (2.35 * s1 + 0.85 * s2) * clamp(waveAmp, 0.4, 1.5);
  // Subtle scalloped cusps along the beach edge
  float cusps = 0.58 * sin(z * 0.24 + 0.3 * sin(t * 0.25))
              + 0.28 * cos(z * 0.53 - 0.6)
              + 0.14 * sin(z * 1.15 + 0.8);
  return baseReach + surge + cusps;
}
`;

// =========================================================================
// MOBILE-LEAN PROCEDURAL DATA TEXTURES (256x256, < 1 MB total VRAM!)
// Provides crisp multi-scale foam cellular lace + fine sand micro-grain
// without bloating mobile download or GPU memory budgets.
// =========================================================================
function seededHash(x, y, seed) {
  let n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453123;
  return n - Math.floor(n);
}

// Seamless tileable 2D Worley / Voronoi cellular foam texture (RGBA8, 256x256):
//  R = fine bubble lace webs (crisp foam filaments)
//  G = medium frothy cellular bubbles
//  B = organic cloudy foam density mask
//  A = high-frequency micro-sparkle / sand grain
export function createCoastalNoiseTexture(size = 256) {
  const data = new Uint8Array(size * size * 4);

  function tileWorley(u, v, cells, seed) {
    const gx = u * cells;
    const gy = v * cells;
    const ix = Math.floor(gx);
    const iy = Math.floor(gy);
    let f1 = 9.0, f2 = 9.0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cx = ((ix + dx) % cells + cells) % cells;
        const cy = ((iy + dy) % cells + cells) % cells;
        const px = ix + dx + seededHash(cx, cy, seed);
        const py = iy + dy + seededHash(cx, cy, seed + 19.3);
        const dist = Math.hypot(px - gx, py - gy);
        if (dist < f1) { f2 = f1; f1 = dist; }
        else if (dist < f2) { f2 = dist; }
      }
    }
    return { f1, f2, edge: Math.max(0.0, f2 - f1) };
  }

  function tileValueNoise(u, v, freq, seed) {
    const gx = u * freq;
    const gy = v * freq;
    const ix = Math.floor(gx);
    const iy = Math.floor(gy);
    const fx = gx - ix;
    const fy = gy - iy;
    const ux = fx * fx * (3.0 - 2.0 * fx);
    const uy = fy * fy * (3.0 - 2.0 * fy);
    const x0 = ((ix % freq) + freq) % freq;
    const y0 = ((iy % freq) + freq) % freq;
    const x1 = (x0 + 1) % freq;
    const y1 = (y0 + 1) % freq;
    const a = seededHash(x0, y0, seed);
    const b = seededHash(x1, y0, seed);
    const c = seededHash(x0, y1, seed);
    const d = seededHash(x1, y1, seed);
    return (a * (1 - ux) + b * ux) * (1 - uy) + (c * (1 - ux) + d * ux) * uy;
  }

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // R: Lacy Voronoi cell borders (foam webbing!)
      const wFine = tileWorley(u, v, 14, 1.0);
      const wMed = tileWorley(u, v, 7, 5.7);
      const laceFine = 1.0 - smoothstep(0.0, 0.24, wFine.edge);
      const laceMed = 1.0 - smoothstep(0.0, 0.28, wMed.edge);
      const lace = clamp(laceFine * 0.62 + laceMed * 0.58, 0.0, 1.0);

      // G: Dense bubble clusters (for breaking wave crests & thick foam lip)
      const wBub = tileWorley(u, v, 20, 11.3);
      const bubbles = clamp(1.0 - wBub.f1 * 1.15, 0.0, 1.0);

      // B: Multi-octave tileable FBM cloud/foam patchiness
      const fbm = tileValueNoise(u, v, 4, 21.1) * 0.50
                + tileValueNoise(u, v, 8, 33.7) * 0.28
                + tileValueNoise(u, v, 16, 47.2) * 0.14
                + tileValueNoise(u, v, 32, 61.9) * 0.08;

      // A: Fine sand micro-grain
      const grain = seededHash(x, y, 89.4) * 0.55 + tileValueNoise(u, v, 32, 95.1) * 0.45;

      const idx = (y * size + x) * 4;
      data[idx]     = Math.round(lace * 255);
      data[idx + 1] = Math.round(bubbles * 255);
      data[idx + 2] = Math.round(clamp(fbm, 0, 1) * 255);
      data[idx + 3] = Math.round(clamp(grain, 0, 1) * 255);
    }
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

export const COASTAL_NOISE_TEX = createCoastalNoiseTexture(256);

export function applyTextureAnisotropy(maxAniso) {
  const a = Math.min(8, Math.max(1, maxAniso || 1));
  COASTAL_NOISE_TEX.anisotropy = a;
}

// =========================================================================
// PASSES 95-102: STATIC ON-DEMAND SHADOW MAP UNIFORMS & 5-TAP PCF SAMPLER
// Rendered ONCE after scanned 3D greenery mounts (0 per-frame shadow passes!)
// =========================================================================
export const BEACH_SHADOW_UNIFORMS = {
  uShadowMap: { value: null },
  uShadowMatrix: { value: new THREE.Matrix4() },
  uShadowTexel: { value: new THREE.Vector2(1.0 / 1024.0, 1.0 / 1024.0) },
  uHasShadow: { value: 0.0 },
};

export const SAMPLE_BEACH_SHADOW_GLSL = /* glsl */ `
uniform sampler2D uShadowMap;
uniform mat4 uShadowMatrix;
uniform vec2 uShadowTexel;
uniform float uHasShadow;

float sampleBeachShadow(vec3 worldPos, vec3 N, vec3 sunDir) {
  if (uHasShadow < 0.5) return 1.0;
  float normalBias = 0.08 + 0.14 * (1.0 - max(dot(N, sunDir), 0.0));
  vec4 sc = uShadowMatrix * vec4(worldPos + N * normalBias, 1.0);
  vec3 proj = sc.xyz / max(sc.w, 1e-5);
  if (proj.x < 0.005 || proj.x > 0.995 || proj.y < 0.005 || proj.y > 0.995 || proj.z > 0.999) {
    return 1.0;
  }
  float curZ = proj.z - 0.0012;
  // 9-tap soft PCF kernel with smooth penumbra for silky dappled golden-hour palm & plant shadows!
  float s = 0.0;
  vec2 o = uShadowTexel * 1.95;
  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      s += step(curZ, texture(uShadowMap, proj.xy + vec2(float(dx), float(dy)) * o).r);
    }
  }
  float vis = s / 9.0;
  // Soft fade near shadow frustum edges so there is never a hard cutoff line
  float edge = smoothstep(0.005, 0.06, proj.x) * smoothstep(0.995, 0.94, proj.x)
             * smoothstep(0.005, 0.06, proj.y) * smoothstep(0.995, 0.94, proj.y);
  return mix(1.0, vis, edge);
}
`;
