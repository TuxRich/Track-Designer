// Turn a designer track into an open-track .json file for the fpv-race-pits
// simulator (https://fpv-race-pits.com/simulator).
//
// The open-track format
// ---------------------
// Plain JSON, in metres at real size, so nothing is scaled:
//
//   { format: "open-track", formatVersion: "1.0",
//     track:   { name, author, club, version, licence },
//     field:   { widthM, lengthM, venue },
//     objects: [ { id, posM: [east, north, up], headingDeg, type, ... } ],
//     course:  [ { object, reverse, opening, in, out } ] }
//
// Axes are east, north, up, with the origin in the middle of the field. The
// designer's x runs east and its z runs south from the arena's corner, so
//
//   east  = x - arena.w / 2
//   north = arena.d / 2 - z
//
// A heading is a compass bearing in degrees (0 = north, 90 = east), and an
// object is flown along its heading unless its course step says `reverse`.
// The designer flies a gate along its own +Z, turned by rotY about the
// vertical, which works out as a heading of 180° - rotY.
//
// Object types used here
// ----------------------
//   gate.square  sizeM = the opening; posM up = the bottom of its frame
//   gate.hoop    sizeM = the inside diameter
//   cube         one open cube, sizeM = each opening; its course step names
//                the face flown in by and the face flown out by
//   pole         lengthM along its own up axis, posM at its middle
//   gate.hurdle  a solid panel flown over (the designer's banners)
//   prop         a box of a size, by name (tables and chairs)
//   checkpoint   an invisible timing window, for a table that is flown under
//   start.grid   the launch pads
//
// The simulator draws each gate with its own frame, whose thickness goes with
// the size of the opening. An object is placed so that its *opening* is where
// the designer has it, whatever the two frames' thicknesses.

import { cubePass } from './cubefaces.js';

// Openings smaller than this are whoop gates.
const WHOOP_GATE = 1.2;

// Indoor rooms the simulator ships with, and the floor each has for a track
// (east-west x north-south, metres). A whoop design goes in the first one it
// fits; anything else is set on the open field at the arena's own size.
const ROOMS = [
  { venue: 'whoop-scene-spare-room', name: 'Spare Room', w: 10.75, d: 11.25 },
  { venue: 'whoop-scene-spare-room-club', name: 'Club Room', w: 17.25, d: 14.5 },
];
const OPEN_FIELD = { venue: 'sports-field', name: 'Open field' };
const FIELD_MIN = 2, FIELD_MAX = 400;

// Launch pads: how many, how far apart, and how far before the first gate.
const PADS = 4, PAD_SPACING = 0.45, PADS_BACK = 1.5;

// A designer cube's faces are named for a cube flown along its own +Z, whose
// "front" is the side it is entered by. The simulator names them looking
// along the cube's heading, so front and back swap, and so do left and right.
const FACE = {
  front: 'back', back: 'front', left: 'right', right: 'left', top: 'top', bottom: 'bottom',
};

const r3 = (v) => Math.round(v * 1000) / 1000 || 0;
const deg = (rad) => (rad * 180) / Math.PI;
const norm = (h) => {
  const v = Math.round((((h % 360) + 360) % 360) * 100) / 100;
  return v === 360 ? 0 : v;
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// The simulator's frame thickness for an opening of a size, and how high a
// hoop's ring stands off the ground.
function frameT(size) {
  if (size >= 1.5) return 0.16;
  if (size <= 1) return 0.04 + 0.02 * Math.max(0, size);
  return 0.06 + 0.1 * (size - 1) / 0.5;
}
const hoopBase = (size) => (size >= WHOOP_GATE ? 0.21 : 0.12);

/** The venue a design is set in, and the field it gets there. */
export function venueFor(arena, whoop) {
  const w = clamp(arena.w, FIELD_MIN, FIELD_MAX), d = clamp(arena.d, FIELD_MIN, FIELD_MAX);
  const room = whoop && ROOMS.find((r) => arena.w <= r.w && arena.d <= r.d);
  return room
    ? { venue: room.venue, name: room.name, widthM: room.w, lengthM: room.d }
    : { ...OPEN_FIELD, widthM: r3(w), lengthM: r3(d) };
}

/**
 * Convert an in-memory designer document.
 *
 * `src` is {name, data:{arena, gates}}; `defs` maps typeId to the gate
 * definition. Returns the open-track document plus a per-gate summary for
 * the dialog.
 */
export function convert(src, defs) {
  const { arena, gates: list } = src.data;
  const at = (g, up) => [r3(g.x - arena.w / 2), r3(arena.d / 2 - g.z), r3(up)];
  const heading = (g) => norm(180 - deg(g.rotY || 0));

  const objects = [], course = [], summary = [];
  const unknown = new Set();
  let whoop = true;

  // Several designer entries in one spot are one object flown several times
  // (a cube with two passes, a gate flown both ways), so it is built once.
  const built = new Map();
  const counts = {};
  const place = (g, name, make) => {
    const key = [g.typeId, g.x, g.z, g.height || 0, g.rotY || 0].join('|');
    let id = built.get(key);
    if (!id) {
      counts[name] = (counts[name] || 0) + 1;
      id = `${name}-${String(counts[name]).padStart(2, '0')}`;
      built.set(key, id);
      objects.push({ id, ...make() });
    }
    return id;
  };

  // Where the course first goes, and which way, for the launch pads.
  let first = null;
  const fly = (step, g, bearing) => {
    course.push(step);
    if (!first) first = { x: g.x - arena.w / 2, y: arena.d / 2 - g.z, bearing };
  };

  for (const g of list) {
    const def = defs[g.typeId];
    if (!def) { unknown.add(g.typeId); continue; }
    // (A type somebody drew a hair wide is still something to fly.)
    const size = Math.max(0.1, def.innerSize || 0.1);
    const tube = def.tubeWidth || 0;
    const up = g.height || 0;
    const race = !g.prop;
    const back = g.dir === 'back';
    const h = heading(g);
    // The bearing the pass is flown on.
    const flown = norm(h + (back ? 180 : 0));
    const row = (as, note = '') => summary.push({
      typeId: g.typeId, role: race ? 'gate' : 'prop', as, size, note,
    });

    if (def.shape === 'square') {
      if (size >= WHOOP_GATE) whoop = false;
      const id = place(g, 'gate', () => ({
        posM: at(g, Math.max(0, up + tube - frameT(size))),
        headingDeg: h, type: 'gate.square', sizeM: r3(size),
      }));
      if (race) fly({ object: id, ...(back ? { reverse: true } : {}) }, g, flown);
      row('Square gate');
    } else if (def.shape === 'circle' || def.shape === 'hex') {
      if (size >= WHOOP_GATE) whoop = false;
      const id = place(g, 'hoop', () => ({
        posM: at(g, Math.max(0, up + tube - hoopBase(size))),
        headingDeg: h, type: 'gate.hoop', sizeM: r3(size),
      }));
      if (race) fly({ object: id, ...(back ? { reverse: true } : {}) }, g, flown);
      row('Hoop', def.shape === 'hex' ? 'hex as a hoop' : '');
    } else if (def.shape === 'cube') {
      if (size >= WHOOP_GATE) whoop = false;
      const id = place(g, 'cube', () => ({
        posM: at(g, up), headingDeg: h, type: 'cube',
        cells: [[0, 0, 0]], entry: 'back', exit: 'front', sizeM: r3(Math.max(0.3, size)),
      }));
      const [inFace, outFace] = cubePass(g.dir);
      if (race) {
        const cell = [0, 0, 0];
        fly({
          object: id,
          in: { cell, face: FACE[inFace] },
          out: { cell, face: FACE[outFace] },
        }, g, h);
      }
      row('Cube', race ? `in by the ${inFace}, out by the ${outFace}` : '');
    } else if (def.shape === 'pole') {
      const id = place(g, 'pole', () => ({
        posM: at(g, up + size / 2), type: 'pole',
        lengthM: r3(size), diameterM: r3(Math.max(0.02, tube)),
        color: def.color || 'red',
      }));
      if (race) fly({ object: id }, g, h);
      summary.push({ typeId: g.typeId, role: race ? 'pole to round' : 'prop', as: 'Pole', size, note: '' });
    } else if (def.shape === 'banner') {
      // A solid panel, flown over. The artwork is not carried across.
      const high = Math.max(0.05, up + (def.depth || 0.6));
      const id = place(g, 'banner', () => ({
        posM: at(g, 0), headingDeg: h, type: 'gate.hurdle',
        widthM: r3(size), heightM: r3(high), mesh: true,
      }));
      if (race) fly({ object: id, opening: 'over', ...(back ? { reverse: true } : {}) }, g, flown);
      summary.push({ typeId: g.typeId, role: race ? 'flown over' : 'prop', as: 'Panel', size, note: 'no artwork' });
    } else if (def.shape === 'table' || def.shape === 'chair') {
      // `height` is the furniture's own height here, as in the designer.
      const high = up || def.defaultHeight || 0.7;
      const deep = def.depth || size;
      place(g, def.shape, () => ({
        posM: at(g, high / 2), headingDeg: h, type: 'prop',
        name: def.shape, sizeM: [r3(size), r3(deep), r3(high)], solid: false,
      }));
      if (race) {
        // Flown under: a timing window across the gap between its legs.
        const id = place({ ...g, typeId: `${g.typeId}|under|${back}` }, 'window', () => ({
          posM: at(g, high / 2), headingDeg: flown, type: 'checkpoint',
          sizeM: [r3(size), r3(high)],
        }));
        fly({ object: id }, g, flown);
      }
      summary.push({ typeId: g.typeId, role: race ? 'flown under' : 'prop', as: def.shape === 'chair' ? 'Chair' : 'Table', size, note: '' });
    } else {
      unknown.add(g.typeId);
    }
  }

  const field = venueFor(arena, whoop);

  // Launch pads on the way in to the first gate, kept on the arena's floor.
  if (first) {
    const b = (first.bearing * Math.PI) / 180;
    const edge = (half) => Math.max(0, half - 0.3);
    objects.push({
      id: 'start',
      posM: [
        r3(clamp(first.x - Math.sin(b) * PADS_BACK, -edge(arena.w / 2), edge(arena.w / 2))),
        r3(clamp(first.y - Math.cos(b) * PADS_BACK, -edge(arena.d / 2), edge(arena.d / 2))),
        0,
      ],
      headingDeg: first.bearing,
      type: 'start.grid', pads: PADS, spacingM: PAD_SPACING,
    });
  }

  const doc = {
    format: 'open-track',
    formatVersion: '1.0',
    track: { name: src.name || 'Untitled track', author: '', club: '', version: 1, licence: '' },
    field: { widthM: field.widthM, lengthM: field.lengthM, venue: field.venue },
    objects,
    course,
  };
  return {
    doc,
    summary,
    unknown: [...unknown].sort(),
    gates: course.length,
    objects: objects.length,
    whoop,
    venue: field,
  };
}

/** Same sanitising the other exporters use, so filenames look consistent. */
export function safeName(name) {
  return (name || 'track').trim().replace(/[^\w-]+/g, '_') || 'track';
}

/** Build the .json for a designer document. */
export function buildOpenTrack(src, defs) {
  const r = convert(src, defs);
  return {
    ...r,
    filename: `${safeName(src.name)}_fpv-race-pits.json`,
    text: `${JSON.stringify(r.doc, null, 1)}\n`,
  };
}
