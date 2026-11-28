/**
 * @file Look — the pointer-driven first-person driver: a rotation, nothing else.
 * @module host/look
 * @license AGPL-3.0-only
 *
 * The second camera gesture of a canvas, beside the orbit. It owns an
 * orientation and only an orientation: a camera-state sink keeps its eye, its
 * gaze distance, its lens and its clipping planes, and a matrix sink receives
 * E = B·R, whose translation column is the frame's — so a look never moves a
 * world, and a moving parent still carries the eye it does not write.
 *
 * ── One truth ──────────────────────────────────────────────────────────────
 * Three integrated scalars — ψ (yaw), θ (pitch), ρ (roll) — in the frame B
 * `frame` names: WORLD (identity), a mat4, or a function returning one,
 * sampled once per update. The rotation is Y(ψ)X(θ)Z(ρ) in B, normalised and
 * canonical (w ≥ 0); `rotation` and `angles` are read-only views of that, and
 * writing them changes nothing. EYE and SELF are not accepted: a look's frame
 * is where its angles are authored, not a place a driver reads.
 *
 * ── Two inputs, one sink ───────────────────────────────────────────────────
 * `input: 'delta'` turns by the pointer's motion, sens in radians per pixel;
 * `input: 'absolute'` seats the view under an unclaimed hover inside `rect`,
 * sens in radians per normalized half-axis, so the seat is exact and damps
 * nothing. Both write the same sink through the same pump; the driver never
 * learns which sink it was handed.
 *
 * ── The pump ───────────────────────────────────────────────────────────────
 * GESTURE → IMPULSE → RATE → DRAIN → APPLY. With damping the gesture's travel
 * is an impulse into three ordered scalar lanes — yaw about the frame's up,
 * pitch about the current eye's right, roll about the gaze — which tree's
 * coast then drains over `dt`; because the lanes are the YXZ scalars and the
 * rotation is composed once from them, a coast adds no roll. `update(dt)`
 * requires the caller's `dt` and never reads a clock: 0 means no time passed,
 * so nothing coasts, while cleanup, bookkeeping and recomposition still run —
 * the frame is sampled once, after the bookkeeping, and the sink is recomposed
 * every update, or a moving parent would lag.
 *
 * ── Claims ─────────────────────────────────────────────────────────────────
 * One pointer id, adopted only from a fresh press that is down, uncancelled
 * and unowned, and only once pointer.claim(id, look) succeeded: a handle, a
 * router or a share of the canvas keeps what it took. A release keeps its
 * tail, a pointercancel or Esc drops it, and a release never touches a pointer
 * another owner now holds. `active()` is an owned gesture or a live tail.
 */

'use strict';

import {
  WORLD, EYE, SELF, mat4Eye, mat4Mul,
  qFromAxisAngle, qMul, qNormalize, qToMat4, coastStep, coastAlive,
} from '@nakednous/tree';

const EPS = 1e-4;                  // a lane at or above this keeps the drain alive
const SEAM = 1e-8;                 // the orthonormalisation's and the pole's epsilon
const PITCH = Math.PI / 2 - 0.02;  // the default pitch clamp's reach
const DELTA_SENS = 0.005;          // rad/px — the orbit's rotate; the same hand
const ABSOLUTE_SENS = Math.PI / 2; // rad per normalized half-axis

// Module scratch — an update runs to completion within a frame, and no
// interleaved look shares a write.
const _B = new Float64Array(16);    // the frame, sampled once
const _R = new Float64Array(16);    // qToMat4 of the truth
const _E = new Float64Array(16);    // B · R
const _M = new Float64Array(16);    // the target's orientation, as sampled
const _L = new Float64Array(16);    // ... orthonormalised
const _Rl = new Float64Array(16);   // Bᵀ · L — the local rotation
const _eul = [0, 0, 0];             // a read-out's angles, before they reach the truth
const _qy = [0, 0, 0, 1], _qx = [0, 0, 0, 1], _qz = [0, 0, 0, 1], _qt = [0, 0, 0, 1];

const _clamp = (v, lo, hi) => v < lo ? lo : (v > hi ? hi : v);
const _identity = (m) => { for (let i = 0; i < 16; i++) m[i] = 0; m[0] = m[5] = m[10] = m[15] = 1; };
const _isMat4 = (m) => m != null && typeof m === 'object' && typeof m.length === 'number' && m.length === 16;
const _isPair = (v) => v != null && typeof v === 'object' && typeof v.length === 'number' && v.length >= 2;
const _isCameraState = (c) => !!(c && typeof c === 'object' && c.eye && c.center && c.up);
const _finiteMat4 = (m) => {
  for (let i = 0; i < 16; i++) if (!Number.isFinite(m[i])) return false;
  return true;
};
// A usable number — ±Infinity included, an unclamped axis being one — else d.
const _num = (v, d) => (typeof v === 'number' && !Number.isNaN(v)) ? v : d;

// ── The truth's composition ─────────────────────────────────────────────────

// R = Y(ψ)X(θ)Z(ρ) as a unit quaternion, canonical: w ≥ 0.
function _compose(out, psi, th, rho) {
  qFromAxisAngle(_qy, 0, 1, 0, psi);
  qFromAxisAngle(_qx, 1, 0, 0, th);
  qFromAxisAngle(_qz, 0, 0, 1, rho);
  qMul(_qt, _qy, _qx);
  qMul(out, _qt, _qz);
  qNormalize(out);
  if (out[3] < 0) { out[0] = -out[0]; out[1] = -out[1]; out[2] = -out[2]; out[3] = -out[3]; }
  return out;
}

// Refresh the read-only views from the truth — after every write, and on every
// read, so a reference a consumer kept follows the angles it was taken from.
function _views(look) {
  _compose(look._q, look._psi, look._theta, look._rho);
  look._ang[0] = look._psi; look._ang[1] = look._theta; look._ang[2] = look._rho;
}

// ── The frame ───────────────────────────────────────────────────────────────

// Sample the frame into out: the identity for WORLD, else the mat4 or what the
// function returns now — once per update, and once per home() and sync().
function _sampleFrame(look, out) {
  const f = look._frame;
  if (f === null) { _identity(out); return out; }
  const m = typeof f === 'function' ? f() : f;
  if (!_isMat4(m) || !_finiteMat4(m)) {
    look._warn('frame', 'the `frame` returned no finite 16-float matrix; using WORLD (identity).');
    _identity(out);
    return out;
  }
  for (let i = 0; i < 16; i++) out[i] = m[i];
  return out;
}

// ── The sink ────────────────────────────────────────────────────────────────

// Write the truth through the frame into the sink: E = B·R for a matrix, the
// orientation alone for a camera state — its eye, gaze distance, lens and
// planes untouched, so only center and up move.
function _writeSink(look) {
  _views(look);
  const q = look._q;
  qToMat4(_R, q);
  mat4Mul(_E, _B, _R);
  const t = look._target;
  if (look._sink === 'matrix') {
    for (let i = 0; i < 16; i++) t[i] = _E[i];
  } else {
    const e = t.eye, c = t.center, u = t.up;
    const gx = c[0] - e[0], gy = c[1] - e[1], gz = c[2] - e[2];
    const gaze = Math.sqrt(gx * gx + gy * gy + gz * gz);   // the distance this write keeps
    // E's columns: right 0–2, up 4–6, back 8–10 — the eye matrix's convention.
    let fx = -_E[8], fy = -_E[9], fz = -_E[10];
    const fl = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1;
    c[0] = e[0] + gaze * fx / fl;
    c[1] = e[1] + gaze * fy / fl;
    c[2] = e[2] + gaze * fz / fl;
    let ux = _E[4], uy = _E[5], uz = _E[6];
    const ul = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
    u[0] = ux / ul; u[1] = uy / ul; u[2] = uz / ul;
  }
  if (look._onApply) look._onApply(t);
}

// ── The target's orientation, for sync() ────────────────────────────────────

// Sample the sink's own orientation. False when it carries no frame at all.
function _sampleTarget(look, out) {
  const t = look._target;
  if (look._sink === 'camera') {
    const e = t.eye, c = t.center, u = t.up;
    mat4Eye(out, e[0], e[1], e[2], c[0], c[1], c[2], u[0], u[1], u[2]);
    return true;
  }
  if (!_isMat4(t) || !_finiteMat4(t)) return false;
  for (let i = 0; i < 16; i++) out[i] = t[i];
  return true;
}

// Gram–Schmidt with the ruled seed: b̂ = b/|b|, r̂ = normalize(u₀ × b̂),
// û = b̂ × r̂; a degenerate cross reseeds u₀ from the world axis least aligned
// with b̂. False when b carries no finite frame — the caller reports it.
function _orthonormalise(m, out) {
  for (let i = 0; i < 11; i++) if (i !== 3 && i !== 7 && !Number.isFinite(m[i])) return false;
  let bx = m[8], by = m[9], bz = m[10];
  const bl = Math.sqrt(bx * bx + by * by + bz * bz);
  if (!(bl > SEAM)) return false;
  bx /= bl; by /= bl; bz /= bl;
  let ux = m[4], uy = m[5], uz = m[6];
  let rx = uy * bz - uz * by, ry = uz * bx - ux * bz, rz = ux * by - uy * bx;
  let rl = Math.sqrt(rx * rx + ry * ry + rz * rz);
  if (!(rl > SEAM)) {                       // u₀ ∥ b̂: reseed from the least-aligned world axis
    const ax = Math.abs(bx), ay = Math.abs(by), az = Math.abs(bz);
    ux = 0; uy = 0; uz = 0;
    if (ax <= ay && ax <= az) ux = 1; else if (ay <= az) uy = 1; else uz = 1;
    rx = uy * bz - uz * by; ry = uz * bx - ux * bz; rz = ux * by - uy * bx;
    rl = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1;
  }
  rx /= rl; ry /= rl; rz /= rl;
  out[0] = rx; out[1] = ry; out[2] = rz; out[3] = 0;
  out[4] = by * rz - bz * ry; out[5] = bz * rx - bx * rz; out[6] = bx * ry - by * rx; out[7] = 0;
  out[8] = bx; out[9] = by; out[10] = bz; out[11] = 0;
  out[12] = 0; out[13] = 0; out[14] = 0; out[15] = 1;
  return true;
}

// R_local = Bᵀ · L into out: column j of the result is L's column j read
// against B's columns — B being orthonormal, its inverse is its transpose.
function _local(L, B, out) {
  for (let j = 0; j < 3; j++) {
    const l0 = L[4 * j], l1 = L[4 * j + 1], l2 = L[4 * j + 2];
    for (let i = 0; i < 3; i++) out[4 * j + i] = B[4 * i] * l0 + B[4 * i + 1] * l1 + B[4 * i + 2] * l2;
  }
  return out;
}

// The YXZ angles of a rotation — the ruled formulae, away from the pole and at
// it, on a column-major 16-float matrix whose rotation block is m0–m10.
function _extract(R, out3) {
  const th = Math.asin(_clamp(-R[9], -1, 1));
  out3[1] = th;
  if (Math.abs(Math.cos(th)) < SEAM) {      // at the pole ρ is unrecoverable: level it, keep ψ
    out3[0] = Math.atan2(-R[2], R[0]);
    out3[2] = 0;
  } else {
    out3[0] = Math.atan2(R[8], R[10]);
    out3[2] = Math.atan2(R[1], R[5]);
  }
  return out3;
}

// ── The seat's rectangle ────────────────────────────────────────────────────

// Sample the rect into the look's reused bag: { x, y, width, height } or
// [x, y, w, h], or a function returning either; the canvas's logical size when
// none was given or it does not resolve to a rectangle.
function _sampleRect(look) {
  const q = look._rectOut;
  const r = typeof look._rect === 'function' ? look._rect() : look._rect;
  if (r != null && typeof r === 'object') {
    if (typeof r.length === 'number' && r.length >= 4) { q.x = r[0]; q.y = r[1]; q.w = r[2]; q.h = r[3]; }
    else { q.x = r.x ?? 0; q.y = r.y ?? 0; q.w = r.width; q.h = r.height; }
  } else {
    q.x = 0; q.y = 0; q.w = NaN; q.h = NaN;
  }
  if (!(Number.isFinite(q.x) && Number.isFinite(q.y) && Number.isFinite(q.w) && Number.isFinite(q.h) && q.w > 0 && q.h > 0)) {
    look._warn('rect', 'absolute input needs a `rect` — { x, y, width, height } in logical canvas px, or a function returning one; using the canvas.');
    const w = look._host ? look._host.width : 0, h = look._host ? look._host.height : 0;
    q.x = 0; q.y = 0; q.w = w > 0 ? w : 1; q.h = h > 0 ? h : 1;
  }
  return q;
}

function _inside(look, x, y) {
  const r = look._rectOut;
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

/**
 * Create a look on a camera state or a mutable eye matrix.
 *
 * @param {object} host  The host context; its pointer source is the default,
 *        and the look registers with it so host.dispose() releases it.
 * @param {object|ArrayLike<number>} target  The sink: a camera state
 *        ({ eye, center, up }) whose orientation alone is written, or a
 *        mutable 16-float eye matrix receiving E = B·R.
 * @param {{ frame?:string|ArrayLike<number>|function():ArrayLike<number>,
 *           input?:'delta'|'absolute', pointer?:object,
 *           rect?:{ x:number, y:number, width:number, height:number }|number[]|function,
 *           sens?:number|number[], yawMin?:number, yawMax?:number,
 *           pitchMin?:number, pitchMax?:number, roll?:false|'secondary',
 *           damping?:number, enabled?:boolean }} [opts]
 *        frame: WORLD (default, the identity), a mat4, or a function returning
 *        one, sampled once per update — EYE and SELF are not accepted.
 *        input: 'delta' (default) turns by pointer motion; 'absolute' seats the
 *        view under an unclaimed hover inside `rect`. pointer: the pointer
 *        source, default `host.pointer`. rect: `{ x, y, width, height }` or
 *        `[x, y, w, h]` in logical canvas px, or a function returning either,
 *        sampled each update; absolute input falls back to the canvas when it is
 *        omitted. sens: radians per pixel for delta (default 0.005), or radians per
 *        normalized half-axis for absolute — required there, reported and defaulted
 *        to π/2 when it is omitted; a scalar or [yaw, pitch].
 *        yawMin / yawMax default ±Infinity; pitchMin / pitchMax default
 *        ∓(π/2 − 0.02) — the clamps sit on the local YXZ angles. roll: false
 *        (default) or 'secondary', a prototype binding, not ruled. damping:
 *        seconds ≥ 0, default 0; absolute input rejects a positive value with
 *        a console error. enabled: default true.
 * @returns {object|null} The look: { update(dt), sync(), home(), rotation,
 *          angles, active(), enabled, dispose(), _onApply } — or null when
 *          `target` is neither sink, or no pointer source is reachable.
 * @remarks A camera-state sink writes orientation only: the eye, the current
 *          gaze distance, fov | halfHeight, near and far are untouched.
 * @remarks A matrix sink writes E = B·R, so E's translation column is the
 *          frame's and the look contributes none of its own.
 * @remarks Absolute input is exact and rejects a positive `damping` with a
 *          console error, the seat needing no lag.
 * @remarks `roll: 'secondary'` is a prototype binding, proposed and not ruled.
 * @example
 * const look = host.look(cam, { sens: 0.005, damping: 0.3 })
 * drag()                                    // a press claims the pointer, the drag turns the view
 * look.update(dt)                           // the caller's dt, never a clock
 * up()                                      // the release keeps its tail
 * while (look.update(dt)) draw()            // drained, then still
 */
export function createLook(host, target, opts) {
  const o = opts || {};
  const sink = _isCameraState(target) ? 'camera' : _isMat4(target) ? 'matrix' : null;
  const src = o.pointer || (host && host.pointer);
  if (sink === null) {
    console.error('[host] look: `target` must be a camera state ({ eye, center, up }) or a mutable 16-float eye matrix; got ' + String(target) + '.');
    return null;
  }
  if (!src) {
    console.error('[host] look: no pointer source — pass `pointer` or create the look from a host.');
    return null;
  }

  const absolute = o.input === 'absolute';
  if (o.input != null && o.input !== 'delta' && !absolute) {
    console.error('[host] look: `input` is \'delta\' or \'absolute\'; got ' + String(o.input) + '. Using \'delta\'.');
  }

  let frame = null;                     // null is WORLD
  if (o.frame != null && o.frame !== WORLD) {
    if (o.frame === EYE || o.frame === SELF) {
      console.error('[host] look: a look frame is WORLD, a mat4, or a function returning one — EYE and SELF are not accepted. Using WORLD.');
    } else if (typeof o.frame === 'function') {
      frame = o.frame;
    } else if (_isMat4(o.frame) && _finiteMat4(o.frame)) {
      frame = o.frame;
    } else {
      console.error('[host] look: `frame` is WORLD, a finite 16-float mat4, or a function returning one. Using WORLD.');
    }
  }

  if (absolute && o.sens == null) {
    console.error('[host] look: absolute input requires `sens` — radians per normalized half-axis, e.g. ' +
      '[70 * Math.PI / 180, 40 * Math.PI / 180]; using π/2 per half-axis.');
  }

  const sensDefault = absolute ? ABSOLUTE_SENS : DELTA_SENS;
  let syaw = sensDefault, spitch = sensDefault;
  if (o.sens != null) {
    const pair = typeof o.sens === 'number' ? [o.sens, o.sens] : _isPair(o.sens) ? [o.sens[0], o.sens[1]] : null;
    if (pair === null || !(Number.isFinite(pair[0]) && pair[0] > 0 && Number.isFinite(pair[1]) && pair[1] > 0)) {
      console.error('[host] look: `sens` is a positive scalar or [yaw, pitch] of positive numbers; using the default.');
    } else { syaw = pair[0]; spitch = pair[1]; }
  }

  let damping = 0;
  if (o.damping != null) {
    if (typeof o.damping === 'number' && Number.isFinite(o.damping) && o.damping >= 0) damping = o.damping;
    else console.error('[host] look: `damping` is seconds ≥ 0; got ' + String(o.damping) + '. Using 0.');
  }
  if (absolute && damping > 0) {
    console.error('[host] look: absolute input is exact and rejects a positive `damping`; using 0.');
    damping = 0;
  }

  let roll = false;                     // the prototype binding; not ruled
  if (o.roll === 'secondary') roll = true;
  else if (o.roll != null && o.roll !== false) {
    console.error('[host] look: `roll` is false or \'secondary\'; got ' + String(o.roll) + '. Using false.');
  }

  let yawMin = _num(o.yawMin, -Infinity), yawMax = _num(o.yawMax, Infinity);
  let pitchMin = _num(o.pitchMin, -PITCH), pitchMax = _num(o.pitchMax, PITCH);
  if (yawMin > yawMax) { console.error('[host] look: `yawMin` is above `yawMax`; swapping them.'); const t = yawMin; yawMin = yawMax; yawMax = t; }
  if (pitchMin > pitchMax) { console.error('[host] look: `pitchMin` is above `pitchMax`; swapping them.'); const t = pitchMin; pitchMin = pitchMax; pitchMax = t; }

  const look = {
    _host: host,
    _target: target,
    _sink: sink,
    _pointer: src,
    _frame: frame,
    _absolute: absolute,
    _rect: o.rect ?? null,
    _rectOut: { x: 0, y: 0, w: 0, h: 0 },
    _syaw: syaw,
    _spitch: spitch,
    _yawMin: yawMin, _yawMax: yawMax,
    _pitchMin: pitchMin, _pitchMax: pitchMax,
    _roll: roll,
    _damping: damping,
    _enabled: o.enabled !== false,

    // The truth: three integrated local scalars, and the pump's lanes.
    _psi: 0, _theta: 0, _rho: 0,
    _rate: [0, 0, 0],                  // per second — yaw, pitch, roll
    _step: [0, 0, 0],                  // one frame of it
    _q: [0, 0, 0, 1],                  // the rotation view
    _ang: [0, 0, 0],                   // the angles view
    _base: new Float64Array(16),       // the frame last written, for the return value
    _pid: null,                        // the one adopted pointer id
    _px: null, _py: null,              // its last consumed position, logical canvas px
    _warned: {},                       // one console error per topic, never per frame

    _warn(key, msg) {
      if (look._warned[key]) return;
      look._warned[key] = true;
      console.error('[host] look: ' + msg);
    },

    /** Release the claim when it is this look's, and forget the gesture. */
    _dropGesture() {
      if (look._pid !== null) {
        const e = src.get(look._pid);
        if (e && e.owner === look) src.release(look._pid);   // release is not owner-scoped: never a replacement's
      }
      look._pid = null; look._px = null; look._py = null;
    },

    _dropRates() { look._rate[0] = 0; look._rate[1] = 0; look._rate[2] = 0; },

    /**
     * Consume this frame's pointer input into the truth and write the sink.
     * @param {number} dt  Seconds since the last update — required, finite and
     *        ≥ 0, never read from a clock. 0 means no time passed: nothing
     *        coasts, while cleanup, bookkeeping and recomposition still run. An
     *        invalid dt is reported once and treated as 0.
     * @returns {boolean} Whether the pose moved — by the gesture, by the drain,
     *          or by the frame itself, the sink being recomposed under a moved
     *          parent.
     * @remarks `dt` never reads a clock, and 0 means no time passed: nothing
     *          coasts, while the cleanup, the bookkeeping and the recomposition
     *          still happen.
     * @remarks The frame is sampled once per update, after the bookkeeping, and
     *          the sink is recomposed even with no input at all.
     */
    update(dt) {
      if (typeof dt !== 'number' || !Number.isFinite(dt) || dt < 0) {
        look._warn('dt', '`dt` is required, finite and ≥ 0 in seconds; treating ' + String(dt) + ' as 0.');
        dt = 0;
      }
      if (!look._enabled || !look._pointer) { look._dropGesture(); look._dropRates(); return false; }

      let dpsi = 0, dth = 0, drho = 0;     // delta input's impulse, radians
      let apsi = NaN, ath = NaN;           // absolute input's seat, radians

      if (look._absolute) {
        _sampleRect(look);
        if (look._pid === null) {
          for (const pr of src.presses) {
            const e = src.get(pr.id);
            if (!e || !e.down || e.up || e.cancel || e.owner !== null) continue;
            if (!_inside(look, pr.x, pr.y)) continue;
            if (!src.claim(pr.id, look)) continue;
            look._pid = pr.id;
            break;
          }
        }
        let px = NaN, py = NaN, live = false;
        if (look._pid !== null) {
          const e = src.get(look._pid);
          if (!e || (e.owner !== null && e.owner !== look)) look._pid = null;
          else if (e.cancel) { if (e.owner === look) src.release(look._pid); look._pid = null; }
          else if (e.up) { if (e.owner === look) src.release(look._pid); look._pid = null; }   // no tail
          else { px = e.x; py = e.y; live = true; }
        }
        if (!live) {                       // an unclaimed, unpressed hover drives the seat
          for (const e of src.pointers.values()) {
            if (e.owner !== null) continue;
            if (e.down || e.up || e.cancel) continue;   // a press that is not ours, or one that just ended
            if (!_inside(look, e.x, e.y)) continue;
            px = e.x; py = e.y; live = true;
            break;
          }
        }
        if (live && _inside(look, px, py)) {   // captured motion outside holds the last angles
          const r = look._rectOut;
          const u = _clamp(2 * (px - r.x) / r.w - 1, -1, 1);
          const v = _clamp(2 * (py - r.y) / r.h - 1, -1, 1);
          apsi = -u * look._syaw;
          ath = -v * look._spitch;
        }
      } else {
        if (look._pid === null) {
          for (const pr of src.presses) {
            const e = src.get(pr.id);
            if (!e || !e.down || e.up || e.cancel || e.owner !== null) continue;
            if (!src.claim(pr.id, look)) continue;
            look._pid = pr.id; look._px = pr.x; look._py = pr.y;
            break;
          }
        }
        if (look._pid !== null) {
          const e = src.get(look._pid);
          if (!e || (e.owner !== null && e.owner !== look)) look._pid = null;   // gone, or seized: never release a replacement
          else if (e.cancel) {
            if (e.owner === look) src.release(look._pid);
            look._pid = null; look._px = null; look._py = null;
            look._dropRates();             // the browser took the gesture: the tail goes with it
          } else if (e.up) {
            if (e.owner === look) src.release(look._pid);
            look._pid = null; look._px = null; look._py = null;   // an ordinary release keeps its tail
          } else {
            if (look._px === null) { look._px = e.x; look._py = e.y; }
            const dx = e.x - look._px, dy = e.y - look._py;
            look._px = e.x; look._py = e.y;
            if (dx !== 0 || dy !== 0) {
              if (look._roll && e.button === 2) drho = -dx * look._syaw;
              else { dpsi = -dx * look._syaw; dth = -dy * look._spitch; }
            }
          }
        }
      }

      // One frame sample, after the bookkeeping, and the sink recomposed below
      // whether or not anything moved.
      _sampleFrame(look, _B);
      let moved = false;
      for (let i = 0; i < 16; i++) if (_B[i] !== look._base[i]) { moved = true; break; }
      for (let i = 0; i < 16; i++) look._base[i] = _B[i];

      const tau = look._damping > 0 ? look._damping : 0;
      if (look._absolute) {
        if (!Number.isNaN(apsi)) {         // the seat is exact: clamp, no impulse, no drain
          const y = _clamp(apsi, look._yawMin, look._yawMax);
          const t = _clamp(ath, look._pitchMin, look._pitchMax);
          if (y !== look._psi || t !== look._theta) moved = true;
          look._psi = y; look._theta = t;
        }
      } else {
        if (dpsi !== 0 || dth !== 0 || drho !== 0) {
          if (tau > 0) {                   // an impulse into the three ordered lanes
            look._rate[0] += dpsi / tau;
            look._rate[1] += dth / tau;
            look._rate[2] += drho / tau;
          } else {
            look._psi = _clamp(look._psi + dpsi, look._yawMin, look._yawMax);
            look._theta = _clamp(look._theta + dth, look._pitchMin, look._pitchMax);
            look._rho += drho;
            moved = true;
          }
        }
        if (tau > 0 && coastAlive(look._rate, EPS)) {
          coastStep(look._step, look._rate, dt, tau);
          look._psi = _clamp(look._psi + look._step[0], look._yawMin, look._yawMax);
          look._theta = _clamp(look._theta + look._step[1], look._pitchMin, look._pitchMax);
          look._rho += look._step[2];
          if (look._step[0] !== 0 || look._step[1] !== 0 || look._step[2] !== 0) moved = true;
        }
      }
      _writeSink(look);
      return moved;
    },

    /**
     * Re-seat the truth from the sink's own orientation: sample the target and
     * the frame, orthonormalise the target's basis, take the local rotation
     * Bᵀ·L and read its YXZ angles — θ = asin(−m9), away from the pole
     * ψ = atan2(m8, m10) and ρ = atan2(m1, m5), at it ρ = 0 and
     * ψ = atan2(−m2, m0). Clears pending input, pointer baselines and coast
     * rates, and does not level an existing roll. A degenerate or non-finite
     * target basis is reported once and leaves the angular state unchanged.
     * @returns {object} this
     * @remarks Clears pending input, pointer baselines and coast rates, and
     *          does not level an existing roll.
     */
    sync() {
      if (!_sampleTarget(look, _M) || !_orthonormalise(_M, _L)) {
        look._warn('sync', 'the target carries no finite, non-degenerate basis to read an orientation from; the angular state is unchanged.');
        return look;
      }
      _sampleFrame(look, _B);
      _extract(_local(_L, _B, _Rl), _eul);
      look._psi = _clamp(_eul[0], look._yawMin, look._yawMax);
      look._theta = _clamp(_eul[1], look._pitchMin, look._pitchMax);
      look._rho = _eul[2];
      _views(look);
      look._dropRates();
      look._px = null; look._py = null;
      return look;
    },

    /**
     * Zero ψ, θ and ρ, cancel the drain, and write the result through the
     * current frame — the sink's eye, lens and gaze distance untouched.
     * @returns {object} this
     */
    home() {
      look._psi = 0; look._theta = 0; look._rho = 0;
      look._dropRates();
      _sampleFrame(look, _B);
      _writeSink(look);
      return look;
    },

    /** Whether a gesture is live or its tail is still draining. */
    active() { return look._pid !== null || coastAlive(look._rate, EPS); },

    /** Release the claim, drop the drain, leave the host. */
    dispose() {
      look._dropGesture();
      look._dropRates();
      look._pointer = null;
      if (host && typeof host.unregister === 'function') host.unregister(look);
      return look;
    },

    /**
     * Lib-space seam: called with the sink after every write, so a bridge can
     * mirror the state into its own camera — the camera helm and track's
     * convention. Null until a caller sets it.
     * @type {?function(object):void}
     * @remarks Fired after every write, the recomposition being unconditional.
     */
    _onApply: null,

    /**
     * The local rotation Y(ψ)X(θ)Z(ρ) — a reused [x, y, z, w] view,
     * normalised and canonical (w ≥ 0). Read-only: writing the array does not
     * change the truth.
     * @type {number[]}
     */
    get rotation() { _views(look); return look._q; },

    /**
     * The integrated local YXZ angles [yaw, pitch, roll] in radians — a reused
     * read-only view. Read-only: writing the array does not change the truth.
     * @type {number[]}
     */
    get angles() { _views(look); return look._ang; },

    /** Runtime gate — false releases the claim, drops the drain, refuses input. */
    get enabled() { return look._enabled; },
    set enabled(v) {
      look._enabled = !!v;
      if (!look._enabled) { look._dropGesture(); look._dropRates(); }
    },
  };
  _identity(look._base);
  return host && typeof host.register === 'function' ? host.register(look) : look;
}
