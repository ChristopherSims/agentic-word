import React, { useState, useEffect, useRef, type FC } from 'react'
import { Box, Typography, TextField, Button, Slider, Switch, FormControlLabel, List, ListItem, ListItemText, IconButton, Select, MenuItem, FormControl, InputLabel, CircularProgress, Alert, Tooltip, Divider } from '@mui/material'
import ApplyIcon from '@mui/icons-material/Check'
import DeleteIcon from '@mui/icons-material/Delete'
import RefreshIcon from '@mui/icons-material/Refresh'
import SpeedIcon from '@mui/icons-material/Speed'
import { useAppStore } from '../../store/app-store'
import { validateInput } from '../../utils'
import { PermissionsPanel } from '../PermissionsPanel'
import { getBuiltinProviders as getProviders, type ProviderDef, type ModelInfo } from '../../../shared/providers'
import { planProviderSwitch } from '../../utils/provider-model-switch'

interface Preset { id: any; name: any; endpoint: any; apiKey: any; model: any }
type SpecializedModelSlot = 'fast' | 'smart'

const SectionTitle: FC<{ children: React.ReactNode }> = ({ children }) => (
  <Typography variant="caption" sx={{ mt: 2, mb: 0.75, display: 'block', color: 'text.secondary', fontWeight: 600, fontSize: 12 }}>{children}</Typography>
)

export const AgentSettings: FC = () => {
  const {
    agentConfig, ollamaFormat, setAgentConfig, setOllamaFormat, availableTools, agentPresets, setAgentPresets,
    agentMaxToolTurns, agentAutoApplyThreshold, agentTemperature,
    setAgentMaxToolTurns, setAgentAutoApplyThreshold, setAgentTemperature,
    selectedProviderId, setSelectedProviderId,
    availableModels, modelsLoading, modelsError,
    setAvailableModels, setModelsLoading, setModelsError,
    connectionTestResult, connectionTesting,
    setConnectionTestResult, setConnectionTesting,
    manualConfigMode, setManualConfigMode,
    addToast
  } = useAppStore()

  const [localAgentConfig, setLocalAgentConfig] = useState(agentConfig)
  const [newPresetName, setNewPresetName] = useState('')
  const [providers] = useState<ProviderDef[]>(() => getProviders())
  const providerRequest = useRef(0)
  const catalogRequest = useRef(0)
  const overrides = useRef<Record<string, Pick<typeof agentConfig, 'endpoint' | 'fastModel' | 'smartModel'>>>({})
  const providerApiKeysRef = useRef<Record<string, string>>({})
  const providerModelsRef = useRef<Record<string, string>>({})
  const [metadataSource, setMetadataSource] = useState<'provider' | 'live' | 'known' | 'unknown' | null>(null)
  const [manualContextOverride, setManualContextOverride] = useState(false)
  const manualContextOverrideRef = useRef(false)

  const currentProvider = providers.find(p => p.id === selectedProviderId) || providers[0]

  /**
   * Resolve a model's context window from provider metadata (budget §8.4) and
   * merge it into the agent config. Best-effort: unknown models keep the name
   * heuristic and an empty field. A manual override always wins.
   */
  const resolveModelMetadata = async (
    providerId: string,
    baseUrl: string,
    apiKey: string,
    model: string
  ): Promise<Partial<typeof agentConfig>> => {
    if (manualContextOverrideRef.current) {
      setMetadataSource(null)
      return {}
    }
    if (!model) return {}
    try {
      const meta = await window.wordapp?.agent.getModelMetadata?.(providerId, baseUrl, apiKey, model)
      setMetadataSource(meta?.source ?? null)
      if (meta?.contextWindow) {
        return { modelContextWindow: meta.contextWindow, modelOutputReserve: meta.outputReserve, modelTokenizer: meta.tokenizer }
      }
    } catch (err) {
      console.warn('[AgentSettings] Failed to resolve model metadata:', err)
    }
    return {}
  }

  useEffect(() => {
    setLocalAgentConfig(agentConfig)
  }, [agentConfig])

  useEffect(() => {
    const request = providerRequest.current
    window.wordapp?.agent.getConfig?.().then(async (config: any) => {
      if (request !== providerRequest.current) return
      if (config && (config.endpoint || config.apiKey || config.model)) {
        const activeProviderId = config.providerId || selectedProviderId
        if (activeProviderId && config.apiKey) providerApiKeysRef.current[activeProviderId] = config.apiKey
        if (config.providerId) setSelectedProviderId(config.providerId)
        setLocalAgentConfig({ ...config, providerId: activeProviderId })
        if (config.model) {
          providerModelsRef.current[activeProviderId] = config.model
        }
        // A persisted config may predate window detection: resolve it once.
        if (config.model && config.modelContextWindow === undefined && !manualContextOverrideRef.current) {
          const provider = providers.find(p => p.id === activeProviderId) || providers[0]
          if (provider) {
            const meta = await resolveModelMetadata(activeProviderId, provider.baseUrl, config.apiKey || '', config.model)
            if (request !== providerRequest.current || manualContextOverrideRef.current) return
            setLocalAgentConfig(prev => prev.model !== config.model ? prev : ({
              ...prev,
              modelContextWindow: meta.modelContextWindow,
              modelOutputReserve: meta.modelOutputReserve,
              modelTokenizer: meta.modelTokenizer
            }))
          }
        }
      }
    }).catch((err: any) => console.warn('[AgentSettings] Failed to load config:', err))
    if (agentPresets.length === 0) {
      window.wordapp?.agent.getPresets().then((p) => { if (p && p.length > 0) setAgentPresets(p as Preset[]) }).catch((err) => addToast('warning', `Failed to load agent presets: ${(err as Error).message}`))
    }
  }, [])

  const getProviderApiKey = async (providerId: string): Promise<string> => {
    if (providerApiKeysRef.current[providerId] !== undefined) {
      return providerApiKeysRef.current[providerId]
    }
    try {
      const apiKey = await window.wordapp?.agent.getProviderApiKey?.(providerId)
      providerApiKeysRef.current[providerId] ??= apiKey || ''
      return providerApiKeysRef.current[providerId]
    } catch (err) {
      console.warn(`[AgentSettings] Failed to load API key for provider ${providerId}:`, err)
      providerApiKeysRef.current[providerId] = ''
      return ''
    }
  }

  const fetchModels = async (providerId = selectedProviderId, apiKey = localAgentConfig.apiKey) => {
    const provider = providers.find(p => p.id === providerId)
    if (!provider) return
    const request = ++catalogRequest.current
    setModelsLoading(true)
    setModelsError(null)
    try {
      const result = await window.wordapp.agent.fetchModels(providerId, provider.baseUrl, apiKey)
      if (request !== catalogRequest.current) return
      setModelsError(result.error || null)
      setAvailableModels(result.error ? [] : result.models || [])
    } catch (err) {
      if (request !== catalogRequest.current) return
      setModelsError((err as Error).message || 'Failed to fetch models')
      setAvailableModels([])
    } finally {
      if (request === catalogRequest.current) setModelsLoading(false)
    }
  }

  const handleProviderChange = async (providerId: string) => {
    const request = ++providerRequest.current
    catalogRequest.current++
    setModelsLoading(false)
    setConnectionTestResult(null)
    const { endpoint, fastModel, smartModel } = localAgentConfig
    overrides.current[selectedProviderId] = { endpoint, fastModel, smartModel }
    const remembered = overrides.current[providerId]
    providerApiKeysRef.current[selectedProviderId] = localAgentConfig.apiKey || ''
    const plan = planProviderSwitch({
      config: localAgentConfig,
      currentProviderId: selectedProviderId,
      targetProviderId: providerId,
      providers,
      knownModels: providerModelsRef.current,
      ollamaNativeFormat: ollamaFormat
    })
    providerModelsRef.current = plan.knownModels
    setSelectedProviderId(providerId)

    const nextConfig = {
      ...plan.config,
      fastModel: remembered?.fastModel,
      smartModel: remembered?.smartModel,
      endpoint: providerId === 'custom' && remembered ? remembered.endpoint : plan.config.endpoint,
      apiKey: ''
    }
    setLocalAgentConfig(nextConfig)
    manualContextOverrideRef.current = false
    setManualContextOverride(false)
    setMetadataSource(null)
    const restoredApiKey = await getProviderApiKey(providerId)
    if (request !== providerRequest.current) return
    setLocalAgentConfig(prev => ({ ...prev, apiKey: restoredApiKey }))
    if (!manualConfigMode) void fetchModels(providerId, restoredApiKey)

    const provider = providers.find(p => p.id === providerId)
    if (provider && plan.model) {
      const meta = await resolveModelMetadata(providerId, provider.baseUrl, restoredApiKey, plan.model)
      if (request !== providerRequest.current || manualContextOverrideRef.current) return
      setLocalAgentConfig(prev => prev.model === plan.model ? { ...prev, ...meta } : prev)
    }
  }

  const handleTestConnection = async () => {
    if (!currentProvider) return
    setConnectionTesting(true)
    setConnectionTestResult(null)
    try {
      const result = await window.wordapp?.agent.testConnection(
        selectedProviderId,
        currentProvider.baseUrl,
        localAgentConfig.apiKey
      )
      setConnectionTestResult(result)
      if (result?.success) {
        addToast('success', 'Connection successful!')
      } else {
        addToast('error', result?.error || 'Connection failed')
      }
    } catch (err: any) {
      setConnectionTestResult({ success: false, error: err.message })
      addToast('error', err.message)
    } finally {
      setConnectionTesting(false)
    }
  }

  const handleModelChange = async (modelId: string) => {
    manualContextOverrideRef.current = false
    setManualContextOverride(false)

    if (modelId) providerModelsRef.current[selectedProviderId] = modelId
    const provider = providers.find(p => p.id === selectedProviderId)
    let newConfig = { ...localAgentConfig, model: modelId }
    // If provider uses {model} placeholder in chatPath, rebuild endpoint
    if (provider && provider.chatPath && provider.chatPath.includes('{model}')) {
      const chatPath = provider.chatPath.replace('{model}', modelId)
      newConfig = { ...newConfig, endpoint: provider.baseUrl + chatPath }
    }
    newConfig = { ...newConfig, modelContextWindow: undefined, modelOutputReserve: undefined, modelTokenizer: undefined }
    setLocalAgentConfig(newConfig)
    const request = providerRequest.current
    if (!provider) return
    const meta = await resolveModelMetadata(selectedProviderId, provider.baseUrl, newConfig.apiKey || '', modelId)
    if (request !== providerRequest.current || manualContextOverrideRef.current) return
    setLocalAgentConfig(prev => prev.model === modelId ? { ...prev, ...meta } : prev)
  }

  const handleAgentSave = async () => {
    const request = providerRequest.current
    let configToSave = { ...localAgentConfig, providerId: selectedProviderId }
    if (configToSave.model && configToSave.modelContextWindow === undefined && currentProvider) {
      const meta = await resolveModelMetadata(selectedProviderId, currentProvider.baseUrl, configToSave.apiKey || '', configToSave.model)
      if (request !== providerRequest.current) return
      configToSave = { ...configToSave, ...meta }
    }
    providerApiKeysRef.current[selectedProviderId] = configToSave.apiKey || ''
    if (configToSave.model) providerModelsRef.current[selectedProviderId] = configToSave.model
    setLocalAgentConfig(configToSave)
    setAgentConfig(configToSave)
    await window.wordapp?.agent.configure(configToSave)
    addToast('success', 'Agent configuration saved!')
  }

  const handleSavePreset = async () => {
    if (!validateInput(newPresetName)) return
    await window.wordapp?.agent.addPreset({ name: newPresetName, endpoint: localAgentConfig.endpoint, apiKey: localAgentConfig.apiKey, model: localAgentConfig.model })
    const p = await window.wordapp?.agent.getPresets(); if (p) setAgentPresets(p as Preset[]); setNewPresetName('')
  }

  const handleApplyPreset = async (id: any) => {
    const config = await window.wordapp?.agent.applyPreset(id)
    if (config) {
      const c = config as any
      if (c.model && c.providerId) providerModelsRef.current[c.providerId] = c.model
      setLocalAgentConfig(c)
      setAgentConfig(c)
    }
  }

  const handleDeletePreset = async (id: any) => {
    await window.wordapp?.agent.deletePreset(id)
    const p = await window.wordapp?.agent.getPresets(); if (p) setAgentPresets(p as Preset[])
  }

  const renderSpecializedModelSelect = (
    slot: SpecializedModelSlot,
    label: string,
    value: string,
    models: ModelInfo[],
    loading: boolean,
    error: string | null
  ) => {
    const hasCurrentValue = Boolean(value && models.some((m) => m.id === value))
    const configKey = slot === 'fast' ? 'fastModel' : 'smartModel'

    return (
      <>
        <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
          <FormControl fullWidth size="small">
            <InputLabel>{label}</InputLabel>
            <Select
              value={value}
              onChange={(e) => setLocalAgentConfig({ ...localAgentConfig, [configKey]: e.target.value || undefined })}
              label={label}
              disabled={loading || (models.length === 0 && !value)}
            >
              <MenuItem value=""><em>Use main model</em></MenuItem>
              {value && !hasCurrentValue && (
                <MenuItem value={value}>
                  <Box sx={{ display: 'flex', flexDirection: 'column' }}>
                    <Typography variant="body2">{value}</Typography>
                    <Typography variant="caption" color="text.secondary">Current value</Typography>
                  </Box>
                </MenuItem>
              )}
              {models.map((m) => (
                <MenuItem key={`${slot}-${m.id}`} value={m.id}>
                  <Box sx={{ display: 'flex', flexDirection: 'column' }}>
                    <Typography variant="body2">{m.name}</Typography>
                  </Box>
                </MenuItem>
              ))}
            </Select>
          </FormControl>
          <Tooltip title={`Refresh ${slot} models`}>
            <IconButton onClick={() => void fetchModels()} disabled={loading} size="small" sx={{ mt: 0.5 }}>
              {loading ? <CircularProgress size={20} /> : <RefreshIcon fontSize="small" />}
            </IconButton>
          </Tooltip>
        </Box>
        {error && <Alert severity="warning" sx={{ mb: 1, py: 0.5 }}>{error}</Alert>}
      </>
    )
  }

  return (
    <>
      <SectionTitle>Provider</SectionTitle>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <FormControl fullWidth size="small">
          <InputLabel>Provider</InputLabel>
          <Select value={selectedProviderId} onChange={(e) => handleProviderChange(e.target.value)} label="Provider">
            {providers.map((p) => (
              <MenuItem key={p.id} value={p.id}>
                <Box sx={{ display: 'flex', flexDirection: 'column' }}>
                  <Typography variant="body2">{p.name}</Typography>
                  <Typography variant="caption" color="text.secondary">{p.description}</Typography>
                </Box>
              </MenuItem>
            ))}
          </Select>
        </FormControl>
        <Tooltip title="Test Connection">
          <IconButton onClick={handleTestConnection} disabled={connectionTesting} size="small" sx={{ mt: 0.5 }}>
            {connectionTesting ? <CircularProgress size={20} /> : <SpeedIcon fontSize="small" />}
          </IconButton>
        </Tooltip>
      </Box>

      {connectionTestResult && (
        <Alert severity={connectionTestResult.success ? 'success' : 'error'} sx={{ mb: 1, py: 0.5 }} onClose={() => setConnectionTestResult(null)}>
          {connectionTestResult.success ? connectionTestResult.message : connectionTestResult.error}
        </Alert>
      )}

      <FormControlLabel
        control={<Switch checked={manualConfigMode} onChange={(e) => setManualConfigMode(e.target.checked)} size="small" />}
        label={<Typography variant="caption">Manual configuration mode (bypass model browser)</Typography>}
        sx={{ mb: 1 }}
      />

      {!manualConfigMode && (
        <>
          <SectionTitle>Model</SectionTitle>
          <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
            <FormControl fullWidth size="small">
              <InputLabel>Model</InputLabel>
              <Select
                value={localAgentConfig.model}
                onChange={(e) => handleModelChange(e.target.value)}
                label="Model"
                disabled={modelsLoading || availableModels.length === 0}
              >
                {localAgentConfig.model && !availableModels.some(m => m.id === localAgentConfig.model) && (
                  <MenuItem value={localAgentConfig.model}>{localAgentConfig.model}</MenuItem>
                )}
                {availableModels.map((m) => (
                  <MenuItem key={m.id} value={m.id}>
                    <Box sx={{ display: 'flex', flexDirection: 'column' }}>
                      <Typography variant="body2">{m.name}</Typography>
                    </Box>
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
            <Tooltip title="Refresh models">
              <IconButton onClick={() => { void fetchModels() }} disabled={modelsLoading} size="small" sx={{ mt: 0.5 }}>
                {modelsLoading ? <CircularProgress size={20} /> : <RefreshIcon fontSize="small" />}
              </IconButton>
            </Tooltip>
          </Box>
          {modelsError && <Alert severity="warning" sx={{ mb: 1, py: 0.5 }}>{modelsError}</Alert>}
          {availableModels.length === 0 && !modelsLoading && !modelsError && (
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>
              No models found. Click refresh or switch to manual mode.
            </Typography>
          )}
        </>
      )}

      {manualConfigMode && (
        <>
          <SectionTitle>Manual Configuration</SectionTitle>
          <TextField fullWidth size="small" label="Endpoint" value={localAgentConfig.endpoint} onChange={(e) => setLocalAgentConfig({ ...localAgentConfig, endpoint: e.target.value })} placeholder="http://localhost:11434/v1/chat/completions" sx={{ mb: 1 }} />
          <TextField fullWidth size="small" label="Model" value={localAgentConfig.model} onChange={(e) => {
            const model = e.target.value
            const path = currentProvider.chatPath
            const endpoint = path?.includes('{model}') && localAgentConfig.endpoint === currentProvider.baseUrl + path.replace('{model}', localAgentConfig.model)
              ? currentProvider.baseUrl + path.replace('{model}', model) : localAgentConfig.endpoint
            setLocalAgentConfig({ ...localAgentConfig, endpoint, model })
          }} placeholder="hermes3, gpt-4, llama3" sx={{ mb: 1 }} />
        </>
      )}

      <TextField fullWidth size="small" label="API Key" type="password" value={localAgentConfig.apiKey || ''} onChange={(e) => {
        providerApiKeysRef.current[selectedProviderId] = e.target.value
        setLocalAgentConfig({ ...localAgentConfig, providerId: selectedProviderId, apiKey: e.target.value })
      }} placeholder="Leave empty for local models" sx={{ mb: 1 }} />
      <TextField
        fullWidth
        size="small"
        type="number"
        label="Model context window (tokens)"
        value={localAgentConfig.modelContextWindow ?? ''}
        disabled={!manualContextOverride}
        onChange={(e) => {
          const v = parseInt(e.target.value, 10)
          setLocalAgentConfig({ ...localAgentConfig, modelContextWindow: Number.isFinite(v) && v > 0 ? v : undefined })
        }}
        placeholder="Auto-detected from provider"
        helperText={
          manualContextOverride
            ? 'Manual override in effect.'
            : metadataSource
              ? `Auto-detected (source: ${metadataSource}).`
              : 'Auto-detected from the model when available.'
        }
        sx={{ mb: 1 }}
        slotProps={{ htmlInput: { min: 1 } }}
      />
      <FormControlLabel
        control={<Switch
          checked={manualContextOverride}
          onChange={(e) => {
            const on = e.target.checked
            manualContextOverrideRef.current = on
            setManualContextOverride(on)
            if (!on && currentProvider && localAgentConfig.model) {
              void resolveModelMetadata(selectedProviderId, currentProvider.baseUrl, localAgentConfig.apiKey || '', localAgentConfig.model).then(meta => {
                setLocalAgentConfig(prev => ({
                  ...prev,
                  modelContextWindow: meta.modelContextWindow,
                  modelOutputReserve: meta.modelOutputReserve,
                  modelTokenizer: meta.modelTokenizer
                }))
              })
            }
          }}
          size="small"
        />}
        label={<Typography variant="caption">Manual context-length override (backup)</Typography>}
        sx={{ mb: 1 }}
      />
      <FormControlLabel control={<Switch checked={ollamaFormat} onChange={(e) => setOllamaFormat(e.target.checked)} size="small" />} label={<Typography variant="caption">Ollama native API format</Typography>} sx={{ mb: 1 }} />

      <SectionTitle>Specialized Models</SectionTitle>
      {!manualConfigMode ? (
        <>
          {renderSpecializedModelSelect('fast', 'Fast Model (grammar/suggestions)', localAgentConfig.fastModel || '', availableModels, modelsLoading, modelsError)}
          {renderSpecializedModelSelect('smart', 'Smart Model (chat/writing)', localAgentConfig.smartModel || '', availableModels, modelsLoading, modelsError)}
        </>
      ) : (
        <>
          <TextField fullWidth size="small" label="Fast Model (grammar/suggestions)" value={localAgentConfig.fastModel || ''} onChange={(e) => setLocalAgentConfig({ ...localAgentConfig, fastModel: e.target.value || undefined })} placeholder="e.g. qwen3:3b" sx={{ mb: 1 }} />
          <TextField fullWidth size="small" label="Smart Model (chat/writing)" value={localAgentConfig.smartModel || ''} onChange={(e) => setLocalAgentConfig({ ...localAgentConfig, smartModel: e.target.value || undefined })} placeholder="e.g. qwen3.5:27b" sx={{ mb: 1 }} />
        </>
      )}

      <Button fullWidth variant="contained" size="small" onClick={handleAgentSave}>Save Agent Config</Button>

      <Divider sx={{ my: 1 }} />

      <SectionTitle>Presets</SectionTitle>
      <Box sx={{ display: 'flex', gap: 0.5, mb: 1 }}>
        <TextField size="small" value={newPresetName} onChange={(e) => setNewPresetName(e.target.value)} placeholder="Preset name..." onKeyDown={(e) => { if (e.key === 'Enter') handleSavePreset() }} sx={{ flex: 1 }} />
        <Button size="small" variant="outlined" onClick={handleSavePreset}>Save</Button>
      </Box>
      <List dense>{agentPresets.map((p) => (
        <ListItem key={p.id} secondaryAction={<Box sx={{ display: 'flex', gap: 0.25 }}><IconButton size="small" onClick={() => handleApplyPreset(p.id)}><ApplyIcon sx={{ fontSize: 14 }} /></IconButton><IconButton size="small" onClick={() => handleDeletePreset(p.id)}><DeleteIcon sx={{ fontSize: 14 }} /></IconButton></Box>}>
          <ListItemText primary={p.name} secondary={p.model} slotProps={{ primary: { sx: { fontSize: 12 } }, secondary: { sx: { fontSize: 12 } } }} />
        </ListItem>
      ))}</List>

      <SectionTitle>Tool Chain Turns</SectionTitle>
      <TextField type="number" size="small" fullWidth value={agentMaxToolTurns} onChange={(e) => { const v = parseInt(e.target.value) || 1; setAgentMaxToolTurns(Math.min(Math.max(v, 1), 99)) }} sx={{ mb: 1 }} slotProps={{ htmlInput: { min: 1, max: 99, defaultValue: 10 } }} />

      <SectionTitle>Auto-Apply Threshold</SectionTitle>
      <TextField type="number" size="small" fullWidth value={agentAutoApplyThreshold} onChange={(e) => { const v = parseInt(e.target.value) || 0; setAgentAutoApplyThreshold(Math.min(Math.max(v, 0), 100)) }} helperText="(0 = always require review, 100 = never review; in between, smaller edits auto-apply — roughly 20 chars of change per point)" sx={{ mb: 1 }} slotProps={{ htmlInput: { min: 0, max: 100, step: 1 } }} />

      <SectionTitle>Temperature</SectionTitle>
      <TextField type="number" size="small" fullWidth value={agentTemperature} onChange={(e) => { const v = parseFloat(e.target.value) || 0.01; setAgentTemperature(Math.min(Math.max(v, 0.01), 1)) }} sx={{ mb: 1 }} slotProps={{ htmlInput: { min: 0.01, max: 1, step: 0.01 } }} />

      <SectionTitle>Tools ({availableTools.length})</SectionTitle>
      <Box sx={{ fontSize: 12, color: 'text.secondary', maxHeight: 100, overflow: 'auto', bgcolor: 'action.hover', p: 1, borderRadius: 0.75 }}>
        {availableTools.map((t) => <div key={t.name}><Typography component="span" color="primary" sx={{ fontWeight: 600 }}>{t.name}</Typography> — {t.description}</div>)}
      </Box>

      <PermissionsPanel />
    </>
  )
}
