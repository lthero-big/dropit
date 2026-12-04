import { useEffect, useId, useImperativeHandle, useRef, useState, type Ref } from 'react'
import { AnimatePresence, animate, motion, useMotionValue, useSpring } from 'motion/react'
import { FileIcon, FileTextIcon, ImageIcon, Share2Icon, Trash2Icon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button.tsx'
import { formatBytes } from '@/lib/format.ts'
import { dur, easeIn, easeOut, springBounce } from '@/lib/motion.ts'
import { FOLDER_H, FOLDER_HIT, FOLDER_MAGNET, FOLDER_W, type TrashAnchor, type TrashHandle } from '@/lib/trash-anchor.ts'
import type { Item } from '@/lib/types.ts'

/**
 * PC tactile share folder inspired by 21st.dev "Folder Interaction" (0xUrvish):
 * - Frosted-glass front lid tilting back -40deg along its bottom hinge (perspective 900px)
 * - Up to 3 real mini paper cards fanning out with 3 distinct spring stiffness/damping pairs
 * - Symmetric left-side drag target (mirroring right-side TrashBin) + bottom-right dock when non-empty.
 */

const LID_PATH =
  'M104.615 0.350494L33.1297 0.838776C32.7542 0.841362 32.3825 0.881463 32.032 0.918854C31.6754 0.956907 31.3392 0.992086 31.0057 0.992096H31.0047C30.6871 0.99235 30.3673 0.962051 30.0272 0.929596C29.6927 0.897686 29.3384 0.863802 28.9803 0.866119L13.2693 0.967682H13.2527L13.2352 0.969635C13.1239 0.981406 13.0121 0.986674 12.9002 0.986237H9.91388C8.33299 0.958599 6.76052 1.22345 5.27423 1.76651H5.27325C4.33579 2.11246 3.48761 2.66213 2.7879 3.37393L2.49689 3.68839L2.492 3.69424C1.62667 4.73882 1.00023 5.96217 0.656067 7.27725C0.653324 7.28773 0.654065 7.29886 0.652161 7.30948C0.3098 8.62705 0.257231 10.0048 0.499817 11.3446L12.2147 114.399L12.2156 114.411L12.2176 114.423C12.6046 116.568 13.7287 118.508 15.3934 119.902C17.058 121.297 19.1572 122.056 21.3231 122.049V122.05H215.379C217.76 122.02 220.064 121.192 221.926 119.698V119.697C223.657 118.384 224.857 116.485 225.305 114.35L225.307 114.339L235.914 53.3798L235.968 53.1093L235.97 53.0985L235.971 53.0888C236.134 51.8978 236.044 50.685 235.705 49.5321C235.307 48.1669 234.63 46.9005 233.717 45.8144L233.383 45.4296C232.58 44.5553 231.614 43.8449 230.539 43.3398C229.311 42.7628 227.971 42.4685 226.616 42.4774H146.746C144.063 42.4705 141.423 41.8004 139.056 40.5263C136.691 39.2522 134.671 37.4127 133.175 35.1689L113.548 5.05948L113.544 5.05362L113.539 5.04776C112.545 3.65165 111.238 2.51062 109.722 1.72061C108.266 0.886502 106.627 0.422235 104.952 0.365143V0.364166L104.633 0.350494H104.615Z'

/** 0xUrvish three-sheet spring stagger (left / mid / right). */
const PAGE_SLOTS = [
  {
    init: { rotate: -3, x: -11, y: 2 },
    open: { rotate: -9, x: -23, y: -21 },
    spring: { type: 'spring' as const, stiffness: 160, damping: 22 },
    zIndex: 1,
  },
  {
    init: { rotate: 0, x: 0, y: 0 },
    open: { rotate: 1, x: 1, y: -27 },
    spring: { type: 'spring' as const, stiffness: 190, damping: 24 },
    zIndex: 3,
  },
  {
    init: { rotate: 3.5, x: 12, y: 1 },
    open: { rotate: 9, x: 24, y: -22 },
    spring: { type: 'spring' as const, stiffness: 170, damping: 21 },
    zIndex: 2,
  },
] as const

const LID_SPRING = { type: 'spring' as const, stiffness: 250, damping: 25 }

function itemSummary(item: Item): string {
  if (item.kind === 'file') return item.filename?.trim() || (item.hasThumbnail ? '未命名图片' : '未命名文件')
  const line = (item.text ?? '').replace(/\s+/g, ' ').trim()
  return line.length > 36 ? `${line.slice(0, 36)}…` : line || '文本条目'
}

function FolderVisual({
  items,
  base,
  lidAngle,
  fanned,
  armed = false,
  gulp = false,
  reduced = false,
  compact = false,
}: {
  items: Item[]
  base: string | null
  lidAngle: number
  fanned: boolean
  armed?: boolean
  gulp?: boolean
  reduced?: boolean
  compact?: boolean
}) {
  const uid = useId().replace(/:/g, '')
  const clipId = `folder-clip-${uid}`
  const pathId = `folder-path-${uid}`
  const gradFillId = `folder-g0-${uid}`
  const gradStrokeId = `folder-g1-${uid}`
  const preview = items.slice(-3)
  // Order slots: 1 item -> center; 2 items -> left + center; 3 items -> left + right + center (middle on top).
  const placed =
    preview.length === 1
      ? [{ item: preview[0]!, slot: PAGE_SLOTS[1] }]
      : preview.length === 2
        ? [
            { item: preview[0]!, slot: PAGE_SLOTS[0] },
            { item: preview[1]!, slot: PAGE_SLOTS[1] },
          ]
        : preview.length === 3
          ? [
              { item: preview[0]!, slot: PAGE_SLOTS[0] },
              { item: preview[2]!, slot: PAGE_SLOTS[2] },
              { item: preview[1]!, slot: PAGE_SLOTS[1] },
            ]
          : []

  const w = compact ? FOLDER_W : 94
  const h = compact ? FOLDER_H : 66
  const scaleX = compact ? 0.85 : 1

  return (
    <div className="relative select-none" style={{ width: w, height: h, perspective: 900 }}>
      <svg width="0" height="0" className="pointer-events-none absolute" aria-hidden="true">
        <defs>
          <path id={pathId} d={LID_PATH} />
          <clipPath id={clipId} clipPathUnits="objectBoundingBox">
            <use href={`#${pathId}`} transform="scale(0.0042553 0.0082645)" />
          </clipPath>
        </defs>
      </svg>

      {/* Halo glow while armed */}
      <motion.span
        aria-hidden="true"
        className="pointer-events-none absolute -inset-3 rounded-2xl"
        animate={
          armed && !reduced
            ? { opacity: [0.5, 0.2, 0.5], scale: [1.04, 1.18, 1.04] }
            : { opacity: 0, scale: 0.96 }
        }
        transition={armed ? { duration: 1.1, repeat: Infinity, ease: 'easeInOut' } : { duration: dur.fast }}
        style={{ background: 'radial-gradient(circle, color-mix(in oklab, var(--brand) 38%, transparent) 0%, transparent 72%)' }}
      />

      {/* Dark ink backplate */}
      <div
        className="relative mx-auto flex h-full w-[88%] justify-center rounded-[9px] border transition-colors duration-(--dur-fast)"
        style={{
          background: 'color-mix(in oklab, var(--fg) 88%, var(--bg))',
          borderColor: armed || gulp ? 'var(--brand)' : 'color-mix(in oklab, var(--fg) 18%, var(--line-2))',
          boxShadow: 'inset 0 0 12px 4px color-mix(in oklab, var(--bg) 10%, transparent), var(--elev-2)',
        }}
      >
        {placed.length === 0 ? (
          <span
            aria-hidden="true"
            className="mt-2 h-[58%] w-[70%] rounded-[5px] border border-dashed"
            style={{ borderColor: 'color-mix(in oklab, var(--bg) 28%, transparent)' }}
          />
        ) : (
          placed.map(({ item, slot }) => {
            const target = fanned ? slot.open : slot.init
            const thumb = item.kind === 'file' && item.hasThumbnail && base ? `${base}/items/${item.id}/thumbnail` : null
            return (
              <motion.div
                key={item.id}
                data-folder-sheet={item.id}
                initial={reduced ? false : { opacity: 0, y: 8, scale: 0.72 }}
                animate={{
                  opacity: 1,
                  scale: 1,
                  rotate: target.rotate,
                  x: target.x * scaleX,
                  y: target.y * scaleX,
                }}
                transition={reduced ? { duration: 0 } : slot.spring}
                style={{ zIndex: slot.zIndex }}
                className="pointer-events-none absolute top-1.5 left-1/2 -ml-[21px] h-[44px] w-[42px] overflow-hidden rounded-[6px] border border-[var(--line-2)] bg-[var(--surface-1)] shadow-[0_6px_12px_-4px_rgba(0,0,0,0.28)]"
              >
                {thumb ? (
                  <img src={thumb} alt="" draggable={false} className="size-full object-cover" />
                ) : (
                  <div className="flex size-full flex-col gap-1 p-1.5">
                    <span className="flex items-center gap-1">
                      <span className="size-1.5 shrink-0 rounded-[2px] bg-[var(--brand)]" />
                      <span className="dd-mono truncate text-[6.5px] font-semibold text-[var(--fg-2)]">
                        {item.kind === 'file' ? 'FILE' : 'TEXT'}
                      </span>
                    </span>
                    <span className="h-[3px] w-full rounded-full bg-[var(--line-2)]" />
                    <span className="h-[3px] w-4/5 rounded-full bg-[var(--line-1)]" />
                    <span className="h-[3px] w-3/5 rounded-full bg-[var(--line-1)]" />
                  </div>
                )}
              </motion.div>
            )
          })
        )}
      </div>

      {/* Frosted glass front lid (tilts open along bottom edge) */}
      <motion.div
        aria-hidden="true"
        data-folder-lid=""
        animate={{ rotateX: lidAngle }}
        transition={reduced ? { duration: 0 } : LID_SPRING}
        style={{ transformOrigin: '50% 100%', height: Math.round(h * 0.84) }}
        className="pointer-events-none absolute inset-x-[-1px] bottom-[-1px] z-20"
      >
        <div
          className="absolute inset-0"
          style={{
            backdropFilter: 'blur(6.5px)',
            WebkitBackdropFilter: 'blur(6.5px)',
            clipPath: `url(#${clipId})`,
            background: armed || gulp ? 'color-mix(in oklab, var(--brand) 28%, transparent)' : 'color-mix(in oklab, var(--surface-1) 52%, transparent)',
          }}
        />
        <svg viewBox="0 0 235 121" fill="none" preserveAspectRatio="none" className="relative block size-full overflow-visible">
          <defs>
            <linearGradient id={gradFillId} x1="114.7" y1="0.7" x2="114.7" y2="121.7" gradientUnits="userSpaceOnUse">
              <stop stopColor="var(--surface-1)" stopOpacity={armed || gulp ? '0.45' : '0.32'} />
              <stop offset="1" stopColor="var(--fg)" stopOpacity="0.24" />
            </linearGradient>
            <linearGradient id={gradStrokeId} x1="114.7" y1="0.7" x2="114.7" y2="121.7" gradientUnits="userSpaceOnUse">
              <stop stopColor={armed || gulp ? 'var(--brand)' : 'var(--line-3)'} stopOpacity="0.8" />
              <stop offset="1" stopColor={armed || gulp ? 'var(--brand)' : 'var(--fg)'} stopOpacity="0.45" />
            </linearGradient>
          </defs>
          <path d={LID_PATH} fill={`url(#${gradFillId})`} stroke={`url(#${gradStrokeId})`} strokeWidth="2.4" />
        </svg>
      </motion.div>

      {/* Item count badge */}
      <AnimatePresence>
        {items.length > 0 ? (
          <motion.span
            key="count"
            data-folder-count=""
            initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.4 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.4, transition: { duration: dur.fast } }}
            transition={springBounce}
            className="dd-mono absolute -top-2 -right-1.5 z-30 grid min-w-5 place-items-center rounded-full bg-[var(--brand)] px-1.5 py-0.5 text-[10.5px] leading-none font-semibold text-[var(--brand-fg)] tabular-nums shadow-[var(--elev-2)]"
          >
            {items.length}
          </motion.span>
        ) : null}
      </AnimatePresence>
    </div>
  )
}

export function ShareFolder({
  anchor,
  gulp,
  draggingItemId,
  items,
  base,
  maxShareItems,
  dockedComposer = false,
  reduced,
  handle,
  onRemove,
  onClear,
  onOpenShare,
}: {
  /** Active drag target anchor (left of dragged card); null when not dragging. */
  anchor: TrashAnchor | null
  /** A card was just dropped into the folder: play elastic gulp before hiding drag target. */
  gulp: boolean
  /** ID of the card currently being dragged (to detect duplicate drop). */
  draggingItemId: string | null
  /** Items currently collected in the share folder. */
  items: Item[]
  base: string | null
  maxShareItems?: number
  /** Narrow desktop viewport where composer is docked at bottom. */
  dockedComposer?: boolean
  reduced: boolean
  handle: Ref<TrashHandle>
  onRemove: (id: string) => void
  onClear: () => void
  onOpenShare: () => void
}) {
  const [hotAnchor, setHotAnchor] = useState<TrashAnchor | null>(null)
  const [hoverDock, setHoverDock] = useState(false)
  const [popoverOpen, setPopoverOpen] = useState(false)
  const dockRef = useRef<HTMLDivElement | null>(null)
  const pullX = useMotionValue(0)
  const pullY = useMotionValue(0)
  const mx = useSpring(pullX, { stiffness: 380, damping: 24 })
  const my = useSpring(pullY, { stiffness: 380, damping: 24 })

  useImperativeHandle(
    handle,
    () => ({
      track(x, y) {
        if (!anchor) return false
        const dx = x - anchor.x
        const dy = y - anchor.y
        const d = Math.hypot(dx, dy)
        if (!reduced) {
          const k = d < FOLDER_MAGNET ? 0.24 * (1 - d / FOLDER_MAGNET) + 0.08 : 0
          pullX.set(Math.max(-18, Math.min(18, dx * k)))
          pullY.set(Math.max(-18, Math.min(18, dy * k)))
        }
        const over = d < FOLDER_HIT
        const nextHot = over ? anchor : null
        setHotAnchor((prev) => (prev === nextHot ? prev : nextHot))
        return over
      },
      mouth() {
        return anchor ? { x: anchor.x + mx.get(), y: anchor.y + my.get() } : null
      },
    }),
    [anchor, reduced, pullX, pullY, mx, my],
  )

  useEffect(() => {
    if (anchor && !gulp) return
    const a = animate(pullX, 0, springBounce)
    const b = animate(pullY, 0, springBounce)
    return () => {
      a.stop()
      b.stop()
    }
  }, [anchor, gulp, pullX, pullY])

  const effectivePopoverOpen = popoverOpen && items.length > 0 && anchor === null

  useEffect(() => {
    if (!effectivePopoverOpen) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target || dockRef.current?.contains(target)) return
      setPopoverOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPopoverOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [effectivePopoverOpen])

  const hot = anchor !== null && hotAnchor === anchor
  const armed = hot && !gulp
  const alreadyCollected = Boolean(draggingItemId && items.some((item) => item.id === draggingItemId))
  const atLimit = !alreadyCollected && typeof maxShareItems === 'number' && items.length >= maxShareItems
  const canAccept = armed && !alreadyCollected && !atLimit
  const from = anchor?.side === 'right' ? { x: -18 } : anchor?.side === 'below' ? { y: -14 } : { x: 18 }
  const showDock = anchor === null && items.length > 0
  const totalBytes = items.reduce((sum, item) => sum + (item.kind === 'file' ? item.size : 0), 0)

  const dragCaption = gulp
    ? '已放入分享夹'
    : armed && alreadyCollected
      ? '已在分享夹中'
      : armed && atLimit
        ? `已达上限（${maxShareItems}）`
        : armed
          ? '松手放入分享夹'
          : items.length > 0
            ? `分享夹 (${items.length})`
            : '拖入分享夹'

  return (
    <>
      {/* 1. Drag-time symmetric left folder target */}
      <AnimatePresence>
        {anchor ? (
          <motion.div
            key="share-folder-drag"
            data-share-folder="drag"
            data-hot={canAccept || undefined}
            aria-hidden="true"
            className="pointer-events-none fixed z-[60]"
            style={{ left: anchor.x - FOLDER_W / 2, top: anchor.y - FOLDER_H / 2, width: FOLDER_W, height: FOLDER_H, x: mx, y: my }}
          >
            <motion.div
              className="relative grid size-full place-items-center"
              initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.52, ...from }}
              animate={
                reduced
                  ? { opacity: 1 }
                  : {
                      opacity: 1,
                      scale: gulp ? [1.18, 0.88, 1.06, 1] : canAccept ? 1.12 : 1,
                      x: 0,
                      y: 0,
                    }
              }
              exit={reduced ? { opacity: 0, transition: { duration: dur.fast } } : { opacity: 0, scale: 0.6, transition: { duration: dur.base, ease: easeIn } }}
              transition={gulp ? { duration: 0.42, ease: easeOut } : springBounce}
            >
              <FolderVisual
                items={items}
                base={base}
                lidAngle={canAccept ? -40 : 0}
                fanned={canAccept}
                armed={canAccept}
                gulp={gulp}
                reduced={reduced}
                compact
              />
              <motion.span
                className="dd-mono absolute top-full left-1/2 mt-2.5 -translate-x-1/2 whitespace-nowrap rounded-[var(--radius-sm)] border border-[var(--line-1)] bg-[var(--surface-1)] px-1.5 py-0.5 text-[11px] font-medium shadow-[var(--elev-1)]"
                animate={{ color: canAccept || gulp ? 'var(--brand)' : 'var(--fg-3)' }}
                transition={{ duration: dur.fast }}
              >
                {dragCaption}
              </motion.span>
            </motion.div>
          </motion.div>
        ) : null}
      </AnimatePresence>

      {/* 2. Bottom-right docked folder — visible ONLY when non-empty and not dragging */}
      <AnimatePresence>
        {showDock ? (
          <motion.div
            key="share-folder-dock"
            ref={dockRef}
            data-share-folder="dock"
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 20, scale: 0.85 }}
            animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: 16, scale: 0.86, transition: { duration: dur.fast, ease: easeIn } }}
            transition={springBounce}
            className={`fixed right-5 z-40 flex flex-col items-end ${
              dockedComposer ? 'bottom-[calc(112px+env(safe-area-inset-bottom))]' : 'bottom-6'
            }`}
          >
            <AnimatePresence>
              {effectivePopoverOpen ? (
                <motion.div
                  key="folder-popover"
                  role="dialog"
                  aria-label="分享夹"
                  data-share-folder-popover=""
                  initial={reduced ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.96 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={reduced ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.96, transition: { duration: dur.fast, ease: easeIn } }}
                  transition={springBounce}
                  className="mb-3 w-80 max-w-[calc(100vw-2.5rem)] rounded-[var(--radius-lg)] border border-[var(--line-2)] bg-[color-mix(in_oklab,var(--surface-1)_96%,transparent)] p-3 text-[var(--fg)] shadow-[var(--elev-3)] backdrop-blur-xl"
                >
                  <div className="flex items-center justify-between gap-2 pb-2">
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-fg tabular-nums">
                        分享夹 · 已选 {items.length} 项
                        {typeof maxShareItems === 'number' ? <span className="dd-mono font-normal text-[var(--fg-3)]"> / {maxShareItems}</span> : null}
                      </p>
                      {totalBytes > 0 ? <p className="dd-mono text-[11px] text-[var(--fg-3)]">文件共 {formatBytes(totalBytes)}</p> : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setPopoverOpen(false)
                        onClear()
                      }}
                      className="inline-flex h-7 items-center gap-1 rounded-[var(--radius-sm)] px-2 text-xs text-[var(--fg-3)] hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
                    >
                      <Trash2Icon className="size-3" aria-hidden="true" />
                      清空
                    </button>
                  </div>

                  <ul className="max-h-52 space-y-1 overflow-y-auto border-y border-[var(--line-1)] py-2" data-share-folder-list="">
                    {items.map((item) => {
                      const label = itemSummary(item)
                      return (
                        <li key={item.id} className="flex items-center gap-2 rounded-[var(--radius-sm)] px-1.5 py-1 text-xs hover:bg-[var(--surface-2)]">
                          {item.kind === 'file' ? (
                            item.hasThumbnail && base ? (
                              <img src={`${base}/items/${item.id}/thumbnail`} alt="" className="size-6 shrink-0 rounded-[4px] object-cover" />
                            ) : item.hasThumbnail ? (
                              <ImageIcon className="size-4 shrink-0 text-[var(--fg-3)]" aria-hidden="true" />
                            ) : (
                              <FileIcon className="size-4 shrink-0 text-[var(--fg-3)]" aria-hidden="true" />
                            )
                          ) : (
                            <FileTextIcon className="size-4 shrink-0 text-[var(--fg-3)]" aria-hidden="true" />
                          )}
                          <span className="min-w-0 flex-1 truncate text-fg">{label}</span>
                          {item.kind === 'file' ? <span className="dd-mono shrink-0 text-[10.5px] text-[var(--fg-3)]">{formatBytes(item.size)}</span> : null}
                          <button
                            type="button"
                            aria-label={`从分享夹移出 ${label}`}
                            onClick={() => onRemove(item.id)}
                            className="grid size-6 shrink-0 place-items-center rounded-full text-[var(--fg-3)] hover:bg-[var(--surface-1)] hover:text-[var(--fg)]"
                          >
                            <XIcon className="size-3.5" aria-hidden="true" />
                          </button>
                        </li>
                      )
                    })}
                  </ul>

                  <div className="mt-2.5 flex items-center justify-end gap-2">
                    <Button
                      type="button"
                      size="sm"
                      className="h-9 w-full gap-1.5 text-xs font-semibold"
                      data-folder-share-cta=""
                      onClick={() => {
                        setPopoverOpen(false)
                        onOpenShare()
                      }}
                    >
                      <Share2Icon className="size-3.5" aria-hidden="true" />
                      生成分享链接 ({items.length})
                    </Button>
                  </div>
                </motion.div>
              ) : null}
            </AnimatePresence>

            <button
              type="button"
              aria-label={`打开分享夹（已选 ${items.length} 项）`}
              aria-expanded={effectivePopoverOpen}
              aria-haspopup="dialog"
              data-share-folder-trigger=""
              onMouseEnter={() => setHoverDock(true)}
              onMouseLeave={() => setHoverDock(false)}
              onFocus={() => setHoverDock(true)}
              onBlur={() => setHoverDock(false)}
              onClick={() => setPopoverOpen((open) => !open)}
              className="group flex flex-col items-center gap-1.5 rounded-2xl p-1 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <FolderVisual
                items={items}
                base={base}
                lidAngle={effectivePopoverOpen ? -40 : hoverDock ? -28 : 0}
                fanned={effectivePopoverOpen || hoverDock}
                reduced={reduced}
              />
              <span className="dd-mono rounded-full border border-[var(--line-2)] bg-[color-mix(in_oklab,var(--surface-1)_92%,transparent)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--fg-2)] shadow-[var(--elev-1)] backdrop-blur-md transition-colors group-hover:border-[var(--line-3)] group-hover:text-[var(--fg)]">
                分享夹 · {items.length}
                {typeof maxShareItems === 'number' ? `/${maxShareItems}` : ''}
              </span>
            </button>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </>
  )
}
