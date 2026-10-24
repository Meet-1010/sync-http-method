'use strict';

// Rebasing a client's change onto the current version.
//
// A client changes a resource from version B (its base); meanwhile the server's
// copy moved from B to C. If the two changes touch different parts of the
// representation, the client's change is applied to C; otherwise they conflict.
//
//   JSON (JSON Patch, JSON Merge Patch): the parts are JSON Pointer paths. Two
//   changes conflict when a path one changes equals, contains, or lies inside a
//   path the other changes. An array is one part: any two changes inside the same
//   array conflict, because positions in it shift.
//   Splices (text and binary): the parts are ranges. Two changes conflict when a
//   range one replaces overlaps a range the other replaces, or one inserts strictly
//   inside a range the other replaces. Insertions at the same position are both
//   kept: the server's first.
//
// For splices, "the server's change" is the edits that made each version since B,
// followed one version at a time (see "Edits along the versions"). With merge:
// "always" nothing conflicts (see "Merging everything").
//
// Every function returns { data } (the merged representation's data) or
// { conflict: reason }.

const jsonpatch = require('fast-json-patch');
const { diffArrays } = require('diff');
const {
  JSON_PATCH, MERGE_PATCH, SPLICE, isJsonType, isTextType,
  editTextSplices, editByteSplices, representationBytes,
} = require('../../shared/formats');
const { applyMergePatch } = require('../../client/src/apply');
const { utf8Decode } = require('../../shared/media');

// ── JSON ──────────────────────────────────────────────────────────────────────

const unescape = s => s.replace(/~1/g, '/').replace(/~0/g, '~');
const segmentsOf = pointer => (pointer === '' ? [] : pointer.split('/').slice(1).map(unescape));

// The part a path belongs to: the path itself, cut at the first array on the way
// down (in either version), since positions inside an array are not stable.
function partOf(segments, ...docs) {
  for (let i = 0; i < segments.length; i++) {
    for (const doc of docs) {
      let v = doc;
      for (let k = 0; k < i && v !== null && typeof v === 'object'; k++) v = v[segments[k]];
      if (Array.isArray(v)) return segments.slice(0, i);
    }
  }
  return segments;
}

const overlaps = (a, b) => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
};

// The leaves a merge patch sets or removes.
function mergePatchPaths(patch, prefix = []) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return [prefix];
  const out = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) out.push(...mergePatchPaths(v, [...prefix, k]));
    else out.push([...prefix, k]);
  }
  return out.length ? out : [prefix];
}

function jsonPatchPaths(ops) {
  return ops.flatMap(op => [op.path, ...(op.from !== undefined ? [op.from] : [])]).map(segmentsOf);
}

function rebaseJson(format, base, current, patch) {
  const theirs = jsonpatch.compare(base, current).map(op => partOf(segmentsOf(op.path), base, current));
  const mineRaw = format === MERGE_PATCH ? mergePatchPaths(patch) : jsonPatchPaths(patch);
  const mine = mineRaw.map(p => partOf(p, base, current));
  for (const m of mine) {
    const hit = theirs.find(t => overlaps(m, t));
    if (hit) return { conflict: `both changed /${(m.length <= hit.length ? m : hit).join('/')}` };
  }
  try {
    if (format === MERGE_PATCH) return { data: applyMergePatch(current, patch) };
    return { data: jsonpatch.applyPatch(JSON.parse(JSON.stringify(current)), patch, true).newDocument };
  } catch (e) {
    return { conflict: `does not apply to the current version: ${e.message}` };
  }
}

// ── Splices ───────────────────────────────────────────────────────────────────

// Moves client splices (positions in the base) to positions in the current
// version, given the server's splices from the base to the current version.
function transformSplices(mine, theirs) {
  const out = [];
  for (const [cs, cd, ci] of mine) {
    const ce = cs + cd;
    let shift = 0;
    for (const [ss, sd, si] of theirs) {
      const se = ss + sd;
      const silen = typeof si === 'string' ? Array.from(si).length : si.length;
      if (cd > 0 && sd > 0 && cs < se && ss < ce) return { conflict: `both changed positions ${Math.max(cs, ss)} to ${Math.min(ce, se)}` };
      if (cd > 0 && sd === 0 && silen > 0 && ss > cs && ss < ce) return { conflict: `inserted at ${ss}, inside a range the other change replaces` };
      if (cd === 0 && sd > 0 && cs > ss && cs < se) return { conflict: `inserted at ${cs}, inside a range the other change replaces` };
      // A server splice moves this position if it lies wholly before it; an
      // insertion at the same position goes first.
      if ((sd > 0 && se <= cs) || (sd === 0 && ss <= cs)) shift += silen - sd;
    }
    out.push([cs + shift, cd, ci]);
  }
  return { splices: out };
}

// ── Edits along the versions ─────────────────────────────────────────────────
//
// A client's change from an older version is moved across every version since,
// one at a time, as operational transformation does: by the edit that made each
// version, as recorded when it was made through this server (sync-core
// recordEdit), or, for a version made otherwise, by the edit found by comparing it
// with the one before. The client's own edit is its splices as it sent them.
// Following recorded edits keeps each writer's insertion whole: comparing versions
// alone can attribute a character that two edits both happen to contain (a "."
// in two inserted words, say) to the base, and so split one of them.

const unitsOf = (rep, text) => (text ? Array.from(textOf(rep)) : [...representationBytes(rep)]);
const unitSplices = (splices, text) => splices.map(([s, d, ins]) => [s, d, text ? Array.from(ins) : [...Buffer.from(ins, 'base64')]]);
const wireSplices = (list, text) => ({ unit: text ? 'codepoint' : 'byte', splices: list.map(([s, d, ins]) => [s, d, text ? ins.join('') : Buffer.from(ins).toString('base64')]) });
const lengthAfter = (n, splices) => splices.reduce((len, [, d, ins]) => len - d + ins.length, n);

// The client's edit: its splices as sent. A splice that keeps most of what it
// replaces (at least half of the longer side) carries units it did not change, as
// a patch made as the difference between two texts can; it is compared unit by
// unit within its range. One that keeps less is a replacement as the client made
// it, and stays whole, so that a unit it happens to share with the text it
// replaced is not taken for one it kept.
function clientEdit(baseUnits, patch, text) {
  const out = [];
  for (const [s, d, insWire] of patch.splices) {
    const ins = text ? Array.from(insWire) : [...Buffer.from(insWire, 'base64')];
    if (!d || !ins.length) { out.push([s, d, ins]); continue; }
    const del = baseUnits.slice(s, s + d);
    const refined = unitSplices((text ? editTextSplices(del.join(''), ins.join('')) : editByteSplices(Uint8Array.from(del), Uint8Array.from(ins))).splices, text);
    const kept = d - refined.reduce((n, [, rd]) => n + rd, 0);
    if (kept * 2 < Math.max(d, ins.length)) { out.push([s, d, ins]); continue; }
    for (const [rs, rd, ri] of refined) out.push([s + rs, rd, ri]);
  }
  return out;
}

// The steps from the base to the current version: [{ units, edit }], each a version
// and the edit (unit splices) that turned it into the next. chain: the versions
// after the base, oldest first, with the edit recorded for each ({ rep, edit }),
// or null to go from the base to the current version in one step.
function stepsOf(base, current, chain, text) {
  const reps = chain && chain.length ? chain : [{ rep: current }];
  const steps = [];
  let prev = base;
  let prevUnits = unitsOf(base, text);
  for (const { rep, edit } of reps) {
    const units = unitsOf(rep, text);
    let splices = edit && edit.unit === (text ? 'codepoint' : 'byte') ? unitSplices(edit.splices, text) : null;
    // A recorded edit must lead from one version to the other.
    if (splices && lengthAfter(prevUnits.length, splices) !== units.length) splices = null;
    if (!splices) {
      const found = text ? editTextSplices(textOf(prev), textOf(rep)) : editByteSplices(new Uint8Array(representationBytes(prev)), new Uint8Array(representationBytes(rep)));
      splices = unitSplices(found.splices, text);
    }
    steps.push({ units: prevUnits, edit: splices });
    prev = rep;
    prevUnits = units;
  }
  return { steps, currentUnits: prevUnits };
}

function applyUnits(units, splices) {
  const out = [];
  let pos = 0;
  for (const [s, d, ins] of splices) {
    for (; pos < s; pos++) out.push(units[pos]);
    for (const u of ins) out.push(u);
    pos = s + d;
  }
  for (; pos < units.length; pos++) out.push(units[pos]);
  return out;
}

// Splices that do what `first` (on a sequence of n units) and then `second` do.
function composeEdits(n, first, second) {
  const mid = []; // the sequence after `first`: indices kept from the original, or inserted units
  let pos = 0;
  for (const [s, d, ins] of first) {
    for (; pos < s; pos++) mid.push({ k: pos });
    for (const u of ins) mid.push({ u });
    pos = s + d;
  }
  for (; pos < n; pos++) mid.push({ k: pos });
  const end = [];
  let p = 0;
  for (const [s, d, ins] of second) {
    for (; p < s; p++) end.push(mid[p]);
    for (const u of ins) end.push({ u });
    p = s + d;
  }
  for (; p < mid.length; p++) end.push(mid[p]);
  const out = [];
  const edit = (at, del, ins) => {
    const last = out[out.length - 1];
    if (last && last[0] + last[1] === at) { last[1] += del; for (const u of ins) last[2].push(u); }
    else out.push([at, del, [...ins]]);
  };
  let k0 = 0;
  for (const t of end) {
    if (t.k === undefined) { edit(k0, 0, [t.u]); continue; }
    if (t.k > k0) edit(k0, t.k - k0, []);
    k0 = t.k + 1;
  }
  if (k0 < n) edit(k0, n - k0, []);
  return out;
}

const spliceKind = (current, patch) => {
  const text = isTextType(current.type) && patch.unit === 'codepoint';
  return text || patch.unit === 'byte' ? { text } : null;
};

// merge: true. The change is moved across every step; it conflicts with a step
// that changed a part it changes. Returns { data, edit } (edit: the change as made
// to the current version, to record) or { conflict }.
function rebaseSplice(base, current, patch, chain) {
  const kind = spliceKind(current, patch);
  if (!kind) return { conflict: 'splice unit does not match the media type' };
  const { text } = kind;
  let mine;
  try { mine = clientEdit(unitsOf(base, text), patch, text); } catch (e) { return { conflict: `does not apply to the base: ${e.message}` }; }
  const { steps, currentUnits } = stepsOf(base, current, chain, text);
  for (const step of steps) {
    const moved = transformSplices(mine, step.edit);
    if (moved.conflict) return moved;
    mine = moved.splices;
  }
  const merged = applyUnits(currentUnits, mine);
  return { data: text ? merged.join('') : Uint8Array.from(merged), forTheirs: wireSplices(mine, text) };
}

const textOf = rep => (typeof rep.data === 'string' ? rep.data : utf8Decode(representationBytes(rep)));

// ── Merging everything (merge: "always") ─────────────────────────────────────
//
// No conflict is ever reported. Sequences (text code points, bytes, array
// elements): every insertion of both sides is kept at its place, the server's
// first when both insert at one place, and every unit of the base that neither
// side deleted is kept, in order. JSON: a three-way merge; a member changed on one
// side only takes that side's value, arrays merge as sequences (an element both
// sides replaced is merged as a value), and a value both sides changed
// differently takes the client's, the later change. `overlapped` reports whether
// any change met another (where merge: true would have reported a conflict).

// base: an array; theirs and mine: splices [start, deleteCount, insertedUnits[]] against it.
function mergeSequences(base, theirs, mine) {
  return mergeWithUpdates(base, theirs, mine).merged;
}

// The merge, and the splices that bring each side to it: `forMine` turns the
// client's sequence into the merged one (the response's update) and `forTheirs`
// the current one (the update watchers receive), so neither has to be found by
// comparing texts afterwards.
function mergeWithUpdates(base, theirs, mine) {
  const n = base.length;
  const sides = [theirs, mine].map(splices => {
    const deleted = new Uint8Array(n);
    const inserts = new Map();
    for (const [s, d, ins] of splices) {
      for (let k = s; k < s + d; k++) deleted[k] = 1;
      if (!ins.length) continue;
      if (!inserts.has(s)) inserts.set(s, []);
      const list = inserts.get(s);
      for (const unit of ins) list.push(unit);
    }
    return { deleted, inserts };
  });
  const [t, m] = sides;
  const merged = [];
  const forMine = [];
  const forTheirs = [];
  // Adds to `list` (positions in that side's sequence), joining adjacent splices.
  const edit = (list, at, del, ins) => {
    const last = list[list.length - 1];
    if (last && last[0] + last[1] === at) { last[1] += del; for (const u of ins) last[2].push(u); }
    else list.push([at, del, [...ins]]);
  };
  let pm = 0; // position in the client's sequence
  let pt = 0; // position in the current sequence
  for (let g = 0; g <= n; g++) {
    const ti = t.inserts.get(g) || [];
    const mi = m.inserts.get(g) || [];
    for (const u of ti) merged.push(u);
    for (const u of mi) merged.push(u);
    if (ti.length) edit(forMine, pm, 0, ti);
    pt += ti.length;
    if (mi.length) edit(forTheirs, pt, 0, mi);
    pm += mi.length;
    if (g === n) break;
    const inT = !t.deleted[g];
    const inM = !m.deleted[g];
    if (inT && inM) merged.push(base[g]);
    else if (inM) edit(forMine, pm, 1, []);
    else if (inT) edit(forTheirs, pt, 1, []);
    if (inM) pm++;
    if (inT) pt++;
  }
  return { merged, forMine, forTheirs };
}

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Structural equality of JSON values; object member order does not matter.
function equal(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => equal(x, b[i]));
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every(k => own(b, k) && equal(a[k], b[k]));
}

// Splices that turn array `base` into `next`, element by element.
function arraySplices(base, next) {
  const splices = [];
  let pos = 0;
  let cur = null;
  for (const part of diffArrays(base, next, { comparator: equal })) {
    if (part.added) {
      if (!cur) cur = [pos, 0, []];
      for (const v of part.value) cur[2].push(v);
    } else if (part.removed) {
      if (!cur) cur = [pos, 0, []];
      cur[1] += part.value.length;
      pos += part.value.length;
    } else {
      if (cur) { splices.push(cur); cur = null; }
      pos += part.value.length;
    }
  }
  if (cur) splices.push(cur);
  return splices;
}

function merge3(base, theirs, mine, state) {
  if (equal(mine, base)) return theirs;
  if (equal(theirs, base) || equal(theirs, mine)) return mine;
  if (base === undefined && isPlainObject(theirs) && isPlainObject(mine)) return merge3({}, theirs, mine, state);
  if (base === undefined && Array.isArray(theirs) && Array.isArray(mine)) return merge3([], theirs, mine, state);
  if (isPlainObject(base) && isPlainObject(theirs) && isPlainObject(mine)) {
    const out = {};
    for (const k of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
      const v = merge3(own(base, k) ? base[k] : undefined, own(theirs, k) ? theirs[k] : undefined, own(mine, k) ? mine[k] : undefined, state);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  if (Array.isArray(base) && Array.isArray(theirs) && Array.isArray(mine)) {
    const t = arraySplices(base, theirs);
    let m = arraySplices(base, mine);
    // An element both sides replaced (and nothing else around it) is merged as a value.
    const single = new Map(t.filter(([, d, ins]) => d === 1 && ins.length === 1).map(sp => [sp[0], sp]));
    m = m.filter(sp => {
      const [s, d, ins] = sp;
      if (d !== 1 || ins.length !== 1 || !single.has(s)) return true;
      const theirsSplice = single.get(s);
      theirsSplice[2] = [merge3(base[s], theirsSplice[2][0], ins[0], state)];
      return false;
    });
    if (transformSplices(m, t).conflict) state.overlapped = true;
    return mergeSequences(base, t, m);
  }
  state.overlapped = true;
  return mine;
}

// merge: "always". At each step the change and the step's edit are merged by the
// sequence rules above; what the change becomes there is carried to the next. The
// response's update is the composition of what each step did to the client's text.
function mergeSpliceAlways(base, current, patch, chain) {
  const kind = spliceKind(current, patch);
  if (!kind) return { conflict: 'splice unit does not match the media type' };
  const { text } = kind;
  const baseUnits = unitsOf(base, text);
  let mine;
  try { mine = clientEdit(baseUnits, patch, text); } catch (e) { return { conflict: `does not apply to the base: ${e.message}` }; }
  const mineLength = lengthAfter(baseUnits.length, mine);
  const { steps } = stepsOf(base, current, chain, text);
  let overlapped = false;
  let forMine = null;
  let merged = null;
  for (const step of steps) {
    if (transformSplices(mine, step.edit).conflict) overlapped = true;
    const r = mergeWithUpdates(step.units, step.edit, mine);
    forMine = forMine ? composeEdits(mineLength, forMine, r.forMine) : r.forMine;
    mine = r.forTheirs;
    merged = r.merged;
  }
  return { data: text ? merged.join('') : Uint8Array.from(merged), overlapped, forMine: wireSplices(forMine, text), forTheirs: wireSplices(mine, text) };
}

// base, current and mine (the client's representation: base with its change):
// { type, data }. Never conflicts; see above.
// chain: as for stepsOf (text and binary content only).
function mergeAlways(format, base, current, mine, patch, chain = null) {
  if (isJsonType(current.type) && isJsonType(mine.type)) {
    const state = { overlapped: false };
    const data = merge3(base.data, current.data, mine.data, state);
    return { data, overlapped: state.overlapped };
  }
  if (format === SPLICE && !isJsonType(current.type)) return mergeSpliceAlways(base, current, patch, chain);
  return { conflict: `cannot merge ${format} into ${current.type}` };
}

// ── Entry point ──────────────────────────────────────────────────────────────

// base and current: { type, data }; the client's change is a patch in `format`.
// chain: as for stepsOf (splices only).
function rebase(format, base, current, patch, chain = null) {
  if (format === JSON_PATCH || format === MERGE_PATCH) {
    if (!isJsonType(current.type)) return { conflict: `${format} applies to JSON representations` };
    return rebaseJson(format, base.data, current.data, patch);
  }
  if (format === SPLICE) {
    if (isJsonType(current.type)) return { conflict: 'splices apply to text and binary representations' };
    return rebaseSplice(base, current, patch, chain);
  }
  return { conflict: `unsupported format ${format}` };
}

module.exports = { rebase, mergeAlways, mergeSequences, mergeWithUpdates, composeEdits, clientEdit, unitsOf, wireSplices, merge3, transformSplices, partOf, mergePatchPaths };
