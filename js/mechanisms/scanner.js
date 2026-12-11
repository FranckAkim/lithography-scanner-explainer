/* =========================================================================
   Mechanism: dual-stage ArF immersion step-and-scan lithography scanner, 4:1 reduction.
   Driver variable theta = field cycle degrees. One cycle = 360 = one exposure field:
     run-up (stages accelerate in sync) -> expose (constant speed, laser on) -> step
     (brake + sideways hop to the next field; after the last field, the two stages swap).
   theta is unbounded: field k = floor(theta / 360), wafer w = floor(k / NF). Scan direction
   flips every field (serpentine). While stage e exposes wafer w, stage m measures wafer w+1
   on the measure side: six alignment marks, then a level-sensor sweep that builds a height
   map. During exposure the focus follows that height map.
   Timing: fixed 15 ms run-up and 45 ms step, exposure = scan length / scan speed, and the
   scan speed comes from laser power at a fixed dose, so bounds() moves with it. The last
   field's step also holds the stage swap, which really takes about a second: it is sped up.
   The 4:1 ratio and the 180 degree image flip are exact; fields are drawn 1.4x real size.
   ========================================================================= */
import { HUES, mod, smooth, D2R } from '../kit.js';

// ---------- real numbers (mm, s) ----------
const FIELD_MM = 33, SLIT_MM = 8;                 // field length and slit height along the scan
const SCAN_MM = FIELD_MM + SLIT_MM;               // the slit must clear the whole field
const T_RAMP = 0.015, T_STEP = 0.045;             // run-up and brake + hop, seconds
const DOSE = 30;                                  // mJ/cm2 the resist needs
const REAL_FIELDS = 96, T_SWAP = 1.5;             // per 300 mm wafer, counting edge fields; swap seconds
const powerOf = (x) => 40 + 80 * x;               // laser power, W
const speedFor = (p) => Math.min(800, 500 * p / 60);   // mm/s: same dose, so speed scales with power; stage tops out at 800
const tExpose = (v) => SCAN_MM / Math.max(50, v);
const fieldTime = (v) => T_RAMP + tExpose(v) + T_STEP;
const wph = (v) => 3600 / (REAL_FIELDS * fieldTime(v) + T_SWAP);

// ---------- scene geometry (1 unit = 100 mm at the wafer, fields 1.4x) ----------
const WAFER_R = 1.5;
const LF = 0.462, WF = 0.364;                     // field: scan length (x) and width (z), 1.4x real
const HS = 0.112;                                 // slit height at the wafer (x)
const H = (LF + HS) / 2;                          // half the scan travel
const MAG = 4;                                    // reticle moves 4x the wafer, the other way
const Y_WAFER = 0.41, Y_RETICLE = 4.05, Y_SLIT = 4.45, Y_FOLD = 5.3;
const MX = 5.6;                                   // measure station centre (x)
const AZ = 0.55, LZ = -0.55;                      // alignment sensor and level sensor bar (z)
const LANE = 1.9;                                 // swap lanes (z) so the stages pass each other

// fields that fit whole on the wafer, in serpentine order (columns along x, rows along z)
const FIELDS = (() => {
  const out = [];
  for (let i = -6; i < 6; i++) {
    const col = [];
    for (let j = -6; j < 6; j++) {
      const x = (i + 0.5) * LF, z = (j + 0.5) * WF;
      const fits = [[-1, -1], [1, -1], [1, 1], [-1, 1]].every(([a, b]) => Math.hypot(x + a * LF / 2, z + b * WF / 2) < WAFER_R - 0.04);
      if (fits) col.push({ x, z });
    }
    if (Math.abs(i) % 2) col.reverse();
    out.push(...col);
  }
  return out;
})();
const NF = FIELDS.length;
const MARKS = [[-1.0, 0.25], [-0.15, 1.05], [0.95, 0.5], [1.0, -0.55], [0.1, -1.05], [-0.95, -0.6]];

// wafer surface height in nm (smooth bow + a few bumps); the level sensor measures it
const heightNm = (x, z) => 38 * Math.sin(1.6 * x + 0.5) * Math.cos(1.2 * z - 0.3) + 22 * (x * x + z * z) / 2.25 - 12;

// phase bounds: the last field of each wafer squeezes run-up + expose to make room for the swap
const lastField = (theta) => mod(Math.floor(theta / 360), NF) === NF - 1;
function boundsFor(v, theta = 0) {
  const T = fieldTime(v);
  const b1 = 360 * T_RAMP / T, b2 = 360 * (T_RAMP + tExpose(v)) / T;
  return lastField(theta) ? [0, b1 * 0.5, b2 * 0.5] : [0, b1, b2];
}
const rateOf = (s) => s.rate ?? 500;
const boundsAt = (s) => boundsFor(rateOf(s), s.theta);

// scan coordinate of the slit across the field, -1..1 while exposing, with run-up and overtravel
function scanRel(phi, b) {
  const [, b1, b2] = b, a = b1 / (b2 - b1);
  if (phi < b1) { const t = phi / b1; return -(1 + a) + a * t * t; }
  if (phi < b2) return -1 + 2 * (phi - b1) / (b2 - b1);
  const t = Math.min(1, (phi - b2) / b1);
  return 1 + a * (2 * t - t * t);
}
function speedFrac(phi, b) {                      // wafer stage scan speed / set speed
  const [, b1, b2] = b;
  if (phi < b1) return phi / b1;
  if (phi < b2) return 1;
  return Math.max(0, 1 - (phi - b2) / b1);
}
const fieldIndex = (theta) => Math.floor(theta / 360);
const dirOf = (k) => (mod(k, 2) === 0 ? 1 : -1);

// expose-side stage position at theta (x, z), and the slit position in the field frame
function exposeAt(theta, v) {
  const b = boundsFor(v, theta);
  const phi = mod(theta, 360), k = fieldIndex(theta), kw = mod(k, NF), d = dirOf(k);
  const f0 = FIELDS[kw], f1 = FIELDS[mod(kw + 1, NF)];
  const scan = d * scanRel(phi, b) * H;
  const hop = kw === NF - 1 ? 0 : smooth(b[2], 360, phi);
  const cx = f0.x + (f1.x - f0.x) * hop, cz = f0.z + (f1.z - f0.z) * hop;
  return { x: -cx - scan, z: -cz, scan, b, phi, kw, d, f0 };
}

// measure-side job for wafer progress p (0..1): park, align 6 marks, level sweep, park
const A0 = 0.03, A_SEG = 0.05, L0 = 0.36, L1 = 0.40, L2 = 0.75, L3 = 0.8;
const markPos = (i) => ({ x: MX - MARKS[i][0], z: AZ - MARKS[i][1] });
function measureAt(p) {
  const park = { x: MX, z: 0 };
  if (p < A0) return { ...park, task: 'loading wafer', marks: 0, sweep: -1 };
  if (p < A0 + 6 * A_SEG) {
    const i = Math.floor((p - A0) / A_SEG), s0 = A0 + i * A_SEG;
    const from = i === 0 ? park : markPos(i - 1), to = markPos(i), u = smooth(s0, s0 + 0.03, p);
    return { x: from.x + (to.x - from.x) * u, z: from.z + (to.z - from.z) * u, task: `aligning, mark ${i + 1}/6`,
      marks: i + (p >= s0 + 0.042 ? 1 : 0), sweep: -1, reading: p >= s0 + 0.03 };
  }
  const startZ = LZ + WAFER_R + 0.05, endZ = LZ - WAFER_R - 0.05;
  if (p < L1) { const from = markPos(5), u = smooth(L0 - 0.01, L1, p); return { x: from.x + (MX - from.x) * u, z: from.z + (startZ - from.z) * u, task: 'aligned', marks: 6, sweep: -1 }; }
  if (p < L2) { const u = (p - L1) / (L2 - L1); return { x: MX, z: startZ + (endZ - startZ) * u, task: 'mapping height', marks: 6, sweep: u }; }
  const u = smooth(L2, L3, p);
  return { x: MX, z: endZ * (1 - u), task: 'ready', marks: 6, sweep: 1 };
}

const C = { ramp: HUES.ochre, expose: HUES.blue, step: HUES.grey };

export default {
  id: 'scanner',
  meta: {
    pageTitle: 'How a Lithography Scanner Works',
    fig: 'Fig. 03',
    caption: 'Dual-stage ArF immersion · step-and-scan · 4:1 reduction',
    title: 'How a <em>lithography scanner</em> prints a chip',
    lede: 'A laser, a glass plate with the circuit drawn on it, and a lens that shrinks it four times. While one wafer is printed, a second stage measures the next, so the lens never waits.',
    titleBlock: { title: 'Step-and-scan scanner', dwg: 'LTH-SC-003', credit: 'F. Nangomoko', creditUrl: 'https://github.com/FranckAkim' },
    alt: 'Interactive 3D cutaway of a dual-stage step-and-scan lithography scanner exposing one wafer while measuring the next',
    layout: 'sheet',
  },
  cycle: 360,
  start: 20,
  phases: [
    { name: 'Run-up', nick: 'sync', list: 'Sync', short: 'RUN-UP', key: 'Speeding up', color: C.ramp,
      text: 'Both stages launch at once in opposite directions: the wafer one way, the reticle the other at four times the speed, because the lens shrinks everything by four. They must be locked together to within a few nanometres before the field reaches the slit, so they get a short run-up first.' },
    { name: 'Expose', nick: 'print', list: 'Expose', short: 'EXPOSE', key: 'Light on', color: C.expose,
      text: 'The laser fires thousands of 193 nm pulses a second. Light through the slit picks up the circuit from the reticle, and the lens prints it four times smaller and upside down onto the resist, through a thin film of water. The stage rides up and down by a few nanometres, following the height map, to keep the resist in focus.' },
    { name: 'Step', nick: 'hop', list: 'Step', short: 'STEP', key: 'Moving', color: C.step,
      text: 'The laser stops, both stages brake, and the wafer hops sideways to the next field, ready to scan back the other way. After the last field the two wafer stages swap places: the printed wafer leaves to be developed and the measured one slides under the lens. The swap is sped up here.' },
  ],
  bounds: (s) => boundsAt(s),
  instances: { count: 1, label: 'Field', short: 'Field', offset: [0] },
  driver: {
    inputLabel: 'Laser power',
    inputHint: `The resist needs ${DOSE} mJ/cm². More power lets the stages scan faster.`,
    input: 0.25,
    target: (x) => speedFor(powerOf(x)),          // wafer stage scan speed, mm/s
    inputFormat: (x) => `${Math.round(powerOf(x))} W`,
    inertia: 3,
    degPerSec: (v) => 360 / fieldTime(v),
  },
  speeds: [200, 60, 20],
  speed: 60,
  gauge: { max: 1000, red: 800, minor: 50, major: 200, label: 'WAFER STAGE · MM/S', unit: 'mm/s',
    value: (s) => rateOf(s) * speedFrac(s.phi[0], boundsAt(s)), readout: (v) => Math.round(v) },
  plot: { label: 'Wafer stage speed over one field', x: (phi) => phi / 360,
    y: (phi, s) => rateOf(s) * speedFrac(phi, boundsAt(s)),
    yUnit: 'mm/s', xTicks: ['start', 'time', 'next field'], yMin: 400 },
  chart: {
    label: 'Field chart',
    note: `Only the blue band puts light on the wafer. Turn the laser down and it stretches: the stages must slow so every spot still gets ${DOSE} mJ/cm². Fields are drawn 1.4x real size, so ${NF} whole ones fit instead of about 60.`,
    markers: [],
  },
  layers: [{ key: 'housing', label: 'Housings', on: true }, { key: 'light', label: 'Light', on: true }],
  view: { target: [2.5, 2.1, 0], dir: [3.4, 2.1, 5.4], radius: 4.7, radiusFigure: 4.3, radiusCompact: 5.3, minDist: 5, maxDist: 45,
    box: [[-2.9, -0.1, -2.2], [8.0, 5.7, 2.2]] },
  compactCallouts: [1, 4, 6, 9, 11, 12],

  build(kit, { state }) {
    const { THREE, part, ghost, M, stream, scene, INK, renderer } = kit;
    renderer.localClippingEnabled = true;
    const root = new THREE.Group();
    scene.add(root);
    const housing = new THREE.Group();
    root.add(housing);
    const light = new THREE.Group();
    root.add(light);

    // lens element: biconvex, radius r, centre thickness t
    const lensGeo = (r, t) => {
      const pts = [];
      for (let k = 0; k <= 8; k++) { const u = k / 8; pts.push(new THREE.Vector2(r * u, -t / 2 * (1 - u * u) - 0.012)); }
      for (let k = 8; k >= 0; k--) { const u = k / 8; pts.push(new THREE.Vector2(r * u, t / 2 * (1 - u * u) + 0.012)); }
      return new THREE.LatheGeometry(pts, 40);
    };
    const segs = (pts, mat) => new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts), mat);

    /* ---------- base frame (thin) ---------- */
    const base = part(new THREE.BoxGeometry(10.6, 0.1, 4.4), M.valve);
    base.position.set(2.6, -0.05, 0);
    root.add(base);

    /* ---------- reticle pattern (shared by the reticle and the printed fields) ---------- */
    const PX = MAG * LF, PZ = MAG * WF, pat = [];
    pat.push([-PX / 2, -PZ / 2, PX / 2, -PZ / 2], [PX / 2, -PZ / 2, PX / 2, PZ / 2], [PX / 2, PZ / 2, -PX / 2, PZ / 2], [-PX / 2, PZ / 2, -PX / 2, -PZ / 2]);
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let k = 0; k < 46; k++) {
      const x = (rnd() - 0.5) * PX * 0.9, z = (rnd() - 0.5) * PZ * 0.9, len = 0.12 + rnd() * 0.45;
      if (k % 2) pat.push([x, z, Math.min(PX / 2 - 0.04, x + len), z]);
      else pat.push([x, z, x, Math.min(PZ / 2 - 0.04, z + len * 0.8)]);
    }
    // a big red "F" shows which way up the reticle is, so the flip on the wafer is visible
    pat.push([-0.7, -0.45, -0.7, 0.45], [-0.7, 0.45, -0.25, 0.45], [-0.7, 0.02, -0.38, 0.02]);
    const N_F = 3;
    const toPts = (list, map, y) => list.flatMap(([x0, z0, x1, z1]) => [new THREE.Vector3(...map(x0, z0, y)), new THREE.Vector3(...map(x1, z1, y))]);
    const onReticle = (x, z, y) => [x, y, z];
    const onWafer = (x, z, y) => [-x / MAG, y, -z / MAG];   // 4x smaller and turned 180 degrees by the lens
    // printed pattern on the wafer: blue lines + the red F, one geometry with vertex colours
    const patGeo = new THREE.BufferGeometry().setFromPoints(toPts(pat, onWafer, 0));
    const blueC = new THREE.Color('#1d5fbf'), redC = new THREE.Color(HUES.red), cols = [];
    pat.forEach((_, i) => { const c = i >= pat.length - N_F ? redC : blueC; cols.push(c.r, c.g, c.b, c.r, c.g, c.b); });
    patGeo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));

    /* ---------- one wafer stage (two of these) ---------- */
    const tileGeo = new THREE.PlaneGeometry(LF * 0.96, WF * 0.96).rotateX(-Math.PI / 2);
    const tickPts = [];
    for (let x = -1.4; x <= 1.41; x += 0.14) for (let z = -1.4; z <= 1.41; z += 0.14) {
      if (Math.hypot(x, z) > 1.42) continue;
      const hgt = 0.03 + 0.0035 * (heightNm(x, z) + 30);
      tickPts.push(new THREE.Vector3(x, Y_WAFER + 0.004, z), new THREE.Vector3(x, Y_WAFER + hgt, z));
    }
    function makeStage() {
      const g = new THREE.Group();
      root.add(g);
      const block = part(new THREE.BoxGeometry(3.2, 0.28, 3.2), M.steel);
      block.position.y = 0.14;
      g.add(block);
      const chuck = part(new THREE.CylinderGeometry(1.58, 1.58, 0.07, 64), M.dark);
      chuck.position.y = 0.315;
      g.add(chuck);
      const wafer = part(new THREE.CylinderGeometry(WAFER_R, WAFER_R, 0.04, 72), M.ceramic);
      wafer.position.y = Y_WAFER - 0.02;
      g.add(wafer);
      const gridPts = [];
      for (const f of FIELDS) {
        const x0 = f.x - LF / 2, x1 = f.x + LF / 2, z0 = f.z - WF / 2, z1 = f.z + WF / 2, y = Y_WAFER + 0.002;
        gridPts.push(new THREE.Vector3(x0, y, z0), new THREE.Vector3(x1, y, z0), new THREE.Vector3(x1, y, z0), new THREE.Vector3(x1, y, z1),
          new THREE.Vector3(x1, y, z1), new THREE.Vector3(x0, y, z1), new THREE.Vector3(x0, y, z1), new THREE.Vector3(x0, y, z0));
      }
      g.add(segs(gridPts, new THREE.LineBasicMaterial({ color: INK, transparent: true, opacity: 0.2 })));
      // alignment marks: ink crosses, and a red ring once measured
      const markPts = [], rings = [];
      MARKS.forEach(([x, z]) => {
        const y = Y_WAFER + 0.004, s = 0.06;
        markPts.push(new THREE.Vector3(x - s, y, z), new THREE.Vector3(x + s, y, z), new THREE.Vector3(x, y, z - s), new THREE.Vector3(x, y, z + s));
        const ring = new THREE.Mesh(new THREE.RingGeometry(0.07, 0.1, 24).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: HUES.red, transparent: true, opacity: 0.9, depthWrite: false }));
        ring.position.set(x, y + 0.002, z);
        ring.renderOrder = 4;
        g.add(ring);
        rings.push(ring);
      });
      g.add(segs(markPts, new THREE.LineBasicMaterial({ color: INK, transparent: true, opacity: 0.7 })));
      // printed fields: a faint blue tile + the pattern, 4x smaller and flipped
      const doneMat = new THREE.MeshBasicMaterial({ color: C.expose, transparent: true, opacity: 0.16, depthWrite: false });
      const patMat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.88 });
      const prints = FIELDS.map((f) => {
        const p = new THREE.Group();
        p.position.set(f.x, Y_WAFER + 0.004, f.z);
        const t = new THREE.Mesh(tileGeo, doneMat); t.renderOrder = 2; p.add(t);
        p.add(new THREE.LineSegments(patGeo, patMat));
        g.add(p);
        return p;
      });
      // the field being printed now: same objects, clipped to the part the slit has passed
      const clip = [new THREE.Plane(new THREE.Vector3(1, 0, 0), 0), new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0)];
      const nowTileMat = new THREE.MeshBasicMaterial({ color: C.expose, transparent: true, opacity: 0.32, depthWrite: false, clippingPlanes: clip });
      const nowPatMat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.95, clippingPlanes: clip });
      const now = new THREE.Group();
      const nt = new THREE.Mesh(tileGeo, nowTileMat); nt.renderOrder = 2;
      now.add(nt, new THREE.LineSegments(patGeo, nowPatMat));
      g.add(now);
      // height map from the level sensor: ink ticks, height exaggerated, revealed by the sweep
      const mapClip = [new THREE.Plane(new THREE.Vector3(0, 0, -1), LZ)];
      const mapMat = new THREE.LineBasicMaterial({ color: INK, transparent: true, opacity: 0.55 });
      const map = segs(tickPts, mapMat);
      g.add(map);
      return { g, rings, prints, now, clip, map, mapMat, mapClip };
    }
    const stages = [makeStage(), makeStage()];

    /* ---------- immersion water + hood (fixed under the lens) ---------- */
    const waterMat = new THREE.MeshBasicMaterial({ color: C.expose, transparent: true, opacity: 0.22, depthWrite: false });
    const water = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.34, 0.06, 40), waterMat);
    water.position.y = Y_WAFER + 0.032;
    water.renderOrder = 3;
    root.add(water);
    const hood = part(new THREE.TorusGeometry(0.42, 0.06, 12, 48).rotateX(Math.PI / 2), M.dark);
    hood.position.y = 0.53;
    root.add(hood);

    /* ---------- projection lens ---------- */
    const lensProfile = [[0.28, 0.47], [0.45, 0.62], [0.82, 1.0], [0.88, 1.6], [0.88, 2.9], [0.76, 3.45], [0.7, 3.75]]
      .map(([r, y]) => new THREE.Vector2(r, y));
    housing.add(ghost(new THREE.LatheGeometry(lensProfile, 48)));
    const topRing = part(new THREE.CylinderGeometry(0.78, 0.78, 0.1, 48), M.steel);
    topRing.position.y = 3.78;
    root.add(topRing);
    [[0.6, 0.24, 0.08], [0.95, 0.5, 0.12], [1.4, 0.7, 0.16], [1.95, 0.76, 0.14], [2.5, 0.76, 0.14], [3.0, 0.7, 0.12], [3.45, 0.62, 0.1]]
      .forEach(([y, r, t]) => { const l = part(lensGeo(r, t), M.glass, { outline: false }); l.position.y = y; root.add(l); });

    /* ---------- reticle stage (moves along x), rails, reticle ---------- */
    [-1.3, 1.3].forEach((z) => {
      const rail = part(new THREE.BoxGeometry(5.4, 0.08, 0.14), M.steel);
      rail.position.set(0, Y_RETICLE - 0.14, z);
      root.add(rail);
    });
    const rstage = new THREE.Group();
    rstage.position.y = Y_RETICLE;
    root.add(rstage);
    const FX = 2.7, FZ = 2.36, BAR = 0.2;
    [[0, FZ / 2 - BAR / 2, FX, BAR], [0, -FZ / 2 + BAR / 2, FX, BAR], [FX / 2 - BAR / 2, 0, BAR, FZ], [-FX / 2 + BAR / 2, 0, BAR, FZ]]
      .forEach(([x, z, w, d]) => { const b = part(new THREE.BoxGeometry(w, 0.14, d), M.steel); b.position.set(x, 0, z); rstage.add(b); });
    const reticle = part(new THREE.BoxGeometry(2.34, 0.05, 1.98), M.glass, { outline: false });
    reticle.position.y = 0.04;
    rstage.add(reticle);
    rstage.add(segs(toPts(pat.slice(0, -N_F), onReticle, 0.068), new THREE.LineBasicMaterial({ color: INK, transparent: true, opacity: 0.55 })));
    rstage.add(segs(toPts(pat.slice(-N_F), onReticle, 0.068), new THREE.LineBasicMaterial({ color: HUES.red, transparent: true, opacity: 0.9 })));

    /* ---------- slit blades ---------- */
    const SLIT_R = MAG * HS;                       // slit width at the reticle
    [-1, 1].forEach((sgn) => {
      const blade = part(new THREE.BoxGeometry(0.8, 0.03, 1.9), M.dark);
      blade.position.set(sgn * (SLIT_R / 2 + 0.4), Y_SLIT, 0);
      root.add(blade);
    });

    /* ---------- illuminator + laser ---------- */
    const illum = ghost(new THREE.BoxGeometry(2.0, 1.1, 2.1));
    illum.position.set(0, 5.15, 0);
    housing.add(illum);
    const fold = part(new THREE.BoxGeometry(0.75, 0.04, 0.9), M.alloy);
    fold.position.set(0, Y_FOLD, 0);
    fold.rotation.z = -Math.PI / 4;
    root.add(fold);
    const cond = part(lensGeo(0.62, 0.12), M.glass, { outline: false });
    cond.position.set(0, 4.82, 0);
    root.add(cond);
    const laser = part(new THREE.BoxGeometry(1.2, 0.8, 1.0), M.steel);
    laser.position.set(-2.25, Y_FOLD, 0);
    root.add(laser);
    const port = part(new THREE.BoxGeometry(0.2, 0.3, 0.42), M.dark);
    port.position.set(-1.58, Y_FOLD, 0);
    root.add(port);

    /* ---------- measure station: metrology frame, alignment sensor, level sensor ---------- */
    const frame = ghost(new THREE.BoxGeometry(3.4, 0.12, 2.6));
    frame.position.set(MX, 1.95, 0);
    housing.add(frame);
    const align = part(new THREE.CylinderGeometry(0.16, 0.11, 1.3, 28), M.steel);
    align.position.set(MX, 1.27, AZ);
    root.add(align);
    const alignTip = part(new THREE.CylinderGeometry(0.11, 0.07, 0.1, 24), M.dark);
    alignTip.position.set(MX, 0.58, AZ);
    root.add(alignTip);
    const lvl = part(new THREE.BoxGeometry(3.3, 0.1, 0.16), M.steel);
    lvl.position.set(MX, 0.72, LZ);
    root.add(lvl);
    [-1, 1].forEach((sgn) => {
      const head = part(new THREE.BoxGeometry(0.26, 0.5, 0.26), M.dark);
      head.position.set(MX + sgn * 1.75, 0.95, LZ);
      root.add(head);
      const post = part(new THREE.BoxGeometry(0.1, 0.8, 0.1), M.steel);
      post.position.set(MX + sgn * 1.75, 1.5, LZ);
      root.add(post);
    });
    // sensor light: alignment spot and level-sensor sheet, only while they measure
    const senseMat = new THREE.MeshBasicMaterial({ color: HUES.red, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide });
    const alignBeam = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.06, 0.12, 16, 1, true), senseMat);
    alignBeam.position.set(MX, Y_WAFER + 0.08, AZ);
    alignBeam.renderOrder = 5;
    root.add(alignBeam);
    const lvlMat = new THREE.MeshBasicMaterial({ color: INK, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide });
    const lvlSheet = new THREE.Mesh(new THREE.PlaneGeometry(3.0, 0.28), lvlMat);
    lvlSheet.position.set(MX, Y_WAFER + 0.16, LZ);
    lvlSheet.renderOrder = 5;
    root.add(lvlSheet);

    /* ---------- light: beam volumes + photon dots ---------- */
    const beamMat = new THREE.MeshBasicMaterial({ color: C.expose, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide });
    const addBeam = (geo, x, y, z) => { const m = new THREE.Mesh(geo, beamMat); m.position.set(x, y, z); m.renderOrder = 4; light.add(m); return m; };
    addBeam(new THREE.BoxGeometry(1.5, 0.22, 0.5), -0.75, Y_FOLD, 0);
    addBeam(new THREE.BoxGeometry(SLIT_R, Y_FOLD - Y_SLIT, MAG * WF), 0, (Y_FOLD + Y_SLIT) / 2, 0);
    addBeam(new THREE.BoxGeometry(SLIT_R, Y_SLIT - Y_RETICLE, MAG * WF), 0, (Y_SLIT + Y_RETICLE) / 2, 0);
    const wedge = new THREE.CylinderGeometry(0.5 * Math.SQRT2, 0.5 * Math.SQRT2 / MAG, Y_RETICLE - Y_WAFER, 4, 1, true).rotateY(Math.PI / 4);
    const cone = addBeam(wedge, 0, (Y_RETICLE + Y_WAFER) / 2, 0);
    cone.scale.set(SLIT_R, 1, MAG * WF);
    const spotMat = new THREE.MeshBasicMaterial({ color: C.expose, transparent: true, opacity: 0, depthWrite: false });
    const spot = new THREE.Mesh(new THREE.PlaneGeometry(HS, WF).rotateX(-Math.PI / 2), spotMat);
    spot.position.y = Y_WAFER + 0.007;
    spot.renderOrder = 5;
    light.add(spot);
    const photons = stream([new THREE.Vector3(-1.6, Y_FOLD, 0), new THREE.Vector3(-0.15, Y_FOLD, 0), new THREE.Vector3(0, Y_FOLD - 0.15, 0),
      new THREE.Vector3(0, Y_SLIT, 0), new THREE.Vector3(0, Y_RETICLE, 0), new THREE.Vector3(0, 2.2, 0), new THREE.Vector3(0, Y_WAFER + 0.02, 0)],
      new THREE.Color(C.expose), { parent: light, count: 40, size: 6 });

    /* ---------- pose ---------- */
    let lastTheta = state.theta;
    const who = (theta) => { const w = Math.floor(fieldIndex(theta) / NF); return { w, e: mod(w, 2), m: 1 - mod(w, 2) }; };
    function pose(theta, dt, s) {
      const dTheta = theta - lastTheta;
      lastTheta = theta;
      const v = rateOf(s);
      const X = exposeAt(theta, v), { b, phi, kw, d, f0, scan } = X;
      const { e, m } = who(theta);
      const E = stages[e], Mst = stages[m];
      const p = (kw + phi / 360) / NF;
      const meas = measureAt(p);

      // focus: the expose stage follows the measured height under the slit (drawn 4000x)
      const focusNm = heightNm(f0.x + scan, f0.z);
      let ex = X.x, ez = X.z, mx = meas.x, mz = meas.z;
      const swapping = kw === NF - 1 && phi >= b[2];
      if (swapping) {
        const u = smooth(b[2] + b[1] * 0.6, 360, phi), arc = Math.sin(Math.PI * u);
        const next = exposeAt((fieldIndex(theta) + 1) * 360, v);
        ex = X.x + (MX - X.x) * u; ez = X.z * (1 - u) - LANE * arc;
        mx = MX + (next.x - MX) * u; mz = next.z * u + LANE * arc;
      }
      E.g.position.set(ex, swapping ? 0 : focusNm * 0.0004, ez);
      Mst.g.position.set(mx, 0, mz);
      rstage.position.x = MAG * scan;              // reticle: 4x as far, the other way

      // printed fields on the expose stage; nothing printed on the measure stage
      E.prints.forEach((pr, i) => { pr.visible = i < kw; });
      Mst.prints.forEach((pr) => { pr.visible = false; });
      Mst.now.visible = false;
      const lead = scan + d * HS / 2;
      const a0 = d > 0 ? -LF / 2 : Math.max(-LF / 2, lead), a1 = d > 0 ? Math.min(LF / 2, lead) : LF / 2;
      E.now.visible = a1 - a0 > 0.002;
      E.now.position.set(f0.x, Y_WAFER + 0.005, f0.z);
      const wx = ex + f0.x;                        // world x of the current field centre
      E.clip[0].constant = -(wx + a0); E.clip[1].constant = wx + a1;

      // measure side: alignment rings and the height map reveal
      Mst.rings.forEach((r, i) => { r.visible = i < (swapping ? 6 : meas.marks); });
      E.rings.forEach((r) => { r.visible = false; });
      E.map.visible = false;
      const sweep = swapping ? 1 : meas.sweep;
      Mst.map.visible = sweep >= 0;
      Mst.mapMat.clippingPlanes = sweep >= 0 && sweep < 1 ? Mst.mapClip : [];
      Mst.mapMat.needsUpdate = true;
      senseMat.opacity = !swapping && meas.reading ? 0.6 : 0;
      lvlMat.opacity = !swapping && sweep >= 0 && sweep < 1 ? 0.12 : 0;

      // light only while exposing; it flickers to show the pulses (one flicker stands for many)
      const on = phi >= b[1] && phi < b[2];
      const pulse = 0.5 + 0.5 * Math.cos(theta * D2R * 90);
      beamMat.opacity = on ? 0.1 + 0.12 * pulse * pulse : 0;
      spotMat.opacity = on ? 0.45 + 0.4 * pulse : 0;
      photons.mat.opacity = on ? 0.9 : 0;
      const step = Math.abs(dTheta) < 180 ? Math.max(0, dTheta) : 0;
      if (on) photons.advance(step * 0.004);
      waterMat.opacity = on ? 0.34 : 0.2;
    }

    const stageOf = (side) => () => stages[who(state.theta)[side]];
    const expStage = stageOf('e'), meaStage = stageOf('m');
    return {
      root,
      pose,
      setLayer(key, on) {
        if (key === 'housing') housing.visible = on;
        if (key === 'light') light.visible = on;
      },
      callouts: [
        { n: 1, name: 'ArF excimer laser', at: (v) => v.set(-2.6, Y_FOLD + 0.4, 0.2) },
        { n: 2, name: 'Illuminator', at: (v) => v.set(0.9, 5.6, 0.6) },
        { n: 3, name: 'Slit blades', at: (v) => v.set(0.9, Y_SLIT + 0.015, 0.6) },
        { n: 4, name: 'Reticle (mask)', at: (v) => rstage.localToWorld(v.set(-0.55, 0.07, 0.9)) },
        { n: 5, name: 'Reticle stage', at: (v) => rstage.localToWorld(v.set(-FX / 2 + 0.1, 0.07, FZ / 2 - 0.1)) },
        { n: 6, name: 'Projection lens (4:1)', at: (v) => v.set(0.86, 2.2, 0.3) },
        { n: 7, name: 'Immersion water', at: (v) => v.set(0.3, Y_WAFER + 0.05, 0.12) },
        { n: 8, name: 'Wafer + resist', at: (v) => expStage().g.localToWorld(v.set(-0.9, Y_WAFER, 1.05)) },
        { n: 9, name: 'Printed fields', at: (v) => { const i = Math.max(0, mod(fieldIndex(state.theta), NF) - 1); return expStage().g.localToWorld(v.set(FIELDS[i].x, Y_WAFER, FIELDS[i].z)); } },
        { n: 10, name: 'Wafer stage, exposing', at: (v) => expStage().g.localToWorld(v.set(-1.2, 0.2, 1.6)) },
        { n: 11, name: 'Alignment sensor', at: (v) => v.set(MX + 0.16, 1.4, AZ) },
        { n: 12, name: 'Level sensor', at: (v) => v.set(MX + 1.75, 1.1, LZ + 0.13) },
        { n: 13, name: 'Height map', at: (v) => meaStage().g.localToWorld(v.set(0.7, Y_WAFER + 0.08, -0.9)) },
        { n: 14, name: 'Wafer stage, measuring', at: (v) => meaStage().g.localToWorld(v.set(1.6, 0.2, 1.2)) },
      ],
      readouts: [
        { label: 'Field', value: ({ s }) => { const k = fieldIndex(s.theta); return `${mod(k, NF) + 1} of ${NF}, wafer ${Math.floor(k / NF) + 1}`; } },
        { label: 'Laser', value: ({ phase, s }) => (phase === 1 ? { text: `firing, ${Math.round(powerOf(s.input))} W`, cls: 'on' } : 'off') },
        { label: 'Focus', value: ({ s, phase }) => {
          if (phase !== 1) return 'holding';
          const X = exposeAt(s.theta, rateOf(s)), nm = Math.round(heightNm(X.f0.x + X.scan, X.f0.z));
          return { text: `${nm >= 0 ? '+' : ''}${nm} nm`, cls: 'on' };
        } },
        { label: 'Measure side', value: ({ s }) => {
          const X = exposeAt(s.theta, rateOf(s));
          if (X.kw === NF - 1 && X.phi >= X.b[2]) return { text: 'swapping stages', cls: 'hot' };
          const t = measureAt((X.kw + X.phi / 360) / NF).task;
          return t === 'ready' ? { text: 'ready', cls: 'on' } : t;
        } },
        { label: 'Throughput', value: ({ s }) => `${Math.round(wph(rateOf(s)))} wafers/h` },
      ],
    };
  },
};
