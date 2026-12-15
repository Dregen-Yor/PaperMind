<template>
  <section class="web-qa-panel chat-thread" aria-label="网页问答">
    <p v-if="targetUrl && !selectedPageId" class="qa-target" role="status">
      新对话 <span :title="targetUrl">{{ targetUrl }}</span>
    </p>
    <div ref="messagesRef" class="qa-scroll chat-messages" aria-live="polite" @scroll="onScroll">
      <div class="message-list">
        <article v-for="{ message, source, content } in rows" :key="message.id" class="qa-message message" :class="message.role">
          <ChatAvatar :role="message.role" />
          <div class="msg-body">
            <p v-if="message.role === 'user'" class="msg-content plain">{{ content }}</p>
            <template v-else>
              <MarkdownContent v-if="content" :web-navigation="!!source?.sourceUrl && !!source?.sourceHash"
                @locate-web="source && emit('locate-web', $event, source)" :content="content" class="msg-content" :class="{ 'is-streaming': message.status === 'streaming' }" />
              <div v-else-if="message.status === 'streaming'" class="typing" role="status" aria-label="正在生成回答"><span /><span /><span /></div>
              <p v-if="message.status !== 'completed' && message.status !== 'streaming'" class="message-error" role="alert">
                {{ message.error || '回答未完成' }}
              </p>
              <footer v-if="message.status !== 'streaming'" class="response-tools">
                <details v-if="source?.sourceUrl" class="turn-source">
                  <summary><UiIcon name="link" :size="16" />网页来源<UiIcon name="down" :size="12" /></summary>
                  <div class="source-details">
                    <strong v-if="source.sourceTitle">{{ source.sourceTitle }}</strong>
                    <p class="question-source">{{ source.sourceUrl }}<br>读取于 {{ formatTime(source.sourceReadAt || source.createdAt) }}</p>
                    <details v-if="source.sourceHash" class="msg-source">
                      <summary>来源指纹</summary>
                      <p>{{ source.sourceHash }}</p>
                    </details>
                    <button type="button" @click="emit('open-source', source.sourceUrl)">打开原网址 <UiIcon name="external" :size="13" /></button>
                  </div>
                </details>
                <ChatCopyButton v-if="content" :content="readableWebReferences(content)" />
              </footer>
            </template>
          </div>
        </article>
        <button v-if="canRetry" type="button" class="retry-button" data-action="retry-question" @click="emit('retry')">重试上一问</button>
      </div>
    </div>

    <button v-if="!following" type="button" class="back-to-bottom" aria-label="回到底部" @click="scrollToBottom(true)">回到底部 ↓</button>
    <div class="composer-wrap">
      <p v-if="error && error !== session?.messages.at(-1)?.error" class="composer-error" role="alert">{{ error }}</p>
      <div class="chat-input-area">
        <textarea ref="inputRef" v-model="draft" aria-label="问题输入框" aria-description="Enter 发送，Shift + Enter 换行"
          rows="2" placeholder="向网页提问…" :disabled="busy || !canAsk" @keydown.enter="handleEnter" />
        <ChatComposerFooter :starters="starterQuestions" :disabled="busy || !canAsk" @choose="choosePrompt">
          <ChatProfileSelect class="composer-model" :profiles="profiles || []" :model-value="profileId || ''" :fallback-name="modelName"
            :disabled="busy" @update:model-value="emit('select-profile', $event)" />
          <template #privacy>
            <p>提问时，当前网页内容、问题和本次对话记录会发送给所选模型服务。</p>
            <p>本机保留网页记录、问答、摘要及其引用图片，不保存网页正文。</p>
          </template>
          <template #actions>
            <ChatReasoningSelect :disabled="busy" />
            <button v-if="busy" type="button" class="stop-button" data-action="stop-question" @click="emit('stop')">停止</button>
            <button v-else type="button" class="send-button" data-action="send-question" aria-label="发送消息"
              title="Enter 发送，Shift + Enter 换行" :disabled="!canAsk || !draft.trim()" @click="submit"><UiIcon name="send" /></button>
          </template>
        </ChatComposerFooter>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { cleanLegacyWebReferences, readableWebReferences } from '../utils/webCitations'
import { computed, ref, watch } from 'vue'
import UiIcon from './UiIcon.vue'
import { useChatScroll } from '../utils/chatScroll'
import { useWebQaDraftStore } from '../stores/webQaDrafts'
import MarkdownContent from './MarkdownContent.vue'
import ChatAvatar from './ChatAvatar.vue'
import ChatReasoningSelect from './ChatReasoningSelect.vue'
import ChatComposerFooter from './ChatComposerFooter.vue'
import ChatCopyButton from './ChatCopyButton.vue'
import ChatProfileSelect, { type ChatProfileOption } from './ChatProfileSelect.vue'
import type { WebCitationTarget } from '../types/webPreview'
import type { LiveWebQaSavedSession, WebQaMessage } from '../types/webQa'

const props = defineProps<{
  session: LiveWebQaSavedSession | null
  selectedPageId?: string
  entryUrl?: string
  targetUrl?: string
  busy: boolean
  error: string
  streamedText: string
  canAsk: boolean
  modelName: string
  profiles?: ChatProfileOption[]
  profileId?: string
}>()
const emit = defineEmits<{
  'select-profile': [id: string]
  send: [question: string]
  retry: []
  stop: []
  'open-source': [url: string]
  'locate-web': [target: WebCitationTarget, source: WebQaMessage]
}>()
const starterQuestions = [
  { label: '概括核心观点', question: '请概括这篇网页的核心观点和主要结论。' },
  { label: '解释关键内容', question: '请解释这篇网页中的关键概念，以及它们之间的关系。' },
  { label: '分析局限与启发', question: '这篇网页的观点有哪些局限？有哪些值得进一步思考的启发？' },
]
const inputRef = ref<HTMLTextAreaElement>()
function choosePrompt(question: string) {
  draft.value = draft.value ? draft.value + '\n' + question : question
  inputRef.value?.focus()
}
const drafts = useWebQaDraftStore()
const draftPage = computed(() => props.entryUrl || props.selectedPageId || '')
const draft = computed({
  get: () => drafts.read(draftPage.value, props.session?.id),
  set: input => drafts.setInput(draftPage.value, props.session?.id ?? '', input),
})
// A saved turn carries its source on the question and its streaming placeholder on the answer.
const rows = computed(() => props.session?.messages.map((message, index, messages) => {
  const previous = messages[index - 1]
  const live = props.busy && index === messages.length - 1 && message.status === 'streaming'
  return {
    message,
    source: previous?.role === 'user' ? previous : null,
    content: live ? props.streamedText || message.content
      : message.role === 'assistant' ? cleanLegacyWebReferences(message.content) : message.content,
  }
}) ?? [])
const messagesRef = ref<HTMLElement>()
const { following, onScroll, scrollToBottom } = useChatScroll(messagesRef)
watch(() => props.session?.id, () => { void scrollToBottom(true) }, { immediate: true })
watch(() => [props.streamedText, props.session?.messages.length, props.session?.messages.at(-1)?.content], () => { void scrollToBottom() })
function submittedDraft(question: string) {
  return drafts.capture(draftPage.value, props.session?.id ?? '', question)
}
defineExpose({ submittedDraft, focusInput: () => inputRef.value?.focus() })
const canRetry = computed(() => {
  const last = props.session?.messages.at(-1)
  return props.canAsk && !props.busy && last?.role === 'assistant'
    && (last.status === 'failed' || last.status === 'cancelled' || last.status === 'interrupted')
})

function formatTime(value: number) { return new Date(value).toLocaleString('zh-CN') }
function handleEnter(event: KeyboardEvent) {
  if (event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  submit()
}
function submit() {
  if (!props.busy && props.canAsk && draft.value.trim()) {
    void scrollToBottom(true)
    emit('send', draft.value.trim())
  }
}
</script>

<style scoped>
.web-qa-panel { display: flex; flex-direction: column; min-width: 0; height: 100%; min-height: 0; color: var(--text-primary); }
.qa-target { flex: none; margin: 12px 20px 0; display: flex; gap: 10px; font-size: 12px; color: var(--pine); white-space: nowrap; }
.qa-target span { color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; }
.message-error, .composer-error { color: var(--danger); font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
.composer-error { margin-bottom: 10px; }
.turn-source, .source-details { min-width: 0; }
.turn-source summary { cursor: pointer; }
.turn-source > summary { list-style: none; color: var(--pine); font-size: 12px; width: fit-content; }
.turn-source > summary, .source-details button { display: inline-flex; align-items: center; gap: 5px; min-height: 28px; }
.turn-source > summary::-webkit-details-marker { display: none; }
.turn-source svg { width: 16px; height: 16px; }
.turn-source > summary svg:last-child { width: 12px; height: 12px; }
.turn-source[open] > summary svg:last-child { transform: rotate(180deg); }
.turn-source summary:focus-visible { outline: 2px solid var(--pine); outline-offset: 2px; }
.source-details { margin-top: 6px; font-size: 12px; padding: 10px 12px; border-radius: 10px; background: var(--bg-sidebar); color: var(--text-secondary); line-height: 1.75; overflow-wrap: anywhere; }
.source-details strong { color: var(--text-primary); }
.source-details button, .retry-button { color: var(--pine); background: transparent; border: 0; cursor: pointer; font-size: 12px; }
.source-details button svg { width: 13px; height: 13px; }
.retry-button { align-self: flex-start; font-weight: 600; }
</style>
