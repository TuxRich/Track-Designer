import { api } from './api.js';
import { SceneManager } from './scene.js';
import { Editor } from './editor.js';
import { MeasureTool } from './measure.js';
import { UI } from './ui.js';
import { downloadLiftoffZip } from './liftoff/export.js';
import { convert as convertLiftoff } from './liftoff/convert.js';
import { VRMode } from './vr.js';
import { canDraw } from './gates.js';

const $ = (id) => document.getElementById(id);

const state = { mode: 'select' }; // select | place | measure

const sceneMgr = new SceneManager($('canvas3d'));
const editor = new Editor(sceneMgr, state);
const measure = new MeasureTool(sceneMgr, editor, state);
const ui = new UI(editor, measure, sceneMgr, state);
const vr = new VRMode(sceneMgr, editor);

// Measurement points sit on top of gates (often exactly at a gate's center),
// so clicks on them take priority over gate selection.
editor.prePick = (e) => measure.visible && !!measure.pickMarkerAt(e);

let gateDefs = [];
let defsById = {};
let currentTrackId = null;

const viewTrackId = new URLSearchParams(location.search).get('view');

// Dismiss the boot overlay shown in index.html. Called once the palette is up
// (or on failure, so it can never leave the app stuck behind a spinner).
function hideBootOverlay(errorMessage) {
  clearTimeout(window.bootTimer);
  const boot = $('boot');
  if (!boot) return;
  if (errorMessage) {
    const msg = $('boot-msg');
    msg.textContent = errorMessage;
    msg.classList.add('error');
    return; // leave it up: without gate types there's nothing to design with
  }
  boot.classList.add('done');
  setTimeout(() => boot.remove(), 300); // after the fade
}

async function init() {
  try {
    // A gate file can name a shape this version can't draw; offering it would
    // only break when picked.
    gateDefs = (await api.gates()).filter(canDraw);
    defsById = Object.fromEntries(gateDefs.map((d) => [d.id, d]));
    ui.buildPalette(gateDefs);
  } catch (err) {
    ui.toast(`Failed to load gate types: ${err.message}`, true);
    hideBootOverlay(`Could not load gate types: ${err.message}`);
    return;
  }
  hideBootOverlay();
  // Banner artwork options for the New-gate form (best-effort).
  ui.bannerImages = await api.banners().catch(() => []);
  if (viewTrackId) enterViewMode(viewTrackId);
}

// Shared view-only link: load the track and lock all gate editing. Viewers
// can still measure and screenshot, but cannot move/add/delete or save gates.
async function enterViewMode(id) {
  editor.readOnly = true;
  try {
    await openSharedTrack(id);
  } finally {
    // It didn't open, so this is the ordinary editor: let it be used as one.
    if (!document.body.classList.contains('view-only')) editor.readOnly = false;
  }
}

async function openSharedTrack(id) {
  let t;
  try {
    t = await api.getTrack(id);
  } catch (err) {
    if (err.status !== 403) {
      ui.toast(`Could not open shared track: ${err.message}`, true);
      return;
    }
    // A shared link to a track that hasn't been released yet.
    const pw = await ui.askPassword('This shared track is private and not released yet. Enter its password (or the admin password) to view it.');
    if (pw === null) return;
    try {
      t = await api.getTrack(id, pw);
    } catch (err2) {
      ui.toast(err2.status === 403 ? 'Wrong password — track not opened.' : `Could not open shared track: ${err2.message}`, true);
      return;
    }
  }
  const missing = loadTrackData(t.data);
  ui.setViewOnly(t.name);
  toastLoaded(`Viewing shared track "${t.name}"`, missing);
}

// ---------- track document ----------

function trackData() {
  return {
    arena: { ...sceneMgr.arena },
    gates: editor.toJSON(),
    measurements: measure.toJSON(),
  };
}

function loadTrackData(data) {
  const arena = data?.arena || {};
  sceneMgr.setArena(arena.w, arena.d, arena.h); // fills in and limits the sizes
  sceneMgr.resetCamera();
  const missing = editor.loadFrom(data?.gates, defsById);
  measure.loadFrom(data?.measurements);
  return missing; // gate types that couldn't be drawn
}

function toastLoaded(msg, missing) {
  if (!missing.length) return ui.toast(msg);
  const n = editor.gates.filter((g) => g.def.missing).length;
  const which = missing.map((id) => `"${id}"`).join(', ');
  const kept = editor.readOnly ? '' : ' and kept when you save';
  ui.toast(`${msg}, but this server is missing gate type ${which}: ${n} gate${n === 1 ? ' is' : 's are'} shown in grey${kept}`, true, 12_000);
}

// Stands in for the track id until a design is first saved. Liftoff files are
// named after the id, so two designs sharing one would overwrite each other.
const newDraftId = () => `draft-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
let draftId = newDraftId();

// ---------- unsaved changes ----------

// The document as last saved or loaded. Comparing against it, rather than
// flagging every edit, means nothing can be missed, and a change that is put
// back doesn't count.
let savedDoc = null;

function docKey(name, data) {
  return JSON.stringify([name.trim() || 'Untitled track', data]);
}

function markSaved(key = docKey($('track-name').value, trackData())) {
  savedDoc = key;
}

function hasUnsavedChanges() {
  if (editor.readOnly) return false; // a shared view has nothing to save
  const data = trackData();
  if (!currentTrackId && !data.gates.length && !data.measurements.length) return false;
  return docKey($('track-name').value, data) !== savedDoc;
}

window.addEventListener('beforeunload', (e) => {
  if (!hasUnsavedChanges()) return;
  e.preventDefault();
  e.returnValue = true; // browsers that don't act on preventDefault here
});

// Password for the currently-loaded protected track, remembered for this
// session so you only type it once per track.
let currentPassword = '';
let currentProtected = false;

// Overwrite the loaded track, prompting for its password if the server says
// it's protected (the track's own password or the admin one both work).
async function saveTrack() {
  const name = $('track-name').value.trim() || 'Untitled track';
  if (!currentTrackId) return saveTrackAs(); // nothing loaded — save as new
  // What is being sent, so edits made while it's on its way still count as
  // unsaved — as does another track, if one is loaded in the meantime.
  const id = currentTrackId;
  const data = trackData();
  const saved = () => {
    if (currentTrackId === id) markSaved(docKey(name, data));
    ui.toast(`Saved "${name}"`);
  };
  try {
    await api.updateTrack(id, name, data, currentPassword);
    saved();
    return;
  } catch (err) {
    if (err.status !== 403) {
      ui.toast(`Save failed: ${err.message}`, true);
      return;
    }
  }
  // Protected: ask for the password and retry once.
  const pw = await ui.askPassword(`"${name}" is password-protected. Enter its password (or the admin password) to overwrite it — or cancel and use Save As.`);
  if (pw === null) return;
  try {
    await api.updateTrack(id, name, data, pw);
    currentPassword = pw; // remember for later saves this session
    saved();
  } catch (err) {
    ui.toast(err.status === 403 ? 'Wrong password — track not saved.' : `Save failed: ${err.message}`, true);
  }
}

// Always create a new track, optionally protected with a password.
function saveTrackAs() {
  ui.openSaveDialog($('track-name').value.trim(), async ({ name, password, private: isPrivate }) => {
    try {
      const data = trackData();
      const t = await api.createTrack(name, data, password, isPrivate);
      markSaved(docKey(name, data));
      currentTrackId = t.id;
      currentPassword = password || '';
      currentProtected = !!t.protected;
      $('track-name').value = name;
      const how = isPrivate ? ' 🚧 (private — hidden until you release it)' : password ? ' (password protected)' : '';
      ui.toast(`Saved "${name}"${how}`);
    } catch (err) {
      ui.toast(`Save failed: ${err.message}`, true);
    }
  });
}

// Open a track. Private ones need a password, so retry once after asking.
async function loadTrack(id, password = '') {
  if (hasUnsavedChanges() && !confirm('Load another track? Your unsaved changes will be lost.')) return;
  let t;
  try {
    t = await api.getTrack(id, password);
  } catch (err) {
    if (err.status !== 403) {
      ui.toast(`Load failed: ${err.message}`, true);
      return;
    }
    const pw = await ui.askPassword('This track is private and not released yet. Enter its password (or the admin password) to open it.');
    if (pw === null) return;
    try {
      t = await api.getTrack(id, pw);
      password = pw;
    } catch (err2) {
      ui.toast(err2.status === 403 ? 'Wrong password — track not opened.' : `Load failed: ${err2.message}`, true);
      return;
    }
  }
  currentTrackId = t.id;
  currentPassword = password; // reuse for saving if it's also the edit password
  currentProtected = !!t.protected;
  $('track-name').value = t.name;
  const missing = loadTrackData(t.data);
  markSaved();
  const how = t.private ? ' 🚧 (private)' : t.protected ? ' 🔒 (protected — Save As to keep your own copy)' : '';
  toastLoaded(`Loaded "${t.name}"${how}`, missing);
}

// Delete a track, prompting for a password if it's protected. Returns true
// when it was actually removed.
async function deleteTrack(t) {
  // A track without a password can only be deleted by the admin — otherwise
  // anyone could delete every open track. A copy is always kept on the server.
  const pw = await ui.askPassword(t.protected
    ? `"${t.name}" is password-protected. Enter its password (or the admin password) to delete it.`
    : `"${t.name}" has no password, so only the admin can delete it. Enter the admin password.`);
  if (pw === null) return false;
  try {
    await api.deleteTrack(t.id, pw);
    if (t.id === currentTrackId) {
      draftId = currentTrackId; // still the same design to export
      currentTrackId = null;
      savedDoc = null; // what's on screen is now the only copy
    }
    ui.toast(`Deleted "${t.name}"`);
    return true;
  } catch (err) {
    // The server's message says which password it wanted, or asks the user
    // to slow down after too many attempts.
    ui.toast(`Not deleted: ${err.message}`, true);
    return false;
  }
}

function newTrack() {
  currentTrackId = null;
  draftId = newDraftId();
  currentPassword = '';
  currentProtected = false;
  $('track-name').value = '';
  editor.clearAll();
  measure.clearAll();
  markSaved();
}

// ---------- toolbar ----------

$('btn-new').addEventListener('click', () => {
  if (hasUnsavedChanges() && !confirm('Start a new track? Your unsaved changes will be lost.')) return;
  newTrack();
});

$('btn-save').addEventListener('click', saveTrack);
$('btn-saveas').addEventListener('click', saveTrackAs);

// Open the Load dialog. `password` (if given) also reveals the private tracks
// it unlocks — the admin password reveals them all.
async function openLoadDialog(password = '') {
  try {
    const tracks = await api.listTracks(password);
    ui.openLoadDialog(
      tracks,
      {
        onLoad: (id) => loadTrack(id, password),
        onDelete: deleteTrack,
        onUnlock: (pw) => openLoadDialog(pw),
        onTogglePrivate: (t) => toggleTrackPrivacy(t, password),
      },
      password
    );
  } catch (err) {
    ui.toast(`Could not list tracks: ${err.message}`, true);
  }
}

// Release an unreleased track (or pull a public one back), then refresh the list.
async function toggleTrackPrivacy(t, listPassword) {
  const target = !t.private;
  let pw = listPassword;
  try {
    await api.setTrackPrivacy(t.id, target, pw);
  } catch (err) {
    if (err.status !== 403) {
      ui.toast(err.message, true);
      return;
    }
    const asked = await ui.askPassword(`Enter the password for "${t.name}" (or the admin password) to ${target ? 'make it private' : 'release it'}.`);
    if (asked === null) return;
    pw = asked;
    try {
      await api.setTrackPrivacy(t.id, target, pw);
    } catch (err2) {
      ui.toast(err2.status === 403 ? 'Wrong password — nothing changed.' : err2.message, true);
      return;
    }
  }
  ui.toast(target ? `"${t.name}" is now private` : `"${t.name}" is now public`);
  openLoadDialog(listPassword); // refresh the list in place
}

$('btn-load').addEventListener('click', () => openLoadDialog());

$('btn-share').addEventListener('click', () => {
  if (!currentTrackId) {
    ui.toast('Save your track first, then share it.', true);
    return;
  }
  const url = `${location.origin}${location.pathname}?view=${currentTrackId}`;
  ui.openShareDialog(url);
});

$('btn-measure').addEventListener('click', () => {
  ui.setMeasureActive(state.mode !== 'measure');
});

$('btn-clear-measure').addEventListener('click', () => measure.clearAll());

$('btn-arena').addEventListener('click', () => {
  ui.openArenaDialog((w, d, h) => {
    sceneMgr.setArena(w, d, h);
    sceneMgr.resetCamera();
  });
});

// Screenshots are numbered per track name (Track-1.png, Track-2.png, …) so
// repeated downloads never collide and the browser never asks to overwrite.
// The page can't see the Downloads folder, so the count is remembered in
// this browser instead — kept across reloads, falling back to memory when
// storage is unavailable.
const shotCounts = {};
function nextShotNumber(name) {
  const key = `screenshot-count:${name}`;
  let n = shotCounts[name] || 0;
  try { n = Math.max(n, parseInt(localStorage.getItem(key), 10) || 0); } catch {}
  n += 1;
  shotCounts[name] = n;
  try { localStorage.setItem(key, String(n)); } catch {}
  return n;
}

$('btn-screenshot').addEventListener('click', () => {
  const url = sceneMgr.screenshotPNG();
  const a = document.createElement('a');
  const name = ($('track-name').value.trim() || 'track') .replace(/[^\w-]+/g, '_');
  a.href = url;
  a.download = `${name}-${nextShotNumber(name)}.png`;
  a.click();
});

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  // Revoke once the browser has taken the blob, not before.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// Export the design as a playable Liftoff race. This runs on the in-memory
// document, so unsaved edits are included — you do not have to save first.
function exportLiftoff() {
  const src = {
    id: currentTrackId || draftId,
    name: $('track-name').value.trim() || 'Untitled track',
    data: trackData(),
  };
  const opts = (scale, poleTrigger) => ({
    scale, ...(poleTrigger === undefined ? {} : { poleTrigger }),
  });
  ui.openLiftoffDialog(
    (scale, poleTrigger) => convertLiftoff(src, { ...opts(scale, poleTrigger), defs: defsById }),
    (scale, poleTrigger) => {
      const { filename } = downloadLiftoffZip(src, defsById, opts(scale, poleTrigger));
      ui.toast(`Exported ${filename} — extract it over your Liftoff folder`);
    },
  );
}

// Export the design as a Velocidrone .trk set in the Sports Hall. Like the
// Liftoff export it works on the in-memory document, unsaved edits included.
async function exportVelocidrone() {
  const { buildTrk } = await import('./export/velocidrone.js');
  const src = {
    name: $('track-name').value.trim() || 'Untitled track',
    data: trackData(),
  };
  ui.openVelocidroneDialog(
    (scale) => buildTrk(src, defsById, { scale }),
    (scale) => {
      const { text, filename } = buildTrk(src, defsById, { scale });
      saveBlob(new Blob([text], { type: 'application/octet-stream' }), filename);
      ui.toast(`Exported ${filename} — move it to Documents, then Track Editor → Import Track`);
    },
  );
}

// Export the design as an open-track .json for the fpv-race-pits simulator,
// at real size. It works on the in-memory document too, unsaved edits included.
async function exportFpvRacePits() {
  const { buildOpenTrack } = await import('./export/fpvracepits.js');
  const src = {
    name: $('track-name').value.trim() || 'Untitled track',
    data: trackData(),
  };
  ui.openFpvRacePitsDialog(
    () => buildOpenTrack(src, defsById),
    () => {
      const { text, filename } = buildOpenTrack(src, defsById);
      saveBlob(new Blob([text], { type: 'application/json' }), filename);
      ui.toast(`Exported ${filename} — in fpv-race-pits, choose Import a track`);
    },
  );
}

// Export the placed gates as a USDZ model for Quick Look / AR. The exporter is
// loaded on demand so its ~100 KB never lands on the normal page load.
function exportUSDZModel() {
  ui.openUSDZDialog(async (includeArrows) => {
    const { exportUSDZ } = await import('./export/usdz.js');
    const name = $('track-name').value.trim() || 'track';
    const { blob, filename, meshes } = await exportUSDZ(editor.gates, { name, includeArrows });
    saveBlob(blob, filename);
    ui.toast(`Exported ${filename} (${meshes} parts)`);
  });
}

// Export the design as a .glb model — real metres, unlike the Liftoff export.
// Loaded on demand so GLTFExporter (~81 KB) stays off the initial page load.
async function exportGLBModel() {
  const { downloadGLB, exportStats } = await import('./export3d.js');
  ui.openGlbDialog(
    (opts) => exportStats(sceneMgr, editor, measure, opts),
    async (opts) => {
      const name = $('track-name').value.trim() || 'track';
      try {
        const { filename, bytes } = await downloadGLB(name, sceneMgr, editor, measure, opts);
        ui.toast(`Exported ${filename} (${(bytes / 1e6).toFixed(1)} MB)`);
      } catch (err) {
        ui.toast(`Export failed: ${err.message}`, true);
      }
    },
  );
}

$('btn-export').addEventListener('click', () => {
  if (!editor.gates.length) {
    ui.toast('Nothing to export — place some gates first.', true);
    return;
  }
  ui.openExportDialog({
    onLiftoff: exportLiftoff,
    onVelocidrone: exportVelocidrone,
    onFpvRacePits: exportFpvRacePits,
    onGLB: exportGLBModel,
    onUSDZ: exportUSDZModel,
  });
});

// The VR button stays hidden unless a headset can actually be driven, so it
// never offers something that would only fail.
vr.onChange = (active) => $('btn-vr').classList.toggle('active', active);
VRMode.isSupported().then((supported) => {
  if (supported) $('btn-vr').classList.remove('hidden');
});

$('btn-vr').addEventListener('click', async () => {
  if (!vr.active) {
    // Placement and measuring are pointer tools with no VR equivalent.
    ui.setMeasureActive(false);
    editor.cancelPlacement();
  }
  try {
    await vr.toggle();
  } catch (err) {
    ui.toast(`Could not start VR: ${err.message}`, true);
  }
});

$('chk-snap').addEventListener('change', (e) => editor.setSnap(e.target.checked));

$('btn-new-gate').addEventListener('click', () => {
  ui.openGateDialog(async (def) => {
    const created = await api.createGate(def);
    gateDefs.push(created);
    gateDefs.sort((a, b) => a.name.localeCompare(b.name));
    defsById[created.id] = created;
    ui.buildPalette(gateDefs);
    ui.toast(`Gate type "${created.name}" created`);
  });
});

// ---------- keyboard ----------

window.addEventListener('keydown', (e) => {
  const focused = document.activeElement;
  const typing = ['INPUT', 'TEXTAREA'].includes(focused?.tagName);

  if (e.key === 'Escape') {
    if (ui.dialogOpen) return ui.closeDialogs();
    if (state.mode === 'place') return editor.cancelPlacement();
    if (measure.selected) return measure.deselectMarker();
    if (state.mode === 'measure') return ui.setMeasureActive(false);
    editor.deselect();
    return;
  }
  // Ctrl+S (Cmd+S on a Mac) saves from anywhere, even while typing in a field.
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    if (ui.dialogOpen || editor.readOnly) return;
    if (typing) focused.blur(); // apply a half-typed number first
    saveTrack();
    return;
  }
  // The rest act on the scene, so not while typing or behind a dialog.
  if (typing || ui.dialogOpen) return;

  if (e.ctrlKey && e.key.toLowerCase() === 'g') {
    e.preventDefault(); // otherwise the browser's "find next"
    if (e.shiftKey) editor.ungroupSelected();
    else editor.groupSelected();
    return;
  }
  if (e.ctrlKey && e.key.toLowerCase() === 'd') {
    e.preventDefault();
    editor.duplicateSelected();
    return;
  }
  // In a dropdown, letters jump to an option.
  if (focused?.tagName === 'SELECT' && e.key.length === 1) return;
  switch (e.key.toLowerCase()) {
    case 'g':
      editor.setTransformMode('translate');
      break;
    case 'r':
      editor.setTransformMode('rotate');
      break;
    case 'm':
      ui.setMeasureActive(state.mode !== 'measure');
      break;
    case 'delete':
    case 'backspace':
      if (measure.selected) measure.deleteSelectedPoint();
      else editor.deleteSelected();
      break;
  }
});

init();

// Handy for debugging from the browser console.
window.trackDesigner = { state, sceneMgr, editor, measure, vr };
