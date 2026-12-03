import { motion } from 'motion/react'
import { CheckSquareIcon, Share2Icon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button.tsx'
import { touchTarget } from '@/lib/board-layout.ts'
import { formatBytes } from '@/lib/format.ts'
import { dur, easeIn, springBounce } from '@/lib/motion.ts'

export function BatchShareBar({
  selectedCount,
  selectedBytes,
  shareableCount,
  allSelected,
  maxShareItems,
  docked = false,
  reduced = false,
  onSelectAll,
  onClear,
  onShare,
  onExit,
}: {
  selectedCount: number
  selectedBytes: number
  shareableCount: number
  allSelected: boolean
  maxShareItems?: number
  docked?: boolean
  reduced?: boolean
  onSelectAll: () => void
  onClear: () => void
  onShare: () => void
  onExit: () => void
}) {
  return (
    <motion.div
      key="batch-bar"
      role="region"
      aria-label="多选操作"
      data-batch-bar=""
      data-docked={docked || undefined}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 18, scale: 0.96 }}
      animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
      exit={reduced ? { opacity: 0 } : { opacity: 0, y: 14, scale: 0.96, transition: { duration: dur.fast, ease: easeIn } }}
      transition={reduced ? { duration: dur.fast } : springBounce}
      className={`pointer-events-auto flex w-full items-center gap-1.5 rounded-[18px] border border-[var(--line-2)] bg-[color-mix(in_oklab,var(--surface-1)_92%,transparent)] px-2.5 py-1.5 text-[var(--fg)] shadow-[var(--elev-3)] backdrop-blur-xl sm:gap-2 sm:px-3 ${
        docked ? 'max-w-[640px]' : 'max-w-[560px]'
      }`}
    >
      <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] font-medium tabular-nums" data-batch-count="">
          <CheckSquareIcon className="size-4 shrink-0 text-[var(--brand)]" aria-hidden="true" />
          已选 {selectedCount} 项
          {typeof maxShareItems === 'number' ? (
            <span className="dd-mono text-[11px] font-normal text-[var(--fg-3)]">/ {maxShareItems}</span>
          ) : null}
        </span>
        {selectedBytes > 0 ? (
          <span className="dd-mono hidden whitespace-nowrap text-[11px] text-[var(--fg-3)] sm:inline" data-batch-bytes="">
            · {formatBytes(selectedBytes)}
          </span>
        ) : null}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {shareableCount > 0 ? (
          <button
            type="button"
            onClick={onSelectAll}
            style={touchTarget}
            className="inline-flex h-10 items-center rounded-[var(--radius-sm)] px-2 text-xs font-medium text-[var(--fg-2)] transition-colors duration-(--dur-fast) hover:bg-[var(--surface-2)] hover:text-[var(--fg)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {allSelected ? '取消全选' : '全选当前'}
          </button>
        ) : null}
        {selectedCount > 0 ? (
          <button
            type="button"
            onClick={onClear}
            style={touchTarget}
            className="hidden h-10 items-center rounded-[var(--radius-sm)] px-2 text-xs font-medium text-[var(--fg-3)] transition-colors duration-(--dur-fast) hover:bg-[var(--surface-2)] hover:text-[var(--fg)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:inline-flex"
          >
            清空
          </button>
        ) : null}
        <Button
          type="button"
          size="sm"
          disabled={selectedCount === 0}
          onClick={onShare}
          className="h-10 min-w-10 gap-1.5 rounded-[var(--radius-md)] px-3 text-xs font-semibold"
          data-batch-share=""
        >
          <Share2Icon className="size-3.5" aria-hidden="true" />
          <span>分享{selectedCount > 0 ? ` (${selectedCount})` : ''}</span>
        </Button>
        <button
          type="button"
          aria-label="退出多选"
          title="退出多选（Esc）"
          onClick={onExit}
          style={touchTarget}
          className="grid size-10 shrink-0 place-items-center rounded-[var(--radius-sm)] text-[var(--fg-3)] transition-colors duration-(--dur-fast) hover:bg-[var(--surface-2)] hover:text-[var(--fg)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <XIcon className="size-4" aria-hidden="true" />
        </button>
      </div>
    </motion.div>
  )
}
