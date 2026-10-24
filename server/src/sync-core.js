'use strict';

const { demoStore } = require('./version-store');
const { buildUpdate, representationBytes, DEFAULT_ACCEPT, isJsonType } = require('./formats');
const { canonical, sameVersion, versionKey, isVersion } = require('./versions');

const MAX_RESOURCES = 1000;
// Results per response when collections are expanded (Section 4.13); members
// beyond it are left for the next request.
const MAX_RESULTS = 2000;

// A client's name for itself in watches and writes (Sections 4.12 and 7.1).
const isPeer = p => typeof p === 'string' && /^[\x21-\x7E]{1,128}$/.test(p);

// A store answers two questions, synchronously or by promise:
//   getCurrent(resource, context)          -> { version, type, data } | null
//   getVersion(resource, version, context) -> { version, type, data } | null
// and may offer
//   snapshot(context)                      -> { getCurrent, getVersion } fixed at one instant
// context is { method, target, headers } of the request, for per-resource
// authorization: return null for a resource the caller may not read (reported as
// 404). getVersion may return null for versions it no longer keeps; the client
// then receives the full representation. Versions are strings or arrays of
// strings (see versions.js); type defaults to application/json.
const defaultStore = demoStore;

const typeOf = rep => rep.type || 'application/json';

// Updates are memoized per store. A version identifier names one immutable state,
// so the update between two versions never changes; when many clients catch up
// from the same versions (for example after an outage) it is computed once.
const MEMO_ENTRIES = 2000;
const memos = new WeakMap();
const stats = { computed: 0, reused: 0 };

function memoizedUpdate(store, resource, base, current, accept) {
  if (!memos.has(store)) memos.set(store, new Map());
  const memo = memos.get(store);
  const prefix = `${resource}\n${versionKey(base.version)}\n${versionKey(current.version)}\n`;
  const key = prefix + (accept || []).join(',');
  if (memo.has(key)) {
    const hit = memo.get(key);
    memo.delete(key);
    memo.set(key, hit);
    stats.reused++;
    return hit;
  }
  // An update a write produced (rememberUpdate) serves every client that accepts its format.
  const known = memo.get(`${prefix}known`);
  const update = known && (accept || DEFAULT_ACCEPT).includes(known.format) && Buffer.byteLength(JSON.stringify(known.data)) < representationBytes({ ...current, type: typeOf(current) }).length
    ? known
    : buildUpdate({ ...base, type: typeOf(base) }, { ...current, type: typeOf(current) }, accept);
  if (update !== known) stats.computed++;
  remember(memo, key, update);
  // Asking for the chosen format alone yields the same patch: a link to it is then
  // served from this entry.
  if (update.format) remember(memo, prefix + update.format, update);
  return update;
}

// The edits that turned one version of a text or binary resource into the next,
// as they were made (splices with insertions as arrays of units), when the change
// went through this server. Merging a change made from an older version follows
// them instead of guessing the edits by comparing versions.
const EDIT_ENTRIES = 20000;
const edits = new WeakMap();
function recordEdit(store, resource, from, to, splices) {
  if (!edits.has(store)) edits.set(store, new Map());
  remember(edits.get(store), `${resource}\n${versionKey(from)}\n${versionKey(to)}`, splices, EDIT_ENTRIES);
}
function recordedEdit(store, resource, from, to) {
  return edits.get(store)?.get(`${resource}\n${versionKey(from)}\n${versionKey(to)}`);
}

// Records an update between two versions that is already known (a merge
// produced it), so that it is not computed by comparing the versions.
function rememberUpdate(store, resource, from, to, update) {
  if (!memos.has(store)) memos.set(store, new Map());
  remember(memos.get(store), `${resource}\n${versionKey(from)}\n${versionKey(to)}\nknown`, update);
}

function remember(memo, key, value, limit = MEMO_ENTRIES) {
  memo.delete(key);
  memo.set(key, value);
  if (memo.size > limit) memo.delete(memo.keys().next().value);
}

// Store results are trusted data but must have the documented shape.
function checked(rep, method) {
  if (rep === null || rep === undefined) return null;
  if (typeof rep !== 'object' || !isVersion(rep.version)) {
    throw new TypeError(`store.${method} must return null or { version, data, type? } with version a string or an array of distinct strings`);
  }
  return rep;
}

// ── Step 1: plan ──────────────────────────────────────────────────────────────
// Which versions each result connects, without computing any update:
//   { status: 404 } | { status: 409 } | { status: 304, to }
//   { status: 200, from, to, baseline? }   from: the patch's baseline, or null
// plus the representations read, so the update can follow without reading again.

async function planOne(view, resource, baseline, { recover, context, history = false }) {
  const current = checked(await view.getCurrent(resource, context), 'getCurrent');
  // `held`: the client had a version, so the 404 is a change for it.
  if (!current) return { plan: baseline === null ? { status: 404 } : { status: 404, held: true } };
  const to = canonical(current.version);
  if (baseline !== null && sameVersion(baseline, current.version)) return { plan: { status: 304, to }, current };

  const base = baseline === null ? null : checked(await view.getVersion(resource, baseline, context), 'getVersion');
  if (baseline !== null && !base) {
    if (!recover) return { plan: { status: 409 } };
    return { plan: { status: 200, from: null, to, baseline: 'unrecognized' }, current };
  }
  // With history, every version between the baseline and the current one, when the
  // store can list them.
  if (history && base && typeof view.versionsAfter === 'function') {
    const chain = await view.versionsAfter(resource, baseline, context);
    if (Array.isArray(chain) && chain.length > 1 && sameVersion(chain[chain.length - 1].version, current.version)) {
      return { plan: { status: 200, from: canonical(base.version), to, steps: chain.length }, base, current, chain };
    }
  }
  return { plan: { status: 200, from: base ? canonical(base.version) : null, to }, base, current };
}

// ── Step 2: the update ────────────────────────────────────────────────────────

function materialize(store, resource, { plan, base, current, chain }, accept, links) {
  if (plan.status !== 200) return plan;
  if (chain) {
    // One update per version, in order: a patch, or the representation when no
    // accepted patch is smaller.
    const updates = [];
    let prev = base;
    for (const next of chain) {
      const u = memoizedUpdate(store, resource, prev, next, accept);
      updates.push(u.full
        ? { from: null, to: canonical(next.version), type: typeOf(next), full: next }
        : { from: canonical(prev.version), to: canonical(next.version), format: u.format, patch: u.data, mediaType: typeOf(next) });
      prev = next;
    }
    return { status: 200, from: plan.from, to: plan.to, updates, mediaType: typeOf(current) };
  }
  if (base) {
    const update = memoizedUpdate(store, resource, base, current, accept);
    if (!update.full) {
      return withContent({ status: 200, from: plan.from, to: plan.to, format: update.format, patch: update.data, mediaType: typeOf(current) }, resource, links);
    }
  }
  const result = { status: 200, from: null, to: plan.to, type: typeOf(current), full: current };
  if (plan.baseline) result.baseline = plan.baseline;
  return withContent(result, resource, links);
}

// Sizes of patches and representations, remembered per object: memoized updates
// and stored representations are shared between requests.
const sizes = new WeakMap();
function contentSize(result) {
  const key = result.patch !== undefined && result.patch !== null && typeof result.patch === 'object' ? result.patch : result.full;
  if (key && sizes.has(key)) return sizes.get(key);
  const size = result.patch !== undefined
    ? Buffer.byteLength(JSON.stringify(result.patch))
    : representationBytes({ type: result.type, data: result.full.data }).length;
  if (key && typeof key === 'object') sizes.set(key, size);
  return size;
}

// A link's payload: [resource, from, to, format], with versions in canonical form
// and the patch formats this implementation produces abbreviated (null: the full
// representation at `to`).
const FORMAT_CODES = { 'application/json-patch+json': 'j', 'application/merge-patch+json': 'm', 'application/sync-splice+json': 's' };
const FORMATS = Object.fromEntries(Object.entries(FORMAT_CODES).map(([f, c]) => [c, f]));
const linkPayload = (resource, from, to, format) => [resource, from, to, format ? FORMAT_CODES[format] || format : null];

// links: { href(payload), minBytes } returns a link instead of inline content when
// the content would be at least minBytes long.
function withContent(result, resource, links) {
  if (!links || contentSize(result) < links.minBytes) return result;
  const href = links.href(linkPayload(resource, result.from, result.to, result.format));
  const { patch, full, ...rest } = result;
  return { ...rest, href };
}

// ── Requests ──────────────────────────────────────────────────────────────────

// The members of a collection (Section 4.13): a JSON array of resource names, or
// a JSON object whose member names are resource names. Other values have none.
function membersOf(rep, isName) {
  if (!rep || !isJsonType(typeOf(rep))) return [];
  const data = rep.data;
  const names = Array.isArray(data) ? data : data && typeof data === 'object' ? Object.keys(data) : [];
  return names.filter(n => typeof n === 'string' && isName(n));
}
// The version an object-form collection names for a member (undefined if none).
membersOf.version = (rep, member) => {
  const data = rep && rep.data;
  return data && typeof data === 'object' && !Array.isArray(data) && isVersion(data[member]) ? data[member] : undefined;
};

// Plans every baseline independently. A stale or missing resource affects only
// its own entry, never the rest of the request. With consistent: true and a store
// that offers snapshot(), every resource is read from the same instant. With
// expand, members of those collections that the client does not have are planned
// too, from the same view, as if requested with baseline null: members that are
// not requested and were not members at the client's version of the collection
// (all of them when it has none). Members that do not exist (or that the
// requester may not read) are left out. `complete` is false
// when members were left out to stay within MAX_RESULTS; `memberships` maps each
// expanded collection that was read to its members.
async function planResults(baselines, { recover = true, store = defaultStore, context = {}, consistent = false, expand = null, held = null, isName = () => true, history = false } = {}) {
  const snapshotted = consistent && typeof store.snapshot === 'function';
  const view = snapshotted ? await store.snapshot(context) : store;
  const entries = Object.entries(baselines);
  const plans = await Promise.all(entries.map(([resource, baseline]) =>
    planOne(view, resource, baseline, { recover, context, history })));
  const planned = entries.map(([resource], i) => ({ resource, ...plans[i] }));
  let complete = true;
  const memberships = new Map();
  if (expand && expand.length) {
    // `held`: names the client already has from earlier results (a watch).
    const requested = new Set([...entries.map(([r]) => r), ...(held || [])]);
    const added = new Map(); // member -> the version the client has, or null
    const naming = new Map(); // member -> the version the current collection names for it
    for (const p of planned) {
      if (!expand.includes(p.resource) || p.plan.status === 409) continue;
      const members = membersOf(p.current, isName);
      memberships.set(p.resource, members);
      if (p.plan.status === 304) continue; // the client has the members of this version
      // At its version of the collection, the client already had those members: at
      // the versions the collection names for them, if it names versions.
      const had = p.base ? p.base.data : null;
      const hadNames = new Set(p.base ? membersOf(p.base, isName) : []);
      for (const m of members) {
        if (requested.has(m) || added.has(m)) continue;
        if (!hadNames.has(m)) { added.set(m, null); continue; }
        const v = !Array.isArray(had) && had[m];
        const now = membersOf.version(p.current, m);
        if (isVersion(v) && !sameVersion(v, now)) { added.set(m, v); naming.set(m, now); }
      }
    }
    let names = [...added.keys()];
    if (planned.length + names.length > MAX_RESULTS) { complete = false; names = names.slice(0, Math.max(0, MAX_RESULTS - planned.length)); }
    // A value that the store does not have as a version of the member is either a
    // version no longer kept, when the collection names the member's current version
    // (then the client gets the member in full), or not a version at all (then the
    // client is taken to have the member).
    const more = await Promise.all(names.map(async r => {
      const v = added.get(r);
      const first = await planOne(view, r, v, { recover: v === null && recover, context });
      if (first.plan.status !== 409 || v === null) return first;
      const full = await planOne(view, r, null, { recover, context });
      return full.plan.status === 200 && recover && sameVersion(full.plan.to, naming.get(r)) ? { ...full, plan: { ...full.plan, baseline: 'unrecognized' } } : first;
    }));
    names.forEach((resource, i) => {
      if (more[i].plan.status === 200) planned.push({ resource, member: true, ...more[i] });
    });
  }
  return {
    planned,
    allUnchanged: planned.every(p => p.plan.status === 304),
    consistent: snapshotted,
    complete,
    memberships,
  };
}

function materializeAll(planned, { store = defaultStore, accept, links = null } = {}) {
  const results = Object.create(null);
  for (const p of planned) results[p.resource] = materialize(store, p.resource, p, accept, links);
  return results;
}

async function computeResults(baselines, options = {}) {
  const { planned, allUnchanged, consistent } = await planResults(baselines, options);
  return { results: materializeAll(planned, options), allUnchanged, consistent };
}

// Content behind a link: the update from `from` to `to`, or the representation at
// `to`. Returns null when the store no longer has those versions or denies access.
async function resolveLink([resource, from, to, code], { store = defaultStore, context = {} } = {}) {
  const target = checked(await store.getVersion(resource, to, context), 'getVersion');
  if (!target) return null;
  const current = { ...target, type: typeOf(target) };
  if (from === null || code === null) return { type: current.type, data: current.data };
  const base = checked(await store.getVersion(resource, from, context), 'getVersion');
  if (!base) return null;
  const format = FORMATS[code] || code;
  const update = memoizedUpdate(store, resource, base, current, [format]);
  if (update.full || update.format !== format) return null;
  return { type: format, data: update.data, patch: true };
}

// Results of a planned request, rebuilt from the versions alone (for shared result
// documents). Every version involved is read again for this requester; returns
// null if any is no longer available or readable, since the document could then
// not be the same as the one planned.
async function resolvePlanned(plans, { store = defaultStore, context = {}, accept, links = null } = {}) {
  const read = (resource, v) => (v === null ? null : Promise.resolve(store.getVersion(resource, v, context)).then(r => checked(r, 'getVersion')));
  const rebuilt = await Promise.all(plans.map(async ({ resource, plan }) => {
    if (plan.status === 404 || plan.status === 409) return { resource, plan };
    const [current, base] = await Promise.all([read(resource, plan.to), plan.status === 200 ? read(resource, plan.from) : null]);
    if (!current || (plan.status === 200 && plan.from !== null && !base)) return null;
    return { resource, plan, base, current };
  }));
  if (rebuilt.includes(null)) return null;
  return materializeAll(rebuilt, { store, accept, links });
}

module.exports = {
  computeResults, planResults, materializeAll, resolveLink, resolvePlanned,
  defaultStore, MAX_RESOURCES, MAX_RESULTS, isPeer, rememberUpdate, recordEdit, recordedEdit, membersOf, stats,
};
