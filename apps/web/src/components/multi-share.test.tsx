import { createRef } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes } from 'react-router'
import { toast } from 'sonner'
import { ClipboardBoard } from './clipboard-board.tsx'
import { ShareFolder } from './share-folder.tsx'
import { SharePage } from '@/pages/share-page.tsx'
import { ApiError, errorText } from '@/lib/api.ts'
import { resetLocalDevice } from '@/lib/device.ts'
import { dragDropAnchors, type TrashHandle } from '@/lib/trash-anchor.ts'
import type { Item, PublicBundleShare } from '@/lib/types.ts'

vi.mock('sonner', () => {
  const fn = Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() })
  return { toast: fn }
})

class FakeSocket {
  static instances: FakeSocket[] = []
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  readyState = 0
  url: string
  constructor(url: string | URL) {
    this.url = String(url)
    FakeSocket.instances.push(this)
  }
  close(code = 1000) {
    this.readyState = 3
    this.onclose?.({ code })
  }
  send() {}
  emit(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) })
  }
}

function makeItem(patch: Partial<Item> & { id: string }): Item {
  return {
    spaceId: 's1',
    userId: 'u1',
    kind: 'text',
    text: `text-${patch.id}`,
    filename: null,
    mime: null,
    size: 16,
    hasThumbnail: false,
    createdAt: Date.now() - 1000,
    updatedAt: Date.now() - 1000,
    expiresAt: Date.now() + 60_000,
    pinned: false,
    tags: [],
    ...patch,
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

type Call = { url: string; init?: RequestInit }
let calls: Call[] = []
const initialClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const initialMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia')

function stubMedia(matches: (query: string) => boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: matches(query),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  })
}

function stubFetch(respond: (url: string, init?: RequestInit) => Response) {
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push({ url, init })
      return respond(url, init)
    }),
  )
}

function renderBoard(options: {
  items: Item[]
  groups?: string[]
  maxShareItems?: number
  canShare?: (item: Item) => boolean
  respond?: (url: string, init?: RequestInit) => Response
}) {
  stubFetch((url, init) => {
    if (url === '/api/me/share-presets') return json({ expiry: [], views: [] })
    if (options.respond) return options.respond(url, init)
    return json({ error: { code: 'NOT_FOUND' } }, 404)
  })
  render(
    <ClipboardBoard
      base="/api/spaces/s1"
      title="私人空间"
      quotaBytes={100_000}
      usedBytes={1024}
      maxFileBytes={10_000}
      maxTextBytes={10_000}
      maxShareItems={options.maxShareItems}
      sender={(item) => (item.userId === 'u1' ? '我' : '成员')}
      canEdit={(item) => item.kind === 'text' && item.userId === 'u1'}
      canRetract={() => true}
      canShare={options.canShare ?? ((item) => item.userId === 'u1')}
    />,
  )
  const socket = FakeSocket.instances.at(-1)!
  act(() => {
    socket.emit({ type: 'snapshot', items: options.items, groups: options.groups ?? [], serverTime: Date.now(), expiresAt: null })
  })
  return socket
}

beforeEach(() => {
  FakeSocket.instances = []
  vi.stubGlobal('WebSocket', FakeSocket)
  localStorage.clear()
  resetLocalDevice()
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn<Clipboard['writeText']>().mockResolvedValue(undefined) },
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  if (initialClipboard) Object.defineProperty(navigator, 'clipboard', initialClipboard)
  else delete (navigator as { clipboard?: Clipboard }).clipboard
  if (initialMatchMedia) Object.defineProperty(window, 'matchMedia', initialMatchMedia)
})

describe('symmetric left-folder / right-trash drag anchors (RHEA-329)', () => {
  const rect = (left: number, top: number, width: number, height: number): DOMRect =>
    ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect

  it('parks folder on the left and trash on the right when room exists on both sides', () => {
    vi.stubGlobal('innerWidth', 1280)
    vi.stubGlobal('innerHeight', 800)
    const anchors = dragDropAnchors(rect(440, 240, 340, 160), { canRetract: true, canCollect: true })
    expect(anchors.folder?.side).toBe('left')
    expect(anchors.trash?.side).toBe('right')
    expect(anchors.folder!.x).toBeLessThan(440)
    expect(anchors.trash!.x).toBeGreaterThan(780)
  })

  it('keeps folder left of trash and non-overlapping on left-edge, right-edge, and full-width cards', () => {
    vi.stubGlobal('innerWidth', 1000)
    vi.stubGlobal('innerHeight', 800)

    const leftEdge = dragDropAnchors(rect(16, 200, 320, 140), { canRetract: true, canCollect: true })
    expect(leftEdge.trash?.side).toBe('right')
    expect(leftEdge.folder?.side).toBe('below')
    expect(Math.hypot(leftEdge.folder!.x - leftEdge.trash!.x, leftEdge.folder!.y - leftEdge.trash!.y)).toBeGreaterThan(95)

    const rightEdge = dragDropAnchors(rect(664, 200, 320, 140), { canRetract: true, canCollect: true })
    expect(rightEdge.folder?.side).toBe('left')
    expect(rightEdge.trash?.side).toBe('below')
    expect(Math.hypot(rightEdge.folder!.x - rightEdge.trash!.x, rightEdge.folder!.y - rightEdge.trash!.y)).toBeGreaterThan(95)

    const fullRow = dragDropAnchors(rect(16, 200, 968, 72), { canRetract: true, canCollect: true })
    expect(fullRow.folder?.side).toBe('below')
    expect(fullRow.trash?.side).toBe('below')
    expect(fullRow.folder!.x).toBeLessThan(fullRow.trash!.x)
    expect(fullRow.trash!.x - fullRow.folder!.x).toBeGreaterThanOrEqual(120)

    const unshareable = dragDropAnchors(rect(400, 200, 320, 140), { canRetract: true, canCollect: false })
    expect(unshareable.folder).toBeNull()
    expect(unshareable.trash).not.toBeNull()
  })

  it('uses FOLDER_W for right-side fit when !canRetract and flips above when bottom caption clearance is tight', () => {
    vi.stubGlobal('innerWidth', 440)
    vi.stubGlobal('innerHeight', 800)

    // Remaining right room after gap=24 and margin=16 is 424 - 326 - 24 = 74px (< FOLDER_W=84, > TRASH_SIZE=60).
    const narrowRight = dragDropAnchors(rect(16, 200, 310, 120), { canRetract: false, canCollect: true })
    expect(narrowRight.trash).toBeNull()
    expect(narrowRight.folder?.side).toBe('below')
    expect(narrowRight.folder!.x + 42).toBeLessThanOrEqual(440 - 16)

    // Bottom edge: rect.bottom=690 -> belowCandidate=744 > 800 - 68 (732), so fallbackY flips above card.
    const nearBottom = dragDropAnchors(rect(16, 570, 310, 120), { canRetract: false, canCollect: true })
    expect(nearBottom.folder?.side).toBe('below')
    expect(nearBottom.folder!.y).toBeLessThan(570)
  })
})

describe('desktop share folder without card checkboxes (RHEA-329)', () => {
  it('renders zero checkboxes and hides empty folder dock; collects mixed file+text via Cmd/Ctrl+click, enforces dynamic maxShareItems, and shares from folder popover', async () => {
    const items = [
      makeItem({ id: 'f1', kind: 'file', text: null, filename: 'design.pdf', mime: 'application/pdf', size: 2048 }),
      makeItem({ id: 't1', kind: 'text', text: '部署说明文档' }),
      makeItem({ id: 'other', userId: 'u2', kind: 'file', text: null, filename: 'secret.txt', mime: 'text/plain', size: 512 }),
      makeItem({ id: 'f2', kind: 'file', text: null, filename: 'cover.png', mime: 'image/png', size: 4096 }),
    ]
    renderBoard({
      items,
      maxShareItems: 2,
      respond: (url, init) => {
        if (url === '/api/spaces/s1/shares' && init?.method === 'POST') {
          return json(
            {
              id: 'sh-bundle',
              kind: 'bundle',
              itemId: '',
              itemCount: 2,
              title: '发布资料',
              expiresAt: null,
              maxViews: 1,
              views: 0,
              revoked: 0,
              createdAt: Date.now(),
              token: 'Bnd123',
              url: 'https://dropit.example/s/Bnd123',
            },
            201,
          )
        }
        return json({ error: { code: 'NOT_FOUND' } }, 404)
      },
    })

    // Zero card checkboxes, no desktop "选择" toolbar mode, and empty share folder is completely hidden.
    expect(document.querySelector('[data-select-checkbox]')).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByRole('button', { name: '选择' })).toBeNull()
    expect(document.querySelector('[data-share-folder="dock"]')).toBeNull()

    const f1Card = document.querySelector('[data-clip-id="f1"] [data-card]') as HTMLElement
    const t1Card = document.querySelector('[data-clip-id="t1"] [data-card]') as HTMLElement
    const otherCard = document.querySelector('[data-clip-id="other"] [data-card]') as HTMLElement
    const f2Card = document.querySelector('[data-clip-id="f2"] [data-card]') as HTMLElement

    // Cmd/Ctrl + click collects shareable cards into the bottom-right folder; unshareable card is ignored.
    fireEvent.click(otherCard, { metaKey: true })
    expect(document.querySelector('[data-share-folder="dock"]')).toBeNull()

    fireEvent.click(f1Card, { ctrlKey: true })
    fireEvent.click(t1Card, { metaKey: true })
    expect(f1Card.dataset.selected).toBe('true')
    expect(t1Card.dataset.selected).toBe('true')

    const dock = document.querySelector('[data-share-folder="dock"]') as HTMLElement
    expect(dock).toBeTruthy()
    expect(within(dock).getByText('2')).toBeTruthy()
    expect(dock.querySelector('[data-folder-sheet="f1"]')).toBeTruthy()
    expect(dock.querySelector('[data-folder-sheet="t1"]')).toBeTruthy()

    // Trying to add a 3rd item respects dynamic maxShareItems=2.
    fireEvent.click(f2Card, { ctrlKey: true })
    expect(toast.error).toHaveBeenCalledWith('单次最多分享 2 条内容')
    expect(f2Card.dataset.selected).toBeUndefined()

    // Click docked folder -> view collected items -> remove one -> re-add via card menu -> share.
    fireEvent.click(within(dock).getByRole('button', { name: /打开分享夹/ }))
    const popover = await waitFor(() => document.querySelector('[data-share-folder-popover]') as HTMLElement)
    expect(within(popover).getByText(/已选 2 项/)).toBeTruthy()

    fireEvent.click(within(popover).getByRole('button', { name: '从分享夹移出 部署说明文档' }))
    expect(t1Card.dataset.selected).toBeUndefined()
    expect(within(popover).getByText(/已选 1 项/)).toBeTruthy()

    // Re-add via card "更多 -> 放入分享夹" (zero checkboxes).
    const t1Li = document.querySelector('[data-clip-id="t1"]') as HTMLElement
    fireEvent.click(within(t1Li).getByRole('button', { name: '更多' }))
    fireEvent.click(within(t1Li).getByRole('button', { name: '放入分享夹' }))
    expect(t1Card.dataset.selected).toBe('true')

    // Click "生成分享链接 (2)" inside folder popover -> opens BundleShareModal.
    fireEvent.click(within(dock).getByRole('button', { name: /打开分享夹/ }))
    const popoverAgain = await waitFor(() => document.querySelector('[data-share-folder-popover]') as HTMLElement)
    fireEvent.click(within(popoverAgain).getByRole('button', { name: '生成分享链接 (2)' }))

    const modal = document.querySelector('[data-bundle-share-modal]') as HTMLElement
    expect(modal).toBeTruthy()
    fireEvent.change(within(modal).getByPlaceholderText('留空则自动按首项内容命名'), { target: { value: '发布资料' } })
    fireEvent.click(within(modal).getByRole('button', { name: '生成链接' }))

    await waitFor(() => expect(within(modal).getByDisplayValue('https://dropit.example/s/Bnd123')).toBeTruthy())
    expect(within(modal).queryByLabelText('文件直链')).toBeNull()
    expect(within(modal).queryByLabelText('纯文本直链')).toBeNull()
    const post = calls.find((call) => call.url === '/api/spaces/s1/shares' && call.init?.method === 'POST')
    expect(JSON.parse(String(post?.init?.body))).toEqual({
      itemIds: ['f1', 't1'],
      expiresIn: '1d',
      maxViews: 1,
      title: '发布资料',
    })
  })

  it('degrades single item in share folder to single-item share endpoint with directUrl', async () => {
    const items = [makeItem({ id: 'f1', kind: 'file', text: null, filename: 'spec.pdf', mime: 'application/pdf', size: 1024 })]
    renderBoard({
      items,
      maxShareItems: 10,
      respond: (url, init) => {
        if (url === '/api/spaces/s1/items/f1/shares' && init?.method === 'POST') {
          return json(
            {
              id: 'sh-single',
              itemId: 'f1',
              expiresAt: null,
              maxViews: 1,
              views: 0,
              revoked: 0,
              createdAt: Date.now(),
              token: 'Sgl123',
              url: 'https://dropit.example/s/Sgl123',
              directUrl: 'https://dropit.example/d/Sgl123',
            },
            201,
          )
        }
        return json({ error: { code: 'NOT_FOUND' } }, 404)
      },
    })

    const f1Card = document.querySelector('[data-clip-id="f1"] [data-card]') as HTMLElement
    fireEvent.click(f1Card, { metaKey: true })
    const dock = document.querySelector('[data-share-folder="dock"]') as HTMLElement
    fireEvent.click(within(dock).getByRole('button', { name: /打开分享夹/ }))
    fireEvent.click(await screen.findByRole('button', { name: '生成分享链接 (1)' }))

    const modal = document.querySelector('[data-bundle-share-modal]') as HTMLElement
    expect(within(modal).getByText('当前仅选 1 项，将自动生成单条目分享链接（保留直链）。')).toBeTruthy()

    fireEvent.click(within(modal).getByRole('button', { name: '生成链接' }))
    await waitFor(() => expect(within(modal).getByLabelText('文件直链')).toHaveProperty('value', 'https://dropit.example/d/Sgl123'))
    expect(within(modal).getByRole('button', { name: '复制文件直链' })).toBeTruthy()
    expect(within(modal).getByText('文件直链打开即下载，与分享页共用有效期和次数。')).toBeTruthy()
    expect(calls.some((call) => call.url === '/api/spaces/s1/items/f1/shares' && call.init?.method === 'POST')).toBe(true)
    expect(calls.some((call) => call.url === '/api/spaces/s1/shares')).toBe(false)
  })

  it('degrades single text item in share folder to single-item share endpoint with raw text directUrl', async () => {
    const items = [makeItem({ id: 't1', kind: 'text', text: 'proxies:\n  - name: hk' })]
    renderBoard({
      items,
      maxShareItems: 10,
      respond: (url, init) => {
        if (url === '/api/spaces/s1/items/t1/shares' && init?.method === 'POST') {
          return json(
            {
              id: 'sh-text-single',
              itemId: 't1',
              expiresAt: null,
              maxViews: 2,
              views: 0,
              revoked: 0,
              createdAt: Date.now(),
              token: 'Txt123',
              url: 'https://dropit.example/s/Txt123',
              directUrl: 'https://dropit.example/d/Txt123',
            },
            201,
          )
        }
        return json({ error: { code: 'NOT_FOUND' } }, 404)
      },
    })

    const t1Card = document.querySelector('[data-clip-id="t1"] [data-card]') as HTMLElement
    fireEvent.click(t1Card, { metaKey: true })
    const dock = document.querySelector('[data-share-folder="dock"]') as HTMLElement
    fireEvent.click(within(dock).getByRole('button', { name: /打开分享夹/ }))
    fireEvent.click(await screen.findByRole('button', { name: '生成分享链接 (1)' }))

    const modal = document.querySelector('[data-bundle-share-modal]') as HTMLElement
    expect(within(modal).getByText('当前仅选 1 项，将自动生成单条目分享链接（保留直链）。')).toBeTruthy()

    fireEvent.click(within(modal).getByRole('button', { name: '生成链接' }))
    await waitFor(() => expect(within(modal).getByLabelText('纯文本直链')).toHaveProperty('value', 'https://dropit.example/d/Txt123'))
    expect(within(modal).queryByLabelText('文件直链')).toBeNull()
    expect(within(modal).getByText('打开直接显示纯文本原始内容，适合订阅链接或 curl 拉取，与分享页共用有效期和次数。')).toBeTruthy()

    fireEvent.click(within(modal).getByRole('button', { name: '复制纯文本直链' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('https://dropit.example/d/Txt123'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('纯文本直链已复制'))
    expect(calls.some((call) => call.url === '/api/spaces/s1/items/t1/shares' && call.init?.method === 'POST')).toBe(true)
    expect(calls.some((call) => call.url === '/api/spaces/s1/shares')).toBe(false)
  })

  it('adds current item into share folder from SharePanel "+ 放入分享夹"', async () => {
    const items = [
      makeItem({ id: 'a1', kind: 'file', text: null, filename: 'one.png', mime: 'image/png', size: 500 }),
      makeItem({ id: 'a2', kind: 'text', text: 'second' }),
    ]
    renderBoard({
      items,
      respond: (url) => {
        if (url === '/api/spaces/s1/items/a1/shares') return json({ shares: [] })
        return json({ error: { code: 'NOT_FOUND' } }, 404)
      },
    })

    const a1Li = document.querySelector('[data-clip-id="a1"]') as HTMLElement
    fireEvent.click(within(a1Li).getByRole('button', { name: '更多' }))
    fireEvent.click(within(a1Li).getByRole('button', { name: '分享' }))
    const panel = await waitFor(() => document.querySelector('[data-share-panel]') as HTMLElement)
    fireEvent.click(within(panel).getByRole('button', { name: '+ 放入分享夹' }))

    expect(document.querySelector('[data-share-panel]')).toBeNull()
    const dock = document.querySelector('[data-share-folder="dock"]') as HTMLElement
    expect(dock).toBeTruthy()
    expect(within(dock).getByText('1')).toBeTruthy()
  })

  it('passes itemKind=text from BoardCard into SharePanel and copies raw text directUrl', async () => {
    const items = [makeItem({ id: 't1', kind: 'text', text: 'raw config content' })]
    renderBoard({
      items,
      respond: (url, init) => {
        if (url === '/api/spaces/s1/items/t1/shares' && init?.method === 'POST') {
          return json(
            {
              id: 'sh-card-text',
              itemId: 't1',
              expiresAt: null,
              maxViews: 1,
              views: 0,
              revoked: 0,
              createdAt: Date.now(),
              token: 'CardTxt1',
              url: 'https://dropit.example/s/CardTxt1',
              directUrl: 'https://dropit.example/d/CardTxt1',
            },
            201,
          )
        }
        if (url === '/api/spaces/s1/items/t1/shares') return json({ shares: [] })
        return json({ error: { code: 'NOT_FOUND' } }, 404)
      },
    })

    const t1Li = document.querySelector('[data-clip-id="t1"]') as HTMLElement
    fireEvent.click(within(t1Li).getByRole('button', { name: '更多' }))
    fireEvent.click(within(t1Li).getByRole('button', { name: '分享' }))
    const panel = await waitFor(() => document.querySelector('[data-share-panel]') as HTMLElement)
    fireEvent.click(within(panel).getByRole('button', { name: '生成链接' }))
    await waitFor(() => expect(within(panel).getByLabelText('纯文本直链')).toHaveProperty('value', 'https://dropit.example/d/CardTxt1'))
    fireEvent.click(within(panel).getByRole('button', { name: '复制纯文本直链' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('https://dropit.example/d/CardTxt1'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('纯文本直链已复制'))
  })

  it('shares a group via GroupBar "分享本组" filtering out unshareable items and pre-filling group title', async () => {
    const now = Date.now()
    const items = [
      makeItem({ id: 'g1', group: '工作', kind: 'file', text: null, filename: 'deck.pdf', size: 1000, createdAt: now - 1000, updatedAt: now - 1000 }),
      makeItem({ id: 'g2', group: '工作', kind: 'text', text: '议程纪要', createdAt: now - 2000, updatedAt: now - 2000 }),
      makeItem({ id: 'g3', group: '工作', userId: 'u2', kind: 'text', text: '他人条目', createdAt: now - 3000, updatedAt: now - 3000 }),
    ]
    renderBoard({
      items,
      groups: ['工作'],
      maxShareItems: 20,
      respond: (url, init) => {
        if (url === '/api/spaces/s1/shares' && init?.method === 'POST') {
          return json(
            {
              id: 'sh-grp',
              kind: 'bundle',
              itemId: '',
              itemCount: 2,
              title: '工作',
              expiresAt: null,
              maxViews: 1,
              views: 0,
              revoked: 0,
              createdAt: Date.now(),
              token: 'Grp123',
              url: 'https://dropit.example/s/Grp123',
            },
            201,
          )
        }
        return json({ error: { code: 'NOT_FOUND' } }, 404)
      },
    })

    const groupBar = screen.getByRole('toolbar', { name: '分组' })
    fireEvent.click(within(groupBar).getByRole('button', { name: /^工作/ }))
    fireEvent.click(screen.getByRole('button', { name: '管理分组「工作」' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /分享本组/ }))

    const modal = document.querySelector('[data-bundle-share-modal]') as HTMLElement
    expect(modal).toBeTruthy()
    expect(within(modal).getByDisplayValue('工作')).toBeTruthy()
    expect(within(modal).getByText(/已选 2 项/)).toBeTruthy()

    fireEvent.click(within(modal).getByRole('button', { name: '生成链接' }))
    await waitFor(() => expect(within(modal).getByDisplayValue('https://dropit.example/s/Grp123')).toBeTruthy())
    const post = calls.find((call) => call.url === '/api/spaces/s1/shares' && call.init?.method === 'POST')
    expect(JSON.parse(String(post?.init?.body))).toMatchObject({ itemIds: ['g1', 'g2'], title: '工作' })
  })

  it('formats SHARE_ITEM_LIMIT error messages dynamically', () => {
    expect(errorText(new ApiError(400, 'SHARE_ITEM_LIMIT', null, { limit: '15' }))).toBe('单次最多分享 15 条内容')
    expect(errorText(new ApiError(400, 'SHARE_ITEM_LIMIT', null))).toBe('单次分享条目数已达上限')
  })

  it('intercepts desktop Cmd/Ctrl+click and Shift+click on image thumbnails in capture phase without opening MediaViewer, while passing through links and card actions', () => {
    const now = Date.now()
    const items = [
      makeItem({ id: 'img1', kind: 'file', text: null, filename: 'hero.png', mime: 'image/png', hasThumbnail: true, size: 1024, createdAt: now - 1000, updatedAt: now - 1000 }),
      makeItem({ id: 'link1', kind: 'text', text: 'https://example.com/guide', createdAt: now - 2000, updatedAt: now - 2000 }),
      makeItem({ id: 'img2', kind: 'file', text: null, filename: 'detail.png', mime: 'image/png', hasThumbnail: true, size: 2048, createdAt: now - 3000, updatedAt: now - 3000 }),
    ]
    renderBoard({ items, maxShareItems: 10 })

    const img1Card = document.querySelector('[data-clip-id="img1"] [data-card]') as HTMLElement
    const link1Card = document.querySelector('[data-clip-id="link1"] [data-card]') as HTMLElement
    const img2Card = document.querySelector('[data-clip-id="img2"] [data-card]') as HTMLElement

    // Ctrl+Click directly on ZoomableThumb button collects img1 and does NOT open MediaViewer.
    const heroThumb = within(img1Card).getByRole('button', { name: '查看 hero.png' })
    fireEvent.click(heroThumb, { ctrlKey: true })
    expect(img1Card.dataset.selected).toBe('true')
    expect(img1Card.style.boxShadow).toBe('')
    expect(screen.queryByRole('dialog')).toBeNull()

    // Shift+Click directly on img2's ZoomableThumb range-collects img1..img2 without opening MediaViewer.
    const detailThumb = within(img2Card).getByRole('button', { name: '查看 detail.png' })
    fireEvent.click(detailThumb, { shiftKey: true })
    expect(link1Card.dataset.selected).toBe('true')
    expect(img2Card.dataset.selected).toBe('true')
    expect(screen.queryByRole('dialog')).toBeNull()

    // Ctrl+Click on an external <a> link or a button inside .dd-card-actions passes through without toggling selection.
    const extLink = link1Card.querySelector('a[href="https://example.com/guide"]') as HTMLAnchorElement
    expect(extLink).toBeTruthy()
    fireEvent.click(extLink, { ctrlKey: true })
    expect(link1Card.dataset.selected).toBe('true')

    const copyBtn = within(img1Card).getByRole('button', { name: '复制' })
    fireEvent.click(copyBtn, { ctrlKey: true })
    expect(img1Card.dataset.selected).toBe('true')
  })

  it('resets ShareFolder hot armed state when a new drag anchor begins', () => {
    const ref = createRef<TrashHandle>()
    const anchor1 = { x: 200, y: 240, side: 'left' as const }
    const anchor2 = { x: 220, y: 260, side: 'left' as const }
    const { rerender } = render(
      <ShareFolder
        anchor={anchor1}
        gulp={false}
        draggingItemId="i1"
        items={[]}
        base="/api/spaces/s1"
        reduced
        handle={ref}
        onRemove={vi.fn()}
        onClear={vi.fn()}
        onOpenShare={vi.fn()}
      />,
    )

    act(() => {
      expect(ref.current?.track(200, 240)).toBe(true)
    })
    expect(document.querySelector('[data-share-folder="drag"]')?.getAttribute('data-hot')).toBe('true')

    // End drag (anchor -> null), then start a new drag with anchor2: hot must start false until pointer enters.
    rerender(
      <ShareFolder
        anchor={null}
        gulp={false}
        draggingItemId={null}
        items={[]}
        base="/api/spaces/s1"
        reduced
        handle={ref}
        onRemove={vi.fn()}
        onClear={vi.fn()}
        onOpenShare={vi.fn()}
      />,
    )
    rerender(
      <ShareFolder
        anchor={anchor2}
        gulp={false}
        draggingItemId="i2"
        items={[]}
        base="/api/spaces/s1"
        reduced
        handle={ref}
        onRemove={vi.fn()}
        onClear={vi.fn()}
        onOpenShare={vi.fn()}
      />,
    )
    expect(document.querySelector('[data-share-folder="drag"]')?.getAttribute('data-hot')).toBeNull()
  })
})

describe('mobile whole-card checkbox selection without inner boxes (RHEA-329)', () => {
  beforeEach(() => {
    stubMedia((query) => query.includes('pointer: coarse') || query === '(max-width: 640px)')
  })

  it('uses the whole card as role=checkbox, isolates image/link/group taps, and replaces docked composer with BatchShareBar', async () => {
    const items = [
      makeItem({ id: 'img1', kind: 'file', text: null, filename: 'hero.png', mime: 'image/png', hasThumbnail: true, size: 1024, group: '设计' }),
      makeItem({ id: 'txt1', kind: 'text', text: '普通文本卡片' }),
      makeItem({ id: 'other-img', userId: 'u2', kind: 'file', text: null, filename: 'other.png', mime: 'image/png', hasThumbnail: true, size: 512 }),
      makeItem({ id: 'other-link', userId: 'u2', kind: 'text', text: 'https://example.com/docs' }),
    ]
    renderBoard({ items, groups: ['设计'], maxShareItems: 2 })

    expect(screen.getByRole('form', { name: '投放区' })).toBeTruthy()
    expect(document.querySelector('[data-batch-bar]')).toBeNull()
    expect(document.querySelector('[data-share-folder]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    await waitFor(() => expect(screen.queryByRole('form', { name: '投放区' })).toBeNull())
    const batchBar = document.querySelector('[data-batch-bar]') as HTMLElement
    expect(batchBar).toBeTruthy()

    // Zero inner checkbox buttons; the card container itself carries role="checkbox".
    expect(document.querySelector('[data-select-checkbox]')).toBeNull()
    const imgCard = document.querySelector('[data-clip-id="img1"] [data-card]') as HTMLElement
    const txtCard = document.querySelector('[data-clip-id="txt1"] [data-card]') as HTMLElement
    const otherImgCard = document.querySelector('[data-clip-id="other-img"] [data-card]') as HTMLElement
    const otherLinkCard = document.querySelector('[data-clip-id="other-link"] [data-card]') as HTMLElement

    expect(imgCard.getAttribute('role')).toBe('checkbox')
    expect(imgCard.getAttribute('aria-checked')).toBe('false')
    expect(txtCard.querySelector('.dd-card-body')?.classList.contains('pl-8')).toBe(false)
    expect(otherImgCard.dataset.unselectable).toBe('true')
    expect(otherImgCard.getAttribute('aria-disabled')).toBe('true')

    // Tapping image thumbnail toggles whole-card selection without opening MediaViewer.
    fireEvent.click(within(imgCard).getByRole('button', { name: '查看 hero.png' }))
    expect(imgCard.getAttribute('aria-checked')).toBe('true')
    expect(imgCard.dataset.selected).toBe('true')
    expect(within(batchBar).getByText(/已选 1 项/)).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()

    // Tapping static group badge toggles selection without opening move-group menu.
    const staticBadge = imgCard.querySelector('[data-group-badge="设计"]') as HTMLElement
    expect(staticBadge.tagName).toBe('SPAN')
    fireEvent.click(staticBadge)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(imgCard.getAttribute('aria-checked')).toBe('false')
    expect(within(batchBar).getByText(/已选 0 项/)).toBeTruthy()

    // Tapping unselectable card's image or link shows toast, neither selects nor opens viewer / navigates.
    fireEvent.click(within(otherImgCard).getByRole('button', { name: '查看 other.png' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(batchBar).getByText(/已选 0 项/)).toBeTruthy()
    expect(toast).toHaveBeenCalledWith('仅本人或空间所有者条目可分享')

    const anchor = within(otherLinkCard).getByRole('link')
    const prevented = !fireEvent.click(anchor)
    expect(prevented).toBe(true)

    // Exiting mobile selection mode restores docked composer.
    fireEvent.click(within(batchBar).getByRole('button', { name: '退出多选' }))
    await waitFor(() => expect(document.querySelector('[data-batch-bar]')).toBeNull())
    expect(screen.getByRole('form', { name: '投放区' })).toBeTruthy()
  })

  it('hides the mobile toolbar select toggle when all shareable items are pinned', () => {
    renderBoard({
      items: [makeItem({ id: 'p1', pinned: true, text: 'pinned only' })],
    })
    expect(screen.queryByRole('button', { name: '选择' })).toBeNull()
  })
})

describe('SharePage multi-item bundle view (RHEA-329)', () => {
  it('renders bundle items with copy/download, MediaViewer gallery, partial-expiry notice, and no ZIP button', async () => {
    const bundle: PublicBundleShare = {
      kind: 'bundle',
      title: '上线素材包',
      items: [
        { entryId: 'e-img1', kind: 'file', text: null, filename: 'hero.png', mime: 'image/png', size: 1024, hasThumbnail: true, createdAt: 1, expiresAt: 9999999999999 },
        { entryId: 'e-img2', kind: 'file', text: null, filename: 'detail.png', mime: 'image/png', size: 2048, hasThumbnail: true, createdAt: 2, expiresAt: 9999999999999 },
        { entryId: 'e-doc', kind: 'file', text: null, filename: 'guide.pdf', mime: 'application/pdf', size: 4096, hasThumbnail: false, createdAt: 3, expiresAt: 9999999999999 },
        { entryId: 'e-txt', kind: 'text', text: '发版注意事项', filename: null, mime: null, size: 18, hasThumbnail: false, createdAt: 4, expiresAt: 9999999999999 },
      ],
      totalCount: 5,
      availableCount: 4,
      totalSize: 7168,
      linkExpiresAt: null,
      views: 2,
      maxViews: 10,
      access: 'ticket-abc',
    }
    stubFetch((url) => {
      if (url === '/api/s/tok') return json(bundle)
      return json({ error: { code: 'NOT_FOUND' } }, 404)
    })

    render(
      <MemoryRouter initialEntries={['/s/tok']}>
        <Routes>
          <Route path="/s/:token" element={<SharePage />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByRole('heading', { name: '上线素材包' })).toBeTruthy()
    expect(screen.getByText(/另有 1 项内容已过期或被撤回/)).toBeTruthy()
    expect(screen.queryByText(/ZIP|全部下载|打包下载/i)).toBeNull()

    const docEntry = document.querySelector('[data-share-entry="e-doc"]') as HTMLElement
    expect(within(docEntry).getAllByText('guide.pdf')).toHaveLength(1)
    const docLink = within(docEntry).getByRole('link', { name: '下载' })
    expect(docLink.getAttribute('href')).toBe('/api/s/tok/items/e-doc/file?access=ticket-abc')

    const txtEntry = document.querySelector('[data-share-entry="e-txt"]') as HTMLElement
    expect(txtEntry.textContent).toContain('发版注意事项')
    fireEvent.click(within(txtEntry).getByRole('button', { name: '复制' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('发版注意事项'))

    fireEvent.click(screen.getByRole('button', { name: '查看 hero.png' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('hero.png')
    fireEvent.click(within(dialog).getByRole('button', { name: '下一张' }))
    await waitFor(() => expect(dialog.textContent).toContain('detail.png'))
  })
})
