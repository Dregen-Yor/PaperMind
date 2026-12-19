/**
 * Versioned product lexical analyzer for `sag2-v3`.
 * Kept separate from `src/utils/lexicalTokenizer.ts` so historical benchmark baselines
 * (`bench/src/traditionalRag/*`) remain bit-for-bit unchanged.
 */

export const SAG2_LEXICAL_VERSION = 'sag2-lexical-v1'

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'but', 'by', 'can', 'could', 'did', 'do', 'does',
  'for', 'from', 'had', 'has', 'have', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'may', 'might', 'more',
  'most', 'no', 'nor', 'of', 'on', 'or', 'our', 'out', 'over', 'should', 'so', 'some', 'than', 'that', 'the',
  'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'to', 'under', 'up', 'use', 'used', 'using',
  'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with', 'would', 'you', 'your',
  '的', '了', '和', '与', '及', '或', '而', '在', '对', '于', '中', '并', '被', '是', '为', '由', '从', '到',
  '这', '那', '这些', '那些', '一个', '可以', '进行', '通过', '根据', '关于', '如何', '什么', '哪些', '是否',
  '怎么', '以及', '其中', '因此', '所以', '但是', '由于', '已经', '这篇', '本文', '论文', '文章',
])

let segmenter: Intl.Segmenter | undefined

/** Preserve the subscript boundary before Unicode compatibility normalization. */
export function normalizeSubscripts(text: string): string {
  return text.replace(/_\{([\w\p{Script=Greek}]+)\}/gu, '_$1')
    .replace(/[₀-₉ₐ-ₜᵢⱼᵣᵤᵥᵦ-ᵪ]+/gu, suffix => '_' + suffix.normalize('NFKC'))
}

function repairHyphenation(text: string): string {
  // Inspect a fixed window around each line break, even on unbroken OCR text.
  return text.replace(/(?<=[A-Za-z]{2})-\r?\n(?=[a-z]{2})/g, '')
}

function lightStem(word: string): string {
  if (!/^[a-z]{4,}$/.test(word)) return word
  if (word.endsWith('ies') && word.length > 4) return word.slice(0, -3) + 'y'
  if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3)
  if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2)
  if (word.endsWith('es') && word.length > 4 && /(?:s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2)
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && !word.endsWith('is')) {
    return word.slice(0, -1)
  }
  return word
}

export function extractExactIdentifiers(text: string): string[] {
  const normalized = repairHyphenation(text).normalize('NFKC')
  const found = new Set<string>()
  // Hyphenated/underscored technical identifiers, acronyms & CamelCase (LoRA, PyTorch), percentages, powers.
  const pattern = /\b[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+\b|\b(?:[A-Z]{2,}[A-Za-z0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*)\b|\b\d+(?:\.\d+)?%|\b10\^-?\d+\b/g
  for (const match of normalized.matchAll(pattern)) {
    const token = match[0].toLowerCase()
    if (token.length >= 2) found.add(token)
  }
  return [...found]
}

/**
 * Tokenize text for `sag2-v4` lexical indexing/querying.
 * Never mutates source text or citation offsets.
 * Emits both literal hyphenated compounds (`cross-entropy`, `model-based`) and
 * joined de-hyphenated alternates (`minimal`, `intervention`) so verbatim hyphen
 * preservation in `RetrievalUnit.text` never hurts lexical recall.
 */
export function sag2Tokenize(text: string, opts: { dedupe?: boolean } = {}): string[] {
  const repaired = repairHyphenation(text).normalize('NFKC')
  segmenter ??= new Intl.Segmenter('und', { granularity: 'word' })
  const tokens: string[] = []

  // Preserve technical identifiers (e.g. "gpt-4o", "f1-score", "lora", "95%") alongside word tokens.
  for (const ident of extractExactIdentifiers(repaired)) {
    tokens.push(ident)
  }

  // Emit joined alternate forms for single-hyphen Latin pairs (e.g. "mini-mal" -> "minimal", "inter-vention" -> "intervention").
  for (const match of repaired.matchAll(/\b([A-Za-z]{2,})-([a-z]{2,})\b/g)) {
    const joined = (match[1] + match[2]).toLowerCase()
    if (joined && !STOP_WORDS.has(joined)) {
      const stemmed = lightStem(joined)
      if (stemmed && !STOP_WORDS.has(stemmed)) tokens.push(stemmed)
      if (stemmed !== joined) tokens.push(joined)
    }
  }

  // Emit overlapping CJK bigrams across contiguous Han runs (independent of segmenter word boundaries).
  for (const match of repaired.matchAll(/\p{Script=Han}{2,}/gu)) {
    const chars = [...match[0]]
    for (let i = 0; i < chars.length - 1; i++) {
      const bigram = chars[i] + chars[i + 1]
      if (!STOP_WORDS.has(bigram)) tokens.push(bigram)
    }
  }

  for (const part of segmenter.segment(repaired)) {
    if (!part.isWordLike) continue
    const raw = part.segment.toLowerCase()
    if (!raw || STOP_WORDS.has(raw)) continue

    if (/^\p{Script=Han}+$/u.test(raw)) {
      tokens.push(raw)
      continue
    }

    const stemmed = lightStem(raw)
    if (stemmed && !STOP_WORDS.has(stemmed)) tokens.push(stemmed)
    if (stemmed !== raw) tokens.push(raw)
  }

  return opts.dedupe ? [...new Set(tokens)] : tokens
}

export function isStopWord(term: string): boolean {
  return STOP_WORDS.has(term.toLowerCase())
}
