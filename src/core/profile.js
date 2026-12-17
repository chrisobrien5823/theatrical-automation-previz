// Motion profiles for a single axis. Pure math, no rendering.
//
// planMove() returns a profile object:
//   { duration, distance, vPeak, shape, sample(t) -> { pos, vel, acc } }
// t is seconds since the move started; it is clamped to [0, duration].

const EPS = 1e-9;

/**
 * Point-to-point move starting and ending at rest.
 *
 * Without jMax (or with jMax = Infinity): trapezoidal, or triangular if the move is too short
 * to reach vMax. Acceleration switches instantly between +aMax, 0 and -aMax.
 *
 * With a finite jMax > 0: jerk-limited S-curve. Acceleration ramps at jMax instead of jumping,
 * so the motion eases in and out. Same vMax / aMax limits; the move takes a little longer.
 */
export function planMove(start, target, { vMax, aMax, jMax }) {
  if (!(vMax > 0) || !(aMax > 0)) throw new Error('planMove: vMax and aMax must be > 0');
  if (jMax !== undefined && jMax !== null && !(jMax > 0)) throw new Error('planMove: jMax must be > 0');

  const dist = Math.abs(target - start);
  const dir = target >= start ? 1 : -1;

  if (dist < EPS) {
    return holdProfile(target);
  }

  if (jMax > 0 && Number.isFinite(jMax)) return planSCurve(start, target, dist, dir, vMax, aMax, jMax);

  let tAcc = vMax / aMax;
  let dAcc = 0.5 * aMax * tAcc * tAcc;
  let vPeak = vMax;
  let tCruise;
  let shape;

  if (2 * dAcc >= dist) {
    // Triangular: never reaches vMax.
    vPeak = Math.sqrt(dist * aMax);
    tAcc = vPeak / aMax;
    dAcc = dist / 2;
    tCruise = 0;
    shape = 'triangle';
  } else {
    tCruise = (dist - 2 * dAcc) / vMax;
    shape = 'trapezoid';
  }

  const duration = 2 * tAcc + tCruise;
  const tDec = tAcc + tCruise; // time deceleration begins

  function sample(t) {
    if (t <= 0) return { pos: start, vel: 0, acc: 0 };
    if (t >= duration) return { pos: target, vel: 0, acc: 0 };
    let s, v, a;
    if (t < tAcc) {
      s = 0.5 * aMax * t * t;
      v = aMax * t;
      a = aMax;
    } else if (t < tDec) {
      const u = t - tAcc;
      s = dAcc + vPeak * u;
      v = vPeak;
      a = 0;
    } else {
      const u = t - tDec;
      s = dAcc + vPeak * tCruise + vPeak * u - 0.5 * aMax * u * u;
      v = vPeak - aMax * u;
      a = -aMax;
    }
    return { pos: start + dir * s, vel: dir * v, acc: dir * a };
  }

  return { duration, distance: dist, vPeak, shape, start, target, sample };
}

/**
 * Time and distance to go from rest to speed v (or v back to rest; it is symmetric) with
 * acceleration capped at aMax and jerk capped at jMax.
 *   tj: each jerk ramp (acceleration rising or falling)
 *   ta: time held at aMax (0 if v is too low to ever reach aMax)
 */
function rampTo(v, aMax, jMax) {
  let tj, ta;
  if (v * jMax >= aMax * aMax) {
    tj = aMax / jMax;
    ta = v / aMax - tj;
  } else {
    tj = Math.sqrt(v / jMax);
    ta = 0;
  }
  const time = 2 * tj + ta;
  return { tj, ta, time, dist: (v * time) / 2 }; // velocity curve is point-symmetric, so mean speed = v/2
}

/** Seconds an S-curve axis takes to build up its acceleration on a full-speed move; 0 for a trapezoid axis. */
export function jerkRampTime({ vMax, aMax, jMax }) {
  return jMax > 0 && Number.isFinite(jMax) ? rampTo(vMax, aMax, jMax).tj : 0;
}

/** A starting jerk limit for an axis switched to S-curve: full acceleration builds in 0.5 s. */
export function defaultJerk({ aMax }) {
  return aMax / 0.5;
}

/**
 * Chain constant-jerk phases [[seconds, jerk], ...] from speed v0 and acceleration a0. The state at
 * the start of each phase is integrated once up front. at(t) gives distance s, speed v and
 * acceleration a, for t in [0, duration].
 */
function jerkPhases(phases, v0 = 0, a0 = 0) {
  const segs = [];
  let t0 = 0, s = 0, v = v0, a = a0;
  for (const [dt, j] of phases) {
    if (!(dt > 0)) continue;
    segs.push({ t0, j, s, v, a });
    s += v * dt + (a * dt * dt) / 2 + (j * dt * dt * dt) / 6;
    v += a * dt + (j * dt * dt) / 2;
    a += j * dt;
    t0 += dt;
  }

  function at(t) {
    let k = segs.length - 1;
    while (k > 0 && t < segs[k].t0) k--;
    const g = segs[k];
    const u = t - g.t0;
    return {
      s: g.s + g.v * u + (g.a * u * u) / 2 + (g.j * u * u * u) / 6,
      v: g.v + g.a * u + (g.j * u * u) / 2,
      a: g.a + g.j * u,
    };
  }

  return { duration: t0, distance: s, at };
}

/**
 * Jerk-limited (S-curve) move: up to 7 phases, each with constant jerk.
 *   jerk +J, 0, -J  (accelerate to vPeak) | 0 (cruise) | -J, 0, +J (decelerate to rest)
 * Short moves drop the cruise and/or the constant-acceleration phases.
 */
function planSCurve(start, target, dist, dir, vMax, aMax, jMax) {
  let vPeak = vMax;
  let ramp = rampTo(vMax, aMax, jMax);
  let tCruise;
  if (2 * ramp.dist <= dist) {
    tCruise = (dist - 2 * ramp.dist) / vMax;
  } else {
    // Too short to reach vMax: find the peak speed whose up + down ramps cover exactly dist.
    // Ramp distance rises monotonically with v, so bisection is simple and always converges.
    let lo = 0;
    let hi = vMax;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      if (2 * rampTo(mid, aMax, jMax).dist > dist) hi = mid;
      else lo = mid;
    }
    vPeak = lo;
    ramp = rampTo(vPeak, aMax, jMax);
    tCruise = 0;
  }

  const { tj, ta } = ramp;
  const { duration, at } = jerkPhases([
    [tj, jMax],
    [ta, 0],
    [tj, -jMax],
    [tCruise, 0],
    [tj, -jMax],
    [ta, 0],
    [tj, jMax],
  ]);

  function sample(t) {
    if (t <= 0) return { pos: start, vel: 0, acc: 0 };
    if (t >= duration) return { pos: target, vel: 0, acc: 0 };
    const { s, v, a } = at(t);
    // Clamp tiny float overshoot so position never strays outside [start, target].
    return { pos: start + dir * Math.min(dist, Math.max(0, s)), vel: dir * v, acc: dir * a };
  }

  return { duration, distance: dist, vPeak, shape: 'scurve', start, target, sample };
}

/**
 * Controlled stop from the current velocity to rest, braking at up to aMax.
 *
 * Without jMax the full brake comes on at once (trapezoid axes, and the hard brakes in faults.js).
 * With a finite jMax the brake eases on and off, starting from the axis's acceleration `acc`, so an
 * S-curve axis has no jolt when STOP is pressed. That takes a little longer and travels further.
 */
export function planStop(pos, vel, { aMax, jMax }, acc = 0) {
  if (Math.abs(vel) < EPS) return holdProfile(pos);
  if (jMax > 0 && Number.isFinite(jMax)) return planSmoothStop(pos, vel, acc, aMax, jMax);
  const dir = vel > 0 ? 1 : -1;
  const speed = Math.abs(vel);
  const duration = speed / aMax;
  const target = pos + dir * (speed * speed) / (2 * aMax);

  function sample(t) {
    if (t <= 0) return { pos, vel, acc: 0 };
    if (t >= duration) return { pos: target, vel: 0, acc: 0 };
    return {
      pos: pos + vel * t - 0.5 * dir * aMax * t * t,
      vel: vel - dir * aMax * t,
      acc: -dir * aMax,
    };
  }

  return { duration, distance: Math.abs(target - pos), vPeak: speed, shape: 'stop', start: pos, target, sample };
}

/**
 * Jerk-limited stop: ramp acceleration down to -brake, hold it, ramp back to 0 just as speed hits 0.
 * An axis still speeding up gains a little more speed first, because its acceleration can't drop at once.
 */
function planSmoothStop(pos, vel, acc, aMax, jMax) {
  const dir = vel > 0 ? 1 : -1;
  const v0 = Math.abs(vel);
  const a0 = dir * acc; // > 0 speeding up, < 0 already slowing down
  const easeOff = (a0 * a0) / (2 * jMax); // speed change while a0 ramps to 0

  let phases;
  if (a0 < 0 && v0 <= easeOff) {
    // Already in the last ease-off of its move: finish it. (v0 = easeOff up to rounding, and this
    // jerk lands speed and acceleration on 0 together without ever reversing.)
    phases = [[(2 * v0) / -a0, (a0 * a0) / (2 * v0)]];
  } else {
    // Going a0 -> -brake -> 0 changes speed by easeOff - brake^2 / J, and that must equal -v0.
    // If the brake this needs is over the limit, hold at the limit to lose the rest.
    const peak = Math.sqrt(jMax * (v0 + easeOff));
    const brake = Math.min(peak, Math.max(aMax, -a0));
    const hold = brake < peak ? (v0 + easeOff - (brake * brake) / jMax) / brake : 0;
    phases = [
      [(a0 + brake) / jMax, -jMax],
      [hold, 0],
      [brake / jMax, jMax],
    ];
  }

  const { duration, distance, at } = jerkPhases(phases, v0, a0);
  const target = pos + dir * distance;

  function sample(t) {
    if (t <= 0) return { pos, vel, acc };
    if (t >= duration) return { pos: target, vel: 0, acc: 0 };
    const { s, v, a } = at(t);
    return { pos: pos + dir * s, vel: dir * Math.max(0, v), acc: dir * a };
  }

  return { duration, distance, vPeak: v0 + (a0 > 0 ? easeOff : 0), shape: 'stop', start: pos, target, sample };
}

function holdProfile(pos) {
  return {
    duration: 0,
    distance: 0,
    vPeak: 0,
    shape: 'hold',
    start: pos,
    target: pos,
    sample: () => ({ pos, vel: 0, acc: 0 }),
  };
}
