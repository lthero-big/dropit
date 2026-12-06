import { itemHeaders } from './device.ts'
import type { Item } from './types.ts'

export class ApiError extends Error {
  status: number
  code: string
  retryAfter: number | null
  /** Extra string fields next to `code` (e.g. ORIGIN_REJECTED → expected / received). */
  details: Record<string, string> | undefined

  constructor(status: number, code: string, retryAfter: number | null, details?: Record<string, string>) {
    super(code)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.retryAfter = retryAfter
    this.details = details
  }
}

const labels: Record<string, string> = {
  INVALID_INPUT: '输入无效',
  TOKEN_ACTIVE: '令牌仍然有效，请先撤销再删除',
  SHARE_NOT_REVOKED: '请先撤销分享链接，再删除记录',
  INVALID_GROUP: '分组名无效（1–24 个字，不能叫“全部”或“未分组”）',
  GROUP_EXISTS: '已有同名分组',
  GROUP_LIMIT: '分组太多了（最多 24 个）',
  GROUP_NOT_FOUND: '分组不存在，可能已被删除',
  INVALID_LIMITS: '限制值不在允许范围，或与其他限制冲突',
  INVALID_JSON: '请求格式无效',
  JSON_REQUIRED: '请求格式无效',
  EMPTY_TEXT: '文本不能为空',
  EMPTY_FILE: '文件是空的',
  UPLOAD_TIMEOUT: '上传超时',
  INVALID_FILENAME: '文件名无效',
  OAUTH_STATE_INVALID: '登录状态已失效，请重试',
  OAUTH_DENIED: '登录被取消',
  APP_SESSION_EXPIRED: '应用自动登录已失效，请在这里登录，或在 dropit 应用里重新连接',
  OAUTH_PROVIDER_ERROR: '登录服务暂时不可用',
  UNAUTHENTICATED: '请先登录',
  FORBIDDEN: '没有权限',
  ORIGIN_REJECTED: '请求来源被拒绝',
  USER_DISABLED: '账号已停用',
  INVITATION_REQUIRED: '需要邀请才能注册',
  INVITE_INVALID: '邀请无效',
  VERIFIED_EMAIL_REQUIRED: '需要已验证的邮箱',
  NOT_FOUND: '内容不存在或已过期',
  PROVIDER_UNAVAILABLE: '该登录方式未配置',
  LAST_ADMIN: '必须保留至少一位管理员',
  EMAIL_IN_USE: '该邮箱已有账号',
  BODY_TOO_LARGE: '内容超过大小上限',
  TEXT_TOO_LARGE: '文本超过长度上限',
  FILE_TOO_LARGE: '文件超过大小上限',
  QUOTA_EXCEEDED: '已超过配额',
  ITEM_LIMIT: '条目数量已达上限',
  SHARE_ITEM_LIMIT: '单次分享条目数已达上限',
  INVALID_IMAGE: '图片格式不受支持或文件已损坏',
  RATE_LIMITED: '请求过于频繁',
  INSUFFICIENT_SCOPE: '令牌权限不足',
  BROWSER_SESSION_REQUIRED: '需要在浏览器中登录后操作',
  UPLOAD_BUSY: '上传过于频繁',
  UPLOAD_INCOMPLETE: '上传已中断',
  UPLOAD_SESSION_LIMIT: '未完成的上传太多',
  UPLOAD_IN_PROGRESS: '上传仍在处理',
  CHUNK_BUSY: '分片上传繁忙',
  CHUNK_CONFLICT: '分片冲突，请重试',
  CHUNK_SIZE_MISMATCH: '分片大小不符',
  INVALID_CHUNK_INDEX: '分片序号无效',
  INVALID_CHECKSUM: '校验和无效',
  CHECKSUM_MISMATCH: '分片校验失败',
  SOCKET_LIMIT: '连接数已达上限',
  INTERNAL_ERROR: '服务暂时不可用',
  ACCOUNT_EXISTS: '这个邮箱已有账号。请先用原来的方式登录，再到 设置 → 登录方式 绑定',
  IDENTITY_IN_USE: '这个第三方账号已绑定到另一个 dropit 账号',
  PROVIDER_ALREADY_LINKED: '已绑定过这个登录方式，请先解绑再换账号',
  LAST_IDENTITY: '至少保留一种登录方式',
  OAUTH_SECRET_REQUIRED: '请填写 Client Secret',
  INVALID_CLIENT_ID: 'Client ID 格式无效',
  PROVIDER_UNSUPPORTED: '不支持的登录方式',
  INVALID_ORIGIN: '站点地址格式不对，只能是 协议 + 域名或 IP + 端口，例如 https://dropit.example.com',
  ORIGIN_CONFIRM_REQUIRED: '新地址与当前访问地址不同，需要确认',
  INVALID_CREDENTIALS: '邮箱或密码不对',
  PASSWORD_TOO_SHORT: '密码至少 8 位',
  SETUP_CODE_INVALID: '初始化码不对。请从服务日志里复制 dropit setup code',
  SETUP_DONE: '已经初始化过了，请直接登录',
  SETUP_REQUIRED: '站点尚未初始化，请先到 /setup 创建管理员',
  REGISTRATION_CLOSED: '本站已关闭注册，请联系管理员',
  PASSWORD_CHANGE_REQUIRED: '请先修改临时密码',
  CURRENT_PASSWORD_INVALID: '当前密码不对',
  PASSWORD_UNCHANGED: '新密码不能和当前密码相同',
  INVALID_CODE: '房间码需为 6 位字母或数字（区分大小写）',
  INVALID_PIN: 'PIN 需要 4–32 位，不能含控制字符',
  PIN_REQUIRED: '这个房间需要 PIN',
  PIN_INVALID: 'PIN 不对',
  CODE_TAKEN: '这个房间码已被占用，换一个试试',
  INVITE_LIMIT_REACHED: '邀请名额已用完',
  INVITES_DISABLED: '管理员暂时关闭了邀请功能',
  INVITE_USED: '这个邀请已被使用，不能撤销',
  INVITES_ADMIN_ONLY: '只有管理员可以邀请别人注册',
  INVITE_NEEDS_ACCOUNT: '这个邀请只能由已有账号接受：请先登录，再打开邀请链接',
  READ_ONLY: '你在这个空间是只读成员，只能查看和复制',
  OWNER_CANNOT_LEAVE: '空间所有者不能退出自己的空间',
}

const oauthLoginErrors = new Set([
  'OAUTH_STATE_INVALID',
  'OAUTH_DENIED',
  'APP_SESSION_EXPIRED',
  'OAUTH_PROVIDER_ERROR',
  'INVITE_INVALID',
  'INVITATION_REQUIRED',
  'USER_DISABLED',
  'VERIFIED_EMAIL_REQUIRED',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
  'ACCOUNT_EXISTS',
  'UNAUTHENTICATED',
  'REGISTRATION_CLOSED',
])

const linkErrors = new Set([...oauthLoginErrors, 'IDENTITY_IN_USE', 'PROVIDER_ALREADY_LINKED'])

/** Error text for a failed bind (/settings?link_error=...); unknown codes are ignored. */
export function linkErrorText(code: string | null): string | null {
  if (!code || !linkErrors.has(code)) return null
  return labels[code] ?? null
}

export function loginErrorText(code: string | null): string | null {
  if (!code || !oauthLoginErrors.has(code)) return null
  return labels[code] ?? null
}

export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    // RHEA-190 auth step 1: say which address is expected instead of a bare 403.
    const expected = error.details?.expected
    if (error.code === 'ORIGIN_REJECTED' && expected) {
      const current = error.details?.received && error.details.received !== 'null' ? error.details.received : window.location.origin
      return `当前访问地址（${current}）与 APP_ORIGIN（${expected}）不一致，请求被拒绝。请改用 ${expected} 访问；如果当前地址才是正确的，请把 APP_ORIGIN 改为 ${current}（管理 → 站点地址，或 .env）。`
    }
    if (error.code === 'SHARE_ITEM_LIMIT' && error.details?.limit) {
      return `单次最多分享 ${error.details.limit} 条内容`
    }
    const label = labels[error.code] ?? '请求失败'
    return error.retryAfter ? `${label}，${error.retryAfter} 秒后再试` : label
  }
  return '网络异常，请重试'
}

async function readError(response: Response): Promise<ApiError> {
  let code = 'INTERNAL_ERROR'
  let details: Record<string, string> | undefined
  try {
    const body = (await response.json()) as { error?: { code?: string } & Record<string, unknown> }
    if (body.error?.code) code = body.error.code
    for (const [key, value] of Object.entries(body.error ?? {})) {
      if (key !== 'code' && (typeof value === 'string' || typeof value === 'number')) details = { ...details, [key]: String(value) }
    }
  } catch {
    // Non-JSON errors still surface as a status code.
  }
  const retry = response.headers.get('Retry-After')
  const retryAfter = retry && /^\d+$/.test(retry) ? Number(retry) : null
  return new ApiError(response.status, code, retryAfter, details)
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, { ...init, credentials: 'same-origin' })
  if (!response.ok) throw await readError(response)
  if (response.status === 204) return undefined as T
  const text = await response.text()
  return (text ? JSON.parse(text) : undefined) as T
}

export class UploadCancelled extends Error {
  constructor() {
    super('UPLOAD_CANCELLED')
    this.name = 'UploadCancelled'
  }
}

export function isUploadCancelled(error: unknown): boolean {
  return error instanceof UploadCancelled
}

/** Abort an in-flight transfer without deleting the server session, so a refresh can resume. */
export class KeepSession extends Error {
  constructor() {
    super('KEEP_SESSION')
    this.name = 'KeepSession'
  }
}

export function isKeepSession(error: unknown): boolean {
  return error instanceof KeepSession
}

export function uploadFile(
  base: string,
  file: File,
  onProgress: (ratio: number) => void,
  signal?: AbortSignal,
): Promise<{ item: Item }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UploadCancelled())
      return
    }
    const xhr = new XMLHttpRequest()
    let settled = false
    const finish = (run: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      run()
    }
    const onAbort = () => xhr.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    xhr.open('POST', `${base}/items/file`)
    xhr.withCredentials = true
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name || 'clipboard'))
    for (const [name, value] of Object.entries(itemHeaders())) xhr.setRequestHeader(name, value)
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total)
    }
    xhr.onload = () => {
      finish(() => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(JSON.parse(xhr.responseText) as { item: Item })
          return
        }
        let code = 'INTERNAL_ERROR'
        try {
          code = (JSON.parse(xhr.responseText) as { error?: { code?: string } }).error?.code ?? code
        } catch {
          // Keep the fallback code.
        }
        const retry = xhr.getResponseHeader('Retry-After')
        reject(new ApiError(xhr.status, code, retry && /^\d+$/.test(retry) ? Number(retry) : null))
      })
    }
    xhr.onerror = () => finish(() => reject(new ApiError(0, 'INTERNAL_ERROR', null)))
    xhr.onabort = () => finish(() => reject(new UploadCancelled()))
    xhr.send(file)
  })
}
