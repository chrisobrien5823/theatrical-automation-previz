import { describe, it, expect } from 'vitest';
import demo from '../src/shows/demo.json';
import { loadShow } from '../src/core/show.js';
import { Simulator } from '../src/core/simulator.js';
import { preflightCue, PREFLIGHT_DT } from '../src/core/preflight.js';
import { checkClearance } from '../src/core/clearance.js';
import { ClearanceWatch } from '../src/core/liveClearance.js';

/** Play one cue the way the app's frame loop does: GO, then whole sim steps until idle. */
function playLive(show, positions, cueIndex, hooks) {
  const sim = new Simulator(show, { positions, cueIndex });
  const watch = new ClearanceWatch(show, hooks);
  watch.attach(sim);
  sim.go();
  for (let i = 0; i < 100000 && sim.state !== 'idle'; i++) sim.step(PREFLIGHT_DT);
  return { sim, watch };
}

// A cart on a sideways track drives toward a fixed flat and stops just short of it.
function cartShow(clearance, target = 1.8) {
  return loadShow({
    clearance,
    axes: [{ id: 'x', type: 'linear', direction: [1, 0, 0], home: 0, min: 0, max: 5, vMax: 1, aMax: 1 }],
    pieces: [
      { id: 'cart', name: 'Cart', mount: 'x', offset: [0, 0.5, 0], size: [1, 1, 1] },
      { id: 'flat', name: 'Flat', offset: [3, 0.5, 0], size: [1, 1, 1] },
    ],
    cues: [{ id: '1', moves: [{ axis: 'x', target }] }],
  }).show;
}

describe('Simulator.onStep', () => {
  it('runs after every step, before cueComplete, with the final pose in place', () => {
    const { show } = loadShow({
      axes: [{ id: 'x', type: 'linear', home: 0, min: -10, max: 10, vMax: 1, aMax: 1 }],
      pieces: [],
      cues: [{ id: '1', moves: [{ axis: 'x', target: 2 }] }],
    });
    const sim = new Simulator(show);
    const order = [];
    let steps = 0;
    sim.on((e) => order.push(e.type));
    const off = sim.onStep((s) => {
      steps++;
      order.push(`step ${s.state} ${s.positions().x.toFixed(3)}`);
    });
    sim.go();
    while (sim.state !== 'idle') sim.step(0.01);
    expect(order.at(-2)).toBe('step running 2.000'); // the last step is seen while the cue is still running
    expect(order.at(-1)).toBe('cueComplete');
    expect(steps).toBe(order.length - 2); // one call per step; event listeners get no step events
    off();
    sim.reset();
    sim.go();
    sim.step(0.01);
    expect(steps).toBe(order.filter((t) => t.startsWith('step')).length); // unsubscribed: not called
  });
});

describe('ClearanceWatch (live) matches preflight', () => {
  it('every demo cue, chained from preset, finds the same windows as preflight', () => {
    const { show } = loadShow(demo);
    let pos = Object.fromEntries(show.axes.map((a) => [a.id, a.home]));
    for (let i = 0; i < show.cues.length; i++) {
      const pre = preflightCue(show, pos, i);
      const { sim, watch } = playLive(show, pos, i);
      expect(watch.tracker.closed, `cue ${pre.cueId}`).toEqual(pre.conflicts);
      expect(watch.tracker.open.size).toBe(0);
      expect(sim.positions()).toEqual(pre.endPositions);
      if (pre.cueId === '3') expect(watch.tracker.closed).toHaveLength(1); // the near-miss, live too
      pos = pre.endPositions;
    }
  });

  it('checks the step that ends a cue: a gap that only closes in on the last 10 ms is caught', () => {
    // Find the cart's gap at the last two steps, then set the clearance between them, so only the
    // final pose is inside it. Before the watch, live playback skipped that step; preflight never did.
    const probe = cartShow(0.1);
    const gaps = [];
    const sim = new Simulator(probe);
    sim.onStep((s) => gaps.push(checkClearance({ ...probe, clearance: 10 }, s.positions())[0].gap));
    sim.go();
    while (sim.state !== 'idle') sim.step(PREFLIGHT_DT);
    const [g1, g2] = gaps.slice(-2);
    expect(g2).toBeCloseTo(0.2, 9); // flat face at 2.5, cart face at 1.8 + 0.5
    expect(g1).toBeGreaterThan(g2);

    const show = cartShow((g1 + g2) / 2);
    const pre = preflightCue(show, { x: 0 }, 0);
    expect(pre.conflicts).toHaveLength(1);

    const samples = [];
    const flushed = [];
    const { watch } = playLive(show, { x: 0 }, 0, {
      onSample: ({ cueTime, opened }) => opened.length && samples.push(cueTime),
      onFlush: ({ windows }) => flushed.push(...windows),
    });
    expect(watch.tracker.closed).toEqual(pre.conflicts);
    const [w] = watch.tracker.closed;
    expect(w.tStart).toBe(w.tEnd); // a one-sample window: the final pose
    expect(w.minGap).toBeCloseTo(0.2, 9);
    expect(samples).toEqual([w.tStart]); // opened on the last sample
    expect(flushed).toEqual([w]); // and closed by cueComplete
  });

  it('checks a STOP ramp down to rest, and stops checking while muted', () => {
    // Aimed through the flat, then STOPped at 2.1 s (x = 1.6, 0.4 m clear): the 0.5 m braking
    // ramp carries the cart into the flat, and only the ramp's steps can see that.
    const show = cartShow(0.25, 4.5);
    const sim = new Simulator(show);
    const watch = new ClearanceWatch(show);
    watch.attach(sim);
    sim.go();
    for (let i = 0; i < 210; i++) sim.step(PREFLIGHT_DT);
    expect(watch.tracker.open.size).toBe(0);
    sim.stop();
    while (sim.state !== 'idle') sim.step(PREFLIGHT_DT);
    expect(sim.positions().x).toBeCloseTo(2.1, 6);
    expect(watch.tracker.closed).toHaveLength(1);
    expect(watch.tracker.closed[0].severity).toBe('contact');
    expect(watch.tracker.closed[0].tEnd).toBeCloseTo(sim.cueTime, 9); // open to the rest pose

    const near = cartShow(0.25); // stops 0.2 m short: inside the clearance at rest
    const quiet = new Simulator(near);
    const muted = new ClearanceWatch(near);
    muted.attach(quiet);
    quiet.go();
    muted.muted = true;
    while (quiet.state !== 'idle') quiet.step(PREFLIGHT_DT);
    expect(muted.tracker.closed).toEqual([]); // only the t = 0 sample was taken, and it was clear
  });

  it('detach stops both the event and step listeners', () => {
    const show = cartShow(0.25);
    const sim = new Simulator(show);
    const watch = new ClearanceWatch(show);
    const detach = watch.attach(sim);
    detach();
    sim.go();
    while (sim.state !== 'idle') sim.step(PREFLIGHT_DT);
    expect(watch.tracker.closed).toEqual([]);
    expect(watch.tracker.open.size).toBe(0);
  });
});
