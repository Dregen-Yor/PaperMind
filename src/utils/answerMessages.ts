import type { ChatMessage } from './llm'
import { toModelTurn, type ChatTurn } from './queryRewrite'

/** 数学公式格式约束，追加在 system 提示词之后。 */
export const MATH_FORMAT_INSTRUCTION =
  '数学公式请使用 LaTeX：行内公式使用 $...$，独立公式使用 $$...$$。不要使用 \\(...\\) 或 \\[...\\] 包裹公式。'

const referenceTask = `Answer the user's question using the reference content above.`
const evidenceRules = `- Check the question's scope and all relevant evidence before stating the conclusion. A counterexample rules out an unqualified "all", "only", or "best" claim. The opening answer and its qualifications must agree.
- State paper-specific claims only when supported. If the available text cannot establish the answer, say that it cannot be determined from the provided content. Missing evidence is not evidence for "no"; do not fill gaps with general knowledge.`

export const GROUNDING_INSTRUCTION = `${referenceTask}
- Give the smallest complete answer. For a fact, name, number, list, or yes/no question, provide the requested information and only qualifications needed for correctness. Do not add background, repeat the question, or quote passages unless requested. For explanations, comparisons, derivations, or explicit requests for detail, provide the necessary reasoning.
${evidenceRules}`

const PAPER_QA_INSTRUCTION = `${referenceTask}
- 先回答核心问题，再根据证据展开原因、工作过程、具体例子和局限。简单事实或用户明确要求简答时保持简洁。
- 全文问题结合开篇、研究动机、主要贡献和结论组织回答，避免用单个小节概括全文。
- 解读图表时，先讲图表要说明什么，再结合图注与正文逐项解释各部分如何工作、彼此差异和实际意义。区分图注所在页与正文讨论位置，不能仅凭相邻标题推断章节归属。不要把文字中没有的视觉细节当作事实。
${evidenceRules}`

/** 生成回答时携带的最近历史轮数（不含当前提问）。 */
const GENERATE_HISTORY_WINDOW = 19
const SENTENCE_CITATION_INSTRUCTION = `【必须遵守：句子级引用格式】
参考内容中的每一句原文都以 [S1]、[S2] 等编号开头。
- 每句论文结论、数据或公式说明只选最直接支持它的一句原文，在句末标点前写一个编号，例如：MLA 通过低秩联合压缩减少推理时的 KV 缓存占用 [S1]。
- 不同结论需要不同证据时分句写。不要连续列出多个编号、手写页码或在文末附来源清单。
- 只能引用参考内容中实际出现的编号；禁止编造编号，也不要自行输出 paper-source: 链接。
- 仅在明确说明“参考内容未提及/无法确定”的句子后不加编号。`

export function buildAnswerMessages(
  context: string,
  query: string,
  history: ChatTurn[],
  systemPrompt: string,
  options: { sentenceCitations?: boolean } = {},
): ChatMessage[] {
  return [
    {
      role: 'system',
      content: `${systemPrompt}\n\n${MATH_FORMAT_INSTRUCTION}`
        + (context ? `\n\n参考内容：\n${context}\n\n${options.sentenceCitations ? PAPER_QA_INSTRUCTION : GROUNDING_INSTRUCTION}` : '')
        + (options.sentenceCitations ? `\n\n${SENTENCE_CITATION_INSTRUCTION}` : ''),
    },
    ...history.slice(-GENERATE_HISTORY_WINDOW).map(toModelTurn),
    { role: 'user', content: query },
  ]
}
