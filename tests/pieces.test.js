// Patching the scene after an edit must draw the same thing as building it from scratch.
// Three.js scene graphs work without a canvas, so this runs in plain Node.

import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { loadShow } from '../src/core/show.js';
import { piecePoses } from '../src/core/rig.js';
import { modelPositions } from '../src/core/edit.js';
import { sceneParts, diffScene } from '../src/core/sceneDiff.js';
import { createPieces } from '../src/render/pieces.js';
import { ModelView } from '../src/model/modelView.js';

const box = (size = [1, 1, 1]) => ({ size, offset: [0, 0, 0], yaw: 0 });

/** An imported model: three objects in a moved, turned group, all sharing one material. */
function source() {
  const root = new THREE.Group();
  const set = new THREE.Group();
  set.position.set(500, 0, 200);
  set.rotation.z = 0.4;
  root.add(set);
  const shared = new THREE.MeshStandardMaterial({ color: '#445566' });
  ['wall', 'door', 'stair'].forEach((name, i) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1000, 100, 2000), shared);
    mesh.name = name;
    mesh.position.set(i * 1500, 100 * i, 1000);
    mesh.rotation.z = i * 0.3;
    if (name === 'wall') {
      // Importers may hand over a node as a fixed matrix rather than position / rotation.
      mesh.updateMatrix();
      mesh.matrixAutoUpdate = false;
    }
    set.add(mesh);
  });
  return root;
}

function rig() {
  return {
    model: { name: 'm', scale: 0.001, upAxis: 'z', offset: [0, 0.5, 0] },
    axes: [{ id: 'lift', type: 'linear', origin: [1, 0, 0], home: 0, min: -5, max: 5, vMax: 1, aMax: 1 }],
    pieces: [
      { id: 'wall', node: '0/0', mount: 'lift', boxes: [box()], offset: [0, 1, 0], yaw: 20 },
      { id: 'door', node: '0/1', boxes: [box()], offset: [1, 0, 0] },
      { id: 'deck', size: [4, 0.2, 4], offset: [0, -0.1, 0] },
    ],
    cues: [],
  };
}

function stage(raw, src) {
  const { show } = loadShow(raw);
  const scene = new THREE.Scene();
  const view = new ModelView(src, show.model);
  const pieces = createPieces(scene, show, view, piecePoses(show, modelPositions(show)));
  return { show, scene, view, pieces };
}

function applyEdit(s, raw) {
  const { show } = loadShow(raw);
  const diff = diffScene(sceneParts(s.show), sceneParts(show));
  expect(diff.rebuild).toBe(false);
  s.pieces.patch(show, piecePoses(show, modelPositions(show)), diff);
  s.show = show;
}

/** Everything drawn, in world terms: owner piece, vertex count, colour, where two opposite corners land. */
function drawn(s) {
  s.pieces.update(piecePoses(s.show, { lift: 1.5 }));
  s.scene.updateMatrixWorld();
  const out = [];
  s.scene.traverse((o) => {
    if (!o.isMesh && !o.isLineSegments) return;
    o.geometry.computeBoundingBox();
    const { min, max } = o.geometry.boundingBox;
    const points = [min.clone(), max.clone()].flatMap((v) => v.applyMatrix4(o.matrixWorld).toArray());
    const at = points.map((n) => (Math.round(n * 1e6) / 1e6 + 0).toFixed(6));
    out.push([s.pieces.pieceIdOf(o), o.type, o.geometry.attributes.position.count, o.material.color.getHexString(), o.visible, o.parent.visible, ...at].join(' '));
  });
  return out.sort();
}

const edits = {
  'recolour a box piece': (r) => { r.pieces[2].color = '#ff0000'; },
  'resize a box piece': (r) => { r.pieces[2].size = [2, 1, 2]; },
  'refit the boxes of a model piece': (r) => { r.pieces[0].boxes = [box([2, 1, 1]), box([1, 3, 1])]; },
  'move the axis under a model piece': (r) => { r.axes[0].origin = [0, 2, 1]; },
  'turn off checking': (r) => { r.pieces[1].check = false; },
  'remove a model piece (its node becomes scenery again)': (r) => { r.pieces.splice(0, 1); },
  'make a piece from scenery': (r) => { r.pieces.push({ id: 'stair', node: '0/2', boxes: [box()], offset: [0, 1, 1] }); },
  'point a piece at another node': (r) => { r.pieces[1].node = '0/2'; },
  'hand a node to a new piece': (r) => { r.pieces[0] = { id: 'other', node: '0/0', boxes: [box()], offset: [3, 0, 0] }; },
};

describe('pieces.patch', () => {
  for (const [name, edit] of Object.entries(edits)) {
    it(`draws the same as a full rebuild: ${name}`, () => {
      const after = rig();
      edit(after);
      const s = stage(rig(), source());
      const before = drawn(s);
      applyEdit(s, after);
      expect(drawn(s)).toEqual(drawn(stage(after, source())));
      expect(drawn(s)).not.toEqual(before);
      applyEdit(s, rig()); // and back again, like undo
      expect(drawn(s)).toEqual(before);
    });
  }

  it('leaves the other pieces alone and frees what it replaced', () => {
    const s = stage(rig(), source());
    const wall = s.pieces.holder('wall');
    const deck = s.pieces.holder('deck');
    const disposed = [];
    deck.traverse((o) => o.geometry?.addEventListener('dispose', () => disposed.push('deck')));
    wall.traverse((o) => o.geometry?.addEventListener('dispose', () => disposed.push('wall')));
    const raw = rig();
    raw.pieces[2].color = '#ff0000';
    applyEdit(s, raw);
    expect(s.pieces.holder('wall')).toBe(wall);
    expect(s.pieces.holder('deck')).not.toBe(deck);
    expect(disposed).toEqual(['deck', 'deck', 'deck']); // mesh, outline, collision box
  });

  it('gives a removed piece its shared material back, without a leftover highlight', () => {
    const src = source();
    const shared = src.children[0].children[0].material;
    const s = stage(rig(), src);
    const wall = s.view.node('0/0');
    expect(wall.material).not.toBe(shared);
    s.pieces.highlight(new Map([['wall', 'contact']]), 0);
    const raw = rig();
    raw.pieces.splice(0, 1);
    applyEdit(s, raw);
    expect(wall.material).toBe(shared);
    expect(shared.color.getHexString()).toBe('445566');
    expect(s.pieces.pieceIdOf(wall)).toBe(null);
  });

  it('keeps collision boxes showing on a rebuilt piece', () => {
    const s = stage(rig(), source());
    s.pieces.setBoxesVisible(true);
    const raw = rig();
    raw.pieces[2].color = '#ff0000';
    applyEdit(s, raw);
    expect(s.pieces.holder('deck').children.at(-1).visible).toBe(true);
  });
});
