import { createHash, randomBytes, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { Config } from './config.js';
import { ApiError, MAX_GROUPS, cleanFilename, cleanGroupName, cleanShareTitle, hash, isShortToken, publicItem, publicShareItem, randomRoomCode, shortToken, token, type Invite, type Item, type ItemMeta, type ManagedShare, type MemberRole, type Session, type ShareBundleItemInput, type SharePublic, type Space } from './domain.js';
import type { FileStorage } from './files.js';
import type { Broadcaster } from './events.js';
import type { ManagedShareRow, Repository, ShareCursor } from './repository.js';
import { ispeExtents, sniffRaster, sniffUnsupportedImage } from './media.js';
import { UploadService } from './uploads.js';
import { DEFAULT_SPACE_INVITE_LIMIT } from './invites.js';

export const RASTER_PIXEL_LIMIT = 64 * 1024 ** 2;

type RasterFailure =
  | { kind: 'not_an_image' }
  | { kind: 'unsupported_format'; format: string }
  | { kind: 'pixel_limit'; format: string; width?: number; height?: number }
  | { kind: 'decode_failed'; format: string; detail: string }
  | { kind: 'invalid_avif'; detail: string };

type RasterResult = { ok: true; buffer: Buffer } | { ok: false; error: RasterFailure };

function canDegradeOnUpload(error: RasterFailure): boolean {
  return error.kind === 'unsupported_format' || error.kind === 'pixel_limit' || error.kind === 'decode_failed';
}

function sanitizeLogDetail(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  let cleaned = '';
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    cleaned += code <= 0x1f || code === 0x7f ? ' ' : ch;
  }
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, 160);
}

function logRasterFailure(action: 'skipped' | 'rejected', error: RasterFailure, declaredMime?: string | null) {
  const mime = declaredMime ?? '-';
  switch (error.kind) {
    case 'not_an_image':
      console.error(`image raster ${action}: reason=not_an_image mime=${mime}`);
      return;
    case 'unsupported_format':
      console.error(`image raster ${action}: reason=unsupported_format format=${error.format} mime=${mime}`);
      return;
    case 'pixel_limit': {
      const dims = error.width != null && error.height != null ? ` width=${error.width} height=${error.height}` : '';
      console.error(`image raster ${action}: reason=pixel_limit format=${error.format}${dims} limit=${RASTER_PIXEL_LIMIT} mime=${mime}`);
      return;
    }
    case 'decode_failed':
      console.error(`image raster ${action}: reason=decode_failed format=${error.format} mime=${mime} err=${error.detail}`);
      return;
    case 'invalid_avif':
      console.error(`image raster ${action}: reason=invalid_avif format=avif mime=${mime} err=${error.detail}`);
      return;
  }
}

export class ClipboardService {
  readonly uploads = new UploadService(this);
  private activeUploads = 0;
  private activePreviews = 0;
  private cleaning: Promise<void> | undefined;
  constructor(readonly config: Config, readonly repo: Repository, readonly files: FileStorage,
    readonly events: Broadcaster, readonly now: () => number = Date.now) {}

  requireSession(session: Session | undefined): Session {
    if (!session) throw new ApiError(401, 'UNAUTHENTICATED');
    return session;
  }
  admin(session: Session | undefined) {
    const auth = this.requireSession(session);
    if (auth.bearer && !auth.bearer.scopes.includes('admin')) throw new ApiError(403, 'INSUFFICIENT_SCOPE');
    if (auth.user.role !== 'admin') throw new ApiError(403, 'FORBIDDEN');
    return auth;
  }
  space(id: string, session: Session | undefined) {
    const auth = this.requireSession(session);
    const space = this.repo.space(id);
    if (!space || space.roomKey || !this.repo.isMember(id, auth.user.id)) throw new ApiError(404, 'NOT_FOUND');
    return space;
  }
  /**
   * RHEA-190 auth step 4: the room API takes a room access token, never the code itself (the code is typed
   * and guessable, so it only works through POST /api/rooms/enter, which checks the PIN and is rate limited).
   * The only access token is the entry token `<space id>.<proof>` handed out by create / enter. The long
   * room links of earlier versions (/rooms/<43 characters>) were removed for good (RHEA-190, 01a18243).
   */
  room(roomToken: string) {
    const entry = entryParts(roomToken);
    if (!entry) throw new ApiError(404, 'NOT_FOUND');
    const space = this.repo.roomById(entry.spaceId, this.now());
    if (!space || !space.roomKey || entryToken(space) !== roomToken) throw new ApiError(404, 'NOT_FOUND');
    // RHEA-190 m50: 最近活跃 for the admin room list (written at most once a minute per room)
    this.repo.touchRoom(space.id, this.now());
    return space;
  }
  /**
   * What a client gets for a room it may use: the access token for the room API, and the room code, which is
   * also the link (/r/<code>). The access token is derived from the room's internal secret (roomKey, never
   * shown): `<space id>.<proof>`. It keeps working when the code or the PIN is changed later, so
   * whoever is already in the room (the owner, anyone who entered before) is not asked again.
   */
  roomView(space: Space, origin = this.config.origin) {
    return { token: entryToken(space), expiresAt: space.expiresAt as number, url: roomUrl(origin, space), ...roomCodeInfo(space) };
  }
  /** Entering by code (and PIN, checked by the caller). */
  enterRoomByCode(space: Space, origin = this.config.origin) { return this.roomView(space, origin); }
  /**
   * RHEA-190 step 7: the live temporary room already bound to this browser's secret room key (the server
   * stores only the key's hash), so only that browser can re-enter it this way.
   */
  deviceRoom(deviceKey: string, origin = this.config.origin) {
    const space = this.repo.deviceRoom(deviceRoomHash(deviceKey), this.now());
    if (!space) return null;
    return { ...this.roomView(space, origin), reused: true };
  }
  /**
   * A new temporary room; with a browser room key it replaces nothing live (callers check deviceRoom first)
   * and is bound to that browser. Its code is a random 6-character one, or the custom code the caller chose
   * (refused with CODE_TAKEN when a live room already has it); the PIN is optional either way.
   */
  createRoom(deviceKey?: string, origin = this.config.origin, options: { code?: string; pinHash?: string | null; createdBy?: string | null } = {}) {
    const id = randomUUID();
    for (let attempt = 0; attempt < 12; attempt++) {
      // the room's internal secret: never shown (clients get the access token derived from it)
      const space: Space = { id, name: 'Temporary room', ownerId: null,
        expiresAt: this.now() + this.config.roomRetentionMs, roomKey: token(),
        roomCode: options.code ?? randomRoomCode(), pinHash: options.pinHash ?? null, createdBy: options.createdBy ?? null };
      try {
        this.repo.createRoom(space, deviceKey ? deviceRoomHash(deviceKey) : null, this.now());
      } catch (error) {
        if (error instanceof ApiError && (error.code === 'TOKEN_COLLISION' || (error.code === 'CODE_TAKEN' && !options.code))) continue;
        throw error;
      }
      return { ...this.roomView(space, origin), reused: false };
    }
    throw new ApiError(503, 'UNAVAILABLE');
  }
  /**
   * Changes the code and/or PIN of a live room. code: a custom code, null for a fresh random one, undefined to
   * keep it. pinHash: the new PIN's hash, null to remove the PIN, undefined to keep it. A new code means a new
   * link; the old code stops working.
   */
  setRoomCode(space: Space, options: { code?: string | null; pinHash?: string | null }, origin = this.config.origin) {
    const random = options.code === null || (options.code === undefined && !space.roomCode);
    const pinHash = options.pinHash === undefined ? space.pinHash ?? null : options.pinHash;
    for (let attempt = 0; attempt < 12; attempt++) {
      const code = random ? randomRoomCode() : (options.code ?? space.roomCode)!;
      try {
        this.repo.setRoomCode(space.id, code, pinHash, this.now());
      } catch (error) {
        if (error instanceof ApiError && error.code === 'CODE_TAKEN' && random) continue;
        throw error;
      }
      return { code, hasPin: pinHash !== null, url: roomUrl(origin, { roomCode: code }) };
    }
    throw new ApiError(503, 'UNAVAILABLE');
  }
  /** The live room behind a code. A room has exactly one code; there are no other room links. */
  roomByCode(code: string) {
    return this.repo.roomByCode(code, this.now());
  }
  private canManage(space: Space, authorId: string | null, session: Session | undefined) {
    if (space.roomKey) return;
    if (!session) throw new ApiError(401, 'UNAUTHENTICATED');
    if (authorId !== session.user.id && space.ownerId !== session.user.id) throw new ApiError(403, 'FORBIDDEN');
  }
  private shareExpires(expiresIn: string) {
    if (expiresIn === 'never') return null;
    const match = /^([1-9]\d{0,4})(h|d|mo)$/.exec(expiresIn);
    if (!match) throw new ApiError(400, 'INVALID_INPUT');
    const hours = Number(match[1]) * ({ h: 1, d: 24, mo: 720 }[match[2]]!);
    if (hours > 3650 * 24) throw new ApiError(400, 'INVALID_INPUT');
    return this.now() + hours * 3600000;
  }
  sharePresets(session: Session | undefined): { hours: number[]; days: number[]; months: number[]; views: number[] } {
    const userId = this.requireSession(session).user.id;
    const saved = this.repo.setting(`sharePresets:${userId}`);
    // Older preferences only stored days and views.
    return { hours: [], days: [], months: [], views: [], ...(saved ? JSON.parse(saved.value) : {}) };
  }
  saveSharePresets(session: Session | undefined, input: Record<string, unknown>) {
    const userId = this.requireSession(session).user.id;
    const values = (raw: unknown, max: number) => {
      if (!Array.isArray(raw) || raw.length > 20 || raw.some(value => !Number.isSafeInteger(value) || value < 1 || value > max)) {
        throw new ApiError(400, 'INVALID_INPUT');
      }
      return [...new Set(raw as number[])].sort((a, b) => a - b);
    };
    const presets = {
      hours: values(input.hours === undefined ? [] : input.hours, 87600),
      days: values(input.days, 3650),
      months: values(input.months === undefined ? [] : input.months, 121),
      views: values(input.views, 1000000),
    };
    if (presets.hours.length + presets.days.length + presets.months.length > 20) throw new ApiError(400, 'INVALID_INPUT');
    this.repo.saveSetting(`sharePresets:${userId}`, JSON.stringify(presets), this.now(), userId);
    return presets;
  }
  createShare(space: Space, session: Session | undefined, itemId: string, expiresIn: string, maxViews: number | null, origin = this.config.origin): SharePublic & { token: string; url: string; directUrl?: string } {
    const item = this.item(space, itemId);
    this.canManage(space, item.userId, session);
    if (maxViews !== null && (!Number.isSafeInteger(maxViews) || maxViews < 1 || maxViews > 1000000)) throw new ApiError(400, 'INVALID_INPUT');
    // 6 random base62 characters; a collision with an existing link just draws another one.
    let raw = shortToken();
    const share = {
      id: randomUUID(), tokenHash: hash(raw), itemId: item.id, spaceId: space.id, createdBy: session?.user.id ?? null,
      expiresAt: this.shareExpires(expiresIn), maxViews, views: 0, revoked: 0, createdAt: this.now(),
      downloadTicketHash: null, downloadTicketExpiresAt: null, copyToken: raw,
    };
    for (let attempt = 0; ; attempt++) {
      try { this.repo.createShare(share); break; }
      catch (error) {
        const unique = (error as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE';
        if (!unique || attempt >= 12) throw error;
        raw = shortToken();
        share.tokenHash = hash(raw);
        share.copyToken = raw;
      }
    }
    return {
      id: share.id, itemId: share.itemId, expiresAt: share.expiresAt, maxViews: share.maxViews,
      views: share.views, revoked: share.revoked, createdAt: share.createdAt,
      token: raw, url: `${origin}/s/${raw}`,
      ...(item.kind === 'file' || item.kind === 'text' ? { directUrl: `${origin}/d/${raw}` } : {}),
    };
  }
  createShareBundle(
    space: Space,
    session: Session | undefined,
    rawItemIds: unknown,
    expiresIn: string,
    maxViews: number | null,
    rawTitle: unknown,
    origin = this.config.origin,
  ): SharePublic & { kind: 'single' | 'bundle'; itemCount: number; title?: string | null; token: string; url: string; directUrl?: string } {
    if (!Array.isArray(rawItemIds) || rawItemIds.length === 0) throw new ApiError(400, 'INVALID_INPUT');
    const seen = new Set<string>();
    const itemIds: string[] = [];
    for (const raw of rawItemIds) {
      if (typeof raw !== 'string' || !raw) throw new ApiError(400, 'INVALID_INPUT');
      if (!seen.has(raw)) { seen.add(raw); itemIds.push(raw); }
    }
    if (itemIds.length > this.config.maxShareItems) {
      throw new ApiError(400, 'SHARE_ITEM_LIMIT', { limit: String(this.config.maxShareItems) });
    }
    if (maxViews !== null && (!Number.isSafeInteger(maxViews) || maxViews < 1 || maxViews > 1000000)) throw new ApiError(400, 'INVALID_INPUT');
    const title = cleanShareTitle(rawTitle);
    const expiresAt = this.shareExpires(expiresIn);
    const items = itemIds.map(id => this.item(space, id));
    for (const item of items) this.canManage(space, item.userId, session);
    if (items.length === 1) {
      const single = this.createShare(space, session, items[0]!.id, expiresIn, maxViews, origin);
      return { ...single, kind: 'single', itemCount: 1 };
    }
    const usedEntries = new Set<string>();
    const bundleItems: ShareBundleItemInput[] = items.map((item, position) => {
      let entryId = randomBytes(6).toString('base64url');
      while (usedEntries.has(entryId)) entryId = randomBytes(6).toString('base64url');
      usedEntries.add(entryId);
      return { entryId, itemId: item.id, position };
    });
    let raw = shortToken();
    const share = {
      id: randomUUID(), tokenHash: hash(raw), itemId: '', spaceId: space.id, createdBy: session?.user.id ?? null,
      expiresAt, maxViews, views: 0, revoked: 0, createdAt: this.now(),
      downloadTicketHash: null, downloadTicketExpiresAt: null, copyToken: raw,
      kind: 'bundle' as const, title,
    };
    for (let attempt = 0; ; attempt++) {
      try { this.repo.createShare(share, bundleItems); break; }
      catch (error) {
        const unique = (error as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE';
        if (!unique || attempt >= 12) throw error;
        raw = shortToken();
        share.tokenHash = hash(raw);
        share.copyToken = raw;
      }
    }
    return {
      id: share.id, kind: 'bundle', itemId: '', itemCount: items.length, title,
      expiresAt: share.expiresAt, maxViews: share.maxViews, views: share.views, revoked: share.revoked, createdAt: share.createdAt,
      token: raw, url: `${origin}/s/${raw}`,
    };
  }
  listShares(space: Space, session: Session | undefined, itemId: string) {
    const item = this.item(space, itemId);
    this.canManage(space, item.userId, session);
    return this.repo.sharesForItem(item.id);
  }
  revokeShare(space: Space, session: Session | undefined, shareId: string) {
    const share = this.repo.shareById(shareId);
    if (!share || share.spaceId !== space.id) throw new ApiError(404, 'NOT_FOUND');
    this.canManage(space, share.kind === 'bundle' ? share.createdBy : share.userId, session);
    this.repo.revokeShare(shareId, space.id);
  }
  managedShares(session: Session | undefined, cursor?: ShareCursor) {
    const auth = this.requireSession(session);
    const now = this.now();
    this.repo.purgeInvalidShares(now, auth.user.id);
    const rows = this.repo.managedShares(auth.user.id, cursor, 51, now);
    const shares = rows.slice(0, 50).map((share) => this.managedShare(share, now));
    const last = shares.at(-1);
    return { shares, nextCursor: rows.length > shares.length && last ? `${last.createdAt}:${last.id}` : null };
  }
  private managedShare(share: ManagedShareRow, now: number): ManagedShare {
    const spaceUnavailable = !share.sourceSpaceId || !share.sourceVisible ||
      (share.sourceSpaceExpiresAt !== null && share.sourceSpaceExpiresAt <= now) || share.sourceSpaceClosedAt !== null;
    const isBundle = share.kind === 'bundle';
    const sourceUnavailable = spaceUnavailable || (isBundle
      ? share.availableCount <= 0
      : (!share.sourceItemId || (share.sourceExpiresAt !== null && share.sourceExpiresAt <= now)));
    const state = share.revoked ? 'revoked' : sourceUnavailable ? 'source_unavailable' :
      share.expiresAt !== null && share.expiresAt <= now ? 'expired' :
        share.maxViews !== null && share.views >= share.maxViews ? 'exhausted' : 'active';
    const firstItemName = share.sourceKind === 'file'
      ? share.sourceFilename || '未命名文件'
      : share.sourceText?.replace(/\s+/g, ' ').trim().slice(0, 80) || '文本条目';
    const sourceName = sourceUnavailable ? null : isBundle
      ? (share.title || (share.availableCount > 1 ? `${firstItemName} 等 ${share.availableCount} 项` : firstItemName))
      : firstItemName;
    const base: ManagedShare = {
      id: share.id, itemId: share.itemId, expiresAt: share.expiresAt, maxViews: share.maxViews,
      views: share.views, revoked: share.revoked, createdAt: share.createdAt, state,
      copyStatus: state !== 'active' ? 'unavailable' : share.hasCopyToken ? 'available' : 'legacy',
      sourceKind: sourceUnavailable ? null : isBundle ? 'bundle' : share.sourceKind,
      sourceName, spaceName: share.sourceVisible && share.sourceSpaceId ? share.sourceSpaceName : null,
    };
    if (isBundle) {
      base.kind = 'bundle';
      base.title = share.title;
      base.itemCount = share.itemCount;
      base.availableCount = share.availableCount;
    }
    return base;
  }
  managedShareLink(session: Session | undefined, shareId: string, origin = this.config.origin) {
    const auth = this.requireSession(session);
    const now = this.now();
    const share = this.repo.ownedManagedShare(shareId, auth.user.id, now);
    if (!share || !share.copyToken || this.managedShare(share, now).state !== 'active') throw new ApiError(404, 'NOT_FOUND');
    return { url: `${origin}/s/${share.copyToken}`,
      ...(share.kind === 'single' && (share.sourceKind === 'file' || share.sourceKind === 'text') ? { directUrl: `${origin}/d/${share.copyToken}` } : {}) };
  }
  revokeManagedShare(session: Session | undefined, shareId: string) {
    this.repo.revokeOwnedShare(shareId, this.requireSession(session).user.id);
  }
  deleteManagedShare(session: Session | undefined, shareId: string) {
    this.repo.deleteOwnedShare(shareId, this.requireSession(session).user.id);
  }
  private shareToken(raw: string) {
    if (!isShortToken(raw) && !/^[A-Za-z0-9_-]{43}$/.test(raw)) throw new ApiError(404, 'NOT_FOUND');
    return hash(raw);
  }
  openPublicShare(raw: string) {
    const access = token();
    const now = this.now();
    const opened = this.repo.openShare(this.shareToken(raw), now, hash(access), now + 600000, now + 1800000, false);
    if (!opened) throw new ApiError(404, 'NOT_FOUND');
    if (opened.kind === 'bundle') {
      const items = opened.entries.map(({ entryId, item }) => ({ entryId, ...publicShareItem(item) }));
      const totalSize = opened.entries.reduce((sum, { item }) => sum + item.size, 0);
      return {
        kind: 'bundle' as const, title: opened.title, items,
        totalCount: opened.totalCount, availableCount: opened.entries.length, totalSize,
        linkExpiresAt: opened.linkExpiresAt, views: opened.views, maxViews: opened.maxViews, access,
      };
    }
    return {
      item: publicShareItem(opened.item), linkExpiresAt: opened.linkExpiresAt,
      views: opened.views, maxViews: opened.maxViews, access,
    };
  }
  openPublicSingleShare(raw: string, fileOnly = false) {
    const access = token();
    const now = this.now();
    const opened = this.repo.openShare(this.shareToken(raw), now, hash(access), now + 600000, now + 1800000, true, fileOnly);
    if (!opened || opened.kind !== 'single') throw new ApiError(404, 'NOT_FOUND');
    return {
      item: publicShareItem(opened.item), rawItem: opened.item, linkExpiresAt: opened.linkExpiresAt,
      views: opened.views, maxViews: opened.maxViews, access,
    };
  }
  readPublicShare(raw: string, access: string | undefined, fileOnly = false) {
    const accessHash = access && access.length <= 128 ? hash(access) : null;
    const item = this.repo.readShare(this.shareToken(raw), this.now(), accessHash, fileOnly);
    if (!item) throw new ApiError(404, 'NOT_FOUND');
    return item;
  }
  readPublicShareEntry(raw: string, entryId: string, access: string | undefined) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(entryId)) throw new ApiError(404, 'NOT_FOUND');
    const accessHash = access && access.length <= 128 ? hash(access) : null;
    if (!accessHash) throw new ApiError(404, 'NOT_FOUND');
    const item = this.repo.readShareBundleEntry(this.shareToken(raw), entryId, this.now(), accessHash);
    if (!item) throw new ApiError(404, 'NOT_FOUND');
    return item;
  }
  createInvite(session: Session | undefined, spaceId: string, maxUses: number, hours: number, origin = this.config.origin) {
    const auth = this.admin(session);
    this.space(spaceId, auth);
    const inviteToken = token();
    const invite = { id: randomUUID(), tokenHash: hash(inviteToken), spaceId, maxUses,
      uses: 0, expiresAt: this.now() + hours * 3600000, revoked: 0, createdBy: auth.user.id, joinSpace: 1, createdAt: this.now() };
    this.repo.createInvite(invite);
    const { tokenHash: _hash, ...publicInvite } = invite;
    return { ...publicInvite, token: inviteToken, url: `${origin}/invite/${inviteToken}` };
  }
  /**
   * RHEA-192 m17: a registration invite (joinSpace=0) only lets someone create their own account; it never adds
   * them to a space. Admins only, with no cap; everyone else gets 403 INVITES_ADMIN_ONLY.
   */
  createRegistrationInvite(session: Session | undefined, input: { maxUses: number; hours: number }, origin = this.config.origin) {
    const auth = this.registrationAdmin(session);
    const spaceId = this.repo.personalSpaceId(auth.user.id);
    if (!spaceId) throw new ApiError(404, 'NOT_FOUND');
    const inviteToken = token();
    const invite: Invite = { id: randomUUID(), tokenHash: hash(inviteToken), spaceId, maxUses: input.maxUses, uses: 0,
      expiresAt: this.now() + input.hours * 3600000, revoked: 0, createdBy: auth.user.id, joinSpace: 0, createdAt: this.now() };
    this.repo.createInvite(invite);
    const { tokenHash: _hash, spaceId: _space, ...publicInvite } = invite;
    return { ...publicInvite, kind: 'registration' as const, token: inviteToken, url: `${origin}/invite/${inviteToken}` };
  }
  /** RHEA-192 m17: registration invites are an admin tool; 403 INVITES_ADMIN_ONLY for everyone else. */
  registrationAdmin(session: Session | undefined) {
    const auth = this.requireSession(session);
    if (auth.bearer && !auth.bearer.scopes.includes('admin')) throw new ApiError(403, 'INSUFFICIENT_SCOPE');
    if (auth.user.role !== 'admin') throw new ApiError(403, 'INVITES_ADMIN_ONLY');
    return auth;
  }
  /** RHEA-190 m50: the caller's own private space (owner only). Members, viewers and rooms get NOT_FOUND / FORBIDDEN. */
  ownedSpace(spaceId: string, session: Session | undefined) {
    const auth = this.requireSession(session);
    const space = this.space(spaceId, auth);
    if (space.ownerId !== auth.user.id) throw new ApiError(403, 'FORBIDDEN');
    return { auth, space };
  }
  /** How many open space invites the user may have at once (null = unlimited for admins; 0 = not allowed). */
  spaceInviteLimit(session: Session) {
    return session.user.role === 'admin' ? null : this.inviteLimitFor(session.user.id);
  }
  spaceInvites(session: Session | undefined, spaceId: string) {
    const { auth } = this.ownedSpace(spaceId, session);
    const now = this.now();
    const limit = this.spaceInviteLimit(auth);
    const active = this.repo.activeSpaceInvitesByUser(now).get(auth.user.id) ?? 0;
    return {
      enabled: limit !== 0, limit, active, remaining: limit === null ? null : Math.max(0, limit - active),
      invites: this.repo.spaceInvites(spaceId).map(({ spaceId: _space, createdBy: _by, joinSpace: _join, ...invite }) => ({
        ...invite, role: invite.role ?? 'editor', status: inviteStatus(invite, now),
      })),
    };
  }
  /** RHEA-190 m50: an owner invites people into their private space; read-only (viewer) unless they choose editor. */
  createSpaceInvite(session: Session | undefined, spaceId: string,
    input: { maxUses: number; hours: number; role: MemberRole }, origin = this.config.origin) {
    const { auth } = this.ownedSpace(spaceId, session);
    const limit = this.spaceInviteLimit(auth);
    if (limit === 0) throw new ApiError(403, 'INVITES_DISABLED');
    const inviteToken = token();
    const invite: Invite = { id: randomUUID(), tokenHash: hash(inviteToken), spaceId, maxUses: input.maxUses, uses: 0,
      expiresAt: this.now() + input.hours * 3600000, revoked: 0, createdBy: auth.user.id, joinSpace: 1, createdAt: this.now(), role: input.role };
    this.repo.createSpaceInvite(invite, limit, this.now());
    const { tokenHash: _hash, spaceId: _space, createdBy: _by, joinSpace: _join, ...publicInvite } = invite;
    return { ...publicInvite, status: 'active' as const, token: inviteToken, url: `${origin}/invite/${inviteToken}` };
  }
  revokeSpaceInvite(session: Session | undefined, spaceId: string, id: string) {
    this.ownedSpace(spaceId, session);
    this.repo.revokeSpaceInvite(id, spaceId);
  }
  members(session: Session | undefined, spaceId: string) {
    this.ownedSpace(spaceId, session);
    return this.repo.members(spaceId);
  }
  setMemberRole(session: Session | undefined, spaceId: string, userId: string, role: MemberRole) {
    this.ownedSpace(spaceId, session);
    this.repo.setMemberRole(spaceId, userId, role);
  }
  /** Removes a member; their open sockets close on the next revalidation (isMember is false now). */
  removeMember(session: Session | undefined, spaceId: string, userId: string) {
    this.ownedSpace(spaceId, session);
    this.repo.removeMember(spaceId, userId);
    this.events.revalidate();
  }
  /** A member leaves a space they were invited to (the owner cannot leave their own). */
  leaveSpace(session: Session | undefined, spaceId: string) {
    const auth = this.requireSession(session);
    const space = this.space(spaceId, auth);
    if (space.ownerId === auth.user.id) throw new ApiError(409, 'OWNER_CANNOT_LEAVE');
    this.repo.removeMember(spaceId, auth.user.id);
    this.events.revalidate();
  }
  /** RHEA-190 m50 admin 临时房间: metadata only (never the room's items or their contents). */
  adminRooms(session: Session | undefined, locked: (id: string) => number | undefined) {
    this.admin(session);
    const now = this.now();
    return this.repo.adminRooms(now).map(row => ({
      id: row.id, code: row.roomCode, owner: row.ownerEmail, anonymous: !row.ownerEmail,
      createdAt: row.createdAt ?? row.expiresAt - this.config.roomRetentionMs, createdAtEstimated: row.createdAt === null,
      lastActiveAt: row.lastActiveAt, expiresAt: row.expiresAt, itemCount: row.itemCount, bytes: row.bytes,
      hasPin: Boolean(row.hasPin), closed: row.closedAt !== null, closedAt: row.closedAt, lockedFor: locked(row.id) ?? null,
    }));
  }
  setRoomClosed(session: Session | undefined, id: string, closed: boolean) {
    this.admin(session);
    this.repo.setRoomClosed(id, closed, this.now());
    if (closed) this.events.revalidate();
  }
  async deleteRoom(session: Session | undefined, id: string) {
    this.admin(session);
    this.repo.endRoom(id, this.now());
    await this.cleanup();
  }
  inviteLimitFor(userId: string) { return this.repo.inviteLimit(userId) ?? DEFAULT_SPACE_INVITE_LIMIT; }
  /** The calling admin's own registration invites (GET /api/me/invites; 管理 → 邀请 lists everyone's). */
  personalInvites(session: Session | undefined) {
    const auth = this.registrationAdmin(session);
    const now = this.now();
    return {
      enabled: true, adminOnly: true, limit: null,
      invites: this.repo.personalInvites(auth.user.id).map(({ spaceId: _space, createdBy: _by, joinSpace: _join, ...invite }) => ({
        ...invite, status: inviteStatus(invite, now) })),
    };
  }
  snapshot(space: Space) {
    return { type: 'snapshot', items: this.repo.items(space.id, this.now()).map(publicItem), groups: this.repo.groups(space.id),
      serverTime: this.now(), expiresAt: space.expiresAt };
  }
  groups(space: Space) { return this.repo.groups(space.id); }
  private publishGroups(space: Space) {
    const groups = this.repo.groups(space.id);
    this.events.publish(space.id, { type: 'groups', groups });
    return groups;
  }
  /** Validates an optional group and makes sure it exists (creating it if needed). */
  private resolveGroup(space: Space, value: unknown): string | null {
    if (value === undefined || value === null || value === '') return null;
    const name = cleanGroupName(value);
    if (this.repo.ensureGroup(space.id, name, this.now(), MAX_GROUPS)) this.publishGroups(space);
    return name;
  }
  createGroup(space: Space, name: unknown) {
    this.repo.createGroup(space.id, cleanGroupName(name), this.now(), MAX_GROUPS);
    return this.publishGroups(space);
  }
  renameGroup(space: Space, from: string, to: unknown) {
    const updated = this.repo.renameGroup(space.id, from, cleanGroupName(to), this.now());
    const groups = this.publishGroups(space);
    for (const item of updated) this.events.publish(space.id, { type: 'item.updated', item: publicItem(item) });
    return groups;
  }
  deleteGroup(space: Space, name: string) {
    const updated = this.repo.deleteGroup(space.id, name, this.now());
    const groups = this.publishGroups(space);
    for (const item of updated) this.events.publish(space.id, { type: 'item.updated', item: publicItem(item) });
    return groups;
  }
  private baseItem(space: Space, session: Session | undefined, meta: ItemMeta = {}): Item {
    const now = this.now();
    return { group: this.resolveGroup(space, meta.group), device: meta.device ?? null, id: randomUUID(), spaceId: space.id, userId: space.roomKey ? null : session!.user.id,
      kind: 'text', text: null, filename: null, mime: null, size: 0, storedBytes: 0,
      fileKey: null, thumbnailKey: null, createdAt: now, updatedAt: now, pinned: 0, tags: [],
      expiresAt: Math.min(now + this.config.retentionMs, space.expiresAt ?? Infinity) };
  }
  private commit(item: Item, room: boolean, uploadId?: string) {
    const quota = room ? this.config.roomQuotaBytes : (this.repo.quotaOverride(item.userId!) ?? this.config.userQuotaBytes);
    this.repo.addItem(item, quota, room ? Math.min(100, this.config.maxItems) : this.config.maxItems, uploadId);
    this.events.publish(item.spaceId, { type: 'item.created', item: publicItem(item) });
    return publicItem(item);
  }
  text(space: Space, session: Session | undefined, text: string, meta: ItemMeta = {}) {
    const size = Buffer.byteLength(text);
    if (!text.trim()) throw new ApiError(400, 'EMPTY_TEXT');
    if (size > this.config.maxTextBytes) throw new ApiError(413, 'TEXT_TOO_LARGE');
    return this.commit({ ...this.baseItem(space, session, meta), text, size, storedBytes: size }, Boolean(space.roomKey));
  }
  editText(space: Space, session: Session | undefined, id: string, text: string) {
    const current = this.item(space, id);
    if (current.kind !== 'text') throw new ApiError(400, 'INVALID_INPUT');
    // Rooms: any capability holder. Spaces: the author only, so an owner cannot rewrite someone else.
    if (!space.roomKey && current.userId !== session?.user.id) throw new ApiError(403, 'FORBIDDEN');
    const size = Buffer.byteLength(text);
    if (!text.trim()) throw new ApiError(400, 'EMPTY_TEXT');
    if (size > this.config.maxTextBytes) throw new ApiError(413, 'TEXT_TOO_LARGE');
    const quota = space.roomKey ? this.config.roomQuotaBytes : (this.repo.quotaOverride(current.userId!) ?? this.config.userQuotaBytes);
    const updated = this.repo.replaceText(id, text, size, quota, this.now());
    const item = publicItem(updated);
    this.events.publish(space.id, { type: 'item.updated', item });
    return item;
  }
  private normalizeTags(value: unknown): string[] {
    if (!Array.isArray(value) || value.length > 8) throw new ApiError(400, 'INVALID_INPUT');
    const tags: string[] = [];
    for (const entry of value) {
      if (typeof entry !== 'string') throw new ApiError(400, 'INVALID_INPUT');
      const tag = entry.trim().replace(/^#+/, '').trim();
      if ([...tag].length < 1 || [...tag].length > 24 || /\s/.test(tag) || tag.includes(',') || [...tag].some(char => {
        const code = char.charCodeAt(0);
        return code <= 0x1f || code === 0x7f;
      })) throw new ApiError(400, 'INVALID_INPUT');
      if (!tags.includes(tag)) tags.push(tag);
    }
    return tags;
  }
  label(space: Space, session: Session | undefined, id: string, patch: { pinned?: boolean; tags?: unknown; group?: unknown }) {
    const current = this.item(space, id);
    this.canManage(space, current.userId, session);
    if (patch.pinned === undefined && patch.tags === undefined && patch.group === undefined) throw new ApiError(400, 'INVALID_INPUT');
    const tags = patch.tags === undefined ? undefined : this.normalizeTags(patch.tags);
    const group = patch.group === undefined ? undefined : this.resolveGroup(space, patch.group);
    const updated = this.repo.updateLabels(id, {
      pinned: patch.pinned === undefined ? undefined : (patch.pinned ? 1 : 0),
      tags, group,
    }, this.now());
    const item = publicItem(updated);
    this.events.publish(space.id, { type: 'item.updated', item });
    return item;
  }
  private async tryRaster(fileKey: string, edge: number): Promise<RasterResult> {
    let bytes: Buffer;
    try {
      bytes = await this.files.bytes(fileKey);
    } catch {
      return { ok: false, error: { kind: 'not_an_image' } };
    }
    const supported = sniffRaster(bytes);
    if (supported === 'image/avif') {
      const extents = ispeExtents(bytes);
      if (!extents || extents.length === 0) {
        return { ok: false, error: { kind: 'invalid_avif', detail: 'missing or invalid ispe' } };
      }
      for (const [width, height] of extents) {
        if (width === 0 || height === 0) {
          return { ok: false, error: { kind: 'invalid_avif', detail: 'zero ispe extent' } };
        }
        if (width * height > RASTER_PIXEL_LIMIT) {
          return { ok: false, error: { kind: 'pixel_limit', format: 'avif', width, height } };
        }
      }
      try {
        const image = sharp(bytes, { limitInputPixels: RASTER_PIXEL_LIMIT, animated: false });
        const metadata = await image.metadata();
        if (!['avif', 'heif'].includes(metadata.format ?? '')) {
          return { ok: false, error: { kind: 'invalid_avif', detail: 'unexpected format' } };
        }
        const buffer = await image.rotate().resize(edge, edge, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 75 }).toBuffer();
        return { ok: true, buffer };
      } catch (err) {
        return { ok: false, error: { kind: 'invalid_avif', detail: sanitizeLogDetail(err) } };
      }
    }
    if (supported) {
      const format = supported.slice('image/'.length);
      try {
        const image = sharp(bytes, { limitInputPixels: RASTER_PIXEL_LIMIT, animated: false });
        const metadata = await image.metadata();
        if (!['jpeg', 'png', 'webp', 'gif'].includes(metadata.format ?? '')) {
          return { ok: false, error: { kind: 'decode_failed', format, detail: 'format mismatch' } };
        }
        if (metadata.width && metadata.height && metadata.width * metadata.height > RASTER_PIXEL_LIMIT) {
          return { ok: false, error: { kind: 'pixel_limit', format, width: metadata.width, height: metadata.height } };
        }
        const buffer = await image.rotate().resize(edge, edge, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 75 }).toBuffer();
        return { ok: true, buffer };
      } catch (err) {
        const detail = sanitizeLogDetail(err);
        if (/pixel limit/i.test(detail)) {
          return { ok: false, error: { kind: 'pixel_limit', format } };
        }
        return { ok: false, error: { kind: 'decode_failed', format, detail } };
      }
    }
    const unsupported = sniffUnsupportedImage(bytes);
    if (unsupported) {
      return { ok: false, error: { kind: 'unsupported_format', format: unsupported } };
    }
    return { ok: false, error: { kind: 'not_an_image' } };
  }
  async preview(item: Item) {
    // Only files that passed raster validation at upload can be previewed.
    if (!item.fileKey || !item.thumbnailKey) throw new ApiError(404, 'NOT_FOUND');
    if (this.activePreviews >= 2) throw new ApiError(429, 'PREVIEW_BUSY');
    ++this.activePreviews;
    try {
      // Generate on demand: no stored derivative, quota charge or cleanup key.
      const result = await this.tryRaster(item.fileKey, 2048);
      if (!result.ok) {
        logRasterFailure('rejected', result.error, item.mime);
        throw new ApiError(415, 'INVALID_IMAGE');
      }
      if (!this.repo.item(item.id, this.now())) throw new ApiError(404, 'NOT_FOUND');
      return result.buffer;
    } finally { --this.activePreviews; }
  }
  async upload(space: Space, session: Session | undefined, body: ReadableStream<Uint8Array>, filename: string, mime: string, expectedSize?: number, uploadId?: string, signal?: AbortSignal, meta: ItemMeta = {}) {
    if (this.activeUploads >= 4) throw new ApiError(429, 'UPLOAD_BUSY');
    ++this.activeUploads;
    let fileKey: string | undefined;
    let thumbnailKey: string | undefined;
    try {
      const limit = space.roomKey ? this.config.roomMaxFileBytes : this.config.maxFileBytes;
      const saved = await this.files.write(body, limit, { signal });
      fileKey = saved.key;
      if (expectedSize != null && saved.size !== expectedSize) throw new ApiError(400, 'UPLOAD_INCOMPLETE');
      const prefix = uploadId ? await this.files.prefix(fileKey, 4096) : undefined;
      const rasterMime = prefix && sniffRaster(prefix);
      // The session protocol rejects SVG, including SVG disguised as a raster.
      // Legacy uploads retain download-only SVG/HTML compatibility.
      if (prefix && (mime === 'image/svg+xml' || /<svg[\s/>]/i.test(prefix.toString('utf8')))) {
        console.error(`image raster rejected: reason=svg mime=${mime}`);
        throw new ApiError(415, 'INVALID_IMAGE');
      }
      let thumbnailSize = 0;
      if (rasterMime || ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'].includes(mime)) {
        const result = await this.tryRaster(fileKey, 320);
        if (result.ok) {
          const savedThumb = await this.files.write(new Blob([new Uint8Array(result.buffer)]).stream(), 1024 ** 2, { signal });
          thumbnailKey = savedThumb.key;
          thumbnailSize = savedThumb.size;
        } else if (canDegradeOnUpload(result.error)) {
          logRasterFailure('skipped', result.error, mime);
        } else {
          logRasterFailure('rejected', result.error, mime);
          throw new ApiError(415, 'INVALID_IMAGE');
        }
      }
      const item = this.commit({ ...this.baseItem(space, session, meta), kind: 'file', fileKey,
        thumbnailKey: thumbnailKey ?? null, filename: cleanFilename(filename), mime,
        size: saved.size, storedBytes: saved.size + thumbnailSize }, Boolean(space.roomKey), uploadId);
      this.files.commit(fileKey);
      if (thumbnailKey) this.files.commit(thumbnailKey);
      return item;
    } catch (error) {
      for (const key of [fileKey, thumbnailKey]) if (key) await this.files.remove(key);
      throw error;
    } finally { --this.activeUploads; }
  }
  item(space: Space, id: string) {
    const item = this.repo.item(id, this.now());
    if (!item || item.spaceId !== space.id) throw new ApiError(404, 'NOT_FOUND');
    return item;
  }
  async retract(space: Space, id: string, session: Session | undefined) {
    const item = this.item(space, id);
    if (!space.roomKey && item.userId !== session?.user.id && space.ownerId !== session?.user.id) throw new ApiError(403, 'FORBIDDEN');
    this.repo.deleteItem(id);
    this.events.publish(space.id, { type: 'item.deleted', id });
    await this.flushGarbage();
  }
  async flushGarbage() {
    for (const key of this.repo.garbage()) {
      await this.files.remove(key);
      this.repo.forgetGarbage(key);
    }
  }
  cleanup() {
    if (this.cleaning) return this.cleaning;
    this.cleaning = (async () => {
      await this.uploads.expire();
      for (const item of this.repo.expire(this.now())) this.events.publish(item.spaceId, { type: 'item.deleted', id: item.id });
      this.events.revalidate();
      await this.flushGarbage();
      await this.files.sweep(this.repo.fileKeys(), this.now() - 3600000);
    })().finally(() => { this.cleaning = undefined; });
    return this.cleaning;
  }
}

/** A browser's secret room key (random, kept in its localStorage) → the binding stored on its room. */
export const deviceRoomHash = (deviceKey: string) => hash(`room-device:${deviceKey}`);
const entryProof = (space: Space) => createHash('sha256').update(`room-entry:${space.id}:${space.roomKey}`).digest('base64url');
const entryToken = (space: Space) => `${space.id}.${entryProof(space)}`;
const entryParts = (raw: string) => {
  const match = /^([0-9a-f-]{36})\.[A-Za-z0-9_-]{43}$/.exec(raw);
  return match ? { spaceId: match[1] } : null;
};
export const roomCodeInfo = (space: Space) => ({ code: space.roomCode ?? null, hasPin: Boolean(space.pinHash) });
/** The room link is the code: /r/<code>. */
export const roomUrl = (origin: string, space: Pick<Space, 'roomCode'>) => `${origin}/r/${encodeURIComponent(space.roomCode ?? '')}`;

export const inviteStatus = (invite: { uses: number; maxUses: number; revoked: number; expiresAt: number }, now: number) =>
  invite.revoked ? 'revoked' : invite.uses >= invite.maxUses ? 'used' : invite.expiresAt <= now ? 'expired' : 'open';
