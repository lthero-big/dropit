/**
 * One clip on the real board, drawn with the RHEA-191 paper card
 * (RHEA-190 step 4): shared kind bodies, aging fade/curl, footer countdown,
 * actions revealed on hover / tap, pin-drag + drag-to-trash on fine pointers,
 * swipe-to-copy / swipe-to-retract on touch, fly-in on arrival.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, animate as animateValue, motion, useAnimate, useDragControls, useMotionValue, useTransform, type PanInfo } from 'motion/react'
import { CheckIcon, CheckSquareIcon, CopyIcon, DownloadIcon, EllipsisIcon, FolderMinusIcon, FolderPlusIcon, PencilIcon, PinIcon, PinOffIcon, Share2Icon, Undo2Icon } from 'lucide-react'
import { GroupBadge, GroupDot } from '@/components/board-groups.tsx'
import { DeviceGlyph } from '@/components/device-glyph.tsx'
import { deviceColor } from '@/lib/device.ts'
import { ExpandCapsule } from '@/components/expand-capsule.tsx'
import { HoldToConfirm, MediaViewer, type ViewerMedia } from '@/components/clip-media.tsx'
import { CodeLines, GridBody, RowBody, shortLeft, type ClipVisual } from '@/components/clip-visual.tsx'
import { ConfirmRetract } from '@/components/confirm-retract.tsx'
import { SharePanel } from '@/components/share-panel.tsx'
import { TextReader } from '@/components/text-reader.tsx'
import { Button } from '@/components/ui/button.tsx'
import { MarkdownText } from '@/lib/markdown.tsx'
import { AGING_WINDOW, clipKind, codeSource, parseColor, parseLink } from '@/lib/clip-kind.ts'
import { formatBytes, formatRemain, formatWhen } from '@/lib/format.ts'
import { ghostLabel, ghostTransform } from '@/lib/drag-ghost.ts'
import { groupName } from '@/lib/groups.ts'
import { mediaKind } from '@/lib/media.ts'
import { dur, easeIn, easeOut, springBounce, springSettle } from '@/lib/motion.ts'
import type { TrashHandle } from '@/lib/trash-anchor.ts'
import type { Item } from '@/lib/types.ts'

export type BoardGesture = 'pin-drag' | 'swipe'
/** arrived: a peer's clip flies in · landed: our text drops in · uploaded: our finished upload turns opaque where its placeholder was */
export type Arrival = 'arrived' | 'landed' | 'uploaded'
export type DragPhase =
  | { id: string; rect: DOMRect; canRetract: boolean; canCollect: boolean }
  | { id: string; end: 'cancel' | 'deleted' | 'collected' }

/** Horizontal travel (px) a touch swipe needs: right copies, left opens 确认撤回. */
export const SWIPE = 72
/** where a swiped-left card rests while 确认撤回 waits behind it */
const REVEAL = 92
const touchTarget = { minWidth: 40, minHeight: 40 }
const actionClass =
  'grid size-10 shrink-0 place-items-center rounded-[var(--radius-sm)] border border-[var(--line-2)] bg-[var(--surface-1)] text-[var(--fg-2)] shadow-[var(--elev-1)] transition-colors duration-(--dur-fast) hover:border-[var(--line-3)] hover:text-[var(--fg)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
const confirmClass =
  'inline-flex h-10 min-w-10 shrink-0 items-center justify-center gap-1 rounded-[var(--radius-sm)] border border-primary bg-primary px-2 text-xs font-semibold text-primary-foreground shadow-[var(--elev-1)] hover:bg-primary/85'
const capsuleIconClass =
  'inline-flex size-10 shrink-0 items-center justify-center rounded-md bg-transparent text-fg-2 transition-colors duration-(--dur-fast) hover:bg-surface-2 hover:text-fg'
const INTERACTIVE = 'button, a, input, textarea, select, label, video, audio, form, [data-action], [role="slider"]'
const DESKTOP_SHORTCUT_PASSTHROUGH = '.dd-card-actions, a, input, textarea, select, form, [contenteditable]'

const SENDER_COLOR: Record<string, string> = { 我: 'var(--dev-mac)', 访客: 'var(--dev-pad)' }
export function senderColor(label: string): string {
  return SENDER_COLOR[label] ?? 'var(--dev-phone)'
}

function textOverflows(text: string): boolean {
  const lines = text.split('\n')
  return lines.length > 6 || lines.some((line) => line.length > 42)
}

/** Plain, short, single-line text gets the demo's big display type; anything else keeps Markdown / links. */
function displayable(text: string): boolean {
  return text.length <= 80 && !text.includes('\n') && !/https?:\/\/|[*_`#>[\]|]/.test(text)
}

/** Map a real item onto the shared card visual. */
export function itemVisual(item: Item, base: string | null): ClipVisual {
  const text = item.text ?? ''
  if (item.kind === 'text') {
    const url = parseLink(text)
    if (url) {
      const site = url.hostname.replace(/^www\./, '')
      const path = `${url.pathname === '/' ? '' : url.pathname}${url.search}`
      return { id: item.id, kind: 'link', url: url.href, title: `${site}${path}`, site, href: url.href }
    }
    const color = parseColor(text)
    if (color) return { id: item.id, kind: 'color', value: color }
    if (clipKind(item) === 'code') {
      const { lang, body } = codeSource(text)
      return { id: item.id, kind: 'code', lang, code: body }
    }
    return { id: item.id, kind: 'text', text }
  }
  const name = item.filename?.trim() || (item.hasThumbnail ? '未命名图片' : '未命名文件')
  if (item.hasThumbnail && base) return { id: item.id, kind: 'image', name, src: `${base}/items/${item.id}/thumbnail`, meta: formatBytes(item.size) }
  const media = mediaKind(item)
  return {
    id: item.id,
    kind: 'file',
    name,
    size: item.size,
    media,
    src: media && base ? `${base}/items/${item.id}/media` : undefined,
    download: media && base ? `${base}/items/${item.id}/download` : undefined,
  }
}

function inside(el: HTMLElement | null, x: number, y: number, pad = 24) {
  if (!el) return false
  const r = el.getBoundingClientRect()
  return x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad
}

function preHide(node: HTMLElement, transform?: string) {
  node.style.opacity = '0'
  if (transform) node.style.transform = transform
}

export type BoardCardProps = {
  item: Item
  base: string | null
  now: number
  variant: 'grid' | 'row'
  gesture: BoardGesture
  reduced: boolean
  sender: string
  canEdit: boolean
  canRetract: boolean
  canShare: boolean
  open: boolean
  onOpen: (open: boolean) => void
  copied: boolean
  pending: boolean
  editing: boolean
  editDraft: string
  savingEdit: boolean
  onEditDraft: (value: string) => void
  onStartEdit: () => void
  onSaveEdit: () => void
  onCancelEdit: () => void
  shareOpen: boolean
  onToggleShare: () => void
  textOpen: boolean
  onToggleText: () => void
  arrival: Arrival | null
  arrivalDot: () => HTMLElement | null
  onArrived: () => void
  pinBarRef: RefObject<HTMLElement | null>
  onPinHover: (over: boolean) => void
  trashRef: RefObject<TrashHandle | null>
  folderRef?: RefObject<TrashHandle | null>
  onDragPhase: (phase: DragPhase) => void
  onCopy: () => void
  /** two-step 撤回 → 确认撤回 */
  onRetractClick: () => void
  /** deliberate gestures (hold, trash drop, swipe confirm) skip the second step */
  onRetractNow: () => void
  onPin: (pinned: boolean) => void
  onOpenImage: () => void
  /** the board's image viewer is showing this card's image (its thumbnail hands over the shared layoutId) */
  imageOpen?: boolean
  /** RHEA-190 step 5: known groups; with onMoveGroup the footer shows a group badge */
  groups?: string[]
  onMoveGroup?: (group: string | null) => void
  /**
   * RHEA-190 step 7, pin-drag only: the pointer is at (x, y) while dragging;
   * returns the group chip under it (or null). With `drop` the board files the
   * card into that group and the drag is consumed.
   */
  onGroupDrag?: (x: number, y: number, drop: boolean) => string | null
  /** RHEA-329: desktop share-folder collection & mobile whole-card selection */
  selectionMode?: boolean
  selected?: boolean
  canShiftCollect?: boolean
  onToggleSelect?: (shiftKey: boolean) => void
  onCollectToFolder?: () => boolean
  onStartMultiShare?: () => void
  onUnselectableTap?: () => void
}

export function BoardCard(props: BoardCardProps) {
  const { item, base, now, variant, gesture, reduced, sender, canEdit, canRetract, canShare, open, onOpen, copied, pending, editing } = props
  const [scope, animate] = useAnimate<HTMLDivElement>()
  const cardRef = useRef<HTMLDivElement | null>(null)
  const controls = useDragControls()
  const x = useMotionValue(0)
  const dragX = useMotionValue(0)
  const dragY = useMotionValue(0)
  const copyHint = useTransform(x, [0, SWIPE], [0, 1])
  const undoHint = useTransform(x, [-SWIPE, 0], [1, 0])
  const overTrash = useRef(false)
  const overFolder = useRef(false)
  const overGroup = useRef<string | null>(null)
  const [ghost, setGhost] = useState<{ group: string; x: number; y: number } | null>(null)
  const ghostRef = useRef<HTMLDivElement | null>(null)
  const pointer = useRef({ x: 0, y: 0 })
  // RHEA-190 step 8: drag-to-group is for a desktop mouse only; touch / pen never file a card into a group
  const mouseDrag = useRef(false)
  const dragged = useRef(false)
  const armedAtStart = useRef(false)
  const [hover, setHover] = useState(false)
  const [lifted, setLifted] = useState(false)
  const [dragging, setDragging] = useState(false)
  const liftTimer = useRef(0)
  const [viewer, setViewer] = useState<ViewerMedia | null>(null)
  // RHEA-190 lt2: a long text card opens the full-screen reader instead of growing in place
  const [reading, setReading] = useState(false)
  const remaining = item.expiresAt - now
  const aging = remaining < AGING_WINDOW
  const ratio = Math.max(0, Math.min(1, remaining / AGING_WINDOW))
  const life = aging ? 0.15 + ratio * 0.85 : 1
  const curl = aging ? 1 - ratio : 0
  const visual = itemVisual(item, base)
  const longText = item.kind === 'text' && visual.kind === 'text' && !displayable(item.text ?? '') && textOverflows(item.text ?? '')
  const selecting = Boolean(props.selectionMode)
  const selected = Boolean(props.selected)
  const selectable = canShare && Boolean(props.onToggleSelect)
  const busy = editing || props.shareOpen || selecting
  const canDrag = gesture === 'pin-drag' ? !busy && (canRetract || canShare) : !busy
  // Touch: a left swipe parks the card aside while 确认撤回 waits behind it.
  const armed = gesture === 'swipe' && pending

  useEffect(() => () => window.clearTimeout(liftTimer.current), [])
  useEffect(() => {
    if (gesture !== 'swipe') return
    const c = animateValue(x, armed ? -REVEAL : 0, springBounce)
    return () => c.stop()
  }, [armed, gesture, x])

  // Fly in from a peer's dot in the top bar, or drop from above for our own sends.
  const latest = useRef(props)
  useLayoutEffect(() => {
    latest.current = props
  })
  const arrival = props.arrival
  useLayoutEffect(() => {
    const { arrivalDot, onArrived, reduced: still } = latest.current
    const el = scope.current
    if (!el || !arrival) return
    let cancelled = false
    const finish = () => {
      if (!cancelled) onArrived()
    }
    const b = el.getBoundingClientRect()
    if (still || b.width === 0) {
      finish()
      return
    }
    if (arrival === 'uploaded') {
      // The upload placeholder was translucent; the real card picks up where it left off.
      void animate(el, { opacity: [0.6, 1] }, { duration: dur.base, ease: easeOut }).then(finish)
    } else if (arrival === 'arrived') {
      const dot = arrivalDot()
      const a = dot?.getBoundingClientRect()
      if (!a || a.width === 0) {
        finish()
        return
      }
      const dx = a.left + a.width / 2 - (b.left + b.width / 2)
      const dy = a.top + a.height / 2 - (b.top + b.height / 2)
      preHide(el, `translate(${dx}px, ${dy}px) scale(0.12)`)
      void animate(el, { x: [dx, 0], y: [dy, 0], scale: [0.12, 1], opacity: [0, 1], rotate: [dx > 0 ? 8 : -8, 0] }, { ...springBounce, opacity: { duration: dur.fast } }).then(finish)
    } else {
      preHide(el)
      void animate([
        [el, { y: [-120, 0], scale: [0.7, 1], opacity: [0, 1] }, { type: 'spring', stiffness: 380, damping: 20 }],
        [el, { scaleY: [1, 0.94, 1], scaleX: [1, 1.03, 1] }, { duration: dur.slow, ease: easeOut, at: '-0.15' }],
      ]).then(finish)
    }
    return () => {
      cancelled = true
    }
  }, [arrival, animate, scope])

  const isInteractive = (target: EventTarget | null) => target instanceof Element && target.closest(INTERACTIVE) !== null

  const handleDrag = (_: unknown, info: PanInfo) => {
    if (gesture !== 'pin-drag') return
    const px = info.point.x - window.scrollX
    const py = info.point.y - window.scrollY
    pointer.current = { x: px, y: py }
    if (ghostRef.current) ghostRef.current.style.transform = ghostTransform(px, py)
    const trash = canRetract && (props.trashRef.current?.track(px, py) ?? false)
    const folder = !trash && canShare && (props.folderRef?.current?.track(px, py) ?? false)
    const hit = !trash && !folder && mouseDrag.current ? (props.onGroupDrag?.(px, py, false) ?? null) : null
    const group = hit !== null
    const wasGroup = overGroup.current !== null
    if (hit !== overGroup.current) {
      overGroup.current = hit
      setGhost(hit === null ? null : { group: hit, x: px, y: py })
    }
    if (trash !== overTrash.current || folder !== overFolder.current || group !== wasGroup) {
      overTrash.current = trash
      overFolder.current = folder
      const el = cardRef.current
      if (el) {
        // The card itself never changes scale origin; over a chip it just fades out behind the ghost.
        const pose = trash
          ? { scale: 0.62, rotate: 4, opacity: 0.86 }
          : folder
            ? { scale: 0.68, rotate: -4, opacity: 0.9 }
            : group
              ? { scale: 1.04, rotate: -1.5, opacity: 0 }
              : { scale: 1.04, rotate: -1.5, opacity: 1 }
        if (reduced) void animate(el, { scale: pose.scale, opacity: pose.opacity }, { duration: 0 })
        else void animate(el, pose, group || wasGroup ? { duration: dur.fast, ease: easeOut } : springBounce)
      }
    }
    props.onPinHover(canShare && !item.pinned && !trash && !folder && !group && inside(props.pinBarRef.current, px, py))
  }

  const handleDragEnd = (_: unknown, info: PanInfo) => {
    setDragging(false)
    window.setTimeout(() => {
      dragged.current = false
    }, 0)
    if (gesture === 'swipe') {
      if (armedAtStart.current) {
        armedAtStart.current = false
        // Swiping back right only cancels the open confirm (offset is from -REVEAL).
        if (info.offset.x >= 24) props.onOpen(false)
        animateValue(x, info.offset.x < 24 ? -REVEAL : 0, springBounce)
        if (info.offset.x >= 24 && pending) props.onRetractClick()
        return
      }
      if (info.offset.x >= SWIPE) props.onCopy()
      else if (info.offset.x <= -SWIPE && canRetract && !pending) props.onRetractClick()
      animateValue(x, info.offset.x <= -SWIPE && canRetract ? -REVEAL : 0, springBounce)
      return
    }
    const px = info.point.x - window.scrollX
    const py = info.point.y - window.scrollY
    const trash = canRetract && ((props.trashRef.current?.track(px, py) ?? false) || overTrash.current)
    const folder = !trash && canShare && ((props.folderRef?.current?.track(px, py) ?? false) || overFolder.current)
    overTrash.current = false
    overFolder.current = false
    const wasGhost = overGroup.current !== null
    overGroup.current = null
    setGhost(null)
    const byMouse = mouseDrag.current
    mouseDrag.current = false
    props.onPinHover(false)
    const mouth = props.trashRef.current?.mouth()
    const el = cardRef.current
    if (trash && mouth && el) {
      props.onDragPhase({ id: item.id, end: 'deleted' })
      const r = el.getBoundingClientRect()
      const dx = mouth.x - (r.left + r.width / 2)
      const dy = mouth.y - (r.top + r.height / 2)
      if (reduced) {
        props.onRetractNow()
        return
      }
      void animate(el, { x: dragX.get() + dx, y: dragY.get() + dy, scale: 0.08, rotate: 14, opacity: 0, filter: 'blur(2px)' }, { duration: 0.28, ease: easeIn }).then(() => props.onRetractNow())
      return
    }
    if (folder) {
      const collected = props.onCollectToFolder?.() ?? false
      props.onDragPhase({ id: item.id, end: collected ? 'collected' : 'cancel' })
      window.clearTimeout(liftTimer.current)
      liftTimer.current = window.setTimeout(() => setLifted(false), 600)
      if (el) void animate(el, { scale: 1, rotate: 0, opacity: 1 }, reduced ? { duration: 0 } : springBounce)
      return
    }
    props.onDragPhase({ id: item.id, end: 'cancel' })
    window.clearTimeout(liftTimer.current)
    liftTimer.current = window.setTimeout(() => setLifted(false), 600)
    const card = cardRef.current
    // reappear while it snaps home
    if (card && wasGhost) void animate(card, { scale: 1, rotate: 0, opacity: 1 }, reduced ? { duration: 0 } : springBounce)
    if (byMouse && (props.onGroupDrag?.(px, py, true) ?? null) !== null) return
    const overBar = inside(props.pinBarRef.current, px, py)
    if (!canShare) return
    if (overBar && !item.pinned) props.onPin(true)
    else if (!overBar && item.pinned && Math.hypot(info.offset.x, info.offset.y) > 56) props.onPin(false)
  }

  const textBody: ReactNode = (() => {
    if (item.kind !== 'text' || visual.kind !== 'text') return undefined
    const text = item.text ?? ''
    const long = textOverflows(text)
    if (variant === 'row' && !long && displayable(text)) return <p className="dd-display truncate text-[15px] font-medium">{text}</p>
    if (variant === 'grid' && displayable(text)) return <p className="dd-display text-[20px] font-medium leading-[1.35] tracking-[-0.01em] break-words text-[var(--fg)]">{text}</p>
    // RHEA-190 lt3: long text stays a collapsed preview on the board; only the 展开 button opens the reader.
    return (
      <div className="flex min-w-0 flex-col text-[var(--fg)]" data-text-preview={long ? '' : undefined}>
        <MarkdownText text={text} collapsed={long} />
        {long && !selecting ? (
          <button
            type="button"
            data-action=""
            className="mt-1 inline-flex min-h-10 min-w-10 items-center justify-center self-start rounded-md px-2 text-xs font-medium text-fg-3 hover:text-fg"
            style={touchTarget}
            aria-haspopup="dialog"
            aria-expanded={reading}
            onClick={() => setReading(true)}
          >
            展开
          </button>
        ) : null}
      </div>
    )
  })()

  const codeBody: ReactNode = (() => {
    if (visual.kind !== 'code') return undefined
    const lines = visual.code.split('\n').length
    const long = lines > 5 || textOverflows(visual.code)
    return (
      <div className="flex min-w-0 flex-col">
        {variant === 'row' && !props.textOpen ? <p className="dd-mono truncate text-[12px] text-[var(--fg-2)]">{visual.code.split('\n')[0]}</p> : <CodeLines code={visual.code} lines={props.textOpen ? Infinity : 5} />}
        {long && !selecting ? (
          <button
            type="button"
            data-action=""
            className="mt-1 inline-flex min-h-10 min-w-10 items-center justify-center self-start rounded-md px-2 text-xs font-medium text-fg-3 hover:text-fg"
            style={touchTarget}
            aria-expanded={props.textOpen}
            onClick={props.onToggleText}
          >
            {props.textOpen ? '收起' : '展开'}
          </button>
        ) : null}
      </div>
    )
  })()

  const noop = () => {}
  const slots = {
    text: textBody,
    code: codeBody,
    openImage: selecting ? noop : props.onOpenImage,
    imageLabel: `查看 ${item.filename?.trim() || '图片'}`,
  }
  const Body = variant === 'grid' ? GridBody : RowBody
  const more = (canEdit && !editing) || item.kind === 'file' || canShare

  return (
    <motion.li
      id={`clip-${item.id}`}
      tabIndex={-1}
      data-clip-card=""
      data-clip-id={item.id}
      data-pinned={item.pinned ? '' : undefined}
      data-aging={aging ? '' : undefined}
      data-copied={copied ? '' : undefined}
      layout={reduced ? false : 'position'}
      transition={{ layout: item.pinned ? springBounce : springSettle }}
      className="relative list-none outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      style={{ zIndex: lifted || open ? 30 : undefined }}
    >
      {gesture === 'swipe' ? (
        <div aria-hidden className="pointer-events-none absolute inset-0 flex items-center justify-between overflow-hidden rounded-[var(--radius-md)] px-4 text-[12px] font-medium">
          <motion.span style={{ opacity: copyHint }} className="flex items-center gap-1.5 text-[var(--ok)]">
            <CopyIcon className="size-4" /> 复制
          </motion.span>
          {canRetract ? (
            <motion.span style={{ opacity: undoHint }} className="flex items-center gap-1.5 text-[var(--brand)]">
              撤回 <Undo2Icon className="size-4" />
            </motion.span>
          ) : null}
        </div>
      ) : null}
      {gesture === 'swipe' && canRetract ? <AnimatePresence>{armed ? <ConfirmRetract onConfirm={props.onRetractNow} /> : null}</AnimatePresence> : null}
      <motion.div ref={scope} className="relative">
        <motion.div
          ref={cardRef}
          role={selecting ? 'checkbox' : undefined}
          aria-checked={selecting ? (selectable ? selected : false) : undefined}
          aria-disabled={selecting && !selectable ? true : undefined}
          aria-label={selecting ? `${selected ? '取消选择' : '选择'} ${item.filename?.trim() || item.text?.slice(0, 24) || '条目'}` : undefined}
          tabIndex={selecting ? 0 : undefined}
          data-card=""
          data-capsule-bound=""
          data-open={!selecting && (open || pending) ? '' : undefined}
          data-selecting={selecting ? '' : undefined}
          data-selected={selected ? 'true' : undefined}
          data-unselectable={selecting && !selectable ? 'true' : undefined}
          data-dragging={dragging ? 'true' : undefined}
          data-aging={aging || undefined}
          data-copied={copied || undefined}
          title={selecting && !selectable ? '仅条目作者或空间所有者可分享' : undefined}
          className={`dd-card flex flex-col outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
            selecting
              ? selectable
                ? 'cursor-pointer'
                : 'cursor-not-allowed'
              : canDrag && gesture === 'pin-drag'
                ? 'cursor-grab'
                : ''
          }`}
          style={{
            ['--life' as string]: life,
            ['--curl' as string]: curl,
            x: gesture === 'swipe' ? x : dragX,
            y: gesture === 'swipe' ? undefined : dragY,
            touchAction: gesture === 'swipe' ? 'pan-y' : undefined,
          }}
          drag={canDrag ? (gesture === 'swipe' ? 'x' : true) : false}
          dragListener={gesture === 'swipe'}
          dragControls={controls}
          dragDirectionLock={gesture === 'swipe'}
          dragSnapToOrigin={gesture !== 'swipe'}
          dragMomentum={gesture !== 'swipe'}
          dragElastic={gesture === 'swipe' ? 0.6 : 0.9}
          dragTransition={{ bounceStiffness: 420, bounceDamping: 20 }}
          whileDrag={gesture === 'swipe' ? { cursor: 'grabbing' } : { scale: 1.04, rotate: -1.5, zIndex: 40, cursor: 'grabbing' }}
          whileTap={selecting && selectable && !reduced ? { scale: 0.97 } : undefined}
          animate={
            copied && !reduced
              ? { y: -3, scale: 1 }
              : selecting && !reduced
                ? { scale: selected ? 1.008 : 0.99, y: 0 }
                : { scale: 1, y: 0 }
          }
          transition={springBounce}
          onPointerDown={(event) => {
            // desktop pin-drag starts from a mouse only (touch / pen on a laptop screen never lift the card)
            if (
              gesture !== 'pin-drag' ||
              !canDrag ||
              event.button !== 0 ||
              event.pointerType !== 'mouse' ||
              event.metaKey ||
              event.ctrlKey ||
              (event.shiftKey && props.canShiftCollect) ||
              isInteractive(event.target)
            ) {
              return
            }
            mouseDrag.current = true
            pointer.current = { x: event.clientX, y: event.clientY }
            controls.start(event)
          }}
          onHoverStart={() => setHover(true)}
          onHoverEnd={() => setHover(false)}
          onDragStart={() => {
            dragged.current = true
            setDragging(true)
            armedAtStart.current = armed
            setHover(false)
            overTrash.current = false
            overFolder.current = false
            overGroup.current = null
            if (gesture === 'pin-drag') {
              window.clearTimeout(liftTimer.current)
              setLifted(true)
              if (cardRef.current) {
                props.onDragPhase({ id: item.id, rect: cardRef.current.getBoundingClientRect(), canRetract, canCollect: canShare })
              }
            }
          }}
          onDrag={handleDrag}
          onDragEnd={handleDragEnd}
          onKeyDown={(event) => {
            if (!selecting || event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              if (selectable) props.onToggleSelect?.(event.shiftKey)
              else props.onUnselectableTap?.()
            }
          }}
          onClickCapture={(event) => {
            if (selecting) {
              event.preventDefault()
              event.stopPropagation()
              if (selectable) props.onToggleSelect?.(event.shiftKey)
              else props.onUnselectableTap?.()
              return
            }
            if (
              gesture === 'pin-drag' &&
              !editing &&
              !dragged.current &&
              selectable &&
              (event.metaKey || event.ctrlKey || (event.shiftKey && props.canShiftCollect)) &&
              !(event.target instanceof Element && event.target.closest(DESKTOP_SHORTCUT_PASSTHROUGH) !== null)
            ) {
              event.preventDefault()
              event.stopPropagation()
              props.onToggleSelect?.(event.shiftKey)
            }
          }}
          onTap={(event) => {
            if (selecting || dragged.current || isInteractive(event.target)) return
            if ('metaKey' in event && (event.metaKey || event.ctrlKey || (event.shiftKey && props.canShiftCollect))) return
            if (window.getSelection?.()?.toString()) return
            onOpen(!open)
          }}
        >
          <div className={`dd-card-body flex-1 ${selecting ? 'pointer-events-none' : ''}`}>
            {editing && item.kind === 'text' ? (
              <form
                className="p-3"
                onSubmit={(event) => {
                  event.preventDefault()
                  props.onSaveEdit()
                }}
              >
                <label className="sr-only" htmlFor={`edit-${item.id}`}>
                  编辑文本
                </label>
                <textarea
                  id={`edit-${item.id}`}
                  value={props.editDraft}
                  onChange={(event) => props.onEditDraft(event.target.value)}
                  className="min-h-20 w-full resize-y rounded-[var(--radius-sm)] border border-[var(--line-2)] bg-[var(--surface-0)] p-2 text-[15px] text-fg outline-none focus:border-[var(--line-3)]"
                />
                <div className="mt-2 flex gap-2">
                  <Button type="submit" size="sm" disabled={props.savingEdit}>
                    保存
                  </Button>
                  <Button type="button" variant="outline" size="sm" onClick={props.onCancelEdit}>
                    取消
                  </Button>
                </div>
              </form>
            ) : (
              <Body clip={visual} viewing={viewer !== null || props.imageOpen === true} onView={selecting ? noop : setViewer} slots={slots} />
            )}
          </div>
          <footer className={`flex items-center gap-2 border-t border-[var(--line-1)] py-2 pl-3 ${aging ? 'pr-6' : 'pr-3'} text-[11px] text-[var(--fg-3)] ${selecting ? 'pointer-events-none' : ''}`}>
            {item.device ? (
              <span className="inline-flex min-w-0 items-center gap-1" data-source-badge="" data-device-id={item.device.id} title={`${sender} · ${item.device.name}`} style={{ color: deviceColor(item.device.kind) }}>
                <DeviceGlyph kind={item.device.kind} className="size-3.5 shrink-0" />
                <span className="max-w-[10rem] truncate text-[var(--fg-2)]">{item.device.name}</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1" data-source-badge="">
                <span aria-hidden className="size-2 rounded-full" style={{ background: senderColor(sender) }} />
                <span className="text-[var(--fg-2)]">{sender}</span>
              </span>
            )}
            <span aria-hidden>·</span>
            <span className="shrink-0 tabular-nums">{formatWhen(item.createdAt, now)}</span>
            {item.updatedAt > item.createdAt ? <span className="shrink-0">已编辑</span> : null}
            {props.onMoveGroup && props.groups && !selecting ? (
              <GroupBadge group={item.group ?? undefined} groups={props.groups} onMove={(group) => props.onMoveGroup?.(group ?? null)} />
            ) : item.group ? (
              <span className="inline-flex min-w-0 items-center gap-1 text-[11px] text-[var(--fg-3)]" data-group-badge={item.group}>
                <GroupDot group={item.group} />
                <span className="max-w-[6rem] truncate">{item.group}</span>
              </span>
            ) : null}
            <span className={`dd-mono ml-auto tabular-nums ${aging ? 'text-[var(--brand)]' : ''}`} title={`剩余 ${formatRemain(remaining)}`}>
              {shortLeft(remaining)}
            </span>
          </footer>
          {!selecting ? (
            <div className="dd-card-actions absolute right-1.5 top-1.5 flex items-center gap-1">
              {item.kind === 'text' || item.kind === 'file' ? (
                <button type="button" data-action="" title="复制" aria-label="复制" className={`${actionClass} ${copied ? 'text-[var(--ok)]' : ''}`} style={touchTarget} onClick={props.onCopy}>
                  <AnimatePresence mode="popLayout" initial={false}>
                    {copied ? (
                      <motion.span key="ok" initial={{ scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.4, opacity: 0 }} transition={springBounce} className="grid place-items-center">
                        <CheckIcon className="size-4" aria-hidden="true" />
                      </motion.span>
                    ) : (
                      <motion.span key="cp" initial={{ scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.4, opacity: 0 }} transition={{ duration: dur.fast }} className="grid place-items-center">
                        <CopyIcon className="size-4" aria-hidden="true" />
                      </motion.span>
                    )}
                  </AnimatePresence>
                </button>
              ) : null}
              {canRetract && gesture === 'pin-drag' ? (
                // RHEA-190 step 8: on desktop 撤回 is tap → 确认撤回 (or drag to the bin); the press-and-hold shortcut is touch-only
                <button
                  type="button"
                  data-action=""
                  data-retract={pending ? 'confirm' : undefined}
                  aria-label={pending ? '确认撤回' : '撤回'}
                  title={pending ? '确认撤回' : '撤回'}
                  className={pending ? confirmClass : `${actionClass} hover:text-[var(--brand)]`}
                  style={touchTarget}
                  onClick={props.onRetractClick}
                >
                  <Undo2Icon className="size-4" aria-hidden="true" />
                  {pending ? <span>确认</span> : null}
                </button>
              ) : null}
              {canRetract && gesture !== 'pin-drag' ? (
                <HoldToConfirm
                  label="撤回"
                  name={pending ? '确认撤回' : '撤回'}
                  confirm={pending}
                  onTap={props.onRetractClick}
                  onConfirm={props.onRetractNow}
                  className={pending ? confirmClass : `${actionClass} hover:text-[var(--brand)]`}
                  style={touchTarget}
                >
                  <Undo2Icon className="size-4" aria-hidden="true" />
                  {pending ? <span>确认</span> : null}
                </HoldToConfirm>
              ) : null}
              {more ? (
                <ExpandCapsule label="更多" icon={<EllipsisIcon className="size-4" aria-hidden="true" />} className="!border-[var(--line-2)] !bg-[var(--surface-1)] shadow-[var(--elev-1)]">
                  {canEdit && !editing ? (
                    <button type="button" title="编辑" aria-label="编辑" className={capsuleIconClass} style={touchTarget} onClick={props.onStartEdit}>
                      <PencilIcon className="size-4" aria-hidden="true" />
                    </button>
                  ) : null}
                  {item.kind === 'file' ? (
                    <a href={`${base}/items/${item.id}/download`} title="下载" aria-label="下载" className={capsuleIconClass} style={touchTarget}>
                      <DownloadIcon className="size-4" aria-hidden="true" />
                    </a>
                  ) : null}
                  {canShare ? (
                    <button type="button" title={item.pinned ? '取消置顶' : '置顶'} aria-label={item.pinned ? '取消置顶' : '置顶'} className={capsuleIconClass} style={touchTarget} onClick={() => props.onPin(!item.pinned)}>
                      {item.pinned ? <PinOffIcon className="size-4" aria-hidden="true" /> : <PinIcon className="size-4" aria-hidden="true" />}
                    </button>
                  ) : null}
                  {canShare ? (
                    <button type="button" title="分享" aria-label="分享" aria-haspopup="dialog" aria-expanded={props.shareOpen} className={capsuleIconClass} style={touchTarget} onClick={props.onToggleShare}>
                      <Share2Icon className="size-4" aria-hidden="true" />
                    </button>
                  ) : null}
                  {canShare && gesture === 'pin-drag' && props.onToggleSelect ? (
                    <button
                      type="button"
                      title={selected ? '移出分享夹' : '放入分享夹'}
                      aria-label={selected ? '移出分享夹' : '放入分享夹'}
                      className={capsuleIconClass}
                      style={touchTarget}
                      onClick={() => props.onToggleSelect?.(false)}
                    >
                      {selected ? <FolderMinusIcon className="size-4" aria-hidden="true" /> : <FolderPlusIcon className="size-4" aria-hidden="true" />}
                    </button>
                  ) : null}
                  {canShare && gesture === 'swipe' && props.onStartMultiShare ? (
                    <button type="button" title="多选分享" aria-label="多选分享" className={capsuleIconClass} style={touchTarget} onClick={props.onStartMultiShare}>
                      <CheckSquareIcon className="size-4" aria-hidden="true" />
                    </button>
                  ) : null}
                </ExpandCapsule>
              ) : null}
            </div>
          ) : null}
        </motion.div>
        <AnimatePresence>
          {hover && gesture === 'pin-drag' && !lifted && !selecting ? (
            <motion.div
              role="tooltip"
              initial={{ opacity: 0, y: 4, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1, transition: { duration: dur.fast, ease: easeOut } }}
              exit={{ opacity: 0, transition: { duration: dur.fast, ease: easeIn } }}
              className="dd-mono pointer-events-none absolute -top-2 left-3 z-30 -translate-y-full whitespace-nowrap rounded-[var(--radius-sm)] bg-[var(--fg)] px-2 py-1 text-[11px] text-[var(--bg)] shadow-[var(--elev-2)]"
            >
              还剩 {formatRemain(remaining)} · {new Date(item.expiresAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} 过期
            </motion.div>
          ) : null}
        </AnimatePresence>
      </motion.div>
      {props.shareOpen && base ? (
        <SharePanel
          base={base}
          itemId={item.id}
          itemKind={item.kind}
          now={now}
          anchorRef={cardRef}
          onClose={props.onToggleShare}
          onAddMore={props.onStartMultiShare}
          addMoreLabel={gesture === 'pin-drag' ? '+ 放入分享夹' : '+ 添加其他文件一起分享'}
        />
      ) : null}
      {ghost !== null
        ? createPortal(
            <div ref={ghostRef} data-drag-ghost="" aria-hidden className="pointer-events-none fixed left-0 top-0 z-[80]" style={{ transform: ghostTransform(ghost.x, ghost.y) }}>
              <motion.div
                initial={reduced ? false : { opacity: 0, scale: 0.7 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={reduced ? { duration: 0 } : springBounce}
                style={{ transformOrigin: 'top left' }}
                className="flex max-w-60 items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--line-2)] bg-[var(--surface-1)] px-2 py-1.5 text-[11.5px] text-[var(--fg)] shadow-[var(--elev-3)]"
              >
                <span className="min-w-0 truncate">{ghostLabel(visual) || '内容'}</span>
                <span className="shrink-0 whitespace-nowrap text-[10.5px] text-[var(--fg-3)]" data-drop-hint="">
                  松手放入「{groupName(ghost.group)}」
                </span>
              </motion.div>
            </div>,
            document.body,
          )
        : null}
      <MediaViewer media={viewer} anchor={scope} reduced={reduced} onClose={() => setViewer(null)} />
      {longText ? <TextReader text={item.text ?? ''} open={reading} anchor={cardRef} reduced={reduced} meta={`${sender} · ${formatWhen(item.createdAt, now)}`} onClose={() => setReading(false)} /> : null}
    </motion.li>
  )
}
