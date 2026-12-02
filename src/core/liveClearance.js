// Live clearance tracking: the same 10 ms samples preflight takes, gathered while a cue plays.
//
// It owns one ConflictTracker per cue and listens to the simulator itself, so the app's frame
// loop only steps the sim. The step hook (sim.onStep) runs before a step's cueComplete / stopped /
// faulted event, so the final pose of every cue is checked, exactly as preflight checks it.

import { buildPairs, checkClearance, ConflictTracker } from './clearance.js';

const ENDS = new Set(['cueComplete', 'stopped', 'faulted']);

export class ClearanceWatch {
  /**
   * @param show   loaded show (loadShow)
   * @param hooks  optional callbacks, all called synchronously:
   *   onSample({ cue, cueTime, opened, closed, open })  after every checked sample
   *   onFlush({ cue, windows })                          when a cue ends and its open windows close
   * @param opts.pairs  prebuilt piece pairs (buildPairs), shared with the rest of the app
   */
  constructor(show, hooks = {}, { pairs = buildPairs(show) } = {}) {
    this.show = show;
    this.pairs = pairs;
    this.hooks = hooks;
    this.tracker = new ConflictTracker();
    /** While true, steps are not checked (the app fast-forwards a STOP ramp to RESET or reload). */
    this.muted = false;
  }

  /**
   * Listen to a simulator. Attach it before any listener that reads `tracker` on cueComplete /
   * stopped (listeners run in order), so the cue's windows are already closed by then.
   * Returns a function that detaches it.
   */
  attach(sim) {
    const offEvent = sim.on((ev) => this.onEvent(ev, sim));
    const offStep = sim.onStep(() => this.onStep(sim));
    return () => {
      offEvent();
      offStep();
    };
  }

  onEvent(ev, sim) {
    if (ev.type === 'cueStart') {
      this.tracker = new ConflictTracker(); // a cue is judged on its own
      this.sample(ev.cue, sim.positions(), 0);
    } else if (ENDS.has(ev.type)) {
      const windows = this.tracker.flush();
      this.hooks.onFlush?.({ cue: ev.cue, windows });
    }
  }

  onStep(sim) {
    if (this.muted || !sim.activeCue) return;
    if (sim.state !== 'running' && sim.state !== 'stopping') return;
    this.sample(sim.activeCue, sim.positions(), sim.cueTime);
  }

  sample(cue, positions, cueTime) {
    const hits = checkClearance(this.show, positions, this.pairs);
    const { opened, closed } = this.tracker.update(hits, cue.id, cueTime);
    this.hooks.onSample?.({ cue, cueTime, opened, closed, open: this.tracker.open });
  }
}
