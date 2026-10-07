/**
 * Zod schemas for validating external JSON data.
 * Replaces unsafe `as Type` casts with runtime validation.
 */
import { z } from 'zod'

// ─── Agent Config ────────────────────────────────────────────

export const AgentConfigSchema = z.object({
  providerId: z.string().optional(),
  endpoint: z.string().url().or(z.literal('')).optional(),
  model: z.string().min(1).optional(),
  fastModel: z.string().optional(),
  smartModel: z.string().optional(),
  modelContextWindow: z.number().int().positive().optional(),
  modelOutputReserve: z.number().int().positive().optional(),
  modelTokenizer: z.string().optional(),
  memoryJsonMirror: z.boolean().optional(),
  apiKey: z.string().optional(),
  providerApiKeys: z.record(z.string(), z.string()).optional(),
  systemPrompt: z.string().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  topP: z.number().min(0).max(1).optional(),
  tools: z.array(z.string()).optional(),
  toolChoice: z.enum(['auto', 'none', 'required']).optional(),
  // Mnesis conversation-context sidecar (memory.md Phase 1) — off by default
  mnesisEnabled: z.boolean().optional(),
  mnesisPythonPath: z.string().optional(),
  // Retention policy for memory evidence (memory.md §11); null = keep forever
  memoryRetention: z.object({
    rejectedDays: z.number().int().positive().nullable(),
    candidateDays: z.number().int().positive().nullable()
  }).optional(),
  // Consolidated consent boundaries (memory.md §11) — partial, merged over defaults
  consent: z.object({
    retainLocalChatHistory: z.boolean().optional(),
    rememberDocumentFacts: z.boolean().optional(),
    automaticMemoryInference: z.boolean().optional(),
    backgroundSummarization: z.boolean().optional(),
    crossDocumentPreferences: z.boolean().optional(),
    shareMemoryWithCollaborators: z.boolean().optional(),
    remoteInference: z.boolean().optional()
  }).optional(),
}).passthrough() // allow future fields without breaking

export type AgentConfig = z.infer<typeof AgentConfigSchema>

// ─── Backup Versions ─────────────────────────────────────────

export const BackupVersionSchema = z.object({
  documentId: z.string().optional(),
  id: z.string(),
  timestamp: z.number(),
  documentTitle: z.string(),
  documentContent: z.string(),
  size: z.number(),
  cloudProvider: z.string().optional(),
  version: z.string(),
  description: z.string().optional(),
})

export type BackupVersion = z.infer<typeof BackupVersionSchema>

// ─── Helper ──────────────────────────────────────────────────

/**
 * Parse JSON string and validate against a Zod schema.
 * Returns null on parse failure or validation failure (with console.error logging).
 */
export function parseConfig<T>(data: string, schema: z.ZodType<T>): T | null {
  try {
    const parsed = JSON.parse(data)
    const result = schema.safeParse(parsed)
    if (result.success) return result.data
    console.error('[Schema] Validation failed:', result.error.issues)
    return null
  } catch {
    console.error('[Schema] JSON parse failed')
    return null
  }
}
