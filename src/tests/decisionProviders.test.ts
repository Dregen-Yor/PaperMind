import { probeSystemOne } from '../utils/sag2/systemOneDecision'
import { expect, it } from 'vitest'
import { resolveDecision, providers, aliBase, matchingProfiles } from '../utils/sag2/decisionProviders'
import { validateSag2DecisionConfig } from '../utils/sag2/decisionConfig'

const baseUrl = aliBase('ws-paperlab')
const link = { mode: 'jev' as const, baseUrl, apiKey: '', keyProfileId: 'a', model: 'decision-model' }
const profile = { provider: 'openai', baseUrl, id: 'a', apiKey: 'sample' }

it('resolves a live reference without copying the key to persisted settings', () => {
  expect(validateSag2DecisionConfig(link)).toEqual(link)
  expect(resolveDecision(link, [profile])).toEqual({ mode: 'jev', baseUrl, model: link.model, apiKey: 'sample' })
  expect(resolveDecision(link, [{ ...profile, apiKey: 'changed' }]).apiKey).toBe('changed')
  expect(() => validateSag2DecisionConfig({ ...link, apiKey: 'duplicate' })).toThrow()
  expect(resolveDecision(link, [{ ...profile, id: 'b' }]).apiKey).toBe('')
})

it('scopes reuse to the official endpoint and workspace', () => {
  for (const url of [aliBase('other'), baseUrl + '/other', 'https://example.org', baseUrl.replace('.com/', '.com.invalid/')]) {
    expect(resolveDecision(link, [{ ...profile, baseUrl: url }]).apiKey).toBe('')
  }
  expect(matchingProfiles('https://example.org', [{ ...profile, baseUrl: 'https://example.org' }])).toHaveLength(0)
  const ark = providers.ark.baseUrl
  expect(matchingProfiles(ark, [{ ...profile, baseUrl: ark.replace('v1', 'v3/') }])).toHaveLength(1)
  expect(matchingProfiles(ark, [{ ...profile, baseUrl: ark.replace('v1', 'v4') }])).toHaveLength(0)
})

it.each([baseUrl, providers.ark.baseUrl, providers.edge.baseUrl, providers.modelink.baseUrl,
  providers.router.baseUrl, 'https://example.org/api/v1'])('probes %s with platform-specific headers', async url => {
  const config = { mode: 'jev' as const, apiKey: 'sample', baseUrl: url, model: 'example' }
  await probeSystemOne(config, {
    fetchImpl: async (endpoint, init) => {
      expect(endpoint).toBe(url + '/systemone')
      const headers = new Headers(init?.headers)
      expect(headers.get('ark-beta-systemone-api')).toBe(url === providers.ark.baseUrl ? 'true' : null)
      expect(headers.get('authorization')).toBe('Bearer sample')
      return Response.json({ answers: { probe: { type: 'noul', noul: 1 } } })
    },
  })
})
