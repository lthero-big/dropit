import { useEffect, useMemo, useState } from 'react'
import { CheckIcon, CopyIcon, FileIcon, FileTextIcon, ImageIcon, PlusIcon, SearchIcon, XIcon } from 'lucide-react'
import { toast } from 'sonner'
import { Modal } from '@/components/modal.tsx'
import { Button } from '@/components/ui/button.tsx'
import { ApiError, api, errorText } from '@/lib/api.ts'
import { copyText, formatBytes } from '@/lib/format.ts'
import { defaultShareViews, emptySharePresets, shareChoices, shareExpiryChoices, type SharePresets } from '@/lib/share-presets.ts'
import type { Item, ShareCreated } from '@/lib/types.ts'

const MAX_COLLAPSED_ITEMS = 4
const MAX_TITLE_CHARS = 80

function itemLabel(item: Item): string {
  if (item.kind === 'file') return item.filename?.trim() || (item.hasThumbnail ? '未命名图片' : '未命名文件')
  const firstLine = (item.text ?? '').replace(/\s+/g, ' ').trim()
  return firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine || '文本条目'
}

export function BundleShareModal({
  base,
  items,
  initialIds,
  initialTitle = '',
  maxShareItems,
  onClose,
  onCreated,
}: {
  base: string
  items: Item[]
  initialIds: string[]
  initialTitle?: string
  maxShareItems?: number
  onClose: () => void
  onCreated?: (created: ShareCreated) => void
}) {
  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    const allowed = new Set(items.map((item) => item.id))
    const unique: string[] = []
    for (const id of initialIds) {
      if (allowed.has(id) && !unique.includes(id)) unique.push(id)
    }
    return unique
  })
  const [expanded, setExpanded] = useState(false)
  const [pickingMore, setPickingMore] = useState(false)
  const [pickQuery, setPickQuery] = useState('')
  const [title, setTitle] = useState(initialTitle.slice(0, MAX_TITLE_CHARS))
  const [presets, setPresets] = useState<SharePresets>(emptySharePresets)
  const [expiresIn, setExpiresIn] = useState('1d')
  const [maxViews, setMaxViews] = useState('1')
  const [createdLink, setCreatedLink] = useState<ShareCreated | null>(null)
  const [createdKind, setCreatedKind] = useState<Item['kind'] | null>(null)
  const [busy, setBusy] = useState(false)
  const [revoking, setRevoking] = useState(false)
  const [copiedKey, setCopiedKey] = useState<'url' | 'direct' | null>(null)

  useEffect(() => {
    let cancelled = false
    api<SharePresets>('/api/me/share-presets')
      .then((body) => {
        if (!cancelled) setPresets({ ...emptySharePresets, ...body })
      })
      .catch((error: unknown) => {
        if (!cancelled && !(error instanceof ApiError && (error.status === 401 || error.status === 404))) toast.error(errorText(error))
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!copiedKey) return
    const timer = window.setTimeout(() => setCopiedKey(null), 1800)
    return () => window.clearTimeout(timer)
  }, [copiedKey])

  const itemMap = useMemo(() => new Map(items.map((item) => [item.id, item])), [items])
  const selectedItems = useMemo(
    () => selectedIds.map((id) => itemMap.get(id)).filter((item): item is Item => Boolean(item)),
    [itemMap, selectedIds],
  )
  const selectedSet = useMemo(() => new Set(selectedItems.map((item) => item.id)), [selectedItems])
  const totalFileBytes = useMemo(
    () => selectedItems.reduce((sum, item) => sum + (item.kind === 'file' ? item.size : 0), 0),
    [selectedItems],
  )
  const remainingItems = useMemo(() => {
    const needle = pickQuery.trim().toLowerCase()
    return items.filter((item) => {
      if (selectedSet.has(item.id)) return false
      if (!needle) return true
      const hay = `${item.filename ?? ''}\n${item.text ?? ''}`.toLowerCase()
      return hay.includes(needle)
    })
  }, [items, pickQuery, selectedSet])

  const isSingle = selectedItems.length === 1
  const directKind = createdKind ?? (isSingle ? selectedItems[0]?.kind ?? null : null)
  const directLabel = directKind === 'text' ? '纯文本直链' : '文件直链'
  const directHint =
    directKind === 'text'
      ? '打开直接显示纯文本原始内容，适合订阅链接或 curl 拉取，与分享页共用有效期和次数。'
      : '文件直链打开即下载，与分享页共用有效期和次数。'
  const overLimit = typeof maxShareItems === 'number' && selectedItems.length > maxShareItems
  const expiryOptions = [...shareExpiryChoices(presets).map(({ expiresIn: value, label }) => [value, label]), ['never', '不过期']]
  const viewOptions = [...shareChoices(defaultShareViews, presets.views).map((views) => [String(views), views === 1 ? '仅一次' : `${views} 次`]), ['', '不限']]
  const shownSelected = expanded || selectedItems.length <= MAX_COLLAPSED_ITEMS ? selectedItems : selectedItems.slice(0, MAX_COLLAPSED_ITEMS)
  const hiddenCount = selectedItems.length - shownSelected.length

  function removeItem(id: string) {
    setSelectedIds((current) => current.filter((entry) => entry !== id))
    setCreatedLink(null)
    setCreatedKind(null)
  }

  function addItem(id: string) {
    if (selectedSet.has(id)) return
    if (typeof maxShareItems === 'number' && selectedItems.length >= maxShareItems) {
      toast.error(`单次最多分享 ${maxShareItems} 条内容`)
      return
    }
    setSelectedIds((current) => (current.includes(id) ? current : [...current, id]))
    setCreatedLink(null)
    setCreatedKind(null)
  }

  async function createLink() {
    if (busy || selectedItems.length === 0) return
    if (typeof maxShareItems === 'number' && selectedItems.length > maxShareItems) {
      toast.error(`单次最多分享 ${maxShareItems} 条内容`)
      return
    }
    setBusy(true)
    try {
      const ids = selectedItems.map((item) => item.id)
      const singleItemKind = ids.length === 1 ? (selectedItems[0]?.kind ?? null) : null
      const created =
        ids.length === 1
          ? await api<ShareCreated>(`${base}/items/${ids[0]}/shares`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ expiresIn, maxViews: maxViews ? Number(maxViews) : null }),
            })
          : await api<ShareCreated>(`${base}/shares`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                itemIds: ids,
                expiresIn,
                maxViews: maxViews ? Number(maxViews) : null,
                title: title.trim() || null,
              }),
            })
      setCreatedKind(singleItemKind)
      setCreatedLink(created)
      onCreated?.(created)
      try {
        await copyText(created.url)
        setCopiedKey('url')
        toast.success('分享链接已生成并复制')
      } catch {
        toast.success('链接已生成，请现在复制')
      }
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  async function revokeCreated() {
    if (!createdLink || revoking) return
    setRevoking(true)
    try {
      await api(`${base}/shares/${createdLink.id}`, { method: 'DELETE' })
      setCreatedLink(null)
      setCreatedKind(null)
      toast.success('已撤销')
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setRevoking(false)
    }
  }

  return (
    <Modal title={isSingle ? '分享内容' : '多条目分享'} onClose={onClose} wide>
      <div className="space-y-4" data-bundle-share-modal="">
        <p className="text-xs leading-relaxed text-muted-foreground">
          只读。知道链接的人无需登录即可查看。支持文件和文本混选；单条内容过期或撤回后，其余有效内容仍可访问。
        </p>

        <section aria-label="已选条目" className="rounded-[var(--radius-md)] border border-[var(--line-1)] bg-[var(--surface-0)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-medium text-fg tabular-nums">
                已选 {selectedItems.length} 项
                {typeof maxShareItems === 'number' ? ` / ${maxShareItems}` : ''}
              </span>
              {totalFileBytes > 0 ? <span className="dd-mono text-muted-foreground">文件共 {formatBytes(totalFileBytes)}</span> : null}
            </div>
            {items.length > selectedItems.length ? (
              <button
                type="button"
                onClick={() => setPickingMore((open) => !open)}
                className="inline-flex min-h-8 items-center gap-1 rounded-[var(--radius-sm)] px-2 text-xs font-medium text-fg-2 hover:bg-[var(--surface-2)] hover:text-fg"
              >
                <PlusIcon className="size-3.5" aria-hidden="true" />
                {pickingMore ? '收起列表' : '添加更多'}
              </button>
            ) : null}
          </div>

          {selectedItems.length === 0 ? (
            <p className="mt-2 text-xs text-muted-foreground">还没有选中条目，请点击上方「添加更多」或关闭后重新选择。</p>
          ) : (
            <div className="mt-2.5 flex flex-wrap gap-1.5" data-bundle-selected-list="">
              {shownSelected.map((item) => (
                <span
                  key={item.id}
                  data-bundle-chip={item.id}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--line-2)] bg-[var(--surface-1)] py-1 pr-1 pl-2 text-xs text-fg"
                >
                  {item.kind === 'file' ? (
                    item.hasThumbnail ? (
                      <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    ) : (
                      <FileIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    )
                  ) : (
                    <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  )}
                  <span className="max-w-[14rem] truncate">{itemLabel(item)}</span>
                  {item.kind === 'file' ? <span className="dd-mono shrink-0 text-[10.5px] text-muted-foreground">{formatBytes(item.size)}</span> : null}
                  <button
                    type="button"
                    aria-label={`移除 ${itemLabel(item)}`}
                    onClick={() => removeItem(item.id)}
                    className="grid size-5 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-[var(--surface-2)] hover:text-fg"
                  >
                    <XIcon className="size-3" aria-hidden="true" />
                  </button>
                </span>
              ))}
              {selectedItems.length > MAX_COLLAPSED_ITEMS ? (
                <button
                  type="button"
                  onClick={() => setExpanded((value) => !value)}
                  className="inline-flex h-7 items-center rounded-full border border-[var(--line-1)] bg-[var(--surface-2)] px-2.5 text-xs font-medium text-fg-2 hover:border-[var(--line-2)] hover:text-fg"
                >
                  {expanded ? '收起' : `+${hiddenCount} 项`}
                </button>
              ) : null}
            </div>
          )}

          {overLimit ? (
            <p role="alert" className="mt-2 text-xs text-destructive">
              当前已选 {selectedItems.length} 项，超过单次分享上限（{maxShareItems} 条），请先移除多余条目。
            </p>
          ) : null}

          {pickingMore ? (
            <div className="mt-3 border-t border-[var(--line-1)] pt-3" data-bundle-picker="">
              <label className="relative flex min-h-9 items-center rounded-[var(--radius-sm)] border border-[var(--line-2)] bg-[var(--surface-1)]">
                <SearchIcon className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" aria-hidden="true" />
                <span className="sr-only">筛选可添加的条目</span>
                <input
                  type="search"
                  value={pickQuery}
                  onChange={(event) => setPickQuery(event.target.value)}
                  placeholder="搜索其他可分享的文本或文件…"
                  className="w-full bg-transparent py-1.5 pr-3 pl-8 text-xs text-fg outline-none placeholder:text-muted-foreground"
                />
              </label>
              <ul className="mt-2 max-h-44 space-y-1 overflow-y-auto">
                {remainingItems.length === 0 ? (
                  <li className="py-2 text-center text-xs text-muted-foreground">没有可添加的其他条目</li>
                ) : (
                  remainingItems.map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => addItem(item.id)}
                        className="flex min-h-9 w-full items-center gap-2 rounded-[var(--radius-sm)] px-2 text-left text-xs hover:bg-[var(--surface-2)]"
                      >
                        <PlusIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate">{itemLabel(item)}</span>
                        <span className="dd-mono shrink-0 text-[11px] text-muted-foreground">
                          {item.kind === 'file' ? formatBytes(item.size) : '文本'}
                        </span>
                      </button>
                    </li>
                  ))
                )}
              </ul>
            </div>
          ) : null}
        </section>

        {isSingle ? (
          <p className="text-xs text-muted-foreground">当前仅选 1 项，将自动生成单条目分享链接（保留直链）。</p>
        ) : (
          <label className="block text-xs">
            <span className="font-medium text-fg">分享标题（可选）</span>
            <input
              type="text"
              maxLength={MAX_TITLE_CHARS}
              value={title}
              onChange={(event) => {
                setTitle(event.target.value)
                setCreatedLink(null)
              }}
              placeholder="留空则自动按首项内容命名"
              className="mt-1.5 w-full rounded-[var(--radius-sm)] border border-[var(--line-2)] bg-transparent px-2.5 py-2 text-sm text-fg outline-none focus:border-[var(--line-3)]"
            />
          </label>
        )}

        <div className="flex flex-wrap items-end gap-3">
          <label className="text-xs">
            有效期
            <select
              aria-label="有效期"
              value={expiresIn}
              onChange={(event) => {
                setExpiresIn(event.target.value)
                setCreatedLink(null)
              }}
              className="mt-1 block h-9 rounded-[var(--radius-sm)] border border-[var(--line-2)] bg-[var(--surface-1)] px-2.5 text-xs text-fg"
            >
              {expiryOptions.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs">
            查看次数
            <select
              aria-label="查看次数"
              value={maxViews}
              onChange={(event) => {
                setMaxViews(event.target.value)
                setCreatedLink(null)
              }}
              className="mt-1 block h-9 rounded-[var(--radius-sm)] border border-[var(--line-2)] bg-[var(--surface-1)] px-2.5 text-xs text-fg"
            >
              {viewOptions.map(([value, label]) => (
                <option key={label} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <Button
            type="button"
            size="sm"
            className="h-9"
            disabled={busy || selectedItems.length === 0 || overLimit}
            onClick={() => void createLink()}
          >
            {busy ? '正在生成…' : '生成链接'}
          </Button>
        </div>

        <a href="/settings#share-presets" className="inline-block text-xs text-muted-foreground underline">
          在设置中添加分享选项
        </a>

        {createdLink ? (
          <div className="space-y-3 rounded-[var(--radius-md)] border border-[var(--line-2)] bg-[var(--surface-0)] p-3" data-bundle-created="">
            {([
              ['url', '分享链接', createdLink.url],
              ['direct', directLabel, createdLink.directUrl],
            ] as const).map(([key, label, url]) =>
              url ? (
                <div key={key} className="space-y-1.5">
                  <label className="block text-xs font-medium text-fg">
                    {label}
                    <input
                      readOnly
                      aria-label={label}
                      value={url}
                      className="dd-mono mt-1 w-full rounded-[var(--radius-sm)] border border-[var(--line-2)] bg-[var(--surface-1)] px-2.5 py-1.5 text-xs text-fg"
                    />
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        void copyText(url)
                          .then(() => {
                            setCopiedKey(key)
                            toast.success(`${label}已复制`)
                          })
                          .catch(() => toast.error('复制链接失败，请重试'))
                      }}
                    >
                      {copiedKey === key ? <CheckIcon className="size-3.5 text-[var(--ok)]" aria-hidden="true" /> : <CopyIcon className="size-3.5" aria-hidden="true" />}
                      {copiedKey === key ? '已复制' : `复制${label}`}
                    </Button>
                    {key === 'url' ? (
                      <Button type="button" variant="outline" size="sm" disabled={revoking} onClick={() => void revokeCreated()}>
                        {revoking ? '正在撤销…' : '撤销链接'}
                      </Button>
                    ) : null}
                  </div>
                </div>
              ) : null,
            )}
            {createdLink.directUrl ? <p className="text-xs text-muted-foreground">{directHint}</p> : null}
            <div className="flex justify-end pt-1">
              <Button type="button" size="sm" onClick={onClose}>
                完成
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
