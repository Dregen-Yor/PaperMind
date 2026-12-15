import { describe, expect, it } from 'vitest'
import { reasoningParams } from '../utils/chatReasoning'
import type { LLMProfile } from '../stores/chat'

const profile: LLMProfile = {
  id: 'test', name: 'test', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com/v1',
  maxTokens: 0, topK: 0, provider: 'openai', temperature: 0.7, apiKey: '', systemPrompt: '',
}

describe('chat reasoning controls', () => {
  it('uses the actual question for automatic effort and always honors manual selection', () => {
    const simple = 'Table 2 的准确率是多少？'
    expect(reasoningParams(profile, { mode: 'auto', question: '3.2.2里面的figure4是什么意思？' }))
      .toMatchObject({ reasoning_effort: 'high' })
    const complex = '准确率是多少？分析为什么有效。'
    expect(reasoningParams(profile, { mode: 'auto', question: simple })).toEqual({ thinking: { type: 'disabled' } })
    expect(reasoningParams(profile, { mode: 'auto', question: complex })).toMatchObject({ reasoning_effort: 'high' })
    expect(reasoningParams(profile, { mode: 'deep', question: simple })).toMatchObject({ reasoning_effort: 'max' })
    expect(reasoningParams(profile, { mode: 'fast', question: complex })).toEqual({ thinking: { type: 'disabled' } })
  })

  it('does not guess capabilities from an unrecognized proxy or unsupported model', () => {
    const request = { mode: 'deep', question: 'compare results' } as const
    expect(reasoningParams({ ...profile, baseUrl: 'https://api.deepseek.com.example.org' }, request)).toEqual({})
    expect(reasoningParams({ ...profile, model: 'other' }, request)).toEqual({})
    expect(reasoningParams({ ...profile, baseUrl: 'https://api.openai.com/v1', model: 'o3' }, request))
      .toEqual({ reasoning_effort: 'high' })
  })
})
