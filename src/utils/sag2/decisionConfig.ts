import { validateServiceUrl } from '../serviceSecurity'

export type Sag2DecisionConfig = {
  mode: 'chat' | 'jev'
  baseUrl: string
  model: string
  apiKey: string
  keyProfileId?: string
  custom?: true
}

export const SAG2_DECISION_CONFIG_KEY = 'sag2_decision_config'
export const DEFAULT_SAG2_DECISION_CONFIG: Readonly<Sag2DecisionConfig> = {
  mode: 'chat',
  baseUrl: 'https://openrouter.ai/api/v1',
  model: 'typesafe/jev-1.14',
  apiKey: '',
}

export function isSystemOneLoopback(baseUrl: string): boolean {
  const { hostname } = new URL(baseUrl)
  return hostname === 'localhost' || hostname === '127.0.0.1'
}

export function normalizeSystemOneBaseUrl(value: string): string {
  const input = validateServiceUrl(value.trim())
  const url = new URL(input)
  if (/[?#]/.test(input) || /^https?:\/\/[^/]*@/i.test(input)) {
    throw new Error('JEV API 根地址不能包含查询串、片段或凭据。')
  }
  if (url.hostname === '[::1]') {
    throw new Error('JEV 本机服务地址仅支持 localhost 或 127.0.0.1。')
  }
  let path: string
  try {
    path = decodeURIComponent(url.pathname)
  } catch {
    throw new Error('JEV API 根地址包含无效路径。')
  }
  if (/\/systemone(?:\/|$)/i.test(path)) throw new Error('请输入 JEV API 根地址，省略 /systemone 端点。')
  return url.origin + url.pathname.replace(/\/+$/, '')
}

/** Validate persisted data, including restored configurations whose API Key was cleared. */
export function validateSag2DecisionConfig(value: unknown): Sag2DecisionConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('JEV 决策配置格式无效。')
  }
  const { mode, baseUrl, model, apiKey, keyProfileId, custom } = value as Record<string, unknown>
  if ((mode !== 'chat' && mode !== 'jev') || typeof baseUrl !== 'string'
    || typeof model !== 'string' || !model.trim() || typeof apiKey !== 'string') {
    throw new Error('JEV 决策配置格式无效。')
  }
  const key = apiKey.trim()
  if (!/^[\x21-\x7e]*$/.test(key)) throw new Error('JEV API Key 格式无效。')
  if (custom !== undefined && custom !== true) throw new Error('无效的自定义服务设置。')
  if (keyProfileId !== undefined && (typeof keyProfileId !== 'string' || !keyProfileId.trim() || key || custom)) {
    throw new Error('无效的决策密钥来源。')
  }
  return {
    mode, baseUrl: normalizeSystemOneBaseUrl(baseUrl), model: model.trim(), apiKey: key,
    ...(keyProfileId ? { keyProfileId } : {}),
    ...(custom ? { custom } : {}),
  }
}

export function isSystemOneKeyMissing(config: Sag2DecisionConfig): boolean {
  return config.mode === 'jev' && !config.apiKey && !isSystemOneLoopback(config.baseUrl)
}
