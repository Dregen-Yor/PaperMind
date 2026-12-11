/** Locate a verified source quotation despite PDF text-layer whitespace and punctuation changes. */
export function findEvidenceRanges(text: string, quote: string, runBoundaries: number[] = []): Array<{ start: number; end: number }> {
  const letters: string[] = []
  const offsets: Array<{ start: number; end: number }> = []
  const normalize = (value: string) => value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  for (const match of text.matchAll(/[\p{L}\p{N}]/gu)) {
    const letter = normalize(match[0])
    letters.push(letter)
    for (let i = 0; i < letter.length; i++) offsets.push({ start: match.index, end: match.index + match[0].length })
  }
  const target = Array.from(quote, normalize).join('')
  const targetLetters = Array.from(target)
  if (targetLetters.length < 2) return []
  const first = targetLetters[0]
  const last = targetLetters[targetLetters.length - 1]
  const normalized = letters.join('')
  const boundaries = new Set(runBoundaries)
  const joinsWord = (before: string, after: string) => /^[\p{L}\p{N}]{2}$/u.test(before + after)
    && !/\p{Script=Han}/u.test(before + after)
  const result: Array<{ start: number; end: number }> = []
  let found = normalized.indexOf(target)
  while (found !== -1) {
    const start = offsets[found].start
    const end = offsets[found + target.length - 1].end
    const before = Array.from(text.slice(Math.max(0, start - 2), start)).at(-1) ?? ''
    const after = String.fromCodePoint(text.codePointAt(end) ?? 32)
    if ((boundaries.has(start) || !joinsWord(before, first))
      && (boundaries.has(end) || !joinsWord(last, after))) result.push({ start, end })
    found = normalized.indexOf(target, found + 1)
  }
  return result
}
