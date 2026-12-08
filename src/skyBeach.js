import * as THREE from 'three';
import {
  SUN_DIRECTION,
  BEACH_LIGHT_UNIFORMS,
  COASTAL_NOISE_TEX,
  clamp,
  smoothstep,
} from './assets.js';

// =========================================================================
// PASSES 4-8: TRUE LINEAR-HDR GOLDEN-HOUR SKY, BILLOWY PINK-GOLD CLOUDS,
// MESA HEADLAND & CRISP GLIDING SEABIRDS (3 draw calls, ~2,772 triangles)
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

    // Organic eroded coastal headland bluff curving naturally into the distant bay
    const leftRise = smoothstep(-32.0, -4.0, x);
    const rightTaper = 1.0 - 0.92 * smoothstep(10.0, 44.0, x);
    // Asymmetric natural coastal ridge: higher rounded shoulder on left-center, long gentle descending spine to right
    const peakShape = Math.pow(leftRise, 1.35) * (0.42 + 0.58 * Math.exp(-Math.pow((x + 6.0) / 19.0, 2.0)));
    const ridgeBase = 11.4 * peakShape * rightTaper;
    const erosion =
      0.85 * Math.sin(x * 0.14 + 0.8) +
      0.48 * Math.cos(x * 0.31 - 1.2) +
      0.32 * Math.sin(x * 0.58 + z * 0.16) +
      0.22 * Math.cos(x * 0.95 - z * 0.22);
    const h = Math.max(0.0, (ridgeBase + erosion * leftRise * rightTaper) * crossProfile);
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
  // Arched 3D gull silhouette (12 tris, crisp arched M-wings)
  const verts = [
    // Fuselage
    0.0, 0.04, -0.38,  -0.07, 0.01,  0.04,   0.0, 0.06,  0.02,
    0.0, 0.04, -0.38,   0.0,  0.06,  0.02,   0.07, 0.01, 0.04,
    0.0, 0.06,  0.02,  -0.07, 0.01,  0.04,  -0.09, 0.02, 0.32,
    0.0, 0.06,  0.02,   0.09, 0.02,  0.32,   0.07, 0.01, 0.04,
    // Left inner wing arched up
   -0.06, 0.03, -0.10, -0.52, 0.22, -0.04,  -0.50, 0.18, 0.12,
   -0.06, 0.03, -0.10, -0.50, 0.18,  0.12,  -0.06, 0.01, 0.12,
    // Left outer wing swept down & back
   -0.52, 0.22, -0.04, -1.12, 0.02,  0.18,  -0.92, 0.06, 0.24,
   -0.52, 0.22, -0.04, -0.92, 0.06,  0.24,  -0.50, 0.18, 0.12,
    // Right inner wing arched up
    0.06, 0.03, -0.10,  0.50, 0.18,  0.12,   0.52, 0.22, -0.04,
    0.06, 0.03, -0.10,  0.06, 0.01,  0.12,   0.50, 0.18,  0.12,
    // Right outer wing swept down & back
    0.52, 0.22, -0.04,  0.92, 0.06,  0.24,   1.12, 0.02,  0.18,
    0.52, 0.22, -0.04,  0.50, 0.18,  0.12,   0.92, 0.06,  0.24,
  ];
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts), 3));
  geo.computeVertexNormals();
  return geo;
}

export function createBeachSkyAndHeadland() {
  const group = new THREE.Group();
  group.name = 'BeachSkyAndHeadland';

  const sharedTime = BEACH_LIGHT_UNIFORMS.uTime;
  const sharedSunDir = BEACH_LIGHT_UNIFORMS.uSunDir;

  // =========================================================================
  // 1. TRUE LINEAR-HDR GOLDEN-HOUR SKY DOME + BILLOWY PINK-GOLD CUMULUS CLOUDS
  // =========================================================================
  const skyGeo = new THREE.SphereGeometry(285, 36, 20);
  const skyMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: THREE.BackSide,
    depthWrite: false,
    depthFunc: THREE.LessEqualDepth,
    uniforms: {
      uTime: sharedTime,
      uSunDir: sharedSunDir,
      uNoiseTex: { value: COASTAL_NOISE_TEX },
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
      uniform float uTime;
      uniform vec3 uSunDir;
      uniform sampler2D uNoiseTex;

      in vec3 vDir;
      out vec4 fragColor;

      float cloudFbm(vec2 p) {
        float n1 = texture(uNoiseTex, p).b;
        float n2 = texture(uNoiseTex, p * 2.17 + vec2(0.37, 0.19)).b;
        float n3 = texture(uNoiseTex, p * 4.31 + vec2(0.71, 0.53)).b;
        return n1 * 0.56 + n2 * 0.30 + n3 * 0.14;
      }

      float cloudLobe(vec3 d, vec3 center, vec2 radii) {
        vec3 c = normalize(center);
        vec3 up = vec3(0.0, 1.0, 0.0);
        vec3 right = normalize(cross(up, c));
        vec3 localUp = cross(c, right);
        float dx = dot(d - c, right) / radii.x;
        float dy = dot(d - c, localUp) / radii.y;
        float dist2 = dx * dx + dy * dy;
        return smoothstep(1.0, 0.08, dist2) * step(0.0, dot(d, c));
      }

      void main() {
        vec3 d = normalize(vDir);
        vec3 sunDir = normalize(uSunDir);
        float h = clamp(d.y, 0.0, 1.0);
        float sunDot = max(dot(d, sunDir), 0.0);
        float sunAz = smoothstep(-0.45, 0.88, dot(normalize(vec2(d.x, d.z)), normalize(vec2(sunDir.x, sunDir.z))));

        // True LINEAR HDR golden-hour pastel palette (calibrated for ACES + 2.2 gamma!)
        vec3 horizCool  = vec3(0.56, 0.39, 0.40); // Soft rose-mauve horizon (right/mid)
        vec3 horizWarm  = vec3(1.22, 0.88, 0.52); // Luminous warm cream-gold sun horizon (left)
        vec3 horizCol   = mix(horizCool, horizWarm, pow(sunAz, 1.15) * 0.92);

        vec3 midCool    = vec3(0.35, 0.29, 0.44); // Cool dusty lavender-periwinkle mid-sky (right!)
        vec3 midWarm    = vec3(0.86, 0.58, 0.38); // Warm apricot-peach mid-left glow
        vec3 midCol     = mix(midCool, midWarm, pow(sunAz, 1.35) * 0.76);

        vec3 zenithCool = vec3(0.18, 0.18, 0.34); // Rich cool lavender-blue upper-right sky!
        vec3 zenithWarm = vec3(0.34, 0.24, 0.30); // Warm dusty mauve upper-left sky
        vec3 zenithCol  = mix(zenithCool, zenithWarm, sunAz * 0.50);

        vec3 sky = mix(horizCol, midCol, smoothstep(0.01, 0.20, h));
        sky = mix(sky, zenithCol, smoothstep(0.16, 0.62, h));

        // Luminous low-sun Mie forward scatter on the left horizon
        float wideScatter = pow(sunDot, 2.2) * 0.42;
        float midHalo     = pow(sunDot, 9.0) * 0.48;
        float coreGlow    = pow(sunDot, 38.0) * 0.45;
        float horizBoost  = exp(-h * 4.2);

        sky += vec3(1.15, 0.76, 0.40) * wideScatter * (0.55 + 0.65 * horizBoost);
        sky += vec3(1.25, 0.92, 0.56) * midHalo;
        sky += vec3(1.30, 1.04, 0.70) * coreGlow;

        // Soft peach-cream horizon mist veil
        float hazeBand = exp(-pow(abs(d.y) / 0.062, 1.4));
        vec3 hazeTint = mix(vec3(0.72, 0.48, 0.41), vec3(1.14, 0.84, 0.54), sunAz * 0.85);
        sky = mix(sky, hazeTint, hazeBand * 0.42);

        // --- Passes 23-24: Billowy Cauliflower Pink-Gold Cumulus Clouds (zero oval pancakes!) ---
        if (d.y > 0.035) {
          float drift = uTime * 0.0016;
          vec2 domeUV = d.xz / (d.y + 0.16);
          vec2 uv1 = domeUV * 0.28 + vec2(drift, -drift * 0.25);
          vec2 uv2 = domeUV * 0.62 + vec2(-drift * 0.4, drift * 0.3);

          // Domain-warp cloud UVs with FBM so silhouettes break into authentic puffy cauliflower billows!
          float wA = texture(uNoiseTex, uv1 * 0.65).b - 0.5;
          float wB = texture(uNoiseTex, uv1 * 0.65 + vec2(0.41, 0.67)).b - 0.5;
          float fbmBase = cloudFbm(uv1 + vec2(wA, wB) * 0.22);
          float fbmBillow = texture(uNoiseTex, uv2 + vec2(wB, -wA) * 0.16).b;
          float puff = fbmBase * 0.65 + fbmBillow * 0.35;

          // Passes 54-55: Wispy, FBM-eroded sunset cumulus clusters (ZERO smooth oval outlines!)
          float fbmEdge = texture(uNoiseTex, domeUV * 1.15 + vec2(drift * 0.8, -drift * 0.5)).b;
          float p1 = cloudLobe(d, vec3( 0.12, 0.24, -0.96), vec2(0.12, 0.055));
          float p2 = cloudLobe(d, vec3( 0.20, 0.26, -0.94), vec2(0.14, 0.065));
          float p3 = cloudLobe(d, vec3( 0.35, 0.25, -0.90), vec2(0.15, 0.058));
          float p4 = cloudLobe(d, vec3( 0.46, 0.23, -0.85), vec2(0.13, 0.048));
          float p5 = cloudLobe(d, vec3(-0.36, 0.21, -0.91), vec2(0.15, 0.032)) * 0.55;

          float cluster = max(max(max(p1, p2), max(p3, p4)), p5);
          // FBM noise strongly modulates the envelope so silhouettes are 100% ragged & organic!
          float noiseCarve = puff * 0.72 + fbmEdge * 0.28;
          float eroded = cluster * (0.35 + 1.35 * noiseCarve) - 0.34;
          float density = smoothstep(0.04, 0.34, eroded) * smoothstep(0.04, 0.11, d.y);

          if (density > 0.004) {
            vec2 sunStep = normalize(sunDir.xz) * 0.042;
            float puffSun = cloudFbm(uv1 + vec2(wA, wB) * 0.22 + sunStep) * 0.65
                          + texture(uNoiseTex, uv2 + sunStep * 1.4).b * 0.35;
            float billowLit = clamp((puff - puffSun) * 3.8 + 0.52, 0.0, 1.0);
            float vertLit = smoothstep(0.08, 0.28, d.y);
            float lit = clamp(billowLit * 0.60 + vertLit * 0.30 + pow(sunDot, 2.0) * 0.28, 0.0, 1.0);

            // Warm dusty mauve-rose undersides -> coral-peach body -> luminous apricot-gold sun rims
            vec3 cShadow = vec3(0.26, 0.19, 0.30);
            vec3 cMidCol = vec3(0.76, 0.38, 0.34);
            vec3 cRim    = vec3(1.26, 0.74, 0.46);

            vec3 cloudCol = mix(cShadow, cMidCol, smoothstep(0.10, 0.55, lit));
            cloudCol = mix(cloudCol, cRim, smoothstep(0.48, 0.92, lit));
            cloudCol += vec3(0.24, 0.14, 0.07) * pow(sunDot, 3.5) * (1.0 - density * 0.4);

            float hFade = smoothstep(0.035, 0.12, d.y);
            sky = mix(sky, cloudCol, density * 0.84 * hFade);
          }
        }

        if (d.y < 0.0) {
          sky = mix(hazeTint, vec3(0.16, 0.22, 0.25), smoothstep(0.0, -0.22, d.y));
        }

        fragColor = vec4(sky, 1.0);
      }
    `,
  });

  const skyMesh = new THREE.Mesh(skyGeo, skyMat);
  skyMesh.name = 'BeachSkyDome';
  skyMesh.renderOrder = 100;
  skyMesh.matrixAutoUpdate = false;
  skyMesh.updateMatrix();
  group.add(skyMesh);

  // =========================================================================
  // 2. DISTANT COASTAL HEADLAND / MESA SILHOUETTE (true linear HDR haze)
  // =========================================================================
  const headlandGeo = createHeadlandGeometry();
  const headlandMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      uTime: sharedTime,
      uSunDir: sharedSunDir,
    },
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
        float slopeFacet = smoothstep(0.10, 0.78, ndl);

        // True linear HDR dusty mauve-slate shadow & warm coastal taupe cliff
        vec3 shadowCol = vec3(0.14, 0.11, 0.15);
        vec3 sunlitCol = vec3(0.32, 0.22, 0.19);
        vec3 baseCol = mix(shadowCol, sunlitCol, slopeFacet * 0.72 + 0.12);

        float sunAz = smoothstep(-0.45, 0.88, dot(normalize(vec2(V.x, V.z)), normalize(vec2(sunDir.x, sunDir.z))));
        vec3 hazeCol = mix(vec3(0.68, 0.44, 0.38), vec3(1.08, 0.78, 0.48), sunAz * 0.80);

        float fogTrans = exp(-dist * 0.0074);
        float baseMist = smoothstep(-0.2, 2.2, vWorldPos.y);
        float visibility = fogTrans * (0.52 + 0.48 * baseMist);

        vec3 col = mix(hazeCol, baseCol, clamp(visibility, 0.0, 0.68));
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
  // 3. CRISP GLIDING SEABIRDS (5 gulls in upper-left-center pastel sky)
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
    aOrbit[i * 4]     = b.rx;
    aOrbit[i * 4 + 1] = b.rz;
    aOrbit[i * 4 + 2] = b.speed;
    aOrbit[i * 4 + 3] = b.bob;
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
        float flapCycle = uTime * 3.2 + aPhase * 2.3;
        float glideMask = 0.35 + 0.65 * smoothstep(-0.3, 0.5, sin(uTime * 0.55 + aPhase));
        pos.y += sin(flapCycle - wingSpan * 1.15) * 0.32 * glideMask * wingSpan;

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
        vec3 sunDir = normalize(uSunDir);
        float dist = length(vWorldPos - cameraPosition);
        // Dark crisp coastal gull silhouette against bright pastel sky
        float rim = max(dot(N, sunDir), 0.0) * 0.25;
        vec3 birdCol = vec3(0.055, 0.042, 0.058) + vec3(0.18, 0.12, 0.09) * rim;
        vec3 hazeCol = vec3(0.76, 0.56, 0.44);
        float hazeAmt = 1.0 - exp(-dist * 0.0045);
        fragColor = vec4(mix(birdCol, hazeCol, clamp(hazeAmt, 0.0, 0.35)), 1.0);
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
    dummy.rotation.set(0, 0, 0);
    dummy.updateMatrix();
    birdsMesh.setMatrixAt(i, dummy.matrix);
  }
  birdsMesh.instanceMatrix.needsUpdate = true;
  birdsMesh.matrixAutoUpdate = false;
  birdsMesh.updateMatrix();
  group.add(birdsMesh);

  function update(time) {
    sharedTime.value = time;
  }

  return { group, skyMesh, headlandMesh, birdsMesh, update };
}
