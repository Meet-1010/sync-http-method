'use strict';

const crypto = require('crypto');
const jsonpatch = require('fast-json-patch');
const { isVersion, canonical, sameVersion } = require('./versions');
const {
  JSON_PATCH, MERGE_PATCH, SPLICE, PATCH_FORMATS, DEFAULT_ACCEPT, acceptOf, essence, isJsonType, isTextType, buildUpdate, representationBytes,
} = require('../../shared/formats');
const { base64Encode, base64Decode } = require('../../shared/media');
const { applyMergePatch, applySplice } = require('../../client/src/apply');
const { rebase, mergeAlways, clientEdit, unitsOf, wireSplices } = require('./rebase');
const { JSON_RESULT, impliedFormat, withoutDefaultUnit } = require('./encode');
const { MAX_RESOURCES, isPeer, rememberUpdate, recordEdit, recordedEdit } = require('./sync-core');

// Atomic changes to several resources (application/sync-changes+json, sent with POST):
//
//   { "changes": {
//       "/doc.md": { "base": "v7", "format": "application/sync-splice+json", "data": { ... } },
//       "/todos":  { "base": "t3", "format": "application/merge-patch+json", "data": { ... } },
//       "/new":    { "base": null, "type": "application/json", "data": { ... } },
//       "/old":    { "base": "o2", "delete": true } },
//     "merge": true,
//     "accept": ["application/merge-patch+json", "application/json-patch+json"] }
//
// Each change names the version it was made from (base; null to create a resource
// that must not exist). Either every change is applied, together, or none is.
// Without "merge", a base that is not the current version fails the request (412
// for that resource). With "merge": true, a change from an earlier version is
// rebased onto the current one when the two touch different parts (rebase.js), and
// conflicts otherwise (409); a full representation from an older version is
// merged as the change from its base to it. With "merge": "always" nothing
// conflicts: concurrent changes are merged by fixed rules (rebase.js), and where
// they meet the result says "overlapped": true. Results, per resource:
//   200 { from, to }                     applied; `to` is the new version (absent after delete)
//   200 { from, to, rebased: true, update }  applied after rebasing; `update` brings the
//                                        client's copy (base + its change) to `to`
//   404 the resource does not exist, or may not be read
//   409 { current, reason }              a conflict, or the base is no longer kept
//   412 { current }                      the base is not the current version
//   422 { reason }                       the change is invalid or does not apply
//   424                                  not applied because another change failed
// The response is 200 when everything was applied and 409 otherwise.

const SYNC_CHANGES_TYPE = 'application/sync-changes+json';
const ATTEMPTS = 4;
const defaultVersion = () => crypto.randomBytes(9).toString('base64url');

const problemOf = (status, title, detail) => ({
  status,
  headers: { 'Content-Type': 'application/problem+json' },
  body: Buffer.from(JSON.stringify({ title, status, detail })),
});

function validate(request, isResourceName) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) return 'Request content must be a JSON object';
  const { changes, merge, accept } = request;
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return 'Missing or invalid changes';
  const names = Object.keys(changes);
  if (!names.length) return 'No changes';
  if (!names.every(isResourceName)) return 'Resource names must be absolute paths on this origin, such as "/users"';
  if (merge !== undefined && typeof merge !== 'boolean' && merge !== 'always') return 'merge must be a boolean or "always"';
  if (accept !== undefined && (!Array.isArray(accept) || !accept.every(a => typeof a === 'string'))) return 'accept must be an array of media types';
  if (request.peer !== undefined && !isPeer(request.peer)) return 'peer must be 1 to 128 printable ASCII characters, without spaces';
  if (request.compact !== undefined && typeof request.compact !== 'boolean') return 'compact must be a boolean';
  for (const [name, c] of Object.entries(changes)) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) return `Change for ${name} must be an object`;
    if (c.base !== null && !(isVersion(c.base) && (typeof c.base === 'string' ? [c.base] : c.base).every(id => /^[\x20-\x7E]+$/.test(id)))) {
      return `base for ${name} must be null or a version`;
    }
    const kinds = ['format' in c, 'type' in c, c.delete === true].filter(Boolean).length;
    // A patch may leave its format implied (Section 7.1): data without format or type.
    const implied = kinds === 0 && 'data' in c && c.base !== null;
    if (kinds !== 1 && !implied) return `Change for ${name} must have exactly one of format (a patch), type (a representation), or delete`;
    if (c.delete === true && c.base === null) return `Cannot delete ${name} without a base`;
    if ('format' in c && (!PATCH_FORMATS.includes(String(c.format).toLowerCase()) || !('data' in c))) return `Change for ${name}: unsupported patch format or no data`;
    if ('format' in c && c.base === null) return `A patch for ${name} needs a base`;
    if ('type' in c && (typeof c.type !== 'string' || !('data' in c))) return `Change for ${name}: a representation needs a type and data`;
    if ('type' in c && c.encoding !== undefined && c.encoding !== 'base64') return `Change for ${name}: encoding must be "base64"`;
  }
  return null;
}

// The data of a full representation sent by the client, in the store's form.
function representationOf(c) {
  if (isJsonType(c.type)) {
    if (c.encoding) throw new Error('JSON representations are not base64-encoded');
    return c.data;
  }
  if (isTextType(c.type) && c.encoding === undefined) {
    if (typeof c.data !== 'string') throw new Error('a text representation must be a string');
    return c.data;
  }
  if (typeof c.data !== 'string' || c.encoding !== 'base64') throw new Error('a binary representation must be base64 with "encoding": "base64"');
  return base64Decode(c.data);
}

// Applies a client's patch to a representation; throws if it does not apply.
function applyPatch(format, rep, data) {
  if (format === JSON_PATCH) {
    if (!isJsonType(rep.type)) throw new Error('JSON Patch applies to JSON representations');
    return jsonpatch.applyPatch(JSON.parse(JSON.stringify(rep.data)), data, true).newDocument;
  }
  if (format === MERGE_PATCH) {
    if (!isJsonType(rep.type)) throw new Error('JSON Merge Patch applies to JSON representations');
    return applyMergePatch(rep.data, data);
  }
  if (!isJsonType(rep.type) && format === SPLICE) {
    const target = isTextType(rep.type) && data.unit === 'codepoint'
      ? (typeof rep.data === 'string' ? rep.data : Buffer.from(rep.data).toString('utf8'))
      : new Uint8Array(typeof rep.data === 'string' ? Buffer.from(rep.data, 'utf8') : rep.data);
    const out = applySplice(target, data);
    return isTextType(rep.type) && typeof out !== 'string' ? Buffer.from(out).toString('utf8') : out;
  }
  throw new Error(`${format} does not apply to ${rep.type}`);
}

// A splice patch the merge produced, as an update to `rep`, when the client
// accepts splices and it is smaller than the representation.
function spliceUpdate(splices, rep, accept) {
  if (!splices || !(accept || DEFAULT_ACCEPT).includes(SPLICE)) return null;
  return Buffer.byteLength(JSON.stringify(splices)) < representationBytes(rep).length ? { format: SPLICE, data: splices } : null;
}

// The update that brings the client's copy (`mine`) to the merged representation, for the response.
function updateFor(mine, merged, accept, splices) {
  const known = spliceUpdate(splices, merged, accept);
  if (known) return known;
  const u = buildUpdate(mine, merged, accept);
  if (!u.full) return { format: u.format, data: u.data };
  if (isJsonType(merged.type)) return { type: merged.type, data: merged.data };
  if (isTextType(merged.type)) return { type: merged.type, data: typeof merged.data === 'string' ? merged.data : Buffer.from(merged.data).toString('utf8') };
  return { type: merged.type, encoding: 'base64', data: base64Encode(merged.data) };
}

// The versions of a text or binary resource after `base`, oldest first, up to
// `current`, each with the edit recorded for it (see rebase.js stepsOf), or null
// when the store cannot list them.
async function chainOf(store, resource, base, current, context) {
  if (typeof store.versionsAfter !== 'function') return null;
  const after = await store.versionsAfter(resource, base.version, context);
  if (!Array.isArray(after) || !after.length || !sameVersion(after[after.length - 1].version, current.version)) return null;
  if (after.some(v => essence(v.type || 'application/json') !== essence(current.type))) return null;
  let prev = base;
  return after.map(rep => {
    const step = { rep: { ...rep, type: rep.type || 'application/json' }, edit: recordedEdit(store, resource, prev.version, rep.version) };
    prev = rep;
    return step;
  });
}

// The edit a splice patch makes to `rep`, as unit splices in wire form, or null.
// The patch a change carries, with what a compact change leaves implied filled in:
// its format (the first accepted for the media type of the version it applies to)
// and a splice's unit (code points for text, octets otherwise).
function patchOf(c, rep, accept) {
  if ('type' in c || c.delete === true) return { format: null, data: c.data };
  const format = c.format ? c.format.toLowerCase() : impliedFormat(accept, rep.type);
  let data = c.data;
  if (format === SPLICE && data && typeof data === 'object' && !Array.isArray(data) && data.unit === undefined) {
    data = { ...data, unit: isTextType(rep.type) ? 'codepoint' : 'byte' };
  }
  return { format, data };
}

function editOfPatch(rep, patch) {
  if (isJsonType(rep.type)) return null;
  const text = isTextType(rep.type) && patch.unit === 'codepoint';
  if (!text && patch.unit !== 'byte') return null;
  return wireSplices(clientEdit(unitsOf(rep, text), patch, text), text);
}

// Plans every change against the current versions: { entries, results, failed }.
async function plan(request, { store, context, newVersion }) {
  // 'parts': merge changes to different parts, conflicts otherwise; 'always': never conflict.
  const mode = request.merge === 'always' ? 'always' : request.merge === true ? 'parts' : null;
  const accept = acceptOf(request.accept);
  const names = Object.keys(request.changes);
  const reads = await Promise.all(names.map(r => store.getCurrent(r, context)));
  const results = Object.create(null);
  const entries = [];
  const updates = []; // updates known without comparing versions: [resource, from, to, splices]
  const edits = []; // edits as made, to record: [resource, from, to, splices]
  const mediaTypes = new Map(); // resource -> media type of an update, for compact results
  let failed = false;
  const fail = (r, result) => { results[r] = result; failed = true; };

  for (const [k, resource] of names.entries()) {
    const c = request.changes[resource];
    const current = reads[k];
    const base = c.base === null ? null : canonical(c.base);

    if (base === null) {
      if (current) { fail(resource, { status: 412, current: canonical(current.version) }); continue; }
      let data;
      try { data = representationOf(c); } catch (e) { fail(resource, { status: 422, reason: e.message }); continue; }
      const version = newVersion(resource);
      entries.push({ resource, expect: null, version, type: c.type, data });
      results[resource] = { status: 200, from: null, to: version };
      continue;
    }
    if (!current) { fail(resource, { status: 404 }); continue; }
    const cur = { ...current, type: current.type || 'application/json' };
    const now = canonical(current.version);

    if (sameVersion(base, current.version)) {
      if (c.delete) {
        entries.push({ resource, expect: now, deleted: true });
        results[resource] = { status: 200, from: base };
        continue;
      }
      const { format, data } = patchOf(c, cur, accept);
      if (format === undefined) { fail(resource, { status: 422, reason: `no accepted patch format applies to ${cur.type}` }); continue; }
      let rep;
      try {
        rep = format ? { type: cur.type, data: applyPatch(format, cur, data) } : { type: c.type, data: representationOf(c) };
      } catch (e) { fail(resource, { status: 422, reason: e.message }); continue; }
      const version = newVersion(resource);
      entries.push({ resource, expect: now, version, type: rep.type, data: rep.data });
      results[resource] = { status: 200, from: base, to: version };
      // A splice patch is the edit as made, and the update for watchers at `now`.
      const edit = format === SPLICE ? editOfPatch(cur, data) : null;
      if (edit) { edits.push([resource, now, version, edit]); updates.push([resource, now, version, data]); }
      continue;
    }

    // The resource moved on since the client's base.
    if (!mode) { fail(resource, { status: 412, current: now }); continue; }
    if (c.delete) {
      if (mode !== 'always') { fail(resource, { status: 409, current: now, reason: 'a deletion cannot be merged with a newer version' }); continue; }
      // merge: "always": the client's deletion, the later change, wins.
      entries.push({ resource, expect: now, deleted: true });
      results[resource] = { status: 200, from: base, rebased: true, overlapped: true };
      continue;
    }
    const baseRep = await store.getVersion(resource, base, context);
    const b = baseRep && { ...baseRep, type: baseRep.type || 'application/json' };
    // A patch's implied format follows the version it was made from (or, if that is
    // no longer kept, the current one).
    const { format, data: patchData } = patchOf(c, b || cur, accept);
    if (format === undefined) { fail(resource, { status: 422, reason: `no accepted patch format applies to ${(b || cur).type}` }); continue; }
    let full;
    try { full = format ? null : { type: c.type, data: representationOf(c) }; } catch (e) { fail(resource, { status: 422, reason: e.message }); continue; }
    if (!baseRep && !(mode === 'always' && full)) { fail(resource, { status: 409, current: now, reason: 'the base version is no longer kept' }); continue; }
    let mine;
    try { mine = full || { type: b.type, data: applyPatch(format, b, patchData) }; } catch (e) { fail(resource, { status: 422, reason: e.message }); continue; }
    // merge: "always" with a representation that cannot be merged (its base is no
    // longer kept, or the media type changed on either side): the client's wins.
    if (mode === 'always' && (!b || essence(mine.type) !== essence(b.type) || essence(mine.type) !== essence(cur.type))) {
      const version = newVersion(resource);
      entries.push({ resource, expect: now, version, type: mine.type, data: mine.data });
      results[resource] = { status: 200, from: base, to: version, rebased: true, overlapped: true };
      continue;
    }
    let patchFormat = format;
    let patch = patchData;
    if (full) {
      // A full representation from an older version: the change is from its base to it.
      if (essence(mine.type) !== essence(b.type)) { fail(resource, { status: 409, current: now, reason: 'the media type changed since the base' }); continue; }
      const derived = buildUpdate(b, mine, isJsonType(b.type) ? [JSON_PATCH, MERGE_PATCH] : [SPLICE], { patchOnly: true });
      if (derived.full) { fail(resource, { status: 409, current: now, reason: 'the change cannot be expressed as a patch to merge' }); continue; }
      patchFormat = derived.format;
      patch = derived.data;
    }
    const chain = patchFormat === SPLICE && !isJsonType(cur.type) ? await chainOf(store, resource, b, cur, context) : null;
    const merged = mode === 'always' ? mergeAlways(patchFormat, b, cur, mine, patch, chain) : rebase(patchFormat, b, cur, patch, chain);
    if (merged.conflict) { fail(resource, { status: 409, current: now, reason: merged.conflict }); continue; }
    const version = newVersion(resource);
    entries.push({ resource, expect: now, version, type: cur.type, data: merged.data });
    results[resource] = { status: 200, from: base, to: version, rebased: true, ...(merged.overlapped ? { overlapped: true } : {}), update: updateFor(mine, { type: cur.type, data: merged.data }, accept, merged.forMine) };
    mediaTypes.set(resource, cur.type);
    if (merged.forTheirs) { updates.push([resource, now, version, merged.forTheirs]); edits.push([resource, now, version, merged.forTheirs]); }
  }
  return { entries, results, failed, updates, edits, mediaTypes };
}

const respondWith = (status, results) => ({ status, headers: { 'Content-Type': JSON_RESULT }, body: Buffer.from(JSON.stringify({ results })) });

// With "compact": true (Section 7.2), status 200 is left out, and so are an update's
// format when it is the first accepted format for the resource's media type and a
// splice's unit when it is the one for that media type.
function compactResults(results, accept, mediaTypes) {
  const out = Object.create(null);
  for (const [resource, r] of Object.entries(results)) {
    if (r.status !== 200) { out[resource] = r; continue; }
    const { status, ...rest } = r;
    const type = mediaTypes.get(resource);
    if (rest.update?.format && rest.update.format === impliedFormat(accept, type)) {
      const { format, ...update } = rest.update;
      rest.update = format === SPLICE ? { ...update, data: withoutDefaultUnit(update.data, type) } : update;
    }
    out[resource] = rest;
  }
  return out;
}

// The whole protocol step for one write: content in, response out.
async function resolveWrite(bodyStr, { store, context, newVersion = defaultVersion, isResourceName }) {
  let request;
  try {
    request = JSON.parse(bodyStr || '');
  } catch {
    return problemOf(400, 'Bad Request', 'Request content is not valid JSON');
  }
  const invalid = validate(request, isResourceName);
  if (invalid) return problemOf(422, 'Unprocessable Content', invalid);
  if (Object.keys(request.changes).length > MAX_RESOURCES) return problemOf(413, 'Content Too Large', `At most ${MAX_RESOURCES} resources per request`);

  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const { entries, results, failed, updates, edits, mediaTypes } = await plan(request, { store, context, newVersion });
    if (failed) {
      for (const r of Object.keys(request.changes)) if (results[r]?.status === 200) results[r] = { status: 424 };
      return respondWith(409, results);
    }
    const outcome = await store.write(entries, context);
    if (outcome.ok) {
      // Watchers that held the previous version receive the merge's own update.
      for (const [resource, from, to, splices] of updates) rememberUpdate(store, resource, from, to, { format: SPLICE, data: splices });
      for (const [resource, from, to, splices] of edits) recordEdit(store, resource, from, to, splices);
      const sent = request.compact === true ? compactResults(results, acceptOf(request.accept), mediaTypes) : results;
      return { ...respondWith(200, sent), applied: { peer: request.peer, results } };
    }
    // Another write landed between reading and writing: plan again from the new
    // versions. Statuses other than 412 are the store's answer (e.g. 403, 404).
    const statuses = outcome.statuses || {};
    if (Object.values(statuses).every(s => s === 412) && attempt + 1 < ATTEMPTS) continue;
    const out = Object.create(null);
    for (const r of Object.keys(request.changes)) out[r] = statuses[r] ? { status: statuses[r] } : { status: 424 };
    return respondWith(409, out);
  }
  return respondWith(409, {});
}

module.exports = { resolveWrite, SYNC_CHANGES_TYPE, validate };
