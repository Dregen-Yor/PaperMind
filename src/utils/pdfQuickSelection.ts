import type { CatalogEntry } from './pdfSummaryCatalog'
import { equationNumber, mentionKeys } from './pdfBlocks'
import { validEvidenceRegion } from './sourceRef'

const method = /\b(?:architectures?|framework|pipeline|workflow|proposed|overview|mechanism|schematic|neural(?:\s+\w+){0,2}\s+networks?)\b|架构|框架|流程|方法概览|机制|本文提出|示意图|神经网络/i
const analysis = /\b(?:visuali[sz]ation|attention map|heatmap|analysis|ablation|sensitivity|convergence)\b|可视化|热力图|分析|消融|收敛/i
const result = /\b(?:results?|performance|accuracy|precision|recall|scores?|F1|evaluation metrics?)\b|结果|性能|准确率|精度|召回率|得分/i
const secondary = /(?:parameter count|trainable parameters|resource usage|dataset (?:statistics|sizes)|hyperparameters)|参数量|数据集统计|超参数/i

function rank(visual: CatalogEntry, context: string) {
  const caption = visual.caption ?? ''
  const evidence = caption + ' ' + context
  if (secondary.test(caption) || /\b(?:logo|prior work|previous work)\b|标志图|已有工作/i.test(caption)) return -1
  if (visual.kind === 'table') {
    if (result.test(evidence)) return 5
    return /comparison|比较|对比/i.test(caption) ? 2 : 0
  }
  if (method.test(caption)) return 5
  if (analysis.test(caption)) return 4
  if (result.test(caption)) return 3
  if (method.test(context) || analysis.test(context) || result.test(context)) return 2
  if (/\b(?:examples?|illustration|case study|influence of|effect of)\b|示例|举例|实例|案例/i.test(caption)) return 1
  return 0
}

// A section heading and a method caption must share specific concepts, not just
// generic words such as "method" or "model". A page match alone is insufficient.
function concepts(text: string) {
  const words = text.toLowerCase().match(/[a-z]{4,}|\p{Script=Han}{2}/gu) ?? []
  return new Set(words.filter(w => !method.test(w) && !/^(?:figure|table|method|model|models|system|with|from|based|over|under|into|this|that|using|left|right|模型|方法|本文)$/.test(w)))
}

function sectionFormula(visual: CatalogEntry, text: string, labels: Map<string, CatalogEntry | null>) {
  if (visual.kind !== 'figure' || !method.test(visual.caption ?? '')) return
  const terms = concepts(visual.caption ?? '')
  const matches = new Set<CatalogEntry>()
  let relevant = false
  for (const line of text.split(/\r?\n/)) {
    const heading = /^\d+(?:\.\d+)*\.?\s+([A-Za-z\p{Script=Han}][^=().!?:;。]{2,90})$/u.exec(line.trim())
    if (heading) relevant = [...concepts(heading[1])].filter(term => terms.has(term)).length >= 2
    if (!relevant) continue
    const number = equationNumber.exec(line.trimEnd())?.[0]
    if (!number || !/[=∝∑∫∏≈≤≥≠→≜≡]/.test(line)) continue
    const formula = labels.get(mentionKeys('Eq. ' + number)[0])
    if (formula?.page === visual.page && formula.formulaText) matches.add(formula)
  }
  return matches.size === 1 ? [...matches][0] : undefined
}

function key(object: CatalogEntry) {
  return object.label && mentionKeys((object.kind === 'formula' ? 'Eq. ' : '') + object.label)[0]
}

export function selectQuickObjects(objects: CatalogEntry[], texts: string[]): Array<{ visual: CatalogEntry, formulas: CatalogEntry[] }> {
  const labels = new Map<string, CatalogEntry | null>()
  for (const object of objects) {
    const name = key(object)
    if (name) labels.set(name, labels.has(name) ? null : object)
  }

  const context = new Map<CatalogEntry, string>()
  // Null marks conflicting or ambiguous evidence. A weaker match must not override it.
  const pairs = new Map<CatalogEntry, CatalogEntry | null>()
  const inline = objects.filter(o => o.kind !== 'formula' && o.availability === 'inline' && validEvidenceRegion(o.box))
  const captions = inline.filter(o => o.label && o.caption).map(o => o.label + ' ' + o.caption)
  for (const text of [...texts, ...captions]) {
    const normalized = text.replace(/\b(Fig|Tab|Eq)\.(?=\s*[(（\dA-Z])/gi, '$1')
    for (const sentence of normalized.split(/[。！？!?;；]|\.(?=\s|$)/)) {
      const keys = [...new Set(mentionKeys(sentence))]
      const visuals = keys.filter(k => !k.startsWith('formula:'))
      if (visuals.length !== 1) continue
      const visual = labels.get(visuals[0])
      if (!visual) continue
      context.set(visual, (context.get(visual) ?? '') + ' ' + sentence)
      const equations = keys.filter(k => k.startsWith('formula:'))
      if (!equations.length) continue
      const negated = /\b(?:not|without|unrelated|unlike|except)\b|无关|不含|不使用|未使用|并非|没有/i.test(sentence)
      const formula = equations.length === 1 && !negated ? labels.get(equations[0]) : null
      const previous = pairs.get(visual)
      pairs.set(visual, previous !== undefined && previous !== formula ? null : formula ?? null)
    }
  }

  // Only standalone headings start an appendix. Ignore inline cross-references.
  const appendix = texts.findIndex(text => /^\s*(?:appendix(?:[ \t]+[A-Z0-9])?|appendices|supplementary material|附录[ \t]*[A-Z0-9]?)(?:[.:：][ \t]*[^\n]{1,70})?\s*$/im.test(text))
  const candidates = inline
    .map(visual => ({ visual, score: rank(visual, context.get(visual) ?? '')
      - (appendix >= 0 && visual.page >= appendix ? 4 : 0) }))
    .sort((a, b) => b.score - a.score || (b.visual.mentionPages?.length ?? 0) - (a.visual.mentionPages?.length ?? 0))
  const ranked = candidates.filter(item => item.score > 0)
  if (!ranked.length) {
    const fallback = candidates.find(item => item.score === 0 && item.visual.caption?.trim())
    if (fallback) ranked.push(fallback)
  }
  const figures = ranked.filter(item => item.visual.kind === 'figure').slice(0, 2)
  const selected = [...figures, ...ranked.filter(item => item.visual.kind === 'table').slice(0, 1)]
    .map(({ visual }) => ({ visual, formulas: [] as CatalogEntry[] }))

  // Spend the two formula slots on explicit associations before considering subsections.
  const used = new Set<string>()
  for (const direct of [true, false]) {
    for (const { visual, formulas } of selected) {
      if (used.size >= 2 || formulas.length || direct !== pairs.has(visual)) continue
      const formula = direct ? pairs.get(visual) : sectionFormula(visual, texts[visual.page] ?? '', labels)
      if (!formula || formula.availability !== 'location-only' || used.has(formula.id)
        || !validEvidenceRegion(formula.box) || texts[formula.page] === undefined
        || formula.reasons?.some(reason => reason !== 'unverified-formula-layout')) continue
      formulas.push(formula)
      used.add(formula.id)
    }
  }
  return selected
}
