'use strict';

const jsonpatch = require('fast-json-patch');
const { diffLines, diffWordsWithSpace, diffArrays } = require('diff');

const {
  JSON_PATCH, MERGE_PATCH, SPLICE, essence, isJsonType, isTextType, representationBytes: repBytes,
  utf8Encode, utf8Decode, base64Encode,
} = require('./media');

const PATCH_FORMATS = [JSON_PATCH, MERGE_PATCH, SPLICE];
// The formats a client that sends no accept list can apply: every format this
// document names, JSON Merge Patch first (usually the smallest for objects).
const DEFAULT_ACCEPT = [MERGE_PATCH, JSON_PATCH, SPLICE];

// A request's accept list, lowercased; undefined for none, or for the default list
// itself, so that equal requests are treated alike (grouping, reuse of updates).
function acceptOf(list) {
  if (!Array.isArray(list)) return undefined;
  const lower = list.map(a => String(a).toLowerCase());
  return lower.length === DEFAULT_ACCEPT.length && lower.every((a, i) => a === DEFAULT_ACCEPT[i]) ? undefined : lower;
}

// Bytes of a representation (Uint8Array; a Buffer in Node).
const representationBytes = rep => (typeof Buffer === 'function' ? Buffer.from(repBytes(rep)) : repBytes(rep));
const textOf = rep => (typeof rep.data === 'string' ? rep.data : utf8Decode(rep.data));

// ── JSON Merge Patch (RFC 7396) ───────────────────────────────────────────────

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// Equality of JSON values, stopping at the first difference (member order does not matter).
function same(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!same(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const k of keys) if (!Object.prototype.hasOwnProperty.call(b, k) || !same(a[k], b[k])) return false;
  return true;
}

// RFC 7396 treats null as "delete", so a null object member cannot be expressed.
function hasNullMember(v) {
  if (v === null) return true;
  if (isObject(v)) return Object.values(v).some(hasNullMember);
  return false;
}

// Returns undefined when the change cannot be expressed as a merge patch.
function computeMergePatch(a, b) {
  if (!isObject(a) || !isObject(b)) return hasNullMember(b) ? undefined : b;
  const patch = {};
  for (const k of Object.keys(a)) if (!(k in b)) patch[k] = null;
  for (const k of Object.keys(b)) {
    if (!(k in a)) {
      if (hasNullMember(b[k])) return undefined;
      patch[k] = b[k];
    } else if (!same(a[k], b[k])) {
      const d = computeMergePatch(a[k], b[k]);
      if (d === undefined) return undefined;
      patch[k] = d;
    }
  }
  return patch;
}

// ── JSON Patch (RFC 6902) ─────────────────────────────────────────────────────
// Objects member by member; arrays by the longest common subsequence of their
// elements, so that an element inserted or removed in the middle is one operation
// rather than a replacement of every element after it. An element replaced in
// place is diffed in turn. Operations apply in order, as RFC 6902 requires.

const ARRAY_LCS_LIMIT = 20000;
const pointer = key => String(key).replace(/~/g, '~0').replace(/\//g, '~1');

// info.arrays is set when two arrays had to be aligned (only then can the plain,
// position-by-position diff be smaller).
function computeJsonPatch(a, b, path = '', ops = [], info = null) {
  if (same(a, b)) return ops;
  if (isObject(a) && isObject(b)) {
    for (const k of Object.keys(a)) if (!(k in b)) ops.push({ op: 'remove', path: `${path}/${pointer(k)}` });
    for (const k of Object.keys(b)) {
      if (!(k in a)) ops.push({ op: 'add', path: `${path}/${pointer(k)}`, value: b[k] });
      else computeJsonPatch(a[k], b[k], `${path}/${pointer(k)}`, ops, info);
    }
    return ops;
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length + b.length <= ARRAY_LCS_LIMIT) {
    if (info) info.arrays = true;
    const keys = v => v.map(e => JSON.stringify(e));
    const parts = diffArrays(keys(a), keys(b));
    let i = 0; // index in the array as the operations so far leave it
    let ai = 0;
    let bi = 0;
    for (let p = 0; p < parts.length; p++) {
      const part = parts[p];
      const n = part.count ?? part.value.length;
      if (!part.added && !part.removed) { i += n; ai += n; bi += n; continue; }
      if (part.removed) {
        const next = parts[p + 1];
        const added = next && next.added ? (next.count ?? next.value.length) : 0;
        const paired = Math.min(n, added);
        // Elements replaced in place are diffed; the rest are removed or added.
        for (let k = 0; k < paired; k++) computeJsonPatch(a[ai + k], b[bi + k], `${path}/${i + k}`, ops, info);
        for (let k = paired; k < n; k++) ops.push({ op: 'remove', path: `${path}/${i + paired}` });
        for (let k = paired; k < added; k++) ops.push({ op: 'add', path: `${path}/${i + k}`, value: b[bi + k] });
        i += added;
        ai += n;
        bi += added;
        if (added) p++;
        continue;
      }
      for (let k = 0; k < n; k++) ops.push({ op: 'add', path: `${path}/${i + k}`, value: b[bi + k] });
      i += n;
      bi += n;
    }
    return ops;
  }
  ops.push({ op: 'replace', path, value: b });
  return ops;
}

// ── Splice patches (application/sync-splice+json) ─────────────────────────────
// { "unit": "codepoint" | "byte", "splices": [[start, deleteCount, insert], ...] }
// Positions refer to the old representation; splices are sorted and do not overlap.
// For "codepoint", positions count Unicode code points and insert is a string; for
// "byte", positions count bytes and insert is base64.

const codepoints = s => Array.from(s);

// Splices from a jsdiff change list, with positions offset by `start`; each splice
// also keeps the text it deletes, for refinement.
function splicesFromParts(parts, start = 0) {
  const splices = [];
  let pos = start;
  let current = null;
  const flush = () => { if (current) { splices.push(current); current = null; } };
  for (const part of parts) {
    const n = codepoints(part.value).length;
    if (part.added) {
      if (!current) current = { start: pos, del: 0, deleted: '', ins: '' };
      current.ins += part.value;
    } else if (part.removed) {
      if (!current) current = { start: pos, del: 0, deleted: '', ins: '' };
      current.del += n;
      current.deleted += part.value;
      pos += n;
    } else {
      flush();
      pos += n;
    }
  }
  flush();
  return splices;
}

const byteLength = typeof Buffer === 'function' ? text => Buffer.byteLength(text) : text => utf8Encode(text).length;
const spliceSize = list => list.reduce((n, sp) => n + byteLength(JSON.stringify([sp.start, sp.del, sp.ins])) + 1, 0);
const WORD_DIFF_LIMIT = 4000;

// One replaced block of lines, made as small as possible: the text it shares at
// both ends is kept, and if the words that changed inside it are cheaper to
// describe separately, they are.
function refine(sp) {
  const del = codepoints(sp.deleted);
  const ins = codepoints(sp.ins);
  let p = 0;
  while (p < del.length && p < ins.length && del[p] === ins[p]) p++;
  let q = 0;
  while (q < del.length - p && q < ins.length - p && del[del.length - 1 - q] === ins[ins.length - 1 - q]) q++;
  const trimmed = [{ start: sp.start + p, del: del.length - p - q, ins: ins.slice(p, ins.length - q).join('') }];
  if (del.length + ins.length > WORD_DIFF_LIMIT || !sp.del || !sp.ins) return trimmed;
  const words = splicesFromParts(diffWordsWithSpace(sp.deleted, sp.ins), sp.start);
  return spliceSize(words) < spliceSize(trimmed) ? words : trimmed;
}

// Two candidates, of which the smaller is sent: a line diff with each changed
// block refined, and the whole text reduced to the one span that changed (a line
// diff can pair repeated lines so that one edit becomes two large splices).
function computeTextSplices(oldText, newText) {
  const byLines = splicesFromParts(diffLines(oldText, newText)).flatMap(refine);
  const whole = refine({ start: 0, del: codepoints(oldText).length, deleted: oldText, ins: newText });
  const best = spliceSize(whole) < spliceSize(byLines) ? whole : byLines;
  return { unit: 'codepoint', splices: best.filter(r => r.del || r.ins).map(r => [r.start, r.del, r.ins]) };
}

// The one span that changed: [start, deleteCount, inserted bytes] after trimming
// what both share at the ends (offset: where `a` starts in the old content).
function trimmedSpan(a, b, offset = 0) {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return [offset + prefix, a.length - prefix - suffix, b.subarray(prefix, b.length - suffix)];
}

// Content-defined chunk boundaries (a gear rolling hash): a boundary depends only
// on the bytes just before it, so an insertion or deletion moves the boundaries
// near it and no others. Chunks are 64 to 2048 bytes, about 256 on average.
const GEAR = (() => {
  const t = new Uint32Array(256);
  let x = 0x9e3779b9;
  for (let i = 0; i < 256; i++) { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; t[i] = x; }
  return t;
})();
function chunkEnds(bytes) {
  const ends = [];
  let start = 0;
  let h = 0;
  for (let i = 0; i < bytes.length; i++) {
    h = ((h << 1) + GEAR[bytes[i]]) >>> 0;
    const size = i + 1 - start;
    if ((size >= 64 && (h & 0xff000000) === 0) || size >= 2048) { ends.push(i + 1); start = i + 1; h = 0; }
  }
  if (start < bytes.length) ends.push(bytes.length);
  return ends;
}

// Splices over the chunks that differ, each trimmed to the bytes that changed.
function chunkedSplices(a, b) {
  const pieces = (bytes, ends) => ends.map((e, i) => bytes.subarray(i ? ends[i - 1] : 0, e));
  const pa = pieces(a, chunkEnds(a));
  const pb = pieces(b, chunkEnds(b));
  const key = p => Buffer.from(p.buffer, p.byteOffset, p.length).toString('latin1');
  const parts = diffArrays(pa.map(key), pb.map(key));
  const out = [];
  let ia = 0, ib = 0, posA = 0, posB = 0;
  for (let k = 0; k < parts.length; k++) {
    const part = parts[k];
    const n = part.count ?? part.value.length;
    if (!part.added && !part.removed) {
      for (let j = 0; j < n; j++) { posA += pa[ia++].length; posB += pb[ib++].length; }
      continue;
    }
    let del = 0, ins = 0;
    const startA = posA, startB = posB;
    // A removed run and the added run after it (in either order) are one replacement.
    for (; k < parts.length && (parts[k].added || parts[k].removed); k++) {
      const m = parts[k].count ?? parts[k].value.length;
      for (let j = 0; j < m; j++) {
        if (parts[k].removed) { del += pa[ia].length; posA += pa[ia++].length; }
        else { ins += pb[ib].length; posB += pb[ib++].length; }
      }
    }
    k--;
    out.push(trimmedSpan(a.subarray(startA, startA + del), b.subarray(startB, startB + ins), startA));
  }
  return out.filter(([, d, i]) => d || i.length);
}

const BYTES_SINGLE_LIMIT = 4096;
const byteSpliceSize = list => list.reduce((n, [s, d, ins]) => n + 16 + String(s).length + String(d).length + Math.ceil(ins.length / 3) * 4, 0);

// Binary content: the one span that changed, or, for content of some size whose
// changes are scattered, the chunks that differ (whichever is smaller).
function computeByteSplices(oldBytes, newBytes) {
  const a = oldBytes;
  const b = newBytes;
  const single = trimmedSpan(a, b);
  if (!single[1] && !single[2].length) return { unit: 'byte', splices: [] };
  let best = [single];
  if (single[1] + single[2].length > BYTES_SINGLE_LIMIT) {
    const chunked = chunkedSplices(a.subarray(0, single[0] + single[1]), b.subarray(0, single[0] + single[2].length));
    if (byteSpliceSize(chunked) < byteSpliceSize(best)) best = chunked;
  }
  return { unit: 'byte', splices: best.map(([s, d, ins]) => [s, d, base64Encode(ins)]) };
}

// ── Edit scripts, for merging ─────────────────────────────────────────────────
// Unlike the smallest patch, which may replace a whole span, an edit script never
// deletes and reinserts what both versions share, so that a change another writer
// made to that shared part can be told apart and kept. Lines first, then, within
// each changed block, the longest common subsequence of code points (or bytes).

const LCS_LIMIT = 20000;
const WORD_LIMIT = 20;

function lcsSplices(oldUnits, newUnits, offset, join) {
  const out = [];
  let pos = offset;
  let cur = null;
  for (const part of diffArrays(oldUnits, newUnits)) {
    if (part.added) {
      if (!cur) cur = [pos, 0, []];
      cur[2].push(...part.value);
    } else if (part.removed) {
      if (!cur) cur = [pos, 0, []];
      cur[1] += part.value.length;
      pos += part.value.length;
    } else {
      if (cur) { out.push(cur); cur = null; }
      pos += part.value.length;
    }
  }
  if (cur) out.push(cur);
  return out.map(([s, d, ins]) => [s, d, join(ins)]);
}

// Within a changed block, words are compared first. A changed passage is then
// diffed character by character if at least half of it survives (as for
// "colour" -> "color") or it is long (over WORD_LIMIT code points: text without
// spaces, long identifiers), and otherwise taken as replaced as a whole (as for
// "lazy" -> "sleepy"), which is what a writer who retyped it did.
function refineEdit(start, deleted, inserted) {
  const del = codepoints(deleted);
  const ins = codepoints(inserted);
  if (!del.length || !ins.length || del.length + ins.length > LCS_LIMIT) return [[start, del.length, inserted]];
  const parts = lcsSplices(del, ins, start, u => u.join(''));
  const kept = del.length - parts.reduce((n, [, d]) => n + d, 0);
  const longer = Math.max(del.length, ins.length);
  return kept * 2 >= longer || longer > WORD_LIMIT ? parts : [[start, del.length, inserted]];
}

// A replaced block: words that changed, each refined to code points when worth it.
function refineBlock(splices, block) {
  if (!block.del || !block.ins) { splices.push([block.start, block.del, block.ins]); return; }
  for (const sp of splicesFromParts(diffWordsWithSpace(block.deleted, block.ins), block.start)) {
    splices.push(...refineEdit(sp.start, sp.deleted, sp.ins));
  }
}

const SPAN_LIMIT = 20000;
const isWordUnit = u => u !== undefined && /[\p{L}\p{N}_]/u.test(u);
const changedUnits = list => list.reduce((n, [, d, ins]) => n + d + codepoints(ins).length, 0);

// Two alignments, of which the one that changes fewer code points is used: lines
// first (then words, then code points), and the one span in which the texts differ
// (refined the same way). Lines that repeat can make the first pair the wrong lines:
// a change to the first of several equal lines can align as a new line inserted
// before them and the last one deleted.
function editTextSplices(oldText, newText) {
  const byLines = [];
  for (const block of splicesFromParts(diffLines(oldText, newText))) refineBlock(byLines, block);
  const a = codepoints(oldText);
  const b = codepoints(newText);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  // The span starts and ends between words, so that letters that two different
  // words share at their ends are not taken as kept.
  while (p > 0 && isWordUnit(a[p - 1]) && (isWordUnit(a[p]) || isWordUnit(b[p]))) p--;
  while (q > 0 && isWordUnit(a[a.length - q]) && (isWordUnit(a[a.length - q - 1]) || isWordUnit(b[b.length - q - 1]))) q--;
  if (a.length - p - q + b.length - p - q <= SPAN_LIMIT) {
    const bySpan = [];
    refineBlock(bySpan, { start: p, del: a.length - p - q, deleted: a.slice(p, a.length - q).join(''), ins: b.slice(p, b.length - q).join('') });
    if (changedUnits(bySpan) < changedUnits(byLines)) return { unit: 'codepoint', splices: bySpan.filter(([, d, ins]) => d || ins) };
  }
  return { unit: 'codepoint', splices: byLines };
}

function editByteSplices(oldBytes, newBytes) {
  const a = oldBytes;
  const b = newBytes;
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  const oldMid = a.subarray(p, a.length - q);
  const newMid = b.subarray(p, b.length - q);
  if (!oldMid.length && !newMid.length) return { unit: 'byte', splices: [] };
  if (!oldMid.length || !newMid.length) return { unit: 'byte', splices: [[p, oldMid.length, base64Encode(newMid)]] };
  const lcs = (x, y, at) => lcsSplices([...x], [...y], at, u => base64Encode(Uint8Array.from(u)));
  if (oldMid.length + newMid.length <= 2 * LCS_LIMIT) return { unit: 'byte', splices: lcs(oldMid, newMid, p) };
  // Too large to compare byte by byte: the chunks that differ, each compared byte by
  // byte when small enough.
  const splices = [];
  for (const [s, d, ins] of chunkedSplices(oldMid, newMid)) {
    if (d && ins.length && d + ins.length <= 2 * LCS_LIMIT) splices.push(...lcs(oldMid.subarray(s, s + d), ins, p + s));
    else splices.push([p + s, d, base64Encode(ins)]);
  }
  return { unit: 'byte', splices };
}

// ── Choosing an update ────────────────────────────────────────────────────────

const patchSize = data => byteLength(JSON.stringify(data));

// The size of a representation, remembered per stored value (versions do not change).
const fullSizes = new WeakMap();
function fullSize(rep) {
  const d = rep.data;
  if (d instanceof Uint8Array) return d.length;
  if (typeof d === 'string' && !isJsonType(rep.type)) return byteLength(d);
  if (d === null || typeof d !== 'object') return byteLength(JSON.stringify(d));
  let n = fullSizes.get(d);
  if (n === undefined) { n = representationBytes(rep).length; fullSizes.set(d, n); }
  return n;
}

function patchFor(format, base, current) {
  const json = isJsonType(current.type);
  if (format === JSON_PATCH && json) {
    // The element-aligned diff is usually smaller; where it is not, the other is used.
    const info = { arrays: false };
    const aligned = computeJsonPatch(base.data, current.data, '', [], info);
    if (!aligned.length || !info.arrays) return aligned;
    const plain = jsonpatch.compare(base.data, current.data);
    return patchSize(plain) < patchSize(aligned) ? plain : aligned;
  }
  if (format === MERGE_PATCH && json) return computeMergePatch(base.data, current.data);
  if (format === SPLICE && !json) {
    return isTextType(current.type)
      ? computeTextSplices(textOf(base), textOf(current))
      : computeByteSplices(representationBytes(base), representationBytes(current));
  }
  return undefined;
}

// Returns { format, data } for the smallest patch in any accepted format (the
// client's order breaks ties), or { full: true } when the full representation
// should be sent: the media type changed, no accepted format can express the
// change, or no patch is smaller than the representation. With patchOnly, a patch
// is returned even when it is not smaller (a change to merge must be a patch).
function buildUpdate(base, current, accept, { patchOnly = false } = {}) {
  if (essence(base.type) !== essence(current.type)) return { full: true };
  const prefs = [...new Set(Array.isArray(accept) && accept.length ? accept : DEFAULT_ACCEPT)];
  let best = null;
  for (const format of prefs) {
    const data = patchFor(format, base, current);
    if (data === undefined) continue;
    const size = patchSize(data);
    if (!best || size < best.size) best = { format, data, size };
  }
  if (!best || (!patchOnly && best.size >= fullSize(current))) return { full: true };
  return { format: best.format, data: best.data };
}

module.exports = {
  JSON_PATCH, MERGE_PATCH, SPLICE, PATCH_FORMATS, DEFAULT_ACCEPT, acceptOf,
  essence, isJsonType, isTextType, representationBytes,
  computeMergePatch, computeJsonPatch, computeTextSplices, computeByteSplices, editTextSplices, editByteSplices, buildUpdate,
};
