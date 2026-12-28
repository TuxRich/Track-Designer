import * as THREE from 'three';
import { TransformControls } from '../vendor/TransformControls.js';
import {
  buildGate,
  setGateHeight,
  setTableHeight,
  gateTop,
  applyArrowDirection,
  normalizeCubeDir,
  makeStartLine,
  propByDefault,
  canDraw,
  defaultHeight,
  isFurniture,
  OVERLAP_COLORS,
  DEFAULT_ARROW_COLOR,
  colorToCSS,
} from './gates.js';
import { makeTextSprite, disposeObject } from './scene.js';

const SNAP_MOVE = 0.1; // meters
const SNAP_ROT = THREE.MathUtils.degToRad(15);
const CLICK_SLOP_PX = 5;
const TAP_SLOP_PX = 12; // a finger never lands and lifts in quite the same spot

// Owns all placed gates: placement ghost, selection, transform gizmo,
// numbering labels, and (de)serialization of the gate list.
export class Editor {
  constructor(sceneMgr, state) {
    this.sceneMgr = sceneMgr;
    this.state = state; // shared { mode } object
    this.gates = []; // [{ typeId, def, object, rotY, dir }] — height lives in object.userData
    this.selection = []; // selected entries; `selected` mirrors it when exactly one
    this.selected = null;
    this.placingDef = null;
    this.ghost = null;
    this.nextNumber = 1;
    this.showArrows = true;
    // When true (shared view-only link), all gate placement/selection/editing
    // is disabled. Measurements are handled by MeasureTool and stay enabled.
    this.readOnly = false;

    // Hooks assigned by the UI layer.
    this.onSelectionChanged = () => {};
    this.onGatesChanged = () => {};
    this.onPlacementEnded = () => {};
    // When set, a truthy result means another tool (measure points) claims
    // this click — skip gate picking so overlapping targets don't both select.
    this.prePick = null;

    this.group = new THREE.Group();
    sceneMgr.scene.add(this.group);

    // Pivot the gizmo attaches to when several gates are selected; the gates
    // are temporarily parented under it during a drag so they move/rotate as
    // one, then baked back into `group` on release.
    this.pivot = new THREE.Group();
    sceneMgr.scene.add(this.pivot);

    this.tc = new TransformControls(sceneMgr.camera, sceneMgr.canvas);
    this.tc.setSize(0.8);
    sceneMgr.scene.add(this.tc);
    this.setSnap(true);

    this.tc.addEventListener('dragging-changed', (e) => {
      sceneMgr.controls.enabled = !e.value;
      if (this.selection.length > 1) {
        if (e.value) this._beginGroupDrag();
        else this._endGroupDrag();
      } else if (!e.value && this.selected) {
        this._settleAfterDrag(this.selected);
      }
    });
    this.tc.addEventListener('objectChange', () => {
      if (this.selection.length === 1) this._syncEntry(this.selected);
      this.onGatesChanged();
    });

    const canvas = sceneMgr.canvas;
    canvas.addEventListener('pointerdown', (e) => {
      // A second finger makes it a pinch or a pan, not a tap.
      this._downAt = e.isPrimary ? [e.clientX, e.clientY] : null;
    });
    canvas.addEventListener('pointerup', (e) => this._onPointerUp(e));
    canvas.addEventListener('pointermove', (e) => this._onPointerMove(e));
  }

  get gateObjects() {
    return this.gates.map((g) => g.object);
  }

  setSnap(on) {
    this.tc.setTranslationSnap(on ? SNAP_MOVE : null);
    this.tc.setRotationSnap(on ? SNAP_ROT : null);
  }

  // ---------- placement ----------

  startPlacement(def) {
    if (this.readOnly) return;
    this.cancelPlacement();
    this.deselect();
    this.placingDef = def;
    this.state.mode = 'place';
    this.ghost = buildGate(def, { ghost: true });
    this.ghost.visible = false;
    const ghostArrow = this.ghost.getObjectByName('arrow');
    if (ghostArrow) ghostArrow.visible = this.showArrows;
    this.group.add(this.ghost);
  }

  cancelPlacement() {
    if (this.ghost) {
      this.group.remove(this.ghost);
      disposeObject(this.ghost);
      this.ghost = null;
    }
    this.placingDef = null;
    if (this.state.mode === 'place') this.state.mode = 'select';
    this.onPlacementEnded();
  }

  _onPointerMove(e) {
    if (this.state.mode !== 'place' || !this.ghost) return;
    const p = this.sceneMgr.pickFloor(e);
    if (!p) {
      this.ghost.visible = false;
      return;
    }
    this.ghost.visible = true;
    this.ghost.position.set(this._snapVal(p.x), 0, this._snapVal(p.z));
  }

  _snapVal(v) {
    return this.tc.translationSnap ? Math.round(v / SNAP_MOVE) * SNAP_MOVE : v;
  }

  _onPointerUp(e) {
    if (e.button !== 0 || !this._downAt) return;
    const moved = Math.hypot(e.clientX - this._downAt[0], e.clientY - this._downAt[1]);
    this._downAt = null;
    const touch = e.pointerType === 'touch';
    if (moved > (touch ? TAP_SLOP_PX : CLICK_SLOP_PX)) return; // was an orbit/pan drag
    if (this.tc.dragging) return;
    if (this.readOnly) return; // shared view: no placing or selecting gates

    if (this.state.mode === 'place' && this.ghost) {
      // Place where this click landed, not where the ghost last was: a finger
      // doesn't hover, so on a touch screen nothing has moved the ghost here.
      this._onPointerMove(e);
      if (!this.ghost.visible) return; // missed the floor
      this.placeGate(this.placingDef, this.ghost.position.x, this.ghost.position.z);
      if (touch) this.ghost.visible = false; // no finger there any more
      return; // stay in placement mode for rapid multi-placement
    }

    if (this.state.mode === 'select') {
      if (this.prePick?.(e)) {
        this.deselect();
        return;
      }
      const hit = this.sceneMgr.pickObjects(e, this.gateObjects);
      const additive = e.shiftKey || e.ctrlKey || e.metaKey;
      if (hit) {
        // Alt-click picks one gate out of its group, to edit it on its own.
        this.selectGate(this._gateGroupOf(hit.object), additive, { single: e.altKey });
      } else if (!additive) {
        this.deselect(); // keep the selection when modifier-clicking empty space
      }
    }
  }

  _gateGroupOf(obj) {
    let o = obj;
    while (o && !o.userData.isGate) o = o.parent;
    return o;
  }

  // ---------- gate lifecycle ----------

  placeGate(
    def,
    x,
    z,
    {
      height = defaultHeight(def),
      rotY = 0,
      dir = 'forward',
      prop = propByDefault(def),
      groupId = null,
      select = false,
    } = {}
  ) {
    const object = buildGate(def);
    object.position.set(x, 0, z);
    object.rotation.y = rotY;
    if (object.getObjectByName('frame').userData.isTable) setTableHeight(object, height);
    else setGateHeight(object, height);
    this.group.add(object);
    const entry = { typeId: def.id, def, object, rotY, dir: 'forward', prop: !!prop, groupId: groupId || null };
    this.gates.push(entry);
    this._applyDir(entry, dir);
    this._applyArrowVisibility(entry);
    if (!this._batching) {
      this._renumber();
      this.onGatesChanged();
    }
    if (select) this.selectGate(object);
    return entry;
  }

  // Run fn with per-gate renumbering suspended, then renumber once at the end.
  // Adding N gates one by one otherwise rebuilds every label N times, which is
  // quadratic — slow enough to notice on a phone or headset for a big track.
  _batched(fn) {
    if (this._batching) return fn(); // already inside a batch
    this._batching = true;
    try {
      return fn();
    } finally {
      this._batching = false;
      this._renumber();
      this.onGatesChanged();
    }
  }

  _arrowOf(entry) {
    return entry.object.getObjectByName('arrow');
  }

  _applyDir(entry, dir) {
    const multi = entry.object.getObjectByName('frame')?.userData.multiDirectional;
    // A stand-in can't tell which directions its real type has, so it keeps
    // whatever was saved.
    if (entry.def.missing) entry.dir = dir;
    else entry.dir = multi ? normalizeCubeDir(dir) : dir === 'back' ? 'back' : 'forward';
    applyArrowDirection(entry.object, entry.dir, entry.arrowColor || DEFAULT_ARROW_COLOR);
  }

  _applyArrowVisibility(entry) {
    const arrow = this._arrowOf(entry);
    // A prop isn't part of the flight sequence, so it never shows an arrow;
    // nor does a stand-in, whose real direction it might get wrong.
    if (arrow) arrow.visible = this.showArrows && !entry.prop && !entry.def.missing;
  }

  setArrowsVisible(v) {
    this.showArrows = v;
    for (const entry of this.gates) this._applyArrowVisibility(entry);
    const ghostArrow = this.ghost?.getObjectByName('arrow');
    if (ghostArrow) ghostArrow.visible = v;
  }

  _gateHeight(entry) {
    const o = entry.object;
    return o.getObjectByName('frame').userData.isTable
      ? o.userData.tableHeight || 0
      : o.userData.height || 0;
  }

  deleteSelected() {
    if (this.readOnly || !this.selection.length) return;
    const doomed = this.selection.slice();
    this.deselect();
    for (const entry of doomed) {
      this.group.remove(entry.object);
      disposeObject(entry.object);
      const i = this.gates.indexOf(entry);
      if (i >= 0) this.gates.splice(i, 1);
    }
    this._pruneGroups();
    this._renumber();
    this.onGatesChanged();
  }

  duplicateSelected() {
    if (this.readOnly || !this.selection.length) return;
    // Copies of a group form a new group of their own.
    const newIds = new Map();
    const dups = this._batched(() =>
      this.selection.map((s) => {
        if (s.groupId && !newIds.has(s.groupId)) newIds.set(s.groupId, newGroupId());
        return this.placeGate(s.def, s.object.position.x + 0.6, s.object.position.z, {
          height: this._gateHeight(s),
          rotY: yawOf(s.object),
          dir: s.dir,
          prop: s.prop,
          groupId: s.groupId ? newIds.get(s.groupId) : null,
        });
      })
    );
    this._pruneGroups(); // a lone gate copied out of a group isn't a group
    this.onGatesChanged();
    // Select the new copies as a group.
    this._clearEmissive();
    this.selection = dups;
    for (const e of dups) this._setEmissive(e.object, 0x553311);
    this._afterSelectionChange();
  }

  // Swap `entry` for a different gate type in the same spot, keeping its
  // position, rotation, direction, prop status and sequence number — and its
  // height, unless one is furniture and the other isn't.
  replaceGate(entry, newDef) {
    if (this.readOnly || !newDef) return entry;
    if (newDef.id === entry.typeId && !entry.def.missing) return entry;
    const idx = this.gates.indexOf(entry);
    if (idx < 0) return entry;

    const o = entry.object;
    // Height means different things for furniture and gates (see isFurniture),
    // so it only carries over between two of a kind. A stand-in could be
    // either, so its height is taken as meant for whatever replaces it.
    let height = this._gateHeight(entry);
    const sameKind = entry.def.missing
      ? height > 0 || !isFurniture(newDef)
      : isFurniture(entry.def) === isFurniture(newDef);
    if (!sameKind) height = defaultHeight(newDef);
    const x = o.position.x;
    const z = o.position.z;
    const rotY = yawOf(o);
    const dir = entry.dir;
    const prop = entry.prop;
    const reselect = this.selected === entry;

    const object = buildGate(newDef);
    object.position.set(x, 0, z);
    object.rotation.y = rotY;
    if (object.getObjectByName('frame').userData.isTable) setTableHeight(object, height);
    else setGateHeight(object, height);

    if (reselect) this.deselect();
    this.group.remove(o);
    disposeObject(o);

    const newEntry = { typeId: newDef.id, def: newDef, object, rotY, dir: 'forward', prop, groupId: entry.groupId };
    this.gates[idx] = newEntry; // same slot keeps its number/order
    this.group.add(object);
    this._applyDir(newEntry, dir);
    this._applyArrowVisibility(newEntry);
    this._renumber();
    this.onGatesChanged();
    if (reselect) this.selectGate(object, false, { single: true });
    return newEntry;
  }

  // Move a gate to flight position `newNumber` (1-based); the other gates
  // shift and everything renumbers. Props aren't in the sequence, so their
  // array positions are preserved as the gate moves around them.
  reorderGate(entry, newNumber) {
    if (this.readOnly || entry.prop || !Number.isFinite(newNumber)) return;
    const seq = this.gates.filter((g) => !g.prop);
    const target = THREE.MathUtils.clamp(Math.round(newNumber) - 1, 0, seq.length - 1);
    if (seq.indexOf(entry) === target) return;
    const full = this.gates.slice();
    full.splice(full.indexOf(entry), 1);
    const anchor = full.filter((g) => !g.prop)[target]; // insert before this gate
    const insertIdx = anchor ? full.indexOf(anchor) : full.length;
    full.splice(insertIdx, 0, entry);
    this.gates = full;
    this._renumber();
    this.onGatesChanged();
    if (this.selected === entry) this.onSelectionChanged(entry); // refresh the panel
  }

  clearAll() {
    this.deselect();
    this.cancelPlacement();
    for (const g of this.gates) {
      this.group.remove(g.object);
      disposeObject(g.object);
    }
    this.gates = [];
    this.onGatesChanged();
  }

  // Groups gates that sit in (roughly) the same spot, so a gate used twice in
  // a track can be told apart. Returns entry -> { index, size } where index is
  // its position within the co-located group. Props are ignored (no numbers).
  _overlapInfo() {
    const TOL = 0.35; // metres apart to still count as "the same place"
    const clusters = [];
    for (const entry of this.gates) {
      if (entry.prop) continue;
      const p = entry.object.position;
      const cluster = clusters.find((c) => {
        const q = c[0].object.position;
        return Math.hypot(p.x - q.x, p.z - q.z) <= TOL;
      });
      if (cluster) cluster.push(entry);
      else clusters.push([entry]);
    }
    const MIN_LABEL_GAP = 0.34; // metres of clear space between two labels
    const info = new Map();
    for (const c of clusters) {
      // Colour follows flight order within the group, so it stays predictable.
      c.forEach((entry, index) =>
        info.set(entry, { index, size: c.length, labelY: gateTop(entry.object) + 0.22 })
      );
      // Only push labels apart when they would actually collide. Gates stacked
      // vertically (e.g. a split-S) are already separated by their own heights,
      // so they keep their natural label positions.
      const byHeight = c.slice().sort((a, b) => gateTop(a.object) - gateTop(b.object));
      let prevY = -Infinity;
      for (const entry of byHeight) {
        const rec = info.get(entry);
        if (rec.labelY < prevY + MIN_LABEL_GAP) rec.labelY = prevY + MIN_LABEL_GAP;
        prevY = rec.labelY;
      }
    }
    return info;
  }

  // Number the gates in flight order. Props (e.g. tables) are skipped — they
  // get no number and no label. Gates sharing a spot get their labels stacked
  // at different heights and colour-matched to their own direction arrows.
  _renumber() {
    const overlaps = this._overlapInfo();
    let n = 0;
    this.gates.forEach((entry) => {
      const old = entry.object.getObjectByName('numberLabel');
      if (entry.prop) {
        if (old) this._removeLabel(entry.object, old);
        entry.number = null;
        return;
      }
      n++;
      entry.number = n;

      const { index, size, labelY } = overlaps.get(entry) || {
        index: 0,
        size: 1,
        labelY: gateTop(entry.object) + 0.22,
      };
      const stacked = size > 1;
      const color = stacked ? OVERLAP_COLORS[index % OVERLAP_COLORS.length] : DEFAULT_ARROW_COLOR;
      // Recolour this gate's arrows to match its label when stacking changes.
      if (entry.arrowColor !== color) {
        entry.arrowColor = color;
        applyArrowDirection(entry.object, entry.dir, color);
        this._applyArrowVisibility(entry);
      }

      // A new label means drawing a canvas and uploading a texture, so keep
      // the existing one unless its text or colour changed — most edits only
      // move labels up or down.
      const textColor = stacked ? colorToCSS(color) : '#ffffff';
      const key = `${n}|${textColor}`;
      let label = old;
      if (!label || label.userData.key !== key) {
        if (old) this._removeLabel(entry.object, old);
        label = makeTextSprite(String(n), {
          height: 0.22,
          color: textColor,
          background: 'rgba(20,22,27,0.85)',
          alwaysOnTop: true,
        });
        label.name = 'numberLabel';
        label.userData.key = key;
        entry.object.add(label);
      }
      // Resolved above: natural height, lifted only where labels would collide.
      label.position.y = labelY;
    });
    this._updateStartMarker();
  }

  _removeLabel(object, label) {
    object.remove(label);
    disposeObject(label);
  }

  // The chequered start/finish line lives under gate number 1 (the first
  // non-prop gate in the order).
  _updateStartMarker() {
    const first = this.gates.find((e) => !e.prop);
    this.gates.forEach((entry) => {
      const existing = entry.object.getObjectByName('startLine');
      if (entry === first && !existing) {
        entry.object.add(makeStartLine(entry.def));
      } else if (entry !== first && existing) {
        entry.object.remove(existing);
        existing.geometry.dispose();
        existing.material.map?.dispose();
        existing.material.dispose();
      }
    });
  }

  _labelOf(entry) {
    return entry.object.getObjectByName('numberLabel');
  }

  // ---------- selection & transform ----------

  // Select `object`, or its whole group if it is in one (`single` picks just
  // the one gate). With `additive` (Shift/Ctrl-click) it toggles them in the
  // current selection; otherwise they become the selection.
  selectGate(object, additive = false, { single = false } = {}) {
    if (this.readOnly || !object) return;
    const entry = this.gates.find((g) => g.object === object);
    if (!entry) return;
    const picked = single ? [entry] : this.groupMembers(entry);
    if (additive) {
      // Toggle: drop them if they're all already selected, else add the rest.
      const all = picked.every((e) => this.selection.includes(e));
      for (const e of picked) {
        const i = this.selection.indexOf(e);
        if (all && i >= 0) {
          this._setEmissive(e.object, 0x000000);
          this.selection.splice(i, 1);
        } else if (!all && i < 0) {
          this._setEmissive(e.object, 0x553311);
          this.selection.push(e);
        }
      }
    } else {
      const same =
        this.selection.length === picked.length && picked.every((e) => this.selection.includes(e));
      if (same) return;
      this._clearEmissive();
      this.selection = picked.slice();
      for (const e of picked) this._setEmissive(e.object, 0x553311);
    }
    this._afterSelectionChange();
  }

  // ---------- groups ----------

  // Every gate in `entry`'s group, in track order (just `entry` if ungrouped).
  groupMembers(entry) {
    return entry.groupId ? this.gates.filter((g) => g.groupId === entry.groupId) : [entry];
  }

  // The group id if the selection is exactly one whole group, else null.
  get selectedGroupId() {
    const id = this.selection[0]?.groupId;
    if (!id || !this.selection.every((e) => e.groupId === id)) return null;
    return this.gates.filter((g) => g.groupId === id).length === this.selection.length ? id : null;
  }

  // Can the selection be grouped (several gates, not already one group)?
  get canGroup() {
    return !this.readOnly && this.selection.length > 1 && !this.selectedGroupId;
  }

  get canUngroup() {
    return !this.readOnly && this.selection.some((e) => e.groupId);
  }

  // Group the selected gates, so clicking any of them selects them all. Gates
  // already in other groups move into this one.
  groupSelected() {
    if (!this.canGroup) return;
    const id = newGroupId();
    for (const e of this.selection) e.groupId = id;
    this._pruneGroups();
    this.onGatesChanged();
    this.onSelectionChanged(this.selected);
  }

  // Take the selected gates out of their groups. They stay selected.
  ungroupSelected() {
    if (!this.canUngroup) return;
    for (const e of this.selection) e.groupId = null;
    this._pruneGroups();
    this.onGatesChanged();
    this.onSelectionChanged(this.selected);
  }

  // A group needs at least two gates; drop the id from any left on their own.
  _pruneGroups() {
    const counts = new Map();
    for (const g of this.gates) if (g.groupId) counts.set(g.groupId, (counts.get(g.groupId) || 0) + 1);
    for (const g of this.gates) if (g.groupId && counts.get(g.groupId) < 2) g.groupId = null;
  }

  deselect() {
    if (!this.selection.length) return;
    this._clearEmissive();
    this.selection = [];
    this._afterSelectionChange();
  }

  _clearEmissive() {
    for (const e of this.selection) this._setEmissive(e.object, 0x000000);
  }

  // Attach the gizmo appropriately after any selection change and notify the UI.
  _afterSelectionChange() {
    this.selected = this.selection.length === 1 ? this.selection[0] : null;
    if (this.selection.length === 0) {
      this.tc.detach();
    } else if (this.selection.length === 1) {
      this.tc.attach(this.selection[0].object);
      this.setTransformMode('translate');
    } else {
      this._positionPivotAtCentroid();
      this.tc.attach(this.pivot);
      this.setTransformMode('translate');
    }
    this.onSelectionChanged(this.selected);
  }

  _centroid(entries) {
    const c = new THREE.Vector3();
    for (const e of entries) c.add(e.object.position);
    if (entries.length) c.multiplyScalar(1 / entries.length);
    return c;
  }

  _positionPivotAtCentroid() {
    this.pivot.position.copy(this._centroid(this.selection));
    this.pivot.rotation.set(0, 0, 0);
    this.pivot.updateMatrixWorld(true);
  }

  // Parent the selected gates under the pivot so the gizmo moves them together.
  _beginGroupDrag() {
    for (const entry of this.selection) this.pivot.attach(entry.object);
  }

  // Bake the pivot transform back into each gate, return them to the editor
  // group, settle them, and re-centre the pivot for the next drag.
  _endGroupDrag() {
    for (const entry of this.selection) {
      this.group.attach(entry.object);
      this._settleGate(entry);
    }
    this._positionPivotAtCentroid();
    this._renumber(); // moving may have created/broken an overlap stack
    this.onGatesChanged();
    this.onSelectionChanged(this.selected);
  }

  setTransformMode(mode) {
    if (this.readOnly || !this.selection.length) return;
    this.tc.setMode(mode);
    if (mode === 'rotate') {
      this.tc.showX = false;
      this.tc.showZ = false;
      this.tc.showY = true;
    } else {
      this.tc.showX = true;
      this.tc.showZ = true;
      this.tc.showY = true;
    }
  }

  _setEmissive(object, hex) {
    object.traverse((o) => {
      if (o.isMesh && o.material?.emissive) o.material.emissive.setHex(hex);
    });
  }

  // Fold any vertical drag offset into the gate's height and clamp it inside
  // the arena. Floor props (tables/chairs) stay on the floor. No UI hooks —
  // callers fire those once.
  _settleGate(entry) {
    const o = entry.object;
    const isTable = o.getObjectByName('frame').userData.isTable;
    if (Math.abs(o.position.y) > 1e-4) {
      if (isTable) {
        o.position.y = 0; // floor prop — discard the vertical offset
      } else {
        const h = Math.max(0, (o.userData.height || 0) + o.position.y);
        o.position.y = 0;
        setGateHeight(o, this._snapHeight(h));
        const label = this._labelOf(entry);
        if (label) label.position.y = gateTop(o) + 0.22;
      }
    }
    o.position.x = THREE.MathUtils.clamp(o.position.x, 0, this.sceneMgr.arena.w);
    o.position.z = THREE.MathUtils.clamp(o.position.z, 0, this.sceneMgr.arena.d);
    this._syncEntry(entry);
  }

  // Single-gate drag release.
  _settleAfterDrag(entry) {
    this._settleGate(entry);
    this._renumber(); // moving may have created/broken an overlap stack
    this.onGatesChanged();
    this.onSelectionChanged(entry); // refresh the properties panel
  }

  _snapHeight(h) {
    return this.tc.translationSnap ? Math.round(h / 0.05) * 0.05 : h;
  }

  // The rotate gizmo and group drags set the gate's quaternion, and three.js
  // re-expresses a turn past ±90° about Y as x = z = 180° plus a mirrored y
  // (a 180° turn reads as rotation.y = 0). Tracks only store rotation.y, so
  // without this a gate turned round with the gizmo reloaded facing the old
  // way. Rewriting it as a pure Y turn changes nothing on screen.
  _syncEntry(entry) {
    const o = entry.object;
    o.rotation.set(0, yawOf(o), 0);
    entry.rotY = o.rotation.y;
  }

  // Numeric edits from the properties panel.
  applyProps(entry, { x, z, height, rotDeg, dir, prop }) {
    if (this.readOnly) return;
    const o = entry.object;
    const isTable = o.getObjectByName('frame').userData.isTable;
    if (Number.isFinite(x)) o.position.x = THREE.MathUtils.clamp(x, 0, this.sceneMgr.arena.w);
    if (Number.isFinite(z)) o.position.z = THREE.MathUtils.clamp(z, 0, this.sceneMgr.arena.d);
    if (Number.isFinite(height)) {
      if (isTable) {
        setTableHeight(o, height);
        this._applyDir(entry, entry.dir); // rebuild the fly-over arc at the new height
      } else {
        setGateHeight(o, Math.max(0, height));
      }
      const label = this._labelOf(entry);
      if (label) label.position.y = gateTop(o) + 0.22;
    }
    if (Number.isFinite(rotDeg)) o.rotation.y = THREE.MathUtils.degToRad(rotDeg);
    if (dir !== undefined) this._applyDir(entry, dir);
    if (prop !== undefined && !!prop !== entry.prop) {
      entry.prop = !!prop;
      this._applyArrowVisibility(entry); // props show no arrow
      this.onSelectionChanged(entry); // Order row visibility depends on prop
    }
    // Position/height edits can change overlap stacking and label heights.
    if (Number.isFinite(x) || Number.isFinite(z) || Number.isFinite(height) || prop !== undefined) {
      this._renumber();
    }
    this._syncEntry(entry);
    this.onGatesChanged();
  }

  // ---------- serialization ----------

  toJSON() {
    return this.gates.map((g) => {
      const isTable = g.object.getObjectByName('frame').userData.isTable;
      return {
        typeId: g.typeId,
        x: round3(g.object.position.x),
        z: round3(g.object.position.z),
        // For a table, "height" is its own height; for others, the mount offset.
        height: round3(isTable ? g.object.userData.tableHeight || 0 : g.object.userData.height || 0),
        rotY: round3(yawOf(g.object)),
        dir: g.dir || 'forward',
        prop: !!g.prop,
        ...(g.groupId ? { group: g.groupId } : {}),
      };
    });
  }

  // Returns the ids of any gate types the track uses that can't be drawn —
  // missing from the server, or with a shape this version doesn't know. Those
  // gates load as grey stand-ins: leaving them out would delete them for good
  // the next time the track was saved.
  loadFrom(gateList, defsById) {
    this.clearAll();
    const missing = new Set();
    this._batched(() => {
      for (const g of gateList || []) {
        let def = defsById[g.typeId];
        if (!canDraw(def)) {
          missing.add(g.typeId);
          def = standInDef(g.typeId);
        }
        // Older tracks saved a boolean `reversed` instead of `dir`, and had no
        // `prop` field (fall back to the type's default).
        this.placeGate(def, g.x, g.z, {
          height: g.height,
          rotY: g.rotY,
          dir: g.dir || (g.reversed ? 'back' : 'forward'),
          prop: g.prop !== undefined ? g.prop : propByDefault(def),
          groupId: typeof g.group === 'string' ? g.group : null,
        });
      }
      this._pruneGroups(); // e.g. a file edited by hand
    });
    return [...missing];
  }
}

// Drawn in place of a gate whose type can't be. `missing` marks it, so its
// saved details are written back untouched.
function standInDef(typeId) {
  return {
    id: typeId,
    name: `missing type "${typeId}"`,
    shape: 'square',
    innerSize: 0.75,
    tubeWidth: 0.03,
    color: '#8b93a1',
    missing: true,
  };
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

function newGroupId() {
  return `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

// A gate's heading about Y, read from its quaternion so it is right however
// three.js happens to split the rotation into Euler angles.
const _fwd = new THREE.Vector3();
function yawOf(object) {
  _fwd.set(0, 0, 1).applyQuaternion(object.quaternion);
  return Math.atan2(_fwd.x, _fwd.z);
}
