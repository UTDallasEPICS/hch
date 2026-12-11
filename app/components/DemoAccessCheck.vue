<script setup lang="ts">
  /**
   * DEMO ONLY (Dec 12 presentation). Not for merging.
   * Asks the real appointments API for another family's data, the same request
   * as editing the client ID in the address bar, and shows what the server says.
   */
  const props = withDefaults(defineProps<{ targetClientId?: string; targetName?: string }>(), {
    targetClientId: '1e81babd-07c6-414c-aa8c-117f77c6a130',
    targetName: 'Client B',
  })

  const url = computed(() => `/api/appointments?clientId=${props.targetClientId}`)
  const checking = ref(false)
  const result = ref<{ status: number; text: string; count?: number } | null>(null)

  async function check() {
    checking.value = true
    result.value = null
    try {
      const res = await $fetch.raw<unknown[]>(url.value)
      const body = res._data
      result.value = {
        status: res.status,
        text: res.statusText || 'OK',
        count: Array.isArray(body) ? body.length : undefined,
      }
    } catch (error: unknown) {
      const err = error as { statusCode?: number; statusMessage?: string }
      result.value = { status: err.statusCode ?? 500, text: err.statusMessage || 'Forbidden' }
    } finally {
      checking.value = false
    }
  }
</script>

<template>
  <section
    class="mt-8 rounded-xl border border-gray-200/90 bg-white p-5 shadow-sm ring-1 ring-gray-950/5 dark:border-gray-800 dark:bg-gray-900 dark:ring-white/10"
  >
    <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <h2 class="text-base font-semibold text-gray-900 dark:text-white">Access check</h2>
        <p class="mt-0.5 text-sm text-gray-600 dark:text-gray-400">
          Try to open another family's records, the same as changing the ID in the address bar.
        </p>
      </div>
      <UButton
        :label="`Check to see ${targetName}'s data`"
        icon="i-heroicons-shield-exclamation"
        color="neutral"
        variant="outline"
        :loading="checking"
        @click="check"
      />
    </div>

    <div v-if="result" class="mt-4 space-y-2">
      <code
        class="block rounded-md bg-gray-100 px-3 py-2 font-mono text-xs text-gray-700 dark:bg-gray-800 dark:text-gray-300"
      >
        GET {{ url }}
      </code>
      <UAlert
        v-if="result.status === 403"
        color="error"
        variant="subtle"
        icon="i-heroicons-lock-closed"
        :title="`${result.status} ${result.text}: Access denied`"
        :description="`You are not allowed to see ${targetName}'s data. Nothing was returned.`"
      />
      <UAlert
        v-else
        :color="result.status < 300 ? 'warning' : 'neutral'"
        variant="subtle"
        icon="i-heroicons-information-circle"
        :title="`${result.status} ${result.text}`"
        :description="
          result.status < 300
            ? `This account is allowed to see ${targetName}'s data (${result.count ?? 0} appointments returned).`
            : 'The request failed.'
        "
      />
    </div>
  </section>
</template>
