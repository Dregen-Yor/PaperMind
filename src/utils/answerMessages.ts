import type { ChatMessage } from './llm'
import { toModelTurn, type ChatTurn } from './queryRewrite'

/** 数学公式格式约束，追加在 system 提示词之后。 */
export const MATH_FORMAT_INSTRUCTION =
  '数学公式请使用 LaTeX：行内公式使用 $...$，独立公式使用 $$...$$。不要使用 \\(...\\) 或 \\[...\\] 包裹公式。'

/** 有参考内容时，按问题需要展开，并约束结论、证据与不确定性表述。 */
export const GROUNDING_INSTRUCTION = `Answer the user's question using the reference content above.
- Give the smallest complete answer. For a fact, name, number, list, or yes/no question, provide the requested information and only qualifications needed for correctness. Do not add background, repeat the question, or quote passages unless requested. For explanations, comparisons, derivations, or explicit requests for detail, provide the necessary reasoning.
- Check the question's scope and all relevant evidence before stating the conclusion. A counterexample rules out an unqualified "all", "only", or "best" claim. The opening answer and its qualifications must agree.
- State paper-specific claims only when supported. If the available text cannot establish the answer, say that it cannot be determined from the provided content. Missing evidence is not evidence for "no"; do not fill gaps with general knowledge.`

/** 生成回答时携带的最近历史轮数（不含当前提问）。 */
const GENERATE_HISTORY_WINDOW = 19
const SENTENCE_CITATION_INSTRUCTION = `【必须遵守：句子级引用格式】
参考内容中的每一句原文都以 [S1]、[S2] 等编号开头。
- 你在回答中每写完一小段解释、关键结论、数据或公式说明后，必须紧跟对应的原文句子编号，例如：MLA 通过低秩联合压缩减少推理时的 KV 缓存占用 [S1][S3]。
- 引用多句时写成 [S1][S2] 或 [S1, S2]（使用英文方括号）。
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
        + (context ? `\n\n参考内容：\n${context}\n\n${GROUNDING_INSTRUCTION}` : '')
        + (options.sentenceCitations ? `\n\n${SENTENCE_CITATION_INSTRUCTION}` : ''),
    },
    ...history.slice(-GENERATE_HISTORY_WINDOW).map(toModelTurn),
    { role: 'user', content: query },
  ]
}
