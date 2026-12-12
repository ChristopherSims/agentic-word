/**
 * Shared renderer-side update check.
 *
 * The main process reports three outcomes: a newer release, a confirmed
 * up-to-date build, or a check that could not complete. Only the confirmed
 * case may be announced as "latest version"; every other negative result keeps
 * the failure visible and leaves the check reachable for a retry.
 */

import { useAppStore } from '../store/app-store'

export type UpdateCheckOutcome = 'update-available' | 'up-to-date' | 'failed'

interface UpdateCheckResponse {
  available?: boolean
  outcome?: UpdateCheckOutcome
  currentVersion?: string
  latestVersion?: string
  releaseNotes?: string
  downloadUrl?: string
  canInstall?: boolean
  error?: string
}

const FAILED_MESSAGE = 'Failed to check for updates'

/**
 * A result with no recognised outcome cannot prove the build is current, so it
 * is treated as a failure rather than as a confirmed negative.
 */
export function normalizeUpdateCheckOutcome(result?: UpdateCheckResponse | null): UpdateCheckOutcome {
  if (
    result?.outcome === 'update-available' ||
    result?.outcome === 'up-to-date' ||
    result?.outcome === 'failed'
  ) {
    return result.outcome
  }
  return result?.available ? 'update-available' : 'failed'
}

export async function runUpdateCheck(): Promise<UpdateCheckOutcome> {
  const store = useAppStore.getState()
  store.setUpdatePhase('checking')
  store.setUpdateError('')

  let result: UpdateCheckResponse | undefined
  let outcome: UpdateCheckOutcome
  try {
    result = (await window.wordapp?.update.check()) as UpdateCheckResponse | undefined
    outcome = normalizeUpdateCheckOutcome(result)
  } catch (err) {
    outcome = 'failed'
    result = { error: (err as Error)?.message || String(err) }
  }

  if (outcome === 'update-available') {
    store.setUpdateAvailable(true, result?.latestVersion || '', result?.downloadUrl, result?.canInstall)
    store.setUpdatePhase(result?.canInstall ? 'downloading' : 'available')
    store.addToast('info', `Update available: v${result?.latestVersion}`)
  } else if (outcome === 'up-to-date') {
    store.setUpdateAvailable(false)
    store.setUpdatePhase('not-available')
    store.addToast('success', `You're running the latest version (v${result?.currentVersion})`)
  } else {
    store.setUpdateAvailable(false)
    store.setUpdateError(result?.error || 'Update check failed')
    store.setUpdatePhase('error')
    store.addToast('error', FAILED_MESSAGE)
  }

  return outcome
}
