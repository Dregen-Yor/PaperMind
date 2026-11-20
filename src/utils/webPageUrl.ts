export function canonicalWebPageUrl(value: string): string {
  const url = new URL(value)
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
    throw new Error('仅支持 HTTPS 网页')
  }
  url.hash = ''
  return url.href
}

export function normalizeWebEntryUrl(value: string): string {
  const url = new URL(value)
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
    throw new Error('网页地址必须是无凭据的 HTTPS URL')
  }
  url.hostname = url.hostname.toLowerCase()
  if (url.port === '443') url.port = ''
  return url.toString()
}
