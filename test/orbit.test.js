/**
 * @file orbit tests — one-pointer orbit, two-pointer dolly and pan, wheel,
 *       claims, enabled, home — against the pointer source and the DOM stub.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCamera, SPHERE, DIRECTION } from '@nakednous/tree';
import { createHost } from '../src/index.js';
import { createCanvas, installWindow } from './dom.js';

installWindow();
const near = (a, b, tol = 1e-4) => assert.ok(Math.abs(a - b) <= tol, `${a} ≠ ${b}`);
const near3 = (v, e, tol) => { near(v[0], e[0], tol); near(v[1], e[1], tol); near(v[2], e[2], tol); };

function rig(opts) {
  const canvas = createCanvas({ rect: { left: 0, top: 0, width: 400, height: 300 } });
  canvas.style = {};
  const host = createHost(canvas);
  const cam = createCamera({ eye: [0, 0, 10], center: [0, 0, 0], up: [0, 1, 0], fov: Math.PI / 2, near: 1, far: 100 });
  host.view.setCamera(cam);
  const orbit = host.orbit(cam, Object.assign({ damping: 0 }, opts));   // exact unless a test asks
  const ev = (id, x, y, more) => Object.assign({ pointerId: id, clientX: x, clientY: y }, more);
  const down = (id, x, y, more) => canvas.dispatch('pointerdown', ev(id, x, y, more));
  const move = (id, x, y, more) => canvas.dispatch('pointermove', ev(id, x, y, more));
  const up = (id, more) => canvas.dispatch('pointerup', ev(id, 0, 0, more));
  const frame = (dt) => { const m = orbit.update(dt); host.pointer.flush(); return m; };
  return { canvas, host, cam, orbit, down, move, up, frame };
}

test('orbit: one pointer drags the eye about the center; no motion means no move', () => {
  const { canvas, cam, orbit, down, move, up, frame, host } = rig({ rotate: 0.01 });
  assert.equal(canvas.style.touchAction, 'none');
  down(1, 100, 100);
  assert.equal(frame(), false);                       // the press seeds, nothing to consume yet
  move(1, 200, 100);                                  // +100 px → −1 rad about +Y
  assert.equal(frame(), true);
  near3(cam.eye, [10 * Math.sin(-1), 0, 10 * Math.cos(1)]);
  near3(cam.center, [0, 0, 0]);
  assert.equal(frame(), false);
  move(1, 200, 150);                                  // +50 px down: the scene follows, so the eye rises
  assert.equal(frame(), true);
  assert.ok(cam.eye[1] > 0);
  up(1);
  assert.equal(frame(), false);
  orbit.home();
  near3(cam.eye, [0, 0, 10]);
  host.dispose();
  assert.equal(canvas.style.touchAction, undefined);
  assert.equal(canvas.listenerCount('wheel'), 0);
});

test('orbit: a hovering mouse never orbits; the press that follows starts from its own position', () => {
  const { cam, canvas, move, down, frame, host } = rig({ rotate: 0.01 });
  move(1, 100, 100); frame();
  move(1, 300, 100);
  assert.equal(frame(), false);
  near3(cam.eye, [0, 0, 10]);
  down(1, 300, 100); frame();
  move(1, 310, 100);
  assert.equal(frame(), true);
  near3(cam.eye, [10 * Math.sin(-0.1), 0, 10 * Math.cos(0.1)]);
  host.dispose();
});

test('orbit: a claimed pointer is invisible; a release drops its memory so re-press never jumps', () => {
  const { cam, down, move, up, frame, host } = rig({ rotate: 0.01 });
  down(1, 100, 100);
  host.pointer.claim(1, {});
  frame();
  move(1, 300, 100);
  assert.equal(frame(), false);
  near3(cam.eye, [0, 0, 10]);
  host.pointer.release(1);
  frame();                                            // first sight of the free pointer: seeds at (300, 100)
  move(1, 310, 100);
  assert.equal(frame(), true);
  near3(cam.eye, [10 * Math.sin(-0.1), 0, 10 * Math.cos(0.1)]);
  up(1); frame();
  down(1, 0, 0); frame();
  near3(cam.eye, [10 * Math.sin(-0.1), 0, 10 * Math.cos(0.1)]);
  host.dispose();
});

test('orbit: two pointers pan by their midpoint at the center depth and dolly by their distance', () => {
  const { cam, down, move, frame, host } = rig();
  down(1, 100, 150); down(2, 200, 150);
  frame();
  move(1, 110, 150); move(2, 210, 150);               // midpoint +10 px, distance unchanged
  assert.equal(frame(), true);
  // 90° lens at depth 10 over 300 px: 20 / 300 world units per px → the camera pans −10 · 0.0667 along +X
  near3(cam.eye, [-2 / 3, 0, 10]);
  near3(cam.center, [-2 / 3, 0, 0]);
  move(1, 60, 150); move(2, 260, 150);                // distance 100 → 200: pinch out halves the gaze distance
  assert.equal(frame(), true);
  near(cam.eye[2], 5);
  near(cam.center[2], 0);
  move(1, 60, 200); move(2, 260, 200);                // both fingers down 50 px: the scene follows, so the eye rises
  frame();
  assert.ok(cam.eye[1] > 0);
  near(cam.eye[1], cam.center[1]);                    // a pan carries eye and center together
  host.dispose();
});

test('orbit: under a y-flipped projection (p5) the vertical drag and pan reverse; the horizontal ones do not', () => {
  const { host, cam, down, move, frame } = rig({ rotate: 0.01 });
  const P = new Float32Array(host.view.mat4Proj);
  P[5] = -P[5];                                       // p5's projection: NDC y-down
  host.view.set(P, host.view.mat4View);
  down(1, 100, 100); frame();
  move(1, 100, 150); frame();                         // +50 px down: the scene follows, the eye sinks
  assert.ok(cam.eye[1] < 0);
  move(1, 200, 150); frame();                         // +100 px right: unchanged
  assert.ok(cam.eye[0] < 0);
  host.dispose();

  const r2 = rig();
  const P2 = new Float32Array(r2.host.view.mat4Proj); P2[5] = -P2[5];
  r2.host.view.set(P2, r2.host.view.mat4View);
  r2.down(1, 100, 100); r2.down(2, 200, 100); r2.frame();
  r2.move(1, 100, 150); r2.move(2, 200, 150); r2.frame();
  assert.ok(r2.cam.eye[1] < 0);
  near(r2.cam.eye[1], r2.cam.center[1]);
  r2.host.dispose();
});

test('orbit: the wheel dollies with exp(deltaY / 1000), lines scale by 16, clamps hold, and it prevents the default', () => {
  const { canvas, cam, orbit, frame, host } = rig({ minDistance: 2, maxDistance: 12 });
  let prevented = 0;
  canvas.dispatch('wheel', { deltaY: 100, deltaMode: 0, preventDefault: () => prevented++ });
  assert.equal(prevented, 1);
  assert.equal(frame(), true);
  near(cam.eye[2], 10 * Math.exp(0.1));
  canvas.dispatch('wheel', { deltaY: 100, deltaMode: 0 });
  frame();
  near(cam.eye[2], 12);                               // maxDistance
  canvas.dispatch('wheel', { deltaY: -3, deltaMode: 1 });
  frame();
  near(cam.eye[2], 12 * Math.exp(-0.048));
  orbit.wheel = 100;
  canvas.dispatch('wheel', { deltaY: -100, deltaMode: 0 });
  frame();
  near(cam.eye[2], 2);                                // minDistance
  orbit.enabled = false;
  canvas.dispatch('wheel', { deltaY: 100, deltaMode: 0 });
  assert.equal(frame(), false);
  near(cam.eye[2], 2);
  host.dispose();
});

const DT = 1 / 60;
const azOf = (cam) => Math.atan2(cam.eye[0], cam.eye[2]);   // the eye's azimuth about +Y, from [0, 0, 10]

test('orbit: damping defaults to 0.2 s', () => {
  const { host } = rig();
  const cam = createCamera();
  assert.equal(host.orbit(cam).damping, 0.2);
  assert.equal(host.orbit(cam, { damping: 0 }).damping, 0);
  host.dispose();
});

test('orbit: the damping is the host\'s unless the orbit\'s own option overrides it', () => {
  const canvas = createCanvas({ rect: { left: 0, top: 0, width: 400, height: 300 } });
  canvas.style = {};
  const cam = createCamera({ eye: [0, 0, 10] });
  const host = createHost(canvas, { damping: 0.35 });
  assert.equal(host.damping, 0.35);
  assert.equal(host.orbit(cam).damping, 0.35);            // inherited
  assert.equal(host.orbit(cam, { damping: 0.7 }).damping, 0.7);   // overridden
  assert.equal(host.orbit(cam, { damping: 0 }).damping, 0);       // 0 is a value, not an absence
  host.dispose();
});

test('orbit: damping trails the drag by its time constant and completes it after release, no more', () => {
  const { cam, down, move, up, frame, host } = rig({ rotate: 0.01, damping: 0.5 });
  const tau = 0.5;
  down(1, 100, 100); frame(DT);
  move(1, 200, 100);                                   // −1 rad asked for
  assert.equal(frame(DT), true);
  near(azOf(cam), -(1 - Math.exp(-DT / tau)), 1e-6);   // one frame of the lag
  assert.equal(frame(DT), true);                       // still pressed, still draining
  near(azOf(cam), -(1 - Math.exp(-2 * DT / tau)), 1e-6);
  up(1);
  let n = 0;
  while (frame(DT)) n++;                               // the drain ends on its own
  assert.ok(n > 100 && n < 2000, `${n} frames`);
  near(azOf(cam), -1, 1e-3);                           // the drag's own travel, nothing beyond
  host.dispose();
});

test('orbit: a fresh touch catches the scene where it is; home drops the drain', () => {
  const { cam, orbit, down, move, up, frame, host } = rig({ rotate: 0.01, damping: 0.5 });
  down(1, 100, 100); frame(DT);
  move(1, 200, 100); frame(DT);
  up(1); frame(DT);
  assert.equal(frame(DT), true);                       // draining after the release
  const mid = azOf(cam);
  down(1, 200, 100);
  assert.equal(frame(DT), false);                      // caught: nothing moves
  near(azOf(cam), mid);
  up(1); frame(DT);
  assert.equal(frame(DT), false);
  down(1, 200, 100); frame(DT);
  move(1, 250, 100); frame(DT);
  orbit.home();
  near3(cam.eye, [0, 0, 10]);
  assert.equal(frame(DT), false);                      // home dropped what the drag had left to drain
  host.dispose();
});

test('orbit: the wheel dollies through the lag with the exact dolly\'s travel; damping 0 stays exact', () => {
  const { canvas, cam, orbit, frame, host } = rig({ damping: 0.5 });
  canvas.dispatch('wheel', { deltaY: 100, deltaMode: 0 });
  assert.equal(frame(DT), true);
  assert.ok(cam.eye[2] > 10 && cam.eye[2] < 10 * Math.exp(0.1));   // under way, not there yet
  while (frame(DT));
  near(cam.eye[2], 10 * Math.exp(0.1), 1e-3);
  orbit.damping = 0;
  canvas.dispatch('wheel', { deltaY: -100, deltaMode: 0 });
  assert.equal(frame(DT), true);
  near(cam.eye[2], 10, 1e-3);                          // exact, in one frame
  assert.equal(frame(DT), false);
  host.dispose();
});

// ── the pan feeder: a secondary or Shift+primary press moves the pair ──────

test('orbit: a secondary press pans by its own drag; a Shift+primary press does the same', () => {
  const a = rig();
  a.down(1, 100, 150, { button: 2 }); a.frame();
  a.move(1, 110, 150);                                    // +10 px: 10 · 20/300 world at the pivot's depth
  assert.equal(a.frame(), true);
  near3(a.cam.eye, [-2 / 3, 0, 10]);                      // the scene follows the drag, as the two-pointer pan does
  near3(a.cam.center, [-2 / 3, 0, 0]);
  assert.equal(a.frame(), false);
  a.host.dispose();

  const b = rig();
  b.down(1, 100, 150, { shiftKey: true }); b.frame();
  b.move(1, 110, 150);
  assert.equal(b.frame(), true);
  near3(b.cam.eye, [-2 / 3, 0, 10]);
  b.host.dispose();
});

test('orbit: pan: 0 disables the feeder; a press no feeder claims still turns', () => {
  const { cam, down, move, frame, host } = rig({ rotate: 0.01, pan: 0 });
  down(1, 100, 100, { button: 2 }); frame();
  move(1, 110, 100); frame();
  near3(cam.center, [0, 0, 0]);                           // no pan
  assert.ok(Math.abs(cam.eye[0]) > 0);                    // and it turned, as every press did before
  host.dispose();
});

test('orbit: a secondary press on a dot pans; the dot is only ever grabbed by a primary press', () => {
  const canvas = createCanvas({ rect: { left: 0, top: 0, width: 400, height: 300 } });
  canvas.style = {};
  const host = createHost(canvas);
  const cam = createCamera({ eye: [0, 0, 10], center: [0, 0, 0], fov: Math.PI / 2, near: 1, far: 100 });
  host.view.setCamera(cam);
  const dot = host.handle({ constraint: SPHERE, anchor: [0, 0, 0], radius: 1, report: DIRECTION });
  const orbit = host.orbit(cam, { damping: 0 });
  const frame = () => { dot.update(); const m = orbit.update(); host.pointer.flush(); return m; };   // the gate: the grab resolves first
  canvas.dispatch('pointerdown', { pointerId: 1, clientX: 200, clientY: 150, button: 2 });
  frame();
  assert.equal(host.pointer.ownerOf(1), orbit);            // the pan claimed it; the dot did not
  assert.equal(dot._pid, null);
  canvas.dispatch('pointerup', { pointerId: 1, clientX: 200, clientY: 150 });
  frame();
  canvas.dispatch('pointerdown', { pointerId: 2, clientX: 200, clientY: 150 });
  frame();
  assert.equal(host.pointer.ownerOf(2), dot);              // a primary press grabs, as ever
  host.dispose();
});

test('orbit: a chord neither re-latches the lane nor ends the drag; a partial release is a move', () => {
  const { cam, down, move, up, frame, host } = rig({ rotate: 0.01 });
  const az = () => Math.atan2(cam.eye[0], cam.eye[2]);
  down(1, 100, 100); frame();
  move(1, 110, 100); frame();                             // orbit: −0.1 rad
  const a0 = az();
  move(1, 110, 100, { buttons: 3 }); frame();             // the secondary joins: no motion, no lane change
  near(az(), a0);
  near(cam.eye[0], 10 * Math.sin(a0));
  move(1, 120, 100, { buttons: 3 }); frame();             // still the orbit lane
  near(az(), a0 - 0.1);
  up(1, { buttons: 1 }); frame();                         // release the secondary only
  assert.equal(host.pointer.get(1).down, true);
  move(1, 130, 100, { buttons: 1 }); frame();
  near(az(), a0 - 0.2);
  host.dispose();
});

test('orbit: every press edge drops the drain, even an immediate repress in the same frame', () => {
  const { cam, down, move, up, frame, host } = rig({ rotate: 0.01, damping: 0.5 });
  down(1, 100, 100); frame(DT);
  move(1, 200, 100); frame(DT);                           // a rate is draining
  up(1);
  down(1, 200, 100);                                      // pressed again before the frame flushed
  assert.equal(frame(DT), false);                         // caught where it is: nothing moves, nothing drains
  near(azOf(cam), -(1 - Math.exp(-DT / 0.5)), 1e-6);
  host.dispose();
});

test('orbit: a release keeps its tail; a pointercancel and Esc abort it', () => {
  const r = rig({ rotate: 0.01, damping: 0.5 });
  r.down(1, 100, 100); r.frame(DT); r.move(1, 200, 100); r.frame(DT);
  r.canvas.dispatch('pointercancel', { pointerId: 1 });
  assert.equal(r.frame(DT), false);
  const frozen = azOf(r.cam);
  assert.equal(r.frame(DT), false);
  near(azOf(r.cam), frozen);
  r.host.dispose();

  const p = rig({ damping: 0.5 });
  p.down(1, 100, 150, { button: 2 }); p.frame(DT);
  p.move(1, 200, 150);
  assert.equal(p.frame(DT), true);
  globalThis.window.dispatch('keydown', { key: 'Escape' });   // the claimed pointer, so pointer.js's Esc reaches it
  assert.equal(p.frame(DT), false);
  const x = p.cam.eye[0];
  assert.equal(p.frame(DT), false);
  near(p.cam.eye[0], x);
  p.host.dispose();
});

test("orbit: a pan follows the damping law — the drag's own travel, no more", () => {
  const { cam, down, move, up, frame, host } = rig({ damping: 0.25 });
  down(1, 100, 150, { button: 2 }); frame(DT);
  near3(cam.eye, [0, 0, 10]);                             // the press alone moves nothing
  move(1, 130, 150); frame(DT);
  up(1);
  let n = 0; while (frame(DT)) n++;
  assert.ok(n > 10, `${n} frames`);
  near(cam.eye[0], -30 / 15, 1e-3);                       // 30 px · 20/300 world per px, to the drain's cutoff
  near(cam.center[0], -30 / 15, 1e-3);
  host.dispose();
});

test('orbit: contextmenu follows a bound pan; ctrl+wheel dollies, Shift and horizontal wheel pan', () => {
  const { canvas, cam, orbit, frame, host } = rig();
  let prevented = 0;
  const w = (more) => Object.assign({ preventDefault: () => prevented++ }, more);
  canvas.dispatch('contextmenu', w({}));
  assert.equal(prevented, 1);
  canvas.dispatch('wheel', w({ deltaY: 15, shiftKey: true, deltaMode: 0 })); frame();
  near(cam.eye[0], -1);                                   // 15 px · 20/300, the scene follows the scroll
  canvas.dispatch('wheel', w({ deltaX: -30, deltaMode: 0 })); frame();
  near(cam.eye[0], 1);
  canvas.dispatch('wheel', w({ deltaY: 100, ctrlKey: true, deltaMode: 0 })); frame();
  near(cam.eye[0], 1);                                    // the pinch never pans
  near(cam.eye[2], 10 * Math.exp(0.1), 1e-6);
  orbit.pan = 0;
  prevented = 0;
  canvas.dispatch('contextmenu', w({}));
  assert.equal(prevented, 0);                             // a panless figure keeps its menu
  host.dispose();
  assert.equal(canvas.listenerCount('contextmenu'), 0);
});

test('orbit: a disabled wheel neither prevents nor accumulates — re-enabling with no update moves nothing', () => {
  const { canvas, cam, orbit, frame, host } = rig();
  let prevented = 0;
  const notch = (more) => Object.assign({ deltaMode: 0, preventDefault: () => prevented++ }, more);
  orbit.enabled = false;
  canvas.dispatch('wheel', notch({ deltaY: 300 }));
  assert.equal(prevented, 0);                             // no default suppressed while disabled
  canvas.dispatch('wheel', notch({ deltaY: 50, shiftKey: true }));
  assert.equal(prevented, 0);
  assert.equal(canvas.listenerCount('wheel'), 1);         // still listening, just inert
  orbit.enabled = true;                                   // re-enabled with no update in between
  assert.equal(frame(DT), false);
  near3(cam.eye, [0, 0, 10]);                             // neither the dolly nor the pan lane queued anything
  near3(cam.center, [0, 0, 0]);
  host.dispose();
});

test('orbit: a disabled orbit leaves the context menu alone; re-enabling suppresses it again', () => {
  const { canvas, orbit, host } = rig();
  let prevented = 0;
  const menu = () => ({ preventDefault: () => prevented++ });
  orbit.enabled = false;
  canvas.dispatch('contextmenu', menu());
  assert.equal(prevented, 0);                             // a disabled orbit never eats the menu
  orbit.enabled = true;
  canvas.dispatch('contextmenu', menu());
  assert.equal(prevented, 1);                             // a pan is bound again
  host.dispose();
  assert.equal(canvas.listenerCount('contextmenu'), 0);
});

test('orbit: an `enabled = false` followed by update(0) drops a queued notch and a draining coast', () => {
  const r = rig();
  r.canvas.dispatch('wheel', { deltaY: 300, deltaMode: 0 });
  r.orbit.enabled = false;
  r.frame(0);                                             // no time passed; the disable path still cleans up
  r.orbit.enabled = true;
  assert.equal(r.frame(DT), false);                       // nothing left to apply
  near3(r.cam.eye, [0, 0, 10]);
  r.host.dispose();

  const p = rig({ rotate: 0.01, damping: 0.5 });
  p.down(1, 100, 100); p.frame(DT);
  p.move(1, 200, 100); p.frame(DT);                       // a rate is draining
  p.up(1); p.frame(DT);
  assert.equal(p.frame(DT), true);                        // its tail is still travelling
  p.orbit.enabled = false;
  p.frame(0);
  p.orbit.enabled = true;
  assert.equal(p.frame(DT), false);
  p.host.dispose();
});

test('orbit: home drops a queued notch; disabled stops preventing the wheel', () => {
  const { canvas, cam, orbit, frame, host } = rig();
  canvas.dispatch('wheel', { deltaY: 100, deltaMode: 0 });
  orbit.home();
  near3(cam.eye, [0, 0, 10]);
  assert.equal(frame(DT), false);                          // the notch went with the drain
  near3(cam.eye, [0, 0, 10]);
  orbit.enabled = false;
  let prevented = 0;
  canvas.dispatch('wheel', { deltaY: 100, deltaMode: 0, preventDefault: () => prevented++ });
  assert.equal(prevented, 0);
  assert.equal(frame(DT), false);
  near3(cam.eye, [0, 0, 10]);
  host.dispose();
});
