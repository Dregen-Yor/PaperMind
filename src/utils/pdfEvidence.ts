interface EvidenceRange {
  start: number
  end: number
}

// Treat a signed decimal and its unit as one token, even across PDF text runs.
// Allow ".23" but don't consume the sentence period in "accuracy.1.23%".
const tokenPattern = /(?:[+＋±−－–-]\s*)?(?:\p{Nd}+(?:\s*[.．]\s*\p{Nd}+)?|[.．](?!\p{Nd}+[.．]\p{Nd})\p{Nd}+)(?:\s*[%％‰])?|[\p{L}\p{N}]/gu

function normalize(text: string) {
  return text.normalize('NFKC').replace(/[−–]/g, '-').toLowerCase().replace(/\s+/g, ' ')
}

function evidenceTokens(text: string, runBoundaries: number[] = []) {
  // PDF.js can concatenate sentences and adjacent cells ("74.7" + "74.7").
  // Keep other runs together since one number can itself span several runs.
  const breaks = runBoundaries.filter((end, i) => {
    const run = text.slice(runBoundaries[i - 1] ?? 0, end)
    return /[\p{L}%％‰][.．]$/u.test(run)
      || (/[.．]\p{Nd}+$/u.test(run) && /^\p{Nd}+[.．]\p{Nd}/u.test(text.slice(end)))
  })
  const tokens = []
  let offset = 0
  for (const end of [...breaks, text.length]) {
    for (const match of text.slice(offset, end).matchAll(tokenPattern)) {
      const start = offset + match.index
      tokens.push({ value: normalize(match[0]).replaceAll(' ', ''), start, end: start + match[0].length })
    }
    offset = end
  }
  return tokens
}

/** Prefer literal matches over punctuation and line-wrap variants, keeping original DOM offsets. */
export function findEvidenceRanges(
  text: string,
  quote: string,
  runBoundaries: number[] = [],
  inRegion?: (range: EvidenceRange) => boolean,
): EvidenceRange[] {
  const target = evidenceTokens(quote)
  if (!target.length || (target.length === 1 && Array.from(target[0].value).length < 2)) return []

  const tokens = evidenceTokens(text, runBoundaries)
  const boundaries = new Set(runBoundaries)
  function insideWord(offset: number) {
    if (boundaries.has(offset)) return false
    const before = Array.from(text.slice(Math.max(0, offset - 2), offset)).at(-1) ?? ''
    const after = String.fromCodePoint(text.codePointAt(offset) ?? 32)
    return /^[\p{L}\p{N}]{2}$/u.test(before + after) && !/\p{Script=Han}/u.test(before + after)
  }

  const literal = normalize(quote.slice(target[0].start, target.at(-1)!.end))
  const exact: EvidenceRange[] = []
  const tolerant: EvidenceRange[] = []
  for (let i = 0; i <= tokens.length - target.length; i++) {
    if (!target.every((token, j) => token.value === tokens[i + j].value)) continue
    const start = tokens[i].start
    const end = tokens[i + target.length - 1].end
    if (insideWord(start) || insideWord(end)) continue
    if (normalize(text.slice(start, end)) === literal) exact.push({ start, end })
    else tolerant.push({ start, end })
  }
  const preferred = inRegion ? exact.filter(inRegion) : exact
  if (preferred.length) return preferred
  return inRegion ? tolerant.filter(inRegion) : tolerant
}
