/**
 * @file look tests — the truth and its views, the required dt, the two sinks,
 *       sync's orthonormalisation and pole, absolute input, claims, the
 *       damping lanes and the handover.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCamera, mat4Mul, coastStep } from '@nakednous/tree';
import { createHost } from '../src/index.js';
import { createCanvas, installWindow } from './dom.js';

const win = installWindow();
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} ≠ ${b}`);
const near3 = (v, e, tol) => { near(v[0], e[0], tol); near(v[1], e[1], tol); near(v[2], e[2], tol); };
const DT = 1 / 60;

// ── An independent reading of the ruling's own algebra ──────────────────────

// R = Y(ψ)X(θ)Z(ρ), row-major — derived from the three axis rotations, not
// from the implementation's quaternions.
function yxz(psi, th, rho) {
  const cp = Math.cos(psi), sp = Math.sin(psi);
  const ct = Math.cos(th), st = Math.sin(th);
  const cr = Math.cos(rho), sr = Math.sin(rho);
  return [
    [cp * cr + sp * st * sr, -cp * sr + sp * st * cr, sp * ct],
    [ct * sr, ct * cr, -st],
    [-sp * cr + cp * st * sr, sp * sr + cp * st * cr, cp * ct],
  ];
}
const col = (R, j) => [R[0][j], R[1][j], R[2][j]];
// A column-major 16-float eye matrix from a row-major 3×3.
function mat4Of(R, t) {
  const m = new Float32Array(16);
  for (let j = 0; j < 3; j++) { const c = col(R, j); m[4 * j] = c[0]; m[4 * j + 1] = c[1]; m[4 * j + 2] = c[2]; }
  m[12] = t ? t[0] : 0; m[13] = t ? t[1] : 0; m[14] = t ? t[2] : 0; m[15] = 1;
  return m;
}
const norm3 = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const gaze = (cam) => Math.hypot(cam.center[0] - cam.eye[0], cam.center[1] - cam.eye[1], cam.center[2] - cam.eye[2]);
// The forward the eye matrix carries: minus its back column.
const forwardOf = (R) => { const b = col(R, 2); return [-b[0], -b[1], -b[2]]; };

function catchErrors() {
  const list = [], real = console.error;
  console.error = (m) => list.push(String(m));
  return { list, restore() { console.error = real; } };
}

function rig(opts) {
  const canvas = createCanvas({ rect: { left: 0, top: 0, width: 400, height: 300 } });
  canvas.style = {};
  const host = createHost(canvas);
  const cam = createCamera({ eye: [0, 0, 10], center: [0, 0, 0], up: [0, 1, 0], fov: Math.PI / 2, near: 1, far: 100 });
  host.view.setCamera(cam);
  const look = host.look(cam, Object.assign({ sens: 0.01 }, opts));
  const ev = (id, x, y, more) => Object.assign({ pointerId: id, clientX: x, clientY: y }, more);
  const down = (id, x, y, more) => canvas.dispatch('pointerdown', ev(id, x, y, more));
  const move = (id, x, y, more) => canvas.dispatch('pointermove', ev(id, x, y, more));
  const up = (id, more) => canvas.dispatch('pointerup', ev(id, 0, 0, more));
  const cancel = (id) => canvas.dispatch('pointercancel', { pointerId: id });
  const tick = (dt = 0) => { const m = look.update(dt); host.pointer.flush(); return m; };
  return { canvas, host, cam, look, down, move, up, cancel, tick };
}

// ── The gesture and the two sinks ───────────────────────────────────────────

test('look: a drag turns the view — the eye, gaze distance, lens and planes hold', () => {
  const { cam, look, host, down, move, up, tick } = rig({ sens: 0.01 });
  const eye0 = [...cam.eye];
  const lens = { fov: cam.fov, near: cam.near, far: cam.far, hh: cam.halfHeight };
  down(1, 200, 150);
  assert.equal(tick(), false);                        // the press alone turns nothing
  move(1, 300, 150);                                  // +100 px → ψ = −1
  assert.equal(tick(), true);
  near(look.angles[0], -1);
  near(look.angles[1], 0);
  near(look.angles[2], 0);
  const R = yxz(-1, 0, 0);
  const f = col(R, 2).map((v) => -v);                   // the eye matrix's forward is −back
  near3(f, [(cam.center[0] - cam.eye[0]) / 10, (cam.center[1] - cam.eye[1]) / 10, (cam.center[2] - cam.eye[2]) / 10]);
  near(cam.center[0] - cam.eye[0], 10 * Math.sin(1));   // the eye looked right: the centre swings to +x
  near(cam.center[2] - cam.eye[2], -10 * Math.cos(1));
  near3(cam.eye, eye0);                                 // the eye never moves
  near(gaze(cam), 10);                                  // nor the gaze distance
  assert.equal(cam.fov, lens.fov); assert.equal(cam.near, lens.near);
  assert.equal(cam.far, lens.far); assert.equal(cam.halfHeight, lens.hh);
  move(1, 300, 200);                                    // +50 px down → θ = −0.5, looking down
  tick();
  near(look.angles[1], -0.5);
  assert.ok(cam.center[1] < cam.eye[1]);
  up(1);
  tick();
  assert.equal(look.active(), false);                    // damping 0: no tail
  host.dispose();
});

test('look: the views follow the truth after every write, are read-only, and stay canonical', () => {
  const { cam, look, host, down, move, tick } = rig({ sens: 0.01 });
  const q = look.rotation, ang = look.angles;
  near3(q, [0, 0, 0]);
  near(q[3], 1);
  assert.equal(q.length, 4);
  down(1, 100, 100); tick();
  move(1, 300, 150); tick();                            // ψ = −2, θ = −0.5
  near(ang[0], -2); near(ang[1], -0.5);
  // the rotation agrees with Y(ψ)X(θ)Z(ρ) read off the angles
  const R = yxz(ang[0], ang[1], ang[2]);
  assert.ok(q[3] >= 0);
  // the quaternion's matrix is the sink's
  const m = new Float32Array(16);
  const x = q[0], y = q[1], z = q[2], w = q[3];
  m[0] = 1 - 2 * (y * y + z * z); m[1] = 2 * (x * y + w * z); m[2] = 2 * (x * z - w * y);
  m[4] = 2 * (x * y - w * z); m[5] = 1 - 2 * (x * x + z * z); m[6] = 2 * (y * z + w * x);
  m[8] = 2 * (x * z + w * y); m[9] = 2 * (y * z - w * x); m[10] = 1 - 2 * (x * x + y * y);
  for (let j = 0; j < 3; j++) near3([m[4 * j], m[4 * j + 1], m[4 * j + 2]], col(R, j), 1e-6);
  near(Math.hypot(x, y, z, w), 1);
  // writing a view changes nothing
  const before = [...look.rotation];
  q[0] = 0.5; q[3] = -1; ang[0] = 3;
  near3(look.rotation, before);
  near(look.angles[0], -2);
  // |ψ| > π: the truth winds, the view stays canonical
  move(1, 700, 150); tick();                            // another −4 rad
  near(look.angles[0], -6);
  assert.ok(look.rotation[3] >= 0);
  const R6 = yxz(-6, look.angles[1], 0);
  const b = col(R6, 2);
  near(cam.center[0] - cam.eye[0], -10 * b[0]);
  host.dispose();
});

test('look: update(0) drains nothing and reads no clock; an invalid dt is reported once and treated as 0', () => {
  const r = rig({ sens: 0.01, damping: 0.5 });
  r.down(1, 200, 150); r.tick(0);
  r.move(1, 300, 150);                                  // an impulse, but no time passes
  const realNow = performance.now;
  let reads = 0;
  performance.now = () => { reads++; return realNow.call(performance); };
  try {
    assert.equal(r.tick(0), false);                     // dt 0: no coast travel
    near(r.look.angles[0], 0);
    assert.equal(r.look.active(), true);                // the rate is pending, not spent
  } finally { performance.now = realNow; }
  assert.equal(reads, 0);                               // the driver never reads a clock
  assert.equal(r.tick(DT), true);
  assert.ok(r.look.angles[0] < 0);                      // now it travels
  r.host.dispose();

  const e = rig({ sens: 0.01 });
  const errs = catchErrors();
  try {
    e.down(1, 100, 100); e.tick(0);
    e.move(1, 200, 100);
    assert.equal(e.look.update(), true);                // missing dt → 0; the exact step still lands
    near(e.look.angles[0], -1);
    assert.equal(e.look.update(NaN), false);
    assert.equal(e.look.update(-1), false);
    assert.equal(e.look.update('0'), false);
    assert.equal(errs.list.length, 1);                  // reported once, not per frame
    assert.ok(errs.list[0].startsWith('[host] look:'));
  } finally { errs.restore(); }
  e.host.dispose();
});

test('look: the no-roll equation holds through the drag and through the coast', () => {
  const { cam, look, host, down, move, up, tick } = rig({ sens: 0.01, damping: 0.4 });
  const H = [0, 1, 0];
  const eye0 = [...cam.eye];
  const check = () => {
    const f = norm3([cam.center[0] - cam.eye[0], cam.center[1] - cam.eye[1], cam.center[2] - cam.eye[2]]);
    const d = H[0] * f[0] + H[1] * f[1] + H[2] * f[2];
    const u = norm3([H[0] - d * f[0], H[1] - d * f[1], H[2] - d * f[2]]);
    near3(norm3(cam.up), u, 1e-9);                      // level: no roll, ever
    near(gaze(cam), 10, 1e-9);
    near3(cam.eye, eye0, 1e-12);
    assert.equal(cam.fov, Math.PI / 2); assert.equal(cam.near, 1); assert.equal(cam.far, 100);
  };
  down(1, 200, 150); tick(DT);
  for (let i = 1; i <= 6; i++) { move(1, 200 + 20 * i, 150 + 10 * i); tick(DT); check(); }   // dragging, draining
  up(1);
  let n = 0;
  while (tick(DT) && n < 4000) { check(); n++; }        // the coast
  assert.ok(n > 10, `${n} frames`);
  check();
  assert.ok(Math.abs(look.angles[0]) > 1);              // it did turn
  host.dispose();
});

test('look: the matrix sink writes E = B·R — the frame\'s translation, the look\'s rotation', () => {
  const canvas = createCanvas({ rect: { left: 0, top: 0, width: 400, height: 300 } });
  canvas.style = {};
  const host = createHost(canvas);
  const target = new Float32Array(16); target[0] = target[5] = target[10] = target[15] = 1;
  const B = mat4Of(yxz(0.3, -0.2, 0), [4, -2, 7]);
  const look = host.look(target, { sens: 0.01, frame: B });
  const ev = (x, y, more) => Object.assign({ pointerId: 1, clientX: x, clientY: y }, more);
  canvas.dispatch('pointerdown', ev(100, 100));
  look.update(0); host.pointer.flush();
  canvas.dispatch('pointermove', ev(150, 100));
  look.update(0); host.pointer.flush();
  near(look.angles[0], -0.5);
  const R = yxz(-0.5, 0, 0);
  const BR = [];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    BR[i * 3 + j] = B[i] * R[0][j] + B[4 + i] * R[1][j] + B[8 + i] * R[2][j];
  }
  for (let j = 0; j < 3; j++) near3([target[4 * j], target[4 * j + 1], target[4 * j + 2]], [BR[0 * 3 + j], BR[1 * 3 + j], BR[2 * 3 + j]]);
  near3([target[12], target[13], target[14]], [4, -2, 7]);   // E.t = B.t: no translation of its own
  near(target[15], 1);
  host.dispose();
});

test('look: home zeroes the angles through the current frame, keeping the lens and the gaze distance', () => {
  const { cam, look, host, down, move, up, tick } = rig({ sens: 0.01 });
  down(1, 200, 150); tick();
  move(1, 300, 200); tick();
  assert.ok(Math.abs(look.angles[0]) > 0.1);
  look.home();
  near3(look.angles, [0, 0, 0]);
  near3(cam.eye, [0, 0, 10]);
  near3(cam.center, [0, 0, 0]);
  near3(cam.up, [0, 1, 0]);
  near(gaze(cam), 10);
  assert.equal(cam.fov, Math.PI / 2);
  // a live gesture keeps the claim, and its next motion continues from the reset
  assert.equal(host.pointer.ownerOf(1), look);
  move(1, 310, 200); tick();
  near(look.angles[0], -0.1);
  up(1); tick();
  host.dispose();
});

// ── sync() ─────────────────────────────────────────────────────────────────

test('look: sync() reads scaled and sheared columns through the ruled Gram–Schmidt', () => {
  const canvas = createCanvas({ rect: { left: 0, top: 0, width: 400, height: 300 } });
  canvas.style = {};
  const host = createHost(canvas);
  const target = new Float32Array(16);
  // right, up (sheared), back (scaled) — no longer orthonormal
  const up0 = [0.3, 2, 0.1], back = [0, -0.4, 3], right = [1.5, 0, 0.2];
  for (let i = 0; i < 3; i++) { target[i] = right[i]; target[4 + i] = up0[i]; target[8 + i] = back[i]; }
  target[15] = 1;
  const look = host.look(target, {});
  look.sync();
  // the ruled answer, computed by hand
  const bn = norm3(back);
  const rn = norm3(cross(up0, bn));
  const un = cross(bn, rn);
  const L = [rn, un, bn];                               // local R = BᵀL, B = identity
  const m = (i, j) => L[j][i];                          // m[index] = R[i][j] column-major
  near(look.angles[1], Math.asin(Math.max(-1, Math.min(1, -m(1, 2)))));
  near(look.angles[0], Math.atan2(m(0, 2), m(2, 2)));
  near(look.angles[2], Math.atan2(m(1, 0), m(1, 1)));
  // and one update recomposes exactly that orientation
  look.update(0);
  for (let j = 0; j < 3; j++) near3([target[4 * j], target[4 * j + 1], target[4 * j + 2]], L[j], 1e-6);
  near3([target[12], target[13], target[14]], [0, 0, 0]);
  near(target[15], 1);
  host.dispose();
});

test('look: sync() reads the local rotation out of a non-identity frame', () => {
  const canvas = createCanvas({ rect: { left: 0, top: 0, width: 400, height: 300 } });
  canvas.style = {};
  const host = createHost(canvas);
  const B = mat4Of(yxz(0.6, -0.1, 0), [2, 0, -3]);
  const E = new Float32Array(16);
  mat4Mul(E, B, mat4Of(yxz(0.4, 0.2, 0), [9, 9, 9]));       // a target that B·R makes
  const look = host.look(E, { frame: B });
  look.sync();
  near(look.angles[0], 0.4);                                // Bᵀ(B·R) = R: the local angles, not the frame's
  near(look.angles[1], 0.2);
  near(look.angles[2], 0);
  look.update(0);                                            // recomposed through the frame it read
  const again = new Float32Array(16);
  mat4Mul(again, B, mat4Of(yxz(0.4, 0.2, 0)));
  for (let i = 0; i < 16; i++) near(E[i], again[i], 1e-6);
  near3([E[12], E[13], E[14]], [2, 0, -3]);                 // E.t = B.t, still
  host.dispose();
});

test('look: sync() reseeds a degenerate up from the least-aligned world axis', () => {
  const canvas = createCanvas({ rect: { left: 0, top: 0, width: 400, height: 300 } });
  canvas.style = {};
  const host = createHost(canvas);
  const target = new Float32Array(16);
  // back along +x, up parallel to it: the cross is degenerate
  target[0] = 0; target[1] = 1; target[2] = 0;
  target[4] = 0.5; target[5] = 0; target[6] = 0;
  target[8] = 2; target[9] = 0; target[10] = 0;
  target[15] = 1;
  const look = host.look(target, {});
  look.sync();
  // b̂ = +x, u₀ reseeded to +y: r̂ = y × x = −z, û = x × (−z) = +y
  near(look.angles[0], Math.PI / 2);
  near(look.angles[1], 0);
  near(look.angles[2], 0);
  look.update(0);
  near3([target[8], target[9], target[10]], [1, 0, 0]);      // the back column comes back unit
  near3([target[4], target[5], target[6]], [0, 1, 0]);
  near3([target[0], target[1], target[2]], [0, 0, -1]);
  host.dispose();
});

test('look: a degenerate or non-finite basis is reported once and leaves the angles unchanged', () => {
  const canvas = createCanvas({ rect: { left: 0, top: 0, width: 400, height: 300 } });
  canvas.style = {};
  const host = createHost(canvas);
  const target = new Float32Array(16); target[0] = target[5] = target[10] = target[15] = 1;
  const look = host.look(target, {});
  const errs = catchErrors();
  try {
    look.sync();
    look.sync();                                        // two reads of one good basis
    near(look.angles[0], 0);
    target[8] = target[9] = target[10] = 0;             // b degenerate
    look.sync();
    assert.equal(errs.list.length, 1);
    assert.ok(errs.list[0].includes('unchanged'));
    near(look.angles[0], 0);
    target[8] = 1; target[9] = 0; target[10] = NaN;     // b non-finite
    look.sync();
    assert.equal(errs.list.length, 1);                  // once, not once per call
  } finally { errs.restore(); }
  host.dispose();
});

test('look: sync() levels the roll only at the pole, and never a genuine one', () => {
  // the pole: |cos θ| < ε → ρ = 0 and ψ from atan2(−m2, m0)
  const canvas = createCanvas({ rect: { left: 0, top: 0, width: 400, height: 300 } });
  canvas.style = {};
  const host = createHost(canvas);
  const atPole = mat4Of(yxz(0.7, Math.PI / 2, 0));
  const look = host.look(atPole, { pitchMax: Math.PI / 2, pitchMin: -Math.PI / 2 });
  look.sync();
  near(look.angles[0], 0.7);
  near(look.angles[1], Math.PI / 2);
  near(look.angles[2], 0);
  look.sync();
  near(look.angles[0], 0.7);                             // deterministic: the same read twice
  near(look.angles[2], 0);
  const again = mat4Of(yxz(0.7, Math.PI / 2, 0));
  look.update(0);
  for (let i = 0; i < 12; i++) near(atPole[i], again[i], 1e-6);   // the same orientation comes back
  host.dispose();

  // a genuine roll survives sync: a camera whose up is twisted about its gaze
  const r2 = rig({ sens: 0.01 });
  r2.cam.up[0] = Math.sin(0.3); r2.cam.up[1] = Math.cos(0.3); r2.cam.up[2] = 0;
  const up0 = [...r2.cam.up];
  r2.look.sync();
  near(r2.look.angles[2], -0.3);                          // read out, not levelled
  r2.look.update(0);
  near3(r2.cam.up, up0, 1e-9);
  near3(r2.look.angles, [0, 0, -0.3]);
  r2.host.dispose();
});

// ── Absolute input ─────────────────────────────────────────────────────────

const SEAT = {
  input: 'absolute',
  rect: { x: 0, y: 0, width: 400, height: 300 },
  sens: [70 * Math.PI / 180, 40 * Math.PI / 180],
  yawMin: -70 * Math.PI / 180, yawMax: 70 * Math.PI / 180,
  pitchMin: -40 * Math.PI / 180, pitchMax: 40 * Math.PI / 180,
};

test('look: absolute — an unclaimed hover seats the view linearly; a press claims; the outside holds', () => {
  const r = rig(Object.assign({}, SEAT));
  const { look, cam, host, move, down, up, tick } = r;
  move(1, 200, 150);
  assert.equal(tick(), false);                           // dead centre: already there
  move(1, 400, 150);                                     // the right edge
  assert.equal(tick(), true);
  near(look.angles[0], -70 * Math.PI / 180);
  move(1, 0, 150);                                       // the left edge
  tick();
  near(look.angles[0], 70 * Math.PI / 180);
  move(1, 300, 150);                                     // half way: half the seat, linearly
  tick();
  near(look.angles[0], -35 * Math.PI / 180);
  move(1, 200, 300);                                     // the bottom edge
  tick();
  near(look.angles[1], -40 * Math.PI / 180);
  assert.ok(cam.center[1] < cam.eye[1]);                  // looking down
  move(1, 200, 0);                                       // the top edge
  tick();
  near(look.angles[1], 40 * Math.PI / 180);
  assert.equal(host.pointer.ownerOf(1), null);            // a hover never claims
  // a press inside claims; motion outside holds the last angles
  down(1, 200, 0);
  tick();
  assert.equal(host.pointer.ownerOf(1), look);
  move(1, 200, -200);                                     // captured, outside the rect
  tick();
  near(look.angles[1], 40 * Math.PI / 180);
  move(1, 200, 150);                                      // back inside: it follows again
  tick();
  near(look.angles[1], 0);
  up(1);
  tick();
  assert.equal(look.active(), false);                     // a release has no tail
  near3(look.angles, [0, 0, 0]);
  host.dispose();
});


test('look: absolute requires `sens` — omitted, it is reported and π/2 per half-axis is used', () => {
  const errs = catchErrors();
  const r = rig({
    input: 'absolute',
    rect: { x: 0, y: 0, width: 400, height: 300 },
    sens: undefined,
    yawMin: -Infinity, yawMax: Infinity, pitchMin: -Infinity, pitchMax: Infinity,
  });
  errs.restore();
  assert.ok(errs.list.some((m) => m.includes('absolute input requires')), errs.list.join(' | '));
  r.move(1, 400, 150);                                   // the rect's right edge
  r.tick();
  near(r.look.angles[0], -Math.PI / 2);                  // π/2 per normalized half-axis
  r.host.dispose();
});

test('look: absolute is exact — a positive damping is reported and refused', () => {
  const errs = catchErrors();
  let r;
  try { r = rig(Object.assign({ damping: 0.5 }, SEAT)); } finally { errs.restore(); }
  assert.equal(errs.list.length, 1);
  assert.ok(errs.list[0].includes('absolute input is exact'));
  assert.equal(r.look._damping, 0);
  r.move(1, 400, 150);
  r.tick(DT);
  near(r.look.angles[0], -70 * Math.PI / 180);            // there in one frame, not lagged
  r.host.dispose();
});

test('look: absolute — a moved parent with no pointer event still yields E = B·R, the same local R', () => {
  const canvas = createCanvas({ rect: { left: 0, top: 0, width: 400, height: 300 } });
  canvas.style = {};
  const host = createHost(canvas);
  const target = new Float32Array(16); target[0] = target[5] = target[10] = target[15] = 1;
  const B = mat4Of(yxz(0, 0, 0), [0, 0, 0]);
  const look = host.look(target, Object.assign({ frame: () => B }, SEAT));
  canvas.dispatch('pointermove', { pointerId: 1, clientX: 300, clientY: 150 });
  look.update(0); host.pointer.flush();
  near(look.angles[0], -35 * Math.PI / 180);
  const localOf = () => {                                 // R = BᵀE over the rotation block
    const R = [];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      let s = 0;
      for (let k = 0; k < 3; k++) s += B[i * 4 + k] * target[j * 4 + k];   // BᵀE: row i · row j
      R.push(s);
    }
    return R;
  };
  const r1 = localOf();
  // the parent moves — a translation and a rotation — with no pointer event at all
  const B2 = mat4Of(yxz(0.6, 0.2, 0), [3, 5, -9]);
  for (let i = 0; i < 16; i++) B[i] = B2[i];
  look.update(0);                                          // no dt needed for the frame sample
  near3([target[12], target[13], target[14]], [3, 5, -9]); // E.t = B.t
  const r2 = localOf();
  for (let i = 0; i < 9; i++) near(r2[i], r1[i], 1e-6);    // the same local R
  host.dispose();
});

// ── Claims ─────────────────────────────────────────────────────────────────

test('look: a failed claim, a second contact, and a seizure by another owner', () => {
  const r = rig({ sens: 0.01 });
  const { host, look, down, move, tick } = r;
  const other = { name: 'other' };
  move(9, 100, 100);                                     // the entry exists, held by someone else
  assert.equal(host.pointer.claim(9, other), true);
  down(9, 100, 100);                                     // a press its owner already holds
  tick();
  assert.equal(look._pid, null);                          // never adopted: the claim is not free
  move(9, 300, 100); tick();
  near(look.angles[0], 0);
  assert.equal(host.pointer.ownerOf(9), other);

  down(1, 200, 150); tick();
  assert.equal(host.pointer.ownerOf(1), look);
  down(2, 200, 150);                                      // a second contact while the first drives
  tick();
  assert.equal(host.pointer.ownerOf(2), null);            // no chord stealing: one id
  move(2, 300, 150); tick();
  near(look.angles[0], 0);
  move(1, 250, 150); tick();
  near(look.angles[0], -0.5);

  // the pointer is seized: the look drops its gesture and never releases the new owner
  host.pointer.release(1);
  assert.equal(host.pointer.claim(1, other), true);
  move(1, 350, 150);
  tick();
  assert.equal(host.pointer.ownerOf(1), other);
  near(look.angles[0], -0.5);                             // the seized motion never lands
  look.dispose();
  assert.equal(host.pointer.ownerOf(1), other);           // dispose did not release a replacement's claim
  host.dispose();
});

test('look: an ordinary release keeps the tail; Esc drops it', () => {
  const r = rig({ sens: 0.01, damping: 0.5 });
  r.down(1, 200, 150); r.tick(DT);
  r.move(1, 300, 150); r.tick(DT);
  r.up(1); r.tick(DT);
  assert.equal(r.look.active(), true);                    // the tail is still travelling
  let n = 0;
  const seen = [];
  while (r.tick(DT) && n < 4000) { seen.push(r.look.angles[0]); n++; }
  assert.ok(n > 10, `${n} frames`);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] < seen[i - 1]);   // monotone, one direction
  assert.equal(r.look.active(), false);
  near(r.look.angles[0], -1, 1e-3);                       // the drag's own travel, nothing beyond
  r.host.dispose();

  const p = rig({ sens: 0.01, damping: 0.5 });
  p.down(1, 200, 150); p.tick(DT);
  p.move(1, 300, 150); p.tick(DT);
  globalThis.window.dispatch('keydown', { key: 'Escape' });   // the claimed pointer: pointer.js's Esc
  assert.equal(p.tick(DT), false);
  const frozen = p.look.angles[0];
  assert.equal(p.tick(DT), false);
  near(p.look.angles[0], frozen);                          // the tail went with the cancel
  assert.equal(p.look.active(), false);
  assert.equal(p.host.pointer.ownerOf(1), null);
  p.host.dispose();

  const q = rig({ sens: 0.01, damping: 0.5 });
  q.down(1, 200, 150); q.tick(DT);
  q.move(1, 300, 150); q.tick(DT);                         // a rate is draining
  const before = q.look.angles[0];
  q.cancel(1);                                            // pointercancel
  assert.equal(q.tick(DT), false);
  near(q.look.angles[0], before);                         // the tail went with the cancel
  assert.equal(q.look.active(), false);
  q.host.dispose();
});

test('look: two lanes given the same step agree on the frame\'s travel', () => {
  const r = rig({ sens: 0.01, damping: 0.5 });
  r.down(1, 200, 150); r.tick(DT);
  r.move(1, 250, 200);                                    // Δx = Δy = 50 px: one step, two lanes
  assert.equal(r.tick(DT), true);
  near(r.look.angles[0], r.look.angles[1], 1e-12);         // ψ ≡ θ: the same lane, the same step
  // the frame's travel is the coast's own answer for that impulse — read off
  // the core, never assumed: an impulse of 0.5 rad over τ = 0.5 s is 1 rad/s.
  const step = [0, 0, 0];
  coastStep(step, [1, 1, 0], DT, 0.5);
  near(Math.abs(r.look.angles[0]), step[0], 1e-12);        // the same magnitude, both lanes
  near(Math.abs(r.look.angles[1]), step[1], 1e-12);
  r.host.dispose();
});

test('look: enable = false releases the claim and the drain; the frames EYE and SELF are refused', () => {
  const r = rig({ sens: 0.01, damping: 0.5 });
  r.down(1, 200, 150); r.tick(DT);
  r.move(1, 300, 150); r.tick(DT);
  assert.equal(r.host.pointer.ownerOf(1), r.look);
  r.look.enabled = false;
  assert.equal(r.host.pointer.ownerOf(1), null);           // released at once, not at the next frame
  assert.equal(r.look.active(), false);
  const at = r.look.angles[0];
  assert.equal(r.tick(DT), false);                         // disabled: no drain, no write
  near(r.look.angles[0], at);
  r.look.enabled = true;
  assert.equal(r.tick(DT), false);
  near(r.look.angles[0], at);                              // nothing was queued while disabled
  r.host.dispose();

  const errs = catchErrors();
  try {
    const s = rig({ frame: 'EYE' });
    assert.ok(errs.list[0].includes('EYE and SELF are not accepted'));
    near3(s.look.angles, [0, 0, 0]);
    s.host.dispose();
    const t = rig({ frame: 'SELF' });
    assert.ok(errs.list[1].includes('EYE and SELF are not accepted'));
    t.host.dispose();
  } finally { errs.restore(); }
});

// ── The handover ───────────────────────────────────────────────────────────

test('look: the handover — one enabled writer per button', () => {
  const canvas = createCanvas({ rect: { left: 0, top: 0, width: 400, height: 300 } });
  canvas.style = {};
  const host = createHost(canvas);
  const cam = createCamera({ eye: [0, 0, 10], center: [0, 0, 0], up: [0, 1, 0], fov: Math.PI / 2, near: 1, far: 100 });
  host.view.setCamera(cam);
  const look = host.look(cam, { sens: 0.01, enabled: false });
  const orbit = host.orbit(cam, { damping: 0, rotate: 0.01 });
  const ev = (id, x, y, more) => Object.assign({ pointerId: id, clientX: x, clientY: y }, more);
  const down = (id, x, y, more) => canvas.dispatch('pointerdown', ev(id, x, y, more));
  const move = (id, x, y, more) => canvas.dispatch('pointermove', ev(id, x, y, more));
  const up = (id) => canvas.dispatch('pointerup', ev(id, 0, 0));
  const tick = (dt = 0) => { const m = look.update(dt); host.pointer.flush(); return m; };
  const orbitTick = () => { const m = orbit.update(0); host.pointer.flush(); return m; };

  // the orbit's turn: it turns, the disabled look claims nothing
  down(1, 200, 150); tick(); orbitTick();
  move(1, 300, 150);
  assert.equal(orbitTick(), true);
  near(cam.eye[0], 10 * Math.sin(-1));   // +100 px orbits the eye to −x
  up(1); tick(); orbitTick();

  // handover: disable the outgoing writer, update(0), flush, sync the incoming, enable
  orbit.enabled = false; orbit.update(0); host.pointer.flush();
  look.sync();                                             // seat the look on the camera it inherits
  look.enabled = true;
  const psi0 = look.angles[0];
  near(psi0, Math.atan2(cam.eye[0] - cam.center[0], cam.eye[2] - cam.center[2]));   // the orbit's own yaw
  near(look.angles[1], 0);
  const eye1 = [...cam.eye];

  down(2, 200, 150); tick();
  assert.equal(host.pointer.ownerOf(2), look);             // the look owns the button now
  move(2, 300, 150);
  assert.equal(tick(), true);
  near(look.angles[0], psi0 - 1);
  assert.equal(orbitTick(), false);                        // and the orbit takes nothing of it
  near3(cam.eye, eye1);                                    // the look never writes the eye
  const R2 = yxz(psi0 - 1, 0, 0);
  const f2 = col(R2, 2).map((v) => -v);                    // written on the inherited gaze distance
  near3([cam.center[0] - cam.eye[0], cam.center[1] - cam.eye[1], cam.center[2] - cam.eye[2]],
        [10 * f2[0], 10 * f2[1], 10 * f2[2]]);
  up(2); tick(); orbitTick();

  // and back: disable the look, then the orbit turns again from a fresh press
  look.enabled = false; look.update(0); host.pointer.flush();
  orbit.enabled = true;
  assert.equal(host.pointer.ownerOf(2), null);
  down(3, 200, 150); tick(); orbitTick();
  const yawBefore = look.sync().angles[0];
  move(3, 350, 150);
  assert.equal(orbitTick(), true);                         // 150 px → −1.5 rad about the centre
  assert.ok(Math.abs(look.sync().angles[0] - yawBefore) > 0.1);
  host.dispose();
});
