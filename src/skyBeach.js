import * as THREE from 'three';
import {
  SUN_DIRECTION,
  BEACH_LIGHT_UNIFORMS,
  clamp,
  smoothstep,
} from './assets.js';

// =========================================================================
// PASSES 59-62: MEADOW-LAKE 3D VOLUMETRIC RAYMARCHED CLOUDS & SKY BAKE
// Ported directly from shifatmasud/Meadow-Lake-Threejs (createMeadowSkyDome),
// graded to golden-hour pastel dawn beach optics:
//  - True 3D spherical-shell raymarched Worley-Perlin-billow cumulus clouds
//  - Beer-Powder + multi-scatter + Henyey-Greenstein phase + IGN jitter
//  - Baked into an equirectangular HalfFloat RT (1024x512 desktop / 512x256
//    mobile) so per-frame sky rendering is a single texture lookup!
//  - Eroded coastal headland ridge + 5 gliding seabirds (3 draw calls total)
// =========================================================================

function createHeadlandGeometry() {
  const segX = 48;
  const segZ = 14;
  const xMin = -32.0;
  const xMax = 48.0;
  const zFront = -132.0;
  const zBack = -182.0;

  const cols = segX + 1;
  const rows = segZ + 1;
  const positions = new Float32Array(cols * rows * 3);
  const uvs = new Float32Array(cols * rows * 2);
  const indices = new Uint16Array(segX * segZ * 6);

  function headlandHeight(x, z) {
    const u = clamp((x - xMin) / (xMax - xMin), 0.0, 1.0);
    const spineZ = -152.0 - 9.0 * Math.sin(u * Math.PI * 0.85) + (u - 0.5) * 7.0;
    const dz = z - spineZ;
    const halfWidth = 14.5 + 9.0 * smoothstep(0.05, 0.45, u);
    const crossT = clamp(1.0 - Math.abs(dz) / halfWidth, 0.0, 1.0);
    const crossProfile = dz > 0.0 ? Math.pow(crossT, 1.08) : Math.pow(crossT, 1.50);

    const leftRise = smoothstep(-28.0, -6.0, x);
    const rightTaper = 1.0 - 0.65 * smoothstep(26.0, 48.0, x);
    const ridgeBase = 6.2 * leftRise * rightTaper;
    const erosion =
      0.42 * Math.sin(x * 0.14 + 0.8) +
      0.24 * Math.cos(x * 0.33 - 1.1) +
      0.16 * Math.sin(x * 0.62 + z * 0.16);
    const rawH = Math.max(0.0, (ridgeBase + erosion * leftRise) * crossProfile);
    const h = rawH < 5.2 ? rawH : 5.2 + (rawH - 5.2) * 0.22;
    return h - 0.35 * (1.0 - smoothstep(0.0, 0.12, crossT * leftRise));
  }

  let vi = 0, ui = 0;
  for (let iz = 0; iz <= segZ; iz++) {
    const v = iz / segZ;
    const z = zFront + (zBack - zFront) * v;
    for (let ix = 0; ix <= segX; ix++) {
      const u = ix / segX;
      const x = xMin + (xMax - xMin) * u;
      positions[vi++] = x;
      positions[vi++] = headlandHeight(x, z);
      positions[vi++] = z;
      uvs[ui++] = u;
      uvs[ui++] = v;
    }
  }

  let ii = 0;
  for (let iz = 0; iz < segZ; iz++) {
    for (let ix = 0; ix < segX; ix++) {
      const a = iz * cols + ix;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      indices[ii++] = a; indices[ii++] = c; indices[ii++] = b;
      indices[ii++] = b; indices[ii++] = c; indices[ii++] = d;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeVertexNormals();
  return geo;
}

function createSeabirdGeometry() {
  const verts = [
    0.0, 0.04, -0.38,  -0.07, 0.01,  0.04,   0.0, 0.06,  0.02,
    0.0, 0.04, -0.38,   0.0,  0.06,  0.02,   0.07, 0.01, 0.04,
    0.0, 0.06,  0.02,  -0.07, 0.01,  0.04,  -0.09, 0.02, 0.32,
    0.0, 0.06,  0.02,   0.09, 0.02,  0.32,   0.07, 0.01, 0.04,
   -0.06, 0.03, -0.10, -0.52, 0.22, -0.04,  -0.50, 0.18, 0.12,
   -0.06, 0.03, -0.10, -0.50, 0.18,  0.12,  -0.06, 0.01, 0.12,
   -0.52, 0.22, -0.04, -1.12, 0.02,  0.18,  -0.92, 0.06, 0.24,
   -0.52, 0.22, -0.04, -0.92, 0.06,  0.24,  -0.50, 0.18, 0.12,
    0.06, 0.03, -0.10,  0.50, 0.18,  0.12,   0.52, 0.22, -0.04,
    0.06, 0.03, -0.10,  0.06, 0.01,  0.12,   0.50, 0.18,  0.12,
    0.52, 0.22, -0.04,  0.92, 0.06,  0.24,   1.12, 0.02,  0.18,
    0.52, 0.22, -0.04,  0.50, 0.18,  0.12,   0.92, 0.06,  0.24,
  ];
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts), 3));
  geo.computeVertexNormals();
  return geo;
}

export function createBeachSkyAndHeadland(isMobile = false) {
  const group = new THREE.Group();
  group.name = 'BeachSkyAndHeadland';

  const sharedTime = BEACH_LIGHT_UNIFORMS.uTime;
  const sharedSunDir = BEACH_LIGHT_UNIFORMS.uSunDir;

  // =========================================================================
  // 1. MEADOW-LAKE 3D VOLUMETRIC RAYMARCHED CLOUD & SKY BAKE (Linear HDR RT!)
  // =========================================================================
  const bakeVertexShader = /* glsl */ `
    out vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }
  `;

  const bakeFragmentShader = /* glsl */ `
    precision highp float;
    uniform vec3 uSunDir;
    uniform float uTime;
    uniform float uFastRefl;
    uniform float uCloudCover;
    in vec2 vUv;
    out vec4 fragColor;

    vec3 srgbToLinear(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }

    float hash31(vec3 p) {
      p = fract(p * vec3(0.1031, 0.1030, 0.0973));
      p += dot(p, p.yxz + 33.33);
      return fract((p.x + p.y) * p.z);
    }

    float noise3(vec3 p) {
      vec3 i = floor(p);
      vec3 f = fract(p);
      vec3 u = f * f * (3.0 - 2.0 * f);
      float n000 = hash31(i + vec3(0.0, 0.0, 0.0));
      float n100 = hash31(i + vec3(1.0, 0.0, 0.0));
      float n010 = hash31(i + vec3(0.0, 1.0, 0.0));
      float n110 = hash31(i + vec3(1.0, 1.0, 0.0));
      float n001 = hash31(i + vec3(0.0, 0.0, 1.0));
      float n101 = hash31(i + vec3(1.0, 0.0, 1.0));
      float n011 = hash31(i + vec3(0.0, 1.0, 1.0));
      float n111 = hash31(i + vec3(1.0, 1.0, 1.0));
      float nx00 = mix(n000, n100, u.x);
      float nx10 = mix(n010, n110, u.x);
      float nx01 = mix(n001, n101, u.x);
      float nx11 = mix(n011, n111, u.x);
      return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z);
    }

    float remap(float v, float l0, float h0, float l1, float h1) {
      return l1 + (v - l0) * (h1 - l1) / max(h0 - l0, 0.0001);
    }

    float hash21(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    float noise2(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      return mix(
        mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
        mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
        u.y
      );
    }

    float billowNoise3(vec3 p) {
      float n = noise3(p);
      return 1.0 - abs(n * 2.0 - 1.0);
    }

    float sampleWeather(vec2 xz) {
      // Horizontally stretched trade-wind cloud bands (organic wispy tropical sky, zero uniform marshmallows!)
      float w1 = noise2(xz * vec2(0.00016, 0.00038) + vec2(3.4, 1.9));
      float w2 = noise2(xz * vec2(0.00042, 0.00074) + vec2(-1.8, 2.7));
      float raw = clamp(w1 * 0.64 + w2 * 0.36, 0.0, 1.0);
      return smoothstep(0.40, 0.86, raw);
    }

    float sampleCloudCheap(vec3 pos, float hNorm, float cover) {
      vec3 p = pos + vec3(uTime * 10.0, 0.0, uTime * 3.5);
      float hProfile = smoothstep(0.0, 0.18, hNorm) * smoothstep(1.0, 0.28, hNorm);
      if (hProfile <= 0.001) return 0.0;
      float weather = sampleWeather(p.xz);
      float thresh = mix(0.90, 0.32, clamp(cover, 0.0, 1.0));
      if (weather * 0.72 + 0.44 < thresh) return 0.0;
      float base = billowNoise3(p * 0.00165 + vec3(1.7, -2.3, 0.9));
      float d = clamp(remap(weather * 0.72 + base * 0.44, thresh, 1.0, 0.0, 1.0), 0.0, 1.0);
      return d * hProfile * 1.45;
    }

    float sampleCloudDensity(vec3 pos, float hNorm, float cover) {
      vec3 p = pos + vec3(uTime * 10.0, 0.0, uTime * 3.5);
      float hProfile = smoothstep(0.0, 0.14, hNorm) * smoothstep(1.0, 0.50, hNorm);
      if (hProfile <= 0.001) return 0.0;

      float weather = sampleWeather(p.xz);
      float thresh = mix(0.86, 0.28, clamp(cover, 0.0, 1.0));
      if (weather * 0.70 + 0.50 < thresh) return 0.0;

      float localTop = mix(0.48, 0.98, smoothstep(0.16, 0.76, weather));
      float topMask = smoothstep(localTop, max(0.10, localTop - 0.26), hNorm);
      if (topMask <= 0.001) return 0.0;

      vec2 curlXZ = vec2(
        noise2(p.xz * 0.0019 + vec2(1.7, 2.3)),
        noise2(p.xz * 0.0019 + vec2(-2.1, 4.5))
      ) - 0.5;
      vec3 pw = p + vec3(curlXZ.x * 540.0, (curlXZ.x - curlXZ.y) * 190.0, curlXZ.y * 540.0);

      float n1 = noise3(pw * 0.00145 + vec3(2.4, -1.1, 3.6));
      float b1 = 1.0 - abs(n1 * 2.0 - 1.0);
      float b2 = billowNoise3(pw * 0.00340 + vec3(-1.9, 3.2, -2.4));
      float b3 = billowNoise3(pw * 0.00720 + vec3(4.3, -2.1, 1.7));
      float baseField = n1 * 0.34 + b1 * 0.26 + b2 * 0.26 + b3 * 0.14;

      float baseShape = clamp(remap(weather * 0.70 + baseField * 0.50, thresh, 1.00, 0.0, 1.0), 0.0, 1.0);
      baseShape *= hProfile * topMask;
      if (baseShape <= 0.02) return 0.0;

      float wispFine = 1.0 - b3;
      float er = ((1.0 - b2) * 0.52 + wispFine * 0.44) * (0.34 + 0.66 * (1.0 - baseShape));
      float density = clamp((baseShape - er) / max(1.0 - er, 0.001), 0.0, 1.0);
      return smoothstep(0.01, 0.58, density) * pow(density, 1.35) * 1.42;
    }

    float hgPhase(float cosTheta, float g) {
      float g2 = g * g;
      return (1.0 - g2) / (4.0 * 3.14159265 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
    }

    float intersectShell(vec3 dir, float earthR, float alt) {
      float R = earthR + alt;
      float b = earthR * dir.y;
      float c = earthR * earthR - R * R;
      float disc = max(0.0, b * b - c);
      return -b + sqrt(disc);
    }

    void main() {
      float phi = (vUv.x - 0.5) * 6.28318530718;
      float elev = mix(-0.15, 1.57079632679, vUv.y);
      float cosE = cos(elev);
      vec3 dir = normalize(vec3(cosE * sin(phi), sin(elev), -cosE * cos(phi)));
      vec3 sunD = normalize(uSunDir);
      float sunCos = clamp(dot(dir, sunD), -1.0, 1.0);
      float y = max(dir.y, 0.0);
      float sunAz = smoothstep(-0.45, 0.88, dot(normalize(vec2(dir.x, dir.z)), normalize(vec2(sunD.x, sunD.z))));

      // Option 3: Crisp Tropical Morning Cerulean-Azure Sky (matches real Caribbean morning photo!)
      vec3 zenithCool = srgbToLinear(vec3(0.08, 0.44, 0.86)); // Radiant Caribbean cerulean zenith!
      vec3 zenithWarm = srgbToLinear(vec3(0.16, 0.52, 0.90)); // Bright sunlit azure toward sun
      vec3 zenithCol  = mix(zenithCool, zenithWarm, sunAz * 0.42);

      vec3 midCool    = srgbToLinear(vec3(0.26, 0.64, 0.94)); // Crisp clear tropical sky-blue mid-sky!
      vec3 midWarm    = srgbToLinear(vec3(0.38, 0.72, 0.96)); // Sunlit morning sky-blue
      vec3 midSkyCol  = mix(midCool, midWarm, sunAz * 0.50);

      vec3 coolHoriz  = srgbToLinear(vec3(0.68, 0.88, 0.98)); // Clean powdery azure horizon
      vec3 warmHoriz  = srgbToLinear(vec3(0.84, 0.94, 0.99)); // Bright crisp sunlit morning horizon
      vec3 horizMix   = mix(coolHoriz, warmHoriz, sunAz * 0.65);

      float rayleighT = pow(1.0 - y, 4.35);
      vec3 skyCol = mix(zenithCol, midSkyCol, smoothstep(0.52, 0.08, y));
      skyCol = mix(skyCol, horizMix, rayleighT * 0.78);

      // Crisp clean morning sun Mie forward scatter
      float mieHalo = pow(max(sunCos, 0.0), 10.0) * 0.28 + pow(max(sunCos, 0.0), 80.0) * 0.75;
      skyCol += srgbToLinear(vec3(1.00, 0.98, 0.92)) * mieHalo * (0.45 + 0.55 * exp(-y * 2.0));

      // True 3D Volumetric Raymarched Cumulus Clouds (Meadow-Lake engine, golden-hour lit!)
      if (dir.y > 0.025 && uCloudCover > 0.01) {
        const float EARTH_R = 6371000.0;
        const float CLOUD_BASE = 1900.0;
        const float CLOUD_TOP  = 2580.0;
        const float CLOUD_THICK = CLOUD_TOP - CLOUD_BASE;

        float tStart = intersectShell(dir, EARTH_R, CLOUD_BASE);
        float tEnd   = intersectShell(dir, EARTH_R, CLOUD_TOP);
        float rawLen = max(0.0, tEnd - tStart);
        float marchLen = rawLen / (1.0 + rawLen / 28000.0);
        if (marchLen > 10.0) {
          bool isFast = uFastRefl > 0.5;
          int STEPS = isFast ? 14 : 28;
          float stepLen = marchLen / float(STEPS);
          float tMax = tStart + marchLen;

          float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
          float t = tStart + (0.5 + (ign - 0.5) * 0.82) * stepLen;

          float phase = mix(hgPhase(sunCos, 0.72), hgPhase(sunCos, -0.25), 0.30);
          float phaseBoost = clamp(0.84 + phase * 3.20, 0.68, 3.20);

          // Warm golden-coral sunlit cloud tops + dusty mauve-lavender undersides!
          vec3 sunLightCol  = srgbToLinear(vec3(1.00, 1.00, 0.99)) * 3.15;
          vec3 skyAmbTop    = srgbToLinear(vec3(0.92, 0.97, 1.00)) * 1.25;
          vec3 skyAmbBottom = srgbToLinear(vec3(0.66, 0.84, 0.98)) * 1.22;

          vec3 accumLight = vec3(0.0);
          float transmittance = 1.0;

          for (int i = 0; i < 28; i++) {
            if (i >= STEPS || t > tMax || transmittance < 0.030) break;

            vec3 pos = dir * t;
            float alt = length(pos + vec3(0.0, EARTH_R, 0.0)) - EARTH_R;
            float hNorm = clamp((alt - CLOUD_BASE) / CLOUD_THICK, 0.0, 1.0);

            float distFade = exp(-pow(t / 24500.0, 2.2));
            float endFade = smoothstep(tMax, max(tStart, tMax - stepLen * 5.0), t);
            float rightBias = mix(0.55, 1.05, smoothstep(-0.35, 0.45, dir.x)) * smoothstep(0.03, 0.12, dir.y) * smoothstep(0.65, 0.16, dir.y);
            float dens = sampleCloudDensity(pos, hNorm, uCloudCover * rightBias) * distFade * endFade;

            if (dens > 0.003) {
              float thinRamp = smoothstep(0.003, 0.22, dens);
              float effDens = dens * thinRamp;
              float sunOd = 0.0;
              int LSTEPS = (isFast || effDens < 0.032 || transmittance < 0.36) ? 1 : 2;
              float lDists[2] = float[2](105.0, 315.0);
              float lWeights[2] = float[2](175.0, 320.0);
              for (int j = 0; j < 2; j++) {
                if (j >= LSTEPS) break;
                vec3 lPos = pos + sunD * lDists[j];
                float lAlt = length(lPos + vec3(0.0, EARTH_R, 0.0)) - EARTH_R;
                float lH = clamp((lAlt - CLOUD_BASE) / CLOUD_THICK, 0.0, 1.0);
                sunOd += sampleCloudCheap(lPos, lH, uCloudCover) * lWeights[j];
              }

              float od = sunOd * 0.0038;
              float beerPowder = (1.0 - exp(-2.0 * od)) * exp(-od);
              float beerDirect = exp(-od);
              float beerMulti  = exp(-od * 0.30) * 0.36 + exp(-od * 0.10) * 0.12;
              float sunEnergy  = max(beerDirect * 0.54 + beerPowder * 1.62, beerMulti) * phaseBoost * mix(0.22, 1.32, smoothstep(0.08, 0.58, hNorm));

              float puffAO = mix(0.56, 1.10, smoothstep(0.08, 0.72, hNorm));
              vec3 amb = mix(skyAmbBottom, skyAmbTop, smoothstep(0.10, 0.76, hNorm)) * puffAO;
              vec3 roseTint = mix(vec3(0.88, 0.94, 1.02), vec3(1.00, 1.00, 0.99), smoothstep(0.08, 0.62, hNorm));
              vec3 stepCol = sunLightCol * sunEnergy * roseTint + amb;
              stepCol = stepCol / (1.0 + stepCol * 0.08);

              float sigmaT = effDens * 0.0028;
              float stepTrans = exp(-sigmaT * stepLen);
              accumLight += transmittance * stepCol * (1.0 - stepTrans);
              transmittance *= stepTrans;
            }
            t += stepLen;
          }

          float cloudAlpha = 1.0 - transmittance;
          float softAlpha = smoothstep(0.0, 0.95, cloudAlpha) * pow(cloudAlpha, 1.15);
          float horizonFade = smoothstep(0.02, 0.18, dir.y);
          vec3 cloudCol = accumLight / max(cloudAlpha, 0.001);
          cloudCol = cloudCol / (1.0 + cloudCol * 0.14);
          // Blend wispy low-density cloud fringes gently into local skyCol so edges are silky soft!
          vec3 cloudFinal = mix(skyCol, cloudCol, smoothstep(0.06, 0.62, cloudAlpha));
          cloudFinal = mix(horizMix, cloudFinal, mix(0.42, 1.0, horizonFade));
          skyCol = mix(skyCol, cloudFinal, softAlpha * horizonFade * 0.92);
        }
      }

      float mistBand = exp(-y * 11.0);
      skyCol = mix(skyCol, horizMix, mistBand * 0.30);

      if (dir.y < 0.0) {
        skyCol = mix(horizMix, srgbToLinear(vec3(0.42, 0.48, 0.52)), smoothstep(0.0, -0.15, dir.y));
      }

      fragColor = vec4(max(skyCol, vec3(0.0)), 1.0);
    }
  `;

  const bakeW = isMobile ? 512 : 1024;
  const bakeH = isMobile ? 256 : 512;
  const bakeRT = new THREE.WebGLRenderTarget(bakeW, bakeH, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    type: THREE.HalfFloatType,
    depthBuffer: false,
    stencilBuffer: false,
  });
  bakeRT.texture.wrapS = THREE.RepeatWrapping;
  bakeRT.texture.wrapT = THREE.ClampToEdgeWrapping;

  const bakeMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: bakeVertexShader,
    fragmentShader: bakeFragmentShader,
    uniforms: {
      uSunDir: sharedSunDir,
      uTime: sharedTime,
      uFastRefl: { value: isMobile ? 1.0 : 0.0 },
      uCloudCover: { value: 0.26 },
    },
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const bakeScene = new THREE.Scene();
  const bakeCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const bakeQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), bakeMat);
  bakeQuad.frustumCulled = false;
  bakeQuad.matrixAutoUpdate = false;
  bakeQuad.updateMatrix();
  bakeScene.add(bakeQuad);

  // Display sky dome reads the baked 3D volumetric equirectangular RT in 1 texture fetch!
  const skyGeo = new THREE.SphereGeometry(285, 36, 20);
  const skyMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: THREE.BackSide,
    depthWrite: false,
    depthFunc: THREE.LessEqualDepth,
    uniforms: {
      uSkyTex: { value: bakeRT.texture },
    },
    vertexShader: /* glsl */ `
      out vec3 vDir;
      void main() {
        vDir = normalize(position);
        vec4 clip = projectionMatrix * viewMatrix * vec4(position + cameraPosition, 1.0);
        gl_Position = clip.xyww;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform sampler2D uSkyTex;
      in vec3 vDir;
      out vec4 fragColor;
      void main() {
        vec3 d = normalize(vDir);
        float phi = atan(d.x, -d.z);
        float u = phi / 6.28318530718 + 0.5;
        float elev = asin(clamp(d.y, -1.0, 1.0));
        float v = clamp((elev + 0.15) / (1.57079632679 + 0.15), 0.002, 0.998);
        fragColor = vec4(texture(uSkyTex, vec2(u, v)).rgb, 1.0);
      }
    `,
  });

  const skyMesh = new THREE.Mesh(skyGeo, skyMat);
  skyMesh.name = 'BeachSkyDome';
  skyMesh.renderOrder = 100;
  skyMesh.matrixAutoUpdate = false;
  skyMesh.updateMatrix();
  group.add(skyMesh);

  let needsBake = true;
  let lastBakeTime = -999;

  // =========================================================================
  // 2. DISTANT COASTAL HEADLAND RIDGE (true linear HDR haze)
  // =========================================================================
  const headlandGeo = createHeadlandGeometry();
  const headlandMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: { uTime: sharedTime, uSunDir: sharedSunDir },
    vertexShader: /* glsl */ `
      out vec3 vWorldPos;
      out vec3 vWorldNormal;
      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vWorldPos = worldPos.xyz;
        vWorldNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform vec3 uSunDir;
      in vec3 vWorldPos;
      in vec3 vWorldNormal;
      out vec4 fragColor;
      void main() {
        vec3 N = normalize(vWorldNormal);
        vec3 sunDir = normalize(uSunDir);
        vec3 viewVec = vWorldPos - cameraPosition;
        float dist = length(viewVec);
        vec3 V = viewVec / max(dist, 0.001);

        float ndl = max(dot(N, sunDir), 0.0);
        vec3 shadowCol = vec3(0.10, 0.18, 0.24);
        vec3 sunlitCol = vec3(0.20, 0.30, 0.22);
        vec3 baseCol = mix(shadowCol, sunlitCol, smoothstep(0.10, 0.78, ndl) * 0.72 + 0.12);

        float sunAz = smoothstep(-0.45, 0.88, dot(normalize(vec2(V.x, V.z)), normalize(vec2(sunDir.x, sunDir.z))));
        vec3 hazeCol = mix(vec3(0.42, 0.74, 0.96), vec3(0.66, 0.86, 0.98), sunAz * 0.65);

        float fogTrans = exp(-dist * 0.0074);
        float baseMist = smoothstep(-0.2, 2.2, vWorldPos.y);
        vec3 col = mix(hazeCol, baseCol, clamp(fogTrans * (0.52 + 0.48 * baseMist), 0.0, 0.68));
        fragColor = vec4(col, 1.0);
      }
    `,
  });

  const headlandMesh = new THREE.Mesh(headlandGeo, headlandMat);
  headlandMesh.name = 'CoastalHeadlandMesa';
  headlandMesh.matrixAutoUpdate = false;
  headlandMesh.updateMatrix();
  group.add(headlandMesh);

  // =========================================================================
  // 3. GLIDING SEABIRDS (5 gulls in upper-left-center sky)
  // =========================================================================
  const BIRD_COUNT = 5;
  const birdGeo = createSeabirdGeometry();
  const aPhase = new Float32Array(BIRD_COUNT);
  const aOrbit = new Float32Array(BIRD_COUNT * 4);
  const birdSpecs = [
    { x: -12.2, y: 14.8, z: -42.0, scale: 1.32, rx: 2.8, rz: 1.8, speed: 0.22, bob: 0.35, phase: 0.2 },
    { x:  -9.6, y: 13.6, z: -39.5, scale: 1.24, rx: 2.4, rz: 1.6, speed: 0.25, bob: 0.30, phase: 1.7 },
    { x:  -9.8, y: 11.9, z: -44.5, scale: 1.18, rx: 2.6, rz: 1.9, speed: 0.21, bob: 0.32, phase: 3.1 },
    { x:  -6.4, y: 13.4, z: -38.0, scale: 1.26, rx: 2.2, rz: 1.5, speed: 0.24, bob: 0.28, phase: 4.4 },
    { x: -13.4, y: 12.6, z: -48.0, scale: 1.08, rx: 3.0, rz: 2.1, speed: 0.19, bob: 0.38, phase: 5.5 },
  ];
  for (let i = 0; i < BIRD_COUNT; i++) {
    const b = birdSpecs[i];
    aPhase[i] = b.phase;
    aOrbit[i * 4] = b.rx; aOrbit[i * 4 + 1] = b.rz; aOrbit[i * 4 + 2] = b.speed; aOrbit[i * 4 + 3] = b.bob;
  }
  birdGeo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(aPhase, 1));
  birdGeo.setAttribute('aOrbit', new THREE.InstancedBufferAttribute(aOrbit, 4));

  const birdMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: THREE.DoubleSide,
    uniforms: { uTime: sharedTime, uSunDir: sharedSunDir },
    vertexShader: /* glsl */ `
      uniform float uTime;
      in float aPhase;
      in vec4 aOrbit;
      out vec3 vWorldPos;
      out vec3 vWorldNormal;
      void main() {
        vec3 pos = position;
        vec3 nrm = normal;
        float wingSpan = abs(pos.x);
        float glideMask = 0.35 + 0.65 * smoothstep(-0.3, 0.5, sin(uTime * 0.55 + aPhase));
        pos.y += sin(uTime * 3.2 + aPhase * 2.3 - wingSpan * 1.15) * 0.32 * glideMask * wingSpan;

        float angle = uTime * aOrbit.z + aPhase;
        float ca = cos(angle), sa = sin(angle);
        vec3 orbitOffset = vec3(ca * aOrbit.x, sin(uTime * 0.62 + aPhase * 1.4) * aOrbit.w, sa * aOrbit.y);
        vec2 velXZ = vec2(-sa * aOrbit.x, ca * aOrbit.y);
        float heading = atan(-velXZ.x, -velXZ.y);
        float ch = cos(heading), sh = sin(heading);
        float bank = 0.18 * glideMask;
        float cb = cos(bank), sb = sin(bank);

        vec3 bp = vec3(pos.x * cb - pos.y * sb, pos.x * sb + pos.y * cb, pos.z);
        vec3 bn = vec3(nrm.x * cb - nrm.y * sb, nrm.x * sb + nrm.y * cb, nrm.z);
        vec3 rp = vec3(bp.x * ch + bp.z * sh, bp.y, -bp.x * sh + bp.z * ch);
        vec3 rn = vec3(bn.x * ch + bn.z * sh, bn.y, -bn.x * sh + bn.z * ch);

        vec4 wp = modelMatrix * instanceMatrix * vec4(rp, 1.0);
        wp.xyz += orbitOffset;
        vWorldPos = wp.xyz;
        vWorldNormal = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * rn);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform vec3 uSunDir;
      in vec3 vWorldPos;
      in vec3 vWorldNormal;
      out vec4 fragColor;
      void main() {
        vec3 N = normalize(vWorldNormal);
        float dist = length(vWorldPos - cameraPosition);
        float rim = max(dot(N, normalize(uSunDir)), 0.0) * 0.25;
        vec3 birdCol = vec3(0.055, 0.042, 0.058) + vec3(0.18, 0.12, 0.09) * rim;
        vec3 hazeCol = vec3(0.56, 0.78, 0.94);
        fragColor = vec4(mix(birdCol, hazeCol, clamp(1.0 - exp(-dist * 0.0045), 0.0, 0.35)), 1.0);
      }
    `,
  });

  const birdsMesh = new THREE.InstancedMesh(birdGeo, birdMat, BIRD_COUNT);
  birdsMesh.name = 'GlidingSeabirds';
  birdsMesh.frustumCulled = false;
  const dummy = new THREE.Object3D();
  for (let i = 0; i < BIRD_COUNT; i++) {
    const b = birdSpecs[i];
    dummy.position.set(b.x, b.y, b.z);
    dummy.scale.setScalar(b.scale);
    dummy.updateMatrix();
    birdsMesh.setMatrixAt(i, dummy.matrix);
  }
  birdsMesh.instanceMatrix.needsUpdate = true;
  birdsMesh.matrixAutoUpdate = false;
  birdsMesh.updateMatrix();
  group.add(birdsMesh);

  function update(time, renderer) {
    sharedTime.value = time;
    // Bake 3D volumetric cloud sky RT once on startup + gentle re-bake every 12s for slow cloud drift!
    if (renderer && (needsBake || Math.abs(time - lastBakeTime) > 12.0)) {
      const prevRT = renderer.getRenderTarget();
      renderer.setRenderTarget(bakeRT);
      renderer.render(bakeScene, bakeCam);
      renderer.setRenderTarget(prevRT);
      needsBake = false;
      lastBakeTime = time;
    }
  }

  return { group, skyMesh, headlandMesh, birdsMesh, bakeRT, update };
}
