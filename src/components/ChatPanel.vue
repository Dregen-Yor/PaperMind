<template>
  <div class="chat-panel chat-thread">
    <div class="chat-messages" ref="messagesRef" aria-live="polite" @scroll="onScroll">
      <div v-if="!conversation" class="chat-empty">
        <el-button @click="emit('create')"><UiIcon name="pen" :size="16" />新对话</el-button>
      </div>
      <div v-for="(msg, index) in displayMessages" :key="msg.id" class="message" :class="msg.role">
        <ChatAvatar :role="msg.role" />
        <div class="msg-body">
          <MarkdownContent v-if="msg.content" class="msg-content" :class="{ 'is-streaming': msg.streaming }" :content="msg.content" @open-source="emit('open-source', $event)" />
          <template v-if="msg.runStatus === 'preparing' || (msg.runStatus === 'streaming' && !msg.content)">
            <div class="typing" role="status" :aria-label="preparationLabel"><span /><span /><span /></div>
            <p v-if="preparationLabel !== '正在生成回答'" class="preparation-status">{{ preparationLabel }}</p>
          </template>
          <div v-if="msg.error" class="msg-error" role="alert">
            <div class="msg-error-text">{{ msg.error }}</div>
            <div v-if="!legacyAbstracts[index]" class="msg-error-actions">
              <el-button size="small" :loading="retrying === msg.id" @click="retry(msg)">重试</el-button>
              <el-button v-if="msg.content" size="small" text :loading="continuing === msg.id" aria-label="继续部分回答" @click="continueMsg(msg)">继续</el-button>
              <el-button size="small" text @click="router.push('/settings')">打开设置</el-button>
            </div>
          </div>
          <div v-if="legacyAbstracts[index]" class="msg-run-status" role="status">
            {{ LEGACY_ABSTRACT_NOTICE }}
          </div>
          <div v-else-if="msg.runStatus === 'cancelled' || msg.runStatus === 'interrupted'" class="msg-run-status" role="status">
            <span>{{ msg.runStatus === 'cancelled' ? '已停止' : '上次运行已中断' }}{{ msg.content ? '，已保存部分回答' : '' }}</span>
            <el-button v-if="msg.content" size="small" text :loading="continuing === msg.id" aria-label="继续部分回答" @click="continueMsg(msg)">继续</el-button>
            <el-button size="small" text :loading="retrying === msg.id" @click="retry(msg)">重试</el-button>
          </div>
          <div v-else-if="msg.truncated && !msg.error" class="msg-truncated">
            <span>回答已达长度上限</span>
            <el-button size="small" text :loading="continuing === msg.id" @click="continueMsg(msg)">继续</el-button>
          </div>
          <div v-if="msg.sources?.length || canCopy(msg, index)" class="response-tools">
            <div v-if="msg.sources?.length" class="msg-sources">
              <span class="sources-label"><UiIcon name="book" :size="16" /><span>参考来源</span></span>
              <span
                v-for="({ source, label, title }, i) in sourceChips[index]"
                :key="i"
                class="source-chip"
                :title="title"
                :aria-label="title"
                :class="{ 'is-jumpable': isJumpable(source) }"
                :role="isJumpable(source) ? 'button' : undefined"
                :tabindex="isJumpable(source) ? 0 : undefined"
                @click="isJumpable(source) && emit('open-source', source)"
                @keydown.enter="isJumpable(source) && emit('open-source', source)"
                @keydown.space.prevent="isJumpable(source) && emit('open-source', source)"
              >{{ label }}</span>
            </div>
            <ChatCopyButton v-if="canCopy(msg, index)" :content="msg.content" />
          </div>
        </div>
      </div>
    </div>

    <button v-if="!following" type="button" class="back-to-bottom" aria-label="回到底部" @click="scrollToBottom(true)">回到底部 ↓</button>
    <div class="composer-wrap">
      <div class="chat-input-area">
        <div v-if="pendingContext.length" class="context-chips">
          <div v-for="(ctx, i) in pendingContext" :key="i" class="context-chip" :title="ctx">
            <el-icon aria-hidden="true"><Document /></el-icon>
            <span class="chip-text">{{ ctx.slice(0, 60) }}{{ ctx.length > 60 ? '…' : '' }}</span>
            <button type="button" class="chip-close" aria-label="移除上下文" @click="removeContext(i)"><el-icon><Close /></el-icon></button>
          </div>
        </div>
        <el-input
          ref="inputRef"
          v-model="input"
          type="textarea"
          :autosize="{ minRows: 2, maxRows: 6 }"
          resize="none"
          name="chat-message"
          autocomplete="off"
          :disabled="!conversation"
          placeholder="向论文提问…"
          aria-label="输入问题"
          aria-description="Enter 发送，Shift + Enter 换行"
          @keydown.enter="handleEnter"
        />
        <ChatComposerFooter :starters="starterQuestions" :disabled="!conversation?.documentIds.length || loading || isRunActive" @choose="choosePrompt">
          <ChatProfileSelect :profiles="chatStore.profiles" :model-value="chatStore.chatProfile?.id || ''" :disabled="loading || isRunActive" @update:model-value="chatStore.setChatProfileId($event)" />
          <template #privacy>
            <p>问题、相关对话和选中的论文片段会发送给模型服务。</p>
            <p>启用 JEV 时，检索问题和候选片段也会发送给该服务。</p>
          </template>
          <template #actions>
            <button v-if="isRunActive" type="button" class="stop-button" aria-label="停止生成" @click="stopRun">停止</button>
            <button
              v-else type="button" class="send-btn send-button" :class="{ 'is-loading': loading }"
              :disabled="loading || !input.trim() || !conversation" :aria-busy="loading"
              aria-label="发送消息" title="Enter 发送，Shift + Enter 换行" @click="send"
            >
              <Loading v-if="loading" class="is-loading" aria-hidden="true" />
              <UiIcon v-else name="send" />
            </button>
          </template>
        </ChatComposerFooter>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { useChatScroll } from '../utils/chatScroll'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { Document, Close, Loading } from '@element-plus/icons-vue'
import { useChatStore, type Conversation, type Message } from '../stores/chat'
import { useDocumentStore } from '../stores/document'
import MarkdownContent from './MarkdownContent.vue'
import ChatAvatar from './ChatAvatar.vue'
import ChatComposerFooter from './ChatComposerFooter.vue'
import ChatCopyButton from './ChatCopyButton.vue'
import ChatProfileSelect from './ChatProfileSelect.vue'
import UiIcon from './UiIcon.vue'
import { useChatDraftStore } from '../stores/chatDrafts'
import { isLegacyAbstractContext, LEGACY_ABSTRACT_NOTICE } from '../utils/chatContext'
import { dedupeSourceRefs, isJumpable, type SourceRef } from '../utils/sourceRef'

const props = defineProps<{ conversation: Conversation | null }>()
const emit = defineEmits<{ (e: 'create'): void; (e: 'open-source', ref: SourceRef): void }>()
const chatStore = useChatStore()
const documentStore = useDocumentStore()
const router = useRouter()
const retrying = ref('')
const continuing = ref('')

const legacyAbstracts = computed(() => {
  let legacyQuestion = false
  return (props.conversation?.messages ?? []).map(message => {
    if (message.role === 'user') {
      legacyQuestion = isLegacyAbstractContext(message.context)
      return false
    }
    return legacyQuestion || isLegacyAbstractContext(message.context)
  })
})

function canCopy(message: Message, index: number) {
  return message.role === 'assistant' && !!message.content && !legacyAbstracts.value[index]
    && !message.streaming && message.runStatus !== 'preparing' && message.runStatus !== 'streaming'
}

const sourceChips = computed(() => {
  const messages = props.conversation?.messages ?? []
  // 选中的论文会变化，历史回答引用过的论文也参与区分。
  const ids = new Set(props.conversation?.documentIds)
  for (const message of messages) {
    for (const source of message.sources ?? []) {
      if (source.documentId) ids.add(source.documentId)
    }
  }
  const papers = new Map<string, { full: string, short: string }>()
  if (ids.size > 1) {
    for (const id of ids) {
      const paper = documentStore.getDocument(id)
      // 即使标题相同或截断后重名，也可按会话内的论文序号区分。
      const full = `${papers.size + 1}. ${paper?.title.trim() || paper?.sourceName || id}`
      const chars = Array.from(full)
      papers.set(id, { full, short: chars.length > 24 ? chars.slice(0, 24).join('') + '…' : full })
    }
  }
  return messages.map(message => dedupeSourceRefs(message.sources ?? []).map(source => {
    const paper = source.documentId && papers.get(source.documentId)
    return {
      source,
      label: paper ? `${paper.short} · ${source.label}` : source.label,
      title: paper ? `${paper.full} · ${source.label}` : undefined,
    }
  }))
})

const draftStore = useChatDraftStore()
const input = computed({
  get: () => props.conversation ? draftStore.read(props.conversation.id)?.input ?? '' : '',
  set: value => { if (props.conversation) draftStore.setInput(props.conversation.id, value) },
})
const inputRef = ref<{ focus: () => void }>()
const starterQuestions = [
  { label: '概括核心贡献', question: '这篇论文解决了什么问题？请概括它的核心贡献。' },
  { label: '解释研究方法', question: '请解释这篇论文的研究方法，以及方法背后的关键假设。' },
  { label: '分析局限与启发', question: '这篇论文有哪些局限？有哪些值得进一步研究的方向？' },
]

function choosePrompt(question: string) {
  input.value = input.value ? input.value + '\n' + question : question
  inputRef.value?.focus()
}
const loading = computed(() => !!props.conversation && draftStore.sending.has(props.conversation.id))
const messagesRef = ref<HTMLElement>()
const { following, onScroll, scrollToBottom } = useChatScroll(messagesRef)
const pendingContext = computed(() => props.conversation
  ? draftStore.read(props.conversation.id)?.contexts.map(context => context.text) ?? [] : [])
const preparationLabel = computed(() => {
  const preparing = props.conversation?.documentIds.some(id => chatStore.indexingPapers.has(id))
  if (!preparing) return '正在生成回答'
  return '正在准备论文索引…'
})
const isRunActive = computed(() => props.conversation?.messages.some(m => m.runStatus === 'preparing' || m.runStatus === 'streaming') ?? false)
const displayMessages = computed<Message[]>(() => {
  const messages = props.conversation?.messages ?? []
  const last = messages.at(-1)
  // 保存问题时先显示临时行，助手消息一旦创建就由它在原位显示进度。
  if (!loading.value || isRunActive.value || last?.role !== 'user') return messages
  return [...messages, { id: 'pending-' + last.id, role: 'assistant', content: '', timestamp: last.timestamp, runStatus: 'preparing' }]
})

async function stopRun() {
  if (props.conversation) await chatStore.stopConversationRun(props.conversation.id)
}

function addContext(text: string) {
  if (props.conversation) draftStore.addContext(props.conversation.id, text)
}

function removeContext(index: number) {
  if (props.conversation) draftStore.removeContext(props.conversation.id, index)
}
defineExpose({ addContext })

watch(() => props.conversation?.id, () => { void scrollToBottom(true) }, { immediate: true })
watch(() => [props.conversation?.messages.length, props.conversation?.messages.at(-1)?.content.length], () => { void scrollToBottom() })

function handleEnter(event: KeyboardEvent) {
  // Enter confirms the current candidate while an IME is composing. It must
  // not submit the message until composition has finished.
  if (event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  send()
}

async function retry(msg: { id: string, error?: string }) {
  if (retrying.value || !props.conversation) return
  retrying.value = msg.id
  try {
    await chatStore.retryMessage(props.conversation.id, msg.id)
  } catch (error) {
    // 启动前的校验失败保留原回答，只有未在失败卡显示的错误需要提示。
    const message = error instanceof Error ? error.message : '重试失败，请稍后再试'
    if (msg.error !== message) ElMessage.error(message)
  } finally {
    retrying.value = ''
  }
}

async function continueMsg(msg: { id: string }) {
  if (continuing.value || !props.conversation) return
  continuing.value = msg.id
  try {
    await chatStore.continueMessage(props.conversation.id, msg.id)
  } catch (error) {
    // 续写失败不动原回答，截断条仍在可再点；这里只兜底提示，避免静默失败
    ElMessage.error(error instanceof Error ? error.message : '继续失败，请稍后重试')
  } finally {
    continuing.value = ''
  }
}

async function send() {
  if (loading.value || isRunActive.value) return
  if (!input.value.trim() || !props.conversation) {
    if (!props.conversation) ElMessage.warning('请先选择或创建对话')
    return
  }
  const conversation = props.conversation
  const submitted = draftStore.read(conversation.id)!
  const context = submitted.contexts.map(item => item.text).join('\n---\n')
  const message = submitted.input.trim()
  const previousMessages = new Set(conversation.messages.map(item => item.id))
  draftStore.setSending(conversation.id, true)
  void scrollToBottom(true)

  try {
    await chatStore.sendMessage(conversation.id, message, context || undefined, () => {
      draftStore.consume(conversation.id, submitted)
    })
  } catch (error) {
    // A failure card for this request is the feedback; persistence failures need a toast.
    const recorded = conversation.messages.some(m => !previousMessages.has(m.id) && m.role === 'assistant' && m.error)
    if (!recorded) ElMessage.error(error instanceof Error ? error.message : '请求失败，请稍后重试')
  } finally {
    draftStore.setSending(conversation.id, false)
    if (props.conversation?.id === conversation.id) await scrollToBottom()
  }
}
</script>

<style scoped>
.chat-empty { height: 100%; display: grid; place-items: center; }
.preparation-status { font-size: 12px; color: var(--text-secondary); }
.msg-error { margin-top: 10px; padding: 10px 12px; border: 1px solid var(--danger-dim); border-radius: 8px; background: var(--danger-dim); }
.msg-error-text { font-size: 12px; line-height: 1.7; color: var(--danger); overflow-wrap: anywhere; }
.msg-error-actions { display: flex; gap: 8px; margin-top: 8px; }
.msg-run-status { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 12px; color: var(--text-muted); }
.msg-sources { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; color: var(--text-muted); min-width: 0; }
.msg-truncated { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 12px; color: var(--gold); }
.sources-label { display: flex; align-items: center; gap: 4px; color: var(--pine); }
.sources-label span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.source-chip { padding: 3px 4px; border-radius: 5px; overflow-wrap: anywhere; }
.source-chip.is-jumpable { color: var(--pine); cursor: pointer; }
.source-chip.is-jumpable:hover { background: var(--bg-question); }
.context-chips { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 0 8px; max-height: 20vh; overflow: auto; }
.context-chip { display: flex; align-items: center; gap: 6px; padding: 3px 7px; background: var(--gold-dim); border-radius: 5px; font-size: 12px; color: var(--gold); max-width: 100%; }
.chip-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.chip-close { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; flex-shrink: 0; border: 0; background: transparent; color: inherit; cursor: pointer; border-radius: 4px; }
.chip-close:hover { color: var(--danger); }
</style>
