import { defineTask } from 'nitropack/runtime'
import { runGoogleCalendarSyncTasks } from '../utils/googleCalendarJobs'

export default defineTask({
  meta: {
    name: 'google-calendar-sync',
    description: 'Retry calendar syncs and refresh Google Calendar connection health',
  },
  async run() {
    await runGoogleCalendarSyncTasks()
    return { result: 'Google Calendar background sync completed' }
  },
})
