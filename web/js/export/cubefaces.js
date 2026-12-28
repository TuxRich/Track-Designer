// How a cube gate is flown, for the exporters. The same rules as gates.js,
// kept apart from it so an exporter doesn't pull in three.js.

// Outward face normals of a cube gate, in the designer's frame (gates.js).
export const CUBE_NORMALS = {
  front: [0, 0, -1],
  back: [0, 0, 1],
  left: [-1, 0, 0],
  right: [1, 0, 0],
  top: [0, 1, 0],
  bottom: [0, -1, 0],
};

// A cube pass is "in>out" (e.g. "top>left"). Older tracks saved single
// keywords, as in normalizeCubeDir in gates.js.
const LEGACY_CUBE_DIRS = {
  forward: 'front>back', back: 'back>front', right: 'left>right',
  left: 'right>left', down: 'top>bottom', up: 'bottom>top',
};

/** The [entry, exit] face names of a cube gate's `dir`. */
export function cubePass(dir) {
  const [a, b] = (dir?.includes('>') ? dir : LEGACY_CUBE_DIRS[dir] || 'front>back').split('>');
  return [CUBE_NORMALS[a] ? a : 'front', CUBE_NORMALS[b] ? b : 'back'];
}

/**
 * The compass heading of a cube pass, in radians from the cube's own +Z, in
 * the same sense as a gate's rotY. A pass that bends gives the diagonal; one
 * straight up or down has no heading, so it keeps the cube's own.
 */
export function cubeHeading(dir) {
  const [i, o] = cubePass(dir).map((f) => CUBE_NORMALS[f]);
  const x = o[0] - i[0], z = o[2] - i[2];
  return x || z ? Math.atan2(x, z) : 0;
}
