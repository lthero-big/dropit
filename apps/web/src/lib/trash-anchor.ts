/** Geometry for PC drag targets: right-side delete bin & symmetric left-side share folder. */

/** Pointer within this distance of the bin centre = drop deletes. */
export const TRASH_HIT = 58
/** Pointer within this distance starts pulling the bin toward it. */
export const TRASH_MAGNET = 150
export const TRASH_SIZE = 60

/** Geometry for the symmetric left-side share folder during drag. */
export const FOLDER_W = 84
export const FOLDER_H = 60
export const FOLDER_HIT = 64
export const FOLDER_MAGNET = 155

export type TrashAnchor = { x: number; y: number; side: 'left' | 'right' | 'below' }

export type TrashHandle = {
  /** Feed the drag pointer (client coords). Returns true when a drop hits the target. */
  track: (x: number, y: number) => boolean
  /** Where a dropped card should fly to (client coords). */
  mouth: () => { x: number; y: number } | null
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

/** Park the bin beside the dragged card's starting rect, on whichever side has room. */
export function trashAnchorFor(rect: DOMRect): TrashAnchor {
  const w = window.innerWidth
  const h = window.innerHeight
  const half = TRASH_SIZE / 2
  const gap = 26 + half
  const cy = Math.min(h - 70, Math.max(110, rect.top + rect.height / 2))
  if (rect.right + gap + half + 12 <= w) return { x: rect.right + gap, y: cy, side: 'right' }
  if (rect.left - gap - half - 12 >= 0) return { x: rect.left - gap, y: cy, side: 'left' }
  return { x: Math.min(w - 50, Math.max(50, rect.left + rect.width / 2)), y: Math.min(h - 50, rect.bottom + gap), side: 'below' }
}

/**
 * Compute non-overlapping symmetric anchors for left ShareFolder + right TrashBin
 * while keeping both safely inside viewport edges.
 */
export function dragDropAnchors(
  rect: DOMRect,
  options: { canRetract: boolean; canCollect: boolean },
): { trash: TrashAnchor | null; folder: TrashAnchor | null } {
  const { canRetract, canCollect } = options
  if (!canCollect) {
    return { trash: canRetract ? trashAnchorFor(rect) : null, folder: null }
  }

  const w = window.innerWidth
  const h = window.innerHeight
  const margin = 16
  const gap = 24
  const halfT = TRASH_SIZE / 2
  const halfF = FOLDER_W / 2
  const cy = clamp(rect.top + rect.height / 2, 110, Math.max(110, h - 82))
  const leftX = rect.left - gap - halfF
  const rightX = rect.right + gap + halfT
  const folderRightX = rect.right + gap + halfF
  const leftFits = leftX - halfF >= margin
  const rightFits = rightX + halfT <= w - margin
  const folderRightFits = folderRightX + halfF <= w - margin
  const belowCandidate = rect.bottom + 54
  const fallbackY = belowCandidate <= h - 68 ? belowCandidate : Math.max(100, rect.top - 54)

  if (!canRetract) {
    if (leftFits) return { trash: null, folder: { x: leftX, y: cy, side: 'left' } }
    if (folderRightFits) return { trash: null, folder: { x: folderRightX, y: cy, side: 'right' } }
    return {
      trash: null,
      folder: { x: clamp(rect.left + rect.width / 2, halfF + margin, Math.max(halfF + margin, w - halfF - margin)), y: fallbackY, side: 'below' },
    }
  }

  // Both folder (left) and trash (right) active: preserve left-folder / right-trash muscle memory.
  if (leftFits && rightFits) {
    return {
      folder: { x: leftX, y: cy, side: 'left' },
      trash: { x: rightX, y: cy, side: 'right' },
    }
  }
  if (rightFits) {
    const folderMaxX = Math.max(halfF + margin, Math.min(w - halfF - margin, rightX - 104))
    return {
      folder: { x: clamp(rect.left + halfF + 8, halfF + margin, folderMaxX), y: fallbackY, side: 'below' },
      trash: { x: rightX, y: cy, side: 'right' },
    }
  }
  if (leftFits) {
    const trashMinX = Math.min(w - halfT - margin, Math.max(halfT + margin, leftX + 104))
    return {
      folder: { x: leftX, y: cy, side: 'left' },
      trash: { x: clamp(rect.right - halfT - 8, trashMinX, w - halfT - margin), y: fallbackY, side: 'below' },
    }
  }
  const midX = clamp(rect.left + rect.width / 2, halfF + margin + 64, Math.max(halfF + margin + 64, w - halfT - margin - 64))
  return {
    folder: { x: Math.max(halfF + margin, midX - 76), y: fallbackY, side: 'below' },
    trash: { x: Math.min(w - halfT - margin, midX + 76), y: fallbackY, side: 'below' },
  }
}
