# Beach Tide Three.js

Interactive golden-hour tropical crescent beach, shoaling breaking surf, multi-layer shorefoam, and Beer-Lambert turquoise water optics built with **Three.js 0.187.0 WebGL2** (cloned & evolved from `Arctic-Sea-Threejs`), engineered with **>= 20% headroom** across GPU, CPU, and RAM on `shifatmasud/shade-device-lab` low-end phone (Samsung Galaxy M02s / Adreno 506) and laptop (Intel UHD 600) budgets.

## Features
- **Shoaling Surf & Water Optics (`src/beachOcean.js`, `src/fftOcean.js`, `src/gpgpuWater.js`)**: 4 parallel crescent-aligned shoaling wave trains + NOAA 2D FFT deep-water swell, Beer-Lambert emerald-turquoise depth attenuation over the refracted seabed, backlit sea-glass crest SSS, 3-layer FBM-warped frothy breaking whitewater & delicate lacy swash webbing, crisp scalloped swash leading lip with wet-sand contact shadow, and separate click/tap radial ripples vs. pointer drag wakes with an idle-sleep GPGPU governor.
- **Curved Beach, Mirror Wet Sand, Footprints & 3D Palms (`src/beachTerrain.js`)**: Synchronized dynamic wet-sand swash zone with Schlick Fresnel sky reflection, champagne-golden sand with micro-grain sparkle, analytical sculpted footprint trail, 3D instanced weathered coconut palms with backlit compound pinnate fronds, and a dense coastal foliage hedge with shaded magenta bougainvillea clusters.
- **Golden-Hour Atmosphere (`src/skyBeach.js`)**: Linear-HDR dawn/golden-hour sky dome with cool lavender-blue vs. warm apricot-gold contrast, FBM-eroded sunset cumulus clouds, eroded coastal headland fading into atmospheric mist, and 5 gliding animated seabirds.

## Shade Device Lab Verification (58 Visual Polish Passes)
| Metric | Galaxy M02s Phone (`412×915`) | Phone Target | Headroom | Intel UHD 600 Laptop (`1366×768`) | Laptop Target | Headroom |
| --- | --- | --- | --- | --- | --- | --- |
| Main Draw Calls | **10** | <= 150 | **93.3%** | **10** | <= 250 | **96.0%** |
| Main Triangles | **120,788** | <= 250,000 | **51.7%** | **120,788** | <= 500,000 | **75.8%** |
| Shader Programs | **23** | <= 60 | **61.7%** | **23** | <= 80 | **71.3%** |
| Canvas Pixels | **240,828** (DPR 0.80) | <= 329,600 | **26.9%** | **1,049,088** (DPR 1.0) | — | — |
| JS Heap Peak | **13.96 MB** | <= 200 MB | **93.0%** | **13.11 MB** | <= 200 MB | **93.4%** |
| Console Errors | **0** | 0 | Pass | **0** | 0 | Pass |
