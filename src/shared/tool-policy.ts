import type { AgentPermissionCategory } from './types'

const readOnly = new Set(['document_read', 'document_section', 'document_search', 'scratchpad_read', 'scratchpad_write', 'outline_generate', 'summarize', 'translate', 'search_documents', 'document_planning_context', 'run_action_coverage', 'document_task_resume'])
const categories: Record<string, AgentPermissionCategory> = {
  document_write: 'write', document_prepend: 'write', document_append: 'write',
  document_insert: 'write', document_insert_after_element: 'write', document_insert_multiple_locations: 'write',
  document_replace: 'edit', document_batch_replace: 'edit', document_delete: 'edit',
  document_format: 'edit', document_find_and_format: 'edit', document_create_list: 'edit', edit_tiptap_document: 'edit',
  document_save: 'save',
  storyboard_read: 'storyboard', storyboard_update: 'storyboard', storyboard_replace: 'storyboard',
  vcs_commit: 'vcs', vcs_log: 'vcs', vcs_diff: 'vcs', vcs_branch_create: 'vcs', vcs_branch_switch: 'vcs', vcs_branch_list: 'vcs',
  vcs_revert: 'revert', web_fetch: 'web', web_search: 'web', verify_document_citations: 'web',
  document_task_start: 'write', document_task_acknowledge: 'write',
  archive_word_source: 'vcs',
  restore_word_archive: 'save',
  memory_save: 'memory', memory_recall: 'memory', memory_clear: 'memory'
}

/** Unclassified extension tools must not inherit implicit write authority. */
export function toolPermission(name: string): AgentPermissionCategory | null {
  return readOnly.has(name) ? null : categories[name] ?? 'edit'
}
