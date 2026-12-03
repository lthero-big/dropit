import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes } from 'react-router'
import { toast } from 'sonner'
import { ClipboardBoard } from './clipboard-board.tsx'
import { SharePage } from '@/pages/share-page.tsx'
import { ApiError, errorText } from '@/lib/api.ts'
import { resetLocalDevice } from '@/lib/device.ts'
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

describe('multi-item sharing on ClipboardBoard (RHEA-329)', () => {
  it('supports mixed file+text multi-select, filters by canShare, enforces dynamic maxShareItems, and creates bundle share', async () => {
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

    // Enter selection mode via toolbar toggle.
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    const batchBar = document.querySelector('[data-batch-bar]') as HTMLElement
    expect(batchBar).toBeTruthy()
    expect(within(batchBar).getByText(/已选 0 项/)).toBeTruthy()
    expect(within(batchBar).getByText('/ 2')).toBeTruthy()

    // Unshareable item (userId: 'u2') has no checkbox and cannot be selected.
    const otherCard = document.querySelector('[data-clip-id="other"]') as HTMLElement
    expect(within(otherCard).queryByRole('checkbox')).toBeNull()

    // Select file + text via checkboxes.
    const f1Card = document.querySelector('[data-clip-id="f1"]') as HTMLElement
    const t1Card = document.querySelector('[data-clip-id="t1"]') as HTMLElement
    const f2Card = document.querySelector('[data-clip-id="f2"]') as HTMLElement
    fireEvent.click(within(f1Card).getByRole('checkbox'))
    fireEvent.click(within(t1Card).getByRole('checkbox'))
    expect(within(batchBar).getByText(/已选 2 项/)).toBeTruthy()

    // Trying to select a 3rd item hits dynamic maxShareItems=2.
    fireEvent.click(within(f2Card).getByRole('checkbox'))
    expect(toast.error).toHaveBeenCalledWith('单次最多分享 2 条内容')
    expect(within(batchBar).getByText(/已选 2 项/)).toBeTruthy()

    // Open bundle share modal, enter title, and generate link.
    fireEvent.click(within(batchBar).getByRole('button', { name: '分享 (2)' }))
    const modal = document.querySelector('[data-bundle-share-modal]') as HTMLElement
    expect(modal).toBeTruthy()
    fireEvent.change(within(modal).getByPlaceholderText('留空则自动按首项内容命名'), { target: { value: '发布资料' } })
    fireEvent.click(within(modal).getByRole('button', { name: '生成链接' }))

    await waitFor(() => expect(within(modal).getByDisplayValue('https://dropit.example/s/Bnd123')).toBeTruthy())
    expect(within(modal).queryByLabelText('文件直链')).toBeNull()
    const post = calls.find((call) => call.url === '/api/spaces/s1/shares' && call.init?.method === 'POST')
    expect(JSON.parse(String(post?.init?.body))).toEqual({
      itemIds: ['f1', 't1'],
      expiresIn: '1d',
      maxViews: 1,
      title: '发布资料',
    })
  })

  it('degrades single selected item to single-item share endpoint with directUrl', async () => {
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

    const f1Card = document.querySelector('[data-clip-id="f1"]') as HTMLElement
    fireEvent.click(within(f1Card).getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '分享 (1)' }))
    const modal = document.querySelector('[data-bundle-share-modal]') as HTMLElement
    expect(within(modal).getByText(/将自动生成单条目分享链接/)).toBeTruthy()

    fireEvent.click(within(modal).getByRole('button', { name: '生成链接' }))
    await waitFor(() => expect(within(modal).getByDisplayValue('https://dropit.example/d/Sgl123')).toBeTruthy())
    expect(calls.some((call) => call.url === '/api/spaces/s1/items/f1/shares' && call.init?.method === 'POST')).toBe(true)
    expect(calls.some((call) => call.url === '/api/spaces/s1/shares')).toBe(false)
  })

  it('enters multi-select with current item from SharePanel "+ 添加其他文件一起分享"', async () => {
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

    const a1Card = document.querySelector('[data-clip-id="a1"]') as HTMLElement
    fireEvent.click(within(a1Card).getByRole('button', { name: '更多' }))
    fireEvent.click(within(a1Card).getByRole('button', { name: '分享' }))
    const panel = await waitFor(() => document.querySelector('[data-share-panel]') as HTMLElement)
    fireEvent.click(within(panel).getByRole('button', { name: '+ 添加其他文件一起分享' }))

    expect(document.querySelector('[data-share-panel]')).toBeNull()
    const batchBar = document.querySelector('[data-batch-bar]') as HTMLElement
    expect(within(batchBar).getByText(/已选 1 项/)).toBeTruthy()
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

  it('replaces docked mobile composer in place with BatchShareBar during selection mode', async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query === '(max-width: 640px)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    })

    renderBoard({ items: [makeItem({ id: 'm1', text: 'mobile item' })] })
    expect(screen.getByRole('form', { name: '投放区' })).toBeTruthy()
    expect(document.querySelector('[data-batch-bar]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    await waitFor(() => expect(screen.queryByRole('form', { name: '投放区' })).toBeNull())
    expect(document.querySelector('[data-batch-bar]')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '退出多选' }))
    await waitFor(() => expect(document.querySelector('[data-batch-bar]')).toBeNull())
    expect(screen.getByRole('form', { name: '投放区' })).toBeTruthy()
  })

  it('formats SHARE_ITEM_LIMIT error messages dynamically', () => {
    expect(errorText(new ApiError(400, 'SHARE_ITEM_LIMIT', null, { limit: '15' }))).toBe('单次最多分享 15 条内容')
    expect(errorText(new ApiError(400, 'SHARE_ITEM_LIMIT', null))).toBe('单次分享条目数已达上限')
  })

  it('isolates card body/footer controls in selection mode: clicking image thumb, link, or group badge never opens viewer/menu', () => {
    const items = [
      makeItem({ id: 'img1', kind: 'file', text: null, filename: 'hero.png', mime: 'image/png', hasThumbnail: true, size: 1024, group: '设计' }),
      makeItem({ id: 'txt1', kind: 'text', text: '普通文本卡片' }),
      makeItem({ id: 'other-img', userId: 'u2', kind: 'file', text: null, filename: 'other.png', mime: 'image/png', hasThumbnail: true, size: 512 }),
      makeItem({ id: 'other-link', userId: 'u2', kind: 'text', text: 'https://example.com/docs' }),
    ]
    renderBoard({ items, groups: ['设计'] })

    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    const batchBar = document.querySelector('[data-batch-bar]') as HTMLElement

    // Grid layout pads non-image/non-color card bodies to prevent checkbox overlap, while keeping image card full-bleed.
    const txtCard = document.querySelector('[data-clip-id="txt1"]') as HTMLElement
    const imgCard = document.querySelector('[data-clip-id="img1"]') as HTMLElement
    expect(txtCard.querySelector('.dd-card-body')?.classList.contains('pl-8')).toBe(true)
    expect(imgCard.querySelector('.dd-card-body')?.classList.contains('pl-8')).toBe(false)

    // Clicking selectable image thumbnail toggles selection without opening MediaViewer.
    fireEvent.click(within(imgCard).getByRole('button', { name: '查看 hero.png' }))
    expect(within(batchBar).getByText(/已选 1 项/)).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()

    // Footer renders static group badge (no interactive move-group menu) during selection mode.
    const staticBadge = imgCard.querySelector('[data-group-badge="设计"]') as HTMLElement
    expect(staticBadge.tagName).toBe('SPAN')
    fireEvent.click(staticBadge)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(within(batchBar).getByText(/已选 0 项/)).toBeTruthy()

    // Clicking unselectable card's image thumbnail or link neither selects it nor opens viewer / navigates.
    const otherImgCard = document.querySelector('[data-clip-id="other-img"]') as HTMLElement
    fireEvent.click(within(otherImgCard).getByRole('button', { name: '查看 other.png' }))
    expect(within(batchBar).getByText(/已选 0 项/)).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()

    const otherLinkCard = document.querySelector('[data-clip-id="other-link"]') as HTMLElement
    const anchor = within(otherLinkCard).getByRole('link')
    const prevented = !fireEvent.click(anchor)
    expect(prevented).toBe(true)
    expect(within(batchBar).getByText(/已选 0 项/)).toBeTruthy()
  })

  it('hides the toolbar select toggle when all shareable items are pinned (no loose selectable cards)', () => {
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
    // Phase 1 explicitly omits ZIP archive download button.
    expect(screen.queryByText(/ZIP|全部下载|打包下载/i)).toBeNull()

    // Per-item download link for files (filename shown once in body, not duplicated in footer).
    const docEntry = document.querySelector('[data-share-entry="e-doc"]') as HTMLElement
    expect(within(docEntry).getAllByText('guide.pdf')).toHaveLength(1)
    const docLink = within(docEntry).getByRole('link', { name: '下载' })
    expect(docLink.getAttribute('href')).toBe('/api/s/tok/items/e-doc/file?access=ticket-abc')

    // Text item copy button.
    const txtEntry = document.querySelector('[data-share-entry="e-txt"]') as HTMLElement
    expect(txtEntry.textContent).toContain('发版注意事项')
    fireEvent.click(within(txtEntry).getByRole('button', { name: '复制' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('发版注意事项'))

    // Image opens MediaViewer gallery and navigates to second image.
    fireEvent.click(screen.getByRole('button', { name: '查看 hero.png' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('hero.png')
    fireEvent.click(within(dialog).getByRole('button', { name: '下一张' }))
    await waitFor(() => expect(dialog.textContent).toContain('detail.png'))
  })
})
