import type { ProviderDef } from '../../shared/providers'

export interface AgentModelConfig {
  providerId?: string
  endpoint: string
  apiKey: string
  model: string
  fastModel?: string
  smartModel?: string
  modelContextWindow?: number
  modelOutputReserve?: number
  modelTokenizer?: string
}

export interface ProviderSwitchInput {
  config: AgentModelConfig
  currentProviderId: string
  targetProviderId: string
  providers: readonly ProviderDef[]
  /** Models established per provider id (chosen, saved or loaded from config). */
  knownModels: Readonly<Record<string, string | undefined>>
  /** Ollama native API format toggle, which selects the chat path. */
  ollamaNativeFormat: boolean
}

export interface ProviderSwitchPlan {
  config: AgentModelConfig
  /** Model chosen for the target provider; '' when none could be established. */
  model: string
  /** Updated per-provider model memory, including the provider being left. */
  knownModels: Record<string, string>
  modelChanged: boolean
}

export function planProviderSwitch(input: ProviderSwitchInput): ProviderSwitchPlan {
  const { config, currentProviderId, targetProviderId, providers, ollamaNativeFormat } = input
  const knownModels = sanitizeKnownModels(input.knownModels)

  const leavingModel = (config.model || '').trim()
  if (currentProviderId && leavingModel) knownModels[currentProviderId] = leavingModel

  const target = providers.find((provider) => provider.id === targetProviderId)
  const declaredDefault = (target?.defaultModel || '').trim()
  const model = knownModels[targetProviderId] || declaredDefault

  let chatPath = target?.chatPath || '/v1/chat/completions'
  if (target?.ollamaNative) {
    chatPath = ollamaNativeFormat
      ? '/api/chat'
      : target.openaiCompatPath || '/v1/chat/completions'
  }
  chatPath = chatPath.replace('{model}', model || declaredDefault)

  const modelChanged = model !== leavingModel

  return {
    model,
    modelChanged,
    knownModels,
    config: {
      ...config,
      providerId: targetProviderId,
      model,
      endpoint: `${target?.baseUrl ?? ''}${chatPath}`,
      // A context window detected for the old model says nothing about the new one.
      ...(modelChanged
        ? { modelContextWindow: undefined, modelOutputReserve: undefined, modelTokenizer: undefined }
        : {})
    }
  }
}

function sanitizeKnownModels(knownModels: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const sanitized: Record<string, string> = {}
  for (const [providerId, model] of Object.entries(knownModels)) {
    const trimmed = (model || '').trim()
    if (providerId && trimmed) sanitized[providerId] = trimmed
  }
  return sanitized
}
