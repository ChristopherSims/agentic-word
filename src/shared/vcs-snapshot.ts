import type { VcsCommit, VcsTag, VcsHooks, VcsGraphNode, VcsStashEntry, VcsBlameLine, VcsBranchProtection, VcsMergeRequest } from './types'

export type VcsSnapshotView = 'history' | 'graph' | 'stash' | 'blame'
export interface VcsHistorySnapshot {
  /** Engine-lifetime token, not a persisted revision or an application receipt. */
  revision: string
  commits: VcsCommit[]
  branches: Array<{ name: string; head: string; current: boolean }>
  currentBranch: string
  tags: VcsTag[]
  hooks: VcsHooks
  protections: VcsBranchProtection[]
  mergeRequests: VcsMergeRequest[]
  graph?: { nodes: VcsGraphNode[]; edges: Array<{ from: string; to: string }> }
  stash?: VcsStashEntry[]
  blame?: VcsBlameLine[]
}
