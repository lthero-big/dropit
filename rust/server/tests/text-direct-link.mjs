// RHEA-508: Cross-runtime TS vs Rust parity + bidirectional interop for text raw direct links (/d/:token).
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
const temp = await mkdtemp(resolve(root, 'rust/server/data/text-direct-'));
const processes = new Set();
let reference, currentTs, Sqlite, checks = 0;

const HEADER_KEYS = [
  'content-type',
  'content-disposition',
  'x-content-type-options',
  'content-security-policy',
  'cache-control',
  'content-length',
  'content-location',
  'x-share-access',
  'x-frame-options',
  'referrer-policy',
  'permissions-policy',
];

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
  const bytes = method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await r.arrayBuffer());
  const text = bytes.toString('utf8');
  checks++;
  return {
    status: r.status,
    headers: r.headers,
    bytes,
    body: method !== 'HEAD' && r.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(text) : text,
  };
}

function sql(data, statement, ...args) {
  const db = new Sqlite(resolve(data, 'dropit.sqlite'));
  try { return db.prepare(statement).run(...args); }
  finally { db.close(); }
}

function lookup(data, statement, ...args) {
  const db = new Sqlite(resolve(data, 'dropit.sqlite'), { readonly: true });
  try { return db.prepare(statement).get(...args); }
  finally { db.close(); }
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

const RAW_PAYLOAD = [
  '<script>alert(1)</script>',
  '<html><body>x</body></html>',
  '<svg onload="alert(1)"></svg>',
  'proxies:\r\n  - name: "香港节点🚀"\r\n    server: example.com',
  '{"ok":true,"msg":"纯文本直链"}',
  'dm1lc3M6Ly9leGFtcGxlCg==',
  '',
].join('\r\n');
const RAW_BYTES = Buffer.from(RAW_PAYLOAD, 'utf8');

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
  const pickHeaders = r => {
    const picked = Object.fromEntries(HEADER_KEYS.map(k => [k, normalize(r.headers.get(k))]));
    // Hono omits Content-Length on HEAD JSON error responses while Axum sets it.
    // Non-JSON responses (text/plain, application/octet-stream) keep strict Content-Length parity.
    if (picked['content-type'] === 'application/json' && picked['content-length'] !== null) {
      picked['content-length'] = null;
    }
    return picked;
  };
  const record = (label, r) => {
    transcript.push([label, r.status, normalize(r.body), pickHeaders(r)]);
    return r.body;
  };
  try {
    const alice = await login(s, 'alice@example.test');
    const bob = await login(s, 'bob@example.test');
    const base = `/api/spaces/${m.aliceSpace}`;

    // 1. Create text item with XSS/YAML/JSON/Base64/CJK/Emoji/CRLF + control file item
    const textItem = expect(await req(s, `${base}/items/text`, { method: 'POST', cookie: alice, json: { text: RAW_PAYLOAD } }), 201).item;
    bind(textItem.id, 'text-item');
    const fileItem = expect(await req(s, `${base}/items/file`, {
      method: 'POST', cookie: alice, body: '0123456789',
      headers: { 'content-type': 'text/plain', 'x-file-name': 'sample.txt' },
    }), 201).item;
    bind(fileItem.id, 'file-item');

    // 2. Single text share creation & managed link recovery return directUrl
    const shareRes = await req(s, `${base}/items/${textItem.id}/shares`, {
      method: 'POST', cookie: alice, json: { expiresIn: '1d', maxViews: 2 },
    });
    expect(shareRes, 201);
    bind(shareRes.body.id, 'share-id');
    bind(shareRes.body.token, 'share-tok');
    assert.equal(shareRes.body.directUrl, `http://dropit.test/d/${shareRes.body.token}`);
    record('create-text-share', shareRes);
    const linkRes = await req(s, `/api/shares/${shareRes.body.id}/link`, { cookie: alice });
    expect(linkRes, 200);
    assert.deepEqual(linkRes.body, { url: shareRes.body.url, directUrl: shareRes.body.directUrl });
    record('recover-text-link', linkRes);

    // 3. /api/s/:token/file on text share returns 404 WITHOUT spending views
    record('file-endpoint-get-404', await req(s, `/api/s/${shareRes.body.token}/file`, { origin: null }));
    record('file-endpoint-head-404', await req(s, `/api/s/${shareRes.body.token}/file`, { method: 'HEAD', origin: null }));
    record('file-endpoint-wrong-access-404', await req(s, `/api/s/${shareRes.body.token}/file?access=wrong`, { origin: null }));
    assert.equal(lookup(data, 'SELECT views FROM shares WHERE id=?', shareRes.body.id).views, 0);

    // 4. GET /d/:token spends 1 view, emits X-Share-Access & Content-Location, exact raw UTF-8 bytes
    const get1 = await req(s, `/d/${shareRes.body.token}`, { origin: null });
    expect(get1, 200);
    const access1 = get1.headers.get('x-share-access');
    assert.ok(access1);
    bind(access1, 'access-1');
    assert.equal(get1.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(get1.headers.get('content-disposition'), 'inline');
    assert.equal(get1.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(get1.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(get1.headers.get('cache-control'), 'no-store');
    assert.equal(get1.headers.get('content-length'), String(RAW_BYTES.byteLength));
    assert.equal(get1.headers.get('content-location'), `/d/${shareRes.body.token}?access=${access1}`);
    assert.equal(Buffer.compare(get1.bytes, RAW_BYTES), 0);
    assert.equal(lookup(data, 'SELECT views FROM shares WHERE id=?', shareRes.body.id).views, 1);
    record('direct-text-get-1', get1);

    // 5. Reusing ?access= via GET and HEAD does NOT spend views or emit ticket headers
    const getReused = await req(s, `/d/${shareRes.body.token}?access=${access1}`, { origin: null });
    expect(getReused, 200);
    assert.equal(Buffer.compare(getReused.bytes, RAW_BYTES), 0);
    assert.equal(getReused.headers.get('x-share-access'), null);
    assert.equal(getReused.headers.get('content-location'), null);
    assert.equal(lookup(data, 'SELECT views FROM shares WHERE id=?', shareRes.body.id).views, 1);
    record('direct-text-get-reused', getReused);

    const headReused = await req(s, `/d/${shareRes.body.token}?access=${access1}`, { method: 'HEAD', origin: null });
    expect(headReused, 200);
    assert.equal(headReused.bytes.byteLength, 0);
    assert.equal(headReused.headers.get('content-length'), String(RAW_BYTES.byteLength));
    assert.equal(headReused.headers.get('x-share-access'), null);
    assert.equal(headReused.headers.get('content-location'), null);
    assert.equal(lookup(data, 'SELECT views FROM shares WHERE id=?', shareRes.body.id).views, 1);
    record('direct-text-head-reused', headReused);

    // /api/s/:token/file with valid ticket still returns 404 without spending views
    record('file-endpoint-valid-access-404', await req(s, `/api/s/${shareRes.body.token}/file?access=${access1}`, { origin: null }));
    assert.equal(lookup(data, 'SELECT views FROM shares WHERE id=?', shareRes.body.id).views, 1);

    // 6. HEAD /d/:token without ?access= spends 1 view (reaching maxViews=2) with empty body
    const headOpen = await req(s, `/d/${shareRes.body.token}`, { method: 'HEAD', origin: null });
    expect(headOpen, 200);
    const access2 = headOpen.headers.get('x-share-access');
    assert.ok(access2);
    bind(access2, 'access-2');
    assert.equal(headOpen.bytes.byteLength, 0);
    assert.equal(headOpen.headers.get('content-length'), String(RAW_BYTES.byteLength));
    assert.equal(headOpen.headers.get('content-location'), `/d/${shareRes.body.token}?access=${access2}`);
    assert.equal(lookup(data, 'SELECT views FROM shares WHERE id=?', shareRes.body.id).views, 2);
    record('direct-text-head-2', headOpen);

    // 7. Exhausted maxViews: no-access & wrong-access -> 404; valid ticket still 200 until expired
    record('direct-text-exhausted-get', await req(s, `/d/${shareRes.body.token}`, { origin: null }));
    record('direct-text-exhausted-head', await req(s, `/d/${shareRes.body.token}`, { method: 'HEAD', origin: null }));
    record('direct-text-exhausted-wrong', await req(s, `/d/${shareRes.body.token}?access=wrong`, { origin: null }));
    record('direct-text-exhausted-valid', await req(s, `/d/${shareRes.body.token}?access=${access2}`, { origin: null }));
    sql(data, 'UPDATE shares SET downloadTicketExpiresAt=1 WHERE id=?', shareRes.body.id);
    record('direct-text-ticket-expired', await req(s, `/d/${shareRes.body.token}?access=${access2}`, { origin: null }));

    // 8. Share page /api/s/:token (maxViews=1) -> /d/:token?access= works without extra view cost
    const once = expect(await req(s, `${base}/items/${textItem.id}/shares`, {
      method: 'POST', cookie: alice, json: { expiresIn: '1h', maxViews: 1 },
    }), 201);
    bind(once.id, 'once-id');
    bind(once.token, 'once-tok');
    const openedPage = expect(await req(s, `/api/s/${once.token}`, { origin: null }), 200);
    bind(openedPage.access, 'once-access');
    assert.equal(openedPage.views, 1);
    const rawFromPage = await req(s, `/d/${once.token}?access=${openedPage.access}`, { origin: null });
    expect(rawFromPage, 200);
    assert.equal(Buffer.compare(rawFromPage.bytes, RAW_BYTES), 0);
    record('direct-from-share-page', rawFromPage);
    record('direct-once-exhausted', await req(s, `/d/${once.token}`, { origin: null }));

    // 9. Single-text degeneration via /shares returns directUrl; bundle does NOT
    const singleDeg = await req(s, `${base}/shares`, {
      method: 'POST', cookie: alice, json: { itemIds: [textItem.id], expiresIn: '1d', maxViews: 2 },
    });
    expect(singleDeg, 201);
    bind(singleDeg.body.id, 'deg-id');
    bind(singleDeg.body.token, 'deg-tok');
    assert.equal(singleDeg.body.directUrl, `http://dropit.test/d/${singleDeg.body.token}`);
    record('single-text-degenerate', singleDeg);
    const degDirect = await req(s, `/d/${singleDeg.body.token}`, { origin: null });
    expect(degDirect, 200);
    assert.equal(Buffer.compare(degDirect.bytes, RAW_BYTES), 0);

    const bundleRes = await req(s, `${base}/shares`, {
      method: 'POST', cookie: alice, json: { itemIds: [textItem.id, fileItem.id], expiresIn: '1d', maxViews: 1 },
    });
    expect(bundleRes, 201);
    bind(bundleRes.body.id, 'bundle-id');
    bind(bundleRes.body.token, 'bundle-tok');
    assert.equal('directUrl' in bundleRes.body, false);
    record('bundle-direct-404', await req(s, `/d/${bundleRes.body.token}`, { origin: null }));
    assert.equal(lookup(data, 'SELECT views FROM shares WHERE id=?', bundleRes.body.id).views, 0);

    // 10. File direct link regression check (attachment, Content-Location=/api/s/.../file, Range 206)
    const fileShare = expect(await req(s, `${base}/items/${fileItem.id}/shares`, {
      method: 'POST', cookie: alice, json: { expiresIn: '1d', maxViews: 1 },
    }), 201);
    bind(fileShare.id, 'fshare-id');
    bind(fileShare.token, 'fshare-tok');
    const fileDirect = await req(s, `/d/${fileShare.token}`, { origin: null, headers: { range: 'bytes=1-4' } });
    expect(fileDirect, 206);
    const fAccess = fileDirect.headers.get('x-share-access');
    assert.ok(fAccess);
    bind(fAccess, 'f-access');
    assert.equal(fileDirect.body, '1234');
    assert.equal(fileDirect.headers.get('content-type'), 'application/octet-stream');
    assert.equal(fileDirect.headers.get('content-location'), `/api/s/${fileShare.token}/file?access=${fAccess}`);
    assert.match(fileDirect.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    record('file-direct-regression', fileDirect);

    // 11. Temporary room text share + room close invalidates /d/:token
    const room = expect(await req(s, '/api/rooms', { method: 'POST', json: { code: 'TxtRaw' } }), 201);
    const rText = expect(await req(s, `/api/rooms/${room.token}/items/text`, {
      method: 'POST', json: { text: '  room raw\nline2  ' },
    }), 201).item;
    const rShare = expect(await req(s, `/api/rooms/${room.token}/items/${rText.id}/shares`, {
      method: 'POST', json: { expiresIn: '1d' },
    }), 201);
    assert.equal(rShare.directUrl, `http://dropit.test/d/${rShare.token}`);
    const rDirect = await req(s, `/d/${rShare.token}`, { origin: null });
    expect(rDirect, 200);
    assert.equal(rDirect.body, '  room raw\nline2  ');
    expect(await req(s, `/api/admin/rooms/${room.token.split('.')[0]}/close`, { method: 'POST', cookie: alice }), 204);
    record('closed-room-text-direct', await req(s, `/d/${rShare.token}`, { origin: null }));

    // 12. Revocation, expiry, deleted source, and removed member invalidate /d/:token
    const revShare = expect(await req(s, `${base}/items/${textItem.id}/shares`, {
      method: 'POST', cookie: alice, json: { expiresIn: 'never' },
    }), 201);
    const revOpen = await req(s, `/d/${revShare.token}`, { origin: null });
    expect(revOpen, 200);
    const revAccess = revOpen.headers.get('x-share-access');
    expect(await req(s, `${base}/shares/${revShare.id}`, { method: 'DELETE', cookie: alice }), 204);
    record('revoked-text-direct', await req(s, `/d/${revShare.token}?access=${revAccess}`, { origin: null }));

    const expShare = expect(await req(s, `${base}/items/${textItem.id}/shares`, {
      method: 'POST', cookie: alice, json: { expiresIn: '1h' },
    }), 201);
    sql(data, 'UPDATE shares SET expiresAt=1 WHERE id=?', expShare.id);
    record('expired-text-direct', await req(s, `/d/${expShare.token}`, { origin: null }));

    const inv = expect(await req(s, `${base}/invites`, { method: 'POST', cookie: alice, json: { maxUses: 1, role: 'editor' } }), 201);
    expect(await req(s, `/api/invites/${inv.token}/accept`, { method: 'POST', cookie: bob }), 200);
    const bobText = expect(await req(s, `${base}/items/text`, { method: 'POST', cookie: bob, json: { text: 'bob raw' } }), 201).item;
    const bobShare = expect(await req(s, `${base}/items/${bobText.id}/shares`, { method: 'POST', cookie: bob, json: { expiresIn: '1d' } }), 201);
    expect(await req(s, `/d/${bobShare.token}`, { origin: null }), 200);
    expect(await req(s, `${base}/members/${m.bob.id}`, { method: 'DELETE', cookie: alice }), 204);
    record('removed-member-text-direct', await req(s, `/d/${bobShare.token}`, { origin: null }));

    const delShare = expect(await req(s, `${base}/items/${textItem.id}/shares`, {
      method: 'POST', cookie: alice, json: { expiresIn: 'never' },
    }), 201);
    expect(await req(s, `${base}/items/${textItem.id}`, { method: 'DELETE', cookie: alice }), 204);
    record('deleted-source-text-direct', await req(s, `/d/${delShare.token}`, { origin: null }));

    return { transcript };
  } finally {
    await stop(s);
  }
}

async function rateCase(kind, seed, m) {
  const data = resolve(temp, `rate-${kind}`);
  await cp(seed, data, { recursive: true });
  const s = await start(kind, data, { RATE_AUTH: '2' });
  try {
    const alice = await login(s, 'alice@example.test');
    const base = `/api/spaces/${m.aliceSpace}`;
    const item = expect(await req(s, `${base}/items/text`, { method: 'POST', cookie: alice, json: { text: 'rate limited' } }), 201).item;
    const share = expect(await req(s, `${base}/items/${item.id}/shares`, { method: 'POST', cookie: alice, json: { expiresIn: '1d' } }), 201);
    expect(await req(s, `/d/${share.token}`, { origin: null }), 200);
    expect(await req(s, `/d/${share.token}`, { origin: null }), 200);
    const limited = await req(s, `/d/${share.token}`, { origin: null });
    expect(limited, 429, 'RATE_LIMITED');
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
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
    const item = expect(await req(s, `${base}/items/text`, { method: 'POST', cookie, json: { text: RAW_PAYLOAD } }), 201).item;
    const share = expect(await req(s, `${base}/items/${item.id}/shares`, { method: 'POST', cookie, json: { expiresIn: '7d', maxViews: 1 } }), 201);
    assert.equal(share.directUrl, `http://dropit.test/d/${share.token}`);
    const opened = expect(await req(s, `/api/s/${share.token}`, { origin: null }), 200);
    await stop(s);

    s = await start(reader, data);
    // Ticket issued by creator survives switch to reader and unlocks /d/:token without spending extra view
    const raw = await req(s, `/d/${share.token}?access=${opened.access}`, { origin: null });
    expect(raw, 200);
    assert.equal(raw.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(raw.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(Buffer.compare(raw.bytes, RAW_BYTES), 0);
    const rawHead = await req(s, `/d/${share.token}?access=${opened.access}`, { method: 'HEAD', origin: null });
    expect(rawHead, 200);
    assert.equal(rawHead.bytes.byteLength, 0);
    assert.equal(rawHead.headers.get('content-length'), String(RAW_BYTES.byteLength));
    // /api/s/:token/file stays 404 on text shares across runtimes
    expect(await req(s, `/api/s/${share.token}/file?access=${opened.access}`, { origin: null }), 404, 'NOT_FOUND');
    // Exhausted share cannot be reopened without ticket
    expect(await req(s, `/d/${share.token}`, { origin: null }), 404, 'NOT_FOUND');

    // Fresh share created in creator can be recovered & fetched in reader
    await stop(s);
    s = await start(creator, data);
    const share2 = expect(await req(s, `${base}/items/${item.id}/shares`, { method: 'POST', cookie, json: { expiresIn: '7d' } }), 201);
    await stop(s);
    s = await start(reader, data);
    const link2 = expect(await req(s, `/api/shares/${share2.id}/link`, { cookie }), 200);
    assert.deepEqual(link2, { url: share2.url, directUrl: share2.directUrl });
    const raw2 = await req(s, `/d/${share2.token}`, { origin: null });
    expect(raw2, 200);
    assert.equal(Buffer.compare(raw2.bytes, RAW_BYTES), 0);
    console.log(`PASS interop ${creator} -> ${reader}: text directUrl, /d/:token GET/HEAD, ticket reuse & /file 404`);
  } finally {
    await stop(s);
  }
}

try {
  reference = await prepareHistoricalSeed();
  currentTs = await prepareCurrentTs(root, resolve(temp, 'current-ts'));
  const require = createRequire(resolve(currentTs, 'apps/server/package.json'));
  Sqlite = require('better-sqlite3');
  const seed = resolve(temp, 'seed');
  const m = await fixture(seed, { referenceRoot: reference });

  const ts = await runFlow('ts', seed, m);
  const actual = await runFlow('rust', seed, m);
  assert.deepEqual(actual.transcript, ts.transcript);
  console.log(`PASS TS vs Rust text direct link parity (${ts.transcript.length} normalized responses + full header sets)`);

  await rateCase('ts', seed, m);
  await rateCase('rust', seed, m);
  console.log('PASS TS & Rust /d/:token text rate limiting');

  await interop('ts', 'rust', seed, m);
  await interop('rust', 'ts', seed, m);
  console.log(`PASS RHEA-508 text direct link parity & interop (${checks} real HTTP checks)`);
} finally {
  for (const child of processes) await stop({ child });
  await rm(temp, { recursive: true, force: true });
}
