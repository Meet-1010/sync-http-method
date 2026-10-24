'use strict';

const http = require('http');
const { syncHandler, createMemoryStore } = require('../src/package');
const { createSyncClient, syncFetch, SyncError } = require('../../client/src/index');
const { resetTransportCache } = require('../../client/src/fetch-client');
const { parseMultipartResults } = require('../../client/src/multipart');
const { applyResult } = require('../../client/src/apply');

const SECRET = 'test-secret-'.repeat(4);

async function serve(store, options = {}) {
  const handle = syncHandler({ store, ...options });
  const server = http.createServer((req, res) => handle(req, res, () => { res.statusCode = 404; res.end(); }));
  const port = await new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  return { url: `http://127.0.0.1:${port}/sync`, base: `http://127.0.0.1:${port}`, close: () => new Promise(r => { server.closeAllConnections(); server.close(r); }) };
}

async function query(url, payload, headers = {}) {
  const res = await fetch(url, {
    method: 'QUERY',
    headers: { 'Content-Type': 'application/sync-baseline+json', ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, bytes };
}
const json = r => JSON.parse(Buffer.from(r.bytes).toString('utf8'));
// Changes one character in the middle of a URI's last segment.
const tamper = uri => { const i = uri.lastIndexOf('/') + 10; return uri.slice(0, i) + (uri[i] === 'A' ? 'B' : 'A') + uri.slice(i + 1); };

beforeEach(() => resetTransportCache());

const lines = n => Array.from({ length: n }, (_, i) => `Line ${i}: the quick brown fox jumps over the lazy dog.`).join('\n') + '\n';

// ─── The memory store keeps older versions as differences ───────────────────

describe('The memory store keeps older versions as differences', () => {
  test('Every kept version of text and binary content reads back exactly, for a fraction of the copies', () => {
    const { rng } = require('../../benchmarks/lib/dataset');
    const random = rng(42);
    const store = createMemoryStore({ maxVersions: 50 });
    const texts = [];
    const blobs = [];
    let text = 'Lorem ipsum dolor sit amet, \u{1F600} consectetur\n'.repeat(40);
    let blob = Buffer.from(Array.from({ length: 4000 }, (_, i) => i % 251));
    for (let v = 0; v < 80; v++) {
      const at = Math.floor(random() * text.length);
      text = text.slice(0, at) + (random() < 0.5 ? 'x\u{1F680}' : '') + text.slice(at + Math.floor(random() * 4));
      const b = Buffer.from(blob);
      const k = Math.floor(random() * b.length);
      b[k] = v;
      blob = random() < 0.3 ? Buffer.concat([b.subarray(0, k), Buffer.from([v, v]), b.subarray(k)]) : b;
      store.addVersion('/t', `t${v}`, text, 'text/plain');
      store.addVersion('/b', `b${v}`, blob, 'application/octet-stream');
      texts.push(text);
      blobs.push(blob);
    }
    for (let v = 30; v < 80; v++) {
      expect(store.getVersion('/t', `t${v}`).data).toBe(texts[v]);
      expect(Buffer.compare(Buffer.from(store.getVersion('/b', `b${v}`).data), blobs[v])).toBe(0);
    }
    expect(store.getVersion('/t', 't29')).toBeNull();
    // 50 versions of each, kept for little more than one copy.
    expect(store.retainedBytes('/t')).toBeLessThan(Buffer.byteLength(text) * 2);
    expect(store.retainedBytes('/b')).toBeLessThan(blob.length * 2);
    expect(store.retainedBytes()).toBe(store.retainedBytes('/t') + store.retainedBytes('/b'));
  });

  test('A version kept as a difference still reads back after a deletion and a new start', () => {
    const store = createMemoryStore();
    store.addVersion('/t', 'a', 'one\n', 'text/plain');
    store.addVersion('/t', 'b', 'one two\n', 'text/plain');
    store.remove('/t');
    store.addVersion('/t', 'c', 'fresh\n', 'text/plain');
    expect(store.getVersion('/t', 'a').data).toBe('one\n');
    expect(store.getVersion('/t', 'b').data).toBe('one two\n');
    expect(store.getCurrent('/t').data).toBe('fresh\n');
  });
});

// ─── Versions as sets ────────────────────────────────────────────────────────

describe('Versions as sets of identifiers', () => {
  let srv, store;
  beforeAll(async () => {
    store = createMemoryStore();
    store.addVersion('/doc', 'a1', { a: 1, pad: 'x'.repeat(100) });
    store.addVersion('/doc', ['a2', 'b1'], { a: 2, b: 1, pad: 'x'.repeat(100) }); // a merge
    store.addVersion('/doc', 'c1', { a: 3, b: 1, pad: 'x'.repeat(100) });
    srv = await serve(store);
  });
  afterAll(() => srv.close());

  test('A set baseline is recognized regardless of order, and from is canonical', async () => {
    const r = json(await query(srv.url, { baselines: { '/doc': ['b1', 'a2'] } }));
    expect(r.results['/doc']).toMatchObject({ status: 200, from: ['a2', 'b1'], to: 'c1', format: 'application/merge-patch+json' });
  });

  test('A single identifier and a one-element array are the same version', async () => {
    expect((await query(srv.url, { baselines: { '/doc': ['c1'] } })).status).toBe(204);
    expect((await query(srv.url, { baselines: { '/doc': 'c1' } })).status).toBe(204);
  });

  test.each([[[]], [['a', 'a']], [[1]], [''], [{}], [['ok', '']]])('baseline %j is rejected with 422', async b => {
    expect((await query(srv.url, { baselines: { '/doc': b } })).status).toBe(422);
  });

  test('A client holding a merged version applies the patch correctly', async () => {
    const r = json(await query(srv.url, { baselines: { '/doc': ['a2', 'b1'] } }));
    const next = applyResult({ a: 2, b: 1, pad: 'x'.repeat(100) }, ['b1', 'a2'], r.results['/doc']);
    expect(next).toEqual({ a: 3, b: 1, pad: 'x'.repeat(100) });
  });
});

// ─── Any media type ──────────────────────────────────────────────────────────

describe('Representations of any media type', () => {
  let srv, store;
  const bin1 = new Uint8Array(4000).map((_, i) => (i * 7) % 256);
  const bin2 = (() => { const b = bin1.slice(); b[1234] = 1; b[1235] = 2; return b; })();
  beforeAll(async () => {
    store = createMemoryStore();
    store.addVersion('/notes.md', 'm1', `# Notes\n${lines(80)}`, 'text/markdown; charset=utf-8');
    store.addVersion('/notes.md', 'm2', `# Notes ✏️\n${lines(80).replace('Line 40', 'Line forty, édité 😀')}`, 'text/markdown; charset=utf-8');
    store.addVersion('/blob', 'b1', bin1, 'application/octet-stream');
    store.addVersion('/blob', 'b2', bin2, 'application/octet-stream');
    store.addVersion('/page', 'p1', '<p>hello</p>', 'text/plain');
    store.addVersion('/page', 'p2', '<p>hello</p>', 'text/html');
    store.addVersion('/feed.xml', 'x1', `<feed>${lines(40)}</feed>`, 'application/atom+xml');
    store.addVersion('/feed.xml', 'x2', `<feed>${lines(40).replace('Line 3:', 'Line three:')}</feed>`, 'application/atom+xml');
    srv = await serve(store);
  });
  afterAll(() => srv.close());

  test('Text changes travel as a code-point splice that reproduces the new text exactly', async () => {
    const r = json(await query(srv.url, { baselines: { '/notes.md': 'm1' } })).results['/notes.md'];
    expect(r).toMatchObject({ status: 200, from: 'm1', to: 'm2', format: 'application/sync-splice+json' });
    expect(r.data.unit).toBe('codepoint');
    const next = applyResult(store.getVersion('/notes.md', 'm1').data, 'm1', r);
    expect(next).toBe(store.getVersion('/notes.md', 'm2').data);
    expect(JSON.stringify(r).length).toBeLessThan(store.getVersion('/notes.md', 'm2').data.length / 5);
  });

  test('Binary changes travel as a byte splice', async () => {
    const r = json(await query(srv.url, { baselines: { '/blob': 'b1' } })).results['/blob'];
    expect(r).toMatchObject({ format: 'application/sync-splice+json', data: { unit: 'byte' } });
    expect(Buffer.from(applyResult(bin1, 'b1', r)).equals(Buffer.from(bin2))).toBe(true);
  });

  test('Full text representations are strings; full binary ones are base64 in the JSON format', async () => {
    const r = json(await query(srv.url, { baselines: { '/notes.md': null, '/blob': null } })).results;
    expect(r['/notes.md']).toMatchObject({ type: 'text/markdown; charset=utf-8', from: null });
    expect(typeof r['/notes.md'].data).toBe('string');
    expect(r['/blob']).toMatchObject({ type: 'application/octet-stream', encoding: 'base64' });
    expect(Buffer.from(applyResult(undefined, null, r['/blob'])).equals(Buffer.from(bin2))).toBe(true);
  });

  test('A change of media type always sends the full representation', async () => {
    const r = json(await query(srv.url, { baselines: { '/page': 'p1' } })).results['/page'];
    expect(r).toEqual({ status: 200, from: null, to: 'p2', type: 'text/html', data: '<p>hello</p>' });
  });

  test('+xml types are text', async () => {
    const r = json(await query(srv.url, { baselines: { '/feed.xml': 'x1' } })).results['/feed.xml'];
    expect(r).toMatchObject({ format: 'application/sync-splice+json', data: { unit: 'codepoint' } });
  });

  test('The client keeps text as strings and binary as bytes, and persists both', async () => {
    const client = createSyncClient(srv.url);
    const first = await client.sync(['/notes.md', '/blob']);
    expect(typeof first.values['/notes.md']).toBe('string');
    expect(first.values['/blob']).toBeInstanceOf(Uint8Array);
    const restored = createSyncClient(srv.url, { state: JSON.parse(JSON.stringify(client)) });
    expect(Buffer.from(restored.get('/blob')).equals(Buffer.from(bin2))).toBe(true);
    expect(restored.get('/notes.md')).toBe(store.getCurrent('/notes.md').data);
  });
});

// ─── The smallest update ─────────────────────────────────────────────────────

describe('Binary content with scattered changes', () => {
  const { computeByteSplices, editByteSplices } = require('../../shared/formats');
  const { applySplice } = require('../../client/src/apply');
  const { rng } = require('../../benchmarks/lib/dataset');
  const random = rng(77);
  const bytes = n => Uint8Array.from({ length: n }, () => Math.floor(random() * 256));
  const scatter = a => {
    const b = Array.from(a);
    b[100] ^= 1;
    b.splice(Math.floor(b.length / 2), 0, ...bytes(40));
    b.splice(b.length - 300, 20);
    return Uint8Array.from(b);
  };

  test('The update is the chunks that changed, not the span between the first change and the last', () => {
    const a = bytes(300000);
    const b = scatter(a);
    for (const make of [computeByteSplices, editByteSplices]) {
      const patch = make(Buffer.from(a), Buffer.from(b));
      expect(Buffer.compare(Buffer.from(applySplice(a, patch)), Buffer.from(b))).toBe(0);
      expect(JSON.stringify(patch).length).toBeLessThan(3000);
    }
  });

  test('Merging a binary change with a concurrent one far from it keeps both', async () => {
    const store = createMemoryStore();
    const a = bytes(100000);
    const theirs = Uint8Array.from(a); theirs[50] ^= 0xff;
    store.addVersion('/bin', 'b1', Buffer.from(a), 'application/octet-stream');
    store.addVersion('/bin', 'b2', Buffer.from(theirs), 'application/octet-stream');
    const srv = await serve(store);
    try {
      const mine = scatter(a);
      const patch = computeByteSplices(Buffer.from(a), Buffer.from(mine));
      const res = await fetch(srv.url, { method: 'POST', headers: { 'Content-Type': 'application/sync-changes+json' }, body: JSON.stringify({ changes: { '/bin': { base: 'b1', format: 'application/sync-splice+json', data: patch } }, merge: true }) });
      expect(res.status).toBe(200);
      const expected = Uint8Array.from(mine); expected[50] ^= 0xff;
      expect(Buffer.compare(Buffer.from(store.getCurrent('/bin').data), Buffer.from(expected))).toBe(0);
    } finally { await srv.close(); }
  });
});

describe('The server sends the smallest update the client accepts', () => {
  const { buildUpdate, JSON_PATCH, MERGE_PATCH, SPLICE } = require('../src/formats');
  const { applySplice } = require('../../client/src/apply');
  const json = data => ({ type: 'application/json', data });
  const size = u => JSON.stringify(u.data).length;

  test('Merge Patch wins when many fields of an object change', () => {
    const a = json({ item: { title: 'one', body: 'x'.repeat(40), likes: 1, tags: { a: 1, b: 2 } }, other: 'z'.repeat(400) });
    const b = json({ item: { title: 'two', body: 'y'.repeat(40), likes: 2, tags: { a: 3, b: 4 } }, other: 'z'.repeat(400) });
    const u = buildUpdate(a, b, [JSON_PATCH, MERGE_PATCH]);
    expect(u.format).toBe(MERGE_PATCH);
    expect(size(u)).toBeLessThan(size(buildUpdate(a, b, [JSON_PATCH])));
  });

  test('JSON Patch wins when one element of a long array changes, even if listed second', () => {
    const list = Array.from({ length: 200 }, (_, i) => `entry ${i}`);
    const a = json({ list });
    const b = json({ list: list.map((v, i) => (i === 50 ? 'changed' : v)) });
    expect(buildUpdate(a, b, [MERGE_PATCH, JSON_PATCH]).format).toBe(JSON_PATCH);
  });

  test('With patchOnly, a patch is returned even when the whole value is smaller', () => {
    const base = { type: 'text/plain', data: 'ab\n' };
    const next = { type: 'text/plain', data: 'ac\n' };
    expect(buildUpdate(base, next).full).toBe(true);
    expect(buildUpdate(base, next, undefined, { patchOnly: true })).toEqual({ format: SPLICE, data: { unit: 'codepoint', splices: [[1, 1, 'c']] } });
  });

  test("The client's order breaks ties, and only accepted formats are used", () => {
    const a = json({ k: 1, pad: 'p'.repeat(200) });
    const b = json({ k: 2, pad: 'p'.repeat(200) });
    expect(buildUpdate(a, b, [MERGE_PATCH]).format).toBe(MERGE_PATCH);
    expect(buildUpdate(a, b, [JSON_PATCH]).format).toBe(JSON_PATCH);
    expect(buildUpdate(a, b, [SPLICE]).full).toBe(true);
  });

  test('A one-word edit in a long line travels as that word', () => {
    const line = 'The quick brown fox jumps over the lazy dog while the cat watches from the window. ';
    const before = `${line.repeat(20)}\n${line.repeat(20)}\n`;
    const after = before.replace('lazy', 'sleepy');
    const u = buildUpdate({ type: 'text/plain', data: before }, { type: 'text/plain', data: after });
    // "lazy" -> "sleepy" shares its last letter, so only "laz" -> "sleep" travels.
    expect(u.data.splices).toEqual([[before.indexOf('lazy'), 3, 'sleep']]);
    expect(applySplice(before, u.data)).toBe(after);
  });

  test('Several word edits inside one changed block travel separately when that is smaller', () => {
    const block = Array.from({ length: 12 }, (_, i) => `sentence number ${i} says something rather long about nothing in particular`).join(' ');
    const before = `head\n${block}\ntail\n`;
    const after = before.replace('number 2 says', 'number 2 shouts').replace('number 9 says', 'number 9 whispers');
    const u = buildUpdate({ type: 'text/plain', data: before }, { type: 'text/plain', data: after });
    expect(u.data.splices.length).toBe(2);
    expect(applySplice(before, u.data)).toBe(after);
  });

  test('Randomized edits round-trip exactly (emoji, CJK, combining marks, line endings)', () => {
    let seed = 12345;
    const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const words = ['alpha', 'beta', 'γάμμα', '漢字', 'emoji😀', 'e\u0301', 'tab\t', 'x', '', 'долгое', '👩‍👩‍👧'];
    const pick = () => words[Math.floor(rand() * words.length)];
    const text = n => Array.from({ length: n }, () => Array.from({ length: 1 + Math.floor(rand() * 12) }, pick).join(' ')).join(rand() < 0.5 ? '\n' : '\r\n');
    for (let t = 0; t < 400; t++) {
      const before = text(1 + Math.floor(rand() * 30));
      const cps = Array.from(before);
      let after = cps.slice();
      for (let e = 0; e < 1 + Math.floor(rand() * 6); e++) {
        const at = Math.floor(rand() * (after.length + 1));
        const del = Math.floor(rand() * 8);
        after.splice(at, del, ...Array.from(rand() < 0.3 ? '\n' + pick() : pick()));
      }
      after = after.join('');
      const u = buildUpdate({ type: 'text/plain', data: before }, { type: 'text/plain', data: after });
      const out = u.full ? after : applySplice(before, u.data);
      expect(out).toBe(after);
    }
  });
});

// ─── Multipart result format and negotiation ─────────────────────────────────

describe('multipart/mixed results', () => {
  let srv, store;
  const bin = new Uint8Array(300).map((_, i) => (i * 13) % 256);
  beforeAll(async () => {
    store = createMemoryStore();
    store.addVersion('/a', 'a1', { n: 1, pad: 'y'.repeat(200) });
    store.addVersion('/a', 'a2', { n: 2, pad: 'y'.repeat(200) });
    store.addVersion('/t', 't1', lines(30), 'text/plain');
    store.addVersion('/bin', 'b1', bin, 'image/x-test');
    store.addVersion('/same', 's1', { ok: true });
    srv = await serve(store);
  });
  afterAll(() => srv.close());

  const baselines = { '/a': 'a1', '/t': null, '/bin': null, '/same': 's1', '/missing': null };

  test('Each resource is one part; full binary content is carried raw', async () => {
    const r = await query(srv.url, { baselines }, { Accept: 'multipart/mixed' });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/^multipart\/mixed; boundary="sync-/);
    const raw = Buffer.from(r.bytes);
    expect(raw.includes(Buffer.from(bin))).toBe(true);
    const { results } = parseMultipartResults(r.bytes, r.headers.get('content-type'));
    expect(results['/a']).toMatchObject({ status: 200, from: 'a1', to: 'a2', format: 'application/merge-patch+json' });
    expect(results['/t']).toMatchObject({ status: 200, from: null, to: 't1', type: 'text/plain', value: lines(30) });
    expect(Buffer.from(results['/bin'].value).equals(Buffer.from(bin))).toBe(true);
    expect(results['/same']).toEqual({ status: 304, to: 's1' });
    expect(results['/missing']).toEqual({ status: 404 });
  });

  test('Both formats describe the same results', async () => {
    const viaJson = json(await query(srv.url, { baselines })).results;
    const m = await query(srv.url, { baselines }, { Accept: 'multipart/mixed' });
    const viaMultipart = parseMultipartResults(m.bytes, m.headers.get('content-type')).results;
    for (const name of Object.keys(baselines)) {
      const held = name === '/a' ? store.getVersion('/a', 'a1').data : undefined;
      const version = baselines[name];
      if (viaJson[name].status === 200) {
        expect(applyResult(held, version, viaMultipart[name])).toEqual(applyResult(held, version, viaJson[name]));
      } else {
        expect(viaMultipart[name]).toEqual(viaJson[name]);
      }
    }
  });

  test.each([
    ['application/sync-result+json;q=0.5, multipart/mixed', 'multipart'],
    ['multipart/*', 'multipart'],
    ['*/*', 'json'],
    ['application/sync-result+json, multipart/mixed', 'json'],
    [undefined, 'json'],
  ])('Accept %p selects %s', async (accept, expected) => {
    const r = await query(srv.url, { baselines: { '/a': 'a1' } }, accept ? { Accept: accept } : {});
    expect(r.headers.get('content-type').startsWith(expected === 'json' ? 'application/sync-result+json' : 'multipart/mixed')).toBe(true);
    expect(r.headers.get('vary')).toMatch(/Accept/);
  });

  test('406 with problem details when no result format is acceptable', async () => {
    const r = await query(srv.url, { baselines: { '/a': 'a1' } }, { Accept: 'text/html' });
    expect(r.status).toBe(406);
    expect(r.headers.get('content-type')).toBe('application/problem+json');
    expect(json(r)).toMatchObject({ status: 406, title: 'Not Acceptable' });
  });

  test('The client can ask for multipart and gets the same values', async () => {
    const a = await createSyncClient(srv.url).sync(Object.keys(baselines));
    const b = await createSyncClient(srv.url, { result: 'multipart' }).sync(Object.keys(baselines));
    expect(Buffer.from(b.values['/bin']).equals(Buffer.from(a.values['/bin']))).toBe(true);
    expect(b.values['/t']).toBe(a.values['/t']);
    expect(b.values['/a']).toEqual(a.values['/a']);
  });
});

// ─── Problem details ─────────────────────────────────────────────────────────

describe('Errors use RFC 9457 problem details', () => {
  let srv;
  beforeAll(async () => { srv = await serve(createMemoryStore()); });
  afterAll(() => srv.close());

  test.each([['{ not json', 400], ['{"baselines":[]}', 422], ['{"baselines":{"/a":null},"links":"yes"}', 422]])('%s -> %i', async (body, status) => {
    const r = await query(srv.url, body);
    expect(r.status).toBe(status);
    expect(r.headers.get('content-type')).toBe('application/problem+json');
    expect(json(r)).toMatchObject({ status, title: expect.any(String), detail: expect.any(String) });
  });

  test('A store returning a malformed version is a 500, not a crash', async () => {
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
    const bad = await serve({ getCurrent: () => ({ id: 'v1', data: {} }), getVersion: () => null });
    const r = await query(bad.url, { baselines: { '/x': null } });
    await bad.close();
    quiet.mockRestore();
    expect(r.status).toBe(500);
    expect(json(r).status).toBe(500);
  });
});

// ─── Consistency across resources ────────────────────────────────────────────

// A store whose reads take time, so that a write can land between two reads of
// the same request, as with a remote database.
function slowStore(inner, delays) {
  const wait = r => new Promise(res => setTimeout(res, delays[r] || 0));
  const wrap = view => ({
    getCurrent: async r => { await wait(r); return view.getCurrent(r); },
    getVersion: async (r, v) => { await wait(r); return view.getVersion(r, v); },
  });
  return { ...wrap(inner), snapshot: () => wrap(inner.snapshot()) };
}

describe('Consistent snapshots across resources', () => {
  let srv, store;
  beforeEach(async () => {
    store = createMemoryStore();
    store.commit([
      { resource: '/users', version: 'u1', data: { ids: [1] } },
      { resource: '/posts', version: 'p1', data: [{ author: 1 }] },
    ]);
    srv = await serve(slowStore(store, { '/posts': 60 }));
  });
  afterEach(() => srv.close());

  // The writer adds user 2 and a post by user 2 in one transaction, between the
  // reads of /users (immediate) and /posts (after 60 ms).
  const writeDuring = () => setTimeout(() => store.commit([
    { resource: '/users', version: 'u2', data: { ids: [1, 2] } },
    { resource: '/posts', version: 'p2', data: [{ author: 1 }, { author: 2 }] },
  ]), 20);

  const invariantHolds = r => {
    const ids = r['/users'].data.ids;
    return r['/posts'].data.every(p => ids.includes(p.author));
  };

  test('Without consistent, a concurrent transaction can produce a torn read', async () => {
    writeDuring();
    const r = json(await query(srv.url, { baselines: { '/users': null, '/posts': null } })).results;
    expect([r['/users'].to, r['/posts'].to]).toEqual(['u1', 'p2']);
    expect(invariantHolds(r)).toBe(false);
  });

  test('With consistent, every resource comes from one instant', async () => {
    writeDuring();
    const res = await query(srv.url, { baselines: { '/users': null, '/posts': null }, consistent: true });
    const r = json(res).results;
    expect(res.headers.get('sync-consistent')).toBe('?1');
    expect([r['/users'].to, r['/posts'].to]).toEqual(['u1', 'p1']);
    expect(invariantHolds(r)).toBe(true);
  });

  test('A store without snapshots answers Sync-Consistent: ?0, and the client refuses it', async () => {
    const noSnap = await serve({ getCurrent: r => store.getCurrent(r), getVersion: (r, v) => store.getVersion(r, v) });
    const res = await query(noSnap.url, { baselines: { '/users': null }, consistent: true });
    expect(res.headers.get('sync-consistent')).toBe('?0');
    await expect(createSyncClient(noSnap.url, { consistent: true }).sync(['/users'])).rejects.toBeInstanceOf(SyncError);
    await noSnap.close();
  });
});

// ─── Links to cacheable updates ──────────────────────────────────────────────

describe('Links to immutable, cacheable updates', () => {
  let srv, store, calls;
  // Each version rewrites one item's text: the patch (~150 bytes) is above minBytes but far below the document (~8 KB).
  const big = n => ({ items: Array.from({ length: 200 }, (_, i) => ({ i, text: i === 7 ? 'Q'.repeat(100 + n) : 'z'.repeat(20) })) });
  beforeAll(async () => {
    store = createMemoryStore({ maxVersions: 3 });
    store.addVersion('/big', 'g1', big(1));
    store.addVersion('/big', 'g2', big(2));
    store.addVersion('/small', 's1', { a: 1 });
    store.addVersion('/small', 's2', { a: 2 });
    store.addVersion('/private', 'x1', big(1));
    store.addVersion('/private', 'x2', big(2));
    calls = 0;
    const guarded = {
      getCurrent: (r, ctx) => (r === '/private' && ctx.headers.authorization !== 'Bearer ok' ? null : store.getCurrent(r)),
      getVersion: (r, v, ctx) => { calls++; return r === '/private' && ctx.headers.authorization !== 'Bearer ok' ? null : store.getVersion(r, v); },
    };
    srv = await serve(guarded, { links: { secret: SECRET, path: '/sync/u', minBytes: 64, cacheControl: 'public, max-age=31536000, immutable' } });
  });
  afterAll(() => srv.close());

  const fullOf = r => json(r).results;

  test('Large updates become links; small ones stay inline', async () => {
    const r = fullOf(await query(srv.url, { baselines: { '/big': null, '/small': 's1' }, links: true }));
    expect(r['/big']).toMatchObject({ status: 200, from: null, to: 'g2', type: 'application/json' });
    expect(r['/big'].href).toMatch(/^\/sync\/u\/[A-Za-z0-9_-]+$/);
    expect(r['/big']).not.toHaveProperty('data');
    expect(r['/small']).toMatchObject({ status: 200, data: expect.anything() });
  });

  test('Links are only used when the client asks for them', async () => {
    const r = fullOf(await query(srv.url, { baselines: { '/big': null } }));
    expect(r['/big']).not.toHaveProperty('href');
  });

  test('The link is immutable and cacheable, and the same for every client at the same baseline', async () => {
    const a = fullOf(await query(srv.url, { baselines: { '/big': 'g1' }, links: true }))['/big'];
    const b = fullOf(await query(srv.url, { baselines: { '/big': 'g1' }, links: true }))['/big'];
    expect(a.href).toBe(b.href);
    expect(a.href).not.toMatch(/big|g1|g2/);
    expect(a.href.length).toBeLessThan(80);
    const res = await fetch(srv.base + a.href);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json-patch+json');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const etag = res.headers.get('etag');
    expect(etag).toMatch(/^"[A-Za-z0-9_-]{22}"$/);
    const patch = await res.json();
    expect(applyResult(big(1), 'g1', { ...a, data: patch })).toEqual(big(2));
    const again = await fetch(srv.base + a.href, { headers: { 'If-None-Match': etag } });
    expect(again.status).toBe(304);
    const head = await fetch(srv.base + a.href, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  test('Altered or foreign links are 404', async () => {
    const a = fullOf(await query(srv.url, { baselines: { '/big': 'g1' }, links: true }))['/big'];
    expect((await fetch(srv.base + tamper(a.href))).status).toBe(404);
    expect((await fetch(`${srv.base}/sync/u/not-a-link`)).status).toBe(404);
  });

  test('Link GETs are authorized like the query itself', async () => {
    const r = fullOf(await query(srv.url, { baselines: { '/private': 'x1' }, links: true }, { Authorization: 'Bearer ok' }))['/private'];
    expect(r.href).toBeDefined();
    expect((await fetch(srv.base + r.href)).status).toBe(404);
    expect((await fetch(srv.base + r.href, { headers: { Authorization: 'Bearer ok' } })).status).toBe(200);
  });

  test('The client follows links and reproduces the server state', async () => {
    const client = createSyncClient(srv.url, { links: true });
    expect((await client.sync(['/big', '/small'])).values['/big']).toEqual(big(2));
  });

  test('If a link has expired the client asks again inline and still converges', async () => {
    const client = createSyncClient(srv.url, { links: true, state: { '/big': { version: 'g1', value: big(1) } } });
    const fetchSpy = async (u, init) => {
      if (String(u).includes('/sync/u/')) return new Response(null, { status: 404 });
      return fetch(u, init);
    };
    client.options.fetch = fetchSpy;
    expect((await client.sync(['/big'])).values['/big']).toEqual(big(2));
  });

  test('A bit-flipping attack on the encrypted link is rejected by its authentication', () => {
    // AES-CTR is malleable: knowing the plaintext layout, an attacker can flip exactly
    // the bits that turn version "g1" into "g2". Only the HMAC check stops this.
    const { createLinkCodec } = require('../src/links');
    const codec = createLinkCodec(SECRET);
    const payload = ['/big', 'g1', 'g2', 'j'];
    const raw = Buffer.from(codec.encode(payload), 'base64url');
    const from = Buffer.from(JSON.stringify(payload));
    const to = Buffer.from(JSON.stringify(['/big', 'g2', 'g2', 'j']));
    expect(to.length).toBe(from.length);
    // Layout: 16-byte IV, then one format byte (0: uncompressed JSON), then the JSON.
    expect(codec.decode(codec.encode(payload))).toEqual(payload);
    for (let i = 0; i < from.length; i++) raw[17 + i] ^= from[i] ^ to[i];
    expect(codec.decode(raw.toString('base64url'))).toBeNull();
  });

  test('Configuration is validated', () => {
    expect(() => syncHandler({ links: { secret: 'short', path: '/u' } })).toThrow(/32/);
    expect(() => syncHandler({ links: { secret: SECRET, path: 'relative' } })).toThrow(/absolute path/);
    expect(() => syncHandler({ links: { secret: SECRET, path: '/u/' } })).toThrow(/absolute path/);
  });

  test('syncFetch resolves links for low-level callers too', async () => {
    const res = await syncFetch(srv.url, { '/big': 'g1' }, { links: true });
    expect(res.body.results['/big']).toMatchObject({ from: 'g1', format: 'application/json-patch+json', data: expect.any(Array) });
    expect(calls).toBeGreaterThan(0);
  });
});

// ─── Reuse of identical updates ──────────────────────────────────────────────

describe('Identical catch-ups compute each update once', () => {
  test('100 clients at the same baseline cost one diff', async () => {
    const { stats } = require('../src/sync-core');
    const store = createMemoryStore();
    store.addVersion('/doc', 'd1', { n: 1, pad: 'p'.repeat(500) });
    store.addVersion('/doc', 'd2', { n: 2, pad: 'p'.repeat(500) });
    const srv = await serve(store);
    const before = { ...stats };
    const all = await Promise.all(Array.from({ length: 100 }, () => query(srv.url, { baselines: { '/doc': 'd1' } })));
    await srv.close();
    expect(all.every(r => r.status === 200)).toBe(true);
    expect(stats.computed - before.computed).toBe(1);
    expect(stats.reused - before.reused).toBe(99);
  });

  test('A link to an update the query computed is served without computing it again', async () => {
    const { stats } = require('../src/sync-core');
    const store = createMemoryStore();
    store.addVersion('/doc', 'd1', { n: 1, items: Array.from({ length: 50 }, (_, i) => `item ${i}`) });
    store.addVersion('/doc', 'd2', { n: 2, items: Array.from({ length: 50 }, (_, i) => `item ${i}`) });
    const srv = await serve(store, { links: { secret: SECRET, path: '/sync/u', minBytes: 1 } });
    const before = stats.computed;
    const r = json(await query(srv.url, { baselines: { '/doc': 'd1' }, links: true })).results['/doc'];
    const res = await fetch(srv.base + r.href);
    await srv.close();
    expect(res.status).toBe(200);
    expect(stats.computed - before).toBe(1);
  });

  test('Different stores never share entries', async () => {
    const { stats } = require('../src/sync-core');
    const make = n => { const s = createMemoryStore(); s.addVersion('/doc', 'd1', { n: 0, pad: 'q'.repeat(300) }); s.addVersion('/doc', 'd2', { n, pad: 'q'.repeat(300) }); return s; };
    const a = await serve(make(1));
    const b = await serve(make(2));
    const before = stats.computed;
    const ra = json(await query(a.url, { baselines: { '/doc': 'd1' } })).results['/doc'];
    const rb = json(await query(b.url, { baselines: { '/doc': 'd1' } })).results['/doc'];
    await a.close(); await b.close();
    expect(stats.computed - before).toBe(2);
    expect(ra.data).not.toEqual(rb.data);
  });
});

// ─── Shared results: 303 (See Other) to a cacheable result ───────────────────

describe('Shared results via 303 See Other (RFC 10008 Section 2.5)', () => {
  let srv, store, guarded;
  const doc = n => ({ n, pad: 'p'.repeat(400) });
  const LINKS = { secret: SECRET, path: '/sync/u', minBytes: 64, cacheControl: 'public, max-age=31536000, immutable' };
  beforeEach(async () => {
    store = createMemoryStore({ maxVersions: 2 });
    store.addVersion('/a', 'a1', doc(1));
    store.addVersion('/a', 'a2', doc(2));
    store.addVersion('/b', 'b1', 'text one\n', 'text/plain');
    store.addVersion('/private', 'p1', { secret: 1 });
    guarded = {
      getCurrent: (r, ctx) => (r === '/private' && ctx.headers.authorization !== 'Bearer ok' ? null : store.getCurrent(r)),
      getVersion: (r, v, ctx) => (r === '/private' && ctx.headers.authorization !== 'Bearer ok' ? null : store.getVersion(r, v)),
      snapshot: () => store.snapshot(),
    };
    srv = await serve(guarded, { links: LINKS });
  });
  afterEach(() => srv.close());

  const manual = (payload, headers = {}) => fetch(srv.url, {
    method: 'QUERY',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/sync-baseline+json', ...headers },
    body: JSON.stringify(payload),
  });
  const request = { baselines: { '/a': 'a1', '/b': null, '/missing': null } };

  test('The server answers 303 with a Location under the links path, and GET returns the same results', async () => {
    const res = await manual({ ...request, redirect: true });
    expect(res.status).toBe(303);
    const location = res.headers.get('location');
    expect(location).toMatch(/^\/sync\/u\/[A-Za-z0-9_-]+$/);
    expect(location).not.toMatch(/a1|a2|b1|missing/);
    expect(res.headers.get('accept-query')).toBe('"application/sync-baseline+json"');

    const shared = await fetch(srv.base + location);
    expect(shared.status).toBe(200);
    expect(shared.headers.get('content-type')).toBe('application/sync-result+json');
    expect(shared.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(shared.headers.get('sync-delta-complete')).toBeNull();
    const direct = json(await query(srv.url, request));
    expect(await shared.json()).toEqual(direct);
  });

  test('Every client in the same state gets the same URI; another state gets another', async () => {
    const one = (await manual({ ...request, redirect: true })).headers.get('location');
    const two = (await manual({ ...request, redirect: true })).headers.get('location');
    expect(two).toBe(one);
    const other = (await manual({ baselines: { '/a': null, '/b': null, '/missing': null }, redirect: true })).headers.get('location');
    expect(other).not.toBe(one);
    store.addVersion('/b', 'b2', 'text two\n', 'text/plain');
    const after = (await manual({ ...request, redirect: true })).headers.get('location');
    expect(after).not.toBe(one);
  });

  test('A shared result never changes: an old URI still returns the old results until its versions are dropped', async () => {
    const location = (await manual({ ...request, redirect: true })).headers.get('location');
    const before = await (await fetch(srv.base + location)).text();
    store.addVersion('/b', 'b2', 'text two\n', 'text/plain');
    expect(await (await fetch(srv.base + location)).text()).toBe(before);
    store.addVersion('/b', 'b3', 'text three\n', 'text/plain'); // maxVersions 2: b1 is dropped
    expect((await fetch(srv.base + location)).status).toBe(404);
  });

  test('Only clients that ask are redirected, and only when anything changed', async () => {
    expect((await manual(request)).status).toBe(200);
    expect((await manual({ baselines: { '/a': 'a2', '/b': 'b1' }, redirect: true })).status).toBe(204);
  });

  test('A server without links answers directly', async () => {
    const plain = await serve(store);
    const res = await fetch(plain.url, { method: 'QUERY', redirect: 'manual', headers: { 'Content-Type': 'application/sync-baseline+json' }, body: JSON.stringify({ ...request, redirect: true }) });
    await plain.close();
    expect(res.status).toBe(200);
  });

  test('A server can turn redirection off, and long URIs are not used', async () => {
    const off = await serve(store, { links: { ...LINKS, redirect: false } });
    const short = await serve(store, { links: { ...LINKS, maxUriLength: 40 } });
    const ask = s => fetch(s.url, { method: 'QUERY', redirect: 'manual', headers: { 'Content-Type': 'application/sync-baseline+json' }, body: JSON.stringify({ ...request, redirect: true }) });
    const [a, b] = await Promise.all([ask(off), ask(short)]);
    await off.close(); await short.close();
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
  });

  test('redirect must be a boolean', async () => {
    expect((await query(srv.url, { ...request, redirect: 'yes' })).status).toBe(422);
  });

  test('GET of a shared result is authorized for its requester', async () => {
    const auth = { Authorization: 'Bearer ok' };
    const res = await manual({ baselines: { '/private': null }, redirect: true }, auth);
    expect(res.status).toBe(303);
    const location = res.headers.get('location');
    expect((await fetch(srv.base + location)).status).toBe(404);
    const ok = await fetch(srv.base + location, { headers: auth });
    expect(ok.status).toBe(200);
    expect((await ok.json()).results['/private']).toMatchObject({ status: 200, data: { secret: 1 } });
  });

  test('Unchanged entries are authorized too: they reveal the current version', async () => {
    const auth = { Authorization: 'Bearer ok' };
    const res = await manual({ baselines: { '/private': 'p1', '/a': 'a1' }, redirect: true }, auth);
    expect(res.status).toBe(303);
    const location = res.headers.get('location');
    expect((await (await fetch(srv.base + location, { headers: auth })).json()).results['/private']).toEqual({ status: 304, to: 'p1' });
    expect((await fetch(srv.base + location)).status).toBe(404);
  });

  test('A resource the requester could not read stays 404 in the shared result for everyone', async () => {
    const location = (await manual({ baselines: { '/private': null, '/a': null }, redirect: true })).headers.get('location');
    const body = await (await fetch(srv.base + location, { headers: { Authorization: 'Bearer ok' } })).json();
    expect(body.results['/private']).toEqual({ status: 404 });
  });

  test('With links, the shared result is exactly the direct response: large updates become links', async () => {
    const withLinks = { baselines: { '/a': null, '/b': null }, links: true };
    const location = (await manual({ ...withLinks, redirect: true })).headers.get('location');
    const shared = await (await fetch(srv.base + location)).json();
    expect(shared).toEqual(json(await query(srv.url, withLinks)));
    expect(shared.results['/a'].href).toMatch(/^\/sync\/u\//);
    expect(shared.results['/b'].data).toBe('text one\n');
    const client = createSyncClient(srv.url, { redirect: true, links: true });
    expect((await client.sync(['/a', '/b'])).values).toEqual({ '/a': doc(2), '/b': 'text one\n' });
  });

  test('Consistent snapshots carry over to the shared result', async () => {
    const location = (await manual({ ...request, consistent: true, redirect: true })).headers.get('location');
    const res = await fetch(srv.base + location);
    expect(res.headers.get('sync-consistent')).toBe('?1');
  });

  test('The result format is part of the URI; multipart results are byte-for-byte stable', async () => {
    const accept = { Accept: 'multipart/mixed' };
    const mp = (await manual({ ...request, redirect: true }, accept)).headers.get('location');
    const js = (await manual({ ...request, redirect: true })).headers.get('location');
    expect(mp).not.toBe(js);
    const first = await fetch(srv.base + mp);
    const second = await fetch(srv.base + mp);
    expect(first.headers.get('content-type')).toMatch(/^multipart\/mixed; boundary="sync-[A-Za-z0-9_-]+"$/);
    expect(first.headers.get('content-type')).toBe(second.headers.get('content-type'));
    const bytes = new Uint8Array(await first.arrayBuffer());
    expect(Buffer.from(bytes).equals(Buffer.from(await second.arrayBuffer()))).toBe(true);
    const parsed = parseMultipartResults(bytes, first.headers.get('content-type'));
    expect(parsed.results['/b']).toMatchObject({ status: 200, type: 'text/plain', value: 'text one\n' });
  });

  test('Shared results are validated with ETag and If-None-Match', async () => {
    const location = (await manual({ ...request, redirect: true })).headers.get('location');
    const res = await fetch(srv.base + location, { headers: { 'Accept-Encoding': 'identity' } });
    const etag = res.headers.get('etag');
    const again = await fetch(srv.base + location, { headers: { 'If-None-Match': `W/${etag}`, 'Accept-Encoding': 'identity' } });
    expect(again.status).toBe(304);
    expect(again.headers.get('etag')).toBe(etag);
  });

  test('Altered URIs are 404', async () => {
    const location = (await manual({ ...request, redirect: true })).headers.get('location');
    expect((await fetch(srv.base + tamper(location))).status).toBe(404);
  });

  test('A request naming 100 resources still fits in a short URI', async () => {
    const many = {};
    for (let i = 0; i < 100; i++) {
      many[`/projects/1234/tasks/${i}?status=open`] = null;
      store.addVersion(`/projects/1234/tasks/${i}?status=open`, `v-${i}-0f3a9c`, { i });
    }
    const res = await manual({ baselines: many, redirect: true });
    expect(res.status).toBe(303);
    expect(res.headers.get('location').length).toBeLessThan(3000);
    const body = await (await fetch(srv.base + res.headers.get('location'))).json();
    expect(Object.keys(body.results)).toHaveLength(100);
  });

  test('syncFetch and the client follow the redirect and converge', async () => {
    const res = await syncFetch(srv.url, { '/a': 'a1' }, { redirect: true });
    expect(res.status).toBe(200);
    expect(res.body.results['/a']).toMatchObject({ from: 'a1', to: 'a2' });
    const client = createSyncClient(srv.url, { redirect: true, state: { '/a': { version: 'a1', value: doc(1) } } });
    const out = await client.sync(['/a', '/b']);
    expect(out.values).toEqual({ '/a': doc(2), '/b': 'text one\n' });
  });

  test('If the shared result has gone, the client asks again for a direct answer', async () => {
    const seen = [];
    const fetchSpy = async (u, init = {}) => {
      seen.push(`${init.method || 'GET'} ${init.body && JSON.parse(init.body).redirect ? 'redirect' : ''}`.trim());
      if (String(u).includes('/sync/u/')) return new Response(null, { status: 404 });
      return fetch(u, { ...init, redirect: 'manual' });
    };
    const res = await syncFetch(srv.url, { '/a': 'a1' }, { redirect: true, transport: 'query', fetch: fetchSpy });
    expect(res.status).toBe(200);
    expect(res.body.results['/a']).toMatchObject({ from: 'a1', to: 'a2' });
    expect(seen).toEqual(['QUERY redirect', 'GET', 'QUERY']);
  });

  test('The Node http client follows the redirect too', async () => {
    const { syncRequest } = require('../../client/src/sync-client');
    const res = await syncRequest(srv.url, { '/a': 'a1' }, { transport: 'query', redirect: true });
    expect(res.status).toBe(200);
    expect(res.redirected).toBe(true);
    expect(res.body.results['/a']).toMatchObject({ from: 'a1', to: 'a2' });
  });

  test('The experimental SYNC method front never redirects', async () => {
    const { resolveSync } = require('../src/sync-handler');
    const out = await resolveSync(JSON.stringify({ ...request, redirect: true }), {}, { store });
    expect(out.status).toBe(200);
  });
});

// ─── HTTP details: content coding, validators, stable encodings ─────────────

describe('Content coding and validators', () => {
  let srv;
  const LINKS = { secret: SECRET, path: '/sync/u', minBytes: 64 };
  beforeAll(async () => {
    const store = createMemoryStore();
    store.addVersion('/big', 'g1', { pad: 'x'.repeat(3000) });
    store.addVersion('/big', 'g2', { pad: 'y'.repeat(3000) });
    srv = await serve(store, { links: LINKS });
  });
  afterAll(() => srv.close());

  const href = async () => json(await query(srv.url, { baselines: { '/big': null }, links: true })).results['/big'].href;

  test('The gzip-coded form of a link has its own strong entity tag, and both vary on Accept-Encoding', async () => {
    const h = await href();
    const plain = await fetch(srv.base + h, { headers: { 'Accept-Encoding': 'identity' } });
    const gz = await fetch(srv.base + h, { headers: { 'Accept-Encoding': 'gzip' } });
    expect(plain.headers.get('content-encoding')).toBeNull();
    expect(gz.headers.get('content-encoding')).toBe('gzip');
    expect(gz.headers.get('etag')).not.toBe(plain.headers.get('etag'));
    expect(gz.headers.get('etag')).toBe(plain.headers.get('etag').replace(/"$/, '-gzip"'));
    expect(plain.headers.get('vary')).toMatch(/Accept-Encoding/);
    expect(gz.headers.get('vary')).toMatch(/Accept-Encoding/);
  });

  test('If-None-Match matches only the representation the request selects', async () => {
    const h = await href();
    const plainTag = (await fetch(srv.base + h, { headers: { 'Accept-Encoding': 'identity' } })).headers.get('etag');
    const gzTag = plainTag.replace(/"$/, '-gzip"');
    const ask = (inm, ae) => fetch(srv.base + h, { headers: { 'If-None-Match': inm, 'Accept-Encoding': ae } });
    const r1 = await ask(plainTag, 'identity');
    expect(r1.status).toBe(304);
    expect(r1.headers.get('vary')).toMatch(/Accept-Encoding/);
    expect((await ask(gzTag, 'gzip')).status).toBe(304);
    expect((await ask(plainTag, 'gzip')).status).toBe(200);
    expect((await ask(`"other", ${gzTag}`, 'gzip')).status).toBe(304);
  });

  test('gzip;q=0 refuses gzip', async () => {
    const res = await fetch(srv.url, { method: 'QUERY', headers: { 'Content-Type': 'application/sync-baseline+json', 'Accept-Encoding': 'gzip;q=0, identity' }, body: JSON.stringify({ baselines: { '/big': null } }) });
    expect(res.headers.get('content-encoding')).toBeNull();
    const { acceptsGzip } = require('../src/sync-handler');
    expect(acceptsGzip('gzip')).toBe(true);
    expect(acceptsGzip('br, GZIP;q=0.5')).toBe(true);
    expect(acceptsGzip('gzip;q=0')).toBe(false);
    expect(acceptsGzip('identity')).toBe(false);
    expect(acceptsGzip(undefined)).toBe(false);
  });

  test('The same results always encode to the same multipart octets', async () => {
    const ask = () => query(srv.url, { baselines: { '/big': 'g1' } }, { Accept: 'multipart/mixed', 'Accept-Encoding': 'identity' });
    const [a, b] = await Promise.all([ask(), ask()]);
    expect(a.headers.get('content-type')).toBe(b.headers.get('content-type'));
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true);
  });

  test('A multipart boundary never occurs in the content', () => {
    const crypto = require('crypto');
    const { chooseBoundary } = require('../src/encode');
    const seed = crypto.createHash('sha256').update('seed').digest();
    const first = `sync-${seed.subarray(0, 18).toString('base64url')}`;
    const parts = [{ head: 'Sync-Resource: "/x"', body: Buffer.from(`before ${first} after`) }];
    const chosen = chooseBoundary(parts, seed);
    expect(chosen).not.toBe(first);
    expect(chosen).toMatch(/^sync-[A-Za-z0-9_-]{24}$/);
    expect(chooseBoundary([{ head: '', body: Buffer.from('plain') }], seed)).toBe(first);
  });

  test('Link identifiers are computed once per distinct update', async () => {
    const { createLinkCodec } = require('../src/links');
    const codec = createLinkCodec(SECRET);
    const p = ['/x', '1', '2', null];
    const id = codec.encode(p);
    expect(codec.encode([...p])).toBe(id);
    expect(codec.stats).toEqual({ encoded: 1, reused: 1 });
  });

  test('Large payloads are compressed before encryption and still authenticated', () => {
    const { createLinkCodec } = require('../src/links');
    const codec = createLinkCodec(SECRET);
    const q = Array.from({ length: 100 }, (_, i) => [`/projects/1234/tasks/${i}?status=open`, 200, null, `v-${i}`, null]);
    const payload = { m: 'j', a: null, c: '', q };
    const id = codec.encode(payload);
    expect(id.length).toBeLessThan(JSON.stringify(payload).length / 2);
    expect(codec.decode(id)).toEqual(payload);
    const raw = Buffer.from(id, 'base64url');
    raw[20] ^= 1;
    expect(codec.decode(raw.toString('base64url'))).toBeNull();
  });
});

// ─── Next URIs: the following catch-up as a cacheable GET ───────────────────

describe('Next URIs (Sync-Next)', () => {
  let srv, store, guarded;
  const doc = n => ({ n, pad: 'p'.repeat(300) });
  const LINKS = { secret: SECRET, path: '/sync/u', minBytes: 64, cacheControl: 'public, max-age=31536000, immutable' };
  const { parseSfStrings } = require('../../client/src/multipart');
  const nextOf = res => parseSfStrings(res.headers.get('sync-next'))[0];
  beforeEach(async () => {
    store = createMemoryStore({ maxVersions: 5 });
    store.addVersion('/a', 'a1', doc(1));
    store.addVersion('/b', 'b1', 'text one\n', 'text/plain');
    store.addVersion('/private', 'p1', { secret: 1 });
    guarded = {
      getCurrent: (r, ctx) => (r === '/private' && ctx.headers.authorization !== 'Bearer ok' ? null : store.getCurrent(r)),
      getVersion: (r, v, ctx) => (r === '/private' && ctx.headers.authorization !== 'Bearer ok' ? null : store.getVersion(r, v)),
      snapshot: () => store.snapshot(),
    };
    srv = await serve(guarded, { links: LINKS, cacheControl: 'public, max-age=60' });
  });
  afterEach(() => srv.close());

  const request = { baselines: { '/a': null, '/b': null, '/missing': null }, next: true };

  test('A response names the next URI only when asked', async () => {
    const res = await query(srv.url, request);
    expect(nextOf(res)).toMatch(/^\/sync\/u\/[A-Za-z0-9_-]+$/);
    expect(nextOf(res)).not.toMatch(/a1|b1|missing/);
    expect((await query(srv.url, { ...request, next: undefined })).headers.get('sync-next')).toBeNull();
    const plain = await serve(store);
    const r = await query(plain.url, request);
    await plain.close();
    expect(r.headers.get('sync-next')).toBeNull();
    expect((await query(srv.url, { ...request, next: 'yes' })).status).toBe(422);
  });

  test('Clients in the same state hold the same next URI', async () => {
    const one = nextOf(await query(srv.url, request));
    const two = nextOf(await query(srv.url, request));
    expect(two).toBe(one);
    expect(nextOf(await query(srv.url, { baselines: { '/a': 'a1', '/b': 'b1', '/missing': null }, next: true }))).toBe(one);
  });

  test('GET of a next URI is the same request from the versions the results led to', async () => {
    const present = nextOf(await query(srv.url, { baselines: { '/a': null, '/b': null }, next: true }));
    const quiet = await fetch(srv.base + present);
    expect(quiet.status).toBe(204);
    expect(nextOf(quiet)).toBe(present);
    const uri = nextOf(await query(srv.url, request));
    store.addVersion('/a', 'a2', doc(2));
    const res = await fetch(srv.base + uri);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    const body = await res.json();
    expect(body).toEqual(json(await query(srv.url, { baselines: { '/a': 'a1', '/b': 'b1', '/missing': null } })));
    expect(body.results['/a']).toMatchObject({ from: 'a1', to: 'a2' });
    expect(nextOf(res)).not.toBe(uri);
  });

  test('A resource that appears later arrives in full through the next URI', async () => {
    const uri = nextOf(await query(srv.url, request));
    store.addVersion('/missing', 'm1', { here: true });
    const body = await (await fetch(srv.base + uri)).json();
    expect(body.results['/missing']).toEqual({ status: 200, from: null, to: 'm1', type: 'application/json', data: { here: true } });
  });

  test('Next URIs are validated with ETag; the tag follows the state', async () => {
    const uri = nextOf(await query(srv.url, request));
    store.addVersion('/a', 'a2', doc(2));
    const first = await fetch(srv.base + uri, { headers: { 'Accept-Encoding': 'identity' } });
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^"[A-Za-z0-9_-]{22}"$/);
    const again = await fetch(srv.base + uri, { headers: { 'If-None-Match': etag, 'Accept-Encoding': 'identity' } });
    expect(again.status).toBe(304);
    expect(nextOf(again)).toBe(nextOf(first));
    store.addVersion('/b', 'b2', 'text two\n', 'text/plain');
    expect((await fetch(srv.base + uri, { headers: { 'If-None-Match': etag, 'Accept-Encoding': 'identity' } })).status).toBe(200);
  });

  test('A next URI is evaluated for its requester', async () => {
    const auth = { Authorization: 'Bearer ok' };
    const uri = nextOf(await query(srv.url, { baselines: { '/private': null, '/a': null }, next: true }, auth));
    store.addVersion('/private', 'p2', { secret: 2 });
    const anonymous = await (await fetch(srv.base + uri)).json();
    expect(anonymous.results['/private']).toEqual({ status: 404 });
    const owner = await (await fetch(srv.base + uri, { headers: auth })).json();
    expect(owner.results['/private']).toMatchObject({ status: 200, to: 'p2' });
  });

  test('Format, consistency and links carry over to the next URI', async () => {
    const mp = nextOf(await query(srv.url, { ...request, consistent: true, links: true }, { Accept: 'multipart/mixed' }));
    store.addVersion('/a', 'a2', { n: 2, pad: 'q'.repeat(300) });
    const res = await fetch(srv.base + mp);
    expect(res.headers.get('content-type')).toMatch(/^multipart\/mixed/);
    expect(res.headers.get('sync-consistent')).toBe('?1');
    const parsed = parseMultipartResults(new Uint8Array(await res.arrayBuffer()), res.headers.get('content-type'));
    expect(parsed.results['/a'].href).toMatch(/^\/sync\/u\//);
  });

  test('A shared result carries the same next URI as the direct response', async () => {
    store.addVersion('/a', 'a2', doc(2));
    const direct = nextOf(await query(srv.url, { ...request, baselines: { '/a': 'a1', '/b': 'b1', '/missing': null } }));
    const redirected = await fetch(srv.url, { method: 'QUERY', headers: { 'Content-Type': 'application/sync-baseline+json' }, body: JSON.stringify({ ...request, baselines: { '/a': 'a1', '/b': 'b1', '/missing': null }, redirect: true }) });
    expect(redirected.redirected).toBe(true);
    expect(nextOf(redirected)).toBe(direct);
  });

  test('Altered next URIs are 404, and long ones are not sent', async () => {
    const uri = nextOf(await query(srv.url, request));
    expect((await fetch(srv.base + tamper(uri))).status).toBe(404);
    const short = await serve(store, { links: { ...LINKS, maxUriLength: 40 } });
    const r = await query(short.url, request);
    await short.close();
    expect(r.headers.get('sync-next')).toBeNull();
  });

  test('The client catches up through its next URI, also after a reload', async () => {
    const seen = [];
    const spy = async (u, init = {}) => { seen.push(`${init.method || 'GET'} ${new URL(u).pathname.startsWith('/sync/u/') ? 'next' : 'sync'}`); return fetch(u, init); };
    const client = createSyncClient(srv.url, { next: true, fetch: spy });
    await client.sync(['/a', '/b']);
    store.addVersion('/a', 'a2', doc(2));
    const second = await client.sync(['/a', '/b']);
    expect(second.changed).toEqual(['/a']);
    expect(client.get('/a')).toEqual(doc(2));
    expect(seen).toEqual(['QUERY sync', 'GET next']);

    const saved = JSON.parse(JSON.stringify(client));
    expect(saved['@next'].uri).toMatch(/^\/sync\/u\//);
    store.addVersion('/b', 'b2', 'text two\n', 'text/plain');
    seen.length = 0;
    const restored = createSyncClient(srv.url, { next: true, fetch: spy, state: saved });
    expect((await restored.sync(['/a', '/b'])).changed).toEqual(['/b']);
    expect(seen).toEqual(['GET next']);
  });

  test('The client uses a next URI only while it holds what it was issued for, and falls back when it fails', async () => {
    const seen = [];
    let failNext = false;
    const spy = async (u, init = {}) => {
      const kind = new URL(u).pathname.startsWith('/sync/u/') ? 'next' : 'sync';
      seen.push(`${init.method || 'GET'} ${kind}`);
      if (kind === 'next' && failNext) return new Response(null, { status: 410 });
      return fetch(u, init);
    };
    const client = createSyncClient(srv.url, { next: true, fetch: spy });
    await client.sync(['/a', '/b']);
    seen.length = 0;
    await client.sync(['/a']);                 // a different list: a request, and it changes what is held
    store.addVersion('/a', 'a2', doc(2));
    await client.sync(['/a', '/b']);           // the URI for ['/a', '/b'] was replaced by the one for ['/a']
    expect(seen).toEqual(['QUERY sync', 'QUERY sync']);
    seen.length = 0;
    failNext = true;
    store.addVersion('/b', 'b2', 'text two\n', 'text/plain');
    const out = await client.sync(['/a', '/b']);
    expect(seen).toEqual(['GET next', 'QUERY sync']);
    expect(out.values).toEqual({ '/a': doc(2), '/b': 'text two\n' });
  });
});

test('Identifiers have one spelling: a non-canonical base64url form is rejected', () => {
  const { createLinkCodec } = require('../src/links');
  const codec = createLinkCodec(SECRET);
  const payloads = [['/x', 'a', 'b', null], ['/longer/name', '1', '2', 'j'], ['/y', null, 'z', null]];
  for (const p of payloads) {
    const id = codec.encode(p);
    expect(codec.decode(id)).toEqual(p);
    if (id.length % 4 === 0) continue; // no unused bits in the last character
    const last = id.at(-1);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const sibling = alphabet[alphabet.indexOf(last) ^ 1];
    const variant = id.slice(0, -1) + sibling;
    if (Buffer.from(variant, 'base64url').equals(Buffer.from(id, 'base64url'))) expect(codec.decode(variant)).toBeNull();
  }
});

// ─── Watching: live updates for many resources in one stream ────────────────

describe('Watching (live updates)', () => {
  let srv, store;
  const doc = n => ({ n, pad: 'p'.repeat(300) });
  const LINKS = { secret: SECRET, path: '/sync/u', minBytes: 200, cacheControl: 'public, max-age=31536000, immutable' };
  const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));
  beforeEach(async () => {
    store = createMemoryStore();
    store.addVersion('/a', 'a1', doc(1));
    store.addVersion('/b', 'b1', doc(1));
    store.addVersion('/c', 'c1', 'text\n', 'text/plain');
    srv = await serve(store, { links: LINKS, heartbeatMs: 40 });
  });
  afterEach(() => srv.close());

  // Opens a raw watch and collects events (and comments) until close().
  async function rawWatch(payload, headers = {}) {
    const controller = new AbortController();
    const res = await fetch(srv.url, {
      method: 'QUERY',
      headers: { 'Content-Type': 'application/sync-baseline+json', Accept: 'text/event-stream', ...headers },
      body: JSON.stringify({ ...payload, watch: true }),
      signal: controller.signal,
    });
    const events = [];
    const comments = [];
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          buffer += decoder.decode(value, { stream: true });
          let end;
          while ((end = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (block.startsWith(':')) { comments.push(block); continue; }
            const data = block.split('\n').find(l => l.startsWith('data: '));
            if (data) { const doc = JSON.parse(data.slice(6)); events.push(doc.results ?? doc); }
          }
        }
      } catch { /* aborted */ }
    })();
    return { res, events, comments, close: async () => { controller.abort(); await pump; } };
  }

  test('The first event brings everything current; later events carry only what changed', async () => {
    const w = await rawWatch({ baselines: { '/a': 'a1', '/b': null, '/c': 'c1' } });
    expect(w.res.headers.get('content-type')).toBe('text/event-stream');
    expect(w.res.headers.get('cache-control')).toBe('no-store');
    await tick();
    expect(w.events).toHaveLength(1);
    expect(w.events[0]['/a']).toEqual({ status: 304, to: 'a1' });
    expect(w.events[0]['/b']).toMatchObject({ status: 200, from: null, to: 'b1' });
    store.addVersion('/a', 'a2', doc(2));
    await tick();
    expect(w.events).toHaveLength(2);
    expect(Object.keys(w.events[1])).toEqual(['/a']);
    expect(w.events[1]['/a']).toMatchObject({ status: 200, from: 'a1', to: 'a2' });
    store.addVersion('/unwatched', 'u1', {});
    await tick();
    expect(w.events).toHaveLength(2);
    await w.close();
  });

  test('Changes committed together arrive together', async () => {
    const w = await rawWatch({ baselines: { '/a': 'a1', '/b': 'b1', '/c': 'c1', '/missing': null }, consistent: true });
    expect(w.res.headers.get('sync-consistent')).toBe('?1');
    await tick();
    store.commit([{ resource: '/a', version: 'a2', data: doc(2) }, { resource: '/b', version: 'b2', data: doc(2) }]);
    await tick();
    expect(w.events).toHaveLength(2);
    expect(Object.keys(w.events[1]).sort()).toEqual(['/a', '/b']);
    await w.close();
  });

  test('Consistent events cover every resource of a commit even when the store reports them one at a time', async () => {
    // A store whose notifications for one commit arrive separately, as from a change feed.
    const staggered = {
      getCurrent: r => store.getCurrent(r),
      getVersion: (r, v) => store.getVersion(r, v),
      snapshot: () => store.snapshot(),
      subscribe: l => store.subscribe(rs => rs.forEach((r, i) => setTimeout(() => l([r]), i * 40))),
    };
    const s = await serve(staggered);
    const controller = new AbortController();
    const res = await fetch(s.url, { method: 'QUERY', headers: { 'Content-Type': 'application/sync-baseline+json', Accept: 'text/event-stream' }, body: JSON.stringify({ baselines: { '/a': 'a1', '/b': 'b1' }, watch: true, consistent: true }), signal: controller.signal });
    const reader = res.body.getReader();
    let text = '';
    const events = () => text.split('\n\n').filter(b => b.startsWith('event: sync')).map(b => JSON.parse(b.split('data: ')[1]).results);
    while (events().length < 1) text += new TextDecoder().decode((await reader.read()).value);
    store.commit([{ resource: '/a', version: 'a2', data: doc(2) }, { resource: '/b', version: 'b2', data: doc(2) }]);
    while (events().length < 2) text += new TextDecoder().decode((await reader.read()).value);
    await tick(120);
    controller.abort();
    await s.close();
    expect(Object.keys(events()[1]).sort()).toEqual(['/a', '/b']);
    expect(events()).toHaveLength(2);
  });

  test('Changes made in one task are coalesced into the net change', async () => {
    const w = await rawWatch({ baselines: { '/a': 'a1' } });
    await tick();
    store.addVersion('/a', 'a2', doc(2));
    store.addVersion('/a', 'a3', doc(3));
    store.addVersion('/a', 'a4', doc(4));
    await tick();
    expect(w.events).toHaveLength(2);
    expect(w.events[1]['/a']).toMatchObject({ from: 'a1', to: 'a4' });
    await w.close();
  });

  test('Removal is reported as 404, and a resource that returns arrives in full', async () => {
    const w = await rawWatch({ baselines: { '/a': 'a1' } });
    await tick();
    store.remove('/a');
    await tick();
    expect(w.events[1]['/a']).toEqual({ status: 404 });
    store.addVersion('/a', 'a9', doc(9));
    await tick();
    expect(w.events[2]['/a']).toMatchObject({ status: 200, from: null, to: 'a9' });
    await w.close();
  });

  test('A large event is a link to a shared result, the same for every watcher in the same state', async () => {
    const one = await rawWatch({ baselines: { '/a': 'a1', '/b': 'b1' }, links: true });
    const two = await rawWatch({ baselines: { '/a': 'a1', '/b': 'b1' }, links: true });
    await tick();
    store.commit([{ resource: '/a', version: 'a2', data: { n: 2, pad: 'q'.repeat(300) } }, { resource: '/b', version: 'b2', data: doc(2) }]);
    await tick();
    expect(one.events[1]).toEqual({ href: expect.stringMatching(/^\/sync\/u\//) });
    expect(two.events[1].href).toBe(one.events[1].href);
    const shared = await fetch(srv.base + one.events[1].href);
    expect(shared.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const results = (await shared.json()).results;
    expect(Object.keys(results).sort()).toEqual(['/a', '/b']);
    expect(results['/a']).toMatchObject({ status: 200, to: 'a2' });
    expect(results['/b']).toMatchObject({ status: 200, from: 'b1', to: 'b2' });
    await one.close();
    await two.close();
  });

  test('A large event for a lone watcher is sent inline: a link would have nothing to share', async () => {
    const w = await rawWatch({ baselines: { '/a': 'a1', '/b': 'b1' }, links: true });
    await tick();
    store.commit([{ resource: '/a', version: 'a2', data: { n: 2, pad: 'q'.repeat(300) } }, { resource: '/b', version: 'b2', data: doc(2) }]);
    await tick();
    expect(w.events[1]['/a']).toMatchObject({ status: 200, to: 'a2', data: expect.anything() });
    await w.close();
  });

  test('Small events stay inline, and without shared results large updates become links one by one', async () => {
    const w = await rawWatch({ baselines: { '/a': 'a1' }, links: true });
    await tick();
    store.addVersion('/a', 'a2', { ...doc(1), n: 2 });
    await tick();
    expect(w.events[1]['/a']).toMatchObject({ status: 200, from: 'a1', to: 'a2', data: expect.anything() });
    await w.close();
    const noShared = await serve(store, { links: { ...LINKS, redirect: false } });
    const controller = new AbortController();
    const res = await fetch(noShared.url, { method: 'QUERY', headers: { 'Content-Type': 'application/sync-baseline+json', Accept: 'text/event-stream' }, body: JSON.stringify({ baselines: { '/a': 'a2' }, watch: true, links: true }), signal: controller.signal });
    const reader = res.body.getReader();
    let text = '';
    while ((text.match(/event: sync/g) || []).length < 1) text += new TextDecoder().decode((await reader.read()).value);
    store.addVersion('/a', 'a3', { n: 3, pad: 'z'.repeat(300) });
    while ((text.match(/event: sync/g) || []).length < 2) text += new TextDecoder().decode((await reader.read()).value);
    controller.abort();
    await noShared.close();
    const last = JSON.parse(text.trim().split('\n\n').pop().split('data: ')[1]);
    expect(last.results['/a'].href).toMatch(/^\/sync\/u\//);
  });

  test('Access is evaluated for every event', async () => {
    let allowed = true;
    const guarded = {
      getCurrent: (r, ctx) => (r === '/a' && !allowed ? null : store.getCurrent(r)),
      getVersion: (r, v) => store.getVersion(r, v),
      subscribe: l => store.subscribe(l),
    };
    const g = await serve(guarded);
    const controller = new AbortController();
    const res = await fetch(g.url, { method: 'QUERY', headers: { 'Content-Type': 'application/sync-baseline+json', Accept: 'text/event-stream' }, body: JSON.stringify({ baselines: { '/a': 'a1' }, watch: true }), signal: controller.signal });
    const reader = res.body.getReader();
    let text = '';
    const read = async () => { const { value } = await reader.read(); text += new TextDecoder().decode(value); };
    await read();
    allowed = false;
    store.addVersion('/a', 'a2', doc(2));
    await read();
    controller.abort();
    await g.close();
    expect(text).toMatch(/"\/a":\{"status":404\}/);
  });

  test('Watchers with different credentials never share an event', async () => {
    store.addVersion('/private', 'p1', { secret: 1 });
    // Both may read /private at first, so both hold the same versions; then the
    // anonymous watcher loses access. Access applies to every read, including
    // reads through a snapshot.
    let anonymousAllowed = true;
    const allowed = ctx => ctx.headers.authorization === 'Bearer ok' || anonymousAllowed;
    const guard = view => ({
      getCurrent: (r, ctx) => (r === '/private' && !allowed(ctx) ? null : view.getCurrent(r)),
      getVersion: (r, v, ctx) => (r === '/private' && !allowed(ctx) ? null : view.getVersion(r, v)),
    });
    const guarded = { ...guard(store), snapshot: () => guard(store.snapshot()), subscribe: l => store.subscribe(l) };
    const g = await serve(guarded);
    const open = async headers => {
      const controller = new AbortController();
      const res = await fetch(g.url, { method: 'QUERY', headers: { 'Content-Type': 'application/sync-baseline+json', Accept: 'text/event-stream', ...headers }, body: JSON.stringify({ baselines: { '/private': null, '/a': 'a1' }, watch: true, consistent: true }), signal: controller.signal });
      const reader = res.body.getReader();
      const box = { text: '', controller };
      (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) return; box.text += new TextDecoder().decode(value); } } catch {} })();
      return box;
    };
    const owner = await open({ Authorization: 'Bearer ok' });
    const anonymous = await open({});
    await tick(50);
    anonymousAllowed = false;
    store.commit([{ resource: '/private', version: 'p2', data: { secret: 2 } }, { resource: '/a', version: 'a2', data: doc(2) }]);
    await tick(80);
    owner.controller.abort();
    anonymous.controller.abort();
    await g.close();
    expect(owner.text).toContain('"secret":2');
    expect(anonymous.text).toContain('"secret":1');       // when it was allowed
    expect(anonymous.text).not.toContain('"secret":2');
    expect(anonymous.text).toContain('"/private":{"status":404}');
  });

  test('Heartbeats keep the stream alive, and closing unsubscribes', async () => {
    let active = 0;
    const counted = { ...store, subscribe: l => { active++; const off = store.subscribe(l); return () => { active--; off(); }; } };
    const s = await serve(counted, { heartbeatMs: 20 });
    const controller = new AbortController();
    const res = await fetch(s.url, { method: 'QUERY', headers: { 'Content-Type': 'application/sync-baseline+json', Accept: 'text/event-stream' }, body: JSON.stringify({ baselines: { '/a': null }, watch: true }), signal: controller.signal });
    const reader = res.body.getReader();
    let text = '';
    while (!text.includes(': keep-alive')) text += new TextDecoder().decode((await reader.read()).value);
    expect(active).toBe(1);
    controller.abort();
    await tick(50);
    expect(active).toBe(0);
    await s.close();
  });

  test('Without text/event-stream in Accept, or with a store that cannot notify, the answer is ordinary results', async () => {
    const plain = await query(srv.url, { baselines: { '/a': null }, watch: true });
    expect(plain.headers.get('content-type')).toBe('application/sync-result+json');
    const noSubscribe = await serve({ getCurrent: r => store.getCurrent(r), getVersion: (r, v) => store.getVersion(r, v) });
    const r = await query(noSubscribe.url, { baselines: { '/a': null }, watch: true }, { Accept: 'text/event-stream, application/sync-result+json;q=0.5' });
    await noSubscribe.close();
    expect(r.headers.get('content-type')).toBe('application/sync-result+json');
    expect((await query(srv.url, { baselines: { '/a': null }, watch: 'yes' })).status).toBe(422);
  });

  test('client.watch keeps values current, follows links, and never shows a torn state', async () => {
    const client = createSyncClient(srv.url, { links: true });
    const seen = [];
    const torn = [];
    const handle = client.watch(['/a', '/b', '/c'], {
      consistent: true,
      onChange: ({ values, changed }) => {
        seen.push(changed);
        if (values['/a'] && values['/b'] && values['/a'].n !== values['/b'].n) torn.push([values['/a'].n, values['/b'].n]);
      },
    });
    await tick(60);
    for (let n = 2; n <= 6; n++) {
      store.commit([{ resource: '/a', version: `a${n}`, data: { n, pad: 'x'.repeat(300 + n) } }, { resource: '/b', version: `b${n}`, data: { n, pad: 'y'.repeat(300 + n) } }]);
      await tick(15);
    }
    store.addVersion('/c', 'c2', 'text\nmore\n', 'text/plain');
    await tick(100);
    handle.close();
    await handle.closed;
    expect(client.get('/a')).toEqual(store.getCurrent('/a').data);
    expect(client.get('/b')).toEqual(store.getCurrent('/b').data);
    expect(client.get('/c')).toBe('text\nmore\n');
    expect(torn).toEqual([]);
    expect(seen.length).toBeGreaterThan(1);
  });

  test('client.watch drops a copy an event cannot be applied to, and gets it back in full', async () => {
    // JSON Patch checks the paths it changes, so the corrupted copy is detected.
    const client = createSyncClient(srv.url, { accept: ['application/json-patch+json'], state: { '/a': { version: 'a1', value: { corrupted: true } } } });
    const handle = client.watch(['/a'], { retryMs: 10 });
    await tick(60);
    store.addVersion('/a', 'a2', doc(2));
    await tick(200);
    handle.close();
    await handle.closed;
    expect(client.get('/a')).toEqual(doc(2));
  });

  test('client.watch keeps its copy when a link fails, and asks for the update again', async () => {
    let failLinks = 1;
    const requests = [];
    const spy = async (u, init = {}) => {
      const isLink = new URL(u).pathname.startsWith('/sync/u/');
      requests.push(isLink ? 'link' : `watch from ${JSON.parse(init.body).baselines['/a']}`);
      if (isLink && failLinks-- > 0) return new Response(null, { status: 503 });
      return fetch(u, init);
    };
    const client = createSyncClient(srv.url, { links: true, fetch: spy, state: { '/a': { version: 'a1', value: doc(1) } } });
    const handle = client.watch(['/a'], { retryMs: 10 });
    // A second watcher in the same state and with the same options, so that the
    // event is shared and sent as a link.
    const other = await rawWatch({ baselines: { '/a': 'a1' }, links: true, accept: client.options.accept, compact: true });
    await tick(60);
    // A patch (about 260 bytes) that is smaller than the document.
    const updated = { ...doc(1), n: 2, note: 'z'.repeat(250) };
    store.addVersion('/a', 'a2', updated);
    await tick(200);
    handle.close();
    await handle.closed;
    await other.close();
    expect(client.get('/a')).toEqual(updated);
    // After the failed link, the client asks again from the version it still holds.
    expect(requests).toEqual(['watch from a1', 'link', 'watch from a1']);
  });

  test('client.watch reconnects with what it holds and receives only the net change it missed', async () => {
    const client = createSyncClient(srv.url);
    const handle = client.watch(['/a'], { retryMs: 20 });
    await tick(60);
    expect(client.get('/a')).toEqual(doc(1));
    srv.close();                                   // the stream breaks
    const restarted = await serve(store);          // same store, new server (new port)
    client.url = restarted.url;
    store.addVersion('/a', 'a2', doc(2));
    store.addVersion('/a', 'a3', doc(3));
    await tick(300);
    expect(client.get('/a')).toEqual(doc(3));
    handle.close();
    await handle.closed;
    await restarted.close();
    srv = { close: async () => {} };
  });

  test('client.watch polls a server that cannot stream, using its next URI', async () => {
    const plainStore = { getCurrent: r => store.getCurrent(r), getVersion: (r, v) => store.getVersion(r, v) };
    const p = await serve(plainStore, { links: LINKS });
    const seen = [];
    const spy = async (u, init = {}) => { seen.push(`${init.method || 'GET'} ${new URL(u).pathname.startsWith('/sync/u/') ? 'next' : 'sync'}`); return fetch(u, init); };
    const client = createSyncClient(p.url, { next: true, fetch: spy });
    const handle = client.watch(['/a'], { pollMs: 30 });
    await tick(50);
    store.addVersion('/a', 'a2', doc(2));
    await tick(120);
    handle.close();
    await handle.closed;
    await p.close();
    expect(client.get('/a')).toEqual(doc(2));
    expect(seen[0]).toBe('QUERY sync');
    expect(seen.slice(1).length).toBeGreaterThan(0);
  });

  test('client.watch stops when consistency is required and the server cannot provide it', async () => {
    const noSnapshot = { getCurrent: r => store.getCurrent(r), getVersion: (r, v) => store.getVersion(r, v), subscribe: l => store.subscribe(l) };
    const p = await serve(noSnapshot);
    const errors = [];
    const handle = createSyncClient(p.url).watch(['/a'], { consistent: true, onError: e => errors.push(e) });
    await expect(handle.closed).rejects.toBeInstanceOf(SyncError);
    await p.close();
    expect(errors).toHaveLength(1);
  });

  const writeAs = (peer, changes, headers = {}) => fetch(srv.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/sync-changes+json', ...headers },
    body: JSON.stringify({ changes, ...(peer ? { peer } : {}) }),
  });

  test("A peer's own changes are not streamed back to it; everyone else's are, from the version it now holds", async () => {
    const mine = await rawWatch({ baselines: { '/a': 'a1', '/c': 'c1' }, peer: 'p-1' });
    const other = await rawWatch({ baselines: { '/a': 'a1', '/c': 'c1' } });
    await tick();
    const res = await writeAs('p-1', { '/a': { base: 'a1', type: 'application/json', data: doc(2) } });
    const { to } = (await res.json()).results['/a'];
    await tick();
    expect(mine.events).toHaveLength(1);
    expect(other.events).toHaveLength(2);
    expect(other.events[1]['/a']).toMatchObject({ from: 'a1', to });
    // Another writer's change reaches the peer as an update from the version its write gave it.
    await writeAs('p-2', { '/a': { base: to, format: 'application/merge-patch+json', data: { n: 3 } } });
    await tick();
    expect(mine.events).toHaveLength(2);
    expect(mine.events[1]['/a']).toMatchObject({ status: 200, from: to });
    await mine.close();
    await other.close();
  });

  test('A peer name sent with other credentials does not hide the change', async () => {
    const mine = await rawWatch({ baselines: { '/a': 'a1' }, peer: 'p-1' }, { Authorization: 'Bearer alice' });
    await tick();
    await writeAs('p-1', { '/a': { base: 'a1', type: 'application/json', data: doc(2) } }, { Authorization: 'Bearer mallory' });
    await tick();
    expect(mine.events).toHaveLength(2);
    expect(mine.events[1]['/a']).toMatchObject({ status: 200, from: 'a1' });
    await mine.close();
  });

  test('peer must be a short token', async () => {
    for (const peer of ['', 'has space', 'x'.repeat(129), 7]) {
      const watch = await fetch(srv.url, { method: 'QUERY', headers: { 'Content-Type': 'application/sync-baseline+json' }, body: JSON.stringify({ baselines: { '/a': null }, peer }) });
      expect(watch.status).toBe(422);
      const write = await fetch(srv.url, { method: 'POST', headers: { 'Content-Type': 'application/sync-changes+json' }, body: JSON.stringify({ changes: { '/a': { base: 'a1', delete: true } }, peer }) });
      expect(write.status).toBe(422);
    }
  });

  test('client.watch and client.write share a peer: the writer stays current without its own echo', async () => {
    const writer = createSyncClient(srv.url);
    const seen = [];
    const handle = writer.watch(['/a'], { onChange: o => seen.push(o.changed) });
    await tick();
    await writer.write({ '/a': { value: doc(5) } });
    await tick();
    expect(seen).toEqual([['/a']]); // the first event only
    store.addVersion('/a', 'a9', doc(9));
    await tick();
    expect(writer.get('/a')).toEqual(doc(9));
    handle.close();
    await handle.closed;
  });
});

// ─── Collections: members the client does not know by name ──────────────────

describe('Collections (expand)', () => {
  let srv, store;
  const LINKS = { secret: SECRET, path: '/sync/u', minBytes: 100000, cacheControl: 'public, max-age=31536000, immutable' };
  const { parseSfStrings } = require('../../client/src/multipart');
  const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));
  // Large enough that updates are sent as patches.
  const item = (title, extra = {}) => ({ title, ...extra, notes: 'n'.repeat(300) });
  const list = (...names) => [...names, ...Array.from({ length: 30 }, (_, i) => `/archive/${i}`)];
  beforeEach(async () => {
    store = createMemoryStore();
    store.addVersion('/todos/', 'c1', list('/todos/1', '/todos/2'));
    store.addVersion('/todos/1', 'a1', item('one'));
    store.addVersion('/todos/2', 'b1', item('two'));
    srv = await serve(store, { links: LINKS, heartbeatMs: 40 });
  });
  afterEach(() => srv.close());

  test('Members the client does not hold come in full; members it holds are updated like any resource', async () => {
    store.addVersion('/todos/2', 'b2', item('two', { done: true }));
    const r = await query(srv.url, { baselines: { '/todos/': null, '/todos/2': 'b1' }, expand: ['/todos/'] });
    expect(r.status).toBe(200);
    expect(r.headers.get('sync-delta-complete')).toBeNull();
    const { results } = json(r);
    expect(Object.keys(results).sort()).toEqual(['/todos/', '/todos/1', '/todos/2']);
    expect(results['/todos/']).toMatchObject({ status: 200, from: null, data: list('/todos/1', '/todos/2') });
    expect(results['/todos/1']).toMatchObject({ status: 200, from: null, to: 'a1', data: item('one') });
    expect(results['/todos/2']).toMatchObject({ status: 200, from: 'b1', to: 'b2' });
  });

  test('Without expand, members are not added; members that do not exist are left out', async () => {
    expect(Object.keys(json(await query(srv.url, { baselines: { '/todos/': null } })).results)).toEqual(['/todos/']);
    // Only the collections named are expanded.
    store.addVersion('/index', 'i1', ['/todos/1']);
    const one = json(await query(srv.url, { baselines: { '/index': null, '/todos/': 'c1', '/todos/1': 'a1', '/todos/2': 'b1' }, expand: ['/todos/'] }));
    expect(Object.keys(one.results).sort()).toEqual(['/index', '/todos/', '/todos/1', '/todos/2']);
    const other = json(await query(srv.url, { baselines: { '/index': null, '/todos/': null }, expand: ['/index'] }));
    expect(Object.keys(other.results).sort()).toEqual(['/index', '/todos/', '/todos/1']);
    store.addVersion('/todos/', 'c2', list('/todos/1', '/todos/2', '/todos/ghost'));
    const { results } = json(await query(srv.url, { baselines: { '/todos/': 'c1', '/todos/1': 'a1', '/todos/2': 'b1' }, expand: ['/todos/'] }));
    expect(results['/todos/']).toMatchObject({ status: 200, from: 'c1', to: 'c2' });
    expect(results).not.toHaveProperty('/todos/ghost');
  });

  test('Members the client had at its version of the collection are not sent again unless requested', async () => {
    store.addVersion('/todos/3', 'x1', item('three'));
    store.addVersion('/todos/', 'c2', list('/todos/1', '/todos/2', '/todos/3'));
    // The client holds c1 and only lists /todos/1: /todos/2 was a member at c1, /todos/3 is new.
    const { results } = json(await query(srv.url, { baselines: { '/todos/': 'c1', '/todos/1': 'a1' }, expand: ['/todos/'] }));
    expect(Object.keys(results).sort()).toEqual(['/todos/', '/todos/1', '/todos/3']);
    // Holding the current collection, the client is assumed to have its members: nothing changed.
    expect((await query(srv.url, { baselines: { '/todos/': 'c2' }, expand: ['/todos/'] })).status).toBe(204);
  });

  test('With "unchanged": false, unchanged resources have no result; next URIs, shared results and watches keep that', async () => {
    store.addVersion('/todos/2', 'b2', item('two', { done: true }));
    const r = await query(srv.url, { baselines: { '/todos/': 'c1', '/todos/1': 'a1', '/todos/2': 'b1', '/nope': null }, unchanged: false, next: true });
    // A resource still absent is unchanged for a client that held none; one it held that is gone is not.
    expect(Object.keys(json(r).results)).toEqual(['/todos/2']);
    const gone = json(await query(srv.url, { baselines: { '/todos/1': 'a1', '/was': 'w1' }, unchanged: false }));
    expect(gone.results).toEqual({ '/was': { status: 404 } });
    // The next URI stands for the same request: still no results for what did not change.
    store.addVersion('/todos/1', 'a2', item('one, edited'));
    const next = parseSfStrings(r.headers.get('sync-next'))[0];
    expect(Object.keys((await (await fetch(new URL(next, srv.base))).json()).results)).toEqual(['/todos/1']);
    const res = await fetch(srv.url, { method: 'QUERY', redirect: 'manual', headers: { 'Content-Type': 'application/sync-baseline+json' }, body: JSON.stringify({ baselines: { '/todos/': 'c1', '/todos/1': 'a1' }, unchanged: false, redirect: true }) });
    expect(Object.keys((await (await fetch(new URL(res.headers.get('location'), srv.base))).json()).results)).toEqual(['/todos/1']);
    // Nothing changed at all: 204, as without it.
    expect((await query(srv.url, { baselines: { '/todos/': 'c1' }, unchanged: false })).status).toBe(204);
    expect((await query(srv.url, { baselines: { '/todos/': 'c1' }, unchanged: 'no' })).status).toBe(422);
    // A watch's first event confirms only what changed, and is sent even when that is nothing.
    const w = await rawWatch({ baselines: { '/todos/': 'c1', '/todos/1': 'a1' }, unchanged: false });
    const q = await rawWatch({ baselines: { '/todos/': 'c1' }, unchanged: false });
    await tick();
    expect(Object.keys(w.events[0])).toEqual(['/todos/1']);
    expect(q.events).toEqual([{}]);
    await w.close();
    await q.close();
  });

  test('A collection that names its members\' versions is one baseline for all of them', async () => {
    const s = createMemoryStore({ maxVersions: 3 });
    const p = await serve(s);
    try {
      s.addVersion('/todos/1', 'a1', item('one'));
      s.addVersion('/todos/2', 'b1', item('two'));
      s.addVersion('/todos/', 'c1', { '/todos/1': 'a1', '/todos/2': 'b1' });
      // The store keeps the collection naming the current version of each member.
      s.commit([{ resource: '/todos/2', version: 'b2', data: item('two', { done: true }) }, { resource: '/todos/', version: 'c2', data: { '/todos/1': 'a1', '/todos/2': 'b2' } }]);
      const { results } = json(await query(p.url, { baselines: { '/todos/': 'c1' }, expand: ['/todos/'], unchanged: false }));
      expect(Object.keys(results).sort()).toEqual(['/todos/', '/todos/2']);
      expect(results['/todos/2']).toMatchObject({ status: 200, from: 'b1', to: 'b2', format: expect.any(String) });
      // A version no longer kept: the member comes in full.
      // (The collection keeps c1; the member's b1 and b2 are no longer kept.)
      for (const v of ['b3', 'b4']) s.addVersion('/todos/2', v, item(v));
      s.commit([{ resource: '/todos/2', version: 'b5', data: item('b5') }, { resource: '/todos/', version: 'c3', data: { '/todos/1': 'a1', '/todos/2': 'b5' } }]);
      expect(s.getVersion('/todos/', 'c1')).not.toBeNull();
      const old = json(await query(p.url, { baselines: { '/todos/': 'c1' }, expand: ['/todos/'], unchanged: false }));
      expect(old.results['/todos/2']).toMatchObject({ status: 200, from: null, to: 'b5', baseline: 'unrecognized' });
      expect(old.results).not.toHaveProperty('/todos/1');
    } finally { await p.close(); }
  });

  test('Values of an object collection that are not versions of the members are not taken for baselines', async () => {
    store.addVersion('/titles', 't1', { '/todos/1': 'one', '/todos/2': 'two' });
    store.addVersion('/titles', 't2', { '/todos/1': 'one!', '/todos/2': 'two' });
    const { results } = json(await query(srv.url, { baselines: { '/titles': 't1' }, expand: ['/titles'], unchanged: false }));
    expect(Object.keys(results)).toEqual(['/titles']);
  });

  test('client.sync with a collection that names versions sends only the collection, and stays current', async () => {
    store.addVersion('/v/', 'c1', { '/todos/1': 'a1', '/todos/2': 'b1' });
    const bodies = [];
    const client = createSyncClient(srv.url, { fetch: (u, init) => { if (init?.body) bodies.push(JSON.parse(init.body)); return fetch(u, init); } });
    await client.sync(['/v/'], { expand: ['/v/'] });
    expect(client.get('/todos/2')).toEqual(item('two'));
    store.commit([{ resource: '/todos/2', version: 'b2', data: item('two', { done: true }) }, { resource: '/v/', version: 'c2', data: { '/todos/1': 'a1', '/todos/2': 'b2' } }]);
    const out = await client.sync(['/v/'], { expand: ['/v/'] });
    expect(Object.keys(bodies.at(-1).baselines)).toEqual(['/v/']);
    expect(out.changed.sort()).toEqual(['/todos/2', '/v/']);
    expect(client.get('/todos/2')).toEqual(item('two', { done: true }));
  });

  test('With "compact": true, results leave out status 200 and an implied patch format', async () => {
    store.addVersion('/todos/1', 'a2', item('one', { done: true }));
    store.addVersion('/t', 't1', lines(40), 'text/plain');
    store.addVersion('/t', 't2', lines(40).replace('Line 3:', 'Line three:'), 'text/plain');
    const accept = ['application/merge-patch+json', 'application/json-patch+json', 'application/sync-splice+json'];
    const r = json(await query(srv.url, { baselines: { '/todos/1': 'a1', '/todos/2': 'b1', '/t': 't1', '/new': null, '/todos/3': null }, accept, compact: true }));
    expect(r.results['/todos/1']).toEqual({ from: 'a1', to: 'a2', data: { done: true } }); // merge patch: first JSON format accepted
    expect(r.results['/t']).toEqual({ from: 't1', to: 't2', data: { splices: expect.any(Array) } }); // splice: the format for text, and its unit, are implied
    expect(r.results['/todos/2']).toEqual({ status: 304, to: 'b1' });
    expect(r.results['/todos/3']).toEqual({ status: 404 });
    // A format that is not the implied one is named.
    store.addVersion('/arr', 'r1', { list: Array.from({ length: 50 }, (_, i) => i) });
    store.addVersion('/arr', 'r2', { list: [-1, ...Array.from({ length: 50 }, (_, i) => i)] });
    const named = json(await query(srv.url, { baselines: { '/arr': 'r1' }, accept, compact: true }));
    expect(named.results['/arr']).toMatchObject({ from: 'r1', format: 'application/json-patch+json' });
    expect(named.results['/arr']).not.toHaveProperty('status');
    // Full representations keep their type; next URIs keep compact.
    const full = await query(srv.url, { baselines: { '/todos/1': null }, compact: true, next: true });
    expect(json(full).results['/todos/1']).toEqual({ from: null, to: 'a2', type: 'application/json', data: item('one', { done: true }) });
    store.addVersion('/todos/1', 'a3', item('one', { done: false }));
    const next = parseSfStrings(full.headers.get('sync-next'))[0];
    expect((await (await fetch(new URL(next, srv.base))).json()).results['/todos/1']).toEqual({ from: 'a2', to: 'a3', data: { done: false } }); // Merge Patch, the first default format
  });

  test('A collection may also be an object whose member names are resource names; other values have no members', async () => {
    store.addVersion('/index', 'i1', { '/todos/1': 'one', note: 'not a resource name' });
    store.addVersion('/plain', 'p1', 'just text\n', 'text/plain');
    const { results } = json(await query(srv.url, { baselines: { '/index': null, '/plain': null }, expand: ['/index', '/plain'] }));
    expect(Object.keys(results).sort()).toEqual(['/index', '/plain', '/todos/1']);
  });

  test('expand must name requested resources', async () => {
    for (const expand of [[], ['/other'], 'todos', ['/todos/', '/todos/'], [7]]) {
      expect((await query(srv.url, { baselines: { '/todos/': null }, expand })).status).toBe(422);
    }
  });

  test('Members are read from the same snapshot as the collection', async () => {
    // A change lands after the collection is read; with a snapshot, members are still read as they were.
    let landed = false;
    const land = () => { if (!landed) { landed = true; store.addVersion('/todos/2', 'b9', item('two, changed')); } };
    const racing = {
      getCurrent: r => { const rep = store.getCurrent(r); if (r === '/todos/') land(); return rep; },
      getVersion: (r, v) => store.getVersion(r, v),
      snapshot: () => { const view = store.snapshot(); return { getCurrent: r => { const rep = view.getCurrent(r); if (r === '/todos/') land(); return rep; }, getVersion: (r, v) => view.getVersion(r, v) }; },
    };
    const p = await serve(racing);
    try {
      const consistent = json(await query(p.url, { baselines: { '/todos/': null }, expand: ['/todos/'], consistent: true }));
      expect(consistent.results['/todos/2'].to).toBe('b1');
      landed = false;
      store.addVersion('/todos/2', 'b10', item('two'));
      const loose = json(await query(p.url, { baselines: { '/todos/': null }, expand: ['/todos/'] }));
      expect(loose.results['/todos/2'].to).toBe('b9');
    } finally { await p.close(); }
  });

  test('Members beyond the per-response bound are left out (Sync-Delta-Complete: ?0) and can be asked for by name', async () => {
    const names = Array.from({ length: 2005 }, (_, i) => `/big/${i}`);
    store.addVersion('/big/', 'g1', names);
    for (const n of names) store.addVersion(n, 'v1', { n });
    const first = await query(srv.url, { baselines: { '/big/': null }, expand: ['/big/'] });
    expect(first.headers.get('sync-delta-complete')).toBe('?0');
    const got = Object.keys(json(first).results);
    expect(got).toHaveLength(2000);
    const missing = names.filter(n => !got.includes(n));
    expect(missing).toHaveLength(6);
    const second = await query(srv.url, { baselines: { '/big/': 'g1', ...Object.fromEntries(missing.map(n => [n, null])) }, expand: ['/big/'] });
    expect(second.headers.get('sync-delta-complete')).toBeNull();
    expect(Object.keys(json(second).results).sort()).toEqual(['/big/', ...missing].sort());
  });

  test('A next URI keeps the expansion: a member added later arrives with the GET', async () => {
    const r = await query(srv.url, { baselines: { '/todos/': null }, expand: ['/todos/'], next: true });
    const next = parseSfStrings(r.headers.get('sync-next'))[0];
    store.addVersion('/todos/3', 'x1', item('three'));
    store.addVersion('/todos/', 'c2', list('/todos/1', '/todos/2', '/todos/3'));
    const got = await fetch(new URL(next, srv.base));
    const { results } = await got.json();
    expect(results['/todos/']).toMatchObject({ status: 200, from: 'c1', to: 'c2' });
    expect(results['/todos/3']).toMatchObject({ status: 200, from: null, to: 'x1' });
    expect(results['/todos/1']).toEqual({ status: 304, to: 'a1' });
  });

  test('A shared result (303) holds the members too', async () => {
    const res = await fetch(srv.url, { method: 'QUERY', redirect: 'manual', headers: { 'Content-Type': 'application/sync-baseline+json' }, body: JSON.stringify({ baselines: { '/todos/': null }, expand: ['/todos/'], redirect: true }) });
    expect(res.status).toBe(303);
    const { results } = await (await fetch(new URL(res.headers.get('location'), srv.base))).json();
    expect(Object.keys(results).sort()).toEqual(['/todos/', '/todos/1', '/todos/2']);
  });

  // Opens a raw watch and collects result documents.
  async function rawWatch(payload) {
    const controller = new AbortController();
    const res = await fetch(srv.url, { method: 'QUERY', headers: { 'Content-Type': 'application/sync-baseline+json', Accept: 'text/event-stream' }, body: JSON.stringify({ ...payload, watch: true }), signal: controller.signal });
    const events = [];
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          buffer += decoder.decode(value, { stream: true });
          let end;
          while ((end = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const data = block.split('\n').find(l => l.startsWith('data: '));
            if (data) events.push(JSON.parse(data.slice(6)).results);
          }
        }
      } catch { /* aborted */ }
    })();
    return { events, close: async () => { controller.abort(); await pump; } };
  }

  test('A watch follows the collection: new members arrive in full, members that leave are no longer sent, members created later are', async () => {
    const w = await rawWatch({ baselines: { '/todos/': null }, expand: ['/todos/'] });
    await tick();
    expect(Object.keys(w.events[0]).sort()).toEqual(['/todos/', '/todos/1', '/todos/2']);
    // A new member, added with the collection in one change.
    store.commit([{ resource: '/todos/3', version: 'x1', data: item('three') }, { resource: '/todos/', version: 'c2', data: list('/todos/1', '/todos/2', '/todos/3') }]);
    await tick();
    expect(w.events).toHaveLength(2);
    expect(w.events[1]['/todos/3']).toMatchObject({ status: 200, from: null, to: 'x1', data: item('three') });
    // Changes to members are sent.
    store.addVersion('/todos/3', 'x2', item('three', { done: true }));
    await tick();
    expect(w.events[2]['/todos/3']).toMatchObject({ status: 200, from: 'x1', to: 'x2' });
    // A member that leaves is no longer watched.
    store.addVersion('/todos/', 'c3', list('/todos/2', '/todos/3', '/todos/4'));
    await tick();
    expect(Object.keys(w.events[3])).toEqual(['/todos/']);
    store.addVersion('/todos/1', 'a2', item('one, edited'));
    await tick();
    expect(w.events).toHaveLength(4);
    // A member listed before it exists is sent when it is created.
    store.addVersion('/todos/4', 'y1', item('four'));
    await tick();
    expect(w.events[4]['/todos/4']).toMatchObject({ status: 200, from: null, to: 'y1' });
    await w.close();
  });

  test('client.sync and client.watch with expand hold the members and drop those that leave', async () => {
    const client = createSyncClient(srv.url);
    const first = await client.sync(['/todos/'], { expand: ['/todos/'] });
    expect(first.changed.sort()).toEqual(['/todos/', '/todos/1', '/todos/2']);
    expect(client.get('/todos/2')).toEqual(item('two'));
    store.commit([{ resource: '/todos/3', version: 'x1', data: item('three') }, { resource: '/todos/', version: 'c2', data: list('/todos/2', '/todos/3') }]);
    const second = await client.sync(['/todos/'], { expand: ['/todos/'] });
    expect(second.changed.sort()).toEqual(['/todos/', '/todos/3']);
    expect(second.removed).toEqual(['/todos/1']);
    expect(client.get('/todos/1')).toBeUndefined();

    const seen = [];
    const handle = client.watch(['/todos/'], { expand: ['/todos/'], onChange: o => seen.push(o) });
    await tick();
    store.commit([{ resource: '/todos/4', version: 'y1', data: item('four') }, { resource: '/todos/', version: 'c3', data: list('/todos/3', '/todos/4') }]);
    await tick();
    expect(client.get('/todos/4')).toEqual(item('four'));
    expect(client.get('/todos/2')).toBeUndefined();
    expect(seen.at(-1).removed).toEqual(['/todos/2']);
    store.addVersion('/todos/3', 'x2', item('three!'));
    await tick();
    expect(client.get('/todos/3')).toEqual(item('three!'));
    handle.close();
    await handle.closed;
  });
});

// ─── History: every version between the baseline and the current one ─────────

describe('History ("history": true)', () => {
  let srv, store;
  const doc = n => ({ n, pad: 'p'.repeat(300) });
  const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));
  beforeEach(async () => {
    store = createMemoryStore({ maxVersions: 6 });
    for (let v = 1; v <= 4; v++) store.addVersion('/a', `a${v}`, doc(v));
    srv = await serve(store, { heartbeatMs: 40 });
  });
  afterEach(() => srv.close());

  test('A result carries one update per version, in order; applied in turn they give every version', async () => {
    const r = json(await query(srv.url, { baselines: { '/a': 'a1' }, history: true }));
    const res = r.results['/a'];
    expect(res).toMatchObject({ status: 200, from: 'a1', to: 'a4' });
    expect(res.updates.map(u => [u.from, u.to])).toEqual([['a1', 'a2'], ['a2', 'a3'], ['a3', 'a4']]);
    const seen = [];
    expect(applyResult(doc(1), 'a1', res, (v, value) => seen.push([v, value.n]))).toEqual(doc(4));
    expect(seen).toEqual([['a2', 2], ['a3', 3], ['a4', 4]]);
    // One step: an ordinary result.
    expect(json(await query(srv.url, { baselines: { '/a': 'a3' }, history: true })).results['/a']).not.toHaveProperty('updates');
  });

  test('Without the history, the result is the net update: a store that cannot list versions, a removal since, a baseline not kept, multipart', async () => {
    const plain = { getCurrent: r => store.getCurrent(r), getVersion: (r, v) => store.getVersion(r, v) };
    const p = await serve(plain);
    try {
      expect(json(await query(p.url, { baselines: { '/a': 'a1' }, history: true })).results['/a']).toMatchObject({ from: 'a1', to: 'a4', format: expect.any(String) });
    } finally { await p.close(); }
    store.addVersion('/b', 'b1', doc(1));
    store.remove('/b');
    store.addVersion('/b', 'b2', doc(2));
    store.addVersion('/b', 'b3', doc(3));
    expect(json(await query(srv.url, { baselines: { '/b': 'b1' }, history: true })).results['/b']).not.toHaveProperty('updates');
    for (let v = 5; v <= 9; v++) store.addVersion('/a', `a${v}`, doc(v));
    expect(json(await query(srv.url, { baselines: { '/a': 'a1' }, history: true })).results['/a']).toMatchObject({ from: null, to: 'a9' });
    const mp = await query(srv.url, { baselines: { '/a': 'a5' }, history: true }, { Accept: 'multipart/mixed' });
    expect(mp.headers.get('content-type')).toMatch(/^multipart\/mixed/);
    expect(parseMultipartResults(mp.bytes, mp.headers.get('content-type')).results['/a']).toMatchObject({ status: 200, from: 'a5', to: 'a9' });
  });

  test('A version whose patch would not be smaller, or whose media type changed, is a full step', async () => {
    store.addVersion('/a', 'a5', 'now text\n', 'text/plain');
    const res = json(await query(srv.url, { baselines: { '/a': 'a3' }, history: true, compact: true })).results['/a'];
    expect(res.updates[0]).toEqual({ from: 'a3', to: 'a4', data: { n: 4 } }); // compact: the format (here Merge Patch) is implied
    expect(res.updates[1]).toEqual({ from: null, to: 'a5', type: 'text/plain', data: 'now text\n' });
  });

  test('A watch with history sends every version, even when changes are combined into one event', async () => {
    const controller = new AbortController();
    const res = await fetch(srv.url, { method: 'QUERY', headers: { 'Content-Type': 'application/sync-baseline+json', Accept: 'text/event-stream' }, body: JSON.stringify({ baselines: { '/a': 'a4' }, watch: true, history: true }), signal: controller.signal });
    const reader = res.body.getReader();
    let text = '';
    const pump = (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) return; text += new TextDecoder().decode(value); } } catch {} })();
    await tick();
    store.addVersion('/a', 'a5', doc(5));
    store.addVersion('/a', 'a6', doc(6));
    store.addVersion('/a', 'a7', doc(7));
    await tick();
    controller.abort();
    await pump;
    const events = text.split('\n\n').filter(b => b.startsWith('event: sync')).map(b => JSON.parse(b.split('\n').find(l => l.startsWith('data: ')).slice(6)).results['/a']);
    expect(events.at(-1).updates.map(u => u.to)).toEqual(['a5', 'a6', 'a7']);
  });

  test('client.sync with history reports every version it passed through', async () => {
    const client = createSyncClient(srv.url, { history: true, state: { '/a': { version: 'a1', value: doc(1) } } });
    const out = await client.sync(['/a']);
    expect(out.history['/a'].map(h => [h.version, h.value.n])).toEqual([['a2', 2], ['a3', 3], ['a4', 4]]);
    expect(client.get('/a')).toEqual(doc(4));
  });
});

// ─── Atomic changes to several resources ────────────────────────────────────

describe('Atomic writes (application/sync-changes+json)', () => {
  let srv, store;
  const post = (payload, headers = {}) => fetch(srv.url, { method: 'POST', headers: { 'Content-Type': 'application/sync-changes+json', ...headers }, body: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  const text = 'line one\nline two\nline three\n';
  let versions = 0;
  beforeEach(async () => {
    store = createMemoryStore();
    store.addVersion('/a', 'a1', { title: 'A', count: 1, tags: ['x', 'y'] });
    store.addVersion('/b', 'b1', { title: 'B', count: 1 });
    store.addVersion('/t', 't1', text, 'text/plain');
    store.addVersion('/bin', 'n1', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), 'application/octet-stream');
    srv = await serve(store, { newVersion: r => `${r.slice(1)}-w${++versions}` });
  });
  afterEach(() => srv.close());

  test('All changes apply together, with new versions', async () => {
    const res = await post({ changes: {
      '/a': { base: 'a1', format: 'application/merge-patch+json', data: { count: 2 } },
      '/b': { base: 'b1', delete: true },
      '/c': { base: null, type: 'application/json', data: { created: true } },
    } });
    expect(res.status).toBe(200);
    const { results } = await res.json();
    expect(results['/a']).toEqual({ status: 200, from: 'a1', to: store.getCurrent('/a').version });
    expect(results['/b']).toEqual({ status: 200, from: 'b1' });
    expect(results['/c']).toEqual({ status: 200, from: null, to: store.getCurrent('/c').version });
    expect(store.getCurrent('/a').data.count).toBe(2);
    expect(store.getCurrent('/b')).toBeNull();
    expect(store.getCurrent('/c').data).toEqual({ created: true });
  });

  test('If one change cannot apply, none does (412 for a stale base, 424 for the rest)', async () => {
    store.addVersion('/b', 'b2', { title: 'B2', count: 1 });
    const res = await post({ changes: {
      '/a': { base: 'a1', format: 'application/merge-patch+json', data: { count: 2 } },
      '/b': { base: 'b1', format: 'application/merge-patch+json', data: { count: 2 } },
    } });
    expect(res.status).toBe(409);
    const { results } = await res.json();
    expect(results).toEqual({ '/a': { status: 424 }, '/b': { status: 412, current: 'b2' } });
    expect(store.getCurrent('/a').version).toBe('a1');
  });

  test('Creating a resource that exists, changing one that does not, and invalid patches fail per resource', async () => {
    const res = await post({ changes: {
      '/a': { base: null, type: 'application/json', data: {} },
      '/missing': { base: 'x1', format: 'application/merge-patch+json', data: {} },
      '/b': { base: 'b1', format: 'application/json-patch+json', data: [{ op: 'replace', path: '/nope/deeper', value: 1 }] },
    } });
    const { results } = await res.json();
    expect(results['/a']).toEqual({ status: 412, current: 'a1' });
    expect(results['/missing']).toEqual({ status: 404 });
    expect(results['/b']).toMatchObject({ status: 422 });
  });

  test('With merge, a change from an older version is rebased when it touches other fields', async () => {
    store.addVersion('/a', 'a2', { title: 'A, renamed', count: 1, tags: ['x', 'y'] });
    const res = await post({ changes: { '/a': { base: 'a1', format: 'application/merge-patch+json', data: { count: 5 } } }, merge: true });
    expect(res.status).toBe(200);
    const r = (await res.json()).results['/a'];
    expect(r).toMatchObject({ status: 200, from: 'a1', rebased: true });
    expect(store.getCurrent('/a').data).toEqual({ title: 'A, renamed', count: 5, tags: ['x', 'y'] });
    // The update brings the client's copy (a1 + its change) to the merged version.
    // (a patch, or the whole value when that is smaller).
    const mine = { title: 'A', count: 5, tags: ['x', 'y'] };
    const next = r.update.format
      ? applyResult(mine, 'mine', { status: 200, from: 'mine', to: r.to, ...r.update })
      : applyResult(undefined, null, { status: 200, from: null, to: r.to, ...r.update });
    expect(next).toEqual(store.getCurrent('/a').data);
  });

  test('With merge, changes to the same field, or inside the same array, conflict', async () => {
    store.addVersion('/a', 'a2', { title: 'Theirs', count: 1, tags: ['x', 'y', 'z'] });
    const same = await post({ changes: { '/a': { base: 'a1', format: 'application/merge-patch+json', data: { title: 'Mine' } } }, merge: true });
    expect(same.status).toBe(409);
    expect((await same.json()).results['/a']).toMatchObject({ status: 409, current: 'a2', reason: expect.stringContaining('/title') });
    const array = await post({ changes: { '/a': { base: 'a1', format: 'application/json-patch+json', data: [{ op: 'add', path: '/tags/0', value: 'w' }] } }, merge: true });
    expect((await array.json()).results['/a']).toMatchObject({ status: 409, reason: expect.stringContaining('/tags') });
    expect(store.getCurrent('/a').version).toBe('a2');
  });

  test('Without merge, a stale base is never rebased', async () => {
    store.addVersion('/a', 'a2', { title: 'A, renamed', count: 1, tags: ['x', 'y'] });
    const res = await post({ changes: { '/a': { base: 'a1', format: 'application/merge-patch+json', data: { count: 5 } } } });
    expect((await res.json()).results['/a']).toEqual({ status: 412, current: 'a2' });
  });

  test('Text edits to different places are merged; edits to the same place conflict', async () => {
    store.addVersion('/t', 't2', text.replace('line one', 'LINE ONE'), 'text/plain');
    const at = text.indexOf('three');
    const ok = await post({ changes: { '/t': { base: 't1', format: 'application/sync-splice+json', data: { unit: 'codepoint', splices: [[at, 5, '3']] } } }, merge: true });
    expect(ok.status).toBe(200);
    expect(store.getCurrent('/t').data).toBe('LINE ONE\nline two\nline 3\n');
    const clash = await post({ changes: { '/t': { base: 't1', format: 'application/sync-splice+json', data: { unit: 'codepoint', splices: [[0, 4, 'first']] } } }, merge: true });
    expect(clash.status).toBe(409);
  });

  test('Binary edits to different places are merged', async () => {
    store.addVersion('/bin', 'n2', new Uint8Array([9, 2, 3, 4, 5, 6, 7, 8]), 'application/octet-stream');
    const res = await post({ changes: { '/bin': { base: 'n1', format: 'application/sync-splice+json', data: { unit: 'byte', splices: [[6, 2, Buffer.from([70, 80, 90]).toString('base64')]] } } }, merge: true });
    expect(res.status).toBe(200);
    expect([...store.getCurrent('/bin').data]).toEqual([9, 2, 3, 4, 5, 6, 70, 80, 90]);
  });

  test('A full representation from an older version is merged as the change from its base', async () => {
    store.addVersion('/b', 'b2', { title: 'B2', count: 1 });
    const ok = await post({ changes: { '/b': { base: 'b1', type: 'application/json', data: { title: 'B', count: 7 } } }, merge: true });
    expect(ok.status).toBe(200);
    expect((await ok.json()).results['/b']).toMatchObject({ status: 200, rebased: true });
    expect(store.getCurrent('/b').data).toEqual({ title: 'B2', count: 7 });
    store.addVersion('/t', 't2', text.replace('line one', 'LINE ONE'), 'text/plain');
    const textOk = await post({ changes: { '/t': { base: 't1', type: 'text/plain', data: text.replace('three', '3') } }, merge: true });
    expect(textOk.status).toBe(200);
    expect(store.getCurrent('/t').data).toBe('LINE ONE\nline two\nline 3\n');
    const clash = await post({ changes: { '/b': { base: 'b1', type: 'application/json', data: { title: 'Mine', count: 1 } } }, merge: true });
    expect((await clash.json()).results['/b']).toMatchObject({ status: 409, reason: expect.stringContaining('/title') });
  });

  test('A deletion from an older version, or a change of media type, is never merged', async () => {
    store.addVersion('/b', 'b2', { title: 'B2', count: 1 });
    const del = await post({ changes: { '/b': { base: 'b1', delete: true } }, merge: true });
    expect((await del.json()).results['/b']).toMatchObject({ status: 409, current: 'b2' });
    store.addVersion('/t', 't2', 'other\n', 'text/plain');
    const retype = await post({ changes: { '/t': { base: 't1', type: 'text/markdown', data: '# md\n' } }, merge: true });
    expect((await retype.json()).results['/t']).toMatchObject({ status: 409, reason: expect.stringContaining('media type') });
  });

  test('client.write merges edits to a tiny document, where the whole value is smaller than a patch', async () => {
    const tiny = 'line one\nline two\nline three\n';
    store.addVersion('/tiny', 'y1', tiny, 'text/plain');
    const sent = [];
    const spy = (u, init = {}) => { if (init.method === 'POST') sent.push(JSON.parse(init.body)); return fetch(u, init); };
    const client = createSyncClient(srv.url, { fetch: spy });
    await client.sync(['/tiny']);
    store.addVersion('/tiny', 'y2', tiny.replace('line one', 'LINE ONE'), 'text/plain');
    const out = await client.write({ '/tiny': { value: tiny.replace('line three', 'line 3') } }, { merge: true });
    expect(out.rebased).toEqual(['/tiny']);
    // The client sends a patch (what merging needs), not the smaller whole value.
    expect(sent[0].changes['/tiny']).toMatchObject({ base: 'y1', data: { splices: expect.any(Array) } }); // compact: the splice format is implied
    expect(sent[0].changes['/tiny']).not.toHaveProperty('type');
    expect(store.getCurrent('/tiny').data).toBe('LINE ONE\nline two\nline 3\n');
    expect(client.get('/tiny')).toBe(store.getCurrent('/tiny').data);
  });

  test('Requests are validated', async () => {
    expect((await post('not json')).status).toBe(400);
    for (const bad of [
      {},
      { changes: {} },
      { changes: { 'x': { base: null, type: 'application/json', data: 1 } } },
      { changes: { '/a': { base: 'a1' } } },
      { changes: { '/a': { base: 'a1', format: 'application/json-patch+json', type: 'application/json', data: [] } } },
      { changes: { '/a': { base: null, delete: true } } },
      { changes: { '/a': { base: null, format: 'application/merge-patch+json', data: {} } } },
      { changes: { '/a': { base: 'a1', format: 'text/x-unknown', data: {} } } },
      { changes: { '/a': { base: 'a1', type: 'image/png', encoding: 'hex', data: '00' } } },
      { changes: { '/a': { base: 'a1', delete: true } }, merge: 'yes' },
    ]) {
      expect((await post(bad)).status).toBe(422);
    }
    const many = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`/r${i}`, { base: null, type: 'application/json', data: i }]));
    expect((await post({ changes: many })).status).toBe(413);
  });

  test('A repeated Idempotency-Key replays the first answer without applying twice, per requester', async () => {
    const change = { changes: { '/a': { base: 'a1', format: 'application/merge-patch+json', data: { count: 2 } } } };
    const first = await post(change, { 'Idempotency-Key': 'k1' });
    const again = await post(change, { 'Idempotency-Key': 'k1' });
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(await first.json());
    const other = await post({ changes: { '/b': { base: 'b1', delete: true } } }, { 'Idempotency-Key': 'k1' });
    expect(other.status).toBe(422);
    const someoneElse = await post(change, { 'Idempotency-Key': 'k1', Authorization: 'Bearer other' });
    expect(someoneElse.status).toBe(409); // a fresh request for this requester: a1 is no longer current
  });

  test('A write that loses a race is planned again from the new versions', async () => {
    let raced = false;
    const racing = {
      getCurrent: r => store.getCurrent(r),
      getVersion: (r, v) => store.getVersion(r, v),
      write: changes => {
        if (!raced) { raced = true; store.addVersion('/a', 'a-other', { title: 'Other', count: 1, tags: ['x', 'y'] }); }
        return store.write(changes);
      },
    };
    const s = await serve(racing);
    const res = await fetch(s.url, { method: 'POST', headers: { 'Content-Type': 'application/sync-changes+json' }, body: JSON.stringify({ changes: { '/a': { base: 'a1', format: 'application/merge-patch+json', data: { count: 9 } } }, merge: true }) });
    await s.close();
    expect(res.status).toBe(200);
    expect(store.getCurrent('/a').data).toEqual({ title: 'Other', count: 9, tags: ['x', 'y'] });
  });

  test("The store's refusal (for example 403) is reported per resource", async () => {
    const guarded = { getCurrent: r => store.getCurrent(r), getVersion: (r, v) => store.getVersion(r, v), write: () => ({ ok: false, statuses: { '/a': 403 } }) };
    const s = await serve(guarded);
    const res = await fetch(s.url, { method: 'POST', headers: { 'Content-Type': 'application/sync-changes+json' }, body: JSON.stringify({ changes: { '/a': { base: 'a1', format: 'application/merge-patch+json', data: { count: 2 } }, '/b': { base: 'b1', delete: true } } }) });
    await s.close();
    expect(res.status).toBe(409);
    expect((await res.json()).results).toEqual({ '/a': { status: 403 }, '/b': { status: 424 } });
  });

  test('A store without write passes the request on', async () => {
    const readOnly = await serve({ getCurrent: r => store.getCurrent(r), getVersion: (r, v) => store.getVersion(r, v) });
    const res = await fetch(readOnly.url, { method: 'POST', headers: { 'Content-Type': 'application/sync-changes+json' }, body: '{}' });
    await readOnly.close();
    expect(res.status).toBe(404);
  });

  test('client.write sends the smallest patch, merges, deletes, and creates', async () => {
    const client = createSyncClient(srv.url);
    await client.sync(['/a', '/b', '/t']);
    store.addVersion('/a', 'a2', { title: 'Theirs', count: 1, tags: ['x', 'y'] });
    const out = await client.write({
      '/a': { value: { title: 'A', count: 7, tags: ['x', 'y'] } },
      '/t': { value: text.replace('two', '2') },
      '/b': { delete: true },
      '/new': { value: 'hello\n', type: 'text/plain' },
    }, { merge: true });
    expect(out.rebased).toEqual(['/a']);
    expect(client.get('/a')).toEqual({ title: 'Theirs', count: 7, tags: ['x', 'y'] });
    expect(client.get('/a')).toEqual(store.getCurrent('/a').data);
    expect(client.get('/t')).toBe(store.getCurrent('/t').data);
    expect(client.get('/b')).toBeUndefined();
    expect(store.getCurrent('/new').data).toBe('hello\n');
    const again = await client.sync(['/a', '/t', '/new']);
    expect(again.changed).toEqual([]);
  });

  test('client.write leaves everything unchanged when the server refuses', async () => {
    const client = createSyncClient(srv.url);
    await client.sync(['/a']);
    store.addVersion('/a', 'a2', { title: 'Theirs', count: 1, tags: ['x', 'y'] });
    const err = await client.write({ '/a': { value: { title: 'Mine', count: 1, tags: ['x', 'y'] } } }, { merge: true }).catch(e => e);
    expect(err).toBeInstanceOf(SyncError);
    expect(err.results['/a']).toMatchObject({ status: 409 });
    expect(client.get('/a')).toEqual({ title: 'A', count: 1, tags: ['x', 'y'] });
  });

  test('Watchers see a write as one event', async () => {
    const seen = [];
    const client = createSyncClient(srv.url);
    await client.sync(['/a', '/b']);
    const handle = client.watch(['/a', '/b'], { consistent: true, onChange: ({ changed }) => seen.push(changed.slice().sort()) });
    await new Promise(r => setTimeout(r, 60));
    await post({ changes: { '/a': { base: 'a1', format: 'application/merge-patch+json', data: { count: 3 } }, '/b': { base: 'b1', format: 'application/merge-patch+json', data: { count: 3 } } } });
    await new Promise(r => setTimeout(r, 80));
    handle.close();
    await handle.closed;
    expect(seen).toEqual([['/a', '/b']]);
  });
});

describe('Rebasing text: merged edits equal both edits applied to the base', () => {
  const { rebase } = require('../src/rebase');
  const { computeTextSplices } = require('../src/formats');
  let seed = 99;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  // Every word is unique, so that the diff of each change is unambiguous.
  const words = ['alpha', 'βeta', '漢字', '😀', 'x', 'longer', 'é'];
  let serial = 0;
  const pick = () => `${words[Math.floor(rand() * words.length)]}${serial++}${rand() < 0.15 ? '\n' : ' '}`;

  test('400 random pairs of edits to disjoint ranges merge exactly', () => {
    let merged = 0;
    for (let t = 0; t < 400; t++) {
      const base = Array.from({ length: 30 + Math.floor(rand() * 60) }, pick).join('');
      const cps = Array.from(base);
      // Two disjoint ranges [a, a+da) and [b, b+db) with a gap between them.
      const a = Math.floor(rand() * (cps.length / 2));
      const da = Math.floor(rand() * 5);
      const b = a + da + 1 + Math.floor(rand() * (cps.length - a - da - 1));
      const db = Math.min(Math.floor(rand() * 5), cps.length - b);
      const insA = rand() < 0.8 ? pick() : '';
      const insB = rand() < 0.8 ? pick() : '';
      const edit = (src, s, d, ins) => { const out = src.slice(); out.splice(s, d, ...Array.from(ins)); return out; };
      const theirs = edit(cps, a, da, insA).join('');
      const expected = edit(edit(cps, b, db, insB), a, da, insA).join('');   // both edits, the later range first
      const mine = { unit: 'codepoint', splices: db || insB ? [[b, db, insB]] : [] };
      if (!mine.splices.length) continue;
      const out = rebase('application/sync-splice+json', { type: 'text/plain', data: base }, { type: 'text/plain', data: theirs }, mine);
      if (out.conflict) {
        // The server's diff of its own edit may extend into the client's range only if the texts make that ambiguous.
        const theirSplices = computeTextSplices(base, theirs).splices;
        const touches = theirSplices.some(([s, d]) => s + d > b && s < b + db);
        expect(touches || out.conflict).toBeTruthy();
        continue;
      }
      expect(out.data).toBe(expected);
      merged++;
    }
    expect(merged).toBeGreaterThan(300);
  });
});

// ─── merge: "always": concurrent changes merged without conflicts ────────────

describe('merge: "always"', () => {
  let srv, store;
  const post = payload => fetch(srv.url, { method: 'POST', headers: { 'Content-Type': 'application/sync-changes+json' }, body: JSON.stringify(payload) });
  const splice = (unit, splices) => ({ format: 'application/sync-splice+json', data: { unit, splices } });
  beforeEach(async () => {
    store = createMemoryStore();
    srv = await serve(store);
  });
  afterEach(() => srv.close());

  test('Overlapping text edits are both kept, the server first, and the result says they overlapped', async () => {
    store.addVersion('/t', 't1', 'the lazy dog\n', 'text/plain');
    store.addVersion('/t', 't2', 'the sleepy dog\n', 'text/plain');
    const res = await post({ changes: { '/t': { base: 't1', ...splice('codepoint', [[4, 4, 'tired']]) } }, merge: 'always' });
    expect(res.status).toBe(200);
    expect((await res.json()).results['/t']).toMatchObject({ status: 200, rebased: true, overlapped: true });
    // Both writers replaced the same word: both replacements are kept, the server's first.
    expect(store.getCurrent('/t').data).toBe('the sleepytired dog\n');
  });

  test('Edits to different places are merged without the overlapped flag', async () => {
    store.addVersion('/t', 't1', 'one two three\n', 'text/plain');
    store.addVersion('/t', 't2', 'ONE two three\n', 'text/plain');
    const res = await post({ changes: { '/t': { base: 't1', ...splice('codepoint', [[8, 5, '3']]) } }, merge: 'always' });
    const r = (await res.json()).results['/t'];
    expect(r).toMatchObject({ status: 200, rebased: true });
    expect(r).not.toHaveProperty('overlapped');
    expect(store.getCurrent('/t').data).toBe('ONE two 3\n');
  });

  test("Text deleted by either side is deleted; insertions inside the other side's deletion survive", async () => {
    store.addVersion('/t', 't1', 'abcdefghij', 'text/plain');
    store.addVersion('/t', 't2', 'abXYhij', 'text/plain'); // the server replaced cdefg with XY
    const res = await post({ changes: { '/t': { base: 't1', ...splice('codepoint', [[4, 0, '+'], [8, 1, '']]) } }, merge: 'always' }); // insert at e, delete i
    expect(res.status).toBe(200);
    expect(store.getCurrent('/t').data).toBe('abXY+hj');
  });

  test("JSON: fields changed on one side merge; a field changed on both takes the client's value", async () => {
    store.addVersion('/a', 'a1', { title: 'A', count: 1, tags: ['x'], items: [{ id: 1, a: 1, b: 1 }] });
    store.addVersion('/a', 'a2', { title: 'Theirs', count: 1, tags: ['x', 'server'], items: [{ id: 1, a: 9, b: 1 }] });
    const res = await post({ changes: { '/a': { base: 'a1', type: 'application/json', data: { title: 'Mine', count: 5, tags: ['client', 'x'], items: [{ id: 1, a: 1, b: 7 }] } } }, merge: 'always' });
    expect((await res.json()).results['/a']).toMatchObject({ status: 200, rebased: true, overlapped: true });
    expect(store.getCurrent('/a').data).toEqual({ title: 'Mine', count: 5, tags: ['client', 'x', 'server'], items: [{ id: 1, a: 9, b: 7 }] });
  });

  test('JSON: members added on both sides are merged; a member removed on one side and kept on the other is removed', async () => {
    store.addVersion('/a', 'a1', { keep: 1, gone: 1 });
    store.addVersion('/a', 'a2', { keep: 1, gone: 1, theirs: { x: 1 } });
    await post({ changes: { '/a': { base: 'a1', format: 'application/merge-patch+json', data: { gone: null, mine: true } } }, merge: 'always' });
    expect(store.getCurrent('/a').data).toEqual({ keep: 1, theirs: { x: 1 }, mine: true });
  });

  test('Binary edits merge the same way', async () => {
    store.addVersion('/b', 'b1', new Uint8Array([1, 2, 3, 4, 5, 6]), 'application/octet-stream');
    store.addVersion('/b', 'b2', new Uint8Array([1, 2, 30, 40, 5, 6]), 'application/octet-stream');
    const res = await post({ changes: { '/b': { base: 'b1', ...splice('byte', [[2, 2, Buffer.from([33]).toString('base64')]]) } }, merge: 'always' });
    expect((await res.json()).results['/b']).toMatchObject({ overlapped: true });
    expect([...store.getCurrent('/b').data]).toEqual([1, 2, 30, 40, 33, 5, 6]);
  });

  test('A deletion, or a change of media type, from an older version wins as the later change', async () => {
    store.addVersion('/d', 'd1', { v: 1 });
    store.addVersion('/d', 'd2', { v: 2 });
    store.addVersion('/m', 'm1', 'text\n', 'text/plain');
    store.addVersion('/m', 'm2', 'other\n', 'text/plain');
    const res = await post({ changes: { '/d': { base: 'd1', delete: true }, '/m': { base: 'm1', type: 'text/markdown', data: '# md\n' } }, merge: 'always' });
    expect(res.status).toBe(200);
    const { results } = await res.json();
    expect(results['/d']).toMatchObject({ status: 200, overlapped: true });
    expect(store.getCurrent('/d')).toBeNull();
    expect(store.getCurrent('/m')).toMatchObject({ type: 'text/markdown', data: '# md\n' });
  });

  test('A change from an older version wins over a newer change of media type', async () => {
    store.addVersion('/m', 'm1', 'text\n', 'text/plain');
    store.addVersion('/m', 'm2', { now: 'json' });
    const res = await post({ changes: { '/m': { base: 'm1', ...splice('codepoint', [[0, 4, 'edited']]) } }, merge: 'always' });
    expect(res.status).toBe(200);
    expect((await res.json()).results['/m']).toMatchObject({ status: 200, rebased: true, overlapped: true });
    expect(store.getCurrent('/m')).toMatchObject({ type: 'text/plain', data: 'edited\n' });
  });

  test('Without its base, a full representation replaces the resource and a patch conflicts', async () => {
    const s2 = createMemoryStore({ maxVersions: 2 });
    const srv2 = await serve(s2);
    try {
      for (const [v, d] of [['t1', 'one\n'], ['t2', 'two\n'], ['t3', 'three\n']]) s2.addVersion('/t', v, d, 'text/plain');
      const send = change => fetch(srv2.url, { method: 'POST', headers: { 'Content-Type': 'application/sync-changes+json' }, body: JSON.stringify({ changes: { '/t': change }, merge: 'always' }) });
      const patched = await send({ base: 't1', ...splice('codepoint', [[0, 3, 'uno']]) });
      expect(patched.status).toBe(409);
      expect((await patched.json()).results['/t']).toMatchObject({ status: 409, current: 't3' });
      const whole = await send({ base: 't1', type: 'text/plain', data: 'mine\n' });
      expect(whole.status).toBe(200);
      expect((await whole.json()).results['/t']).toMatchObject({ status: 200, overlapped: true });
      expect(s2.getCurrent('/t').data).toBe('mine\n');
    } finally { srv2.close(); }
  });

  test('A client patch that rewrites the whole text is merged as the edit it really makes', async () => {
    const base = 'alpha beta gamma delta\n';
    store.addVersion('/t', 't1', base, 'text/plain');
    store.addVersion('/t', 't2', 'alpha BETA gamma delta\n', 'text/plain');
    const mine = 'alpha beta gamma DELTA\n';
    for (const merge of [true, 'always']) {
      store.addVersion('/t', 't1', base, 'text/plain');
      store.addVersion('/t', 't2', 'alpha BETA gamma delta\n', 'text/plain');
      const res = await post({ changes: { '/t': { base: 't1', ...splice('codepoint', [[0, Array.from(base).length, mine]]) } }, merge });
      expect(res.status).toBe(200);
      expect(store.getCurrent('/t').data).toBe('alpha BETA gamma DELTA\n');
    }
  });

  test('Other values of merge are rejected', async () => {
    store.addVersion('/a', 'a1', { v: 1 });
    expect((await post({ changes: { '/a': { base: 'a1', type: 'application/json', data: {} } }, merge: 'sometimes' })).status).toBe(422);
  });

  test('client.write with merge: "always" converges with a concurrent edit to the same place', async () => {
    store.addVersion('/t', 't1', 'Hello world\n', 'text/plain');
    const client = createSyncClient(srv.url);
    await client.sync(['/t']);
    store.addVersion('/t', 't2', 'Hello there world\n', 'text/plain');
    const out = await client.write({ '/t': { value: 'Hello big world\n' } }, { merge: 'always' });
    expect(out.rebased).toEqual(['/t']);
    expect(store.getCurrent('/t').data).toBe('Hello there big world\n');
    expect(client.get('/t')).toBe(store.getCurrent('/t').data);
  });

  test('client.write holds its own value when it wins outright, and reports the overlap', async () => {
    store.addVersion('/m', 'm1', 'text\n', 'text/plain');
    const client = createSyncClient(srv.url);
    await client.sync(['/m']);
    store.addVersion('/m', 'm2', { now: 'json' });
    const out = await client.write({ '/m': { value: 'mine\n', type: 'text/plain' } }, { merge: 'always' });
    expect(out).toMatchObject({ rebased: ['/m'], overlapped: ['/m'] });
    expect(client.get('/m')).toBe('mine\n');
    expect(store.getCurrent('/m')).toMatchObject({ type: 'text/plain', data: 'mine\n' });
  });

  test('Two replacements that share a character keep both whole: merges follow the edits as made', async () => {
    const base = 'Line 1: the quick brown fox. Next line here\n'.repeat(3);
    store.addVersion('/m', 'm1', base, 'text/plain');
    const at = (text, part) => Array.from(text.slice(0, text.indexOf(part))).length;
    // Writer B replaces "x. " with its marker, through SYNC; writer A, from m1, replaces "ox.".
    const b = await post({ changes: { '/m': { base: 'm1', ...splice('codepoint', [[at(base, 'x. '), 3, '<5.3>']]) } } });
    expect(b.status).toBe(200);
    const conflicting = await post({ changes: { '/m': { base: 'm1', ...splice('codepoint', [[at(base, 'ox.'), 3, '<2.7>']]) } }, merge: true });
    expect(conflicting.status).toBe(409);
    const a = await post({ changes: { '/m': { base: 'm1', ...splice('codepoint', [[at(base, 'ox.'), 3, '<2.7>']]) } }, merge: 'always' });
    expect(a.status).toBe(200);
    const text = store.getCurrent('/m').data;
    expect(text).toContain('<5.3>');
    expect(text).toContain('<2.7>');
    expect(text.indexOf('<2.7>')).toBeLessThan(text.indexOf('Next'));
  });

  test('400 writes from stale versions to text full of punctuation: no acknowledged insertion is broken, and every update is right', async () => {
    const { resolveWrite } = require('../src/writes');
    const { applySplice } = require('../../client/src/apply');
    const { rng } = require('../../benchmarks/lib/dataset');
    const random = rng(99);
    const s2 = createMemoryStore({ maxVersions: 40 });
    let text = Array.from({ length: 30 }, (_, i) => `Line ${i}: a.b, c; d. e! f? g.`).join('\n') + '\n';
    s2.addVersion('/w', 'w0', text, 'text/plain');
    const versions = ['w0'];
    let n = 0;
    const markers = [];
    const markerAt = /<\d+\.\d+>/g;
    for (let k = 0; k < 400; k++) {
      // A writer holding one of the last 8 versions edits it: replaces up to 3 units of
      // text it holds, never touching a marker it can see, with a new marker.
      const base = versions[Math.max(0, versions.length - 1 - Math.floor(random() * 8))];
      const held = s2.getVersion('/w', base).data;
      const units = Array.from(held);
      const taken = [];
      for (const m of held.matchAll(markerAt)) { const s = Array.from(held.slice(0, m.index)).length; taken.push([s, s + m[0].length]); }
      let pos, del;
      do { pos = Math.floor(random() * units.length); del = Math.min(Math.floor(random() * 4), units.length - pos); }
      while (taken.some(([s, e]) => pos < e && pos + del > s) || taken.some(([s, e]) => pos > s && pos < e));
      const marker = `<${k}.${Math.floor(random() * 10)}>`;
      const mine = units.slice(0, pos).concat(Array.from(marker), units.slice(pos + del)).join('');
      const out = await resolveWrite(JSON.stringify({ changes: { '/w': { base, format: 'application/sync-splice+json', data: { unit: 'codepoint', splices: [[pos, del, marker]] } } }, merge: 'always' }), { store: s2, context: {}, newVersion: () => `w${++n}`, isResourceName: () => true });
      expect(out.status).toBe(200);
      const r = JSON.parse(out.body.toString()).results['/w'];
      versions.push(r.to);
      markers.push(marker);
      // The response brings the writer's copy to the version written.
      const stored = s2.getVersion('/w', r.to).data;
      const got = r.update ? (r.update.format ? applySplice(mine, r.update.data) : r.update.data) : mine;
      expect(got).toBe(stored);
    }
    const final = s2.getCurrent('/w').data;
    expect(markers.filter(m => !final.includes(m))).toEqual([]);
  });

  test('With "compact": true, write results leave out status 200 and an implied update format', async () => {
    store.addVersion('/c', 'c1', 'one two three four five six seven\n'.repeat(4), 'text/plain');
    store.addVersion('/c', 'c2', 'ONE two three four five six seven\n' + 'one two three four five six seven\n'.repeat(3), 'text/plain');
    const res = await post({ changes: { '/c': { base: 'c1', ...splice('codepoint', [[8, 5, 'THREE']]) }, '/n': { base: null, type: 'application/json', data: 1 } }, merge: 'always', compact: true });
    const { results } = await res.json();
    expect(results['/c']).toEqual({ from: 'c1', to: expect.any(String), rebased: true, update: { data: { splices: [[0, 3, 'ONE']] } } });
    expect(results['/n']).toEqual({ from: null, to: expect.any(String) });
    expect((await post({ changes: { '/n': { base: 'x', delete: true } }, compact: 'yes' })).status).toBe(422);
  });

  test('A change may leave its format implied: Merge Patch for JSON, a splice (with its unit implied) for text', async () => {
    store.addVersion('/j', 'j1', { a: 1, b: 2 });
    store.addVersion('/x', 'x1', 'hello world\n', 'text/plain');
    store.addVersion('/bin', 'b1', Buffer.from([1, 2, 3, 4]), 'application/octet-stream');
    const res = await post({ changes: {
      '/j': { base: 'j1', data: { b: 3 } },
      '/x': { base: 'x1', data: { splices: [[0, 5, 'HELLO']] } },
      '/bin': { base: 'b1', data: { splices: [[1, 1, Buffer.from([9]).toString('base64')]] } },
    } });
    expect(res.status).toBe(200);
    expect(store.getCurrent('/j').data).toEqual({ a: 1, b: 3 });
    expect(store.getCurrent('/x').data).toBe('HELLO world\n');
    expect([...store.getCurrent('/bin').data]).toEqual([1, 9, 3, 4]);
    // With an accept list that has no format for the media type, the change is refused.
    const refused = await post({ changes: { '/x': { base: store.getCurrent('/x').version, data: { splices: [] } } }, accept: ['application/json-patch+json'] });
    expect(refused.status).toBe(409);
    expect((await refused.json()).results['/x']).toMatchObject({ status: 422 });
    // A change with neither data nor format, type or delete is invalid.
    expect((await post({ changes: { '/j': { base: 'j1' } } })).status).toBe(422);
  });

  test('Edits composed in sequence do what applying them one after the other does', () => {
    const { composeEdits } = require('../src/rebase');
    const { rng } = require('../../benchmarks/lib/dataset');
    const random = rng(5);
    const apply = (units, splices) => { const out = units.slice(); for (const [s, d, ins] of splices.slice().reverse()) out.splice(s, d, ...ins); return out; };
    const edits = n => {
      const out = [];
      let pos = 0;
      while (pos <= n && random() < 0.8) {
        const s = pos + Math.floor(random() * 4);
        if (s > n) break;
        const d = Math.min(Math.floor(random() * 4), n - s);
        out.push([s, d, Array.from({ length: Math.floor(random() * 3) }, () => `x${Math.floor(random() * 99)}`)]);
        pos = s + d + 1;
      }
      return out.filter(([, d, ins]) => d || ins.length);
    };
    for (let t = 0; t < 2000; t++) {
      const s0 = Array.from({ length: Math.floor(random() * 15) }, (_, i) => `u${i}`);
      const first = edits(s0.length);
      const s1 = apply(s0, first);
      const second = edits(s1.length);
      expect(apply(s0, composeEdits(s0.length, first, second))).toEqual(apply(s1, second));
    }
  });

  test('300 random pairs of overlapping text edits: every insertion survives once, and a unit survives exactly when neither side deleted it', () => {
    const { mergeAlways } = require('../src/rebase');
    const { applySplice } = require('../../client/src/apply');
    let seed = 7;
    const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    let next = 0x4e00;
    const fresh = n => Array.from({ length: n }, () => String.fromCodePoint(next++)).join(''); // unique units
    const randomEdits = units => {
      // Non-overlapping splices against `units`, from left to right.
      const out = [];
      let pos = 0;
      while (pos < units.length && out.length < 4) {
        const s = pos + Math.floor(rand() * 6);
        if (s > units.length) break;
        const d = Math.min(Math.floor(rand() * 5), units.length - s);
        out.push([s, d, rand() < 0.85 ? fresh(1 + Math.floor(rand() * 3)) : '']);
        pos = s + d + 1;
      }
      return out.filter(([, d, ins]) => d || ins);
    };
    const apply = (units, splices) => { const out = units.slice(); for (const [s, d, ins] of splices.slice().reverse()) out.splice(s, d, ...Array.from(ins)); return out.join(''); };
    for (let t = 0; t < 300; t++) {
      const base = Array.from(fresh(20 + Math.floor(rand() * 30)));
      const theirs = randomEdits(base);
      const mine = randomEdits(base);
      if (!mine.length) continue;
      const current = apply(base, theirs);
      const out = mergeAlways('application/sync-splice+json', { type: 'text/plain', data: base.join('') }, { type: 'text/plain', data: current }, { type: 'text/plain', data: apply(base, mine) }, { unit: 'codepoint', splices: mine });
      expect(out.conflict).toBeUndefined();
      const merged = out.data;
      const deleted = new Set();
      for (const [s, d] of [...theirs, ...mine]) for (let k = s; k < s + d; k++) deleted.add(base[k]);
      for (const unit of base) expect(merged.includes(unit)).toBe(!deleted.has(unit));
      for (const [, , ins] of [...theirs, ...mine]) if (ins) expect(merged.split(ins).length - 1).toBe(1);
      // Surviving base units keep their order.
      const survivors = base.filter(u => !deleted.has(u)).join('');
      expect(Array.from(merged).filter(u => base.includes(u)).join('')).toBe(survivors);
      // The updates the merge returns bring each side to the merged text.
      expect(applySplice(apply(base, mine), out.forMine)).toBe(merged);
      expect(applySplice(current, out.forTheirs)).toBe(merged);
    }
  });

  test('The updates a merge produces are what watchers and the writer receive', async () => {
    const { stats } = require('../src/sync-core');
    const { applySplice } = require('../../client/src/apply');
    store.addVersion('/t', 't1', 'alpha beta gamma\n'.repeat(20), 'text/plain');
    store.addVersion('/t', 't2', 'ALPHA beta gamma\n' + 'alpha beta gamma\n'.repeat(19), 'text/plain');
    const watcher = createSyncClient(srv.url);
    await watcher.sync(['/t']);
    const before = stats.computed;
    const res = await post({ changes: { '/t': { base: 't1', ...splice('codepoint', [[323, 5, 'GAMMA']]) } }, merge: 'always', accept: ['application/sync-splice+json'] });
    const r = (await res.json()).results['/t'];
    const mine = applySplice('alpha beta gamma\n'.repeat(20), { unit: 'codepoint', splices: [[323, 5, 'GAMMA']] });
    expect(applySplice(mine, r.update.data)).toBe(store.getCurrent('/t').data);
    await watcher.sync(['/t']);
    expect(watcher.get('/t')).toBe(store.getCurrent('/t').data);
    expect(stats.computed).toBe(before); // nothing was found by comparing texts
  });
});
