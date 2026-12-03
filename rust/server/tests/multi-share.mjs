// RHEA-329: Cross-runtime TS vs Rust parity + bidirectional Schema 20 interop for multi-item shares & maxShareItems.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, PASSWORD } from './fixture.mjs';
import { prepareCurrentTs } from './current-ts.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const baseline = '37ce06ebfab2cd98b81e49ce54fb24ec5daeec68';
const rust = process.env.RUST_SERVER_BIN || resolve(root, 'rust/server/target/debug/dropit-server');
await mkdir(resolve(root, 'rust/server/data'), { recursive: true });
const temp = await mkdtemp(resolve(root, 'rust/server/data/multi-share-'));
const processes = new Set();
let reference, currentTs, Sqlite, sharp, checks = 0;

async function prepareHistoricalSeed() {
  const dir = resolve(temp, 'seed-ref');
  await mkdir(dir);
  const archive = execFileSync('git', ['archive', baseline, '--', 'apps/server', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'], { cwd: root, maxBuffer: 16 << 20 });
  execFileSync('tar', ['-x', '-C', dir], { input: archive });
  execFileSync('pnpm', ['install', '--frozen-lockfile', '--prefer-offline', '--filter', '@dropit/server...'], { cwd: dir, stdio: 'pipe' });
  execFileSync('pnpm', ['--filter', '@dropit/server', 'build'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

async function start(kind, data, extra = {}) {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const child = spawn(kind === 'rust' ? rust : process.execPath, kind === 'rust' ? [] : [resolve(currentTs, 'apps/server/dist/index.js')], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      DATA_DIR: data,
      HOST: '127.0.0.1',
      PORT: String(port),
      APP_ORIGIN: 'http://dropit.test',
      UPDATE_CHECK: '0',
      RATE_GENERAL: '1000',
      RATE_AUTH: '50',
      RATE_UPLOAD: '50',
      RATE_ROOM: '20',
      RATE_INVITE: '50',
      ...extra,
    },
  });
  processes.add(child);
  let output = '';
  child.stdout.on('data', b => { output += b; });
  child.stderr.on('data', b => { output += b; });
  const server = { child, url: `http://127.0.0.1:${port}`, data };
  for (let i = 0; i < 400; i++) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${kind} exited:\n${output}`);
    if (output.includes('dropit listening on port ')) {
      try {
        const r = await fetch(server.url + '/healthz', { signal: AbortSignal.timeout(1000) });
        await r.text();
        if (r.ok) return server;
      } catch { /* startup */ }
    }
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`${kind} readiness failed:\n${output}`);
}

async function stop(server) {
  if (server.child.exitCode === null && server.child.signalCode === null) {
    const end = once(server.child, 'exit');
    server.child.kill('SIGTERM');
    await end;
  }
  processes.delete(server.child);
}

async function req(s, path, { method = 'GET', cookie, json, body, headers = {}, origin = 'http://dropit.test' } = {}) {
  headers = { ...headers };
  if (origin !== null) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  if (json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const r = await fetch(s.url + path, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(15000) });
  const bytes = Buffer.from(await r.arrayBuffer());
  const text = bytes.toString('utf8');
  checks++;
  return {
    status: r.status,
    headers: r.headers,
    bytes,
    body: r.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(text) : text,
  };
}

function expect(r, status, code) {
  assert.equal(r.status, status, JSON.stringify(r.body));
  if (code) assert.equal(r.body?.error?.code, code);
  return r.body;
}

async function login(s, email) {
  const r = await req(s, '/api/auth/password/login', { method: 'POST', json: { email, password: PASSWORD } });
  expect(r, 200);
  return r.headers.get('set-cookie').split(';')[0];
}

async function runFlow(kind, seed, m) {
  const data = resolve(temp, `flow-${kind}`);
  await cp(seed, data, { recursive: true });
  const s = await start(kind, data);
  const transcript = [];
  const names = new Map();
  const bind = (value, label) => { if (value != null && value !== '') names.set(String(value), `<${label}>`); };
  const normalize = (value, key = '') => {
    if (value === null || value === undefined) return value;
    if (typeof value === 'number') return /At$|serverTime/.test(key) ? '<clock>' : value;
    if (typeof value === 'string') {
      if (names.has(value)) return names.get(value);
      for (const [raw, label] of names) if (raw.length >= 6) value = value.replaceAll(raw, label);
      return value;
    }
    if (Array.isArray(value)) return value.map(item => normalize(item));
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, k)]));
  };
  const record = (label, r) => {
    transcript.push([label, r.status, normalize(r.body), r.headers.get('cache-control')]);
    return r.body;
  };
  try {
    const alice = await login(s, 'alice@example.test');
    const bob = await login(s, 'bob@example.test');
    const base = `/api/spaces/${m.aliceSpace}`;

    // 1. maxShareItems exposed on /api/me, /api/spaces/:space, /api/rooms/:room, /api/admin/limits
    const me = expect(await req(s, '/api/me', { cookie: alice }), 200);
    assert.equal(me.maxShareItems, 50);
    const sp = expect(await req(s, base, { cookie: alice }), 200);
    assert.equal(sp.maxShareItems, 50);
    const limits = expect(await req(s, '/api/admin/limits', { cookie: alice }), 200);
    assert.deepEqual(limits.maxShareItems, { value: 50, default: 50, overridden: false, min: 1, max: 500 });

    // 2. Upload mixed items (text + png + binary)
    const t1 = expect(await req(s, `${base}/items/text`, { method: 'POST', cookie: alice, json: { text: 'bundle text' } }), 201).item;
    bind(t1.id, 't1');
    const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'green' } }).png().toBuffer();
    const img = expect(await req(s, `${base}/items/file`, { method: 'POST', cookie: alice, body: png, headers: { 'content-type': 'image/png', 'x-file-name': 'pic.png' } }), 201).item;
    bind(img.id, 'img');
    const bin = expect(await req(s, `${base}/items/file`, { method: 'POST', cookie: alice, body: 'abcdefghij', headers: { 'content-type': 'application/octet-stream', 'x-file-name': 'bytes.bin' } }), 201).item;
    bind(bin.id, 'bin');

    // 3. Admin updates maxShareItems -> 2, enforced immediately
    const patched = expect(await req(s, '/api/admin/limits', { method: 'PATCH', cookie: alice, json: { maxShareItems: 2 } }), 200);
    assert.equal(patched.maxShareItems.value, 2);
    assert.equal(expect(await req(s, '/api/me', { cookie: alice }), 200).maxShareItems, 2);
    record('over-limit', await req(s, `${base}/shares`, { method: 'POST', cookie: alice, json: { itemIds: [t1.id, img.id, bin.id], expiresIn: '1d' } }));
    // Restore to 50
    expect(await req(s, '/api/admin/limits', { method: 'PATCH', cookie: alice, json: { maxShareItems: null } }), 200);

    // 4. Single-item degeneration
    const singleRes = await req(s, `${base}/shares`, { method: 'POST', cookie: alice, json: { itemIds: [bin.id, bin.id], expiresIn: '1d', maxViews: 2 } });
    expect(singleRes, 201);
    bind(singleRes.body.id, 'single-id'); bind(singleRes.body.token, 'single-tok');
    record('single-degenerate', singleRes);

    // 5. Create mixed bundle
    const bundleRes = await req(s, `${base}/shares`, {
      method: 'POST', cookie: alice,
      json: { itemIds: [t1.id, img.id, bin.id], expiresIn: '7d', maxViews: 2, title: '  混合合集  ' },
    });
    expect(bundleRes, 201);
    bind(bundleRes.body.id, 'bundle-id'); bind(bundleRes.body.token, 'bundle-tok');
    record('create-bundle', bundleRes);

    // 6. /d/:bundleToken returns 404 without spending views
    record('direct-on-bundle', await req(s, `/d/${bundleRes.body.token}`));

    // 7. Concurrent visitors A & B
    const openA = await req(s, `/api/s/${bundleRes.body.token}`);
    expect(openA, 200);
    bind(openA.body.access, 'access-a');
    openA.body.items.forEach((it, idx) => bind(it.entryId, `entry-${idx}`));
    record('open-a', openA);

    const openB = await req(s, `/api/s/${bundleRes.body.token}`);
    expect(openB, 200);
    bind(openB.body.access, 'access-b');
    record('open-b', openB);
    record('open-c-exhausted', await req(s, `/api/s/${bundleRes.body.token}`));

    // Sub-resources work for both tickets without spending views
    const imgEntry = openA.body.items[1].entryId;
    const binEntry = openA.body.items[2].entryId;
    const thumbA = await req(s, `/api/s/${bundleRes.body.token}/items/${imgEntry}/thumbnail?access=${openA.body.access}`);
    expect(thumbA, 200); assert.equal(thumbA.headers.get('content-type'), 'image/webp');
    const prevB = await req(s, `/api/s/${bundleRes.body.token}/items/${imgEntry}/preview?access=${openB.body.access}`);
    expect(prevB, 200); assert.equal(prevB.headers.get('content-type'), 'image/webp');
    const rangeA = await req(s, `/api/s/${bundleRes.body.token}/items/${binEntry}/file?access=${openA.body.access}`, { headers: { range: 'bytes=1-4' } });
    expect(rangeA, 206); assert.equal(rangeA.body, 'bcde');
    record('no-access-404', await req(s, `/api/s/${bundleRes.body.token}/items/${binEntry}/file`));

    // 8. Managed shares list + Android non-null itemId
    const managedRes = await req(s, '/api/shares', { cookie: alice });
    expect(managedRes, 200);
    record('managed-shares', managedRes);

    // 9. Partial deletion -> availableCount drops from 3 to 2
    const liveBundle = expect(await req(s, `${base}/shares`, { method: 'POST', cookie: alice, json: { itemIds: [t1.id, bin.id], expiresIn: 'never' } }), 201);
    bind(liveBundle.id, 'live-id'); bind(liveBundle.token, 'live-tok');
    expect(await req(s, `${base}/items/${bin.id}`, { method: 'DELETE', cookie: alice }), 204);
    const partialOpen = await req(s, `/api/s/${liveBundle.token}`);
    expect(partialOpen, 200);
    bind(partialOpen.body.access, 'partial-access');
    partialOpen.body.items.forEach((it, idx) => bind(it.entryId, `pentry-${idx}`));
    record('partial-open', partialOpen);

    // 10. Space-level bundle revoke clears tickets immediately
    expect(await req(s, `${base}/shares/${liveBundle.id}`, { method: 'DELETE', cookie: alice }), 204);
    record('after-revoke-open', await req(s, `/api/s/${liveBundle.token}`));

    // 11. Room bundle + real-time close
    const room = expect(await req(s, '/api/rooms', { method: 'POST', json: { code: 'MShare' } }), 201);
    assert.equal(expect(await req(s, `/api/rooms/${room.token}`), 200).maxShareItems, 50);
    const rt1 = expect(await req(s, `/api/rooms/${room.token}/items/text`, { method: 'POST', json: { text: 'rt1' } }), 201).item;
    const rt2 = expect(await req(s, `/api/rooms/${room.token}/items/text`, { method: 'POST', json: { text: 'rt2' } }), 201).item;
    const rBundle = expect(await req(s, `/api/rooms/${room.token}/shares`, { method: 'POST', json: { itemIds: [rt1.id, rt2.id], expiresIn: '1d' } }), 201);
    assert.equal(expect(await req(s, `/api/s/${rBundle.token}`), 200).availableCount, 2);
    expect(await req(s, `/api/admin/rooms/${room.token.split('.')[0]}/close`, { method: 'POST', cookie: alice }), 204);
    record('closed-room-bundle', await req(s, `/api/s/${rBundle.token}`));

    // 12. Real-time member removal invalidates member bundle immediately
    const inv = expect(await req(s, `${base}/invites`, { method: 'POST', cookie: alice, json: { maxUses: 1, role: 'editor' } }), 201);
    expect(await req(s, `/api/invites/${inv.token}/accept`, { method: 'POST', cookie: bob }), 200);
    const b1 = expect(await req(s, `${base}/items/text`, { method: 'POST', cookie: bob, json: { text: 'b1' } }), 201).item;
    const b2 = expect(await req(s, `${base}/items/text`, { method: 'POST', cookie: bob, json: { text: 'b2' } }), 201).item;
    record('editor-foreign-item', await req(s, `${base}/shares`, { method: 'POST', cookie: bob, json: { itemIds: [b1.id, t1.id], expiresIn: '1d' } }));
    const bobBundle = expect(await req(s, `${base}/shares`, { method: 'POST', cookie: bob, json: { itemIds: [b1.id, b2.id], expiresIn: '1d' } }), 201);
    expect(await req(s, `${base}/members/${m.bob.id}`, { method: 'DELETE', cookie: alice }), 204);
    record('removed-member-bundle', await req(s, `/api/s/${bobBundle.token}`));

    return { transcript, data, alice };
  } finally {
    await stop(s);
  }
}

async function interop(creator, reader, seed, m) {
  const data = resolve(temp, `interop-${creator}-to-${reader}`);
  await cp(seed, data, { recursive: true });
  let s = await start(creator, data);
  try {
    const cookie = await login(s, 'alice@example.test');
    const base = `/api/spaces/${m.aliceSpace}`;
    expect(await req(s, '/api/admin/limits', { method: 'PATCH', cookie, json: { maxShareItems: 7 } }), 200);
    const t = expect(await req(s, `${base}/items/text`, { method: 'POST', cookie, json: { text: 'interop text' } }), 201).item;
    const f = expect(await req(s, `${base}/items/file`, { method: 'POST', cookie, body: 'interop-bytes', headers: { 'content-type': 'text/plain', 'x-file-name': 'io.txt' } }), 201).item;
    const bundle = expect(await req(s, `${base}/shares`, { method: 'POST', cookie, json: { itemIds: [t.id, f.id], expiresIn: '7d', title: '跨端合集' } }), 201);
    const opened = expect(await req(s, `/api/s/${bundle.token}`), 200);
    const fileEntry = opened.items[1].entryId;
    await stop(s);

    s = await start(reader, data);
    assert.equal(expect(await req(s, '/api/me', { cookie }), 200).maxShareItems, 7);
    // Existing share_tickets row survives restart into the other runtime!
    const dl = await req(s, `/api/s/${bundle.token}/items/${fileEntry}/file?access=${opened.access}`);
    expect(dl, 200);
    assert.equal(dl.body, 'interop-bytes');
    // Managed shares & link copy work in the other runtime
    const managed = expect(await req(s, '/api/shares', { cookie }), 200);
    const row = managed.shares.find(x => x.id === bundle.id);
    assert.equal(row.kind, 'bundle');
    assert.equal(row.itemId, '');
    assert.equal(row.sourceName, '跨端合集');
    assert.equal(expect(await req(s, `/api/shares/${bundle.id}/link`, { cookie }), 200).url, bundle.url);
    const db = new Sqlite(resolve(data, 'dropit.sqlite'), { readonly: true });
    try {
      assert.equal(db.pragma('user_version', { simple: true }), 20);
      assert.deepEqual(db.pragma('foreign_key_check'), []);
    } finally {
      db.close();
    }
    console.log(`PASS interop ${creator} -> ${reader}: Schema 20 bundle, share_tickets, and maxShareItems override`);
  } finally {
    await stop(s);
  }
}

try {
  reference = await prepareHistoricalSeed();
  currentTs = await prepareCurrentTs(root, resolve(temp, 'current-ts'));
  const require = createRequire(resolve(currentTs, 'apps/server/package.json'));
  Sqlite = require('better-sqlite3');
  sharp = require('sharp');
  const seed = resolve(temp, 'seed');
  const m = await fixture(seed, { referenceRoot: reference });

  const ts = await runFlow('ts', seed, m);
  const actual = await runFlow('rust', seed, m);
  assert.deepEqual(actual.transcript, ts.transcript);
  console.log(`PASS TS vs Rust transcript parity (${ts.transcript.length} normalized responses)`);

  await interop('ts', 'rust', seed, m);
  await interop('rust', 'ts', seed, m);
  console.log(`PASS RHEA-329 multi-item share & maxShareItems (${checks} real HTTP checks)`);
} finally {
  for (const child of processes) await stop({ child });
  await rm(temp, { recursive: true, force: true });
}
