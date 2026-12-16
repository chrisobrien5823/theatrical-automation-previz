// Bootstrap: project (show JSON + optional model) -> simulator -> scene -> UI -> render loop.

// Self-hosted face (bundled, so the offline and single-file builds carry it): Hanken Grotesk
// for everything, with tabular figures wherever a number changes or lines up.
import '@fontsource/hanken-grotesk/latin-400.css';
import '@fontsource/hanken-grotesk/latin-500.css';
import '@fontsource/hanken-grotesk/latin-600.css';
import '@fontsource/hanken-grotesk/latin-700.css';
import './styles.css';
import demoShow from './shows/demo.json';
import { loadShow } from './core/show.js';
import { Simulator } from './core/simulator.js';
import { piecePoses, mountChain } from './core/rig.js';
import { buildPairs, checkClearance, ConflictTracker, pieceClosestPoints } from './core/clearance.js';
import { preflightShow, createPreflightJob } from './core/preflight.js';
import { createCueScrubber, timelineMarks } from './core/scrub.js';
import { modelPositions } from './core/edit.js';
import { sceneParts, diffScene } from './core/sceneDiff.js';
import { QUALITY_LEVELS, createQualityGovernor, parseQualityParam } from './core/quality.js';
import { createAttract, attractCueIndex, parseBoothParam } from './core/attract.js';
import { pickDrill } from './core/drills.js';
import { createScene, CAMERA_PRESETS } from './render/scene.js';
import { createPieces } from './render/pieces.js';
import { createPicking } from './render/picking.js';
import { createGapMarker } from './render/gapMarker.js';
import { History, describeEdit } from './core/history.js';
import { ModelView } from './model/modelView.js';
import { readModelFiles, isModelFile } from './model/import.js';
import { saveProject, loadProject, download, autosave, loadAutosave, clearAutosave, exportGlb } from './model/project.js';
import { createCueList } from './ui/cuelist.js';
import { createReadouts } from './ui/readouts.js';
import { createLog } from './ui/log.js';
import { formatGap, formatClearance, spokenGap, spokenClearance, esc, unitOf } from './ui/format.js';
import { icon } from './ui/icons.js';
import { createAxisBus } from './ui/axisBus.js';
import { createTimeline } from './ui/timeline.js';
import { runWhenIdle } from './ui/idleJob.js';
import { writeText, writeData, writeStyle } from './ui/domWrite.js';
import { selectTabButton, tabKeydown } from './ui/tabs.js';
import { createRigPanel } from './ui/editor/rigPanel.js';
import { openImportDialog } from './ui/editor/importDialog.js';
import sampleSetUrl from '../samples/test-set.glb?url';

const SIM_STEP = 0.01; // fixed 10 ms sim step, same as preflight, so live and predicted results agree

const $ = (id) => document.getElementById(id);
// Built first: it creates the #progressBar fill that `ui.progress` points at.
const timeline = createTimeline($('timeline'), { onScrub: scrubTo, onExit: endPreview });
const ui = {
  go: $('go'),
  stop: $('stop'),
  reset: $('reset'),
  standby: $('standby'),
  progress: $('progressBar'),
  showName: $('showName'),
  hud: document.querySelector('.hud'),
  hudCue: $('hudCue'),
  hudTime: $('hudTime'),
  lamp: $('statusLamp'),
  stateWord: $('statusWord'),
  standbyLamp: $('standbyLamp'),
  standbyNote: $('standbyNote'),
  alert: $('alert'),
  caught: $('caught'),
  announce: $('announce'),
  speed: $('speed'),
  drill: $('drill'),
  faultBar: $('faultBar'),
  runPanel: $('runPanel'),
  rigPanel: $('rigPanel'),
};

const view = createScene($('viewport'));
const gapMarker = createGapMarker(view, $('stage'));
const axisBus = createAxisBus($('axisBus'));
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

// Keep the camera's aim in the part of the stage the overlays leave clear. On a phone everything that
// covers the stage is docked at the top (HUD, axis bus, then one bar for the conflict alert / Caught
// card), the camera control lives in the panel footer, and the bottom of the stage is free. On a laptop
// the alert sits low and the camera control sits bottom-left.
const phoneLayout = window.matchMedia('(max-width: 820px)');
const camsEl = $('cams');
const camsHome = $('stage');
function placeCams() {
  const dest = phoneLayout.matches ? document.querySelector('.panel-foot') : camsHome;
  if (camsEl.parentElement !== dest) dest.appendChild(camsEl);
}
function updateViewInsets() {
  placeCams();
  const top = document.querySelector('.stage-top').getBoundingClientRect().height;
  $('stage').style.setProperty('--stage-top-h', `${top}px`);
  if (phoneLayout.matches) {
    // The docked bar has a fixed slot (--dock-h) whether or not it is showing, so the aim does not jump
    // when a conflict opens; measure it when it is up, otherwise read the slot.
    const msgs = document.querySelector('.stage-msgs');
    const slot = msgs.offsetHeight || parseFloat(getComputedStyle(msgs).getPropertyValue('--dock-h')) || 0;
    view.setInsets(top + slot, 16);
  } else {
    view.setInsets(top, camsEl.offsetHeight + 24 + 52); // the control plus its margin, and room for the alert above it
  }
}
placeCams(); // right away, not on the first observer tick: the stage must not paint with the control over it
new ResizeObserver(updateViewInsets).observe(document.querySelector('.stage-top'));
phoneLayout.addEventListener('change', updateViewInsets);
const cueList = createCueList($('cueList'), {
  onSelect: (i) => standbyCue(i),
  onHint: () => toast('Hold a cue to put it in standby.'),
});
const readouts = createReadouts($('axes'));
const log = createLog($('log'), $('logCount'), { onJump: (i) => loadStateBefore(i), clearance: () => show?.clearance ?? null });

let project = { raw: demoShow, source: null };
let show, sim, pairs, pieces, modelView, tracker, preflight, stateBefore;
let attractIndex = -1; // the cue the booth loop replays: the first one preflight flags when run from home
let builtParts = null; // sceneParts() of the show the current meshes were built from
let hits = [];
let ran = new Set(); // cue indices that actually ran since the last reset (the rest before standby were skipped)
let clashed = new Set(); // the ones among them that were caught inside clearance (their DONE reads DONE / CLASH)
let halted = null; // cue that was STOPped mid-move; axes are parked short of its targets until GO / RESET
let preview = null; // { index, scrubber, t }: the timeline is scrubbing the standby cue (idle only); the stage shows that moment
let caught = null; // { cueIndex, w }: the worst clearance conflict of the last cue, shown until the next GO / RESET
let framedThisCue = false; // the camera swings to the first conflict of a cue, once
let drillKind = ''; // operator training: '' (off), 'any', 'stall', 'overshoot' or 'estop'
let faultSince = null; // performance.now() when the drill's fault tripped (for the response time)
let faulted = null; // { cue, fault, since }: a drill fault is holding the show until it is cleared
let speed = 1;
let mode = 'run';
let boxesVisible = true;
let selection = { path: null, pieceId: null };
const history = new History(); // Rig edits since the project was opened

// ---------- App API (used by the Rig-mode editor) ----------

const app = {
  get raw() {
    return project.raw;
  },
  get source() {
    return project.source;
  },
  get show() {
    return show;
  },
  get sim() {
    return sim;
  },
  get preflight() {
    return preflight;
  },
  get selection() {
    return selection;
  },
  get boxesVisible() {
    return boxesVisible;
  },
  log,
  toast,
  load,
  /** Apply an edited show document to the current project, keeping axis positions. Undoable. */
  apply(raw, opts = {}) {
    const before = project.raw;
    if (!load(raw, project.source, { keep: true, ...opts })) return false;
    history.record(before, project.raw, describeEdit(before, project.raw));
    return true;
  },
  get history() {
    return history;
  },
  undo,
  redo,
  select(sel) {
    selection = { path: sel.path ?? null, pieceId: sel.pieceId ?? null };
    updateOutline();
    rig.rerender();
  },
  setPositions(positions) {
    if (sim.state !== 'idle') return;
    sim.load(positions, sim.cueIndex);
  },
  setBoxesVisible(v) {
    boxesVisible = v;
    pieces.setBoxesVisible(mode === 'rig' && v);
  },
  setMode,
  openFilePicker() {
    $('fileInput').click();
  },
  /** Import the bundled CAD-style sample set (millimetres, Z-up), so Rig mode can be tried without a model. */
  async openSample() {
    try {
      toast('Loading the sample set…');
      const blob = await (await fetch(sampleSetUrl)).blob();
      await openFiles([new File([blob], 'test-set.glb', { type: 'model/gltf-binary' })]);
    } catch (err) {
      toast(`Could not load the sample set: ${err.message}`);
    }
  },
  frameModel() {
    if (modelView) view.frameBounds(modelView.bounds());
  },
};

const rig = createRigPanel(ui.rigPanel, app);
const picking = createPicking(view, {
  enabled: () => mode === 'rig',
  targets: () => [pieces.group, ...(modelView ? [modelView.root] : [])],
  onPick: (obj) => {
    if (!obj) return app.select({});
    const pieceId = pieces.pieceIdOf(obj);
    const piece = pieceId ? show.pieces.find((p) => p.id === pieceId) : null;
    app.select({ pieceId, path: piece ? piece.node : (modelView?.pathOf(obj) ?? null) });
  },
});

// ---------- Project loading ----------

/**
 * Load a show document (+ optional model scene).
 * opts.keep    keep axis positions, cue pointer and log (used for edits)
 * opts.quiet   don't log or autosave (import preview)
 * opts.standby cue index to standby after loading
 */
function load(raw, source, { keep = false, quiet = false, standby } = {}) {
  let result;
  try {
    result = loadShow(raw);
  } catch (err) {
    if (keep) toast(err.message.replace(/^Show file has \d+ error\(s\):\n- /, ''));
    else {
      log.info(`Could not load show: ${err.message}`);
      selectTab('log');
    }
    return false;
  }

  if (keep && sim) settleSim();
  const prevPositions = keep && sim ? sim.positions() : null;
  const prevIndex = keep && sim ? sim.cueIndex : 0;

  const sameSource = project.source === source;
  project = { raw, source };
  show = result.show;
  const atModel = modelPositions(show);
  // An edit only rebuilds the pieces it changed (often none). Poses still follow the new show:
  // frame() applies them from core every frame.
  const parts = sceneParts(show);
  const modelPoses = piecePoses(show, atModel);
  const diff = keep && pieces && sameSource ? diffScene(builtParts, parts) : { rebuild: true };
  if (diff.rebuild) {
    pieces?.dispose();
    modelView = source && show.model ? new ModelView(source, show.model) : null;
    pieces = createPieces(view.scene, show, modelView, modelPoses);
    pieces.setBoxesVisible(mode === 'rig' && boxesVisible);
  } else {
    pieces.patch(show, modelPoses, diff);
  }
  builtParts = parts;
  pairs = buildPairs(show);

  // Model projects start with axes where the drawing shows them; edits keep current positions.
  let positions;
  if (prevPositions) positions = Object.fromEntries(show.axes.map((a) => [a.id, prevPositions[a.id] ?? a.modelPosition]));
  else if (source) positions = atModel;
  sim = new Simulator(show, { positions, cueIndex: Math.min(standby ?? prevIndex, show.cues.length) });
  sim.on(onSimEvent);
  tracker = new ConflictTracker();
  hits = [];
  halted = null;
  caught = null;
  preview = null;
  if (!keep) {
    ran = new Set();
    clashed = new Set();
    history.clear(); // a different project (or the demo, or an import preview): old steps don't apply
  }

  // State of the stage before each cue when the show is run in order from home (for "jump to cue").
  const home = Object.fromEntries(show.axes.map((a) => [a.id, a.home]));
  const chain = preflightShow(show, home, 0, { pairs });
  stateBefore = chain.map((r, i) => (i === 0 ? home : chain[i - 1].endPositions));
  preflight = chain;
  attractIndex = attractCueIndex(chain);
  faulted = null;
  dealDrill(); // a new Simulator starts with nothing armed

  ui.showName.textContent = show.name;
  document.title = `${show.name} · Stage Previz`;
  cueList.setShow(show);
  readouts.setShow(show);
  axisBus.setShow(show);
  if (!keep) {
    log.clear();
    if (!quiet) {
      for (const w of result.warnings) log.info(`Show warning: ${w}`);
      log.info(`Loaded "${show.name}": ${show.axes.length} axes, ${show.pieces.length} pieces, ${show.cues.length} cues, clearance ${formatClearance(show.clearance)}. Checked every 10 ms of show time at any playback speed.`);
    }
  } else {
    for (const w of result.warnings) toast(w);
  }
  refreshPreflight();
  refreshUi();

  // Drop a selection that no longer exists.
  if (selection.pieceId && !show.pieces.some((p) => p.id === selection.pieceId)) selection.pieceId = null;
  if (!keep) selection = { path: null, pieceId: null };
  updateOutline();
  rig.rerender();
  if (!quiet) scheduleAutosave();
  return true;
}

function applyPreflight(fresh) {
  preflight = preflight.map((old, i) => fresh[i] ?? old);
  cueList.setPreflight(fresh.map((r, i) => r ?? preflight[i]));
  syncTimeline();
}

let cancelPreflightSweep = () => {};

/** Re-sweep now, blocking. For loads and button presses, where nothing is moving and badges must be right at once. */
function refreshPreflight() {
  cancelPreflightSweep();
  applyPreflight(preflightShow(show, sim.positions(), sim.cueIndex, { pairs }));
}

/** Re-sweep in idle time, so finishing a cue does not stall the frame. Any newer sweep cancels this one. */
function refreshPreflightIdle() {
  cancelPreflightSweep();
  const job = createPreflightJob(show, sim.positions(), sim.cueIndex, { pairs });
  cancelPreflightSweep = runWhenIdle(job, () => {
    applyPreflight(job.results);
    refreshUi();
  });
}

let preflightTimer = null;
function refreshPreflightSoon() {
  cancelPreflightSweep(); // the axes just moved, so a sweep in progress is out of date
  clearTimeout(preflightTimer);
  preflightTimer = setTimeout(refreshPreflightIdle, 200);
}

function loadStateBefore(i, { quiet = false } = {}) {
  if (!sim || sim.state !== 'idle' || !stateBefore[i]) return;
  sim.load(stateBefore[i], i);
  caught = null;
  // The stage now looks exactly as if Q1 … Q(i-1) had run in order from home.
  ran = new Set(show.cues.slice(0, i).map((_, k) => k));
  clashed = new Set();
  if (!quiet) log.info(`Loaded the stage as it stands before Q${show.cues[i].id}. GO to replay it.`);
  refreshUi();
}

/** Put a cue in standby from the cue list. Axes stay where they are; cues jumped over count as skipped. */
function standbyCue(i) {
  if (!sim) return;
  if (sim.state === 'faulted') return toast('The show is held by a fault. Clear it first.');
  if (sim.state !== 'idle') return toast('The cue list is locked while a cue runs. STOP first.');
  const from = sim.cueIndex;
  if (i === from || !sim.standby(i)) return;
  const cue = show.cues[i];
  if (i > from) {
    const span = from === i - 1 ? `Q${show.cues[from].id}` : `Q${show.cues[from].id}–Q${show.cues[i - 1].id}`;
    log.info(`Standby Q${cue.id}, skipped ${span}. Axes stay where they are; preflight now runs from here.`);
  } else {
    log.info(`Standby Q${cue.id} (back). Axes stay where they are; preflight now runs from here.`);
  }
  for (const k of [...ran]) if (k >= i) ran.delete(k);
  refreshUi();
}

function updateOutline() {
  let obj = null;
  if (mode === 'rig') {
    if (selection.pieceId) obj = pieces.holder(selection.pieceId);
    else if (selection.path != null && modelView) obj = modelView.node(selection.path);
  }
  picking.outline(obj);
}

// ---------- Undo / redo (Rig edits) ----------

/** Swap in a document from history. Axis positions and the standby cue stay where they are. */
function loadFromHistory(raw) {
  return load(raw, project.source, { keep: true });
}

function undo() {
  if (sim.state !== 'idle') return toast('Undo waits until the cue finishes. STOP first.');
  const label = history.undo(project.raw, loadFromHistory);
  if (label) toast(`Undid: ${label}`);
}

function redo() {
  if (sim.state !== 'idle') return toast('Redo waits until the cue finishes. STOP first.');
  const label = history.redo(project.raw, loadFromHistory);
  if (label) toast(`Redid: ${label}`);
}

// ---------- Autosave ----------

let autosaveTimer = null;
let glbCache = { source: null, glb: null };
function scheduleAutosave() {
  // The bundled demo is never autosaved; anything imported or edited is.
  if (project.raw === demoShow) return;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(async () => {
    try {
      if (project.source && glbCache.source !== project.source) {
        glbCache = { source: project.source, glb: await exportGlb(project.source) };
      }
      await autosave(project.raw, project.source ? glbCache.glb : null);
    } catch {
      // best-effort
    }
  }, 800);
}

// ---------- Simulator events ----------

function onSimEvent(ev) {
  const cue = ev.cue;
  preview = null; // GO, STOP, RESET, standby or a jog: the stage is live again, from the real positions
  switch (ev.type) {
    case 'cueStart': {
      tracker = new ConflictTracker();
      halted = null;
      caught = null;
      framedThisCue = false;
      clashed.delete(show.cues.indexOf(cue)); // a re-run is judged on its own
      log.info(sim.cueDuration >= 0.05 ? `GO Q${cue.id} ${cue.name} (${sim.cueDuration.toFixed(1)} s)` : `GO Q${cue.id} ${cue.name} (instant: axes already in position)`);
      trackHits(checkClearance(show, sim.positions(), pairs), cue, 0);
      break;
    }
    case 'cueComplete':
      closeWindows();
      ran.add(show.cues.indexOf(cue));
      setCaught(cue);
      log.info(`Q${cue.id} complete`);
      refreshPreflightIdle();
      break;
    case 'stopping':
      log.info(`STOP during Q${cue.id} at t=${ev.cueTime.toFixed(2)} s`);
      break;
    case 'stopped':
      closeWindows();
      halted = cue;
      setCaught(cue);
      log.info(`Axes at rest, short of Q${cue.id}'s targets. GO re-runs Q${cue.id} from here.`);
      refreshPreflightIdle();
      break;
    case 'fault': {
      const sentence = faultSentence(ev.fault, cue);
      log.info(`FAULT: ${sentence}`);
      announce(`Fault. ${sentence}`);
      if (ev.fault.type === 'overshoot') toast(sentence); // a warning: the axis creeps back and the cue completes
      else faultSince = performance.now();
      break;
    }
    case 'faulted':
      closeWindows();
      faulted = { cue, fault: ev.fault, since: faultSince ?? performance.now() };
      setCaught(cue);
      log.info(`Show held in Q${cue.id}. Clear the fault, then GO re-runs Q${cue.id} from where the axes stopped.`);
      refreshPreflightIdle();
      break;
    case 'faultCleared':
      if (!faulted) break; // cleared by RESET or an edit (settleSim), not by the operator
      log.info(`Fault cleared ${((performance.now() - faulted.since) / 1000).toFixed(1)} s after it tripped. GO re-runs Q${faulted.cue.id}.`);
      halted = faulted.cue; // axes are short of its targets, like after a STOP
      faulted = null;
      break;
    case 'reset':
      faulted = null;
      halted = null;
      caught = null;
      ran = new Set();
      clashed = new Set();
      log.info('RESET: all axes home, standby Q' + (show.cues[0]?.id ?? '—'));
      refreshPreflight();
      break;
    case 'load':
      halted = null;
      caught = null;
      refreshPreflightSoon(); // jogging fires this on every slider tick
      break;
    case 'standby':
      halted = null;
      caught = null;
      refreshPreflight();
      break;
    case 'endOfShow':
      log.info('End of cue list. RESET to start over.');
      break;
  }
  refreshUi();
}

function trackHits(stepHits, cue, cueTime) {
  const { opened, closed } = tracker.update(stepHits, cue.id, cueTime);
  const cueIndex = show.cues.indexOf(cue);
  for (const w of opened) {
    log.conflictOpened(w, cueIndex);
    announce(`Clearance conflict in Q${w.cueId}: ${w.aName} and ${w.bName} inside the ${spokenClearance(show.clearance)} clearance.`);
    if (!framedThisCue) framedThisCue = frameConflict(w);
  }
  for (const w of closed) log.conflictUpdated(w, true);
  for (const w of tracker.open.values()) log.conflictUpdated(w, false);
}

function closeWindows() {
  for (const w of tracker.flush()) log.conflictUpdated(w, true);
}

/** After a cue ends (or is stopped), keep its worst conflict on screen until the next GO / RESET. */
function setCaught(cue) {
  const windows = tracker.closed.filter((w) => w.cueId === cue.id);
  if (!windows.length) return;
  const w = windows.reduce((a, b) => (b.minGap < a.minGap ? b : a));
  caught = { cueIndex: show.cues.indexOf(cue), w, more: windows.length - 1 };
  clashed.add(caught.cueIndex);
  announce(
    `Caught in Q${cue.id}: ${w.aName} and ${w.bName} ${w.severity === 'contact' ? 'made contact' : `came within ${spokenGap(w.minGap)}`}. Clearance is ${spokenClearance(show.clearance)}.`,
  );
}

/** Swing the camera side-on to a gap that just opened, unless the user is steering or prefers less motion. */
function frameConflict(w) {
  if (reducedMotion.matches) return true;
  const a = show.pieces.find((p) => p.id === w.a);
  const b = show.pieces.find((p) => p.id === w.b);
  const pts = a && b && pieceClosestPoints(show, sim.positions(), a, b);
  if (!pts) return false;
  const mid = { x: (pts.a[0] + pts.b[0]) / 2, y: (pts.a[1] + pts.b[1]) / 2, z: (pts.a[2] + pts.b[2]) / 2 };
  const dir = { x: pts.b[0] - pts.a[0], y: pts.b[1] - pts.a[1], z: pts.b[2] - pts.a[2] };
  const moved = view.focusGap(mid, dir);
  if (moved) setActiveCam(null);
  return true;
}

function announce(text) {
  ui.announce.textContent = '';
  // A fresh text node after a tick makes screen readers read it even when the text repeats.
  setTimeout(() => (ui.announce.textContent = text), 30);
}

function replayCaught() {
  if (!caught || sim.state !== 'idle') return;
  const i = caught.cueIndex;
  loadStateBefore(i);
  go();
}

// ---------- Transport ----------

function go() {
  sim?.go();
}
function stop() {
  sim?.stop();
}
function reset() {
  if (!sim) return;
  settleSim(); // finish any ramp instantly so RESET always works, then home
  sim.reset();
  dealDrill(); // a fresh surprise for the next run-through
  readouts.clearTraces();
}

/** A cue is in motion (running or ramping down). Not idle, and not held by a fault either. */
function isLive() {
  return sim.state === 'running' || sim.state === 'stopping';
}

/** Bring the sim to rest at once (RESET, edits): finish any ramp instantly and drop a fault hold. */
function settleSim() {
  if (sim.state === 'running') sim.stop();
  while (isLive()) sim.step(SIM_STEP);
  faulted = null; // not the operator's clear: no response time is logged
  if (sim.state === 'faulted') sim.clearFault();
}

// ---------- Operator training: fault drills ----------

/** Arm one random fault of the chosen kind for this run-through (src/core/drills.js), or none. */
function dealDrill() {
  const fault = drillKind ? pickDrill(show, { kind: drillKind, startPositions: stateBefore }) : null;
  sim.armFaults(fault ? [fault] : []);
  return fault;
}

function faultSentence(f, cue) {
  const def = show.axes.find((a) => a.id === f.axis);
  const name = def?.name ?? f.axis;
  const at = f.at != null ? ` at ${f.at.toFixed(2)} s` : '';
  if (f.type === 'stall') return `${name} drive tripped${at} in Q${cue.id}.`;
  if (f.type === 'estop') return `E-stop opened${at} in Q${cue.id}: every axis braked.`;
  const by = f.amount != null && def ? ` by ${f.amount.toFixed(def.type === 'rotary' ? 1 : 2)} ${unitOf(def).pos}` : '';
  return `${name} overshot its target${by} in Q${cue.id} and crept back.`;
}

function clearFault() {
  if (sim?.state === 'faulted') sim.clearFault();
}

let faultBarFor = null;
function renderFaultBar() {
  if (faulted === faultBarFor) return;
  faultBarFor = faulted;
  ui.faultBar.hidden = !faulted;
  if (!faulted) return ui.faultBar.replaceChildren();
  ui.faultBar.innerHTML = `<p><b>Show held.</b> ${esc(faultSentence(faulted.fault, faulted.cue))}</p><button type="button" class="btn-small primary">Clear fault</button>`;
  ui.faultBar.querySelector('button').addEventListener('click', clearFault);
}

ui.drill.addEventListener('change', () => {
  drillKind = ui.drill.value;
  if (!sim) return;
  dealDrill();
  const label = ui.drill.selectedOptions[0].textContent.toLowerCase();
  log.info(drillKind ? `Fault drills on (${label}): one surprise fault lands mid-move somewhere in the show. RESET deals a new one.` : 'Fault drills off.');
});

ui.go.addEventListener('click', go);
ui.stop.addEventListener('click', stop);
ui.reset.addEventListener('click', reset);
ui.speed.addEventListener('change', () => (speed = Number(ui.speed.value)));

window.addEventListener('keydown', (e) => {
  if (e.target.closest('input, select, textarea, summary')) return; // text fields keep their own undo
  if (document.querySelector('.modal-wrap')) return;
  // Ctrl/Cmd+Z undoes, Ctrl/Cmd+Shift+Z or Ctrl+Y redoes, in Rig mode only (Run mode edits nothing).
  if (mode === 'rig' && (e.ctrlKey || e.metaKey) && !e.altKey && (e.code === 'KeyZ' || e.code === 'KeyY')) {
    e.preventDefault();
    if (e.code === 'KeyY' || e.shiftKey) redo();
    else undo();
    return;
  }
  // Space is GO everywhere in Run mode, like a show-control desk. In the Rig panel, tabs and footer
  // it keeps its normal meaning so keyboard users can press the focused button.
  if (e.code === 'Space' && e.target.closest?.('#rigPanel, [role="tablist"], .cams, .panel-foot, .chip')) return;
  if (e.code === 'Space') {
    e.preventDefault();
    go();
  } else if (e.code === 'Escape') {
    if (preview && sim.state === 'idle') endPreview();
    else stop();
  } else if (e.code === 'KeyR' && !e.ctrlKey && !e.metaKey) {
    reset();
  }
});

// ---------- Modes, tabs, cameras ----------

// Rig mode needs room for the panel and precise pointing; phones and narrow windows stay in Run.
const rigFits = window.matchMedia('(min-width: 821px) and (min-height: 521px)');
rigFits.addEventListener('change', () => {
  if (!rigFits.matches && mode === 'rig') {
    setMode('run');
    toast('Rig mode needs a laptop-sized window (at least 820 px wide). Back in Run mode.');
  }
});

function setMode(m) {
  if (m === 'rig' && !rigFits.matches) {
    toast('Rig mode needs a laptop-sized window (at least 820 px wide). This project opens in Run mode here.');
    m = 'run';
  }
  mode = m;
  document.getElementById('app').dataset.mode = m;
  if (m !== 'run') endPreview(); // the timeline lives in the Run deck
  if (m === 'rig' && caught) {
    caught = null; // the Run-mode result card doesn't belong over editing
    renderCaught();
  }
  selectTabButton(document.querySelector('.mode-switch'), 'mode', m);
  ui.runPanel.hidden = m !== 'run';
  ui.rigPanel.hidden = m !== 'rig';
  pieces.setBoxesVisible(m === 'rig' && boxesVisible);
  updateOutline();
  if (m === 'rig') rig.rerender();
}
const modeSwitch = document.querySelector('.mode-switch');
for (const b of modeSwitch.querySelectorAll('[role="tab"]')) b.addEventListener('click', () => setMode(b.dataset.mode));
modeSwitch.addEventListener('keydown', (e) => tabKeydown(e, (b) => setMode(b.dataset.mode)));

const runTabs = ui.runPanel.querySelector('.tabs');
function selectTab(name) {
  selectTabButton(runTabs, 'tab', name);
  for (const s of ui.runPanel.querySelectorAll('.tab')) s.hidden = s.id !== `tab-${name}`;
}
for (const b of runTabs.querySelectorAll('[role="tab"]')) b.addEventListener('click', () => selectTab(b.dataset.tab));
runTabs.addEventListener('keydown', (e) => tabKeydown(e, (b) => selectTab(b.dataset.tab)));

const camButtons = new Map();
function setActiveCam(name) {
  for (const [n, b] of camButtons) b.setAttribute('aria-pressed', String(n === name));
}
for (const name of Object.keys(CAMERA_PRESETS)) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = name;
  b.addEventListener('click', () => {
    view.setPreset(name);
    setActiveCam(name);
  });
  camButtons.set(name, b);
  $('cams').appendChild(b);
}
setActiveCam('FOH');
view.controls.addEventListener('start', () => setActiveCam(null));

let toastTimer = null;
const toastEl = Object.assign(document.createElement('div'), { className: 'toast', hidden: true });
$('stage').append(toastEl);
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), 3500);
}

// ---------- Files: open, drop, save ----------

async function openFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  try {
    if (files.some(isModelFile)) {
      toast('Reading model…');
      openImportDialog(app, await readModelFiles(files));
      return;
    }
    const f = files[0];
    const { raw, source } = await loadProject(await f.text());
    if (load(raw, source) && source) setMode('rig');
  } catch (err) {
    log.info(`Could not open ${files.map((f) => f.name).join(', ')}: ${err.message}`);
    toast(err.message);
    selectTab('log');
  }
}

$('openFile').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (e) => {
  openFiles(e.target.files);
  e.target.value = '';
});
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  document.body.classList.add('drop-hint');
});
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) document.body.classList.remove('drop-hint');
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('drop-hint');
  openFiles(e.dataTransfer.files);
});

$('saveProject').addEventListener('click', async () => {
  try {
    toast('Saving…');
    const text = await saveProject(project.raw, project.source);
    download(text, `${(show.name || 'project').replace(/[^\w.-]+/g, '_')}.previz`);
    toast('Project saved to your downloads.');
  } catch (err) {
    toast(`Save failed: ${err.message}`);
  }
});

$('loadDemo').addEventListener('click', () => {
  if (project.raw !== demoShow && !confirm('Switch to the built-in demo? Unsaved changes to this project will be lost (use Save first to keep them).')) return;
  clearAutosave();
  load(demoShow, null);
  setMode('run');
});

// ---------- UI refresh ----------

// The HUD refreshes every frame: these write only when the value changed (see ui/domWrite.js).
const setText = writeText;
const setLamp = (el, state) => writeData(el, 'state', state);

function refreshUi() {
  const running = isLive();
  // While a cue runs, standby shows the one after it (what the next GO will take once this completes).
  const nextIndex = sim.state === 'running' ? sim.cueIndex + 1 : sim.cueIndex;
  const next = show.cues[nextIndex];
  ui.go.disabled = running || sim.state === 'faulted' || !sim.nextCue;
  ui.stop.disabled = sim.state !== 'running';
  const flagged = next && preflight[nextIndex]?.conflicts.length;
  ui.standby.innerHTML = next ? `<span class="tnum">Q${esc(next.id)}</span> ${esc(next.name)}` + (flagged ? ` ${icon('warn', 'preflight conflict')}` : '') : 'End of list';
  ui.standby.classList.toggle('flagged', !!flagged);
  setLamp(ui.standbyLamp, next ? (flagged ? 'clash' : 'standby') : 'off');

  const skipped = sim.cueIndex > 0 && [...Array(sim.cueIndex).keys()].some((k) => !ran.has(k));
  const note = halted
    ? `Stopped mid-cue: axes are short of Q${halted.id}'s targets. GO finishes it from here.`
    : skipped && !running
      ? 'Cues were skipped, so the stage is not where the show expects. Preflight runs from the current positions.'
      : '';
  ui.standbyNote.hidden = !note || !!faulted; // the fault bar says it while the show is held
  setText(ui.standbyNote, note);

  cueList.setState({
    standbyIndex: sim.cueIndex,
    runningIndex: running ? show.cues.indexOf(sim.activeCue) : null,
    ran,
    clashed,
    conflict: running && hits.length > 0,
  });
  renderCaught();
  renderFaultBar();
  syncTimeline();
}

// ---------- Cue timeline / scrubber ----------

/** Preview the standby cue at cue time t: the stage, gaps and highlights show that moment until GO / Esc. */
function scrubTo(t) {
  if (!sim || sim.state !== 'idle' || mode !== 'run') return;
  const i = sim.cueIndex;
  if (!preview || preview.index !== i) {
    // From the real positions, the same start the preflight badge for this cue was swept from.
    const scrubber = createCueScrubber(show, sim.positions(), i, { dt: SIM_STEP });
    if (!scrubber) return;
    preview = { index: i, scrubber, t: 0 };
  }
  preview.t = Math.min(preview.scrubber.duration, Math.max(0, t));
  syncTimeline();
}

function endPreview() {
  if (!preview) return;
  preview = null;
  syncTimeline();
}

function syncTimeline() {
  if (!sim) return;
  const live = isLive();
  const index = live ? show.cues.indexOf(sim.activeCue) : sim.cueIndex;
  const cue = show.cues[index] ?? null;
  const result = preflight?.[index] ?? null;
  const duration = preview ? preview.scrubber.duration : live ? sim.cueDuration : (result?.duration ?? 0);
  const worst = preview && hits.length ? hits.reduce((a, b) => (b.gap < a.gap ? b : a)) : null;
  timeline.update({
    cue,
    duration,
    marks: timelineMarks(result),
    mode: !cue ? 'empty' : live ? 'live' : preview ? 'preview' : 'idle',
    t: preview?.t ?? 0,
    hit: worst,
  });
}

let caughtShown = null;
function renderCaught() {
  if (caught === caughtShown) return;
  caughtShown = caught;
  ui.caught.hidden = !caught;
  if (!caught) return ui.caught.replaceChildren();
  const { w, more, cueIndex } = caught;
  const cue = show.cues[cueIndex];
  // The card reports the minimum of the whole window, so it says "min"; the live alert says "now".
  const gap = w.severity === 'contact' ? 'contact' : `min <span class="tnum">${formatGap(w.minGap)}</span>`;
  // Desktop reads the whole sentence; on a phone the .c-long parts drop out and one line is left:
  // pair, min gap, time (the sentence is in the Log tab and the live region).
  ui.caught.innerHTML = `
    <span class="lamp" data-state="clash"></span>
    <div class="caught-text">
      <b>Caught in Q${esc(cue.id)}</b>
      <span class="c-line"><span class="c-pair">${esc(w.aName)} ↔ ${esc(w.bName)}</span> <span class="c-gap">${gap}</span><span class="c-when"><span class="c-long"> at </span>t=<span class="tnum">${w.tMin.toFixed(2)} s</span></span><span class="c-long">, clearance <span class="tnum">${formatClearance(show.clearance)}</span>.${more ? ` +${more} more in the log.` : ''}</span>${more ? `<span class="c-more" aria-hidden="true">+${more}</span>` : ''}</span>
    </div>
    <button type="button" class="caught-replay" aria-label="Replay Q${esc(cue.id)}">${icon('replay')}<span>Replay<span class="rq"> Q${esc(cue.id)}</span></span></button>
    <button type="button" class="caught-close" aria-label="Dismiss">${icon('close')}</button>`;
  ui.caught.querySelector('.caught-replay').addEventListener('click', replayCaught);
  ui.caught.querySelector('.caught-close').addEventListener('click', () => {
    caught = null;
    renderCaught();
  });
}

let alertKey = '';
let hudContactShown = false;
function refreshHud(worst) {
  const running = isLive();
  // The strip itself changes ground with the state (see .hud[data-state] in styles.css): solid red for a
  // live clearance conflict, solid amber for a ramped STOP / halted cue, a red-ruled "Caught" rest after.
  let word;
  let lamp;
  let hudState;
  const previewing = !!preview && !running;
  // A preview is not a live state: neutral ground, an unlit lamp and its own word (One Meaning Rule).
  // The pieces, the gap dimension and the timeline still show any conflict at that moment.
  if (previewing) [word, lamp, hudState] = ['Preview', 'off', 'ready'];
  else if (hits.length) [word, lamp, hudState] = ['Conflict', 'clash', 'clash'];
  else if (sim.fault) [word, lamp, hudState] = ['Fault', 'standby', 'stopped']; // a drill fault: held, waiting on the operator (amber)
  else if (sim.state === 'stopping') [word, lamp, hudState] = ['Stopping', 'standby', 'stopped']; // amber = held, not a clearance problem
  else if (running) [word, lamp, hudState] = ['Running', 'moving', 'running'];
  else if (caught) [word, lamp, hudState] = ['Caught', 'clash', 'caught']; // rests here until the Caught card is dismissed / next GO / RESET
  else if (halted) [word, lamp, hudState] = ['Stopped', 'standby', 'stopped'];
  else [word, lamp, hudState] = [mode === 'rig' ? 'Rig' : 'Ready', 'ready', 'ready'];
  setText(ui.stateWord, word);
  setLamp(ui.lamp, lamp);
  writeData(ui.hud, 'state', hudState);
  const contact = hits.length > 0 && worst?.severity === 'contact';
  if (contact !== hudContactShown) ui.hud.toggleAttribute('data-contact', (hudContactShown = contact));

  let pct = 0;
  if (running) {
    const c = sim.activeCue;
    setText(ui.hudCue, `Q${c.id} ${c.name}`);
    setText(ui.hudTime, `${sim.cueTime.toFixed(2)} / ${sim.cueDuration.toFixed(2)} s`);
    pct = Math.min(100, (100 * sim.cueTime) / (sim.cueDuration || 1));
  } else if (previewing) {
    const c = show.cues[preview.index];
    setText(ui.hudCue, `Q${c.id} ${c.name}`);
    setText(ui.hudTime, `${preview.t.toFixed(2)} / ${preview.scrubber.duration.toFixed(2)} s`);
  } else {
    // The next cue is the panel's Standby row; the HUD only says something the panel does not.
    const rest = faulted ? `Q${faulted.cue.id} held` : caught ? `Q${show.cues[caught.cueIndex].id}${halted ? ' not at target' : ''}` : halted ? `Q${halted.id} not at target` : show.cues.length ? '' : 'No cues yet';
    setText(ui.hudCue, rest);
    setText(ui.hudTime, '');
  }
  pct = Math.round(pct * 10) / 10;
  writeStyle(ui.progress, 'width', `${pct}%`);

  if (worst && !previewing) {
    const key = `${worst.key}|${worst.severity}|${formatGap(worst.gap)}|${hits.length}`;
    if (key !== alertKey) {
      alertKey = key;
      ui.alert.hidden = false;
      ui.alert.classList.toggle('contact', worst.severity === 'contact');
      ui.alert.innerHTML =
        `${icon('warn')}<span class="al-pair">${esc(worst.a.name)} ↔ ${esc(worst.b.name)}</span><span class="al-gap"><span class="al-now">now</span> <span class="tnum">${formatGap(worst.gap)}</span></span>` +
        `<span class="alert-limit">clearance <span class="tnum">${formatClearance(show.clearance)}</span></span>` +
        (hits.length > 1 ? `<span class="alert-more">+${hits.length - 1}</span>` : '');
    }
  } else if (alertKey) {
    alertKey = '';
    ui.alert.hidden = true;
  }
}

// ---------- Booth loop ----------

// `?booth` (or `?booth=20` for a 20 s wait): once the stage has sat untouched, replay the show's
// near-miss cue on a loop for people walking past. The first touch, click, key or wheel hands the
// stage back, reset to Q1. Capture phase, so the reset lands before that same tap's own action
// (a tap on GO resets, then runs Q1). The timing logic lives in src/core/attract.js.
const boothDelay = parseBoothParam(new URLSearchParams(location.search).get('booth'));
const attract = boothDelay == null ? null : createAttract({ idleDelay: boothDelay });
if (attract) {
  const takeOver = () => {
    if (!attract.poke()) return; // not looping: the poke just restarted the idle count
    reset();
    toast(`Your turn. The show is back at Q${show.cues[0]?.id ?? '1'}.`);
  };
  for (const type of ['pointerdown', 'keydown', 'wheel']) window.addEventListener(type, takeOver, { capture: true, passive: true });
}

function boothTick(dt) {
  const eligible = mode === 'run' && attractIndex >= 0 && !preview && !document.querySelector('.modal-wrap');
  if (attract.tick(dt, { simIdle: sim.state === 'idle', eligible }) !== 'replay') return;
  const cue = show.cues[attractIndex];
  loadStateBefore(attractIndex, { quiet: true });
  view.setPreset('FOH'); // every pass starts from the same view, then swings to the gap as it opens
  setActiveCam('FOH');
  log.info(`Booth loop: replaying Q${cue.id} ${cue.name}. Touch anywhere to take over.`);
  toast(`Replaying Q${cue.id}: watch the clearance check catch it. Tap anywhere to take over.`);
  go();
}

// ---------- Render loop ----------

// Dev only: `?frames=timer` drives the loop from a timer, for automated checks in a hidden or
// background browser tab where requestAnimationFrame never fires.
const nextFrame =
  import.meta.env.DEV && new URLSearchParams(location.search).get('frames') === 'timer'
    ? (f) => setTimeout(() => f(performance.now()), 16)
    : requestAnimationFrame;

// Phone GPU cost: start at full quality and let the governor step it down if frames run long.
// `?quality=low` (or high / medium / lowest) pins one level instead, for comparing on a device.
const pinnedQuality = parseQualityParam(new URLSearchParams(location.search).get('quality'));
const quality = pinnedQuality == null ? createQualityGovernor() : null;
view.setQuality(QUALITY_LEVELS[pinnedQuality ?? 0]);

let last = performance.now();
let simAccumulator = 0;
let elapsed = 0;
let showClock = 0; // s of sim time spent running cues: scrolls the Axes tab's velocity traces, still at rest

function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  if (quality) {
    const level = quality.sample(now - last);
    if (level != null) view.setQuality(QUALITY_LEVELS[level]);
  }
  last = now;
  elapsed += dt;

  if (isLive()) {
    simAccumulator += dt * speed;
    showClock += dt * speed;
    while (simAccumulator >= SIM_STEP && isLive()) {
      const cue = sim.activeCue;
      sim.step(SIM_STEP);
      simAccumulator -= SIM_STEP;
      // Check every 10 ms sim step (not just every frame) so fast transients are not missed.
      // Skip the step that finished the cue: its windows were already closed by the cueComplete event.
      if (isLive() && sim.activeCue === cue) {
        trackHits(checkClearance(show, sim.positions(), pairs), cue, sim.cueTime);
      }
    }
    if (!isLive()) simAccumulator = 0; // idle, or held by a fault
  }
  if (attract) boothTick(dt); // real time, not the 1x/2x/4x show speed

  // Draw at the exact frame time, not the last 10 ms step boundary (removes 1-2 / 0-1 step judder).
  // Clearance tracking above still runs on whole steps, so live and preflight results stay identical.
  // While previewing, draw the scrubbed moment instead; everything below (pieces, clearance, gap
  // dimension, readouts) follows from these positions, so the preview is checked like a live frame.
  const previewing = preview && sim.state === 'idle';
  const positions = previewing ? preview.scrubber.poseAt(preview.t) : sim.positionsAt(simAccumulator);
  const hadHits = hits.length > 0;
  hits = checkClearance(show, positions, pairs);
  pieces.update(piecePoses(show, positions));
  const sev = new Map();
  const clashing = new Set();
  for (const h of hits) {
    for (const p of [h.a, h.b]) {
      if (sev.get(p.id) !== 'contact') sev.set(p.id, h.severity);
      for (const axisId of mountChain(show, p)) clashing.add(axisId);
    }
  }
  pieces.highlight(sev, reducedMotion.matches ? 0 : elapsed);
  const worst = hits.length ? hits.reduce((a, b) => (b.gap < a.gap ? b : a)) : null;
  gapMarker.set(worst && pieceClosestPoints(show, positions, worst.a, worst.b), worst ? formatGap(worst.gap) : '');
  picking.update();
  const states = previewing ? preview.scrubber.statesAt(preview.t) : sim.axisStatesAt(simAccumulator);
  readouts.update(states, showClock);
  axisBus.update(states, clashing);
  refreshHud(worst);
  if (hadHits !== hits.length > 0) refreshUi(); // running cue row turns to its conflict state and back
  else if (previewing) syncTimeline(); // the pair and gap at the playhead
  view.render(dt);
  gapMarker.update();
  nextFrame(frame);
}

load(demoShow, null);
nextFrame(frame);

// Restore the last imported / edited project, if there is one.
loadAutosave().then((saved) => {
  if (!saved || project.raw !== demoShow) return;
  if (load(saved.raw, saved.source)) {
    log.info(`Restored your last project (autosaved ${new Date(saved.savedAt).toLocaleString()}). “Demo” switches back to the demo show.`);
    if (saved.source) app.frameModel();
  }
});

// ---------- Offline support ----------
if (!__SINGLE_FILE__ && import.meta.env.PROD && 'serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
