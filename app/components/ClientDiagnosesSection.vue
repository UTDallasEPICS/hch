<script setup lang="ts">
  /**
   * ICD-10 diagnoses on a client record (REQ-F-03, #205). Staff only; rules in
   * docs/icd10-policy.md. `clientId` is the client's USER id.
   */
  import type { IcdCodeOption } from '~/composables/useIcdCodeSearch'

  type Diagnosis = {
    id: string
    code: string
    description: string
    codeActive: boolean
    isPrimary: boolean
    addedAt: string
    addedByName: string | null
    removedAt: string | null
    removedByName: string | null
  }

  const props = defineProps<{ clientId: string }>()

  const toast = useToast()

  const active = ref<Diagnosis[]>([])
  const removed = ref<Diagnosis[]>([])
  const loading = ref(false)
  const loadError = ref<string | null>(null)
  const busyId = ref<string | null>(null)

  const selectedCode = ref<IcdCodeOption | null>(null)
  const adding = ref(false)
  const showHistory = ref(false)

  const activeCodes = computed(() => active.value.map((d) => d.code))

  function errorMessage(e: unknown, fallback: string) {
    return (e as { data?: { statusMessage?: string } })?.data?.statusMessage ?? fallback
  }

  let loadSeq = 0
  async function load() {
    const seq = ++loadSeq
    loading.value = true
    loadError.value = null
    try {
      const res = await $fetch<{ active: Diagnosis[]; removed: Diagnosis[] }>(
        `/api/clients/${props.clientId}/diagnoses`
      )
      if (seq !== loadSeq) return
      active.value = res.active
      removed.value = res.removed
    } catch (e: unknown) {
      if (seq === loadSeq) loadError.value = errorMessage(e, 'Could not load diagnoses')
    } finally {
      if (seq === loadSeq) loading.value = false
    }
  }

  watch(
    () => props.clientId,
    () => {
      selectedCode.value = null
      showHistory.value = false
      load()
    },
    { immediate: true }
  )

  async function add() {
    if (!selectedCode.value || adding.value) return
    try {
      adding.value = true
      const code = selectedCode.value.code
      await $fetch(`/api/clients/${props.clientId}/diagnoses`, {
        method: 'POST',
        body: { code },
      })
      selectedCode.value = null
      toast.add({ title: `Added ${code}`, color: 'success' })
      await load()
    } catch (e: unknown) {
      toast.add({ title: 'Error', description: errorMessage(e, 'Could not add'), color: 'error' })
    } finally {
      adding.value = false
    }
  }

  async function makePrimary(d: Diagnosis) {
    if (busyId.value) return
    try {
      busyId.value = d.id
      await $fetch(`/api/clients/${props.clientId}/diagnoses/${d.id}`, {
        method: 'PATCH',
        body: { isPrimary: true },
      })
      await load()
    } catch (e: unknown) {
      toast.add({
        title: 'Error',
        description: errorMessage(e, 'Could not update'),
        color: 'error',
      })
    } finally {
      busyId.value = null
    }
  }

  async function remove(d: Diagnosis) {
    if (busyId.value) return
    if (!confirm(`Remove ${d.code} (${d.description}) from this client?`)) return
    try {
      busyId.value = d.id
      await $fetch(`/api/clients/${props.clientId}/diagnoses/${d.id}`, { method: 'DELETE' })
      toast.add({ title: `Removed ${d.code}`, color: 'success' })
      await load()
    } catch (e: unknown) {
      toast.add({
        title: 'Error',
        description: errorMessage(e, 'Could not remove'),
        color: 'error',
      })
    } finally {
      busyId.value = null
    }
  }

  function formatDate(iso: string) {
    return new Date(iso).toLocaleDateString()
  }
</script>

<template>
  <section>
    <h3 class="mb-3 flex items-center gap-2 text-sm font-semibold">
      <UIcon name="i-heroicons-clipboard-document-check" class="h-4 w-4" />
      Diagnoses (ICD-10)
    </h3>

    <UAlert
      v-if="loadError"
      color="error"
      variant="subtle"
      :title="loadError"
      class="mb-3"
      :actions="[{ label: 'Retry', onClick: load }]"
    />

    <div v-else-if="loading && !active.length" class="space-y-2">
      <USkeleton class="h-10 w-full" />
    </div>

    <p v-else-if="!active.length" class="mb-3 text-sm text-gray-500 dark:text-gray-400">
      No diagnoses recorded.
    </p>

    <ul v-else class="mb-3 divide-y divide-gray-100 dark:divide-gray-800">
      <li
        v-for="d in active"
        :key="d.id"
        class="flex flex-wrap items-center justify-between gap-2 py-2"
      >
        <div class="min-w-0 text-sm">
          <span class="font-semibold tabular-nums">{{ d.code }}</span>
          <span class="ml-2 text-gray-700 dark:text-gray-300">{{ d.description }}</span>
          <UBadge v-if="d.isPrimary" color="primary" variant="subtle" size="sm" class="ml-2">
            Primary
          </UBadge>
          <UBadge v-if="!d.codeActive" color="warning" variant="subtle" size="sm" class="ml-2">
            Code retired
          </UBadge>
          <p class="text-xs text-gray-500 dark:text-gray-400">
            Added {{ formatDate(d.addedAt)
            }}<template v-if="d.addedByName"> by {{ d.addedByName }}</template>
          </p>
        </div>
        <div class="flex shrink-0 gap-1">
          <UButton
            v-if="!d.isPrimary"
            size="xs"
            variant="ghost"
            :disabled="busyId !== null"
            :loading="busyId === d.id"
            @click="makePrimary(d)"
          >
            Make primary
          </UButton>
          <UButton
            size="xs"
            color="error"
            variant="ghost"
            icon="i-heroicons-trash"
            :aria-label="`Remove ${d.code}`"
            :disabled="busyId !== null"
            @click="remove(d)"
          />
        </div>
      </li>
    </ul>

    <div class="flex flex-wrap items-center gap-2">
      <div class="min-w-[18rem] flex-1">
        <IcdCodeSelect v-model="selectedCode" :exclude="activeCodes" />
      </div>
      <UButton
        size="sm"
        color="primary"
        variant="soft"
        :disabled="!selectedCode"
        :loading="adding"
        @click="add"
      >
        Add diagnosis
      </UButton>
    </div>
    <p class="mt-1.5 text-xs text-gray-500 dark:text-gray-400">
      The first diagnosis becomes primary. Diagnoses are visible to staff only.
    </p>

    <div v-if="removed.length" class="mt-3">
      <UButton
        size="xs"
        variant="link"
        color="neutral"
        :icon="showHistory ? 'i-heroicons-chevron-down' : 'i-heroicons-chevron-right'"
        @click="showHistory = !showHistory"
      >
        Removed diagnoses ({{ removed.length }})
      </UButton>
      <ul v-if="showHistory" class="mt-1 space-y-1">
        <li v-for="d in removed" :key="d.id" class="text-xs text-gray-500 dark:text-gray-400">
          <span class="font-medium line-through">{{ d.code }}</span>
          {{ d.description }} · removed {{ formatDate(d.removedAt!)
          }}<template v-if="d.removedByName"> by {{ d.removedByName }}</template>
        </li>
      </ul>
    </div>
  </section>
</template>
