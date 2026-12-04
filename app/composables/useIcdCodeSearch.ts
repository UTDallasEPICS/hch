import { ref, watch, type Ref } from 'vue'

/** One ICD-10 code as returned by GET /api/icd10/search (REQ-F-03, #203). */
export type IcdCodeOption = { code: string; description: string; billable: boolean }

export type IcdSearchPage = {
  items: IcdCodeOption[]
  page: number
  pageSize: number
  hasMore: boolean
}

export type IcdSearchFetcher = (
  params: { q: string; page: number; pageSize: number },
  signal: AbortSignal
) => Promise<IcdSearchPage>

const defaultFetcher: IcdSearchFetcher = (params, signal) =>
  $fetch<IcdSearchPage>('/api/icd10/search', { query: params, signal })

/**
 * Search state for the ICD-10 dropdown (#204), kept out of the component so it
 * can be unit tested.
 *
 * - Typing waits `debounceMs` before searching.
 * - A new search cancels the request in flight, and any response from an
 *   older search is ignored, so fast typing never shows stale results.
 * - loadMore() appends the next page, skipping codes already listed.
 */
export function useIcdCodeSearch(
  opts: { pageSize?: number; debounceMs?: number; fetcher?: IcdSearchFetcher } = {}
) {
  const pageSize = opts.pageSize ?? 25
  const debounceMs = opts.debounceMs ?? 300
  const fetcher = opts.fetcher ?? defaultFetcher

  const searchTerm = ref('')
  const items: Ref<IcdCodeOption[]> = ref([])
  const loading = ref(false)
  const error = ref<string | null>(null)
  const hasMore = ref(false)
  /** True once the first page for the current search term has arrived. */
  const loaded = ref(false)

  let page = 0
  let generation = 0
  let controller: AbortController | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  async function fetchPage(reset: boolean) {
    if (reset) {
      generation += 1
      page = 0
      controller?.abort()
    }
    const myGeneration = generation
    const myController = new AbortController()
    controller = myController
    const q = searchTerm.value.trim()

    loading.value = true
    error.value = null
    try {
      const res = await fetcher({ q, page: page + 1, pageSize }, myController.signal)
      if (myGeneration !== generation) return // a newer search started; drop this
      page = res.page
      if (reset) {
        items.value = res.items
      } else {
        const seen = new Set(items.value.map((i) => i.code))
        items.value = [...items.value, ...res.items.filter((i) => !seen.has(i.code))]
      }
      hasMore.value = res.hasMore
      loaded.value = true
    } catch (e) {
      if (myGeneration !== generation || myController.signal.aborted) return
      error.value =
        (e as { data?: { statusMessage?: string } })?.data?.statusMessage ??
        'Could not load ICD-10 codes'
    } finally {
      if (myGeneration === generation && controller === myController) loading.value = false
    }
  }

  /** Search for the current term right away (e.g. when the menu opens). */
  function searchNow() {
    if (timer) clearTimeout(timer)
    timer = null
    return fetchPage(true)
  }

  function loadMore() {
    if (loading.value || !hasMore.value || timer) return Promise.resolve()
    return fetchPage(false)
  }

  watch(searchTerm, () => {
    if (timer) clearTimeout(timer)
    loaded.value = false
    timer = setTimeout(() => {
      timer = null
      void fetchPage(true)
    }, debounceMs)
  })

  function dispose() {
    if (timer) clearTimeout(timer)
    controller?.abort()
  }

  return { searchTerm, items, loading, error, hasMore, loaded, searchNow, loadMore, dispose }
}
