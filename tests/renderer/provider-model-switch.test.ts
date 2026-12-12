import { describe, expect, it } from 'vitest'
import type { ProviderDef } from '../../src/shared/providers'
import { planProviderSwitch, type AgentModelConfig } from '../../src/renderer/utils/provider-model-switch'

const provider = (overrides: Partial<ProviderDef> & Pick<ProviderDef, 'id'>): ProviderDef => ({
  name: overrides.id,
  baseUrl: `https://${overrides.id}.example`,
  modelsUrl: '/v1/models',
  chatPath: '/v1/chat/completions',
  authType: 'bearer',
  isLocal: false,
  defaultModel: null,
  ...overrides
})

const providers: ProviderDef[] = [
  provider({ id: 'ollama-local', baseUrl: 'http://localhost:11434', chatPath: '/api/chat', openaiCompatPath: '/v1/chat/completions', authType: 'none', isLocal: true, ollamaNative: true }),
  provider({ id: 'openai', baseUrl: 'https://api.openai.com', defaultModel: 'gpt-4o-mini' }),
  provider({ id: 'anthropic', baseUrl: 'https://api.anthropic.com', chatPath: '/v1/messages', authType: 'api-key-header', defaultModel: 'claude-sonnet-4-20250514' }),
  provider({ id: 'groq', baseUrl: 'https://api.groq.com/openai', defaultModel: 'llama-3.3-70b-versatile' }),
  provider({ id: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', chatPath: '/v1beta/models/{model}:generateContent', defaultModel: 'gemini-2.5-flash' }),
  provider({ id: 'custom', baseUrl: '', modelsUrl: null, defaultModel: null })
]

const config = (overrides: Partial<AgentModelConfig> = {}): AgentModelConfig => ({
  providerId: 'ollama-local',
  endpoint: 'http://localhost:11434/api/chat',
  apiKey: '',
  model: 'hermes3',
  ...overrides
})

const switchFrom = (
  current: AgentModelConfig,
  target: string,
  knownModels: Record<string, string> = {},
  options: { ollamaNativeFormat?: boolean } = {}
) =>
  planProviderSwitch({
    config: current,
    currentProviderId: current.providerId || 'ollama-local',
    targetProviderId: target,
    providers,
    knownModels,
    ollamaNativeFormat: options.ollamaNativeFormat ?? false
  })

describe('provider switch model selection', () => {
  it('does not carry an Ollama model id onto an incompatible provider', () => {
    const plan = switchFrom(config(), 'anthropic')
    expect(plan.model).toBe('claude-sonnet-4-20250514')
    expect(plan.modelChanged).toBe(true)
    expect(plan.config.model).toBe('claude-sonnet-4-20250514')
    expect(plan.config.endpoint).toBe('https://api.anthropic.com/v1/messages')
    expect(plan.config.providerId).toBe('anthropic')
  })

  it('restores the model used on the provider that is switched back to, without saving', () => {
    const away = switchFrom(config({ providerId: 'openai', model: 'gpt-4o' }), 'anthropic')
    expect(away.model).toBe('claude-sonnet-4-20250514')
    const back = planProviderSwitch({
      config: { ...away.config, apiKey: '' },
      currentProviderId: 'anthropic',
      targetProviderId: 'openai',
      providers,
      knownModels: away.knownModels,
      ollamaNativeFormat: false
    })
    expect(back.model).toBe('gpt-4o')
    expect(back.config.endpoint).toBe('https://api.openai.com/v1/chat/completions')
    expect(back.knownModels).toEqual({ openai: 'gpt-4o', anthropic: 'claude-sonnet-4-20250514' })
  })

  it('prefers the provider default when no model was established for it', () => {
    const plan = switchFrom(config({ model: 'claude-opus-4-20250514', providerId: 'anthropic' }), 'groq')
    expect(plan.model).toBe('llama-3.3-70b-versatile')
  })

  it('fills the Gemini endpoint placeholder with the resolved model', () => {
    const plan = switchFrom(config({ model: 'gemini-2.5-pro', providerId: 'gemini' }), 'gemini', { gemini: 'gemini-2.5-pro' })
    expect(plan.config.endpoint).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent')
  })

  it('clears an unknown model and the stale context window instead of reusing them', () => {
    const plan = switchFrom(
      config({ model: 'hermes3', providerId: 'ollama-local', modelContextWindow: 32768, modelOutputReserve: 4096, modelTokenizer: 'llama' }),
      'openrouter'
    )
    expect(providers.some(p => p.id === 'openrouter')).toBe(false)
    expect(plan.model).toBe('')
    expect(plan.config.model).toBe('')
    expect(plan.config.modelContextWindow).toBeUndefined()
    expect(plan.config.modelOutputReserve).toBeUndefined()
    expect(plan.config.modelTokenizer).toBeUndefined()
    expect(plan.config.endpoint).toBe('/v1/chat/completions')
  })

  it('preserves manually typed models only for the provider where they were entered', () => {
    const manual = switchFrom(config({ model: 'my-finetune:latest' }), 'ollama-local')
    expect(manual.model).toBe('my-finetune:latest')
    expect(manual.modelChanged).toBe(false)

    const custom = switchFrom(config({ model: 'local-mixtral' }), 'custom', {})
    expect(custom.model).toBe('')
    expect(custom.config.endpoint).toBe('/v1/chat/completions')
    const away = switchFrom(config({ providerId: 'custom', model: 'my-tuned-model' }), 'openai')
    expect(switchFrom(away.config, 'custom', away.knownModels).model).toBe('my-tuned-model')
  })

  it('selects the Ollama chat path according to the native-format toggle', () => {
    const native = switchFrom(config({ model: 'gpt-4o-mini', providerId: 'openai' }), 'ollama-local', { 'ollama-local': 'qwen3:8b' }, { ollamaNativeFormat: true })
    expect(native.model).toBe('qwen3:8b')
    expect(native.config.endpoint).toBe('http://localhost:11434/api/chat')
    const compat = switchFrom(config({ model: 'gpt-4o-mini', providerId: 'openai' }), 'ollama-local', { 'ollama-local': 'qwen3:8b' }, { ollamaNativeFormat: false })
    expect(compat.config.endpoint).toBe('http://localhost:11434/v1/chat/completions')
  })

  it('keeps the resolved context window when the provider switch keeps the same model', () => {
    const plan = switchFrom(config({ model: 'shared-model', providerId: 'custom', modelContextWindow: 8192 }), 'custom', { custom: 'shared-model' })
    expect(plan.model).toBe('shared-model')
    expect(plan.modelChanged).toBe(false)
    expect(plan.config.modelContextWindow).toBe(8192)
  })
})
