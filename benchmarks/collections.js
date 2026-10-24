'use strict';

// Collections benchmark: a client that holds a collection of N items reconnects
// after A items were added, D removed and U changed, and must end with exactly the
// server's items. It does not know the new items' names.
//
// - REST, whole list: GET of the collection with every item in it.
// - REST, index + conditional GETs: GET of the list of names, then a conditional
//   GET (If-None-Match) of every item it holds and a GET of every new one.
// - Braid (model): the index as a Braid resource (GET with Parents, range patches),
//   then a GET with Parents of every item held and a GET of every new one.
// - WebDAV sync-collection (model of RFC 6578): REPORT with the sync token, which
//   lists the members changed, added and removed (no content), then a GET of each
//   changed or added member.
// - JMAP (model of RFC 8620): one request with Foo/changes and two Foo/get calls
//   that refer back to its created and updated ids; whole objects.
// - SYNC: one QUERY expanding the collection, with "unchanged": false. With a
//   collection naming its members' versions, the request carries the collection's
//   version only; with a list of names, it carries the version of every member held.
//
// Requests one by one (per-resource) use HTTP/1.1 with 6 connections, as browsers
// do, and separately HTTP/2 with one connection. Every approach goes through the
// same proxy (counting bytes, adding the round trip); every client's final items
// are checked against the server's.

const http = require('http');
const http2 = require('http2');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const { syncHandler, createMemoryStore } = require('../server/src/package');
const { startProxy } = require('./lib/proxy');
const { rng } = require('./lib/dataset');
const { braidUpdate, applyBraid } = require('./lib/braid');

// Range patches for an object (Braid model): one per changed or added member, and
// one with empty content per removed member.
function braidObjectUpdate(base, cur) {
  const range = k => `/${k.replace(/~/g, '~0').replace(/\//g, '~1')}`;
  const patches = Object.keys(cur).filter(k => JSON.stringify(base[k]) !== JSON.stringify(cur[k])).map(k => ({ unit: 'json', range: range(k), content: JSON.stringify(cur[k]) }));
  for (const k of Object.keys(base)) if (!(k in cur)) patches.push({ unit: 'json', range: range(k), content: '' });
  return patches;
}
function applyBraidObject(value, patches) {
  const out = { ...value };
  for (const p of patches) {
    const k = p.range.slice(1).replace(/~1/g, '/').replace(/~0/g, '~');
    if (p.content === '') delete out[k];
    else out[k] = JSON.parse(p.content);
  }
  return out;
}
const { applyResult } = require('../client/src/apply');

const RTT_MS = 40;
const REPS = Number(process.env.REPS || 3);
const N = Number(process.env.N || 500);
const A = Number(process.env.A || 20);
const D = Number(process.env.D || 10);
const U = Number(process.env.U || 30);
const H1_POOL = 6;

const PROFILES = {
  lab: { title: 'Lab: minimal request headers, no compression', headers: {}, gzip: false },
  realistic: {
    title: 'Realistic: bearer token + cookie + browser-style headers, gzip',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
      Authorization: `Bearer ${'x'.repeat(240)}`,
      Cookie: `session=${'a'.repeat(110)}`,
    },
    gzip: true,
  },
};

// ── Data: the state the client holds (before) and the server's (after) ──────

const WORDS = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega'.split(' ');

function buildData() {
  const r = rng(2026);
  let v = 0;
  const version = () => `v${(++v).toString(36).padStart(5, '0')}`;
  const words = n => Array.from({ length: n }, () => WORDS[Math.floor(r() * WORDS.length)]).join(' ');
  const item = id => ({ id, title: words(5), done: false, tags: [WORDS[id % WORDS.length], WORDS[(id * 7) % WORDS.length]], notes: words(30) });
  const before = new Map();
  for (let i = 0; i < N; i++) before.set(`/todos/${i}`, { version: version(), data: item(i) });
  const after = new Map(before);
  const names = [...before.keys()];
  const pick = () => names.splice(Math.floor(r() * names.length), 1)[0];
  const removed = Array.from({ length: D }, pick);
  for (const n of removed) after.delete(n);
  const changed = Array.from({ length: U }, pick);
  for (const n of changed) {
    const old = before.get(n).data;
    after.set(n, { version: version(), data: { ...old, done: true, title: `${old.title} (edited)` } });
  }
  const added = Array.from({ length: A }, (_, k) => `/todos/${N + k}`);
  for (const [k, n] of added.entries()) after.set(n, { version: version(), data: item(N + k) });
  const collection = (items, tag) => ({ version: tag, versions: Object.fromEntries([...items].map(([n, e]) => [n, e.version])), names: [...items.keys()] });
  return { before, after, removed, changed, added, cBefore: collection(before, 'c1'), cAfter: collection(after, 'c2') };
}

// ── The server: every approach, from the same data ──────────────────────────

function makeServer(data, profile) {
  const { before, after, cBefore, cAfter } = data;
  const versionsOf = new Map(); // name -> Map(version -> data)
  for (const items of [before, after]) for (const [n, e] of items) {
    if (!versionsOf.has(n)) versionsOf.set(n, new Map());
    versionsOf.get(n).set(e.version, e.data);
  }

  // SYNC: one store with both states; collections as an object of versions and as a list.
  const store = createMemoryStore();
  for (const [n, e] of before) store.addVersion(n, e.version, e.data);
  store.addVersion('/todos/', cBefore.version, cBefore.versions);
  store.addVersion('/list/', 'l1', cBefore.names);
  store.commit([
    ...data.removed.map(n => ({ resource: n, deleted: true })),
    ...[...after].filter(([n, e]) => !before.has(n) || before.get(n).version !== e.version).map(([n, e]) => ({ resource: n, version: e.version, data: e.data })),
    { resource: '/todos/', version: cAfter.version, data: cAfter.versions },
    { resource: '/list/', version: 'l2', data: cAfter.names },
  ]);
  const sync = syncHandler({ store });

  const send = (req, res, status, headers, body) => {
    if (body === undefined) { res.writeHead(status, headers); return res.end(); }
    let buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const h = { ...headers };
    if (profile.gzip && buf.length >= 1024 && /gzip/.test(req.headers['accept-encoding'] || '')) {
      buf = zlib.gzipSync(buf);
      h['Content-Encoding'] = 'gzip';
      h.Vary = 'Accept-Encoding';
    }
    h['Content-Length'] = buf.length;
    res.writeHead(status, h);
    res.end(buf);
  };
  const readBody = req => new Promise(resolve => { const c = []; req.on('data', d => c.push(d)); req.on('end', () => resolve(Buffer.concat(c).toString('utf8'))); });

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (p.startsWith('/sync')) return sync(req, res, () => { res.statusCode = 404; res.end(); });
    if (p === '/rest/all') return send(req, res, 200, { 'Content-Type': 'application/json', ETag: '"c2"' }, Object.fromEntries([...after].map(([n, e]) => [n, e.data])));
    if (p === '/rest/index') return send(req, res, 200, { 'Content-Type': 'application/json', ETag: '"c2"' }, cAfter.names);
    if (p.startsWith('/rest/item/')) {
      const n = p.slice('/rest/item'.length);
      const e = after.get(n);
      if (!e) return send(req, res, 404, {});
      const etag = `"${e.version}"`;
      if (req.headers['if-none-match'] === etag) return send(req, res, 304, { ETag: etag });
      return send(req, res, 200, { 'Content-Type': 'application/json', ETag: etag }, e.data);
    }
    if (p === '/braid/index' || p.startsWith('/braid/item/')) {
      const index = p === '/braid/index';
      const n = index ? '/todos/' : p.slice('/braid/item'.length);
      const cur = index ? { token: cAfter.version, data: cAfter.versions } : after.get(n) && { token: after.get(n).version, data: after.get(n).data };
      if (!cur) return send(req, res, 404, {});
      const parent = (req.headers.parents || '').replace(/"/g, '');
      const headers = { 'Current-Version': `"${cur.token}"`, Version: `"${cur.token}"` };
      if (parent === cur.token) return send(req, res, 304, headers);
      const baseData = index ? (parent === cBefore.version ? cBefore.versions : null) : versionsOf.get(n)?.get(parent);
      if (!baseData) return send(req, res, 200, { ...headers, 'Content-Type': 'application/json' }, cur.data);
      // Range patches, in a JSON body for the model (their content as on the wire).
      const u = index ? { patches: braidObjectUpdate(baseData, cur.data) } : braidUpdate({ data: baseData }, { data: cur.data });
      if (u.body) return send(req, res, 200, { ...headers, 'Content-Type': 'application/json' }, u.body);
      return send(req, res, 200, { ...headers, Parents: `"${parent}"`, Patches: String(u.patches.length), 'Content-Type': 'application/braid-patches+json' }, u.patches);
    }
    if (p === '/dav/todos/' && req.method === 'REPORT') {
      // RFC 6578 sync-collection: changed and added members with their entity tags;
      // removed members with status 404. New sync-token.
      await readBody(req);
      const rows = [];
      for (const [n, e] of after) if (!before.has(n) || before.get(n).version !== e.version) {
        rows.push(`<D:response><D:href>${n}</D:href><D:propstat><D:prop><D:getetag>"${e.version}"</D:getetag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`);
      }
      for (const n of data.removed) rows.push(`<D:response><D:href>${n}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`);
      const xml = `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">${rows.join('')}<D:sync-token>http://example.com/ns/sync/c2</D:sync-token></D:multistatus>`;
      return send(req, res, 207, { 'Content-Type': 'application/xml; charset=utf-8' }, xml);
    }
    if (p === '/jmap' && req.method === 'POST') {
      // RFC 8620: Todo/changes since the client's state, then Todo/get of the created
      // and of the updated ids (back-references), in one request.
      const body = JSON.parse(await readBody(req));
      const since = body.methodCalls[0][1].sinceState;
      assert.strictEqual(since, 'c1');
      const created = [...after.keys()].filter(n => !before.has(n));
      const updated = [...after].filter(([n, e]) => before.has(n) && before.get(n).version !== e.version).map(([n]) => n);
      const get = ids => ({ accountId: 'a', state: 'c2', list: ids.map(n => ({ ...after.get(n).data, id: n })), notFound: [] });
      return send(req, res, 200, { 'Content-Type': 'application/json' }, {
        methodResponses: [
          ['Todo/changes', { accountId: 'a', oldState: 'c1', newState: 'c2', hasMoreChanges: false, created, updated, destroyed: data.removed }, '0'],
          ['Todo/get', get(created), '1'],
          ['Todo/get', get(updated), '2'],
        ],
        sessionState: 's1',
      });
    }
    res.writeHead(404); res.end();
  };
  return { handler };
}

// ── Transport ────────────────────────────────────────────────────────────────

function clientHeaders(profile) {
  const h = { ...profile.headers };
  if (profile.gzip) h['Accept-Encoding'] = 'gzip';
  return h;
}

const decode = (headers, raw) => (headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(raw) : raw).toString('utf8');

function h1(port, profile, counter) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: H1_POOL });
  const request = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
    counter.requests++;
    const req = http.request({ host: '127.0.0.1', port, path: p, method, agent, headers: { ...clientHeaders(profile), ...headers, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: decode(res.headers, Buffer.concat(chunks)) }));
    });
    req.on('error', reject);
    req.end(body);
  });
  return { request, close: () => agent.destroy() };
}

function h2(port, profile, counter) {
  const session = http2.connect(`http://127.0.0.1:${port}`);
  const request = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
    counter.requests++;
    const req = session.request({ ':method': method, ':path': p, ...Object.fromEntries(Object.entries({ ...clientHeaders(profile), ...headers }).map(([k, v]) => [k.toLowerCase(), v])) });
    let status;
    let resHeaders;
    const chunks = [];
    req.on('response', h => { status = h[':status']; resHeaders = h; });
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve({ status, headers: resHeaders, text: decode(resHeaders, Buffer.concat(chunks)) }));
    req.on('error', reject);
    req.end(body);
  });
  return { request, close: () => session.close() };
}

// ── Clients: each returns the items it ends with (name -> data) ──────────────

// What SyncClient sends by default: its patch formats, and compact results without unchanged ones.
const SYNC_CLIENT = { unchanged: false, compact: true }; // the default accept list is not sent
const IMPLIED_JSON = 'application/merge-patch+json'; // the first JSON format in the default list
const compactResult = (res, heldJson = true) => {
  if (res.status !== undefined) return res;
  const out = { status: 200, ...res };
  if (out.from && !out.format && !out.type) out.format = heldJson ? IMPLIED_JSON : 'application/sync-splice+json';
  return out;
};

const startState = data => new Map([...data.before].map(([n, e]) => [n, { version: e.version, data: e.data }]));

const clients = {
  async restAll(t) {
    const r = await t.request('GET', '/rest/all', { 'If-None-Match': '"c1"' });
    return new Map(Object.entries(JSON.parse(r.text)));
  },

  async restIndex(t, data) {
    const held = startState(data);
    const names = JSON.parse((await t.request('GET', '/rest/index', { 'If-None-Match': '"c1"' })).text);
    const out = new Map();
    await Promise.all(names.map(async n => {
      const h = held.get(n);
      const r = await t.request('GET', `/rest/item${n}`, h ? { 'If-None-Match': `"${h.version}"` } : {});
      out.set(n, r.status === 304 ? h.data : JSON.parse(r.text));
    }));
    return out;
  },

  async braid(t, data) {
    const held = startState(data);
    const idx = await t.request('GET', '/braid/index', { Parents: `"${data.cBefore.version}"` });
    const indexValue = idx.headers.patches ? applyBraidObject(data.cBefore.versions, JSON.parse(idx.text)) : JSON.parse(idx.text);
    const out = new Map();
    await Promise.all(Object.keys(indexValue).map(async n => {
      const h = held.get(n);
      const r = await t.request('GET', `/braid/item${n}`, h ? { Parents: `"${h.version}"` } : {});
      if (r.status === 304) out.set(n, h.data);
      else if (r.headers.patches) out.set(n, applyBraid(h.data, { patches: JSON.parse(r.text).map(p => ({ ...p, content_text: p.content })) }));
      else out.set(n, JSON.parse(r.text));
    }));
    return out;
  },

  async webdav(t, data) {
    const held = startState(data);
    const body = '<?xml version="1.0" encoding="utf-8"?>\n<D:sync-collection xmlns:D="DAV:"><D:sync-token>http://example.com/ns/sync/c1</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>';
    const r = await t.request('REPORT', '/dav/todos/', { 'Content-Type': 'application/xml; charset=utf-8', Depth: '1' }, body);
    const out = new Map([...held].map(([n, e]) => [n, e.data]));
    const toGet = [];
    for (const m of r.text.matchAll(/<D:response><D:href>([^<]+)<\/D:href>(.*?)<\/D:response>/g)) {
      if (/404 Not Found/.test(m[2])) out.delete(m[1]);
      else toGet.push(m[1]);
    }
    await Promise.all(toGet.map(async n => out.set(n, JSON.parse((await t.request('GET', `/rest/item${n}`)).text))));
    return out;
  },

  async jmap(t, data) {
    const held = startState(data);
    const body = JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:example:todo'],
      methodCalls: [
        ['Todo/changes', { accountId: 'a', sinceState: 'c1' }, '0'],
        ['Todo/get', { accountId: 'a', '#ids': { resultOf: '0', name: 'Todo/changes', path: '/created' } }, '1'],
        ['Todo/get', { accountId: 'a', '#ids': { resultOf: '0', name: 'Todo/changes', path: '/updated' } }, '2'],
      ],
    });
    const r = JSON.parse((await t.request('POST', '/jmap', { 'Content-Type': 'application/json' }, body)).text);
    const out = new Map([...held].map(([n, e]) => [n, e.data]));
    const [[, changes], [, created], [, updated]] = r.methodResponses;
    for (const n of changes.destroyed) out.delete(n);
    for (const o of [...created.list, ...updated.list]) { const { id, ...rest } = o; out.set(id, { ...rest, id: rest.id ?? Number(id.split('/').pop()) }); }
    return out;
  },

  // SYNC with a collection naming its members' versions: the request names only the collection.
  async syncVersions(t, data) {
    const held = startState(data);
    const body = JSON.stringify({ baselines: { '/todos/': data.cBefore.version }, expand: ['/todos/'], ...SYNC_CLIENT });
    const r = JSON.parse((await t.request('QUERY', '/sync', { 'Content-Type': 'application/sync-baseline+json' }, body)).text);
    return syncApply(held, r.results, '/todos/', data.cBefore.versions, v => Object.keys(v));
  },

  // SYNC with a collection that lists names: the request names every member held.
  async syncList(t, data) {
    const held = startState(data);
    const baselines = { '/list/': 'l1', ...Object.fromEntries([...held].map(([n, e]) => [n, e.version])) };
    const body = JSON.stringify({ baselines, expand: ['/list/'], ...SYNC_CLIENT });
    const r = JSON.parse((await t.request('QUERY', '/sync', { 'Content-Type': 'application/sync-baseline+json' }, body)).text);
    return syncApply(held, r.results, '/list/', data.cBefore.names, v => v);
  },
};

function syncApply(held, results, collection, collectionBefore, namesOf) {
  const items = new Map(held);
  let members = collectionBefore;
  for (const [n, received] of Object.entries(results)) {
    const res = compactResult(received);
    // The collection's result: a patch from the version held, or the whole value.
    if (n === collection) { members = applyResult(collectionBefore, res.from, res); continue; }
    if (res.status === 404) { items.delete(n); continue; }
    const h = items.get(n);
    items.set(n, { version: res.to, data: applyResult(h?.data, h?.version ?? null, res) });
  }
  const names = new Set(namesOf(members));
  return new Map([...items].filter(([n]) => names.has(n)).map(([n, e]) => [n, e.data]));
}

// ── Running ──────────────────────────────────────────────────────────────────

const APPROACHES = [
  ['REST: whole list', 'restAll', ['h1']],
  ['REST: index + conditional GETs', 'restIndex', ['h1', 'h2']],
  ['Braid (model): index + GET with Parents per item', 'braid', ['h1', 'h2']],
  ['WebDAV sync-collection (model, RFC 6578) + GETs', 'webdav', ['h1', 'h2']],
  ['JMAP (model, RFC 8620): changes + get, one request', 'jmap', ['h1']],
  ['SYNC: collection naming versions (one baseline)', 'syncVersions', ['h1']],
  ['SYNC: collection listing names (a baseline per item held)', 'syncList', ['h1']],
];

async function runOne(data, profile, key, transport) {
  const { handler } = makeServer(data, profile);
  const server = transport === 'h2' ? http2.createServer(handler) : http.createServer(handler);
  if (transport === 'h1') server.keepAliveTimeout = 60000;
  const port = await new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const proxy = await startProxy(port, RTT_MS / 2);
  const counter = { requests: 0 };
  const t = transport === 'h2' ? h2(proxy.port, profile, counter) : h1(proxy.port, profile, counter);
  const t0 = performance.now();
  const items = await clients[key](t, data);
  const ms = performance.now() - t0;
  t.close();
  await proxy.close();
  await new Promise(r => server.close(r));
  // Every client must end with exactly the server's items.
  const expected = new Map([...data.after].map(([n, e]) => [n, e.data]));
  assert.strictEqual(items.size, expected.size, `${key}: ${items.size} items, expected ${expected.size}`);
  for (const [n, d] of expected) assert.deepStrictEqual(items.get(n), d, `${key}: ${n} differs`);
  return { ms, requests: counter.requests, up: proxy.stats.up, down: proxy.stats.down, connections: proxy.stats.connections };
}

const median = xs => { const s = xs.slice().sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

async function main() {
  const data = buildData();
  const out = { N, A, D, U, rttMs: RTT_MS, reps: REPS, profiles: {} };
  for (const [pk, profile] of Object.entries(PROFILES)) {
    const rows = [];
    for (const [label, key, transports] of APPROACHES) {
      for (const transport of transports) {
        const runs = [];
        for (let i = 0; i < REPS; i++) runs.push(await runOne(data, profile, key, transport));
        const row = { label, key, transport, ms: median(runs.map(r => r.ms)), requests: runs[0].requests, up: runs[0].up, down: runs[0].down };
        rows.push(row);
        console.log(`${pk} ${transport} ${label}: ${row.requests} requests, ${(row.up / 1024).toFixed(1)} KB up, ${(row.down / 1024).toFixed(1)} KB down, ${row.ms.toFixed(0)} ms`);
      }
    }
    out.profiles[pk] = { title: profile.title, rows };
  }
  fs.writeFileSync(path.join(__dirname, 'collections-results.json'), JSON.stringify(out, null, 2));
  const md = report(out);
  fs.writeFileSync(path.join(__dirname, 'collections-results.md'), md);
  console.log(md);
}

function report({ profiles }) {
  const kb = n => (n / 1024).toFixed(1);
  let md = `# Collections\n\n**Run at:** ${new Date().toISOString()} on Node ${process.version}\n\n`;
  md += `A client holds a collection of ${N} items (about 0.3 KB of JSON each) and reconnects after ${A} items were added, ${D} removed and ${U} changed (two fields each). It does not know the new items' names, and must end with exactly the server's items (checked). The round trip is ${RTT_MS} ms. Requests one by one use HTTP/1.1 with ${H1_POOL} connections, or HTTP/2 with one. Times are the median of ${REPS} runs; bytes are counted on the wire in both directions, headers included.\n\n`;
  for (const { title, rows } of Object.values(profiles)) {
    md += `## ${title}\n\n| Approach | HTTP | Requests | KB up | KB down | Time (ms) |\n|---|---|---|---|---|---|\n`;
    for (const r of rows) md += `| ${r.label} | ${r.transport === 'h2' ? '2' : '1.1'} | ${r.requests} | ${kb(r.up)} | ${kb(r.down)} | ${r.ms.toFixed(0)} |\n`;
    md += '\n';
  }
  md += `## How to read this\n\n`;
  md += `- JMAP and WebDAV sync-collection are modelled: the server builds their responses in the structure their RFCs define, from the same data. Both need the server to keep a log of changes per collection state; SYNC computes the changes from versions.\n`;
  md += `- JMAP returns whole objects for changed items; SYNC returns patches. WebDAV sync-collection returns names and entity tags only, so the changed items are fetched one by one.\n`;
  md += `- With a collection that names its members' versions, the SYNC request carries one version, as a JMAP state does; with a plain list of names, it carries the version of every item held.\n`;
  md += `- Braid is modelled with range patches per changed member (as in benchmarks/comparative.js); Braid has no collection mechanism, so the index is an ordinary resource.\n`;
  return md;
}

main().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
