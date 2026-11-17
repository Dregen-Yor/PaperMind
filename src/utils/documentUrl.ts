/** Returns the normalized URL only for credential-free HTTPS links. */
export function documentHttpsUrl(value: string): string | null {
  if (!/^https:\/\//i.test(value) || /[\x00-\x20\x7f\\]/.test(value)) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname && !url.username && !url.password ? url.href : null
  } catch { return null }
}
