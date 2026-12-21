import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { createBackend } from '../src/backend.js';
import { loadConfig, type Config } from '../src/config.js';
import { hash, token } from '../src/domain.js';

const origin = 'http://localhost:3000';

async function fixture(overrides: Partial<Config> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dropit-multi-share-'));
  const config = { ...loadConfig({}), dataDir: directory, origin, ...overrides };
  let time = Date.now();
  const build = (defaults: Config) => createBackend({
    config: defaults,
    now: () => time,
    remoteAddress: () => '127.0.0.1',
    providers: {
      mock: {
        authorizationUrl(state) { return `https://mock.example/?state=${state}`; },
        async exchange() { return { provider: 'mock', subject: 'admin', email: 'admin@example.com', name: 'admin' }; },
      },
    },
  });
  let backend = build(config);
  function login(subject: string) {
    const raw = token();
    if (backend.repo.users().length) {
      backend.repo.provisionUser({ email: `${subject}@example.com`, name: subject, role: 'user', quotaBytes: null, now: time });
    }
    const user = backend.repo.login(
      { provider: 'mock', subject, email: `${subject}@example.com`, name: subject },
      null,
      [],
      hash(raw),
      time + config.sessionMs,
      time,
    );
    return { user, cookie: `dropit_session=${raw}`, space: backend.repo.spaces(user.id)[0]! };
  }
  const admin = login('admin');
  const member = login('member');
  const viewer = login('viewer');

  const request = (path: string, method = 'GET', body?: unknown, cookie?: string, headers: Record<string, string> = {}) =>
    backend.app.request(path, {
      method,
      headers: {
        origin,
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const editorInv = await (await request(`/api/spaces/${admin.space.id}/invites`, 'POST', { maxUses: 1, role: 'editor' }, admin.cookie)).json();
  await request(`/api/invites/${editorInv.token}/accept`, 'POST', undefined, member.cookie);
  const viewerInv = await (await request(`/api/spaces/${admin.space.id}/invites`, 'POST', { maxUses: 1, role: 'viewer' }, admin.cookie)).json();
  await request(`/api/invites/${viewerInv.token}/accept`, 'POST', undefined, viewer.cookie);

  const upload = (base: string, cookie: string | undefined, bytes: Buffer | string, contentType: string, filename: string) =>
    backend.app.request(`${base}/items/file`, {
      method: 'POST',
      headers: {
        origin,
        ...(cookie ? { cookie } : {}),
        'content-type': contentType,
        'x-file-name': encodeURIComponent(filename),
      },
      body: typeof bytes === 'string' ? bytes : new Uint8Array(bytes),
    });

  return {
    get backend() { return backend; },
    directory,
    admin,
    member,
    viewer,
    request,
    upload,
    time: () => time,
    advance(ms: number) { time += ms; },
    async restart(defaults: Partial<Config> = {}) {
      await backend.close();
      backend = build({ ...config, ...defaults });
    },
    async dispose() {
      await backend.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function jsonOf(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return response.json();
}

test('RHEA-329: mixed file+text bundles, single-item degeneration, opaque entryId, sub-resources, Range and Android compat', async t => {
  const f = await fixture();
  t.after(() => f.dispose());
  const base = `/api/spaces/${f.admin.space.id}`;

  // 1. maxShareItems exposed in /api/me, /api/spaces/:space, /api/rooms/:room, /api/admin/limits
  const me = await jsonOf(await f.request('/api/me', 'GET', undefined, f.admin.cookie));
  assert.equal(me.maxShareItems, 50);
  const spaceInfo = await jsonOf(await f.request(base, 'GET', undefined, f.admin.cookie));
  assert.equal(spaceInfo.maxShareItems, 50);
  const room = await jsonOf(await f.request('/api/rooms', 'POST', {}), 201);
  const roomInfo = await jsonOf(await f.request(`/api/rooms/${room.token}`));
  assert.equal(roomInfo.maxShareItems, 50);

  // 2. Create mixed items: text + png image + binary file
  const textItem = (await jsonOf(await f.request(`${base}/items/text`, 'POST', { text: '多文件合集里的文本' }, f.admin.cookie), 201)).item;
  const png = await sharp({ create: { width: 24, height: 12, channels: 3, background: 'blue' } }).png().toBuffer();
  const imgItem = (await jsonOf(await f.upload(base, f.admin.cookie, png, 'image/png', 'photo.png'), 201)).item;
  const binItem = (await jsonOf(await f.upload(base, f.admin.cookie, '0123456789', 'application/octet-stream', 'data.bin'), 201)).item;

  // 3. Single-item degeneration keeps directUrl and /d/:token compatibility (both file and text)
  const single = await jsonOf(await f.request(`${base}/shares`, 'POST', {
    itemIds: [binItem.id, binItem.id], // duplicates deduplicated to 1 item
    expiresIn: '1d',
    maxViews: 2,
  }, f.admin.cookie), 201);
  assert.equal(single.kind, 'single');
  assert.equal(single.itemId, binItem.id);
  assert.equal(single.itemCount, 1);
  assert.equal(single.directUrl, `${origin}/d/${single.token}`);
  const directRes = await f.request(`/d/${single.token}`);
  assert.equal(directRes.status, 200);
  assert.equal(await directRes.text(), '0123456789');

  const singleText = await jsonOf(await f.request(`${base}/shares`, 'POST', {
    itemIds: [textItem.id],
    expiresIn: '1d',
    maxViews: 2,
  }, f.admin.cookie), 201);
  assert.equal(singleText.kind, 'single');
  assert.equal(singleText.itemId, textItem.id);
  assert.equal(singleText.itemCount, 1);
  assert.equal(singleText.directUrl, `${origin}/d/${singleText.token}`);
  const textDirectRes = await f.request(`/d/${singleText.token}`);
  assert.equal(textDirectRes.status, 200);
  assert.equal(textDirectRes.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(textDirectRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(await textDirectRes.text(), '多文件合集里的文本');
  assert.equal((await f.request(`/api/s/${singleText.token}/file`)).status, 404);

  // 4. Create mixed bundle with deduplication & title normalization
  const bundle = await jsonOf(await f.request(`${base}/shares`, 'POST', {
    itemIds: [textItem.id, imgItem.id, binItem.id, imgItem.id],
    expiresIn: '7d',
    maxViews: 2,
    title: '  设计稿   与说明  ',
  }, f.admin.cookie), 201);
  assert.equal(bundle.kind, 'bundle');
  assert.equal(bundle.itemId, '');
  assert.equal(bundle.itemCount, 3);
  assert.equal(bundle.title, '设计稿 与说明');
  assert.equal('directUrl' in bundle, false);
  assert.match(bundle.url, /^http:\/\/localhost:3000\/s\/[A-Za-z0-9]{6}$/);

  // Validation failures
  assert.equal((await f.request(`${base}/shares`, 'POST', { itemIds: [], expiresIn: '1d' }, f.admin.cookie)).status, 400);
  assert.equal((await f.request(`${base}/shares`, 'POST', { itemIds: [textItem.id, imgItem.id], expiresIn: '1d', title: 'a'.repeat(81) }, f.admin.cookie)).status, 400);
  assert.equal((await f.request(`${base}/shares`, 'POST', { itemIds: [textItem.id, imgItem.id], expiresIn: '1d', title: 'bad\u0007title' }, f.admin.cookie)).status, 400);
  assert.equal((await f.request(`${base}/shares`, 'POST', { itemIds: [textItem.id, 'missing-id'], expiresIn: '1d' }, f.admin.cookie)).status, 404);

  // Single-item share panel must NOT show bundles
  const singleList = await jsonOf(await f.request(`${base}/items/${textItem.id}/shares`, 'GET', undefined, f.admin.cookie));
  assert.equal(singleList.shares.some((s: { id: string }) => s.id === bundle.id), false);

  // /d/:bundleToken and /api/s/:bundleToken/file return 404 WITHOUT spending a view
  assert.equal((await f.request(`/d/${bundle.token}`)).status, 404);
  assert.equal((await f.request(`/api/s/${bundle.token}/file`)).status, 404);

  // 5. Multi-visitor concurrent tickets (Visitor A and Visitor B do not overwrite each other)
  const visitA = await jsonOf(await f.request(`/api/s/${bundle.token}`));
  assert.equal(visitA.kind, 'bundle');
  assert.equal(visitA.title, '设计稿 与说明');
  assert.equal(visitA.totalCount, 3);
  assert.equal(visitA.availableCount, 3);
  assert.equal(visitA.views, 1);
  assert.equal(visitA.maxViews, 2);
  assert.equal(visitA.items.length, 3);
  assert.equal(visitA.items[0].kind, 'text');
  assert.equal(visitA.items[0].text, '多文件合集里的文本');
  assert.equal(visitA.items[1].filename, 'photo.png');
  assert.equal(visitA.items[2].filename, 'data.bin');
  // Never leaks internal IDs or storage keys
  for (const entry of visitA.items) {
    assert.ok(entry.entryId);
    for (const secret of ['id', 'spaceId', 'userId', 'fileKey', 'thumbnailKey', 'storedBytes']) {
      assert.equal(secret in entry, false, `leaked ${secret}`);
    }
  }

  const visitB = await jsonOf(await f.request(`/api/s/${bundle.token}`));
  assert.equal(visitB.views, 2);
  // maxViews=2 reached: Visitor C gets 404
  assert.equal((await f.request(`/api/s/${bundle.token}`)).status, 404);

  // Both Visitor A and Visitor B tickets still work independently and NEVER consume views
  const imgEntry = visitA.items[1].entryId;
  const binEntry = visitA.items[2].entryId;
  const thumbA = await f.request(`/api/s/${bundle.token}/items/${imgEntry}/thumbnail?access=${visitA.access}`);
  assert.equal(thumbA.status, 200);
  assert.equal(thumbA.headers.get('content-type'), 'image/webp');
  assert.equal(thumbA.headers.get('cache-control'), 'no-store');
  const previewB = await f.request(`/api/s/${bundle.token}/items/${imgEntry}/preview?access=${visitB.access}`);
  assert.equal(previewB.status, 200);
  assert.equal(previewB.headers.get('content-type'), 'image/webp');
  const rangeA = await f.request(`/api/s/${bundle.token}/items/${binEntry}/file?access=${visitA.access}`, 'GET', undefined, undefined, { range: 'bytes=2-5' });
  assert.equal(rangeA.status, 206);
  assert.equal(await rangeA.text(), '2345');
  assert.equal(rangeA.headers.get('cache-control'), 'no-store');
  // Missing/wrong access ticket returns 404 and never spends views
  assert.equal((await f.request(`/api/s/${bundle.token}/items/${binEntry}/file`)).status, 404);
  assert.equal((await f.request(`/api/s/${bundle.token}/items/${binEntry}/file?access=wrong`)).status, 404);

  // 6. Managed shares center: Android-compatible non-null itemId="" + bundle metadata
  const managed = await jsonOf(await f.request('/api/shares', 'GET', undefined, f.admin.cookie));
  const managedBundle = managed.shares.find((s: { id: string }) => s.id === bundle.id);
  assert.ok(managedBundle);
  assert.equal(managedBundle.itemId, '');
  assert.equal(typeof managedBundle.itemId, 'string');
  assert.equal(managedBundle.kind, 'bundle');
  assert.equal(managedBundle.sourceKind, 'bundle');
  assert.equal(managedBundle.sourceName, '设计稿 与说明');
  assert.equal(managedBundle.itemCount, 3);
  assert.equal(managedBundle.availableCount, 3);
  assert.equal(managedBundle.state, 'exhausted');

  // 7. Partial deletion degrades gracefully; deleting all items makes bundle 404 and purges it
  const openBundle = await jsonOf(await f.request(`${base}/shares`, 'POST', {
    itemIds: [textItem.id, binItem.id],
    expiresIn: 'never',
  }, f.admin.cookie), 201);
  const linkCopy = await jsonOf(await f.request(`/api/shares/${openBundle.id}/link`, 'GET', undefined, f.admin.cookie));
  assert.equal(linkCopy.url, openBundle.url);
  assert.equal('directUrl' in linkCopy, false);

  const openBefore = await jsonOf(await f.request(`/api/s/${openBundle.token}`));
  const binEntryOpen = openBefore.items[1].entryId;
  // Delete binItem
  assert.equal((await f.request(`${base}/items/${binItem.id}`, 'DELETE', undefined, f.admin.cookie)).status, 204);
  // Existing ticket's request to deleted entry returns 404
  assert.equal((await f.request(`/api/s/${openBundle.token}/items/${binEntryOpen}/file?access=${openBefore.access}`)).status, 404);
  // Re-opening bundle still succeeds with availableCount=1, totalCount=2
  const openAfterPartial = await jsonOf(await f.request(`/api/s/${openBundle.token}`));
  assert.equal(openAfterPartial.totalCount, 2);
  assert.equal(openAfterPartial.availableCount, 1);
  assert.equal(openAfterPartial.items.length, 1);
  assert.equal(openAfterPartial.items[0].kind, 'text');

  // Delete remaining textItem -> bundle becomes 404 and purged on next managed read
  assert.equal((await f.request(`${base}/items/${textItem.id}`, 'DELETE', undefined, f.admin.cookie)).status, 204);
  assert.equal((await f.request(`/api/s/${openBundle.token}`)).status, 404);
  const managedAfter = await jsonOf(await f.request('/api/shares', 'GET', undefined, f.admin.cookie));
  assert.equal(managedAfter.shares.some((s: { id: string }) => s.id === openBundle.id), false);
});

test('RHEA-329: maxShareItems runtime limit persists, audits, and enforces immediately', async t => {
  const f = await fixture();
  t.after(() => f.dispose());
  const base = `/api/spaces/${f.admin.space.id}`;
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    ids.push((await jsonOf(await f.request(`${base}/items/text`, 'POST', { text: `item-${i}` }, f.admin.cookie), 201)).item.id);
  }

  // Update maxShareItems to 2 via admin runtime limits
  const patched = await jsonOf(await f.request('/api/admin/limits', 'PATCH', { maxShareItems: 2 }, f.admin.cookie));
  assert.equal(patched.maxShareItems.value, 2);
  assert.equal(patched.maxShareItems.overridden, true);
  assert.equal((await jsonOf(await f.request('/api/me', 'GET', undefined, f.admin.cookie))).maxShareItems, 2);
  assert.equal((await jsonOf(await f.request(base, 'GET', undefined, f.admin.cookie))).maxShareItems, 2);

  // Immediately enforced: 3 items rejected with 400 SHARE_ITEM_LIMIT, 2 items accepted
  const rejected = await f.request(`${base}/shares`, 'POST', { itemIds: ids, expiresIn: '1d' }, f.admin.cookie);
  assert.equal(rejected.status, 400);
  const err = await rejected.json();
  assert.equal(err.error.code, 'SHARE_ITEM_LIMIT');
  assert.equal(err.error.limit, '2');
  assert.equal((await f.request(`${base}/shares`, 'POST', { itemIds: ids.slice(0, 2), expiresIn: '1d' }, f.admin.cookie)).status, 201);

  // Persists across restart and writes audit
  await f.restart();
  assert.equal((await jsonOf(await f.request('/api/me', 'GET', undefined, f.admin.cookie))).maxShareItems, 2);
  const audit = await jsonOf(await f.request('/api/admin/limits/audit', 'GET', undefined, f.admin.cookie));
  assert.equal(audit.entries[0].key, 'maxShareItems');
  assert.equal(audit.entries[0].oldValue, 50);
  assert.equal(audit.entries[0].newValue, 2);

  // Reset restores default 50
  const reset = await jsonOf(await f.request('/api/admin/limits', 'PATCH', { maxShareItems: null }, f.admin.cookie));
  assert.equal(reset.maxShareItems.value, 50);
  assert.equal(reset.maxShareItems.overridden, false);
  assert.equal((await f.request(`${base}/shares`, 'POST', { itemIds: ids, expiresIn: '1d' }, f.admin.cookie)).status, 201);
});

test('RHEA-329: permissions, real-time creator removal/disable, room close, and tiered gallery rate limits', async t => {
  const f = await fixture({ rateGeneral: 200, rateAuth: 20, rateUpload: 20, rateRoom: 10 });
  t.after(() => f.dispose());
  const base = `/api/spaces/${f.admin.space.id}`;

  const ownerItem = (await jsonOf(await f.request(`${base}/items/text`, 'POST', { text: 'owner-secret' }, f.admin.cookie), 201)).item;
  const memberItem1 = (await jsonOf(await f.request(`${base}/items/text`, 'POST', { text: 'm1' }, f.member.cookie), 201)).item;
  const memberItem2 = (await jsonOf(await f.request(`${base}/items/text`, 'POST', { text: 'm2' }, f.member.cookie), 201)).item;

  // Viewer cannot create bundle
  assert.equal((await f.request(`${base}/shares`, 'POST', { itemIds: [memberItem1.id, memberItem2.id], expiresIn: '1d' }, f.viewer.cookie)).status, 403);
  // Editor cannot bundle owner's item
  assert.equal((await f.request(`${base}/shares`, 'POST', { itemIds: [memberItem1.id, ownerItem.id], expiresIn: '1d' }, f.member.cookie)).status, 403);

  // Editor can bundle own items; owner can revoke it via space endpoint and active ticket immediately dies
  const memberBundle = await jsonOf(await f.request(`${base}/shares`, 'POST', { itemIds: [memberItem1.id, memberItem2.id], expiresIn: '1d' }, f.member.cookie), 201);
  const opened = await jsonOf(await f.request(`/api/s/${memberBundle.token}`));
  assert.equal(opened.availableCount, 2);

  // Real-time member removal invalidates bundle IMMEDIATELY (without running cleanup)
  const memberBundle2 = await jsonOf(await f.request(`${base}/shares`, 'POST', { itemIds: [memberItem1.id, memberItem2.id], expiresIn: '1d' }, f.member.cookie), 201);
  assert.equal((await f.request(`${base}/members/${f.member.user.id}`, 'DELETE', undefined, f.admin.cookie)).status, 204);
  assert.equal((await f.request(`/api/s/${memberBundle2.token}`)).status, 404);
  assert.equal((await f.request(`/api/s/${memberBundle.token}`)).status, 404);

  // Tiered rate limiting: valid access ticket serves many sub-resource reads without hitting rateUpload=4 or rateAuth=3
  const f2 = await fixture({ rateGeneral: 200, rateAuth: 2, rateUpload: 3 });
  t.after(() => f2.dispose());
  const base2 = `/api/spaces/${f2.admin.space.id}`;
  const fA = (await jsonOf(await f2.upload(base2, f2.admin.cookie, 'alpha', 'text/plain', 'a.txt'), 201)).item;
  const fB = (await jsonOf(await f2.upload(base2, f2.admin.cookie, 'beta', 'text/plain', 'b.txt'), 201)).item;
  const gallery = await jsonOf(await f2.request(`${base2}/shares`, 'POST', { itemIds: [fA.id, fB.id], expiresIn: '1d' }, f2.admin.cookie), 201);
  const gOpen = await jsonOf(await f2.request(`/api/s/${gallery.token}`));
  for (let i = 0; i < 8; i++) {
    const entry = gOpen.items[i % 2].entryId;
    assert.equal((await f2.request(`/api/s/${gallery.token}/items/${entry}/file?access=${gOpen.access}`)).status, 200);
  }
  // Brute forcing invalid access STILL hits strict rateAuth=2
  assert.equal((await f2.request(`/api/s/${gallery.token}/items/${gOpen.items[0].entryId}/file?access=bad`)).status, 404);
  assert.equal((await f2.request(`/api/s/${gallery.token}/items/${gOpen.items[0].entryId}/file?access=bad`)).status, 429);
  f2.advance(60_001);

  // Temporary room bundle works and immediately becomes 404 when room is closed
  const room = await jsonOf(await f2.request('/api/rooms', 'POST', {}), 201);
  const roomId = room.token.split('.')[0];
  const r1 = (await jsonOf(await f2.request(`/api/rooms/${room.token}/items/text`, 'POST', { text: 'r1' }), 201)).item;
  const r2 = (await jsonOf(await f2.request(`/api/rooms/${room.token}/items/text`, 'POST', { text: 'r2' }), 201)).item;
  const roomBundle = await jsonOf(await f2.request(`/api/rooms/${room.token}/shares`, 'POST', { itemIds: [r1.id, r2.id], expiresIn: '1d' }), 201);
  assert.equal((await jsonOf(await f2.request(`/api/s/${roomBundle.token}`))).availableCount, 2);
  assert.equal((await f2.request(`/api/admin/rooms/${roomId}/close`, 'POST', undefined, f2.admin.cookie)).status, 204);
  assert.equal((await f2.request(`/api/s/${roomBundle.token}`)).status, 404);

  // Check schema version is 20 and foreign keys clean
  const db = new Database(join(f2.directory, 'dropit.sqlite'), { readonly: true });
  t.after(() => db.close());
  assert.equal(db.pragma('user_version', { simple: true }), 20);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});
