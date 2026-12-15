import { asksForOverview, visualKeys } from './sag2/questionScope'
import type { LLMProfile } from '../stores/chat'

export type ReasoningMode = 'fast' | 'auto' | 'deep'
export interface AnswerReasoning {
  mode: ReasoningMode
  question: string
}

export function reasoningLevel({ mode, question }: AnswerReasoning) {
  if (mode !== 'auto') return mode
  const text = question.trim()
  if (asksForOverview(text) || (visualKeys(text).size && /含义|意思|解释|说明|解读|怎么看|如何理解|what does|explain/i.test(text))) return 'standard'
  if (text.length > 100 || /分析|解释原因|比较|对比|为什么|为何|推导|证明|论证|局限|权衡|怎么选|逐步|讲讲|\b(why|compare|derive|prove|analy[sz]e|trade-?offs?)\b/i.test(text)) return 'standard'
  return /翻译|是什么|什么意思|多少|哪[个页里]|谁|定义|简述|概括|列出|查找|\b(what|who|when|where|define|translate|list|how many)\b/i.test(text)
    ? 'fast' : 'standard'
}

/** Only the final answer uses these provider-specific controls. */
export function reasoningParams(profile: LLMProfile, request?: AnswerReasoning): Record<string, unknown> {
  if (!request || profile.provider !== 'openai') return {}
  const level = reasoningLevel(request)
  if (/^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/.test(profile.baseUrl)
    && /^deepseek-(?:v4(?:\.1)?-)?(?:flash|pro)$/.test(profile.model)) {
    return level === 'fast' ? { thinking: { type: 'disabled' } }
      : { thinking: { type: 'enabled' }, reasoning_effort: level === 'deep' ? 'max' : 'high' }
  }
  if (/^https:\/\/api\.openai\.com\/v1\/?$/.test(profile.baseUrl)
    && /^(?:gpt-5(?:\.\d+)?(?:-mini|-nano)?|o3(?:-mini)?|o4-mini)$/.test(profile.model)) {
    return { reasoning_effort: level === 'fast' ? 'low' : level === 'deep' ? 'high' : 'medium' }
  }
  return {}
}
