import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { nextTick } from 'vue'
import {
  useIcdCodeSearch,
  type IcdCodeOption,
  type IcdSearchFetcher,
  type IcdSearchPage,
} from './useIcdCodeSearch'

const opt = (code: string): IcdCodeOption => ({ code, description: `desc ${code}`, billable: true })

/** A fetcher whose responses the test resolves by hand, in any order. */
function controllableFetcher() {
  const calls: {
    params: { q: string; page: number; pageSize: number }
    signal: AbortSignal
    resolve: (p: Partial<IcdSearchPage> & { items: IcdCodeOption[] }) => void
    reject: (e: unknown) => void
  }[] = []
  const fetcher: IcdSearchFetcher = (params, signal) =>
    new Promise((resolve, reject) => {
      calls.push({
        params,
        signal,
        resolve: (p) =>
          resolve({ page: params.page, pageSize: params.pageSize, hasMore: false, ...p }),
        reject,
      })
    })
  return { fetcher, calls }
}

const flush = async () => {
  await nextTick()
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('useIcdCodeSearch', () => {
  it('searchNow loads page 1 for the current term', async () => {
    const { fetcher, calls } = controllableFetcher()
    const s = useIcdCodeSearch({ fetcher, pageSize: 2 })
    void s.searchNow()
    expect(calls[0]?.params).toEqual({ q: '', page: 1, pageSize: 2 })
    expect(s.loading.value).toBe(true)

    calls[0]!.resolve({ items: [opt('F41.1'), opt('F41.9')], hasMore: true })
    await flush()
    expect(s.items.value.map((i) => i.code)).toEqual(['F41.1', 'F41.9'])
    expect(s.hasMore.value).toBe(true)
    expect(s.loading.value).toBe(false)
    expect(s.loaded.value).toBe(true)
  })

  it('debounces typing into a single request', async () => {
    const { fetcher, calls } = controllableFetcher()
    const s = useIcdCodeSearch({ fetcher, debounceMs: 300 })
    for (const term of ['a', 'an', 'anx']) {
      s.searchTerm.value = term
      await nextTick()
      vi.advanceTimersByTime(100)
    }
    expect(calls).toHaveLength(0)
    vi.advanceTimersByTime(300)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.params.q).toBe('anx')
  })

  it('loadMore appends the next page without duplicates', async () => {
    const { fetcher, calls } = controllableFetcher()
    const s = useIcdCodeSearch({ fetcher, pageSize: 2 })
    void s.searchNow()
    calls[0]!.resolve({ items: [opt('A'), opt('B')], hasMore: true })
    await flush()

    void s.loadMore()
    expect(calls[1]?.params.page).toBe(2)
    calls[1]!.resolve({ items: [opt('B'), opt('C')], hasMore: false })
    await flush()

    expect(s.items.value.map((i) => i.code)).toEqual(['A', 'B', 'C'])
    expect(s.hasMore.value).toBe(false)
  })

  it('loadMore does nothing when there is no next page or a request is running', async () => {
    const { fetcher, calls } = controllableFetcher()
    const s = useIcdCodeSearch({ fetcher })
    void s.searchNow()
    void s.loadMore() // still loading page 1
    expect(calls).toHaveLength(1)

    calls[0]!.resolve({ items: [opt('A')], hasMore: false })
    await flush()
    void s.loadMore() // no more pages
    expect(calls).toHaveLength(1)
  })

  it('never shows stale results when an older search answers last', async () => {
    const { fetcher, calls } = controllableFetcher()
    const s = useIcdCodeSearch({ fetcher, debounceMs: 300 })

    s.searchTerm.value = 'anx'
    await nextTick()
    vi.advanceTimersByTime(300)
    s.searchTerm.value = 'grief'
    await nextTick()
    vi.advanceTimersByTime(300)

    expect(calls.map((c) => c.params.q)).toEqual(['anx', 'grief'])
    expect(calls[0]!.signal.aborted).toBe(true) // older request cancelled

    calls[1]!.resolve({ items: [opt('F43.81')] })
    await flush()
    calls[0]!.resolve({ items: [opt('F41.1')] }) // late answer for "anx"
    await flush()

    expect(s.items.value.map((i) => i.code)).toEqual(['F43.81'])
    expect(s.loading.value).toBe(false)
  })

  it('a new search replaces the list instead of appending', async () => {
    const { fetcher, calls } = controllableFetcher()
    const s = useIcdCodeSearch({ fetcher })
    void s.searchNow()
    calls[0]!.resolve({ items: [opt('A'), opt('B')], hasMore: true })
    await flush()

    s.searchTerm.value = 'zz'
    void s.searchNow()
    calls[1]!.resolve({ items: [], hasMore: false })
    await flush()
    expect(s.items.value).toEqual([])
    expect(calls[1]?.params.page).toBe(1)
  })

  it('reports an error and lets the next search recover', async () => {
    const { fetcher, calls } = controllableFetcher()
    const s = useIcdCodeSearch({ fetcher })
    void s.searchNow()
    calls[0]!.reject({ data: { statusMessage: 'Forbidden' } })
    await flush()
    expect(s.error.value).toBe('Forbidden')
    expect(s.loading.value).toBe(false)

    void s.searchNow()
    calls[1]!.resolve({ items: [opt('A')] })
    await flush()
    expect(s.error.value).toBeNull()
    expect(s.items.value).toHaveLength(1)
  })
})
