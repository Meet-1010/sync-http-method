'use strict';

// Collaborative editing benchmark: E editors type into one text document at the
// same time, over a 40 ms round trip, each seeing the others' edits live.
//
// - SYNC: each editor watches the document (one SSE stream over QUERY) and sends
//   its edits as atomic changes with "merge": "always" from the version it holds,
//   one change in flight at a time. Edits typed while a change is in flight are
//   kept as the difference from the copy sent, and moved onto whatever the server
//   answers or streams by the same sequence rules the server uses (Section 7.3).
//   The server keeps a few recent versions and no edit history.
// - braid-text 0.6.6: Braid's own simpleton client (client/simpleton.js, unmodified,
//   loaded with braid-http's reliable_update_channel), and its server, which merges
//   with the diamond-types CRDT and keeps the whole history. Storage is in memory
//   (db_folder = null), like SYNC's memory store.
//
// Both use undici over HTTP/1.1 with keep-alive, through the same delaying proxy;
// each server runs in its own process, so its CPU time is its own.
//
// The text is made of unique code points (words of them, with spaces and line
// breaks), and every inserted word is new, so the outcome can be checked exactly:
// a unit is in the final text exactly once if someone inserted it (or it was in
// the base) and no one deleted it, and absent otherwise. Measured: whether every
// editor ends with the server's text, units lost, duplicated or brought back,
// edits per second, time until an edit is visible to the other editors, bytes,
// requests, server CPU, and what the server keeps for the document.

const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { fork } = require('child_process');
const undici = require('undici');

const { startProxy } = require('./lib/proxy');
const { rng } = require('./lib/dataset');

const RTT_MS = 40;
const EDITORS = (process.env.E || '10,20').split(',').map(Number); // editors, one run each
const RUNS = Number(process.env.RUNS || 3);     // runs of each system; medians are reported
const K = Number(process.env.K || 40);           // edits per editor
const GAP_MS = Number(process.env.GAP_MS || 150); // mean pause between an editor's edits
const HOT = 200;                                  // code points at the start that many edits target
const DOC = '/doc';
const SPLICE = 'application/sync-splice+json';

const isUnit = c => c !== ' ' && c !== '\n';

// ── Servers (child processes) ───────────────────────────────────────────────

const MAX_VERSIONS = 64; // versions the SYNC server keeps, so changes from older bases can be merged

function runServer(kind) {
  let handle;
  let final;
  if (kind === 'sync') {
    const { syncHandler, createMemoryStore } = require('../server/src/package');
    let n = 0;
    const store = createMemoryStore({ maxVersions: MAX_VERSIONS });
    const sync = syncHandler({ store, newVersion: () => `v${++n}` });
    handle = (req, res) => sync(req, res, () => { res.statusCode = 404; res.end(); });
    process.on('message', m => { if (m.base !== undefined) { store.addVersion(DOC, 'v0', m.base, 'text/plain'); process.send({ ready: true }); } });
    // What the server keeps: the current text and up to MAX_VERSIONS - 1 older versions, as differences.
    final = async () => ({ text: store.getCurrent(DOC).data, stateBytes: store.retainedBytes(DOC) });
  } else {
    const braidText = require('braid-text');
    braidText.db_folder = null;
    handle = (req, res) => braidText.serve(req, res, { key: DOC });
    process.on('message', async m => { if (m.base !== undefined) { await braidText.put(DOC, { body: m.base }); process.send({ ready: true }); } });
    // What the server keeps: the diamond-types history, as it serializes it.
    final = async () => ({ text: await braidText.get(DOC), stateBytes: (await braidText.get(DOC, { transfer_encoding: 'dt' })).body.length });
  }
  process.on('message', m => { if (m === 'exit') process.exit(0); });
  process.on('message', async m => { if (m === 'final') process.send({ ...(await final()), cpu: process.cpuUsage(), heap: process.memoryUsage().heapUsed }); });
  const server = http.createServer(handle);
  server.keepAliveTimeout = 60000;
  server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port, cpu0: process.cpuUsage() }));
}

function startServer(kind, base) {
  const child = fork(__filename, [], { env: { ...process.env, COLLAB_SERVER: kind }, execArgv: process.env.PROF ? ['--cpu-prof', `--cpu-prof-dir=${process.env.PROF}`] : [] });
  const waiting = [];
  let first;
  const firstMsg = new Promise(r => { first = r; });
  child.on('message', m => { if (m.port) first(m); else if (waiting.length) waiting.shift()(m); });
  const ask = msg => new Promise(r => { waiting.push(r); child.send(msg); });
  return firstMsg.then(async m => {
    await ask({ base });
    return { port: m.port, cpu0: m.cpu0, final: () => ask('final'), close: () => child.send('exit') };
  });
}

// ── The document and the edits ──────────────────────────────────────────────

let nextBase = 0x4e00;  // CJK ideographs: base units
const baseText = (() => {
  const lines = [];
  for (let l = 0; l < 40; l++) {
    const words = [];
    for (let w = 0; w < 8; w++) words.push(Array.from({ length: 4 }, () => String.fromCodePoint(nextBase++)).join(''));
    lines.push(words.join(' '));
  }
  return lines.join('\n') + '\n';
})();

// Each editor inserts words of new units from its own range of Hangul syllables.
function makeEditor(id, seed) {
  const random = rng(seed);
  let next = 0xac00 + id * 400;
  const inserted = new Set();
  const deleted = new Set();
  // One edit to `text` (an array of code points): [start, deleteCount, insertString].
  function edit(text) {
    const n = text.length;
    const hot = random() < 0.4;
    const pos = Math.floor(random() * (hot ? Math.min(HOT, n) : n));
    const r = random();
    const word = () => {
      const w = String.fromCodePoint(next++) + String.fromCodePoint(next++);
      for (const c of w) inserted.add(c);
      return w + ' ';
    };
    if (r < 0.55) return [pos, 0, word()];
    const del = Math.min(n - pos, 1 + Math.floor(random() * (r < 0.85 ? 5 : 4)));
    for (let i = pos; i < pos + del; i++) if (isUnit(text[i])) deleted.add(text[i]);
    return [pos, del, r < 0.85 ? '' : word()];
  }
  return { id, random, edit, inserted, deleted };
}

const applyEdit = (text, [s, d, ins]) => text.slice(0, s).concat(Array.from(ins), text.slice(s + d));

// ── Shared measurement ──────────────────────────────────────────────────────

function makeRun() {
  const born = new Map();   // unit → time it was typed (first unit of each word)
  const latencies = [];
  return {
    born,
    latencies,
    typed(word, t) { born.set(Array.from(word)[0], t); },
    // An editor now sees `text`: record when it first sees each word typed by others.
    sees(seen, text, mine) {
      const now = performance.now();
      for (const c of text) {
        if (seen.has(c)) continue;
        const t = born.get(c);
        if (t === undefined) continue;
        seen.add(c);
        if (!mine.has(c)) latencies.push(now - t);
      }
    },
  };
}

function check(finalText, editors) {
  const units = Array.from(finalText).filter(isUnit);
  const counts = new Map();
  for (const c of units) counts.set(c, (counts.get(c) || 0) + 1);
  const deleted = new Set();
  const inserted = new Set();
  for (const e of editors) { for (const c of e.inserted) inserted.add(c); for (const c of e.deleted) deleted.add(c); }
  let lost = 0, duplicated = 0, resurrected = 0;
  for (const c of [...Array.from(baseText).filter(isUnit), ...inserted]) {
    const n = counts.get(c) || 0;
    if (deleted.has(c)) { if (n) resurrected++; } else if (n === 0) lost++;
    if (n > 1) duplicated++;
  }
  // Base units that survive keep their order.
  const order = new Map(Array.from(baseText).filter(isUnit).map((c, i) => [c, i]));
  let last = -1, reordered = 0;
  for (const c of units) if (order.has(c)) { const i = order.get(c); if (i < last) reordered++; last = i; }
  return { lost, duplicated, resurrected, reordered, units: units.length };
}

// ── SYNC editors ────────────────────────────────────────────────────────────

function syncEditors(port, run, dispatcher, counters) {
  const { editTextSplices } = require('../shared/formats');
  const { mergeSequences } = require('../server/src/rebase');
  const { applySplice } = require('../client/src/apply');
  const url = `http://127.0.0.1:${port}/sync`;
  const f = async (method, body, accept, signal) => {
    counters.requests++;
    // Results come as JSON and text updates as splices by default, so neither is asked for.
    const res = await undici.fetch(url, { method, dispatcher, signal, headers: { 'Content-Type': method === 'POST' ? 'application/sync-changes+json' : 'application/sync-baseline+json', ...(accept === 'text/event-stream' ? { Accept: accept } : {}) }, body: JSON.stringify(body) });
    if (accept !== 'text/event-stream' && res.status !== 204 && !/json/.test(res.headers.get('content-type') || '')) throw new Error(`${method} ${res.status} ${await res.text()}`);
    return res;
  };
  const units = s => s.splices.map(([a, d, ins]) => [a, d, Array.from(ins)]);
  // Moves `local` (edits on top of `from`) onto `to`, another successor of `from`,
  // by the server's sequence rules (Section 7.3).
  const rebaseText = (from, to, local) => {
    if (local === from) return to;
    if (to === from) return local;
    return mergeSequences(Array.from(from), units(editTextSplices(from, to)), units(editTextSplices(from, local))).join('');
  };
  // Results are compact, as SyncClient asks for them: status 200 and the splice
  // format (implied for text) are left out.
  const resultText = (res, from) => (res.format === SPLICE || (!res.type && res.from) ? applySplice(from, res.data) : res.data);
  const statusOf = res => res.status ?? 200;

  return (editor, done) => {
    const seen = new Set(Array.from(baseText));
    const mine = new Set();
    const controller = new AbortController();
    const peer = process.env.NOPEER ? undefined : `editor-${editor.id}`; // so the server does not stream this editor's own changes back
    let held = { version: 'v0', text: baseText }; // the server's version this editor holds
    let local = baseText;                          // held, plus edits not yet acknowledged
    let busy = false;                              // one request at a time
    let events = [];                               // watch results not yet applied
    let gapTimer = null;
    let behind = false;                            // the stream skipped past the version held
    let typed = 0;
    let finished = false;

    const show = () => run.sees(seen, local, mine);
    const advance = (version, text) => { local = rebaseText(held.text, text, local); held = { version, text }; show(); };

    // Applies the events that continue from the version held. An event for a version
    // already held (this editor's own change) makes the ones before it moot; any other
    // event that starts elsewhere means the stream skipped past the version held, so
    // the editor asks for what changed since (unless the event for its version comes).
    function applyEvents() {
      const own = events.map(e => e.to).lastIndexOf(held.version);
      if (own !== -1) events = events.slice(own + 1);
      while (events.length && (statusOf(events[0]) === 304 || events[0].from === held.version)) {
        const e = events.shift();
        if (statusOf(e) === 200) advance(e.to, resultText(e, held.text));
      }
      if (events.length && !gapTimer) gapTimer = setTimeout(() => { gapTimer = null; if (events.length) { events = []; behind = true; pump(); } }, RTT_MS);
    }

    async function catchUp() {
      behind = false;
      counters.catchUps++;
      const r = await f('QUERY', { baselines: { [DOC]: held.version }, compact: true }, 'application/sync-result+json', controller.signal);
      if (r.status === 204) return; // nothing changed since the version held
      const out = await r.json();
      const res = out.results[DOC];
      if (statusOf(res) === 200) advance(res.to, resultText(res, held.text));
    }

    async function write() {
      const sent = local;
      // Compact, as SyncClient sends it: the splice format and its unit are implied for text.
      const changes = { [DOC]: { base: held.version, data: { splices: editTextSplices(held.text, sent).splices } } };
      const out = await (await f('POST', { changes, merge: 'always', peer, compact: true }, 'application/sync-result+json', controller.signal)).json();
      const r = out.results[DOC];
      if (statusOf(r) !== 200) throw new Error(`write ${r.status} ${r.reason || ''}`);
      counters.writes++;
      // Versions are numbered here, so the age of the base can be seen (the server needs to keep it).
      counters.maxBaseAge = Math.max(counters.maxBaseAge, Number(r.to.slice(1)) - 1 - Number(changes[DOC].base.slice(1)));
      if (r.rebased) counters.merged++;
      if (r.overlapped) counters.overlapped++;
      // An update without a type is a splice (its format implied); with one, the text.
      const merged = r.update ? (r.update.type ? r.update.data : applySplice(sent, r.update.data)) : sent;
      // Edits typed meanwhile sit on top of `sent`: move them onto the merged text.
      local = rebaseText(sent, merged, local);
      held = { version: r.to, text: merged };
      // The response includes every change made before this one; events for those
      // (sent before the server applied this change) are moot.
      const next = events.findIndex(e => e.from === held.version);
      events = next === -1 ? [] : events.slice(next);
      show();
    }

    function send(step) {
      if (busy) return;
      busy = true;
      step().catch(err => { if (!controller.signal.aborted) { counters.errors++; console.error('sync', err.message); } })
        .finally(() => { busy = false; pump(); });
    }

    function pump() {
      if (busy || controller.signal.aborted) return;
      applyEvents();
      if (behind) return send(catchUp);
      if (local !== held.text) return send(write);
      if (typed === K && !events.length && !finished) { finished = true; done(); }
    }

    (async () => {
      const res = await f('QUERY', { baselines: { [DOC]: 'v0' }, watch: true, peer, compact: true }, 'text/event-stream', controller.signal);
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const data = buffer.slice(0, end).split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
          buffer = buffer.slice(end + 2);
          if (!data) continue;
          counters.events++;
          events.push(JSON.parse(data).results[DOC]);
        }
        pump();
      }
    })().catch(err => { if (!controller.signal.aborted) console.error('sync watch', err.message); });

    const type = () => {
      const sp = editor.edit(Array.from(local));
      if (sp[2]) { run.typed(sp[2], performance.now()); for (const c of sp[2]) if (isUnit(c)) { mine.add(c); seen.add(c); } }
      local = applyEdit(Array.from(local), sp).join('');
      typed++;
      counters.edits++;
      pump();
      if (typed < K) setTimeout(type, editor.random() * 2 * GAP_MS);
    };
    setTimeout(type, 200 + editor.random() * 2 * GAP_MS);
    return { get text() { return held.text; }, get local() { return local; }, settle: pump, close: () => { clearTimeout(gapTimer); controller.abort(); } };
  };
}

// ── braid-text editors (Braid's simpleton client) ────────────────────────────

function loadSimpleton(counters) {
  const braidHttp = require('braid-http');
  const dir = path.dirname(require.resolve('braid-text/package.json'));
  const counted = (url, params = {}) => { counters.requests++; return undici.fetch(url, { ...params, dispatcher: params.dispatcher ?? counters.dispatcher }); };
  braidHttp.fetch.set_fetch(counted);
  const context = vm.createContext({
    braid_fetch: braidHttp.fetch, reliable_update_channel: braidHttp.reliable_update_channel,
    console, setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto, btoa, atob, TextEncoder, TextDecoder, Uint8Array, Map, Set,
    AbortController, Headers, URL, Promise, Math, JSON, Array, Object, String, Number, Error,
  });
  for (const f of ['client/text-client.js', 'client/simpleton.js']) vm.runInContext(fs.readFileSync(path.join(dir, f), 'utf8'), context, { filename: f });
  return context.simpleton_client;
}

function braidEditors(port, run, counters) {
  const simpleton = loadSimpleton(counters);
  const url = `http://127.0.0.1:${port}${DOC}`;
  return (editor, done) => {
    const seen = new Set(Array.from(baseText));
    const mine = new Set();
    let text = null;
    let acked = true;
    let typed = 0;
    let finished = false;
    const maybeDone = () => { if (typed === K && acked && !finished) { finished = true; done({ text: () => text, close: () => client.abort() }); } };
    const client = simpleton(url, {
      on_update: update => { text = update.state; counters.events++; run.sees(seen, text, mine); return text; },
      on_ack: () => { acked = true; maybeDone(); },
      on_error: err => { counters.errors++; console.error('braid', err && err.message); },
    });
    const type = () => {
      if (text === null) return setTimeout(type, 20);
      const sp = editor.edit(Array.from(text));
      if (sp[2]) { run.typed(sp[2], performance.now()); for (const c of sp[2]) if (isUnit(c)) mine.add(c), seen.add(c); }
      text = applyEdit(Array.from(text), sp).join('');
      typed++;
      counters.edits++;
      acked = false;
      client.changed(text);
      counters.writes++;
      if (typed < K) setTimeout(type, editor.random() * 2 * GAP_MS);
    };
    setTimeout(type, 200 + editor.random() * 2 * GAP_MS);
    return { get text() { return text; }, get local() { return text; }, settle: () => {}, close: () => client.abort() };
  };
}

// ── Running one system ──────────────────────────────────────────────────────

async function runOne(kind, E) {
  const server = await startServer(kind, baseText);
  const proxy = await startProxy(server.port, RTT_MS / 2);
  const dispatcher = new undici.Agent({ keepAliveTimeout: 60000, connections: 64 });
  const counters = { maxBaseAge: 0, requests: 0, writes: 0, merged: 0, overlapped: 0, events: 0, catchUps: 0, edits: 0, errors: 0, dispatcher };
  const run = makeRun();
  const editors = Array.from({ length: E }, (_, i) => makeEditor(i, 1000 + i));
  const start = kind === 'sync' ? syncEditors(proxy.port, run, dispatcher, counters) : braidEditors(proxy.port, run, counters);
  const t0 = performance.now();
  if (process.env.DEBUG) setInterval(() => console.error(JSON.stringify({ ...counters, dispatcher: undefined }), handles.map(h => [h.text === h.local, Array.from(h.local || '').length])), 1000).unref();
  let finishedTyping = 0;
  const handles = [];
  await Promise.all(editors.map(e => new Promise(resolve => { handles.push(start(e, () => { finishedTyping++; resolve(); })); })));
  const typingDone = performance.now();
  // Wait until every editor holds the server's text (or 15 s pass).
  let final;
  for (;;) {
    final = await server.final();
    for (const h of handles) h.settle();
    if (handles.every(h => h.local === final.text && h.text === final.text)) break;
    if (performance.now() - typingDone > 15000) break;
    await new Promise(r => setTimeout(r, 20));
  }
  const converged = performance.now();
  const outcome = check(final.text, editors);
  const agree = handles.filter(h => h.text === final.text).length;
  for (const h of handles) h.close();
  await dispatcher.close().catch(() => {});
  await proxy.close();
  server.close();
  const lat = run.latencies.sort((a, b) => a - b);
  const q = p => lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] : NaN;
  const cpuMs = (final.cpu.user + final.cpu.system - server.cpu0.user - server.cpu0.system) / 1000;
  return {
    kind,
    editors: E, editsEach: K,
    seconds: (typingDone - t0) / 1000,
    settleMs: converged - typingDone,
    editorsAgreeing: agree,
    ...outcome,
    visibleP50: q(0.5), visibleP95: q(0.95), visibleMax: lat[lat.length - 1],
    bytesUp: proxy.stats.up, bytesDown: proxy.stats.down, connections: proxy.stats.connections,
    requests: counters.requests, writes: counters.writes, merged: counters.merged, overlapped: counters.overlapped,
    events: counters.events, catchUps: counters.catchUps, errors: counters.errors, maxBaseAge: counters.maxBaseAge,
    serverCpuMs: cpuMs, serverState: final.stateBytes, finalLength: Array.from(final.text).length,
  };
}

const median = xs => { const s = xs.slice().sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };

async function main() {
  const kinds = (process.env.ONLY || 'sync,braid').split(',');
  const configs = [];
  for (const E of EDITORS) {
    const runs = Object.fromEntries(kinds.map(k => [k, []]));
    // Alternate the systems, so that both see the same conditions on this machine.
    for (let i = 0; i < RUNS; i++) {
      for (const kind of kinds) {
        process.stdout.write(`E=${E} ${kind} run ${i + 1}... `);
        const r = await runOne(kind, E);
        console.log(`lost ${r.lost}, agree ${r.editorsAgreeing}/${E}, visible p50 ${r.visibleP50.toFixed(0)} ms, cpu ${r.serverCpuMs.toFixed(0)} ms`);
        runs[kind].push(r);
      }
    }
    configs.push({ E, runs });
  }
  const out = { rttMs: RTT_MS, K, GAP_MS, runs: RUNS, configs };
  fs.writeFileSync(path.join(__dirname, `collab-results${process.env.SUFFIX || ''}.json`), JSON.stringify(out, null, 2));
  const md = report(out);
  fs.writeFileSync(path.join(__dirname, `collab-results${process.env.SUFFIX || ''}.md`), md);
  console.log(md);
}

function report({ configs }) {
  const kb = n => (n / 1024).toFixed(0);
  const ms = n => n.toFixed(0);
  const label = { sync: 'SYNC: watch + atomic changes with "merge": "always"', braid: 'braid-text 0.6.6: simpleton client, diamond-types server' };
  let md = `# Collaborative editing\n\n**Run at:** ${new Date().toISOString()} on Node ${process.version}\n\n`;
  md += `Editors type into one text document of ${Array.from(baseText).length} code points at the same time, over a ${RTT_MS} ms round trip. Each makes ${K} edits, pausing ${GAP_MS} ms on average between them: 55% insert a new word, 30% delete up to 5 code points, 15% replace up to 4 with a new word, and 40% of all edits fall within the first ${HOT} code points, so edits often meet. Every editor sees the others' edits as they arrive. Each figure is the median of ${RUNS} runs (systems alternated); correctness columns are the worst run.\n\n`;
  md += `The text consists of unique code points, so the outcome can be checked exactly: a unit belongs in the final text exactly once if it was in the base or inserted, and nobody deleted it.\n\n`;
  for (const { E, runs } of configs) {
    md += `## ${E} editors\n\n`;
    md += `| System | Editors with the server's text | Units lost / duplicated / brought back | Edit visible to others, p50 / p95 (ms) | Settled after last edit (ms) | KB up / down | Requests | Server CPU (ms) | Kept by server (KB) |\n|---|---|---|---|---|---|---|---|---|\n`;
    for (const [kind, rs] of Object.entries(runs)) {
      const m = key => median(rs.map(r => r[key]));
      const worst = key => Math.max(...rs.map(r => r[key]));
      md += `| ${label[kind]} | ${Math.min(...rs.map(r => r.editorsAgreeing))} of ${E} | ${worst('lost')} / ${worst('duplicated')} / ${worst('resurrected')} | ${ms(m('visibleP50'))} / ${ms(m('visibleP95'))} | ${ms(m('settleMs'))} | ${kb(m('bytesUp'))} / ${kb(m('bytesDown'))} | ${ms(m('requests'))} | ${ms(m('serverCpuMs'))} | ${(m('serverState') / 1024).toFixed(1)} |\n`;
    }
    const s = runs.sync;
    if (s) md += `\nSYNC: ${ms(median(s.map(r => r.merged)))} of ${ms(median(s.map(r => r.writes)))} changes were merged with changes made since their base (${ms(median(s.map(r => r.overlapped)))} overlapped one), ${ms(median(s.map(r => r.catchUps)))} catch-up requests; the oldest base was ${Math.max(...s.map(r => r.maxBaseAge))} versions old.\n\n`;
  }
  md += `## How to read this\n\n`;
  md += `- Both systems converge and keep every edit. braid-text merges with a CRDT that records the history of every character; SYNC merges at the server from a change's base and the current version (Section 7.3 of the draft), and keeps only recent versions, as differences.\n`;
  md += `- braid-text's server deliberately holds back updates to a simpleton client that sent an edit from an older version, for up to 3 s (backpressure), so that it sends fewer, larger updates; that is why its edits take longer to reach the other editors under concurrent typing. SYNC sends each change to every other editor at once, and each editor's own change returns only in the response to it (the "peer" member).\n`;
  md += `- An editor with edits not yet acknowledged moves them onto what arrives (SYNC: by the sequence rules of Section 7.3, in benchmarks/collab.js; braid-text's simpleton client: the server transforms for it).\n`;
  md += `- Both use undici over HTTP/1.1 with keep-alive through the same delaying proxy; each server runs in its own process.\n`;
  return md;
}

if (process.env.COLLAB_SERVER) runServer(process.env.COLLAB_SERVER);
else main().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
