import { providers } from './decisionProviders'
import { readBoundedJson, ServiceResponseSizeError } from '../serviceSecurity'
import { isSystemOneKeyMissing, validateSag2DecisionConfig, type Sag2DecisionConfig } from './decisionConfig'

const JEV_TIMEOUT = 30_000
export const MAX_JEV_REQUEST_BYTES = 48 * 1024
const MAX_RESPONSE_BYTES = 64 * 1024

export type JevFetch = (url: string, options: RequestInit) => Promise<Response>
export interface JevNoulQuestion {
  type: 'noul'
  instructions: string
  criteria: { true: string; false: string }
}

export interface JevChoiceQuestion {
  type: 'choice'
  instructions: string
  criteria: Record<string, string>
}

export type JevQuestion = JevNoulQuestion | JevChoiceQuestion

export interface JevChoiceAnswer {
  choice: string
  probabilities: Record<string, number>
  confidence?: number
}

export type JevResult = ({
  scores: [string, number][]
  choices?: [string, JevChoiceAnswer][]
} | { error: string }) & {
  proxyPolicy?: 'direct' | 'proxy' | 'mixed'
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function probability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}

function parseChoice(answer: Record<string, unknown>, question: JevChoiceQuestion): JevChoiceAnswer | undefined {
  const { choice, confidence } = answer
  const values = object(answer.probabilities)
  const keys = Object.keys(question.criteria)
  if (typeof choice !== 'string' || !Object.hasOwn(question.criteria, choice)
    || !values || Object.keys(values).length !== keys.length
    || (confidence !== undefined && !probability(confidence))) return

  const entries: [string, number][] = []
  let sum = 0
  for (const key of keys) {
    const value = values[key]
    if (!Object.hasOwn(values, key) || !probability(value)) return
    entries.push([key, value])
    sum += value
  }
  if (Math.abs(sum - 1) > 1e-3) return
  return {
    choice,
    probabilities: Object.fromEntries(entries),
    ...(confidence !== undefined ? { confidence } : {}),
  }
}

function parseAnswers(value: unknown, questions: Record<string, JevQuestion>): JevResult {
  const answers = object(object(value)?.answers)
  const scores: [string, number][] = []
  const choices: [string, JevChoiceAnswer][] = []
  const invalid = { error: 'JEV 响应协议错误。' }
  for (const [key, question] of Object.entries(questions)) {
    const answer = answers && Object.hasOwn(answers, key) ? object(answers[key]) : undefined
    if (!answer || answer.type !== question.type) return invalid
    if (question.type === 'noul') {
      if (!probability(answer.noul)) return invalid
      scores.push([key, answer.noul])
    } else {
      const choice = parseChoice(answer, question)
      if (!choice) return invalid
      choices.push([key, choice])
    }
  }
  return choices.length ? { scores, choices } : { scores }
}

// Only return fixed categories. Upstream messages can contain credentials or paper text.
async function forbidden(response: Response, signal: AbortSignal): Promise<string> {
  if (response.headers.get('content-type')?.includes('text/html')) {
    void response.body?.cancel().catch(() => {})
    return '访问被拒绝，收到网页响应，请检查网关或代理'
  }
  try {
    const data = await readBoundedJson(response, MAX_RESPONSE_BYTES, signal)
    const message = object(object(data)?.error)?.message
    if (typeof message === 'string') {
      if (/region|country|geograph|location is not supported|地区|区域/i.test(message)) return '服务拒绝当前地区的访问，请核对服务可用区域'
      if (/guardrail|policy|allowlist|blocked by|策略/i.test(message)) return '服务策略拒绝请求，请检查账户或密钥限制'
      if (/budget|credit|quota|额度/i.test(message)) return '服务拒绝请求，请检查密钥预算或账户额度'
    }
  } catch { /* An unreadable error body must not hide the HTTP status. */ }
  return '访问被拒绝，请核对模型权限、密钥限制和网络出口'
}

async function statusError(response: Response, signal: AbortSignal): Promise<JevResult> {
  const status = response.status
  let summary = '请求失败'
  if (status !== 403) void response.body?.cancel().catch(() => {})
  if (status >= 300 && status < 400) summary = '拒绝服务重定向'
  else if (status === 401) summary = '认证失败，请检查 API Key'
  else if (status === 403) summary = await forbidden(response, signal)
  else if (status === 407) summary = '代理需要认证，请检查系统代理设置'
  else if (status === 402) summary = '账户额度不足'
  else if (status === 404) summary = '模型或端点不存在，请核对 System One 服务地址和模型名称'
  else if (status === 429) summary = '请求被限流，请稍后重试'
  else if (status === 408 || status === 504) summary = '请求超时，请检查网络后重试'
  else if (status >= 500) summary = '上游服务异常'
  return { error: `JEV ${summary}（HTTP ${status}）。` }
}

function networkError(error: unknown): JevResult {
  const message = error instanceof Error ? error.message : ''
  if (/ERR_(PROXY|TUNNEL|NO_SUPPORTED_PROXIES)/.test(message)) return { error: 'JEV 代理连接失败，请检查系统代理。' }
  if (/ERR_NAME_NOT_RESOLVED|ENOTFOUND/.test(message)) return { error: 'JEV 无法解析服务域名，请检查地址和 DNS。' }
  if (/ERR_(CERT|SSL|TLS)/.test(message)) return { error: 'JEV 安全连接失败，请检查服务证书和系统时间。' }
  if (/ERR_INTERNET_DISCONNECTED/.test(message)) return { error: 'JEV 网络已断开。' }
  if (/ERR_CONNECTION_REFUSED/.test(message)) return { error: 'JEV 连接被拒绝，请检查服务地址和端口。' }
  return { error: 'JEV 网络请求失败，请检查服务地址、网络和系统代理。' }
}

function parseQuestions(body: string, model: string): Record<string, JevQuestion> | undefined {
  const input = JSON.parse(body)
  const questions = object(input?.questions)
  if (input?.model !== model || !object(input.state) || !questions || !Object.keys(questions).length) return
  for (const [key, raw] of Object.entries(questions)) {
    const question = object(raw)
    const criteria = object(question?.criteria)
    if (!/^(probe|sufficient|audit|p_\d+)$/.test(key)
      || (question?.type !== 'noul' && question?.type !== 'choice')
      || typeof question.instructions !== 'string' || !question.instructions.trim()
      || !criteria || !Object.keys(criteria).length
      || Object.entries(criteria).some(([name, text]) => !name.trim() || typeof text !== 'string' || !text.trim())
      || (question.type === 'noul' && (!Object.hasOwn(criteria, 'true') || !Object.hasOwn(criteria, 'false')))) return
  }
  return questions as Record<string, JevQuestion>
}

export async function requestJev(config: Sag2DecisionConfig, body: string, signal: AbortSignal, send: JevFetch): Promise<JevResult> {
  let normalized: Sag2DecisionConfig
  let questions: Record<string, JevQuestion>
  try {
    normalized = validateSag2DecisionConfig(config)
    if (normalized.mode !== 'jev') return { error: 'JEV 决策配置格式无效。' }
    if (isSystemOneKeyMissing(normalized)) return { error: '请在论文检索设置中填写 JEV API Key。' }
    if (typeof body !== 'string' || body.length > MAX_JEV_REQUEST_BYTES || new TextEncoder().encode(body).byteLength > MAX_JEV_REQUEST_BYTES) return { error: 'JEV 请求体超过 48 KiB。' }
    const parsed = parseQuestions(body, normalized.model)
    if (!parsed) return { error: 'JEV 请求格式无效。' }
    questions = parsed
  } catch { return { error: 'JEV 配置或请求格式无效。' } }

  const { apiKey, baseUrl } = normalized
  const controller = new AbortController()
  const cancel = () => controller.abort()
  if (signal.aborted) return { error: 'JEV 请求已取消。' }
  signal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(cancel, JEV_TIMEOUT)
  const aborted = new Promise<JevResult>(resolve => {
    controller.signal.addEventListener('abort', () => resolve({
      error: signal.aborted ? 'JEV 请求已取消。' : 'JEV 请求超时（30 秒）。',
    }), { once: true })
  })

  async function run(): Promise<JevResult> {
    let response: Response
    try {
      response = await send(`${baseUrl}/systemone`, {
        method: 'POST', redirect: 'error', credentials: 'omit', body, signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          ...(baseUrl === providers.ark.baseUrl ? { 'ark-beta-systemone-api': 'true' } : {}),
        },
      })
    } catch (error) { return networkError(error) }
    if (response.redirected) {
      void response.body?.cancel().catch(() => {})
      return { error: 'JEV 拒绝服务重定向。' }
    }
    if (!response.ok) return statusError(response, controller.signal)
    try {
      return parseAnswers(await readBoundedJson(response, MAX_RESPONSE_BYTES, controller.signal), questions)
    } catch (error) {
      return { error: error instanceof ServiceResponseSizeError ? 'JEV 响应体超过 64 KiB。' : 'JEV 响应协议错误。' }
    }
  }
  try { return await Promise.race([aborted, run()]) }
  finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}
