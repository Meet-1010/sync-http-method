'use strict';

const { canonical, versionKey } = require('./versions');

// In-memory versioned store implementing the SYNC store interface.
//
//   getCurrent(resource)          -> { version, type, data } | null
//   getVersion(resource, version) -> { version, type, data } | null
//   snapshot()                    -> a read view of every resource at one instant
//
// maxVersions bounds the history kept per resource; older versions then yield
// a full representation. commit() applies changes to several resources
// atomically: a snapshot sees all of them or none.
//   subscribe(listener)           -> unsubscribe(); listener(resources) after each change
//   write(changes)                -> atomic conditional write (see below)
//
// commit() may also remove resources ({ resource, deleted: true }); a removed
// resource is absent (null) until a new version is added.
//
// Older versions of text and binary content are kept as the difference from the
// next version (one span replaced), not as copies, so keeping many versions of a
// large document costs little more than the changes. retainedBytes() reports what
// is kept.
function createMemoryStore({ maxVersions = Infinity } = {}) {
  const histories = new Map(); // resource -> [{ version, type, data, seq } | { deleted: true, seq }]
  const listeners = new Set();
  let seq = 0;

  function append(resource, entry) {
    if (!histories.has(resource)) histories.set(resource, []);
    const list = histories.get(resource);
    const prev = list[list.length - 1];
    list.push(entry);
    if (prev && !prev.deleted && !entry.deleted) keepAsDifference(prev, entry);
    if (list.length > maxVersions) list.splice(0, list.length - maxVersions);
  }

  // Replaces older.data by the span that turns newer's content back into it.
  function keepAsDifference(older, newer) {
    const a = newer.data;
    const b = older.data;
    const text = typeof a === 'string' && typeof b === 'string';
    if (!text && !(a instanceof Uint8Array && b instanceof Uint8Array)) return;
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let tail = 0;
    while (tail < a.length - start && tail < b.length - start && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
    const back = { start, end: a.length - tail, with: text ? b.slice(start, b.length - tail) : Uint8Array.prototype.slice.call(b, start, b.length - tail) }; // a copy, so b can be freed
    Object.defineProperty(older, 'data', {
      enumerable: true,
      configurable: true,
      get() {
        const next = newer.data;
        if (text) return next.slice(0, back.start) + back.with + next.slice(back.end);
        const out = new Uint8Array(back.start + back.with.length + next.length - back.end);
        out.set(next.subarray(0, back.start), 0);
        out.set(back.with, back.start);
        out.set(next.subarray(back.end), back.start + back.with.length);
        return Buffer.isBuffer(b) ? Buffer.from(out.buffer, out.byteOffset, out.length) : out;
      },
    });
    older.retained = typeof back.with === 'string' ? Buffer.byteLength(back.with) + 16 : back.with.length + 16;
  }

  const sizeOf = data => (typeof data === 'string' ? Buffer.byteLength(data) : data instanceof Uint8Array ? data.length : Buffer.byteLength(JSON.stringify(data) ?? ''));

  const entryOf = (c, at) => (c.deleted
    ? { deleted: true, seq: at }
    : { version: canonical(c.version), type: c.type || 'application/json', data: c.data, seq: at });

  const notify = resources => { for (const l of [...listeners]) l(resources); };

  // addVersion(resource, version, data, type?) where version is a string or an
  // array of strings (a merge); type defaults to application/json.
  function addVersion(resource, version, data, type) {
    append(resource, entryOf({ version, data, type }, ++seq));
    notify([resource]);
  }

  // commit([{ resource, version, data, type? } | { resource, deleted: true }, ...])
  // applies all at one instant, and notifies subscribers once.
  function commit(changes) {
    const at = ++seq;
    for (const c of changes) append(c.resource, entryOf(c, at));
    notify([...new Set(changes.map(c => c.resource))]);
  }

  const remove = resource => commit([{ resource, deleted: true }]);

  // Atomic conditional write: every change names the version it expects the
  // resource to be at (null: absent). If any expectation fails, nothing is written.
  //   write([{ resource, expect, version, data, type? } | { resource, expect, deleted: true }])
  //     -> { ok: true } | { ok: false, statuses: { [resource]: 412 } }
  function write(changes) {
    const statuses = {};
    for (const c of changes) {
      const cur = live.getCurrent(c.resource);
      const at = cur ? cur.version : null;
      if (c.expect === null ? at !== null : at === null || versionKey(at) !== versionKey(c.expect)) statuses[c.resource] = 412;
    }
    if (Object.keys(statuses).length) return { ok: false, statuses };
    commit(changes.map(({ expect, ...c }) => c));
    return { ok: true };
  }

  const view = upTo => ({
    getCurrent(resource) {
      const list = histories.get(resource);
      if (!list) return null;
      for (let i = list.length - 1; i >= 0; i--) if (list[i].seq <= upTo) return list[i].deleted ? null : list[i];
      return null;
    },
    getVersion(resource, version) {
      const list = histories.get(resource);
      if (!list) return null;
      const key = versionKey(version);
      return list.find(v => !v.deleted && v.seq <= upTo && versionKey(v.version) === key) || null;
    },
    // The versions after `version`, oldest first, up to the current one; null if
    // `version` is not kept or the resource was removed since. (A version named
    // twice is taken at its latest occurrence.)
    versionsAfter(resource, version) {
      const list = histories.get(resource);
      if (!list) return null;
      const key = versionKey(version);
      const i = list.findLastIndex(v => !v.deleted && v.seq <= upTo && versionKey(v.version) === key);
      if (i === -1) return null;
      const after = list.slice(i + 1).filter(v => v.seq <= upTo);
      return after.some(v => v.deleted) ? null : after;
    },
  });

  const live = view(Infinity);

  return {
    addVersion,
    commit,
    remove,
    write,
    getCurrent: live.getCurrent,
    getVersion: live.getVersion,
    versionsAfter: live.versionsAfter,
    getCurrentVersion: live.getCurrent,
    snapshot: () => view(seq),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listResources: () => [...histories.keys()],
    // Bytes of content kept for a resource (every resource if none is named).
    retainedBytes(resource) {
      let total = 0;
      for (const [r, list] of histories) {
        if (resource !== undefined && r !== resource) continue;
        for (const e of list) if (!e.deleted) total += e.retained ?? sizeOf(e.data);
      }
      return total;
    },
  };
}

// Demo data used by the example server, tests and benchmark.
const demo = createMemoryStore();

demo.addVersion('/users', 'v1', {
  '/users/1': { id: 1, name: 'Alice', email: 'alice@example.com' },
  '/users/2': { id: 2, name: 'Bob', email: 'bob@example.com' },
});
demo.addVersion('/users', 'v2', {
  '/users/1': { id: 1, name: 'Alice', email: 'alice@example.com' },
  '/users/2': { id: 2, name: 'Bob', email: 'bob@example.com' },
  '/users/3': { id: 3, name: 'Carol', email: 'carol@example.com' },
});
demo.addVersion('/users', 'v3', {
  '/users/1': { id: 1, name: 'Alice', email: 'alice_new@example.com' },
  '/users/2': { id: 2, name: 'Bob', email: 'bob@example.com' },
  '/users/3': { id: 3, name: 'Carol', email: 'carol@example.com' },
});

demo.addVersion('/posts', 'v1', { '/posts/1': { id: 1, title: 'Hello World', body: 'First post' } });
demo.addVersion('/posts', 'v2', {
  '/posts/1': { id: 1, title: 'Hello World', body: 'First post' },
  '/posts/2': { id: 2, title: 'SYNC', body: 'Catching up many resources in one request' },
});

demo.addVersion('/config', 'v1', { '/config/timeout': 10, '/config/retries': 3 });
demo.addVersion('/config', 'v2', { '/config/timeout': 20, '/config/retries': 3 });
demo.addVersion('/config', 'v3', { '/config/timeout': 30, '/config/retries': 5 });

module.exports = { createMemoryStore, ...demo, demoStore: demo };
