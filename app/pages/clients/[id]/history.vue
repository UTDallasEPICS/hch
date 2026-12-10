<script setup lang="ts">
  import { formatHistoryDate } from '~/utils/history-dates'

  // Read-only staff view of a client's medication and trauma history.
  // Clients manage these records on /my-history; the API enforces that only
  // admins and the assigned clinician can read them.
  definePageMeta({ middleware: 'clients-admin' })

  interface MedicationEntry {
    id: string
    name: string
    dosage: string
    frequency: string
    prescriber: string | null
    startDate: string
    endDate: string | null
    notes: string | null
    proofName: string | null
  }

  interface TraumaEntry {
    id: string
    category: string
    description: string
    approximateDate: string | null
  }

  const route = useRoute()
  const clientId = computed(() => route.params.id as string)

  const { data: profile } = await useFetch<{
    fname?: string | null
    lname?: string | null
    name?: string | null
    email?: string | null
  }>(() => `/api/clients/${clientId.value}/profile`)

  const {
    data: medications,
    pending: medsPending,
    error: medsError,
  } = await useFetch<MedicationEntry[]>(
    () => `/api/clients/${clientId.value}/medication-history`,
    { getCachedData: () => undefined }
  )

  const {
    data: trauma,
    pending: traumaPending,
    error: traumaError,
  } = await useFetch<TraumaEntry[]>(() => `/api/clients/${clientId.value}/trauma-history`, {
    getCachedData: () => undefined,
  })

  const clientName = computed(() => {
    const p = profile.value
    if (!p) return 'Client'
    const full = [p.fname, p.lname].filter(Boolean).join(' ')
    return full || p.name || p.email || 'Client'
  })

  const proofUrl = (id: string) => `/api/medication-history/${id}/proof`
</script>

<template>
  <main class="mx-auto max-w-3xl px-4 py-8 sm:px-6 lg:px-8">
    <NuxtLink
      to="/clients"
      class="text-primary-600 hover:text-primary-700 dark:text-primary-400 mb-4 inline-flex items-center gap-1 text-sm font-medium"
    >
      <UIcon name="i-heroicons-arrow-left" class="h-4 w-4" />
      Back to clients
    </NuxtLink>

    <div class="mb-8">
      <h1 class="text-2xl font-bold text-gray-900 dark:text-white">
        {{ clientName }} — Health history
      </h1>
      <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
        Read-only. The client adds and updates these entries from their own account.
      </p>
    </div>

    <!-- Medications -->
    <section>
      <h2 class="mb-3 text-lg font-semibold text-gray-900 dark:text-white">Medications</h2>

      <p v-if="medsPending" class="text-sm text-gray-500">Loading…</p>
      <UAlert
        v-else-if="medsError"
        color="error"
        variant="soft"
        title="Couldn't load medications"
        :description="medsError.statusMessage || medsError.message"
      />
      <div
        v-else-if="!medications?.length"
        class="rounded-lg border border-dashed border-gray-200 p-6 text-center text-sm text-gray-600 dark:border-gray-700 dark:text-gray-400"
      >
        No medications added yet.
      </div>
      <ul v-else class="space-y-3">
        <li
          v-for="m in medications"
          :key="m.id"
          class="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900"
        >
          <div class="flex flex-wrap items-start justify-between gap-2">
            <p class="font-medium break-words text-gray-900 dark:text-white">{{ m.name }}</p>
            <UBadge
              :color="m.endDate ? 'neutral' : 'success'"
              variant="soft"
              :label="m.endDate ? 'Past' : 'Current'"
            />
          </div>
          <p class="mt-1 text-sm text-gray-700 dark:text-gray-300">
            {{ m.dosage }} · {{ m.frequency }}
          </p>
          <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
            {{ formatHistoryDate(m.startDate) }} –
            {{ m.endDate ? formatHistoryDate(m.endDate) : 'Current' }}
          </p>
          <p v-if="m.prescriber" class="mt-1 text-sm text-gray-600 dark:text-gray-400">
            Prescribed by {{ m.prescriber }}
          </p>
          <p
            v-if="m.notes"
            class="mt-2 text-sm break-words whitespace-pre-wrap text-gray-600 dark:text-gray-400"
          >
            {{ m.notes }}
          </p>
          <a
            v-if="m.proofName"
            :href="proofUrl(m.id)"
            target="_blank"
            rel="noopener"
            class="text-primary-600 dark:text-primary-400 mt-2 inline-flex max-w-full items-center gap-1 text-sm hover:underline"
          >
            <UIcon name="i-heroicons-paper-clip-20-solid" class="shrink-0" />
            <span class="truncate">{{ m.proofName }}</span>
          </a>
        </li>
      </ul>
    </section>

    <!-- Trauma history -->
    <section class="mt-10">
      <h2 class="mb-3 text-lg font-semibold text-gray-900 dark:text-white">Trauma history</h2>

      <p v-if="traumaPending" class="text-sm text-gray-500">Loading…</p>
      <UAlert
        v-else-if="traumaError"
        color="error"
        variant="soft"
        title="Couldn't load trauma history"
        :description="traumaError.statusMessage || traumaError.message"
      />
      <div
        v-else-if="!trauma?.length"
        class="rounded-lg border border-dashed border-gray-200 p-6 text-center text-sm text-gray-600 dark:border-gray-700 dark:text-gray-400"
      >
        No entries added yet.
      </div>
      <ul v-else class="space-y-3">
        <li
          v-for="entry in trauma"
          :key="entry.id"
          class="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900"
        >
          <p class="font-medium break-words text-gray-900 dark:text-white">
            {{ entry.category }}
          </p>
          <p v-if="entry.approximateDate" class="mt-1 text-sm text-gray-600 dark:text-gray-400">
            Around {{ formatHistoryDate(entry.approximateDate) }}
          </p>
          <p class="mt-2 text-sm break-words whitespace-pre-wrap text-gray-700 dark:text-gray-300">
            {{ entry.description }}
          </p>
        </li>
      </ul>
    </section>
  </main>
</template>
