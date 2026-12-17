import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SAG2_DECISION_CONFIG, normalizeSystemOneBaseUrl } from '../utils/sag2/decisionConfig'
import { createSystemOneDecision, probeSystemOne } from '../utils/sag2/systemOneDecision'

const config = { ...DEFAULT_SAG2_DECISION_CONFIG, mode: 'jev' as const, apiKey: 'secret' }
const passages = Array.from({ length: 6 }, (_, i) => ({
  id: 'id-' + i, page: i, start: 0, end: 10, text: 'evidence ' + i,
}))
const noul = (value: number) => ({ type: 'noul', noul: value })
const response = (answers: object) => new Response(JSON.stringify({ answers }))

afterEach(() => vi.useRealTimers())

describe('System One', () => {
  it.each(['https://openrouter.ai/api/v1', 'https://api.typesafe.ai/v1', 'http://localhost:11434/v1', 'http://127.0.0.1:11434/v1'])(
    'normalizes %s',
    url => expect(normalizeSystemOneBaseUrl(url + '///')).toBe(url),
  )

  it.each([
    'https://example.com/v1/systemone/', 'https://example.com/v1/%73ystemone',
    'https://example.com/v1?', 'https://example.com/v1#', 'https://user:key@example.com/v1',
    'https://@example.com/v1', 'http://example.com/v1', 'http://127.1:11434/v1',
    'http://[::1]:11434/v1',
  ])('rejects invalid API root %s', url => {
    expect(() => normalizeSystemOneBaseUrl(url)).toThrow()
  })

  it('probes the model with synthetic state and accepts 0 with no loopback Authorization', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response({ probe: noul(0) }))
    await expect(probeSystemOne({ ...config, baseUrl: 'http://localhost:11434/v1/', apiKey: '' }, { fetchImpl })).resolves.toBeUndefined()
    const [url, request] = fetchImpl.mock.calls[0]
    expect(url).toBe('http://localhost:11434/v1/systemone')
    expect(request).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' })
    expect(new Headers(request?.headers).has('Authorization')).toBe(false)
    expect(JSON.parse(request?.body as string)).toMatchObject({
      model: config.model,
      questions: { probe: { type: 'noul', criteria: { true: expect.any(String), false: expect.any(String) } } },
    })
  })

  it('ranks a single batch, preserves BM25 ties, then checks only retained evidence', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(Object.fromEntries([0.60, 0.99, 0, 0.99, 0.61, 0.59].map((v, i) => ['p_' + i, noul(v)]))))
      .mockResolvedValueOnce(response({ sufficient: noul(0.85) }))
    const decision = createSystemOneDecision(config, { fetchImpl })
    const selected = await decision.selectRelevant('query', passages, 3)
    expect(selected).toEqual([passages[1], passages[3], passages[4]])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(await decision.isSufficient('query', selected)).toBe(true)
    const [url, request] = fetchImpl.mock.calls[0]
    expect(url).toBe('https://openrouter.ai/api/v1/systemone')
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer secret')
    const scoring = JSON.parse(request?.body as string)
    expect(scoring.questions.p_0.instructions).toContain('p_0')
    expect(scoring.state.candidates.p_0.text).toBe(passages[0].text)
    const check = JSON.parse(fetchImpl.mock.calls[1][1]?.body as string)
    expect(check.state.evidence.map((item: { text: string }) => item.text)).toEqual(selected.map(p => p.text))
    expect(Object.keys(check.questions)).toEqual(['sufficient'])
  })

  it.each([{}, { probe: noul(-0.1) }, { probe: noul(1.1) }, { probe: { type: 'choice', noul: 0 } },
    { probe: { type: 'noul', noul: '0' } }, { probe: { type: 'noul', noul: null } }])(
    'rejects an invalid answer map %j',
    async answers => {
      await expect(probeSystemOne(config, { fetchImpl: vi.fn().mockResolvedValue(response(answers)) })).rejects.toThrow('协议')
    },
  )

  it('rejects invalid JSON without exposing the response content', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('this is not JSON and contains a paper excerpt'))
    await expect(probeSystemOne(config, { fetchImpl })).rejects.toThrow(/^JEV 响应协议错误。$/)
  })

  it.each([
    [401, '认证'], [402, '额度'], [403, '拒绝'], [404, '模型或端点不存在，请核对 System One 服务地址'], [408, '超时'], [504, '超时'], [429, '限流'], [503, '服务异常'],
  ])('maps HTTP %s without exposing upstream text', async (status, summary) => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('secret paper text', { status }))
    await expect(probeSystemOne(config, { fetchImpl })).rejects.toThrow(new RegExp(`^JEV .*${summary}.*（HTTP ${status}）。$`))
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['application/json', '{"error":{"message":"not available in your region"}}', '地区'],
    ['application/json', '{"error":{"message":"guardrail blocked"}}', '策略'],
    ['text/html', '<html>private paper</html>', '网关'],
    ['application/json', '{"error":{"message":"secret paper"}}', '权限'],
  ])('classifies a 403 without leaking provider content (%s)', async (type, body, category) => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(body, { status: 403, headers: { 'content-type': type } }))
    const error = await probeSystemOne(config, { fetchImpl }).catch(error => error)
    expect(error.message).toContain(category)
    expect(error.message).toContain('HTTP 403')
    expect(error.message).not.toMatch(/secret|paper|private/)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it.each([
    ['ERR_NAME_NOT_RESOLVED', 'DNS'],
    ['ERR_PROXY_CONNECTION_FAILED', '代理'],
    ['ERR_CERT_AUTHORITY_INVALID', '证书'],
    ['ERR_INTERNET_DISCONNECTED', '断开'],
  ])('reports %s without native details', async (code, hint) => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('net::' + code + ' private'))
    const error = await probeSystemOne(config, { fetchImpl }).catch(error => error)
    expect(error.message).toContain(hint)
    expect(error.message).not.toContain('private')
  })

  it('rejects redirect responses and sanitizes network errors', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(Response.redirect('https://other.example'))
      .mockRejectedValueOnce(new Error('secret upstream body'))
    await expect(probeSystemOne(config, { fetchImpl })).rejects.toThrow('重定向')
    await expect(probeSystemOne(config, { fetchImpl })).rejects.toThrow(/^JEV 网络请求失败，请检查服务地址、网络和系统代理。$/)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('requires a remote key and bounds the request by UTF-8 bytes before sending', async () => {
    const fetchImpl = vi.fn()
    await expect(probeSystemOne({ ...config, apiKey: '' }, { fetchImpl })).rejects.toThrow('API Key')
    const decision = createSystemOneDecision(config, { fetchImpl })
    await expect(decision.selectRelevant('汉'.repeat(16 * 1024), passages, 4)).rejects.toThrow('48 KiB')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('bounds decompressed/chunked and declared response size', async () => {
    const body = JSON.stringify({ answers: { probe: noul(0) }, padding: 'x'.repeat(64 * 1024) })
    const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(body))
      .mockResolvedValueOnce(new Response('{}', { headers: { 'content-length': '65537' } }))
    await expect(probeSystemOne(config, { fetchImpl })).rejects.toThrow('64 KiB')
    await expect(probeSystemOne(config, { fetchImpl })).rejects.toThrow('64 KiB')
  })

  it('enforces the 30-second timeout during body reads', async () => {
    vi.useFakeTimers()
    const cancel = vi.fn()
    const fetchImpl = vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel })))
    const checked = expect(probeSystemOne(config, { fetchImpl })).rejects.toThrow('超时')
    await vi.advanceTimersByTimeAsync(30_000)
    await checked
    expect(fetchImpl.mock.calls[0][1].signal.aborted).toBe(true)
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('cancels a running request and skips a pre-aborted request', async () => {
    const controller = new AbortController()
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}))
    const checked = expect(probeSystemOne(config, { signal: controller.signal, fetchImpl })).rejects.toThrow('已取消')
    controller.abort('secret cancellation reason')
    await checked
    await expect(probeSystemOne(config, { signal: controller.signal, fetchImpl })).rejects.toThrow('已取消')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})
