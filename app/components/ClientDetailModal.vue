<script setup lang="ts">
  import { capitalizeName } from '~/utils/name'

  type ClientStatus = 'INCOMPLETE' | 'WAITLIST' | 'ACTIVE' | 'ARCHIVED'

  /** Matches `/api/clients/[id]/profile` response shape used in this modal */
  interface ClientProfile {
    fname?: string | null
    lname?: string | null
    name?: string | null
    email?: string | null
    status: ClientStatus
    therapyWeek: number | null
    missedSessions: number
    incompleteForms?: string[]
    clinicianUserId?: string | null
    permissions: {
      canViewScores: boolean
      canViewNotes: boolean
      canViewPlan: boolean
    }
    plan?: { content?: string | null } | null
    tasks: {
      key: string
      name: string
      answered: number
      total: number
      submitted: boolean
      score?: number | null
      severity?: string | null
    }[]
    sessionNotesRequests: {
      id: string
      requestKind: string
      status: string
      createdAt: string
    }[]
    sessionNotes: {
      id: string
      content: string
      createdAt: string
      sessionName: string
      sessionNumber: number
      appointmentId: string | null
    }[]
  }

  const props = defineProps<{
    clientId: string | null
    open: boolean
  }>()

  const emit = defineEmits<{
    close: []
    refreshed: []
  }>()

  const profile = ref<ClientProfile | null>(null)
  const pending = ref(false)
  const error = ref<Error | null>(null)
  let profileLoadSeq = 0

  type ClinicianOption = { id: string; name: string; email: string }
  const { data: roleData } = await useFetch<{
    isAdmin: boolean
    isClinician: boolean
    isStaff: boolean
  }>('/api/users/me/is-admin', {
    getCachedData: (key, nuxtApp) => nuxtApp.payload.data[key] ?? nuxtApp.static.data[key],
  })
  const isAdminViewer = computed(() => roleData.value?.isAdmin === true)

  const { data: clinicians } = await useFetch<ClinicianOption[]>('/api/clinicians', {
    getCachedData: () => undefined,
  })

  const selectedClinicianId = ref<string | null>(null)
  watch(
    () => profile.value?.clinicianUserId,
    (v) => {
      selectedClinicianId.value = v ?? null
    },
    { immediate: true }
  )

  const clinicianSaving = ref(false)
  const clinicianSelectItems = computed(() => {
    const base = [{ label: 'Unassigned', value: '__none__' }]
    for (const c of clinicians.value ?? []) {
      base.push({ label: c.name ? `${c.name} (${c.email})` : c.email, value: c.id })
    }
    return base
  })
  const clinicianSelectValue = computed({
    get() {
      return selectedClinicianId.value ?? '__none__'
    },
    set(v: string) {
      selectedClinicianId.value = v === '__none__' ? null : v
    },
  })
  const clinicianHasChanged = computed(() => {
    return (profile.value?.clinicianUserId ?? null) !== (selectedClinicianId.value ?? null)
  })

  // REQ-F-05c: tag-based suggestions for (re)assignment, e.g. when the client
  // asks for a new therapist. Excludes the current clinician server-side.
  type ClinicianMatch = {
    clinicianUserId: string
    clinicianName: string | null
    score: number
    matchedTagCount: number
    currentCaseload: number
  }
  const clinicianSuggestions = ref<ClinicianMatch[]>([])
  async function loadClinicianSuggestions() {
    const id = props.clientId
    if (!id || !isAdminViewer.value) {
      clinicianSuggestions.value = []
      return
    }
    try {
      const ranked = await $fetch<ClinicianMatch[]>(`/api/clients/${id}/clinician-recommendations`)
      if (props.clientId === id) clinicianSuggestions.value = ranked.slice(0, 3)
    } catch {
      // No client record yet (404) or no tags -- suggestions are optional.
      if (props.clientId === id) clinicianSuggestions.value = []
    }
  }
  watch(
    () => [props.open, props.clientId, isAdminViewer.value] as const,
    ([open, id]) => {
      if (open && id) loadClinicianSuggestions()
      else clinicianSuggestions.value = []
    },
    { immediate: true }
  )

  async function loadProfile() {
    if (!props.clientId) return
    const seq = ++profileLoadSeq
    pending.value = true
    error.value = null
    try {
      const data = await $fetch<ClientProfile>(`/api/clients/${props.clientId}/profile`)
      if (seq !== profileLoadSeq) return
      profile.value = data
    } catch (e) {
      if (seq !== profileLoadSeq) return
      error.value = e instanceof Error ? e : new Error(String(e))
      profile.value = null
    } finally {
      if (seq === profileLoadSeq) pending.value = false
    }
  }

  async function refresh() {
    await loadProfile()
  }

  watch(
    () => [props.open, props.clientId] as const,
    ([open, id]) => {
      if (open && id) loadProfile()
      else {
        profile.value = null
        expandedFormKey.value = null
        formAnswers.value = null
      }
    }
  )

  function displayName() {
    const p = profile.value
    if (!p) return ''
    const raw = p.lname ? `${p.fname} ${p.lname}` : p.fname || p.name || ''
    return capitalizeName(String(raw))
  }

  function statusLabel(status: ClientStatus): string {
    const labels: Record<ClientStatus, string> = {
      INCOMPLETE: 'Incomplete',
      WAITLIST: 'Waitlist',
      ACTIVE: 'Active',
      ARCHIVED: 'Archived',
    }
    return labels[status]
  }

  const toast = useToast()

  const absencesEditing = ref(false)

  /** Forms with persisted submission history (scores + answer snapshots). */
  const CLINICAL_FORM_KEYS = new Set(['ace', 'gad', 'phq', 'pcl'])
  const expandedFormSubTab = ref<'answers' | 'history'>('answers')

  function isClinicalFormKey(key: string) {
    return CLINICAL_FORM_KEYS.has(key)
  }

  const expandedFormKey = ref<string | null>(null)

  watch(expandedFormKey, () => {
    expandedFormSubTab.value = 'answers'
  })
  const formAnswers = ref<{
    formKey: string
    formName: string
    questions: { label: string; answer: string }[]
    submitted?: boolean
    score?: number | null
    severity?: string | null
  } | null>(null)
  const formAnswersLoading = ref(false)
  const sendingFormKey = ref<string | null>(null)
  const sendingIncompleteLinks = ref(false)

  /** ACE, GAD-7, PHQ-9, PCL-5 only — matches server send-form-links (resets answers when emailing). */
  const SENDABLE_EMAIL_TASK_KEYS = new Set(['ace', 'gad', 'phq', 'pcl'])

  function canSendFormEmail(key: string) {
    return SENDABLE_EMAIL_TASK_KEYS.has(key)
  }

  const incompleteSendableKeys = computed(() =>
    (profile.value?.incompleteForms ?? []).filter((k) => SENDABLE_EMAIL_TASK_KEYS.has(k))
  )

  async function sendFormLink(formKey: string) {
    if (!props.clientId || !canSendFormEmail(formKey)) return
    sendingFormKey.value = formKey
    try {
      await $fetch(`/api/clients/${props.clientId}/send-form-links`, {
        method: 'POST',
        body: { formKeys: [formKey] },
      })
      toast.add({
        title: 'Email sent',
        description: profile.value?.email
          ? `Link sent to ${profile.value.email}. Their saved answers for this assessment were cleared.`
          : 'Form link sent; saved answers for this assessment were cleared.',
        color: 'success',
      })
      await refresh()
      emit('refreshed')
    } catch (e: unknown) {
      const msg =
        (e as { data?: { statusMessage?: string } })?.data?.statusMessage ?? 'Failed to send email'
      toast.add({ title: 'Error', description: msg, color: 'error' })
    } finally {
      sendingFormKey.value = null
    }
  }

  async function sendIncompleteFormLinks() {
    const keys = incompleteSendableKeys.value
    if (!props.clientId || !keys.length) return
    sendingIncompleteLinks.value = true
    try {
      await $fetch(`/api/clients/${props.clientId}/send-form-links`, {
        method: 'POST',
        body: { formKeys: keys },
      })
      toast.add({
        title: 'Email sent',
        description: `Sent ${keys.length} link(s)${profile.value?.email ? ` to ${profile.value.email}` : ''}. Saved answers for those assessments were cleared.`,
        color: 'success',
      })
      await refresh()
      emit('refreshed')
    } catch (e: unknown) {
      const msg =
        (e as { data?: { statusMessage?: string } })?.data?.statusMessage ?? 'Failed to send email'
      toast.add({ title: 'Error', description: msg, color: 'error' })
    } finally {
      sendingIncompleteLinks.value = false
    }
  }

  async function toggleFormAnswers(formKey: string) {
    if (expandedFormKey.value === formKey) {
      expandedFormKey.value = null
      formAnswers.value = null
      return
    }
    if (!props.clientId) return
    expandedFormSubTab.value = 'answers'
    formAnswersLoading.value = true
    expandedFormKey.value = formKey
    try {
      formAnswers.value = await $fetch(`/api/clients/${props.clientId}/forms/${formKey}`)
    } catch (e) {
      toast.add({
        title: 'Error loading answers',
        description:
          (e as { data?: { statusMessage?: string } })?.data?.statusMessage ??
          'Failed to load form answers',
        color: 'error',
      })
      formAnswers.value = null
    } finally {
      formAnswersLoading.value = false
    }
  }

  const absencesValue = ref(0)
  const absencesSaving = ref(false)
  watch(
    () => profile.value?.missedSessions,
    (v) => {
      absencesValue.value = v ?? 0
    },
    { immediate: true }
  )

  // Client plan (preview for modal; full edit on /clients/[id]/plan page)
  const planContent = ref('')
  const { parse: parseMarkdown } = useMarkdown()
  watch(
    () => profile.value?.plan?.content,
    (v) => {
      planContent.value = v ?? ''
    },
    { immediate: true }
  )

  // Permissions
  const perms = ref({ canViewScores: false, canViewNotes: false, canViewPlan: false })
  watch(
    () => profile.value?.permissions,
    (v) => {
      if (v) perms.value = { ...v }
      else perms.value = { canViewScores: false, canViewNotes: false, canViewPlan: false }
    },
    { immediate: true }
  )
  const permsSaving = ref(false)

  async function saveClinician() {
    if (!props.clientId || clinicianSaving.value) return
    try {
      clinicianSaving.value = true
      const res = await $fetch<{ clinicianUserId: string | null }>(
        `/api/clients/${props.clientId}/clinician`,
        {
          method: 'PATCH',
          body: { clinicianUserId: selectedClinicianId.value },
        }
      )
      if (profile.value) profile.value.clinicianUserId = res.clinicianUserId
      toast.add({ title: 'Clinician updated', color: 'success' })
      loadClinicianSuggestions()
      emit('refreshed')
    } catch (e: unknown) {
      const msg =
        (e as { data?: { statusMessage?: string } })?.data?.statusMessage ??
        'Failed to update clinician'
      toast.add({ title: 'Error', description: msg, color: 'error' })
    } finally {
      clinicianSaving.value = false
    }
  }

  async function savePermissions() {
    if (!props.clientId || permsSaving.value) return
    try {
      permsSaving.value = true
      const res = await $fetch<{
        canViewScores: boolean
        canViewNotes: boolean
        canViewPlan: boolean
      }>(`/api/clients/${props.clientId}/permissions`, { method: 'PATCH', body: perms.value })
      if (profile.value) profile.value.permissions = res
      toast.add({ title: 'Permissions updated', color: 'success' })
      emit('refreshed')
    } catch (e: unknown) {
      const msg =
        (e as { data?: { statusMessage?: string } })?.data?.statusMessage ?? 'Failed to update'
      toast.add({ title: 'Error', description: msg, color: 'error' })
    } finally {
      permsSaving.value = false
    }
  }

  const justificationModalOpen = ref(false)
  const pendingAbsenceSave = ref(false)

  async function saveAbsencesWithJustification(payload: {
    reasoning?: string
    documentationBase64?: string
    documentationFilename?: string
    signatureData: string
  }) {
    if (!props.clientId || absencesSaving.value) return
    try {
      absencesSaving.value = true
      justificationModalOpen.value = false
      const res = await $fetch<{ missedSessions: number }>(
        `/api/clients/${props.clientId}/absences`,
        {
          method: 'PATCH',
          body: {
            missedSessions: absencesValue.value,
            reasoning: payload.reasoning,
            documentationBase64: payload.documentationBase64,
            documentationFilename: payload.documentationFilename,
            signatureData: payload.signatureData,
          },
        }
      )
      if (profile.value) profile.value.missedSessions = res.missedSessions
      absencesEditing.value = false
      toast.add({ title: 'Absences updated', color: 'success' })
      await refresh()
      emit('refreshed')
    } catch (e: unknown) {
      const msg =
        (e as { data?: { statusMessage?: string } })?.data?.statusMessage ?? 'Failed to update'
      toast.add({ title: 'Error', description: msg, color: 'error' })
    } finally {
      absencesSaving.value = false
    }
  }

  function onAbsencesSaveClick() {
    const hasChanged = (profile.value?.missedSessions ?? 0) !== absencesValue.value
    if (hasChanged) {
      pendingAbsenceSave.value = true
      justificationModalOpen.value = true
    } else {
      absencesEditing.value = false
    }
  }

  function closeJustificationModal() {
    justificationModalOpen.value = false
    pendingAbsenceSave.value = false
  }

  function onJustificationSubmit(payload: {
    reasoning?: string
    documentation?: File
    documentationBase64?: string
    signatureData: string
  }) {
    if (pendingAbsenceSave.value) {
      saveAbsencesWithJustification({
        reasoning: payload.reasoning,
        documentationBase64: payload.documentationBase64,
        documentationFilename: payload.documentation?.name,
        signatureData: payload.signatureData,
      })
      pendingAbsenceSave.value = false
    }
  }
</script>

<template>
  <UModal
    :open="open"
    :title="displayName() || 'Client Details'"
    :ui="{
      overlay: 'z-[70]',
      content: 'max-w-3xl w-full z-[70]',
      body: 'max-h-[70vh] overflow-y-auto p-6',
    }"
    @update:open="(v: boolean) => !v && emit('close')"
  >
    <template #body>
      <div v-if="!clientId" class="py-8 text-center text-gray-500">No client selected.</div>
      <div v-else-if="pending" class="space-y-4 py-4">
        <USkeleton class="h-8 w-full" />
        <USkeleton class="h-24 w-full" />
        <USkeleton class="h-32 w-full" />
      </div>
      <UAlert
        v-else-if="error"
        icon="i-heroicons-exclamation-triangle-20-solid"
        color="error"
        variant="subtle"
        title="Error loading client"
        :description="error.message"
      />
      <div v-else-if="profile" class="space-y-6">
        <!-- Summary -->
        <div
          class="flex flex-wrap items-center gap-4 rounded-lg border border-gray-200 p-4 dark:border-gray-700"
        >
          <span v-if="displayName()" class="text-lg font-semibold">{{ displayName() }}</span>
          <UBadge
            :color="
              profile.status === 'ACTIVE'
                ? 'success'
                : profile.status === 'ARCHIVED'
                  ? 'neutral'
                  : profile.status === 'WAITLIST'
                    ? 'primary'
                    : 'warning'
            "
            variant="soft"
            size="lg"
          >
            {{ statusLabel(profile.status as ClientStatus) }}
          </UBadge>
          <span
            v-if="profile.therapyWeek !== null"
            class="text-sm text-gray-600 dark:text-gray-400"
          >
            Week {{ profile.therapyWeek }} / 26
          </span>
          <div class="flex items-center gap-2">
            <span class="text-sm font-medium">Absences:</span>
            <template v-if="absencesEditing">
              <UInput
                v-model.number="absencesValue"
                type="number"
                :min="0"
                size="sm"
                class="w-20"
              />
              <UButton
                size="sm"
                color="primary"
                :loading="absencesSaving"
                @click="onAbsencesSaveClick"
                >Save</UButton
              >
              <UButton size="sm" variant="ghost" @click="absencesEditing = false">Cancel</UButton>
            </template>
            <template v-else>
              <span class="font-semibold">{{ profile.missedSessions }}</span>
              <UButton
                size="xs"
                variant="ghost"
                icon="i-heroicons-pencil-square"
                aria-label="Edit absences"
                @click="absencesEditing = true"
              />
            </template>
          </div>
        </div>

        <!-- Clinician assignment (admin only) -->
        <section v-if="isAdminViewer">
          <h3 class="mb-3 flex items-center gap-2 text-sm font-semibold">
            <UIcon name="i-heroicons-user-circle" class="h-4 w-4" />
            Assigned Clinician
          </h3>
          <p class="mb-3 text-xs text-gray-500 dark:text-gray-400">
            The assigned clinician can see and edit this client's information. Unassign to limit
            visibility to admins only.
          </p>
          <div class="flex flex-wrap items-center gap-2">
            <USelect
              v-model="clinicianSelectValue"
              :items="clinicianSelectItems"
              placeholder="Select a clinician"
              class="min-w-[18rem]"
            />
            <UButton
              size="sm"
              color="primary"
              variant="soft"
              :loading="clinicianSaving"
              :disabled="!clinicianHasChanged"
              @click="saveClinician"
            >
              Save Clinician
            </UButton>
          </div>
          <div v-if="clinicianSuggestions.length" class="mt-3">
            <p class="mb-1.5 text-xs text-gray-500 dark:text-gray-400">
              Suggested by tag match — click to select, then save:
            </p>
            <div class="flex flex-wrap gap-2">
              <UButton
                v-for="m in clinicianSuggestions"
                :key="m.clinicianUserId"
                size="xs"
                :color="selectedClinicianId === m.clinicianUserId ? 'primary' : 'neutral'"
                variant="soft"
                @click="selectedClinicianId = m.clinicianUserId"
              >
                {{ m.clinicianName || 'Unnamed clinician' }} · {{ Math.round(m.score * 100) }}%
              </UButton>
            </div>
          </div>
        </section>

        <!-- Clinician view of assignment (read-only) -->
        <section v-else-if="profile.clinicianUserId">
          <h3 class="mb-3 flex items-center gap-2 text-sm font-semibold">
            <UIcon name="i-heroicons-user-circle" class="h-4 w-4" />
            Assigned Clinician
          </h3>
          <p class="text-sm text-gray-600 dark:text-gray-400">
            <template v-if="(clinicians ?? []).find((c) => c.id === profile.clinicianUserId)">
              {{ (clinicians ?? []).find((c) => c.id === profile.clinicianUserId)?.name }}
            </template>
            <template v-else>Assigned</template>
          </p>
        </section>

        <!-- ICD-10 diagnoses (REQ-F-03), staff only -->
        <ClientDiagnosesSection v-if="roleData?.isStaff && clientId" :client-id="clientId" />

        <!-- Permissions -->
        <section>
          <h3 class="mb-3 flex items-center gap-2 text-sm font-semibold">
            <UIcon name="i-heroicons-shield-check" class="h-4 w-4" />
            Client Permissions
          </h3>
          <p class="mb-3 text-xs text-gray-500 dark:text-gray-400">
            Control what this client can see on their dashboard.
          </p>
          <div class="flex flex-wrap gap-4">
            <label class="flex cursor-pointer items-center gap-2">
              <UCheckbox v-model="perms.canViewScores" />
              <span class="text-sm">View their scores</span>
            </label>

            <label class="flex cursor-pointer items-center gap-2">
              <UCheckbox v-model="perms.canViewPlan" />
              <span class="text-sm">View their plan</span>
            </label>
          </div>
          <UButton
            size="sm"
            color="primary"
            variant="soft"
            class="mt-2"
            :loading="permsSaving"
            @click="savePermissions"
          >
            Save Permissions
          </UButton>
          <p class="mt-3 text-xs text-gray-500 dark:text-gray-400">
            Clients can also submit records requests via the dashboard; those requests are reviewed
            on the
            <NuxtLink
              to="/clients/session-notes-requests"
              class="text-primary-600 dark:text-primary-400 font-medium underline"
              >records requests</NuxtLink
            >
            page.
          </p>
        </section>

        <section v-if="profile.sessionNotesRequests?.length">
          <h3 class="mb-3 flex items-center gap-2 text-sm font-semibold">
            <UIcon name="i-heroicons-clipboard-document-list" class="h-4 w-4" />
            Records request log
          </h3>
          <ul class="space-y-2 text-sm text-gray-600 dark:text-gray-400">
            <li
              v-for="req in profile.sessionNotesRequests"
              :key="req.id"
              class="flex flex-wrap gap-2"
            >
              <span>{{ new Date(req.createdAt).toLocaleString() }}</span>
              <span>{{ req.requestKind === 'FULL' ? 'Full' : 'Summary' }}</span>
              <UBadge
                :color="
                  req.status === 'APPROVED'
                    ? 'success'
                    : req.status === 'REJECTED'
                      ? 'error'
                      : 'warning'
                "
                variant="subtle"
                size="xs"
              >
                {{ req.status }}
              </UBadge>
            </li>
          </ul>
        </section>

        <!-- Client Tasks -->
        <section>
          <h3 class="mb-3 flex items-center gap-2 text-sm font-semibold">
            <UIcon name="i-heroicons-clipboard-document-list" class="h-4 w-4" />
            Client Tasks
          </h3>
          <p class="mb-3 text-xs text-gray-500 dark:text-gray-400">
            Click a form to view the client's answers. For ACE, GAD-7, PHQ-9, and PCL-5, use Email
            link to send a portal link and clear their saved answers so they start fresh.
            Application, physician statement, and ROI cannot be sent from here.
          </p>
          <div v-if="incompleteSendableKeys.length" class="mb-3 flex flex-wrap items-center gap-2">
            <UButton
              size="xs"
              color="primary"
              variant="soft"
              icon="i-heroicons-envelope"
              label="Email links for incomplete clinical assessments"
              :loading="sendingIncompleteLinks"
              :disabled="!!sendingFormKey"
              @click="sendIncompleteFormLinks()"
            />
          </div>
          <div class="space-y-1">
            <div
              v-for="task in profile.tasks"
              :key="task.key"
              class="rounded border border-gray-200 dark:border-gray-700"
            >
              <div
                class="flex w-full flex-wrap items-center gap-2 border-b border-gray-100 px-3 py-2 sm:flex-nowrap sm:justify-between dark:border-gray-800"
              >
                <button
                  type="button"
                  class="min-w-0 flex-1 text-left transition-colors hover:opacity-90"
                  @click="toggleFormAnswers(task.key)"
                >
                  <span class="font-medium">{{ task.name }}</span>
                  <span
                    class="mt-0.5 flex flex-wrap items-center gap-2 text-sm text-gray-600 dark:text-gray-400"
                  >
                    {{ task.submitted ? 'Submitted' : `${task.answered}/${task.total}` }}
                    <span v-if="task.submitted && task.score != null"> • {{ task.score }}</span>
                    <span v-if="task.submitted && task.severity"> • {{ task.severity }}</span>
                  </span>
                </button>
                <div class="flex shrink-0 items-center gap-2">
                  <UButton
                    v-if="canSendFormEmail(task.key)"
                    size="xs"
                    color="neutral"
                    variant="soft"
                    icon="i-heroicons-envelope"
                    label="Email link"
                    :loading="sendingFormKey === task.key"
                    :disabled="
                      sendingIncompleteLinks ||
                      (sendingFormKey !== null && sendingFormKey !== task.key)
                    "
                    @click.stop="sendFormLink(task.key)"
                  />
                  <button
                    type="button"
                    class="rounded p-1 text-gray-500 transition-colors hover:bg-gray-100 dark:hover:bg-gray-800"
                    :aria-expanded="expandedFormKey === task.key"
                    aria-label="Expand answers"
                    @click="toggleFormAnswers(task.key)"
                  >
                    <UIcon
                      :name="
                        expandedFormKey === task.key
                          ? 'i-heroicons-chevron-up'
                          : 'i-heroicons-chevron-down'
                      "
                      class="h-4 w-4 shrink-0"
                    />
                  </button>
                </div>
              </div>
              <div
                v-if="expandedFormKey === task.key"
                class="border-t border-gray-200 bg-gray-50/50 p-4 dark:border-gray-700 dark:bg-gray-800/30"
              >
                <div
                  v-if="isClinicalFormKey(task.key)"
                  class="mb-3 flex gap-1 rounded-lg border border-gray-200 bg-white p-0.5 dark:border-gray-600 dark:bg-gray-900"
                >
                  <button
                    type="button"
                    class="flex-1 rounded-md px-2 py-1.5 text-xs font-medium transition-colors"
                    :class="
                      expandedFormSubTab === 'answers'
                        ? 'bg-primary-100 text-primary-800 dark:bg-primary-900/40 dark:text-primary-200'
                        : 'text-gray-600 hover:bg-gray-50 dark:text-gray-400 dark:hover:bg-gray-800'
                    "
                    @click="expandedFormSubTab = 'answers'"
                  >
                    Answers
                  </button>
                  <button
                    type="button"
                    class="flex-1 rounded-md px-2 py-1.5 text-xs font-medium transition-colors"
                    :class="
                      expandedFormSubTab === 'history'
                        ? 'bg-primary-100 text-primary-800 dark:bg-primary-900/40 dark:text-primary-200'
                        : 'text-gray-600 hover:bg-gray-50 dark:text-gray-400 dark:hover:bg-gray-800'
                    "
                    @click="expandedFormSubTab = 'history'"
                  >
                    History
                  </button>
                </div>
                <template v-if="!isClinicalFormKey(task.key) || expandedFormSubTab === 'answers'">
                  <div v-if="formAnswersLoading" class="flex justify-center py-4">
                    <UIcon
                      name="i-heroicons-arrow-path"
                      class="h-6 w-6 animate-spin text-gray-400"
                    />
                  </div>
                  <div v-else-if="formAnswers" class="space-y-3">
                    <div
                      v-if="formAnswers.score != null || formAnswers.severity"
                      class="mb-3 flex gap-3 text-sm"
                    >
                      <span v-if="formAnswers.score != null" class="font-medium">
                        Score: {{ formAnswers.score }}
                      </span>
                      <span v-if="formAnswers.severity" class="text-gray-600 dark:text-gray-400">
                        {{ formAnswers.severity }}
                      </span>
                    </div>
                    <div
                      v-if="formAnswers.questions?.length"
                      class="max-h-64 space-y-2 overflow-y-auto"
                    >
                      <div
                        v-for="(q, i) in formAnswers.questions"
                        :key="i"
                        class="rounded border border-gray-200 bg-white p-3 text-sm dark:border-gray-700 dark:bg-gray-900"
                      >
                        <p class="text-xs font-medium text-gray-500 dark:text-gray-400">
                          {{ q.label }}
                        </p>
                        <p class="mt-1 text-gray-900 dark:text-gray-100">{{ q.answer || '—' }}</p>
                      </div>
                    </div>
                    <p v-else class="text-sm text-gray-500">No answers yet.</p>
                  </div>
                </template>
                <ClinicalFormHistoryPanel
                  v-else-if="clientId && expandedFormSubTab === 'history'"
                  :client-id="clientId"
                  :form-key="task.key"
                  class="max-h-72"
                />
              </div>
            </div>
          </div>
        </section>

        <!-- Session notes -->
        <section>
          <h3 class="mb-3 flex items-center gap-2 text-sm font-semibold">
            <UIcon name="i-heroicons-document-text" class="h-4 w-4" />
            Session Notes
          </h3>
          <div v-if="profile.sessionNotes?.length" class="space-y-2">
            <div
              v-for="note in profile.sessionNotes"
              :key="note.id"
              class="rounded border border-gray-200 bg-gray-50 p-3 dark:border-gray-700 dark:bg-gray-800"
            >
              <p class="text-sm whitespace-pre-wrap">{{ note.content }}</p>
              <div class="mt-2 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p class="text-primary-600 dark:text-primary-400 text-xs font-semibold">
                    {{ note.sessionName }}
                  </p>
                  <p class="text-xs text-gray-500">
                    {{ new Date(note.createdAt).toLocaleString() }}
                  </p>
                </div>
                <div class="flex flex-wrap items-center gap-3">
                  <NuxtLink
                    :to="`/clients/${clientId}/notes-editor?focus=${encodeURIComponent(note.id)}`"
                    class="text-primary-600 hover:text-primary-700 dark:text-primary-400 text-xs font-medium"
                  >
                    Edit in editor
                  </NuxtLink>
                </div>
              </div>
            </div>
          </div>
          <p v-else class="text-sm text-gray-500">No notes yet.</p>
        </section>

        <!-- Client plan (at bottom) -->
        <section>
          <h3 class="mb-3 flex items-center gap-2 text-sm font-semibold">
            <UIcon name="i-heroicons-document-plus" class="h-4 w-4" />
            Client Plan
          </h3>
          <p class="mb-2 text-xs text-gray-500 dark:text-gray-400">
            Create or edit the client's treatment plan. Clients can view this if permitted above.
          </p>
          <div
            class="rounded-lg border border-gray-200 bg-gray-50/50 p-3 dark:border-gray-700 dark:bg-gray-800/30"
          >
            <div
              v-if="planContent"
              class="prose prose-sm dark:prose-invert line-clamp-3 max-w-none text-sm text-gray-700 dark:text-gray-300"
              v-html="parseMarkdown(planContent)"
            />
            <p v-else class="text-sm text-gray-500 italic dark:text-gray-400">No plan yet.</p>
          </div>
          <NuxtLink
            :to="`/clients/plan/${clientId}`"
            class="text-primary-600 hover:text-primary-700 dark:text-primary-400 mt-2 inline-flex items-center gap-1.5 text-sm font-medium"
          >
            Open plan page
            <UIcon name="i-heroicons-arrow-right" class="h-4 w-4" />
          </NuxtLink>
        </section>

        <!-- Health history (read-only, client-managed) -->
        <section>
          <h3 class="mb-3 flex items-center gap-2 text-sm font-semibold">
            <UIcon name="i-heroicons-heart" class="h-4 w-4" />
            Health History
          </h3>
          <p class="mb-2 text-xs text-gray-500 dark:text-gray-400">
            Medications and trauma history the client has added. Read-only.
          </p>
          <NuxtLink
            :to="`/clients/${clientId}/history`"
            class="text-primary-600 hover:text-primary-700 dark:text-primary-400 inline-flex items-center gap-1.5 text-sm font-medium"
          >
            View health history
            <UIcon name="i-heroicons-arrow-right" class="h-4 w-4" />
          </NuxtLink>
        </section>
      </div>
    </template>
  </UModal>

  <Teleport to="body">
    <ChangeWithJustificationModal
      :open="justificationModalOpen"
      title="Justify change"
      description="This change requires a reason or supporting documentation, and your signature."
      entity-type="absence"
      submit-label="Confirm & save absences"
      :loading="absencesSaving"
      @close="closeJustificationModal"
      @submit="onJustificationSubmit"
    >
      <template v-if="pendingAbsenceSave">
        <p class="text-sm text-gray-600 dark:text-gray-400">
          Changing absences from <strong>{{ profile?.missedSessions ?? 0 }}</strong> to
          <strong>{{ absencesValue }}</strong
          >.
        </p>
      </template>
    </ChangeWithJustificationModal>
  </Teleport>
</template>
