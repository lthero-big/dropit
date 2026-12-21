import { useEffect, useRef, useState, type RefObject } from 'react'
import { Check, Copy, Download, ExternalLink, File, FileText, LayoutGrid, Link2Off, List, RefreshCw } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import { Link, useParams } from 'react-router'
import { toast } from 'sonner'
import { Segmented } from '@/components/board-parts.tsx'
import { MediaViewer, type ViewerMedia } from '@/components/clip-media.tsx'
import { CodeLines, GridBody, RowBody, type ClipVisual } from '@/components/clip-visual.tsx'
import { Logo } from '@/components/logo.tsx'
import { PageLoading } from '@/components/page-loading.tsx'
import { Button } from '@/components/ui/button.tsx'
import { ApiError, api } from '@/lib/api.ts'
import { clipKind, codeSource, parseColor, parseLink } from '@/lib/clip-kind.ts'
import { copyText, formatBytes } from '@/lib/format.ts'
import { MarkdownText } from '@/lib/markdown.tsx'
import { mediaKind } from '@/lib/media.ts'
import type { PublicBundleShare, PublicShare, PublicShareItem, PublicSingleShare } from '@/lib/types.ts'

type ShareState = { kind: 'loading' } | { kind: 'ready'; share: PublicShare } | { kind: 'invalid' } | { kind: 'failed' }
type BundleLayout = 'grid' | 'list'

function isBundleShare(share: PublicShare): share is PublicBundleShare {
  return share.kind === 'bundle'
}

/** The server answers 404 for unknown, expired, revoked and used-up links alike, so they are one "invalid" state. */
function isGone(error: unknown) {
  return error instanceof ApiError && [401, 403, 404, 410].includes(error.status)
}

function entryUrl(token: string, entryId: string, path: 'file' | 'thumbnail' | 'preview' | 'media', access: string): string {
  return `/api/s/${encodeURIComponent(token)}/items/${encodeURIComponent(entryId)}/${path}?access=${encodeURIComponent(access)}`
}

/** RHEA-190 m51 + RHEA-329: single shares stay centered max-w-xl; bundles expand to a multi-item view with gallery & per-item download/copy. */
export function SharePage() {
  const { token = '' } = useParams()
  const [state, setState] = useState<ShareState>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [viewer, setViewer] = useState<ViewerMedia | null>(null)
  const anchor = useRef<HTMLDivElement | null>(null)
  const reduced = useReducedMotion() ?? false

  useEffect(() => {
    let cancelled = false
    setState({ kind: 'loading' })
    setViewer(null)
    api<PublicShare>(`/api/s/${encodeURIComponent(token)}`)
      .then((share) => {
        if (!cancelled) setState({ kind: 'ready', share })
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ kind: isGone(error) ? 'invalid' : 'failed' })
      })
    return () => {
      cancelled = true
    }
  }, [token, attempt])

  if (state.kind === 'loading') return <PageLoading label="正在打开链接…" />

  const bundle = state.kind === 'ready' && isBundleShare(state.share) ? state.share : null

  return (
    <main className="flex min-h-svh flex-col px-4 py-5 sm:px-6 sm:py-6" data-share-page="">
      <header className="flex justify-center">
        <Link to="/" className="rounded-md">
          <Logo />
        </Link>
      </header>
      {bundle ? (
        <section className="mx-auto flex w-full max-w-3xl flex-1 flex-col py-6 sm:py-8" data-share-state={state.kind} data-share-kind="bundle">
          <ShareBundle token={token} share={bundle} reduced={reduced} />
        </section>
      ) : (
        <section className="mx-auto flex w-full max-w-xl flex-1 flex-col items-center justify-center py-10 text-center" data-share-state={state.kind}>
          {state.kind === 'ready' && !isBundleShare(state.share) ? (
            <ShareItem token={token} share={state.share} viewer={viewer} setViewer={setViewer} anchor={anchor} reduced={reduced} />
          ) : state.kind === 'invalid' ? (
            <>
              <span className="grid size-12 place-items-center rounded-full bg-surface-2 text-muted-foreground" aria-hidden="true">
                <Link2Off className="size-5" />
              </span>
              <h1 className="mt-5 text-3xl font-semibold sm:text-4xl">链接无效</h1>
              <p className="mt-3 max-w-sm text-sm text-muted-foreground">链接不存在、已过期、已撤销，或已达到查看次数。</p>
              <Button type="button" variant="outline" className="mt-6" asChild>
                <Link to="/">打开 dropit</Link>
              </Button>
            </>
          ) : (
            <>
              <span className="grid size-12 place-items-center rounded-full bg-surface-2 text-muted-foreground" aria-hidden="true">
                <RefreshCw className="size-5" />
              </span>
              <h1 className="mt-5 text-3xl font-semibold sm:text-4xl">暂时打不开</h1>
              <p className="mt-3 max-w-sm text-sm text-muted-foreground">网络或服务器出了问题，链接本身可能没事。稍后再试一次。</p>
              <Button type="button" className="mt-6" onClick={() => setAttempt((n) => n + 1)}>
                重试
              </Button>
            </>
          )}
        </section>
      )}
    </main>
  )
}

function defaultBundleLayout(items: PublicBundleShare['items']): BundleLayout {
  if (items.length <= 1) return 'list'
  const mediaCount = items.filter((item) => item.kind === 'file' && (item.hasThumbnail || mediaKind(item) !== null)).length
  return mediaCount * 2 >= items.length ? 'grid' : 'list'
}

function bundleItemVisual(token: string, access: string, item: PublicBundleShare['items'][number]): ClipVisual {
  const id = `bundle-${item.entryId}`
  if (item.kind === 'text') {
    const text = item.text ?? ''
    const url = parseLink(text)
    if (url) {
      const site = url.hostname.replace(/^www\./, '')
      const path = `${url.pathname === '/' ? '' : url.pathname}${url.search}`
      return { id, kind: 'link', url: url.href, title: `${site}${path}`, site, href: url.href }
    }
    const color = parseColor(text)
    if (color) return { id, kind: 'color', value: color }
    if (clipKind(item) === 'code') {
      const { lang, body } = codeSource(text)
      return { id, kind: 'code', lang, code: body }
    }
    return { id, kind: 'text', text }
  }
  const name = item.filename?.trim() || (item.hasThumbnail ? '未命名图片' : '未命名文件')
  if (item.hasThumbnail) {
    return {
      id,
      kind: 'image',
      name,
      src: entryUrl(token, item.entryId, 'thumbnail', access),
      full: entryUrl(token, item.entryId, 'preview', access),
      meta: formatBytes(item.size),
    }
  }
  const media = mediaKind(item)
  return {
    id,
    kind: 'file',
    name,
    size: item.size,
    media,
    src: media ? entryUrl(token, item.entryId, 'media', access) : undefined,
    download: entryUrl(token, item.entryId, 'file', access),
  }
}

function ShareBundle({ token, share, reduced }: { token: string; share: PublicBundleShare; reduced: boolean }) {
  const [layout, setLayout] = useState<BundleLayout>(() => defaultBundleLayout(share.items))
  const [openImageId, setOpenImageId] = useState<string | null>(null)
  const [mediaViewer, setMediaViewer] = useState<ViewerMedia | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const anchor = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!copiedId) return
    const timer = window.setTimeout(() => setCopiedId(null), 1400)
    return () => window.clearTimeout(timer)
  }, [copiedId])

  const missingCount = Math.max(0, share.totalCount - share.availableCount)
  const fileCount = share.items.filter((item) => item.kind === 'file').length
  const textCount = share.items.length - fileCount
  const heading = share.title?.trim() || `分享了 ${share.availableCount} 项内容`

  const slides = share.items.flatMap((item) =>
    item.kind === 'file' && item.hasThumbnail
      ? [
          {
            key: item.entryId,
            filename: item.filename?.trim() || '未命名图片',
            byteSize: item.size,
            thumbnailSrc: entryUrl(token, item.entryId, 'thumbnail', share.access),
            previewSrc: entryUrl(token, item.entryId, 'preview', share.access),
            downloadHref: entryUrl(token, item.entryId, 'file', share.access),
          },
        ]
      : [],
  )
  const openIndex = openImageId === null ? -1 : slides.findIndex((slide) => slide.key === openImageId)
  const openSlide = openIndex >= 0 ? slides[openIndex] : null
  const galleryViewer: ViewerMedia | null = openSlide
    ? {
        type: 'image',
        src: openSlide.thumbnailSrc,
        full: openSlide.previewSrc,
        name: openSlide.filename,
        meta: formatBytes(openSlide.byteSize),
        layoutId: `img-bundle-${openSlide.key}`,
        download: openSlide.downloadHref,
      }
    : null

  function copyBundleText(item: PublicBundleShare['items'][number]) {
    const raw = item.text ?? ''
    const value = clipKind(item) === 'code' ? codeSource(raw).body : raw
    void copyText(value)
      .then(() => {
        setCopiedId(item.entryId)
        toast.success('已复制')
      })
      .catch(() => toast.error('复制失败，请重试'))
  }

  return (
    <div className="dd-board flex flex-col gap-5" ref={anchor}>
      <header className="flex flex-wrap items-end justify-between gap-3 border-b border-line-1 pb-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight break-words sm:text-3xl">{heading}</h1>
          <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span>共 {share.availableCount} 项</span>
            {fileCount > 0 && textCount > 0 ? (
              <span>
                （{fileCount} 个文件、{textCount} 条文本）
              </span>
            ) : null}
            {share.totalSize > 0 ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="dd-mono">{formatBytes(share.totalSize)}</span>
              </>
            ) : null}
            <span aria-hidden="true">·</span>
            <span>只读，无需登录</span>
          </p>
        </div>
        {share.items.length > 1 ? (
          <Segmented
            id="share-layout"
            label="查看方式"
            value={layout}
            onChange={setLayout}
            options={[
              { value: 'grid', label: '网格', icon: <LayoutGrid className="size-3.5" /> },
              { value: 'list', label: '列表', icon: <List className="size-3.5" /> },
            ]}
          />
        ) : null}
      </header>

      {missingCount > 0 ? (
        <p
          role="status"
          data-share-missing={missingCount}
          className="rounded-md border border-line-2 bg-surface-2 px-3 py-2 text-xs text-fg-2"
        >
          另有 {missingCount} 项内容已过期或被撤回，以下为当前仍可访问的内容。
        </p>
      ) : null}

      <ul
        className={layout === 'grid' ? 'grid grid-cols-1 items-start gap-3 sm:grid-cols-2' : 'flex flex-col gap-2.5'}
        data-share-bundle-list={layout}
      >
        {share.items.map((item) => {
          const visual = bundleItemVisual(token, share.access, item)
          const Body = layout === 'grid' ? GridBody : RowBody
          const downloadHref = item.kind === 'file' ? entryUrl(token, item.entryId, 'file', share.access) : null
          const copied = copiedId === item.entryId
          const textSlot =
            item.kind === 'text' && visual.kind === 'text' ? (
              <div className="min-w-0 text-left break-words text-[var(--fg)]">
                <MarkdownText text={item.text ?? ''} />
              </div>
            ) : undefined
          const codeSlot =
            visual.kind === 'code' ? (
              <div className="min-w-0 text-left">
                <CodeLines code={visual.code} lines={layout === 'grid' ? 10 : 6} />
              </div>
            ) : undefined

          return (
            <li
              key={item.entryId}
              data-share-entry={item.entryId}
              data-share-entry-kind={item.kind}
              className="dd-card flex flex-col overflow-hidden"
            >
              <div className="flex-1">
                <Body
                  clip={visual}
                  viewing={openImageId === item.entryId || (mediaViewer !== null && mediaViewer.layoutId === `img-bundle-${item.entryId}`)}
                  onView={setMediaViewer}
                  slots={{
                    text: textSlot,
                    code: codeSlot,
                    openImage: item.kind === 'file' && item.hasThumbnail ? () => setOpenImageId(item.entryId) : undefined,
                    imageLabel: `查看 ${item.filename?.trim() || '图片'}`,
                  }}
                />
              </div>
              <footer className="flex items-center justify-between gap-2 border-t border-[var(--line-1)] px-3 py-2 text-xs">
                <span className="min-w-0 truncate text-muted-foreground">
                  {item.kind === 'file' ? (
                    visual.kind === 'image' ? (
                      <span>图片</span>
                    ) : visual.kind === 'file' && visual.media === 'video' ? (
                      <span>视频</span>
                    ) : visual.kind === 'file' && visual.media === 'audio' ? (
                      <span className="dd-mono">音频 · {formatBytes(item.size)}</span>
                    ) : (
                      <span>文件</span>
                    )
                  ) : (
                    <span>文本内容</span>
                  )}
                </span>
                {item.kind === 'file' && downloadHref ? (
                  <Button type="button" variant="outline" size="sm" className="h-8 shrink-0 gap-1.5 px-2.5 text-xs" asChild>
                    <a href={downloadHref}>
                      <Download className="size-3.5" aria-hidden="true" />
                      下载
                    </a>
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 shrink-0 gap-1.5 px-2.5 text-xs"
                    onClick={() => copyBundleText(item)}
                  >
                    {copied ? <Check className="size-3.5 text-[var(--ok)]" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
                    {copied ? '已复制' : '复制'}
                  </Button>
                )}
              </footer>
            </li>
          )
        })}
      </ul>

      <p className="pt-2 text-center text-xs text-muted-foreground">
        {share.maxViews === null ? `已查看 ${share.views} 次` : `已查看 ${share.views} / ${share.maxViews} 次`}
        {share.linkExpiresAt === null ? ' · 链接本身不过期' : ''}
      </p>

      <MediaViewer
        media={galleryViewer ?? mediaViewer}
        anchor={anchor}
        reduced={reduced}
        onClose={() => {
          setOpenImageId(null)
          setMediaViewer(null)
        }}
        gallery={
          galleryViewer && openIndex >= 0
            ? {
                index: openIndex,
                count: slides.length,
                onStep: (delta) => {
                  const slide = slides[openIndex + delta]
                  if (slide) setOpenImageId(slide.key)
                },
              }
            : undefined
        }
      />
    </div>
  )
}

function ShareItem({
  token,
  share,
  viewer,
  setViewer,
  anchor,
  reduced,
}: {
  token: string
  share: PublicSingleShare
  viewer: ViewerMedia | null
  setViewer: (media: ViewerMedia | null) => void
  anchor: RefObject<HTMLDivElement | null>
  reduced: boolean
}) {
  const visual = shareVisual(token, share)
  const rawTextHref = share.access
    ? `/d/${encodeURIComponent(token)}?access=${encodeURIComponent(share.access)}`
    : `/d/${encodeURIComponent(token)}`
  return (
    <>
      <h1 className="text-3xl font-semibold sm:text-4xl">分享的内容</h1>
      <p className="mt-2 text-xs text-muted-foreground">只读。此页面不需要登录。</p>
      {share.item.kind === 'text' ? (
        <div className="mt-6 w-full overflow-hidden rounded-xl border border-line-1 bg-surface-1 text-left" data-share-item="text">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-1 px-4 py-2.5 sm:px-5">
            <span className="text-xs font-medium text-muted-foreground">文本内容</span>
            <Button variant="outline" size="sm" className="h-8 gap-1.5 px-2.5 text-xs" asChild>
              <a href={rawTextHref} target="_blank" rel="noopener noreferrer">
                <FileText className="size-3.5" aria-hidden="true" />
                查看纯文本
                <ExternalLink className="size-3 text-muted-foreground" aria-hidden="true" />
              </a>
            </Button>
          </div>
          <div className="p-4 break-words sm:p-5">
            <MarkdownText text={share.item.text ?? ''} />
          </div>
        </div>
      ) : (
        <div className="mt-6 flex w-full flex-col items-center" data-share-item="file">
          {visual ? (
            <div className="dd-board w-full max-w-md" ref={anchor}>
              <div className="dd-card w-full overflow-hidden text-left" data-share-media={visual.kind === 'image' ? 'image' : visual.kind === 'file' ? visual.media : undefined}>
                <GridBody clip={visual} viewing={viewer !== null} onView={setViewer} slots={{ imageLabel: `查看 ${share.item.filename?.trim() || '图片'}` }} />
              </div>
              <MediaViewer media={viewer} anchor={anchor} reduced={reduced} onClose={() => setViewer(null)} />
            </div>
          ) : (
            <span className="grid size-16 place-items-center rounded-2xl border border-line-1 bg-surface-1 text-muted-foreground shadow-elev-1" aria-hidden="true" data-share-icon="">
              <File className="size-7" />
            </span>
          )}
          <p className="mt-4 max-w-full text-base font-bold break-all">{share.item.filename}</p>
          <p className="mt-1 text-xs text-muted-foreground">{formatBytes(share.item.size)}</p>
          <Button type="button" className="mt-5 w-full max-w-xs sm:w-auto sm:min-w-40" asChild>
            <a href={`/api/s/${encodeURIComponent(token)}/file?access=${encodeURIComponent(share.access)}`}>
              <Download className="size-4" aria-hidden="true" />
              下载
            </a>
          </Button>
        </div>
      )}
      <p className="mt-6 text-xs text-muted-foreground">
        {share.maxViews === null ? `已查看 ${share.views} 次` : `已查看 ${share.views} / ${share.maxViews} 次`}
        {share.linkExpiresAt === null ? ' · 链接本身不过期' : ''}
      </p>
    </>
  )
}

/** RHEA-190 step 6: the shared file plays / opens exactly like a clip on the board (RHEA-191 demo). */
function shareVisual(token: string, share: PublicSingleShare): ClipVisual | null {
  const item: PublicShareItem = share.item
  if (item.kind !== 'file') return null
  const url = (path: string) => `/api/s/${encodeURIComponent(token)}/${path}?access=${encodeURIComponent(share.access)}`
  const name = item.filename?.trim() || (item.hasThumbnail ? '未命名图片' : '未命名文件')
  if (item.hasThumbnail) return { id: `share-${token}`, kind: 'image', name, src: url('thumbnail'), full: url('preview'), meta: formatBytes(item.size) }
  const media = mediaKind({ ...item, hasThumbnail: item.hasThumbnail })
  if (media !== 'video' && media !== 'audio') return null
  return { id: `share-${token}`, kind: 'file', name, size: item.size, media, src: url('media'), download: url('file') }
}
