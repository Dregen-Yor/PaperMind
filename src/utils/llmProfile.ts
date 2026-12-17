import type { LLMProfile } from '../stores/chat'
import { validateServiceUrl } from './serviceSecurity'

// 只检查本机可判定的配置错误，不向服务端发送探测请求。
export function llmProfileError(profile: LLMProfile): string {
  if (!['openai', 'anthropic', 'ollama'].includes(profile.provider)) return '请选择模型服务商'
  if (!profile.model?.trim() || !profile.baseUrl?.trim()) return '请先配置模型名称与 API 地址'
  if (profile.models && !profile.models.includes(profile.model)) return '请先启用所选模型'
  if (profile.provider !== 'ollama') {
    if (!profile.apiKey?.trim()) return '请先为该服务配置 API Key'
    if (/[^\x21-\x7e]/.test(profile.apiKey)) return 'API Key 格式无效，请检查空格或特殊字符'
  }
  try {
    validateServiceUrl(profile.baseUrl)
  } catch (error) {
    return error instanceof Error ? error.message : '模型服务地址无效'
  }
  if (/[?#]/.test(profile.baseUrl)) return 'API 地址不能包含查询参数或片段，请将凭据放入 API Key 字段'
  return ''
}

// 复制后冻结，避免后续切换配置或原地编辑改变请求。
export function snapshotLlmProfile(profile: LLMProfile): Readonly<LLMProfile> {
  const copy = { ...profile }
  if (profile.models) copy.models = [...profile.models]
  if (profile.availableModels) copy.availableModels = [...profile.availableModels]
  return Object.freeze(copy)
}
