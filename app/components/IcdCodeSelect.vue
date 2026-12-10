<script setup lang="ts">
  /**
   * Searchable ICD-10 dropdown with scroll-to-load-more (REQ-F-03, #204).
   *
   * Searching and paging happen on the server (GET /api/icd10/search), so this
   * works the same with 75k codes as with 30. Empty search shows common codes.
   *
   *   <IcdCodeSelect v-model="code" />                 single: IcdCodeOption | null
   *   <IcdCodeSelect v-model="codes" multiple />       multiple: IcdCodeOption[]
   *
   * `exclude` hides codes (e.g. ones the client already has).
   */
  import { useIcdCodeSearch, type IcdCodeOption } from '~/composables/useIcdCodeSearch'

  type Item = IcdCodeOption & { label: string }

  const props = withDefaults(
    defineProps<{
      multiple?: boolean
      exclude?: string[]
      placeholder?: string
      disabled?: boolean
    }>(),
    {
      multiple: false,
      exclude: () => [],
      placeholder: 'Search by code or description',
      disabled: false,
    }
  )

  const model = defineModel<IcdCodeOption | IcdCodeOption[] | null>({ default: null })

  const { searchTerm, items, loading, error, hasMore, loaded, searchNow, loadMore, dispose } =
    useIcdCodeSearch()
  onBeforeUnmount(dispose)

  const toItem = (o: IcdCodeOption): Item => ({ ...o, label: `${o.code} - ${o.description}` })

  const menuItems = computed<Item[]>(() => {
    const excluded = new Set(props.exclude)
    return items.value.filter((i) => !excluded.has(i.code)).map(toItem)
  })

  // UInputMenu works with the item objects; expose plain IcdCodeOption(s) outward.
  const selected = computed<Item | Item[] | undefined>({
    get() {
      const v = model.value
      if (Array.isArray(v)) return v.map(toItem)
      return v ? toItem(v) : props.multiple ? [] : undefined
    },
    set(v) {
      const strip = ({ code, description, billable }: Item): IcdCodeOption => ({
        code,
        description,
        billable,
      })
      if (Array.isArray(v)) model.value = v.map(strip)
      else model.value = v ? strip(v) : null
    },
  })

  function onOpen(open: boolean) {
    // First open (or after an error): load the common codes.
    if (open && (!loaded.value || error.value)) searchNow()
  }

  // Infinite scroll: load the next page when the list is scrolled near the bottom.
  const menu = useTemplateRef<{ viewportRef?: HTMLElement | null }>('menu')
  const NEAR_BOTTOM_PX = 48

  function maybeLoadMore() {
    const el = menu.value?.viewportRef
    if (!el || !hasMore.value || loading.value) return
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - NEAR_BOTTOM_PX) loadMore()
  }

  watch(
    () => menu.value?.viewportRef,
    (el, old) => {
      old?.removeEventListener('scroll', maybeLoadMore)
      el?.addEventListener('scroll', maybeLoadMore, { passive: true })
    },
    { flush: 'post' }
  )
  // If a page doesn't fill the list (nothing to scroll), keep loading.
  watch(menuItems, () => nextTick(maybeLoadMore), { flush: 'post' })
</script>

<template>
  <UInputMenu
    ref="menu"
    v-model="selected"
    v-model:search-term="searchTerm"
    :items="menuItems"
    :multiple="multiple"
    :placeholder="placeholder"
    :disabled="disabled"
    :loading="loading"
    by="code"
    label-key="label"
    ignore-filter
    open-on-focus
    open-on-click
    icon="i-heroicons-magnifying-glass"
    class="w-full"
    :ui="{ content: 'min-w-[24rem]' }"
    @update:open="onOpen"
  >
    <template #item-label="{ item }">
      <span class="font-semibold tabular-nums">{{ item.code }}</span>
      <span class="ml-2 text-gray-600 dark:text-gray-300">{{ item.description }}</span>
    </template>

    <template #empty>
      <span v-if="error" class="text-error">{{ error }}</span>
      <span v-else-if="loading || !loaded">Searching…</span>
      <span v-else>No codes found</span>
    </template>

    <template #content-bottom>
      <p
        v-if="menuItems.length && (loading || hasMore)"
        class="px-3 py-1.5 text-center text-xs text-gray-500 dark:text-gray-400"
      >
        {{ loading ? 'Loading more…' : 'Scroll for more' }}
      </p>
      <p
        v-else-if="menuItems.length && !searchTerm.trim()"
        class="px-3 py-1.5 text-center text-xs text-gray-500 dark:text-gray-400"
      >
        Type to search all ICD-10-CM codes
      </p>
    </template>
  </UInputMenu>
</template>
