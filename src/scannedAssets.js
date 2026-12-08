import * as THREE from 'three';
import { SCANNED_TEX_SAND } from './scannedTexSand.js';
import { SCANNED_TEX_BARK } from './scannedTexBark.js';
import { SCANNED_TEX_FOLIAGE } from './scannedTexFoliage.js';
import { SCANNED_MESH_ZLIB_B64 } from './scannedMeshes.js';

// =========================================================================
// REAL CC0 POLY HAVEN 3D SCANNED GREENERY & PBR TEXTURE SCANS
// Sources (100% CC0 Poly Haven):
//  - fern_02 (real scanned 3D tropical fern mesh + diff/nor PBR scan)
//  - shrub_03 (real scanned 3D coastal shrub mesh + diff/nor PBR scan)
//  - coast_sand_02 (real scanned coastal beach sand diff/nor PBR scan)
//  - bark_brown_01 (real scanned tree bark diff/nor PBR scan)
// =========================================================================

export const SCANNED_TEX_URIS = {
  ...SCANNED_TEX_SAND,
  ...SCANNED_TEX_BARK,
  ...SCANNED_TEX_FOLIAGE,
};

const _loader = new THREE.TextureLoader();
function loadScanTex(uri, isColor) {
  const t = _loader.load(uri);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  t.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  return t;
}

export const SCANNED_PBR = {
  sandDiff:  loadScanTex(SCANNED_TEX_URIS.sandDiff, true),
  sandNor:   loadScanTex(SCANNED_TEX_URIS.sandNor, false),
  barkDiff:  loadScanTex(SCANNED_TEX_URIS.barkDiff, true),
  barkNor:   loadScanTex(SCANNED_TEX_URIS.barkNor, false),
  shrubDiff: loadScanTex(SCANNED_TEX_URIS.shrubDiff, true),
  shrubNor:  loadScanTex(SCANNED_TEX_URIS.shrubNor, false),
  fernDiff:  loadScanTex(SCANNED_TEX_URIS.fernDiff, true),
  fernNor:   loadScanTex(SCANNED_TEX_URIS.fernNor, false),
};

// Synchronous tiny zlib/deflate decoder using browser DecompressionStream (async)
async function inflateBase64(b64) {
  const binStr = atob(b64);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const buf = await new Response(ds.readable).arrayBuffer();
  return new DataView(buf);
}

export async function loadScannedGeometry(key) {
  const dv = await inflateBase64(SCANNED_MESH_ZLIB_B64[key]);
  let off = 0;
  const nverts = dv.getUint32(off, true); off += 4;
  const nidx   = dv.getUint32(off, true); off += 4;

  const pos = new Float32Array(nverts * 3);
  for (let i = 0; i < nverts * 3; i++) { pos[i] = dv.getInt16(off, true) / 2000.0; off += 2; }
  const nrm = new Float32Array(nverts * 3);
  for (let i = 0; i < nverts * 3; i++) { nrm[i] = dv.getInt8(off) / 127.0; off += 1; }
  const uv = new Float32Array(nverts * 2);
  for (let i = 0; i < nverts * 2; i++) { uv[i] = dv.getUint16(off, true) / 65535.0; off += 2; }
  const idx = new Uint16Array(nidx);
  for (let i = 0; i < nidx; i++) { idx[i] = dv.getUint16(off, true); off += 2; }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  return geo;
}
