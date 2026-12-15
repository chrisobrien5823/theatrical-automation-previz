import { describe, it, expect } from 'vitest';
import demo from '../src/shows/demo.json';
import { loadShow } from '../src/core/show.js';
import { updateAxis } from '../src/ui/editor/rigOps.js';
import { sceneParts, diffScene } from '../src/core/sceneDiff.js';

const box = { size: [1, 1, 1], offset: [0, 0, 0], yaw: 0 };

const axis = (over = {}) => ({ id: 'lift', type: 'linear', origin: [0, 0, 0], home: 0, min: -5, max: 5, vMax: 1, aMax: 1, ...over });

/** A small imported-model rig: one model piece on a lift, one static box piece. */
function modelRig() {
  return {
    name: 'rig',
    clearance: 0.1,
    model: { name: 'm', scale: 0.001, upAxis: 'z', offset: [0, 0, 0] },
    axes: [axis()],
    pieces: [
      { id: 'wall', node: '0/1', mount: 'lift', boxes: [box], offset: [0, 1, 0] },
      { id: 'deck', size: [4, 0.2, 4], offset: [0, -0.1, 0] },
    ],
    cues: [{ id: '1', name: 'Up', moves: [{ axis: 'lift', target: 2 }] }],
  };
}

const parts = (raw) => sceneParts(loadShow(raw).show);

/** What applying `edit` to a copy of `base` changes about the scene. */
function diffAfter(base, edit) {
  const raw = structuredClone(base);
  edit(raw);
  return diffScene(parts(base), parts(raw));
}

const NOTHING = { rebuild: false, remove: [], build: [] };
const REBUILD = { rebuild: true, remove: [], build: [] };
const only = (...ids) => ({ rebuild: false, remove: ids, build: ids });

describe('diffScene', () => {
  it('finds nothing to do for the same show', () => {
    expect(diffAfter(demo, () => {})).toEqual(NOTHING);
    expect(diffAfter(modelRig(), () => {})).toEqual(NOTHING);
  });

  describe('edits the meshes do not depend on rebuild nothing', () => {
    const cases = {
      'cue target': (r) => { r.cues[0].moves[0].target += 0.5; },
      'adding a cue': (r) => { r.cues.push({ id: '99', name: 'New', moves: [] }); },
      'show name': (r) => { r.name = 'Renamed'; },
      'clearance': (r) => { r.clearance = 0.4; },
      'axis speed and accel': (r) => { r.axes[0].vMax = 0.123; r.axes[0].aMax = 0.2; },
      'axis limits': (r) => { r.axes[0].min = -3; },
      'axis name': (r) => { r.axes[0].name = 'Renamed'; },
      'piece name': (r) => { r.pieces[0].name = 'Renamed'; },
    };
    for (const [name, edit] of Object.entries(cases)) {
      it(name, () => {
        expect(diffAfter(modelRig(), edit)).toEqual(NOTHING);
      });
    }

    it('moving or remounting a box piece (only its holder pose changes)', () => {
      const moved = (r) => { const d = r.pieces[1]; d.offset = [1, 2, 3]; d.yaw = 45; d.mount = 'lift'; d.color = '#8a8f98'; };
      expect(diffAfter(modelRig(), moved)).toEqual(NOTHING);
    });

    it('moving an axis that only carries box pieces', () => {
      const base = modelRig();
      base.pieces = [{ id: 'deck', size: [4, 0.2, 4], mount: 'lift', color: '#123456' }];
      expect(diffAfter(base, (r) => { r.axes[0].origin = [2, 0, 0]; })).toEqual(NOTHING);
    });
  });

  describe('a piece edit rebuilds only that piece', () => {
    const cases = {
      'box piece size': ['deck', (r) => { r.pieces[1].size = [5, 0.2, 4]; }],
      'box piece colour': ['deck', (r) => { r.pieces[1].color = '#ff0000'; }],
      'box piece shape': ['deck', (r) => { r.pieces[1].shape = 'cylinder'; }],
      'piece clearance checking': ['deck', (r) => { r.pieces[1].check = false; }],
      'collision boxes': ['wall', (r) => { r.pieces[0].boxes = [{ ...box, size: [2, 1, 1] }]; }],
      'which model node a piece draws': ['wall', (r) => { r.pieces[0].node = '0/2'; }],
      'axis origin under a model piece': ['wall', (r) => { r.axes[0].origin = [1, 0, 0]; }],
      'axis model position under a model piece': ['wall', (r) => { r.axes[0].modelPosition = 2; }],
      'model piece offset': ['wall', (r) => { r.pieces[0].offset = [0, 2, 0]; }],
    };
    for (const [name, [id, edit]] of Object.entries(cases)) {
      it(name, () => {
        expect(diffAfter(modelRig(), edit)).toEqual(only(id));
      });
    }

    it('adding, removing and unmounting', () => {
      expect(diffAfter(modelRig(), (r) => { r.pieces.push({ id: 'new', size: [1, 1, 1] }); })).toEqual({ rebuild: false, remove: [], build: ['new'] });
      expect(diffAfter(modelRig(), (r) => { r.pieces.pop(); })).toEqual({ rebuild: false, remove: ['deck'], build: [] });
      const onLift = modelRig();
      onLift.axes[0].modelPosition = 2;
      expect(diffAfter(onLift, (r) => { delete r.pieces[0].mount; })).toEqual(only('wall'));
    });
  });

  it('an axis edit that keeps the model piece anchored to the drawing rebuilds nothing', () => {
    const base = modelRig();
    base.axes[0].origin = [0.1, 0.2, 0.3];
    const raw = updateAxis(base, 'lift', { origin: [0.7, 1.1, -2.3] });
    expect(raw.pieces[0].offset).not.toEqual(base.pieces[0].offset); // it did re-derive the offset
    expect(diffScene(parts(base), parts(raw))).toEqual(NOTHING);
  });

  describe('starts over when pieces cannot be patched one by one', () => {
    const cases = {
      'model scale': (r) => { r.model.scale = 0.0254; },
      'model up axis': (r) => { r.model.upAxis = 'y'; },
      'model offset': (r) => { r.model.offset = [0, 1, 0]; },
      'stage floor': (r) => { r.model.floor = true; },
      'a piece inside another piece': (r) => { r.pieces.push({ id: 'door', node: '0/1/0', boxes: [box] }); },
    };
    for (const [name, edit] of Object.entries(cases)) {
      it(name, () => {
        expect(diffAfter(modelRig(), edit)).toEqual(REBUILD);
      });
    }

    it('but not for a sibling whose path only starts with the same digits', () => {
      const edit = (r) => { r.pieces.push({ id: 'flat', node: '0/12', boxes: [box] }); };
      expect(diffAfter(modelRig(), edit)).toEqual({ rebuild: false, remove: [], build: ['flat'] });
    });
  });
});
