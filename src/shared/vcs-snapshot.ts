import type { VcsCommit, VcsTag, VcsHooks, VcsGraphNode, VcsStashEntry, VcsBlameLine, VcsBranchProtection, VcsMergeRequest } from './types'
import type { VcsApplicationSnapshot } from './vcs-application'

export type VcsSnapshotView = 'history' | 'graph' | 'stash' | 'blame'
export interface VcsHistorySnapshot {
  commits: Array<Omit<VcsCommit, 'content'>>
  revision: string
  branches: Array<{ name: string; head: string; current: boolean }>
  currentBranch: string
  tags: VcsTag[]
  hooks: VcsHooks
  protections: VcsBranchProtection[]
  mergeRequests: VcsMergeRequest[]
  applications: VcsApplicationSnapshot
  graph?: { nodes: VcsGraphNode[]; edges: Array<{ from: string; to: string }> }
  stash?: VcsStashEntry[]
  blame?: VcsBlameLine[]
}
