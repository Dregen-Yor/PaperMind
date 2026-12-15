import { DEFAULT_SAG2_DECISION_CONFIG, normalizeSystemOneBaseUrl, type Sag2DecisionConfig } from './decisionConfig'

export const providers = {
  ali: { name: '阿里云百炼', model: 'decision-model', baseUrl: '' },
  ark: { name: '火山引擎方舟', model: 'doubao-seed-2-1-lite-260915', baseUrl: 'https://ark.cn-beijing.volces.com/api/v1' },
  edge: { name: '腾讯云 EdgeOne', model: '@makers/jev', baseUrl: 'https://ai-gateway.edgeone.link/v1' },
  modelink: { name: 'Modelink', model: 'jev-1.14', baseUrl: 'https://api.qnaigc.com/v1' },
  router: { name: 'OpenRouter', model: DEFAULT_SAG2_DECISION_CONFIG.model, baseUrl: DEFAULT_SAG2_DECISION_CONFIG.baseUrl },
  custom: { name: '自定义 System One', model: '', baseUrl: '' },
}
export type Platform = keyof typeof providers
export const platforms = Object.keys(providers) as Platform[]
interface Source { id: string; provider: string; baseUrl: string; apiKey: string }

export function aliBase(id: string) {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(id)
    ? `https://${id.toLowerCase()}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` : ''
}

function normalized(url: string) {
  try { return normalizeSystemOneBaseUrl(url) } catch { return '' }
}

export function platformFor(url: string): Platform {
  const base = normalized(url)
  if (!base) return 'custom'
  if (aliBase(new URL(base).hostname.split('.')[0]) === base) return 'ali'
  return platforms.find(p => providers[p].baseUrl === base) ?? 'custom'
}

export function decisionEndpoint(profile: Source) {
  if (profile.provider !== 'openai' || typeof profile.apiKey !== 'string' || !profile.apiKey.trim()) return ''
  const url = normalized(profile.baseUrl)
  if (url === 'https://ark.cn-beijing.volces.com/api/v3') return providers.ark.baseUrl
  return platformFor(url) === 'custom' ? '' : url
}

export function matchingProfiles<T extends Source>(url: string, profiles: T[]) {
  const base = normalized(url)
  return profiles.filter(p => base && decisionEndpoint(p) === base)
}

export function resolveDecision(config: Sag2DecisionConfig, profiles: Source[]): Sag2DecisionConfig {
  const { keyProfileId, ...rest } = config
  if (!keyProfileId) return rest
  const source = matchingProfiles(config.baseUrl, profiles).find(p => p.id === keyProfileId)
  return { ...rest, apiKey: source?.apiKey.trim() ?? '' }
}
