// What a Rig mode edit changed about the 3D scene, piece by piece, so only those meshes are
// rebuilt. A piece with the same fingerprint before and after draws the same; only its pose can
// differ, and poses are applied every frame from core.
//
// The fingerprints list exactly what createPieces (src/render/pieces.js) and ModelView read. If
// either starts reading another field, add it here, or edits to it will not show up in the scene.

import { piecePoses } from './rig.js';
import { modelPositions } from './edit.js';

/** Fingerprints of everything the scene is built from: { model, pieces: Map<id, string>, nodes }. */
export function sceneParts(show) {
  // A model piece's mesh is placed relative to its pose at the axes' model positions, so
  // anything that shifts that pose (axis origin, mount, modelPosition) changes the build.
  // Box pieces are built around their own frame and don't care where it is.
  const modelPoses = show.pieces.some((p) => p.node) ? piecePoses(show, modelPositions(show)) : null;

  const pieces = new Map();
  for (const p of show.pieces) {
    pieces.set(
      p.id,
      JSON.stringify({
        node: p.node,
        size: p.size ?? null,
        shape: p.shape,
        boxes: p.boxes,
        color: p.color,
        check: p.check,
        modelPose: p.node ? roundPose(modelPoses.get(p.id)) : null,
      }),
    );
  }

  const m = show.model;
  return {
    model: JSON.stringify(m ? { scale: m.scale, upAxis: m.upAxis, offset: m.offset, floor: m.floor } : null),
    pieces,
    nodes: show.pieces.filter((p) => p.node).map((p) => p.node),
  };
}

// Rig edits re-derive offsets to hold a piece where the drawing has it (preserveFrames), which can
// leave it 1e-16 m away. Nanometre rounding keeps that from looking like a move.
function roundPose({ x, y, z, yaw }) {
  return [x, y, z, yaw].map((v) => Math.round(v * 1e9) / 1e9);
}

/**
 * Compare two sceneParts().
 * @returns {{ rebuild: boolean, remove: string[], build: string[] }} rebuild: start over.
 *   Otherwise take down the pieces in `remove`, then build the ones in `build` (a changed piece is in both).
 */
export function diffScene(before, after) {
  const remove = [...before.pieces.keys()].filter((id) => before.pieces.get(id) !== after.pieces.get(id));
  const build = [...after.pieces.keys()].filter((id) => before.pieces.get(id) !== after.pieces.get(id));
  const changed = remove.length > 0 || build.length > 0;
  // The model's own settings move everything. And when one piece's node sits inside another's,
  // the result depends on the order they are lifted out of the model, so don't patch that.
  if (before.model !== after.model || (changed && (nested(before.nodes) || nested(after.nodes)))) {
    return { rebuild: true, remove: [], build: [] };
  }
  return { rebuild: false, remove, build };
}

/** True if any node path equals or contains another ("0/1" contains "0/1/4", not "0/12"). */
function nested(paths) {
  return paths.some((a, i) => paths.some((b, j) => i !== j && `${b}/`.startsWith(`${a}/`)));
}
