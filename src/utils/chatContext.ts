import type { Message } from '../types/chat'
import { validateDocumentId } from './documentValidation'

export const LEGACY_ABSTRACT_NOTICE = '这是旧版摘要。如需重新生成，请在 PDF 阅读器中打开「论文摘要」面板。'

function readContext(context?: string): Record<string, unknown> | undefined {
  if (!context?.trimStart().startsWith('{')) return
  try {
    return JSON.parse(context)
  } catch {
    // 用户划选的原文也可能以左花括号开头。
  }
}

export function isLegacyAbstractContext(context?: string): boolean {
  // 旧版本分别使用 paperIds 和 documentIds，缺失恢复字段也不能按划选原文发送。
  return readContext(context)?.kind === 'docling-abstract'
}

export function paperQaContext(documentIds: readonly string[]): string {
  return JSON.stringify({ kind: 'paper-qa', documentIds })
}

export function replayDocumentIds(question: Message, answer: Message, hasSelectedPapers: boolean): string[] {
  const saved = readContext(answer.context)
  if (isLegacyAbstractContext(question.context) || saved?.kind === 'docling-abstract') {
    throw new Error(LEGACY_ABSTRACT_NOTICE)
  }
  if (answer.context) {
    const ids = saved?.documentIds
    if (saved?.kind !== 'paper-qa' || !Array.isArray(ids) || !ids.every(id => typeof id === 'string')) {
      throw new Error('这条回答保存的论文范围无效，请重新提问。')
    }
    return ids.map(validateDocumentId)
  }

  // 升级前的普通回答没有快照。仅使用可确认的来源，不把当前选择当作历史范围。
  const sources = answer.sources ?? []
  if (!sources.length && (question.context || !hasSelectedPapers)) return []
  const ids = sources.map(source => source.documentId)
  // 备份可能只保留已删除论文的标签，不能静默缩小多篇论文的范围。
  if (!ids.length || !ids.every((id): id is string => !!id)) {
    throw new Error('无法确认这条旧回答的原论文范围，论文可能已删除。请确认所选论文后重新提问。')
  }
  return [...new Set(ids)].map(validateDocumentId)
}
