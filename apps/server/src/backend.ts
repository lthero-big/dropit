import { join } from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { getConnInfo } from '@hono/node-server/conninfo';
import { upgradeWebSocket } from '@hono/node-server';
import { WebSocketServer, type WebSocket } from 'ws';
import { loadConfig, type Config } from './config.js';
import { ApiError, CUSTOM_CODE_PATTERN, ROOM_CODE_CHANGE_PATTERN, PIN_MAX, PIN_MIN, hash, parseDevice, token, type AccessToken, type BrowserSession, type Item, type ItemDevice, type ItemMeta, type Session, type TokenScope } from './domain.js';
import { parseByteRange, sniffMedia } from './media.js';
import { SqliteRepository, type Repository } from './repository.js';
import { DiskFileStorage, apkStream, jsonFileStore, readAndroidRelease, readJsonFile, type FileStorage } from './files.js';
import { MemoryBroadcaster, type Broadcaster } from './events.js';
import { checkOAuthCredentials, createOAuthProvider, envOAuthApps, isSupportedProvider, providerInfo, supportedProviders, type OAuthProvider } from './oauth.js';
import { GoogleIdTokenVerifier } from './google-id-token.js';
import { ClipboardService, deviceRoomHash, inviteStatus, roomCodeInfo, roomUrl } from './service.js';
import { clientIpResolver, PinLockout, RateLimiter } from './rate-limit.js';
import { limitRanges, RuntimeLimits } from './limits.js';
import { describeAgent } from './agent.js';
import { loadUpdateSettings, UpdateChecker } from './update-check.js';
import { buildInfoPath, loadBuildInfo } from './version.js';
import { androidReleaseDir } from './app-release.js';
import { ORIGIN_SETTING, parseOrigin, requestOriginResolver, sameOrigin } from './origin.js';
import { DEFAULT_SPACE_INVITE_LIMIT, MAX_INVITE_LIMIT } from './invites.js';
import { PASSWORD_MAX, REGISTRATION_SETTING, checkPassword, hashPassword, hashPasswordSync, parsePolicy, sameSetupCode, setupCode, temporaryPassword, verifyPassword, type RegistrationPolicy } from './password.js';

type Env = { Variables: { session: Session | undefined; ip: string; remote: string } };
type Ctx = Context<Env>;
export interface BackendOptions {
  config?: Config; repo?: Repository; files?: FileStorage; events?: Broadcaster;
  providers?: Record<string, OAuthProvider>; now?: () => number; remoteAddress?: (c: Context) => string;
  /** Environment holding *_CLIENT_ID / *_CLIENT_SECRET (default process.env). */
  oauthEnv?: NodeJS.ProcessEnv;
  /** fetch used by OAuth adapters and the credential check (tests inject a mock). */
  oauthFetch?: typeof fetch;
  /** Override Google JWKS URL (defaults to GOOGLE_JWKS_URL env or Google's official certs URL). */
  googleJwksUrl?: string;
  update?: UpdateChecker;
}

async function json(c: Ctx, limit: number): Promise<Record<string, unknown>> {
  if (!c.req.header('content-type')?.startsWith('application/json')) throw new ApiError(400, 'JSON_REQUIRED');
  const reader = c.req.raw.body?.getReader();
  if (!reader) throw new ApiError(400, 'INVALID_JSON');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new ApiError(413, 'BODY_TOO_LARGE'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try {
    const result: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof result !== 'object' || !result || Array.isArray(result)) throw new Error();
    return result as Record<string, unknown>;
  } catch { throw new ApiError(400, 'INVALID_JSON'); }
}
function string(value: unknown, max = 200): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) throw new ApiError(400, 'INVALID_INPUT');
  return value;
}
function shareCursor(value: string | undefined) {
  if (!value) return undefined;
  const match = /^(\d{1,16}):([A-Za-z0-9-]{1,64})$/.exec(value);
  if (!match) throw new ApiError(400, 'INVALID_INPUT');
  const createdAt = Number(match[1]);
  if (!Number.isSafeInteger(createdAt)) throw new ApiError(400, 'INVALID_INPUT');
  return { createdAt, id: match[2] };
}
const oauthBrowserErrors = new Set([
  'OAUTH_STATE_INVALID', 'OAUTH_DENIED', 'OAUTH_PROVIDER_ERROR', 'INVITE_INVALID', 'INVITE_NEEDS_ACCOUNT',
  'INVITATION_REQUIRED', 'USER_DISABLED', 'VERIFIED_EMAIL_REQUIRED', 'RATE_LIMITED', 'INTERNAL_ERROR',
  'ACCOUNT_EXISTS', 'IDENTITY_IN_USE', 'PROVIDER_ALREADY_LINKED', 'UNAUTHENTICATED', 'REGISTRATION_CLOSED',
]);
const APP_OAUTH_REDIRECT = 'dropit://auth/callback';
const APP_ANDROID_PACKAGE = 'dev.dropit.app';
const APP_STATE_PATTERN = /^[A-Za-z0-9._~-]{8,128}$/;
const APP_TOKEN_MS = 365 * 86400000;
const RAW_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
}
function renderAppOAuthBridgeHtml(dropitUrl: string, intentUrl: string, kind: 'login' | 'link' | 'error') {
  const safeDropit = escapeHtml(dropitUrl);
  const safeIntent = escapeHtml(intentUrl);
  const isError = kind === 'error';
  const title = isError ? '授权未完成 · dropit' : '返回 dropit';
  const heading = isError ? '授权未完成，请返回 dropit 查看原因' : '授权已完成，正在返回 dropit…';
  const description = isError
    ? '请点击下方按钮返回 dropit 查看详情或重新登录。'
    : '如果系统未自动切换回 dropit，请点击下方按钮继续。';
  const ctaLabel = kind === 'login' ? '打开 dropit 完成登录' : '返回 dropit';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0;url=${safeDropit}">
<title>${escapeHtml(title)}</title>
<style>
:root{--bg:#f6f4ef;--card:#fffdf9;--ink:#1d1b18;--muted:#6c665d;--line:#e2ddd3;--accent:#d0021b;--btn-bg:#1d1b18;--btn-ink:#f6f4ef}
@media (prefers-color-scheme:dark){:root{--bg:#151412;--card:#1e1c19;--ink:#f3efe7;--muted:#a8a095;--line:#312d28;--accent:#e53935;--btn-bg:#f3efe7;--btn-ink:#151412}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Noto Sans SC",sans-serif}
main{width:100%;max-width:420px;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:32px 28px;text-align:center}
.brand{display:inline-flex;align-items:baseline;gap:3px;font-size:24px;font-weight:700;letter-spacing:-0.03em;margin-bottom:20px}
.dot{width:7px;height:7px;border-radius:50%;background:var(--accent);display:inline-block}
h1{margin:0 0 10px;font-size:19px;font-weight:600;line-height:1.4}
p{margin:0 0 24px;font-size:14px;line-height:1.6;color:var(--muted)}
.btn{display:block;width:100%;padding:13px 18px;border-radius:10px;background:var(--btn-bg);color:var(--btn-ink);text-decoration:none;font-size:15px;font-weight:600}
.fallback{display:inline-block;margin-top:16px;color:var(--muted);font-size:13px;text-decoration:underline;text-underline-offset:3px}
</style>
</head>
<body>
<main>
<div class="brand">dropit<span class="dot" aria-hidden="true"></span></div>
<h1>${escapeHtml(heading)}</h1>
<p>${escapeHtml(description)}</p>
<a class="btn" href="${safeIntent}">${escapeHtml(ctaLabel)}</a>
<a class="fallback" href="${safeDropit}">如果未自动跳转，点此使用协议唤起</a>
</main>
</body>
</html>`;
}
// RHEA-190 auth step 2: while a temporary password is in use, a browser session may only
// read who it is, change the password or sign out.
const openWhileChangingPassword = new Set(['/api/me', '/api/me/password', '/api/auth/logout', '/api/auth/providers', '/api/site', '/api/version', '/api/setup', '/api/app-session']);
/** Shows that a secret is stored without revealing it (last 4 chars only for long secrets). */
function maskSecret(secret: string) {
  return secret.length >= 16 ? `••••••••${secret.slice(-4)}` : '••••••••';
}
function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new ApiError(400, 'INVALID_INPUT');
  return value;
}
function emailAddress(value: unknown): string {
  const email = string(value, 200).trim().toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) throw new ApiError(400, 'INVALID_INPUT');
  return email;
}
function personName(value: unknown): string {
  const raw = string(value, 80);
  let name = '';
  for (const char of raw) {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) continue;
    name += char;
  }
  name = name.trim();
  if (!name) throw new ApiError(400, 'INVALID_INPUT');
  return name;
}
function optionalDeviceName(value: unknown): string {
  if (value === undefined || value === null || value === '') return 'dropit App';
  return personName(value);
}
function tokenOptions(body: Record<string, unknown>, allowWeb = false) {
  const name = personName(body.name);
  const scopes = body.scopes === undefined ? ['read', 'write'] : body.scopes;
  const allowed = allowWeb ? ['read', 'write', 'web'] : ['read', 'write'];
  if (!Array.isArray(scopes) || !scopes.length || scopes.length > allowed.length ||
      scopes.some(scope => !allowed.includes(scope)) || new Set(scopes).size !== scopes.length) throw new ApiError(400, 'INVALID_INPUT');
  // A web session can do everything, so the 'web' scope only comes together with read and write.
  if (scopes.includes('web') && !(scopes.includes('read') && scopes.includes('write'))) throw new ApiError(400, 'INVALID_INPUT');
  const days = body.expiresInDays === null ? null : integer(body.expiresInDays ?? 90, 1, 3650);
  return { name, scopes: scopes as TokenScope[], lifetimeMs: days === null ? null : days * 86400000 };
}
const userCodeAlphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const userCodeHash = (value: unknown) => hash(string(value, 32).toUpperCase().replace(/[-\s]/g, ''));
function ipSummary(ip: string) {
  if (isIP(ip) === 4) return `${ip.split('.').slice(0, 3).join('.')}.0/24`;
  if (isIP(ip) === 6) return `IPv6 ${ip.split(':').filter(Boolean).slice(0, 2).join(':')}:…`;
  return 'unknown';
}
const maxQuotaBytes = limitRanges.userQuotaBytes.max;
// RHEA-190 dl: the plain filename= is what clients without RFC 5987 support use (Android's
// URLUtil.guessFileName among them). A fixed "download" there made the app save every file as
// download.bin, so keep the printable ASCII part of the real name and always its extension.
export function asciiFilename(filename: string, fallback: string) {
  const base = filename.replace(/^.*[\\/]/, '');
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot) : '';
  const safeExt = /^\.[A-Za-z0-9]{1,16}$/.test(ext) ? ext : '';
  const stem = (safeExt ? base.slice(0, dot) : base).replace(/(?:[^\x20-\x7e]|["\\%;])+/g, '_')
    .replace(/^[\s_.]+|[\s_.]+$/g, '').slice(0, 120);
  return `${/[A-Za-z0-9]/.test(stem) ? stem : fallback}${safeExt}`;
}
function contentDisposition(kind: 'attachment' | 'inline', filename: string) {
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16));
  return `${kind}; filename="${asciiFilename(filename, kind === 'inline' ? 'media' : 'download')}"; filename*=UTF-8''${encoded}`;
}
function attachmentDisposition(filename: string) {
  return contentDisposition('attachment', filename);
}

export function createBackend(options: BackendOptions = {}) {
  const config = { ...(options.config ?? loadConfig()) };
  const now = options.now ?? Date.now;
  const repo = options.repo ?? new SqliteRepository(join(config.dataDir, 'dropit.sqlite'));
  const limits = new RuntimeLimits(config, repo);
  const files = options.files ?? new DiskFileStorage(join(config.dataDir, 'files'));
  const events = options.events ?? new MemoryBroadcaster();
  const oauthEnv = options.oauthEnv ?? process.env;
  const oauthFetch = options.oauthFetch ?? fetch;
  const googleIdTokenVerifier = new GoogleIdTokenVerifier({
    jwksUrl: options.googleJwksUrl ?? oauthEnv.GOOGLE_JWKS_URL,
    request: oauthFetch,
    now,
  });
  // RHEA-190 m11: credentials saved in 设置 override the environment; a saved but
  // disabled app turns that provider off. Resolved per request so saving needs no restart.
  const oauthApps = () => {
    const env = envOAuthApps(oauthEnv);
    const stored = new Map(repo.oauthApps().map(app => [app.provider, app]));
    return supportedProviders.map(provider => {
      const db = stored.get(provider);
      const source = db ? 'database' as const : env[provider] ? 'env' as const : 'none' as const;
      const credentials = db ? { clientId: db.clientId, clientSecret: db.clientSecret } : env[provider];
      return { provider, source, db, credentials, enabled: db ? Boolean(db.enabled) : Boolean(env[provider]) };
    });
  };
  const activeProviders = (): Record<string, OAuthProvider> => {
    if (options.providers) return options.providers;
    const result: Record<string, OAuthProvider> = {};
    for (const app of oauthApps()) if (app.enabled && app.credentials)
      result[app.provider] = createOAuthProvider(app.provider, app.credentials.clientId, app.credentials.clientSecret, oauthFetch);
    return result;
  };
  const activeGoogleClientId = (): string | null => {
    if (options.providers) {
      if (!Object.hasOwn(options.providers, 'google')) return null;
      const configured = oauthApps().find(app => app.provider === 'google');
      if (configured?.enabled && configured.credentials?.clientId) return configured.credentials.clientId;
      const envId = oauthEnv.GOOGLE_CLIENT_ID?.trim();
      return envId || null;
    }
    const google = oauthApps().find(app => app.provider === 'google');
    return google?.enabled && google.credentials?.clientId ? google.credentials.clientId : null;
  };
  // RHEA-190 auth step 2 — first run. ADMIN_EMAIL + ADMIN_PASSWORD create the first admin;
  // otherwise, while no account exists, /setup needs the one-time code printed in the log.
  let bootstrappedAdmin: string | null = null;
  if (config.adminEmail && config.adminPassword && repo.userCount() === 0) {
    const user = repo.createPasswordUser({ email: config.adminEmail, name: config.adminEmail.slice(0, config.adminEmail.indexOf('@')).slice(0, 80),
      passwordHash: hashPasswordSync(config.adminPassword), now: now(), firstAdmin: true });
    bootstrappedAdmin = user.email;
  }
  let firstRunCode: string | null = repo.userCount() === 0 ? setupCode() : null;
  const setupRequired = () => {
    // The first OAuth sign-in (OAuth configured through the environment) also ends first-run mode.
    if (firstRunCode && repo.userCount() > 0) firstRunCode = null;
    return firstRunCode !== null;
  };
  const registrationPolicy = (): RegistrationPolicy => parsePolicy(repo.setting(REGISTRATION_SETTING)?.value) ?? 'invite';
  const service = new ClipboardService(config, repo, files, events, now);
  const update = options.update ?? new UpdateChecker(loadBuildInfo(process.env, readJsonFile(buildInfoPath)), loadUpdateSettings(),
    { cache: jsonFileStore(join(config.dataDir, 'update-check.json')) });
  const app = new Hono<Env>();
  const limiter = new RateLimiter(config.rateWindowMs);
  const resolveIp = clientIpResolver(config);
  const pinLockout = new PinLockout(config.pinLockFailures, config.pinLockMs);
  // RHEA-190 auth step 1 — site address (APP_ORIGIN): 管理 → 站点地址 > APP_ORIGIN env >
  // each request's own origin. Without a configured address the Origin check compares the
  // browser's Origin with the request's own scheme + Host, so a fresh docker deploy works on
  // any address while cross-site requests are still rejected.
  const resolveRequestOrigin = requestOriginResolver(config.trustProxy);
  if (config.resetOrigin && repo.setting(ORIGIN_SETTING)) {
    repo.saveSetting(ORIGIN_SETTING, null, now(), 'RESET_APP_ORIGIN');
    console.warn('RESET_APP_ORIGIN: cleared the site address saved in 管理 → 站点地址. Remove RESET_APP_ORIGIN from the environment.');
  }
  const storedOrigin = repo.setting(ORIGIN_SETTING);
  let adminOrigin = storedOrigin ? parseOrigin(storedOrigin.value) ?? '' : '';
  if (storedOrigin && !adminOrigin) console.warn('Ignoring an invalid site address saved in 管理 → 站点地址');
  const siteOrigin = () => adminOrigin || config.origin;
  const originSource = () => adminOrigin ? 'admin' as const : config.origin ? 'env' as const : 'request' as const;
  const requestOrigin = (c: Ctx) => resolveRequestOrigin({
    url: c.req.url, remote: c.get('remote') ?? 'unknown', host: c.req.header('host'),
    forwardedProto: c.req.header('x-forwarded-proto'), forwardedHost: c.req.header('x-forwarded-host'),
  });
  /** Base of absolute URLs: OAuth callback, invite / share / room links, /device. */
  const originFor = (c: Ctx) => siteOrigin() || requestOrigin(c) || 'http://localhost';
  const originAllowed = (c: Ctx, header: string | undefined) => {
    if (!header) return false;
    const pinned = siteOrigin();
    if (pinned) return header === pinned;
    const own = requestOrigin(c);
    return Boolean(own && sameOrigin(header, own));
  };
  // The 403 carries the expected address so the page can say "change it to X" instead of a bare error.
  const originRejected = (c: Ctx) => new ApiError(403, 'ORIGIN_REJECTED',
    { expected: siteOrigin() || requestOrigin(c) || '', received: c.req.header('origin') ?? '', source: originSource() });
  const callbackUrl = (c: Ctx, provider: string) => `${originFor(c)}/api/auth/${provider}/callback`;
  const describeOrigin = () => {
    const origin = siteOrigin();
    if (!origin) return "not set; each request's own address is used (same-origin check). Pin it in 管理 → 站点地址 or APP_ORIGIN.";
    return `${origin} (from ${adminOrigin ? 'the admin setting 管理 → 站点地址' : 'the APP_ORIGIN environment variable'})`;
  };
  const originWarnings = () => {
    const origin = siteOrigin();
    const warnings: string[] = [];
    if (adminOrigin && config.origin && adminOrigin !== config.origin)
      warnings.push(`APP_ORIGIN=${config.origin} is overridden by the admin setting ${adminOrigin}. Set RESET_APP_ORIGIN=1 once to clear the admin setting.`);
    if (config.production && origin.startsWith('http:'))
      warnings.push(`Site address ${origin} is plain http in production mode: session cookies are not marked Secure. Use https (a reverse proxy) when the site is reachable from the internet.`);
    if (config.production && !origin)
      warnings.push('Production mode without a site address: cookies are Secure only for requests that arrive over https. Behind an https reverse proxy set APP_ORIGIN (or 管理 → 站点地址) or TRUST_PROXY so OAuth callbacks use https.');
    return warnings;
  };
  // Production keeps __Host- / Secure cookies whenever the site is served over https. A plain
  // http deploy still gets a working (non-Secure) cookie instead of a login that silently fails.
  const secureFor = (c: Ctx) => config.production && originFor(c).startsWith('https:');
  const sessionCookieName = (c: Ctx) => secureFor(c) ? '__Host-dropit_session' : 'dropit_session';
  const flowCookieName = (c: Ctx) => secureFor(c) ? '__Secure-dropit_oauth' : 'dropit_oauth';
  const cookieFor = (c: Ctx) => ({ httpOnly: true, secure: secureFor(c), sameSite: 'Lax' as const, path: '/' });
  const consume = (c: Ctx, key: string, count: number) => {
    const retry = limiter.consume(key, count, now());
    if (retry) { c.header('Retry-After', String(retry)); throw new ApiError(429, 'RATE_LIMITED'); }
  };
  const limit = (c: Ctx, group: string, count: number, account = true) => {
    const keys = [`${group}:ip:${c.get('ip')}`];
    if (account && c.get('session')) keys.push(`${group}:user:${c.get('session')!.user.id}`);
    for (const key of keys) consume(c, key, count);
  };
  app.use('*', async (c, next) => {
    let remote: string;
    try { remote = options.remoteAddress?.(c) ?? getConnInfo(c).remote.address ?? 'unknown'; }
    catch { remote = 'unknown'; }
    c.set('remote', remote);
    c.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (secureFor(c)) c.header('Strict-Transport-Security', 'max-age=31536000');
    await next();
  });
  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const remote = c.get('remote');
    let ip: string;
    try { ip = resolveIp(remote, c.req.header('x-forwarded-for')); }
    catch { ip = remote; }
    c.set('ip', ip);
    const chunkRequest = c.req.method === 'PUT' && /^\/api\/(?:spaces|rooms)\/[^/]+\/uploads\/[^/]+\/chunks\/[^/]+$/.test(c.req.path);
    limit(c, chunkRequest ? 'chunk' : 'general', chunkRequest ? config.rateChunk : config.rateGeneral, false);
    const rawSession = getCookie(c, sessionCookieName(c));
    const authorization = c.req.header('authorization');
    if (authorization !== undefined) {
      // Any Authorization header selects machine authentication. Never fall back to cookies.
      const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization);
      const auth = match ? repo.tokenSession(hash(match[1]), now()) : undefined;
      if (!auth) { c.header('WWW-Authenticate', 'Bearer'); throw new ApiError(401, 'UNAUTHENTICATED'); }
      c.set('session', auth);
      consume(c, `${chunkRequest ? 'chunk-token' : 'token'}:${auth.bearer!.id}`, chunkRequest ? config.rateChunk : config.rateToken);
    } else {
      const browser = rawSession ? repo.session(hash(rawSession), now()) : undefined;
      if (browser) repo.touchSession(browser.sessionHash, now(), ipSummary(ip));
      c.set('session', browser);
    }
    const auth = c.get('session');
    if (auth) consume(c, `${chunkRequest ? 'chunk' : 'general'}:user:${auth.user.id}`, chunkRequest ? config.rateChunk : config.rateGeneral);
    const safe = ['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);
    const bearer = c.get('session')?.bearer;
    if (bearer && !bearer.scopes.includes(safe ? 'read' : 'write')) throw new ApiError(403, 'INSUFFICIENT_SCOPE');
    const publicDevice = c.req.method === 'POST' && ['/api/auth/device/authorize', '/api/auth/device/token', '/api/auth/app/password/login', '/api/auth/app/oauth/exchange', '/api/auth/app/google/id-token'].includes(c.req.path) &&
      !rawSession && (!c.req.header('origin') || originAllowed(c, c.req.header('origin')));
    if (!safe && !bearer && !publicDevice && !originAllowed(c, c.req.header('origin'))) throw originRejected(c);
    if (auth && auth.mustChangePassword && !openWhileChangingPassword.has(c.req.path)) throw new ApiError(403, 'PASSWORD_CHANGE_REQUIRED');
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof ApiError) {
      if (error.status === 429 && !c.res.headers.has('Retry-After')) c.header('Retry-After', '1');
      return c.json({ error: { ...error.details, code: error.code } }, error.status);
    }
    // Do not log request URLs, cookies, OAuth codes, tokens, filenames or text.
    console.error('Backend operation failed', error instanceof Error ? error.name : 'UnknownError');
    return c.json({ error: { code: 'INTERNAL_ERROR' } }, 500);
  });
  app.notFound(c => c.json({ error: { code: 'NOT_FOUND' } }, 404));
  app.get('/healthz', c => c.json({ status: 'ok' }));
  app.get('/api/version', c => c.json(update.build));
  // RHEA-190 au: Android app update check and APK download. Public on purpose (the app checks before
  // sign-in, and the APK is the AGPL app itself); the app only installs it after the SHA-256 matches.
  app.get('/api/app/android/latest', async c => {
    limit(c, 'app-update', config.rateGeneral, false);
    const release = await readAndroidRelease(androidReleaseDir(config.dataDir));
    if (!release) throw new ApiError(404, 'NO_RELEASE');
    c.header('Cache-Control', 'no-store');
    const { versionCode, versionName, notes, size, sha256, publishedAt, file } = release;
    return c.json({ versionCode, versionName, notes, size, sha256, publishedAt,
      ...(release.minVersionCode === undefined ? {} : { minVersionCode: release.minVersionCode }),
      ...(release.force === undefined ? {} : { force: release.force }),
      url: `/api/app/android/download/${encodeURIComponent(file)}` });
  });
  app.get('/api/app/android/download/:file', async c => {
    limit(c, 'app-download', config.rateUpload, false);
    const dir = androidReleaseDir(config.dataDir);
    const release = await readAndroidRelease(dir);
    if (!release || c.req.param('file') !== release.file) throw new ApiError(404, 'NO_RELEASE');
    c.header('Content-Type', 'application/vnd.android.package-archive');
    c.header('Content-Length', String(release.size));
    c.header('Content-Disposition', `attachment; filename="${release.file}"`);
    c.header('Cache-Control', 'no-store');
    return c.body(apkStream(dir, release), 200);
  });
  app.get('/api/admin/update', c => {
    service.admin(c.get('session'));
    return c.json(update.report());
  });
  app.post('/api/admin/update/check', async c => {
    service.admin(c.get('session'));
    await update.checkNow();
    return c.json(update.report());
  });
  // providers: OAuth buttons. password: email + password sign-in is always available.
  app.get('/api/auth/providers', c => {
    const googleClientId = activeGoogleClientId();
    return c.json({
      providers: Object.keys(activeProviders()),
      password: true,
      registration: registrationPolicy(),
      setupRequired: setupRequired(),
      ...(googleClientId ? { googleClientId } : {}),
    });
  });
  // Public: the login page compares this with the address bar to explain a mismatch
  // ("change APP_ORIGIN to X") before the user hits a 403. The address is in every link anyway.
  app.get('/api/site', c => c.json({ origin: siteOrigin() || null, source: originSource(), requestOrigin: requestOrigin(c) }));
  const accountSession = (c: Ctx) => {
    const auth = service.requireSession(c.get('session'));
    if (auth.bearer && !auth.bearer.scopes.includes('account')) throw new ApiError(403, 'INSUFFICIENT_SCOPE');
    return auth;
  };
  app.post('/api/tokens', async c => {
    const auth = accountSession(c);
    limit(c, 'token-create', config.rateAuth);
    const input = tokenOptions(await json(c, 2048));
    const raw = token();
    const record: AccessToken = { id: randomUUID(), userId: auth.user.id, name: input.name, scopes: input.scopes,
      createdAt: now(), lastUsedAt: null, expiresAt: input.lifetimeMs === null ? null : now() + input.lifetimeMs, revoked: 0 };
    repo.createAccessToken(record, hash(raw));
    return c.json({ ...record, token: raw }, 201);
  });
  app.get('/api/tokens', c => c.json({ tokens: repo.accessTokens(service.requireSession(c.get('session')).user.id) }));
  app.get('/api/me/share-presets', c => c.json(service.sharePresets(c.get('session'))));
  app.put('/api/me/share-presets', async c => {
    const auth = accountSession(c);
    limit(c, 'share-manage', config.rateUpload);
    return c.json(service.saveSharePresets(auth, await json(c, 2048)));
  });
  app.get('/api/shares', c => c.json(service.managedShares(accountSession(c), shareCursor(c.req.query('cursor')))));
  app.get('/api/shares/:shareId/link', c => {
    const auth = accountSession(c);
    limit(c, 'share-manage', config.rateUpload);
    c.header('Cache-Control', 'no-store');
    return c.json(service.managedShareLink(auth, c.req.param('shareId')!, originFor(c)));
  });
  app.post('/api/shares/:shareId/revoke', c => {
    limit(c, 'share-manage', config.rateUpload);
    service.revokeManagedShare(accountSession(c), c.req.param('shareId')!);
    return c.body(null, 204);
  });
  app.delete('/api/shares/:shareId', c => {
    limit(c, 'share-manage', config.rateUpload);
    service.deleteManagedShare(accountSession(c), c.req.param('shareId')!);
    return c.body(null, 204);
  });
  app.patch('/api/tokens/:id', async c => {
    const auth = accountSession(c);
    const body = await json(c, 2048);
    repo.renameAccessToken(c.req.param('id'), auth.user.id, personName(body.name));
    return c.body(null, 204);
  });
  app.delete('/api/tokens/:id', c => {
    // RHEA-190 dl: ?purge=1 removes an already revoked or expired token from the list for good.
    if (c.req.query('purge') === '1') {
      repo.deleteAccessToken(c.req.param('id'), accountSession(c).user.id, now());
      return c.body(null, 204);
    }
    repo.revokeAccessToken(c.req.param('id'), service.requireSession(c.get('session')).user.id);
    events.revalidate();
    return c.body(null, 204);
  });
  app.get('/api/admin/tokens', c => {
    service.admin(c.get('session'));
    return c.json({ tokens: repo.accessTokens(c.req.query('userId')) });
  });
  app.delete('/api/admin/tokens/:id', c => {
    service.admin(c.get('session'));
    repo.revokeAccessToken(c.req.param('id'));
    events.revalidate();
    return c.body(null, 204);
  });
  app.post('/api/auth/device/authorize', async c => {
    limit(c, 'device-authorize', config.rateAuth, false);
    const input = tokenOptions(await json(c, 2048), true);
    const deviceCode = token();
    const chars = Array.from({ length: 8 }, () => userCodeAlphabet[randomInt(userCodeAlphabet.length)]).join('');
    const userCode = `${chars.slice(0, 4)}-${chars.slice(4)}`;
    const id = randomUUID();
    repo.createDevice({ id, deviceCodeHash: hash(deviceCode), userCodeHash: userCodeHash(userCode),
      name: input.name, ipSummary: ipSummary(c.get('ip')), scopes: input.scopes, tokenLifetimeMs: input.lifetimeMs,
      expiresAt: now() + 600000, interval: 5, nextPollAt: now() + 5000, attempts: 0, status: 'pending', userId: null });
    const verificationUri = `${originFor(c)}/device`;
    return c.json({ device_code: deviceCode, user_code: userCode, verification_uri: verificationUri,
      verification_id: id, verification_uri_complete: `${verificationUri}?${new URLSearchParams({ user_code: userCode, verification_id: id })}`,
      expires_in: 600, interval: 5 });
  });
  app.post('/api/auth/device/token', async c => {
    limit(c, 'device-poll', config.rateGeneral, false);
    const body = await json(c, 2048);
    const deviceCode = string(body.device_code, 128);
    const raw = token();
    const result = repo.pollDevice(hash(deviceCode), now(), randomUUID(), hash(raw));
    if ('error' in result) return c.json(result, 400);
    return c.json({ access_token: raw, token_type: 'Bearer', scope: result.token.scopes.join(' '),
      expires_in: result.token.expiresAt === null ? null : Math.floor((result.token.expiresAt - now()) / 1000), token: result.token });
  });
  const requestedDevice = (c: Ctx, body: Record<string, unknown>) => {
    accountSession(c);
    limit(c, 'device-confirm', 5);
    const verificationId = body.verification_id === undefined ? undefined : string(body.verification_id, 64);
    const device = repo.deviceForUserCode(userCodeHash(body.user_code), verificationId, now());
    if (!device) throw new ApiError(404, 'NOT_FOUND');
    return device;
  };
  app.get('/api/auth/device', c => {
    const device = requestedDevice(c, c.req.query());
    return c.json({ name: device.name, ipSummary: device.ipSummary, scopes: device.scopes,
      expiresAt: device.expiresAt, tokenExpiresInDays: device.tokenLifetimeMs === null ? null : device.tokenLifetimeMs / 86400000 });
  });
  for (const decision of ['approve', 'deny']) app.post(`/api/auth/device/${decision}`, async c => {
    const device = requestedDevice(c, await json(c, 2048));
    repo.decideDevice(device.id, c.get('session')!.user.id, decision === 'approve', now());
    return c.body(null, 204);
  });
  const appOAuthFlows = new Map<string, { appState: string; deviceName: string; linkUserId: string | null; linkTokenId: string | null; expiresAt: number }>();
  const appOAuthCodes = new Map<string, { userId: string; deviceName: string; expiresAt: number }>();
  const appLinkTickets = new Map<string, { userId: string; provider: string; tokenId: string | null; expiresAt: number }>();
  const pruneMap = <T extends { expiresAt: number }>(map: Map<string, T>) => {
    const time = now();
    for (const [key, entry] of map) if (entry.expiresAt <= time) map.delete(key);
    if (map.size >= 10000) throw new ApiError(429, 'RATE_LIMITED');
  };
  const issueAppToken = (user: { id: string; email: string; name: string; role: 'admin' | 'user' }, deviceName: string, mustChangePassword: boolean) => {
    const scopes: TokenScope[] = user.role === 'admin' ? ['read', 'write', 'account', 'admin'] : ['read', 'write', 'account'];
    const raw = token();
    const createdAt = now();
    const expiresAt = createdAt + APP_TOKEN_MS;
    const record: AccessToken = { id: randomUUID(), userId: user.id, name: deviceName, scopes,
      createdAt, lastUsedAt: null, expiresAt, revoked: 0 };
    repo.createAccessToken(record, hash(raw));
    return { access_token: raw, token_type: 'Bearer' as const, scope: scopes.join(' '),
      expires_in: Math.floor(APP_TOKEN_MS / 1000),
      user: { id: user.id, email: user.email, name: user.name, role: user.role }, mustChangePassword };
  };
  const liveAccountToken = (userId: string, tokenId: string) =>
    repo.accessTokens(userId).some(t => t.id === tokenId && !t.revoked && t.scopes.includes('account') && (t.expiresAt === null || t.expiresAt > now()));
  const appRedirectResponse = (c: Ctx, params: Record<string, string>, kind: 'login' | 'link' | 'error') => {
    const query = new URLSearchParams(params).toString();
    const dropitUrl = `${APP_OAUTH_REDIRECT}?${query}`;
    if (c.req.header('accept')?.toLowerCase().includes('text/html')) {
      const intentUrl = `intent://auth/callback?${query}#Intent;scheme=dropit;package=${APP_ANDROID_PACKAGE};end`;
      c.header('Cache-Control', 'no-store');
      c.header('Referrer-Policy', 'no-referrer');
      return c.html(renderAppOAuthBridgeHtml(dropitUrl, intentUrl, kind), 200);
    }
    return c.redirect(dropitUrl);
  };
  const oauthFailure = (c: Ctx, error: unknown, appState?: string) => {
    const code = error instanceof ApiError && oauthBrowserErrors.has(error.code) ? error.code : 'INTERNAL_ERROR';
    if (appState) return appRedirectResponse(c, { error: code, state: appState }, 'error');
    return c.redirect(`${originFor(c)}/login?error=${code}`);
  };
  app.post('/api/auth/app/password/login', async c => {
    limit(c, 'auth', config.rateAuth, false);
    const body = await json(c, 4096);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = body.password;
    if (!email || email.length > 200 || typeof password !== 'string' || !password || password.length > PASSWORD_MAX) throw new ApiError(400, 'INVALID_INPUT');
    const deviceName = optionalDeviceName(body.deviceName);
    consume(c, `auth:email:${hash(email)}`, config.rateAuth);
    const inviteHash = optionalInvite(body.invite);
    const account = repo.passwordAccount(email);
    const ok = await verifyPassword(password, account?.passwordHash);
    if (!account || !ok) throw new ApiError(401, 'INVALID_CREDENTIALS');
    if (account.disabled) throw new ApiError(403, 'USER_DISABLED');
    if (inviteHash) repo.acceptInvite(inviteHash, account.id, now());
    if (account.pending) repo.activate(account.id);
    return c.json(issueAppToken(account, deviceName, Boolean(account.mustChangePassword)));
  });
  app.post('/api/auth/app/oauth/exchange', async c => {
    limit(c, 'auth', config.rateAuth, false);
    const body = await json(c, 2048);
    const rawCode = string(body.code, 128);
    const overrideName = body.deviceName === undefined || body.deviceName === null || body.deviceName === '' ? undefined : personName(body.deviceName);
    const key = RAW_TOKEN_PATTERN.test(rawCode) ? hash(rawCode) : null;
    const entry = key ? appOAuthCodes.get(key) : undefined;
    if (key) appOAuthCodes.delete(key);
    if (!entry || entry.expiresAt <= now()) throw new ApiError(401, 'OAUTH_CODE_INVALID');
    const user = repo.userById(entry.userId);
    if (!user || user.pending) throw new ApiError(401, 'OAUTH_CODE_INVALID');
    if (user.disabled) throw new ApiError(403, 'USER_DISABLED');
    return c.json(issueAppToken(user, overrideName ?? entry.deviceName, Boolean(user.mustChangePassword)));
  });
  app.post('/api/auth/app/google/id-token', async c => {
    limit(c, 'auth', config.rateAuth, false);
    const googleClientId = activeGoogleClientId();
    if (!googleClientId) throw new ApiError(404, 'PROVIDER_UNAVAILABLE');
    const body = await json(c, 8192);
    const idToken = string(body.idToken, 8192);
    const deviceName = optionalDeviceName(body.deviceName);
    const inviteHash = optionalInvite(body.invite);
    const identity = await googleIdTokenVerifier.verify(idToken, googleClientId);
    consume(c, `auth:identity:${hash(`google:${identity.subject}`)}`, config.rateAuth);
    const resolved = repo.oauthUser(identity, inviteHash, config.adminEmails, now(), registrationPolicy());
    const user = repo.userById(resolved.id);
    if (!user || user.pending) throw new ApiError(401, 'UNAUTHENTICATED');
    if (user.disabled) throw new ApiError(403, 'USER_DISABLED');
    return c.json(issueAppToken(user, deviceName, Boolean(user.mustChangePassword)));
  });
  app.post('/api/me/identities/:provider/app-link', async c => {
    const auth = accountSession(c);
    limit(c, 'identity', config.rateAuth);
    const providerName = c.req.param('provider');
    const providers = activeProviders();
    if (!Object.hasOwn(providers, providerName)) throw new ApiError(404, 'PROVIDER_UNAVAILABLE');
    const body = c.req.header('content-type')?.startsWith('application/json') ? await json(c, 2048) : {};
    const requestedState = body.appState ?? body.app_state;
    let appState: string;
    if (requestedState === undefined || requestedState === null || requestedState === '') {
      appState = token();
    } else if (typeof requestedState === 'string' && APP_STATE_PATTERN.test(requestedState)) {
      appState = requestedState;
    } else {
      throw new ApiError(400, 'INVALID_INPUT');
    }
    pruneMap(appLinkTickets);
    const raw = token();
    appLinkTickets.set(hash(raw), { userId: auth.user.id, provider: providerName, tokenId: auth.bearer?.id ?? null, expiresAt: now() + 60000 });
    const path = `/api/auth/${providerName}?${new URLSearchParams({ link_ticket: raw, app_redirect: APP_OAUTH_REDIRECT, app_state: appState })}`;
    return c.json({ ticket: raw, state: appState, path, url: `${originFor(c)}${path}`, expires_in: 60 });
  });
  app.get('/api/auth/:provider', c => {
    limit(c, 'auth', config.rateAuth, false);
    const providerName = c.req.param('provider');
    const providers = activeProviders();
    const provider = Object.hasOwn(providers, providerName) ? providers[providerName] : undefined;
    if (!provider) throw new ApiError(404, 'PROVIDER_UNAVAILABLE');
    const appRedirect = c.req.query('app_redirect');
    const appState = c.req.query('app_state');
    const rawDeviceName = c.req.query('device_name');
    const linkTicket = c.req.query('link_ticket');
    let appMode: { appState: string; deviceName: string; linkTokenId: string | null } | null = null;
    if (appRedirect !== undefined) {
      if (appRedirect !== APP_OAUTH_REDIRECT) throw new ApiError(400, 'INVALID_APP_REDIRECT');
      if (!appState || !APP_STATE_PATTERN.test(appState)) throw new ApiError(400, 'INVALID_INPUT');
      appMode = { appState, deviceName: optionalDeviceName(rawDeviceName), linkTokenId: null };
    } else if (appState !== undefined || rawDeviceName !== undefined || linkTicket !== undefined) {
      throw new ApiError(400, 'INVALID_INPUT');
    }
    // ?link=1 binds this provider to the signed-in browser account; ?link_ticket=... binds in App mode.
    let linkUserId: string | null = null;
    if (linkTicket !== undefined) {
      if (c.req.query('link') !== undefined) throw new ApiError(400, 'INVALID_INPUT');
      const ticketKey = RAW_TOKEN_PATTERN.test(linkTicket) ? hash(linkTicket) : null;
      const entry = ticketKey ? appLinkTickets.get(ticketKey) : undefined;
      if (ticketKey) appLinkTickets.delete(ticketKey);
      const user = entry ? repo.userById(entry.userId) : undefined;
      const tokenOk = !entry?.tokenId || liveAccountToken(entry.userId, entry.tokenId);
      if (!entry || entry.expiresAt <= now() || entry.provider !== providerName || !user || user.disabled || user.pending || !tokenOk) {
        return appRedirectResponse(c, { error: 'UNAUTHENTICATED', state: appMode!.appState }, 'error');
      }
      linkUserId = entry.userId;
      appMode!.linkTokenId = entry.tokenId;
    } else if (c.req.query('link') !== undefined) {
      const auth = c.get('session');
      if (!auth || auth.bearer) {
        if (appMode) return appRedirectResponse(c, { error: 'UNAUTHENTICATED', state: appMode.appState }, 'error');
        return c.redirect(`${originFor(c)}/login?error=UNAUTHENTICATED`);
      }
      linkUserId = auth.user.id;
    }
    const invite = linkUserId ? undefined : c.req.query('invite');
    const inviteHash = invite ? hash(invite) : null;
    const liveInvite = inviteHash ? repo.invite(inviteHash, now()) : undefined;
    // Invite-first applies after the installation has an account. An unknown
    // token must not stop the first sign-up while the users table is empty.
    if (inviteHash && !liveInvite && repo.users().length > 0) {
      if (appMode) return appRedirectResponse(c, { error: 'INVITE_INVALID', state: appMode.appState }, 'error');
      return c.redirect(`${originFor(c)}/login?error=INVITE_INVALID`);
    }
    const state = token();
    const browser = token();
    const verifier = token();
    const stateHash = hash(state);
    if (appMode) {
      pruneMap(appOAuthFlows);
      appOAuthFlows.set(stateHash, { appState: appMode.appState, deviceName: appMode.deviceName, linkUserId, linkTokenId: appMode.linkTokenId, expiresAt: now() + 600000 });
    }
    repo.saveFlow({ stateHash, browserHash: hash(browser), provider: providerName, verifier,
      inviteHash: liveInvite ? inviteHash : null, expiresAt: now() + 600000, linkUserId });
    setCookie(c, flowCookieName(c), browser, { ...cookieFor(c), path: '/api/auth', maxAge: 600 });
    return c.redirect(provider.authorizationUrl(state, hash(verifier), callbackUrl(c, providerName)));
  });
  app.get('/api/auth/:provider/callback', async c => {
    let linking = false;
    let appFlow: { appState: string; deviceName: string; linkUserId: string | null; linkTokenId: string | null; expiresAt: number } | undefined;
    try {
      limit(c, 'auth', config.rateAuth, false);
      const providerName = c.req.param('provider');
      const providers = activeProviders();
      const provider = Object.hasOwn(providers, providerName) ? providers[providerName] : undefined;
      const state = c.req.query('state');
      const browser = getCookie(c, flowCookieName(c));
      if (!provider || !state || !browser) throw new ApiError(400, 'OAUTH_STATE_INVALID');
      const stateHash = hash(state);
      const flow = repo.consumeFlow(stateHash, hash(browser), providerName, now());
      if (!flow) throw new ApiError(400, 'OAUTH_STATE_INVALID');
      appFlow = appOAuthFlows.get(stateHash);
      appOAuthFlows.delete(stateHash);
      deleteCookie(c, flowCookieName(c), { ...cookieFor(c), path: '/api/auth' });
      linking = Boolean(flow.linkUserId);
      const code = c.req.query('code');
      // Provider error text stays off the redirect. Only a fixed code is shown.
      if (!code || code.length > 4096 || c.req.query('error')) throw new ApiError(400, 'OAUTH_DENIED');
      const identity = await provider.exchange(code, flow.verifier, callbackUrl(c, providerName));
      if (identity.provider !== providerName) throw new ApiError(400, 'OAUTH_PROVIDER_ERROR');
      const retry = limiter.consume(`auth:identity:${hash(`${providerName}:${identity.subject}`)}`, config.rateAuth, now());
      if (retry) { c.header('Retry-After', String(retry)); throw new ApiError(429, 'RATE_LIMITED'); }
      // A completed exchange proves id, secret and the registered callback URL.
      if (!options.providers && repo.oauthApps().some(app => app.provider === providerName)) repo.recordOAuthCheck(providerName, true, 'LOGIN_OK', now());
      if (flow.linkUserId) {
        if (appFlow) {
          if (appFlow.linkUserId !== flow.linkUserId) throw new ApiError(401, 'UNAUTHENTICATED');
          if (appFlow.linkTokenId && !liveAccountToken(flow.linkUserId, appFlow.linkTokenId)) throw new ApiError(401, 'UNAUTHENTICATED');
          const added = repo.linkIdentity(flow.linkUserId, identity, now());
          return appRedirectResponse(c, { linked: providerName, state: appFlow.appState, ...(added ? {} : { already: '1' }) }, 'link');
        }
        const auth = c.get('session');
        // The browser that started the bind must still be signed in as the same user.
        if (!auth || auth.bearer || auth.user.id !== flow.linkUserId) throw new ApiError(401, 'UNAUTHENTICATED');
        const added = repo.linkIdentity(auth.user.id, identity, now());
        return c.redirect(`${originFor(c)}/settings?${new URLSearchParams({ linked: providerName, ...(added ? {} : { already: '1' }) })}#login-methods`);
      }
      if (appFlow) {
        const user = repo.oauthUser(identity, flow.inviteHash, config.adminEmails, now(), registrationPolicy());
        pruneMap(appOAuthCodes);
        const exchangeCode = token();
        appOAuthCodes.set(hash(exchangeCode), { userId: user.id, deviceName: appFlow.deviceName, expiresAt: now() + 60000 });
        return appRedirectResponse(c, { code: exchangeCode, state: appFlow.appState }, 'login');
      }
      const session = token();
      repo.login(identity, flow.inviteHash, config.adminEmails, hash(session), now() + config.sessionMs, now(),
        { userAgent: c.req.header('user-agent') ?? null, ipSummary: ipSummary(c.get('ip')) }, registrationPolicy());
      setCookie(c, sessionCookieName(c), session, { ...cookieFor(c), maxAge: Math.floor(config.sessionMs / 1000) });
      return c.redirect(`${originFor(c)}/`);
    } catch (error) {
      if (appFlow) return oauthFailure(c, error, appFlow.appState);
      if (linking) {
        const code = error instanceof ApiError && oauthBrowserErrors.has(error.code) ? error.code : 'INTERNAL_ERROR';
        return c.redirect(`${originFor(c)}/settings?link_error=${code}#login-methods`);
      }
      return oauthFailure(c, error);
    }
  });
  // RHEA-190 auth step 2: email + password, first-run setup, password changes and resets.
  const startSession = (c: Ctx, userId: string) => {
    const session = token();
    repo.createSession(userId, hash(session), now() + config.sessionMs, now(),
      { userAgent: c.req.header('user-agent') ?? null, ipSummary: ipSummary(c.get('ip')) });
    setCookie(c, sessionCookieName(c), session, { ...cookieFor(c), maxAge: Math.floor(config.sessionMs / 1000) });
  };
  // RHEA-190 ui: the Android app shows the full web UI inside its own WebView. A device token that was
  // approved with the 'web' scope can be traded for a one-time ticket (60 s, kept in memory, hashed);
  // opening /api/app-session?ticket=… in the app's WebView sets a normal browser session cookie,
  // so the user does not have to sign in a second time. An existing browser session is kept as is
  // (same or another account), so a ticket link cannot swap a signed-in browser to another account.
  const appTickets = new Map<string, { userId: string; tokenId: string; expiresAt: number }>();
  app.post('/api/app-session/ticket', c => {
    const auth = service.requireSession(c.get('session'));
    if (!auth.bearer) throw new ApiError(403, 'BEARER_REQUIRED');
    if (!auth.bearer.scopes.includes('web')) throw new ApiError(403, 'INSUFFICIENT_SCOPE');
    limit(c, 'app-session', config.rateAuth);
    for (const [key, entry] of appTickets) if (entry.expiresAt <= now()) appTickets.delete(key);
    if (appTickets.size >= 10000) throw new ApiError(429, 'RATE_LIMITED');
    const raw = token();
    appTickets.set(hash(raw), { userId: auth.user.id, tokenId: auth.bearer.id, expiresAt: now() + 60000 });
    return c.json({ ticket: raw, path: `/api/app-session?${new URLSearchParams({ ticket: raw })}`, expires_in: 60 });
  });
  app.get('/api/app-session', c => {
    limit(c, 'auth', config.rateAuth, false);
    const raw = c.req.query('ticket') ?? '';
    const key = /^[A-Za-z0-9_-]{43}$/.test(raw) ? hash(raw) : null;
    const entry = key ? appTickets.get(key) : undefined;
    if (key) appTickets.delete(key);
    const live = entry && entry.expiresAt > now() && repo.accessTokens(entry.userId)
      .some(t => t.id === entry.tokenId && !t.revoked && t.scopes.includes('web') && (t.expiresAt === null || t.expiresAt > now()));
    if (!entry || !live) return c.redirect('/login?error=APP_SESSION_EXPIRED');
    const current = c.get('session');
    if (!current || current.bearer) startSession(c, entry.userId);
    return c.redirect('/');
  });
  const optionalInvite = (value: unknown) => {
    if (value === undefined || value === null || value === '') return null;
    return hash(string(value, 128));
  };
  const nameFor = (value: unknown, email: string) =>
    value === undefined || value === null || value === '' ? email.slice(0, email.indexOf('@')).slice(0, 80) : personName(value);
  app.get('/api/setup', c => c.json({ required: setupRequired(), providers: Object.keys(activeProviders()) }));
  app.post('/api/setup', async c => {
    limit(c, 'setup', config.rateAuth, false);
    // A global budget on top of the per-IP one: the 8-character code cannot be brute forced from many addresses.
    consume(c, 'setup:global', config.rateAuth * 5);
    if (!setupRequired()) throw new ApiError(409, 'SETUP_DONE');
    const body = await json(c, 4096);
    if (!sameSetupCode(body.code, firstRunCode!)) throw new ApiError(403, 'SETUP_CODE_INVALID');
    const email = emailAddress(body.email);
    const password = checkPassword(body.password);
    const user = repo.createPasswordUser({ email, name: nameFor(body.name, email), passwordHash: await hashPassword(password), now: now(), firstAdmin: true });
    firstRunCode = null;
    console.info(`dropit: first admin ${user.email} created through /setup`);
    startSession(c, user.id);
    return c.json({ user, mustChangePassword: false }, 201);
  });
  app.post('/api/auth/password/login', async c => {
    limit(c, 'auth', config.rateAuth, false);
    const body = await json(c, 4096);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = body.password;
    if (!email || email.length > 200 || typeof password !== 'string' || !password || password.length > PASSWORD_MAX) throw new ApiError(400, 'INVALID_INPUT');
    // Per-address budget too, so one account cannot be guessed from many IPs at full speed.
    consume(c, `auth:email:${hash(email)}`, config.rateAuth);
    const inviteHash = optionalInvite(body.invite);
    const account = repo.passwordAccount(email);
    const ok = await verifyPassword(password, account?.passwordHash);
    if (!account || !ok) throw new ApiError(401, 'INVALID_CREDENTIALS');
    if (account.disabled) throw new ApiError(403, 'USER_DISABLED');
    if (inviteHash) repo.acceptInvite(inviteHash, account.id, now());
    if (account.pending) repo.activate(account.id);
    startSession(c, account.id);
    return c.json({ user: { id: account.id, email: account.email, name: account.name, role: account.role }, mustChangePassword: Boolean(account.mustChangePassword) });
  });
  app.post('/api/auth/password/register', async c => {
    limit(c, 'auth', config.rateAuth, false);
    const body = await json(c, 4096);
    if (setupRequired()) throw new ApiError(409, 'SETUP_REQUIRED');
    const email = emailAddress(body.email);
    const password = checkPassword(body.password);
    const inviteHash = optionalInvite(body.invite);
    const policy = registrationPolicy();
    if (policy === 'closed') throw new ApiError(403, 'REGISTRATION_CLOSED');
    if (policy === 'invite' && !inviteHash) throw new ApiError(403, 'INVITATION_REQUIRED');
    const user = repo.createPasswordUser({ email, name: nameFor(body.name, email), passwordHash: await hashPassword(password), now: now(), inviteHash, policy });
    startSession(c, user.id);
    return c.json({ user, mustChangePassword: false }, 201);
  });
  app.put('/api/me/password', async c => {
    const auth = accountSession(c);
    limit(c, 'password', config.rateAuth);
    const body = await json(c, 4096);
    const next = checkPassword(body.newPassword);
    const state = repo.passwordState(auth.user.id);
    if (!state) throw new ApiError(401, 'UNAUTHENTICATED');
    // OAuth-only accounts may add a password without one; everyone else proves the current one.
    if (state.passwordHash) {
      const current = typeof body.currentPassword === 'string' && body.currentPassword.length <= PASSWORD_MAX ? body.currentPassword : '';
      if (!await verifyPassword(current, state.passwordHash)) throw new ApiError(400, 'CURRENT_PASSWORD_INVALID');
      if (current === next) throw new ApiError(400, 'PASSWORD_UNCHANGED');
    }
    repo.setPassword(auth.user.id, await hashPassword(next), false, now());
    // Other browsers signed in with the old password are signed out.
    const revoked = repo.revokeOtherSessions(auth.user.id, auth.sessionHash);
    events.revalidate();
    return c.json({ hasPassword: true, mustChangePassword: false, revokedSessions: revoked });
  });
  // RHEA-190 m11: 登录方式 — several providers on one account.
  app.get('/api/me/identities', c => {
    const auth = accountSession(c);
    return c.json({ identities: repo.identities(auth.user.id), available: Object.keys(activeProviders()) });
  });
  app.delete('/api/me/identities/:provider', c => {
    const auth = accountSession(c);
    limit(c, 'identity', config.rateAuth);
    repo.unlinkIdentity(auth.user.id, c.req.param('provider'));
    return c.body(null, 204);
  });
  // RHEA-190 m11: OAuth app configuration (admins). Secrets are write-only.
  const oauthView = (c: Ctx) => ({ origin: originFor(c), providers: oauthApps().map(app => ({
    provider: app.provider, label: providerInfo[app.provider].label,
    consoleUrl: providerInfo[app.provider].consoleUrl, docsUrl: providerInfo[app.provider].docsUrl,
    callbackUrl: callbackUrl(c, app.provider), homepageUrl: originFor(c),
    source: app.source, enabled: app.enabled, active: Object.hasOwn(activeProviders(), app.provider),
    clientId: app.credentials?.clientId ?? '', secretSet: Boolean(app.credentials?.clientSecret),
    secretHint: app.credentials?.clientSecret ? maskSecret(app.credentials.clientSecret) : null,
    envConfigured: Boolean(envOAuthApps(oauthEnv)[app.provider]),
    updatedAt: app.db?.updatedAt ?? null,
    check: app.db?.checkedAt ? { at: app.db.checkedAt, ok: Boolean(app.db.checkOk), code: app.db.checkCode } : null,
  })) });
  const oauthProviderParam = (c: Ctx) => {
    const provider = c.req.param('provider') ?? '';
    if (!isSupportedProvider(provider)) throw new ApiError(404, 'PROVIDER_UNSUPPORTED');
    return provider;
  };
  const adminBrowser = (c: Ctx) => service.admin(c.get('session'));
  app.get('/api/admin/oauth', c => { adminBrowser(c); return c.json(oauthView(c)); });
  app.put('/api/admin/oauth/:provider', async c => {
    const auth = adminBrowser(c);
    limit(c, 'oauth-config', config.rateAuth);
    const provider = oauthProviderParam(c);
    const body = await json(c, 4096);
    const clientId = string(typeof body.clientId === 'string' ? body.clientId.trim() : body.clientId, 256);
    if (!/^[A-Za-z0-9._\-]+$/.test(clientId)) throw new ApiError(400, 'INVALID_CLIENT_ID');
    let clientSecret: string | null = null;
    if (body.clientSecret !== undefined && body.clientSecret !== null && body.clientSecret !== '') {
      clientSecret = string(typeof body.clientSecret === 'string' ? body.clientSecret.trim() : body.clientSecret, 512);
      if (/\s/.test(clientSecret)) throw new ApiError(400, 'INVALID_INPUT');
    }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new ApiError(400, 'INVALID_INPUT');
    // Keeping the secret falls back to the environment one when the app is first copied from env.
    if (clientSecret === null && !repo.oauthApps().some(app => app.provider === provider)) {
      clientSecret = envOAuthApps(oauthEnv)[provider]?.clientSecret ?? null;
    }
    repo.saveOAuthApp({ provider, clientId, clientSecret, enabled: body.enabled !== false, now: now(), actor: auth.user.email });
    return c.json(oauthView(c));
  });
  app.delete('/api/admin/oauth/:provider', c => {
    adminBrowser(c);
    limit(c, 'oauth-config', config.rateAuth);
    repo.deleteOAuthApp(oauthProviderParam(c));
    return c.json(oauthView(c));
  });
  app.post('/api/admin/oauth/:provider/verify', async c => {
    adminBrowser(c);
    limit(c, 'oauth-verify', 10);
    const provider = oauthProviderParam(c);
    const app = oauthApps().find(entry => entry.provider === provider)!;
    if (!app.credentials) throw new ApiError(400, 'PROVIDER_UNAVAILABLE');
    const result = await checkOAuthCredentials(provider, app.credentials.clientId, app.credentials.clientSecret, callbackUrl(c, provider), oauthFetch);
    if (app.db) repo.recordOAuthCheck(provider, result.ok, result.code, now());
    return c.json({ ...result, checkedAt: now(), source: app.source, ...oauthView(c) });
  });
  // RHEA-190 auth step 1: 管理 → 站点地址. Admin setting > APP_ORIGIN > request's own origin.
  const siteView = (c: Ctx) => {
    const row = repo.setting(ORIGIN_SETTING);
    return {
      origin: siteOrigin() || null, source: originSource(), adminOrigin: adminOrigin || null, envOrigin: config.origin || null,
      requestOrigin: requestOrigin(c), effectiveOrigin: originFor(c), production: config.production, secureCookies: secureFor(c),
      trustProxy: config.trustProxy.length > 0, updatedAt: row?.updatedAt ?? null, updatedBy: row?.updatedBy ?? null,
      callbacks: supportedProviders.map(provider => ({ provider, label: providerInfo[provider].label, url: callbackUrl(c, provider) })),
    };
  };
  app.get('/api/admin/site', c => { adminBrowser(c); return c.json(siteView(c)); });
  app.put('/api/admin/site', async c => {
    const auth = adminBrowser(c);
    limit(c, 'site-config', config.rateAuth);
    const body = await json(c, 2048);
    if (body.confirm !== undefined && typeof body.confirm !== 'boolean') throw new ApiError(400, 'INVALID_INPUT');
    let next = '';
    if (body.origin !== null && body.origin !== '' && body.origin !== undefined) {
      if (typeof body.origin !== 'string') throw new ApiError(400, 'INVALID_INPUT');
      next = parseOrigin(body.origin) ?? '';
      if (!next) throw new ApiError(400, 'INVALID_ORIGIN');
    } else if (body.origin === undefined) throw new ApiError(400, 'INVALID_INPUT');
    // An address other than the one this browser is using makes the very next request fail the
    // Origin check (and OAuth return elsewhere), so that needs an explicit confirm.
    const effective = next || config.origin;
    const current = c.req.header('origin') ?? '';
    if (effective && effective !== current && body.confirm !== true)
      throw new ApiError(409, 'ORIGIN_CONFIRM_REQUIRED', { origin: effective, current });
    repo.saveSetting(ORIGIN_SETTING, next || null, now(), auth.user.email);
    adminOrigin = next;
    console.info(`Site address ${next ? 'saved' : 'cleared'} in 管理 → 站点地址; APP_ORIGIN is now ${describeOrigin()}`);
    return c.json(siteView(c));
  });
  app.get('/api/me', c => {
    const auth = service.requireSession(c.get('session'));
    const password = repo.passwordState(auth.user.id);
    return c.json({ user: auth.user, hasPassword: Boolean(password?.passwordHash), mustChangePassword: Boolean(password?.mustChangePassword), usedBytes: repo.usage(auth.user.id), reservedBytes: repo.reservedBytes(auth.user.id, now()),
      quotaBytes: repo.quotaOverride(auth.user.id) ?? config.userQuotaBytes,
      maxFileBytes: config.maxFileBytes, maxTextBytes: config.maxTextBytes, retentionMs: config.retentionMs,
      maxShareItems: config.maxShareItems });
  });
  app.post('/api/auth/logout', c => {
    const auth = service.requireSession(c.get('session'));
    if (auth.bearer) repo.revokeAccessToken(auth.bearer.id, auth.user.id);
    else repo.logout(auth.sessionHash);
    events.revalidate();
    if (!auth.bearer) deleteCookie(c, sessionCookieName(c), cookieFor(c));
    return c.body(null, 204);
  });
  // RHEA-190 r4: 登录设备. Each browser login is listed with a readable name and
  // can be signed out on its own. Only cookie sessions may manage sessions; a
  // bearer token cannot sign browsers out (tokens are managed under 令牌).
  const socketsBySession = new Map<string, number>();
  const sessionView = (row: BrowserSession, currentId: string | undefined, online: boolean) => {
    const agent = describeAgent(row.userAgent);
    return { id: row.id, current: row.id === currentId, online, createdAt: row.createdAt, lastSeenAt: row.lastSeenAt,
      expiresAt: row.expiresAt, ipSummary: row.ipSummary, browser: agent.browser, os: agent.os, device: row.device };
  };
  const listSessions = (userId: string, auth: Session) => {
    const onlineIds = new Set<string>();
    for (const [sessionHash, count] of socketsBySession) if (count > 0) {
      const live = repo.session(sessionHash, now());
      if (live?.sessionId && live.user.id === userId) onlineIds.add(live.sessionId);
    }
    return repo.browserSessions(userId, now()).map(row => sessionView(row, auth.sessionId, onlineIds.has(row.id)));
  };
  app.get('/api/sessions', c => {
    const auth = accountSession(c);
    return c.json({ sessions: listSessions(auth.user.id, auth) });
  });
  app.delete('/api/sessions/:id', c => {
    const auth = accountSession(c);
    limit(c, 'session-revoke', config.rateAuth);
    const removed = repo.revokeSession(c.req.param('id'), auth.user.id);
    events.revalidate();
    if (removed === auth.sessionHash) deleteCookie(c, sessionCookieName(c), cookieFor(c));
    return c.body(null, 204);
  });
  app.post('/api/sessions/revoke-others', c => {
    const auth = accountSession(c);
    limit(c, 'session-revoke', config.rateAuth);
    const revoked = repo.revokeOtherSessions(auth.user.id, auth.sessionHash);
    events.revalidate();
    return c.json({ revoked });
  });
  app.get('/api/admin/users/:id/sessions', c => {
    const auth = service.admin(c.get('session'));
    if (!repo.users().some(user => user.id === c.req.param('id'))) throw new ApiError(404, 'NOT_FOUND');
    return c.json({ sessions: listSessions(c.req.param('id'), auth) });
  });
  app.delete('/api/admin/sessions/:id', c => {
    const auth = service.admin(c.get('session'));
    const removed = repo.revokeSession(c.req.param('id'));
    events.revalidate();
    if (removed === auth.sessionHash) deleteCookie(c, sessionCookieName(c), cookieFor(c));
    return c.body(null, 204);
  });
  app.get('/api/invites/:token', c => {
    limit(c, 'invite', config.rateInvite);
    const invite = repo.invite(hash(c.req.param('token')), now());
    if (!invite) throw new ApiError(404, 'NOT_FOUND');
    if (invite.joinSpace === 0) {
      const inviter = repo.users().find(user => user.id === invite.createdBy);
      return c.json({ personal: true, spaceName: null, inviterName: inviter?.name ?? null, expiresAt: invite.expiresAt, remainingUses: invite.maxUses - invite.uses });
    }
    const space = repo.space(invite.spaceId)!;
    const inviter = repo.users().find(user => user.id === invite.createdBy);
    const session = c.get('session');
    // RHEA-190 m50: who invites, with which role, and whether the invite can open registration (only admins' can).
    return c.json({ personal: false, spaceName: space.name, expiresAt: invite.expiresAt, remainingUses: invite.maxUses - invite.uses,
      inviterName: inviter?.name ?? null, role: invite.role ?? 'editor', canRegister: Boolean(invite.creatorAdmin) || registrationPolicy() === 'open',
      member: session ? repo.isMember(invite.spaceId, session.user.id) : false, spaceId: session && repo.isMember(invite.spaceId, session.user.id) ? invite.spaceId : null });
  });
  // RHEA-190 m50: a signed-in user accepts a space invite (joins with the invite's role).
  app.post('/api/invites/:token/accept', c => {
    const auth = service.requireSession(c.get('session'));
    limit(c, 'invite', config.rateInvite);
    const tokenHash = hash(c.req.param('token'));
    const invite = repo.invite(tokenHash, now());
    if (!invite || invite.joinSpace === 0) throw new ApiError(403, 'INVITE_INVALID');
    repo.acceptInvite(tokenHash, auth.user.id, now());
    return c.json({ spaceId: invite.spaceId, role: repo.memberRole(invite.spaceId, auth.user.id) });
  });
  const effectiveQuota = (userId: string) => repo.quotaOverride(userId) ?? config.userQuotaBytes;
  app.get('/api/admin/users', c => {
    service.admin(c.get('session'));
    const activeSpaceInvites = repo.activeSpaceInvitesByUser(now());
    return c.json({ users: repo.users().map(user => ({
      // RHEA-192 m17: inviteLimit only caps open space invites now (registration invites are admin-only, uncapped).
      inviteLimit: user.inviteLimit, inviteLimitEffective: user.inviteLimit ?? DEFAULT_SPACE_INVITE_LIMIT,
      // RHEA-190 m50: 空间邀请 column: may this user invite people into their space, and how many invites are open now.
      spaceInvitesEnabled: user.role === 'admin' || (user.inviteLimit ?? DEFAULT_SPACE_INVITE_LIMIT) > 0,
      activeSpaceInvites: activeSpaceInvites.get(user.id) ?? 0,
      id: user.id, email: user.email, name: user.name, role: user.role, disabled: user.disabled,
      pending: user.pending, createdAt: user.createdAt, usedBytes: user.usedBytes,
      quotaBytes: user.quotaBytes ?? config.userQuotaBytes, quotaOverride: user.quotaBytes,
      hasPassword: Boolean(user.hasPassword), mustChangePassword: Boolean(user.mustChangePassword),
      providers: user.providers ? user.providers.split(',').sort() : [],
    })) });
  });
  // RHEA-190 auth step 2: 重置密码. A temporary password shown once; the user must change it at next sign-in.
  const resetPassword = async (userId: string) => {
    const temporary = temporaryPassword();
    repo.setPassword(userId, await hashPassword(temporary), true, now());
    return temporary;
  };
  app.post('/api/admin/users/:id/password', async c => {
    const auth = adminBrowser(c);
    limit(c, 'password-reset', config.rateAuth);
    const id = c.req.param('id');
    if (!repo.users().some(user => user.id === id)) throw new ApiError(404, 'NOT_FOUND');
    const temporary = await resetPassword(id);
    if (id === auth.user.id) repo.revokeOtherSessions(id, auth.sessionHash);
    else repo.revokeSessions(id);
    events.revalidate();
    return c.json({ temporaryPassword: temporary, mustChangePassword: true });
  });
  // RHEA-190 auth step 2: 管理 → 注册. closed / invite (default) / open.
  const registrationView = () => {
    const row = repo.setting(REGISTRATION_SETTING);
    return { policy: registrationPolicy(), default: 'invite', updatedAt: row?.updatedAt ?? null, updatedBy: row?.updatedBy ?? null };
  };
  app.get('/api/admin/registration', c => { adminBrowser(c); return c.json(registrationView()); });
  app.put('/api/admin/registration', async c => {
    const auth = adminBrowser(c);
    limit(c, 'registration-config', config.rateAuth);
    const body = await json(c, 1024);
    // RHEA-192 m17: `userInvites` (ordinary users inviting to register) no longer exists; only the policy is editable.
    const policy = parsePolicy(body.policy);
    if (!policy) throw new ApiError(400, 'INVALID_INPUT');
    repo.saveSetting(REGISTRATION_SETTING, policy, now(), auth.user.email);
    return c.json(registrationView());
  });
  app.post('/api/admin/users', async c => {
    service.admin(c.get('session'));
    const body = await json(c, 2048);
    const email = emailAddress(body.email);
    const name = body.name === undefined ? email.slice(0, email.indexOf('@')).slice(0, 80) : personName(body.name);
    let role: 'admin' | 'user' = 'user';
    if (body.role !== undefined) {
      if (body.role !== 'admin' && body.role !== 'user') throw new ApiError(400, 'INVALID_INPUT');
      role = body.role;
    }
    // Configured bootstrap addresses are admins at creation, including pre-provision.
    if (config.adminEmails.includes(email)) role = 'admin';
    const quotaBytes = body.quotaBytes === undefined ? null : integer(body.quotaBytes, 1, maxQuotaBytes);
    if (body.temporaryPassword !== undefined && typeof body.temporaryPassword !== 'boolean') throw new ApiError(400, 'INVALID_INPUT');
    const user = repo.provisionUser({ email, name, role, quotaBytes, now: now() });
    // Optional: hand the new user a temporary password instead of (or as well as) OAuth.
    const temporary = body.temporaryPassword === true ? await resetPassword(user.id) : undefined;
    return c.json({ ...user, usedBytes: 0, quotaBytes: quotaBytes ?? config.userQuotaBytes, quotaOverride: quotaBytes,
      hasPassword: Boolean(temporary), mustChangePassword: Boolean(temporary), providers: [],
      ...(temporary ? { temporaryPassword: temporary } : {}) }, 201);
  });
  app.post('/api/admin/users/:id/logout', c => {
    service.admin(c.get('session'));
    repo.revokeSessions(c.req.param('id'));
    events.revalidate();
    return c.body(null, 204);
  });
  app.patch('/api/admin/users/:id', async c => {
    service.admin(c.get('session'));
    const body = await json(c, 2048);
    const patch: { disabled?: boolean; role?: 'admin' | 'user'; name?: string; quotaBytes?: number | null; inviteLimit?: number | null } = {};
    if ('disabled' in body) {
      if (typeof body.disabled !== 'boolean') throw new ApiError(400, 'INVALID_INPUT');
      patch.disabled = body.disabled;
    }
    if ('role' in body) {
      if (body.role !== 'admin' && body.role !== 'user') throw new ApiError(400, 'INVALID_INPUT');
      patch.role = body.role;
    }
    if ('name' in body) patch.name = personName(body.name);
    if ('quotaBytes' in body) patch.quotaBytes = body.quotaBytes === null ? null : integer(body.quotaBytes, 1, maxQuotaBytes);
    if ('inviteLimit' in body) {
      if (body.inviteLimit !== null && typeof body.inviteLimit !== 'number') throw new ApiError(400, 'INVALID_INPUT');
      patch.inviteLimit = body.inviteLimit === null ? null : integer(body.inviteLimit, 0, MAX_INVITE_LIMIT);
    }
    if (!('disabled' in body || 'role' in body || 'name' in body || 'quotaBytes' in body || 'inviteLimit' in body)) throw new ApiError(400, 'INVALID_INPUT');
    repo.updateUser(c.req.param('id'), patch);
    if (patch.disabled) await service.uploads.cancelUser(c.req.param('id'));
    events.revalidate();
    return c.body(null, 204);
  });
  app.get('/api/admin/limits', c => {
    service.admin(c.get('session'));
    return c.json(limits.describe());
  });
  app.patch('/api/admin/limits', async c => {
    const auth = service.admin(c.get('session'));
    const result = limits.update(await json(c, 4096), auth.user, now());
    limiter.setWindow(config.rateWindowMs);
    return c.json(result);
  });
  app.get('/api/admin/limits/audit', c => {
    service.admin(c.get('session'));
    const pageInteger = (value: string | undefined, max: number) => {
      if (value === undefined) return undefined;
      if (!/^[1-9]\d*$/.test(value)) throw new ApiError(400, 'INVALID_INPUT');
      return integer(Number(value), 1, max);
    };
    const size = pageInteger(c.req.query('limit'), 100) ?? 50;
    const cursor = pageInteger(c.req.query('cursor'), Number.MAX_SAFE_INTEGER);
    const entries = repo.limitAudit(size + 1, cursor);
    const more = entries.length > size;
    return c.json({ entries: entries.slice(0, size), nextCursor: more ? entries[size - 1].id : null });
  });
  app.get('/api/admin/invites', c => {
    service.admin(c.get('session'));
    // RHEA-192 m17: kind tells registration invites (joinSpace=0) from space invites; a registration invite made by
    // someone who is not an admin (older data) is listed with creatorAdmin=false: it can no longer open registration.
    return c.json({ invites: repo.invites().map(({ createdByRole, ...invite }) => ({ ...invite,
      kind: invite.joinSpace === 0 ? 'registration' : 'space', creatorAdmin: createdByRole === 'admin', status: inviteStatus(invite, now()) })) });
  });
  // RHEA-192 m17: registration invites are admin-only. These older self-service routes stay for API clients but
  // answer 403 INVITES_ADMIN_ONLY to anyone who is not an admin; admins normally use 管理 → 邀请.
  app.get('/api/me/invites', c => c.json({ ...service.personalInvites(c.get('session')), registration: registrationPolicy() }));
  app.post('/api/me/invites', async c => {
    service.registrationAdmin(c.get('session'));
    limit(c, 'invite', config.rateInvite);
    const body = c.req.header('content-type')?.startsWith('application/json') ? await json(c, 1024) : {};
    const hours = integer(body.expiresInHours ?? 168, 1, 720);
    return c.json(service.createRegistrationInvite(c.get('session'), { maxUses: 1, hours }, originFor(c)), 201);
  });
  app.delete('/api/me/invites/:id', c => {
    const auth = service.registrationAdmin(c.get('session'));
    limit(c, 'invite', config.rateInvite);
    repo.revokePersonalInvite(c.req.param('id'), auth.user.id);
    return c.body(null, 204);
  });
  app.post('/api/admin/invites', async c => {
    service.admin(c.get('session')); limit(c, 'invite', config.rateInvite);
    const body = await json(c, 2048);
    // RHEA-192 m17: 管理 → 邀请 → 注册邀请: opens registration only, never joins a space, no cap.
    if (body.kind === 'registration') {
      return c.json(service.createRegistrationInvite(c.get('session'), {
        maxUses: integer(body.maxUses ?? 1, 1, 100), hours: integer(body.expiresInHours ?? 168, 1, 720) }, originFor(c)), 201);
    }
    if (body.kind !== undefined && body.kind !== 'space') throw new ApiError(400, 'INVALID_INPUT');
    return c.json(service.createInvite(c.get('session'), string(body.spaceId), integer(body.maxUses ?? 1, 1, 100), integer(body.expiresInHours ?? 24, 1, 720), originFor(c)), 201);
  });
  app.delete('/api/admin/invites/:id', c => {
    service.admin(c.get('session')); limit(c, 'invite', config.rateInvite);
    repo.revokeInvite(c.req.param('id'));
    return c.body(null, 204);
  });
  app.get('/api/spaces', c => {
    const auth = service.requireSession(c.get('session'));
    return c.json({ spaces: repo.spaces(auth.user.id).map(({ roomKey: _room, deviceHash: _device, pinHash: _pin, roomCode: _code,
      createdAt: _created, lastActiveAt: _active, closedAt: _closed, createdBy: _by, ...space }) => space) });
  });
  // RHEA-190 m50: 设置 → 空间成员. The owner of a private space invites people into it (read-only by default),
  // lists and revokes those invites, and manages members. Nobody else can (FORBIDDEN / NOT_FOUND).
  const memberRoleInput = (value: unknown) => {
    if (value !== 'viewer' && value !== 'editor') throw new ApiError(400, 'INVALID_INPUT');
    return value;
  };
  app.get('/api/spaces/:space/invites', c => c.json(service.spaceInvites(c.get('session'), c.req.param('space'))));
  app.post('/api/spaces/:space/invites', async c => {
    service.requireSession(c.get('session'));
    limit(c, 'invite', config.rateInvite);
    const body = c.req.header('content-type')?.startsWith('application/json') ? await json(c, 1024) : {};
    return c.json(service.createSpaceInvite(c.get('session'), c.req.param('space'), {
      maxUses: integer(body.maxUses ?? 1, 1, 100), hours: integer(body.expiresInHours ?? 168, 1, 720),
      role: body.role === undefined ? 'viewer' : memberRoleInput(body.role),
    }, originFor(c)), 201);
  });
  app.delete('/api/spaces/:space/invites/:id', c => {
    service.requireSession(c.get('session'));
    limit(c, 'invite', config.rateInvite);
    service.revokeSpaceInvite(c.get('session'), c.req.param('space'), c.req.param('id'));
    return c.body(null, 204);
  });
  app.get('/api/spaces/:space/members', c => c.json({ members: service.members(c.get('session'), c.req.param('space')) }));
  app.patch('/api/spaces/:space/members/:userId', async c => {
    const body = await json(c, 1024);
    service.setMemberRole(c.get('session'), c.req.param('space'), c.req.param('userId'), memberRoleInput(body.role));
    return c.json({ members: service.members(c.get('session'), c.req.param('space')) });
  });
  app.delete('/api/spaces/:space/members/:userId', c => {
    service.removeMember(c.get('session'), c.req.param('space'), c.req.param('userId'));
    return c.body(null, 204);
  });
  app.delete('/api/spaces/:space/membership', c => {
    service.leaveSpace(c.get('session'), c.req.param('space'));
    return c.body(null, 204);
  });
  // RHEA-190 m50: 管理 → 临时房间. Metadata only: there is deliberately no admin route to a room's items.
  app.get('/api/admin/rooms', c => {
    adminBrowser(c);
    return c.json({ rooms: service.adminRooms(c.get('session'), id => pinLockout.locked(id, now())) });
  });
  app.post('/api/admin/rooms/:id/close', c => { adminBrowser(c); service.setRoomClosed(c.get('session'), c.req.param('id'), true); return c.body(null, 204); });
  app.post('/api/admin/rooms/:id/reopen', c => { adminBrowser(c); service.setRoomClosed(c.get('session'), c.req.param('id'), false); return c.body(null, 204); });
  app.post('/api/admin/rooms/:id/unlock', c => {
    adminBrowser(c);
    const room = repo.adminRooms(now()).find(row => row.id === c.req.param('id'));
    if (!room) throw new ApiError(404, 'NOT_FOUND');
    pinLockout.clear(room.id);
    if (room.roomCode) limiter.forget(`guess:code:${hash(room.roomCode).slice(0, 24)}`);
    return c.body(null, 204);
  });
  app.delete('/api/admin/rooms/:id', async c => {
    adminBrowser(c);
    await service.deleteRoom(c.get('session'), c.req.param('id'));
    pinLockout.clear(c.req.param('id'));
    return c.body(null, 204);
  });
  // RHEA-190 auth step 3: short codes are guessable, so every wrong guess (unknown code, wrong PIN, a
  // custom code that is already taken, a share link that does not exist) is charged to the caller's IP.
  // The budget is RATE_AUTH per window; a blocked caller gets 429 before any lookup happens.
  const guessBlocked = (c: Ctx, extra?: string) => {
    for (const key of [`guess:ip:${c.get('ip')}`, ...(extra ? [`guess:${extra}`] : [])]) {
      const retry = limiter.blocked(key, config.rateAuth, now());
      if (retry) { c.header('Retry-After', String(retry)); throw new ApiError(429, 'RATE_LIMITED'); }
    }
  };
  const guessFailed = (c: Ctx, extra?: string) => {
    for (const key of [`guess:ip:${c.get('ip')}`, ...(extra ? [`guess:${extra}`] : [])]) limiter.consume(key, config.rateAuth, now());
  };
  const roomCodeInput = (value: unknown) => {
    if (typeof value !== 'string' || !CUSTOM_CODE_PATTERN.test(value)) throw new ApiError(400, 'INVALID_CODE');
    return value;
  };
  const changedCodeInput = (value: unknown) => {
    if (typeof value !== 'string' || !ROOM_CODE_CHANGE_PATTERN.test(value)) throw new ApiError(400, 'INVALID_CODE');
    return value;
  };
  const pinInput = (value: unknown) => {
    if (typeof value !== 'string') throw new ApiError(400, 'INVALID_PIN');
    const length = [...value].length;
    if (length < PIN_MIN || length > PIN_MAX || [...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw new ApiError(400, 'INVALID_PIN');
    return value;
  };
  // RHEA-190 auth step 4: code and PIN are independent and both optional. On create: no code = random 6
  // characters, a code = that custom code; a PIN (random or custom code) is hashed with scrypt.
  // On change (PUT): code absent = keep, null/'' = a fresh random code, string = custom; pin absent = keep,
  // null/'' = remove the PIN, string = set it.
  const has = (value: unknown) => value !== undefined && value !== null && value !== '';
  const roomCodeOptions = async (body: Record<string, unknown>) => ({
    ...(has(body.code) ? { code: roomCodeInput(body.code) } : {}),
    ...(has(body.pin) ? { pinHash: await hashPassword(pinInput(body.pin)) } : {}),
  });
  const roomCodeChange = async (body: Record<string, unknown>) => {
    if (!('code' in body) && !('pin' in body)) throw new ApiError(400, 'INVALID_INPUT');
    const options: { code?: string | null; pinHash?: string | null } = {};
    // RHEA-190 m50: a code chosen when changing it is exactly 6 letters/digits (case-sensitive).
    if ('code' in body) options.code = has(body.code) ? changedCodeInput(body.code) : null;
    if ('pin' in body) options.pinHash = has(body.pin) ? await hashPassword(pinInput(body.pin)) : null;
    return options;
  };
  const deviceKeyInput = (value: unknown) => {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(value)) throw new ApiError(400, 'INVALID_INPUT');
    return value;
  };
  // RHEA-190 step 7: browsers send their secret room key so 临时房间 re-enters the
  // one live room they already have instead of minting a new room per click.
  // Step 3: an optional custom code (and PIN) is set on the new room, or on the live one this browser already has.
  app.post('/api/rooms', async c => {
    let deviceKey: string | undefined;
    let body: Record<string, unknown> = {};
    if (c.req.header('content-type')?.startsWith('application/json')) {
      body = await json(c, 2048);
      if (body.deviceKey !== undefined) deviceKey = deviceKeyInput(body.deviceKey);
    }
    const options = await roomCodeOptions(body);
    if (options.code) guessBlocked(c);
    const existing = deviceKey ? service.deviceRoom(deviceKey, originFor(c)) : null;
    if (existing) {
      if (!options.code && !options.pinHash) return c.json(existing, 200);
      const space = service.room(existing.token);
      try { service.setRoomCode(space, options, originFor(c)); }
      catch (error) { if (error instanceof ApiError && error.code === 'CODE_TAKEN') guessFailed(c); throw error; }
      return c.json(service.deviceRoom(deviceKey!, originFor(c)), 200);
    }
    limit(c, 'room-create', config.rateRoom);
    try { return c.json(service.createRoom(deviceKey, originFor(c), { ...options, createdBy: c.get('session')?.user.id ?? null }), 201); }
    catch (error) { if (error instanceof ApiError && error.code === 'CODE_TAKEN') guessFailed(c); throw error; }
  });
  // Enter a room by its code (and PIN when it has one) without signing in. Opening the link /r/<code> does
  // exactly this, so a PIN protects the link too. Only the room's current code is accepted.
  app.post('/api/rooms/enter', async c => {
    const body = await json(c, 2048);
    const code = typeof body.code === 'string' && body.code.length <= 64 ? body.code.trim() : '';
    const pin = typeof body.pin === 'string' && body.pin.length <= 256 ? body.pin : '';
    if (!code) throw new ApiError(400, 'INVALID_CODE');
    const codeKey = `code:${hash(code).slice(0, 24)}`;
    guessBlocked(c, codeKey);
    const space = service.roomByCode(code);
    if (!space) { guessFailed(c); throw new ApiError(404, 'NOT_FOUND'); }
    if (space.pinHash) {
      // Total wrong PINs per room (any IP): once over the threshold the room answers 429 until the lock ends.
      const locked = pinLockout.locked(space.id, now());
      if (locked) { c.header('Retry-After', String(locked)); throw new ApiError(429, 'RATE_LIMITED'); }
      if (!pin) throw new ApiError(401, 'PIN_REQUIRED');
      if (!await verifyPassword(pin, space.pinHash)) {
        guessFailed(c, codeKey);
        const lockedNow = pinLockout.fail(space.id, now());
        if (lockedNow) { c.header('Retry-After', String(lockedNow)); throw new ApiError(429, 'RATE_LIMITED'); }
        throw new ApiError(403, 'PIN_INVALID');
      }
      pinLockout.clear(space.id);
    }
    return c.json(service.enterRoomByCode(space, originFor(c)));
  });
  // The browser that owns a temporary room (it proves it with its secret room key) can change the room's code and PIN.
  app.put('/api/rooms/:room/code', async c => {
    // its own budget: changing the code/PIN does not use up the room-creation limit (and vice versa)
    limit(c, 'room-code', config.rateRoom);
    const body = await json(c, 2048);
    const deviceKey = deviceKeyInput(body.deviceKey);
    const space = service.room(c.req.param('room'));
    if (!space.deviceHash || space.deviceHash !== deviceRoomHash(deviceKey)) throw new ApiError(403, 'FORBIDDEN');
    guessBlocked(c);
    const options = await roomCodeChange(body);
    try { const changed = service.setRoomCode(space, options, originFor(c)); pinLockout.clear(space.id); return c.json(changed); }
    catch (error) { if (error instanceof ApiError && error.code === 'CODE_TAKEN') guessFailed(c); throw error; }
  });
  const shareLimit = (c: Ctx, raw: string) => {
    limit(c, 'share', config.rateAuth, false);
    limit(c, `share:${hash(raw).slice(0, 32)}`, config.rateUpload, false);
  };
  // Bundle sub-resources (thumbnails/previews/media/files) carry a valid ticket issued by
  // GET /api/s/:token. Use rateGeneral so multi-image galleries never trip rateUpload, while
  // missing/invalid tickets still pay the strict shareLimit to block token brute-forcing.
  const readBundleEntry = (c: Ctx) => {
    const raw = c.req.param('token')!;
    const entryId = c.req.param('entryId')!;
    limit(c, `share-asset:${hash(raw).slice(0, 32)}`, config.rateGeneral, false);
    try {
      return service.readPublicShareEntry(raw, entryId, c.req.query('access'));
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) shareLimit(c, raw);
      throw error;
    }
  };
  const sendPreview = async (c: Ctx, item: Item, shared = false) => {
    const preview = await service.preview(item);
    const maxAge = Math.max(0, Math.min(60, Math.floor((item.expiresAt - now()) / 1000)));
    c.header('Content-Type', 'image/webp');
    c.header('Content-Disposition', 'inline');
    c.header('Cache-Control', shared ? 'no-store' : `private, max-age=${maxAge}`);
    return c.body(new Uint8Array(preview));
  };
  const sendMedia = async (c: Ctx, item: Item) => {
    if (!item.fileKey || item.size < 1) throw new ApiError(404, 'NOT_FOUND');
    const sniffed = sniffMedia(await files.prefix(item.fileKey, 4096));
    if (!sniffed) throw new ApiError(404, 'NOT_FOUND');
    const range = parseByteRange(c.req.header('range'), item.size);
    c.header('Accept-Ranges', 'bytes');
    c.header('Content-Type', sniffed.contentType);
    c.header('Content-Disposition', contentDisposition('inline', item.filename ?? 'media'));
    c.header('Cache-Control', 'private, no-store');
    if (range === 'unsatisfiable') {
      c.header('Content-Range', `bytes */${item.size}`);
      return c.body(null, 416);
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? item.size - 1;
    c.header('Content-Length', String(end - start + 1));
    if (range) c.header('Content-Range', `bytes ${start}-${end}/${item.size}`);
    return c.body(files.stream(item.fileKey, start, end), range ? 206 : 200);
  };
  const sendDownload = (c: Ctx, item: Item) => {
    if (!item.fileKey || !item.filename) throw new ApiError(404, 'NOT_FOUND');
    const range = parseByteRange(c.req.header('range'), item.size);
    c.header('Accept-Ranges', 'bytes');
    c.header('Content-Type', 'application/octet-stream');
    c.header('Content-Disposition', attachmentDisposition(item.filename));
    if (range === 'unsatisfiable') {
      c.header('Content-Range', `bytes */${item.size}`);
      return c.body(null, 416);
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? item.size - 1;
    c.header('Content-Length', String(end - start + 1));
    if (range) c.header('Content-Range', `bytes ${start}-${end}/${item.size}`);
    return c.body(files.stream(item.fileKey, start, end), range ? 206 : 200);
  };
  app.get('/api/s/:token', c => {
    const raw = c.req.param('token');
    shareLimit(c, raw);
    return c.json(service.openPublicShare(raw));
  });
  // Short file links are public capabilities, with the same budgets as /api/s.
  app.use('/d/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const remote = c.get('remote');
    let ip: string;
    try { ip = resolveIp(remote, c.req.header('x-forwarded-for')); }
    catch { ip = remote; }
    c.set('ip', ip);
    limit(c, 'general', config.rateGeneral, false);
    await next();
  });
  const sendRawText = (c: Ctx, item: Item) => {
    const bytes = Buffer.from(item.text ?? '', 'utf8');
    c.header('Content-Type', 'text/plain; charset=utf-8');
    c.header('Content-Disposition', 'inline');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Content-Security-Policy', "default-src 'none'; sandbox");
    c.header('Cache-Control', 'no-store');
    c.header('Content-Length', String(bytes.byteLength));
    if (c.req.method === 'HEAD') return c.body(null, 200);
    return c.body(new Uint8Array(bytes), 200);
  };
  const shareDirect = (c: Ctx, allowText: boolean) => {
    const raw = c.req.param('token')!;
    shareLimit(c, raw);
    const fileOnly = !allowText;
    const existingAccess = c.req.query('access');
    let item: Item;
    let freshAccess: string | undefined;
    if (!existingAccess) {
      // A direct fetch spends one view and returns a ticket for subsequent ranges or raw reloads.
      const opened = service.openPublicSingleShare(raw, fileOnly);
      item = opened.rawItem;
      freshAccess = opened.access;
    } else {
      item = service.readPublicShare(raw, existingAccess, fileOnly);
    }
    if (item.kind === 'text') {
      if (!allowText) throw new ApiError(404, 'NOT_FOUND');
      if (freshAccess) {
        c.header('X-Share-Access', freshAccess);
        c.header('Content-Location', `/d/${raw}?${new URLSearchParams({ access: freshAccess })}`);
      }
      return sendRawText(c, item);
    }
    if (freshAccess) {
      c.header('X-Share-Access', freshAccess);
      c.header('Content-Location', `/api/s/${raw}/file?${new URLSearchParams({ access: freshAccess })}`);
    }
    return sendDownload(c, item);
  };
  app.get('/api/s/:token/file', c => shareDirect(c, false));
  app.get('/d/:token', c => shareDirect(c, true));
  app.get('/api/s/:token/thumbnail', c => {
    const raw = c.req.param('token');
    shareLimit(c, raw);
    const item = service.readPublicShare(raw, c.req.query('access'));
    if (!item.thumbnailKey) throw new ApiError(404, 'NOT_FOUND');
    c.header('Content-Type', 'image/webp');
    return c.body(files.stream(item.thumbnailKey));
  });
  app.get('/api/s/:token/preview', async c => {
    const raw = c.req.param('token');
    shareLimit(c, raw);
    return sendPreview(c, service.readPublicShare(raw, c.req.query('access')), true);
  });
  app.get('/api/s/:token/media', async c => {
    const raw = c.req.param('token');
    shareLimit(c, raw);
    return sendMedia(c, service.readPublicShare(raw, c.req.query('access')));
  });
  app.get('/api/s/:token/items/:entryId/file', c => sendDownload(c, readBundleEntry(c)));
  app.get('/api/s/:token/items/:entryId/thumbnail', c => {
    const item = readBundleEntry(c);
    if (!item.thumbnailKey) throw new ApiError(404, 'NOT_FOUND');
    c.header('Content-Type', 'image/webp');
    return c.body(files.stream(item.thumbnailKey));
  });
  app.get('/api/s/:token/items/:entryId/preview', async c => sendPreview(c, readBundleEntry(c), true));
  app.get('/api/s/:token/items/:entryId/media', async c => sendMedia(c, readBundleEntry(c)));

  const scope = (c: Ctx, chunk = false) => {
    if (c.req.param('room')) {
      if (!chunk) limit(c, 'room-access', config.rateUpload);
      return service.room(c.req.param('room')!);
    }
    const space = service.space(c.req.param('space')!, c.get('session'));
    // RHEA-190 m50: read-only members may view and copy (GET) but never write.
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && repo.memberRole(space.id, c.get('session')!.user.id) === 'viewer') throw new ApiError(403, 'READ_ONLY');
    return space;
  };
  // Optional item metadata a client may attach: which device sent it and which
  // demo-style group it belongs to. Headers so binary uploads can carry them too.
  const meta = (c: Ctx, group?: unknown): ItemMeta => {
    const device = parseDevice(c.req.header('x-dropit-device'), c.req.header('x-dropit-device-name'), c.req.header('x-dropit-device-kind'));
    let headerGroup: string | undefined;
    const rawGroup = c.req.header('x-dropit-group');
    if (rawGroup) {
      try { headerGroup = decodeURIComponent(rawGroup); } catch { throw new ApiError(400, 'INVALID_GROUP'); }
    }
    return { device, group: group ?? headerGroup };
  };
  for (const base of ['/api/spaces/:space', '/api/rooms/:room']) {
    app.get(`${base}/groups`, c => c.json({ groups: service.groups(scope(c)) }));
    app.post(`${base}/groups`, async c => {
      const space = scope(c);
      limit(c, space.roomKey ? 'room-write' : 'write', space.roomKey ? config.rateRoom : config.rateUpload);
      const body = await json(c, 2048);
      return c.json({ groups: service.createGroup(space, body.name) }, 201);
    });
    app.patch(`${base}/groups/:name`, async c => {
      const space = scope(c);
      limit(c, space.roomKey ? 'room-write' : 'write', space.roomKey ? config.rateRoom : config.rateUpload);
      const body = await json(c, 2048);
      return c.json({ groups: service.renameGroup(space, c.req.param('name')!, body.name) });
    });
    app.delete(`${base}/groups/:name`, c => {
      const space = scope(c);
      limit(c, space.roomKey ? 'room-write' : 'write', space.roomKey ? config.rateRoom : config.rateUpload);
      return c.json({ groups: service.deleteGroup(space, c.req.param('name')!) });
    });
    app.post(`${base}/uploads`, async c => {
      const space = scope(c);
      limit(c, space.roomKey ? 'room-write' : 'upload', space.roomKey ? config.rateRoom : config.rateUpload);
      const body = await json(c, 8192);
      const mime = string(body.mime, 200).split(';')[0].trim().toLowerCase();
      if (!mime) throw new ApiError(400, 'INVALID_INPUT');
      return c.json(service.uploads.create(space, c.get('session'), string(body.filename, 4096),
        integer(body.size, 1, Number.MAX_SAFE_INTEGER), mime), 201);
    });
    app.get(`${base}/uploads/:id`, c => c.json(service.uploads.get(scope(c), c.get('session'), c.req.param('id')!)));
    app.put(`${base}/uploads/:id/chunks/:index`, async c => {
      await service.uploads.put(scope(c, true), c.get('session'), c.req.param('id')!, c.req.param('index')!, c.req.raw.body,
        c.req.header('x-chunk-sha256'));
      return c.body(null, 204);
    });
    app.post(`${base}/uploads/:id/complete`, async c => {
      const space = scope(c);
      limit(c, space.roomKey ? 'room-write' : 'upload', space.roomKey ? config.rateRoom : config.rateUpload);
      return c.json({ item: await service.uploads.complete(space, c.get('session'), c.req.param('id')!, meta(c)) }, 201);
    });
    app.delete(`${base}/uploads/:id`, async c => {
      await service.uploads.cancel(scope(c), c.get('session'), c.req.param('id')!);
      return c.body(null, 204);
    });
    app.get(base, c => {
      const space = scope(c);
      const session = c.get('session');
      return c.json({ id: space.id, name: space.name, expiresAt: space.expiresAt,
        ...(space.roomKey ? { ...roomCodeInfo(space), url: roomUrl(originFor(c), space) } : {}),
        maxFileBytes: space.roomKey ? config.roomMaxFileBytes : config.maxFileBytes,
        quotaBytes: space.roomKey ? config.roomQuotaBytes : effectiveQuota(session!.user.id),
        maxShareItems: config.maxShareItems });
    });
    app.get(`${base}/items`, c => c.json(service.snapshot(scope(c))));
    app.post(`${base}/items/text`, async c => {
      const space = scope(c);
      limit(c, space.roomKey ? 'room-write' : 'write', space.roomKey ? config.rateRoom : config.rateUpload);
      const body = await json(c, config.maxTextBytes * 6 + 1024);
      return c.json({ item: service.text(space, c.get('session'), string(body.text, Infinity), meta(c, body.group)) }, 201);
    });
    app.post(`${base}/items/file`, async c => {
      const space = scope(c);
      limit(c, space.roomKey ? 'room-write' : 'upload', space.roomKey ? config.rateRoom : config.rateUpload);
      const max = space.roomKey ? config.roomMaxFileBytes : config.maxFileBytes;
      const rawLength = c.req.header('content-length');
      const length = rawLength == null || rawLength === '' ? NaN : Number(rawLength);
      if (Number.isFinite(length) && length > max) throw new ApiError(413, 'FILE_TOO_LARGE');
      const expected = Number.isInteger(length) && length >= 0 ? length : undefined;
      let filename: string;
      try { filename = decodeURIComponent(c.req.header('x-file-name') ?? 'download'); }
      catch { throw new ApiError(400, 'INVALID_FILENAME'); }
      if (filename.length > 4096) throw new ApiError(400, 'INVALID_FILENAME');
      const mime = (c.req.header('content-type') ?? 'application/octet-stream').split(';')[0].trim().toLowerCase();
      if (mime.length > 200) throw new ApiError(400, 'INVALID_INPUT');
      if (!c.req.raw.body) throw new ApiError(400, 'EMPTY_FILE');
      return c.json({ item: await service.upload(space, c.get('session'), c.req.raw.body, filename, mime, expected, undefined, undefined, meta(c)) }, 201);
    });
    app.patch(`${base}/items/:id/labels`, async c => {
      const space = scope(c);
      limit(c, space.roomKey ? 'room-write' : 'write', space.roomKey ? config.rateRoom : config.rateUpload);
      const body = await json(c, 4096);
      const patch: { pinned?: boolean; tags?: unknown; group?: unknown } = {};
      if ('pinned' in body) {
        if (typeof body.pinned !== 'boolean') throw new ApiError(400, 'INVALID_INPUT');
        patch.pinned = body.pinned;
      }
      if ('tags' in body) patch.tags = body.tags;
      if ('group' in body) {
        if (body.group !== null && typeof body.group !== 'string') throw new ApiError(400, 'INVALID_GROUP');
        patch.group = body.group;
      }
      return c.json({ item: service.label(space, c.get('session'), c.req.param('id')!, patch) });
    });
    app.patch(`${base}/items/:id`, async c => {
      const space = scope(c);
      limit(c, space.roomKey ? 'room-write' : 'write', space.roomKey ? config.rateRoom : config.rateUpload);
      const body = await json(c, config.maxTextBytes * 6 + 1024);
      return c.json({ item: service.editText(space, c.get('session'), c.req.param('id')!, string(body.text, Infinity)) });
    });
    app.post(`${base}/shares`, async c => {
      const space = scope(c);
      limit(c, space.roomKey ? 'room-write' : 'write', space.roomKey ? config.rateRoom : config.rateUpload);
      const body = await json(c, 65536);
      const maxViews = body.maxViews === undefined || body.maxViews === null ? null : integer(body.maxViews, 1, 1000000);
      return c.json(service.createShareBundle(space, c.get('session'), body.itemIds, string(body.expiresIn, 8), maxViews, body.title, originFor(c)), 201);
    });
    app.post(`${base}/items/:id/shares`, async c => {
      const space = scope(c);
      limit(c, space.roomKey ? 'room-write' : 'write', space.roomKey ? config.rateRoom : config.rateUpload);
      const body = await json(c, 2048);
      const maxViews = body.maxViews === undefined || body.maxViews === null ? null : integer(body.maxViews, 1, 1000000);
      return c.json(service.createShare(space, c.get('session'), c.req.param('id')!, string(body.expiresIn, 8), maxViews, originFor(c)), 201);
    });
    app.get(`${base}/items/:id/shares`, c => {
      const space = scope(c);
      return c.json({ shares: service.listShares(space, c.get('session'), c.req.param('id')!) });
    });
    app.delete(`${base}/shares/:shareId`, c => {
      const space = scope(c);
      limit(c, space.roomKey ? 'room-write' : 'write', space.roomKey ? config.rateRoom : config.rateUpload);
      service.revokeShare(space, c.get('session'), c.req.param('shareId')!);
      return c.body(null, 204);
    });
    app.delete(`${base}/items/:id`, async c => {
      const space = scope(c);
      limit(c, space.roomKey ? 'room-write' : 'write', space.roomKey ? config.rateRoom : config.rateUpload);
      await service.retract(space, c.req.param('id')!, c.get('session'));
      return c.body(null, 204);
    });
    app.get(`${base}/items/:id/download`, c => {
      const item = service.item(scope(c), c.req.param('id')!);
      return sendDownload(c, item);
    });
    app.get(`${base}/items/:id/thumbnail`, c => {
      const item = service.item(scope(c), c.req.param('id')!);
      if (!item.thumbnailKey) throw new ApiError(404, 'NOT_FOUND');
      c.header('Content-Type', 'image/webp');
      return c.body(files.stream(item.thumbnailKey));
    });
    app.get(`${base}/items/:id/preview`, async c => sendPreview(c, service.item(scope(c), c.req.param('id')!)));
    app.get(`${base}/items/:id/media`, async c => sendMedia(c, service.item(scope(c), c.req.param('id')!)));
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const socketsByIp = new Map<string, number>();
  const socketsByUser = new Map<string, number>();
  // Who is connected per channel, for the demo-style named presence dots. Only
  // sockets that identified a device are listed; `devices` keeps the raw count.
  const peersBySpace = new Map<string, Map<object, ItemDevice>>();
  const presence = (spaceId: string) => {
    const seen = new Map<string, ItemDevice>();
    for (const peer of peersBySpace.get(spaceId)?.values() ?? []) if (!seen.has(peer.id)) seen.set(peer.id, peer);
    const devices = events.count(spaceId);
    if (!seen.size) return { type: 'presence', devices };
    // `devices` counts sockets (two tabs of one browser = 2). Sockets that never named a
    // device (CLI, API, old clients) are reported as `others`, so the UI can count unique
    // devices instead of connections (RHEA-190 m12).
    const others = Math.max(0, devices - (peersBySpace.get(spaceId)?.size ?? 0));
    const peers = [...seen.values()];
    return others ? { type: 'presence', devices, peers, others } : { type: 'presence', devices, peers };
  };
  for (const base of ['/api/spaces/:space', '/api/rooms/:room']) {
    app.get(`${base}/ws`, c => {
      if (!c.get('session')?.bearer && !originAllowed(c, c.req.header('origin'))) throw originRejected(c);
      const space = scope(c);
      const auth = c.get('session');
      const ip = c.get('ip');
      const userKey = auth?.user.id ?? `room:${ip}`;
      const bearerHash = auth?.bearer ? hash(c.req.header('authorization')!.slice(7)) : undefined;
      if ((socketsByIp.get(ip) ?? 0) >= 8 || (socketsByUser.get(userKey) ?? 0) >= 8 || wss.clients.size >= 256) throw new ApiError(429, 'SOCKET_LIMIT');
      const authorized = () => {
        if (bearerHash && !repo.tokenSession(bearerHash, now(), false)) return false;
        if (space.roomKey) return repo.roomById(space.id, now())?.roomKey === space.roomKey;
        return Boolean(auth && (bearerHash || repo.session(auth.sessionHash, now())) && repo.isMember(space.id, auth.user.id));
      };
      const peer = parseDevice(c.req.query('device'), c.req.query('name'), c.req.query('kind'), false);
      const peerKey = {};
      const sessionKey = auth && !auth.bearer ? auth.sessionHash : undefined;
      let unsubscribe: (() => void) | undefined;
      let opened = false;
      const release = () => {
        unsubscribe?.();
        unsubscribe = undefined;
        const peers = peersBySpace.get(space.id);
        if (peers?.delete(peerKey) && !peers.size) peersBySpace.delete(space.id);
        if (!opened) return;
        opened = false;
        const counters: [Map<string, number>, string][] = [[socketsByIp, ip], [socketsByUser, userKey]];
        if (sessionKey) counters.push([socketsBySession, sessionKey]);
        for (const [map, key] of counters) {
          const count = (map.get(key) ?? 1) - 1;
          if (count) map.set(key, count); else map.delete(key);
        }
        events.publish(space.id, presence(space.id));
      };
      return upgradeWebSocket(c, {
        onOpen(_event, ws) {
          if (!authorized()) { ws.close(1008); return; }
          if ((socketsByIp.get(ip) ?? 0) >= 8 || (socketsByUser.get(userKey) ?? 0) >= 8 || wss.clients.size > 256) {
            ws.close(1013, 'Socket limit'); return;
          }
          opened = true;
          socketsByIp.set(ip, (socketsByIp.get(ip) ?? 0) + 1);
          socketsByUser.set(userKey, (socketsByUser.get(userKey) ?? 0) + 1);
          if (sessionKey) {
            socketsBySession.set(sessionKey, (socketsBySession.get(sessionKey) ?? 0) + 1);
            if (peer) repo.tagSession(sessionKey, peer);
          }
          unsubscribe = events.subscribe(space.id, {
            send(data) { if (((ws.raw as WebSocket | undefined)?.bufferedAmount ?? 0) > 1024 ** 2) { ws.close(1013, 'Slow consumer'); release(); } else ws.send(data); },
            close(code, reason) { ws.close(code, reason); release(); },
          }, authorized);
          // Authoritative replacement snapshot on EVERY connect, including reconnect.
          ws.send(JSON.stringify(service.snapshot(space)));
          if (peer) {
            const peers = peersBySpace.get(space.id) ?? new Map<object, ItemDevice>();
            peers.set(peerKey, peer);
            peersBySpace.set(space.id, peers);
          }
          events.publish(space.id, presence(space.id));
        },
        onMessage(_event, ws) { ws.close(1008, 'Read-only channel'); },
        onClose: release, onError: release,
      });
    });
  }
  let timer: NodeJS.Timeout | undefined;
  let validation: NodeJS.Timeout | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  const alive = new WeakSet<object>();
  wss.on('connection', ws => { alive.add(ws); ws.on('pong', () => alive.add(ws)); });
  return {
    app, repo, files, events, service, config, update, websocket: { server: wss }, describeOrigin, originWarnings,
    /** First-run code for /setup while no account exists (null afterwards). */
    setupCode: () => setupRequired() ? firstRunCode : null,
    /** Email of the admin created from ADMIN_EMAIL / ADMIN_PASSWORD at this startup, if any. */
    bootstrappedAdmin,
    async startMaintenance() {
      await service.cleanup();
      timer = setInterval(() => { void service.cleanup().catch(() => console.error('Cleanup failed; will retry')); }, config.cleanupMs).unref();
      validation = setInterval(() => events.revalidate(), 1000).unref();
      heartbeat = setInterval(() => {
        for (const ws of wss.clients) {
          if (!alive.has(ws)) ws.terminate();
          else { alive.delete(ws); ws.ping(); }
        }
      }, 30000).unref();
      update.start();
    },
    async close() {
      clearInterval(timer); clearInterval(validation); clearInterval(heartbeat);
      update.stop();
      events.close();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await service.cleanup();
      repo.close();
    },
  };
}
