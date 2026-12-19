<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { ArrowDown, Check, Link, Lock, Refresh } from '@element-plus/icons-vue'
import { useChatStore } from '../stores/chat'
import { isSystemOneKeyMissing, validateSag2DecisionConfig, type Sag2DecisionConfig } from '../utils/sag2/decisionConfig'
import { aliBase, decisionEndpoint, matchingProfiles, platformFor, platforms, providers, resolveDecision, type Platform } from '../utils/sag2/decisionProviders'
import { probeSystemOneCapabilities } from '../utils/sag2/systemOneDecision'
import ConnectionPulse from './ConnectionPulse.vue'
import DecisionMark from './DecisionMark.vue'

const emit = defineEmits<{ saved: [] }>()
const chatStore = useChatStore()
const draft = ref({ ...chatStore.sag2DecisionConfig })
const platform = ref<Platform>('custom')
const workspace = ref('')
const menu = ref(false)
const platformButton = ref<HTMLButtonElement>()
const saving = ref(false)
const testing = ref(false)
const rebuildingIndexes = ref(false)
const result = ref<{ ok: boolean; message: string }>()
const busy = computed(() => saving.value || rebuildingIndexes.value)
const candidates = computed(() => platform.value === 'custom' ? [] : matchingProfiles(draft.value.baseUrl, chatStore.profiles))
const resolved = computed(() => resolveDecision(draft.value, chatStore.profiles))
const dirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(chatStore.sag2DecisionConfig))
let controller: AbortController | undefined

function reset() {
  draft.value = { ...chatStore.sag2DecisionConfig }
  platform.value = draft.value.custom ? 'custom' : platformFor(draft.value.baseUrl)
  workspace.value = platform.value === 'ali' ? new URL(draft.value.baseUrl).hostname.split('.')[0] : ''
  menu.value = false
  result.value = undefined
}
reset()
watch(() => chatStore.sag2DecisionConfig, (_, previous) => {
  if (JSON.stringify(draft.value) === JSON.stringify(previous)) reset()
})
watch([resolved, workspace], () => {
  controller?.abort()
  testing.value = false
  result.value = undefined
}, { flush: 'sync' })
onBeforeUnmount(() => controller?.abort())
defineExpose({ busy, dirty, reset })

const endpoints = computed(() => [
  decisionEndpoint(chatStore.chatProfile),
  ...chatStore.profiles.map(decisionEndpoint),
].filter(Boolean))
function available(p: Platform) {
  return endpoints.value.filter(url => platformFor(url) === p)
}
function useSource(id?: string) {
  draft.value.apiKey = ''
  if (id) draft.value.keyProfileId = id
  else delete draft.value.keyProfileId
}
function reuse() {
  const list = candidates.value
  useSource(list.find(p => p.id === chatStore.chatProfileId)?.id ?? list[0]?.id)
}
function address(url: string) {
  draft.value.baseUrl = url
  reuse()
}
function escapeMenu(event: KeyboardEvent) {
  if (!menu.value) return
  event.stopPropagation()
  menu.value = false
  platformButton.value?.focus()
}
function closeMenu(event: FocusEvent) {
  const picker = event.currentTarget as HTMLElement
  if (!picker.contains(event.relatedTarget as Node | null)) menu.value = false
}
function choose(p: Platform) {
  menu.value = false
  platform.value = p
  const { baseUrl, model } = providers[p]
  const url = available(p)[0] || baseUrl
  workspace.value = p === 'ali' && url ? new URL(url).hostname.split('.')[0] : ''
  draft.value = { mode: 'jev', baseUrl: url, model, apiKey: '', ...(p === 'custom' ? { custom: true } : {}) }
  reuse()
}
function independent() {
  if (draft.value.mode === 'jev') return
  if (!dirty.value && chatStore.sag2DecisionStatus === 'missing') {
    choose(endpoints.value.length ? platformFor(endpoints.value[0]) : 'ali')
  } else {
    draft.value.mode = 'jev'
    if (!draft.value.apiKey && !draft.value.keyProfileId) reuse()
  }
}
function checked() {
  if (platform.value === 'ali' && !draft.value.baseUrl) throw new Error('请填写有效的北京业务空间 ID')
  if (!draft.value.model.trim()) throw new Error('请填写决策模型')
  const config = validateSag2DecisionConfig(draft.value)
  if (isSystemOneKeyMissing(resolveDecision(config, chatStore.profiles))) {
    throw new Error(config.keyProfileId ? '原对话密钥不可用，请重新选择或单独填写' : '请填写 API Key')
  }
  return config
}
function fail(error: unknown) {
  result.value = { ok: false, message: error instanceof Error ? error.message : '操作失败，请重试' }
}
async function probe() {
  const request = new AbortController()
  controller = request
  result.value = undefined
  testing.value = true
  try {
    const capabilities = await probeSystemOneCapabilities(resolveDecision(checked(), chatStore.profiles), {
      signal: request.signal,
    })
    if (request.signal.aborted) return
    if (!capabilities.noul) throw new Error(capabilities.errors.noul ?? 'JEV noul 测试失败。')
    if (!capabilities.choice) {
      throw new Error('noul 测试通过，四选项 choice 证据审核测试失败。' + (capabilities.errors.choice ?? ''))
    }
    result.value = { ok: true, message: '连接成功，支持 noul 和四选项 choice。' + (capabilities.detail ?? '') }
  } catch (error) {
    if (!request.signal.aborted) fail(error)
  } finally {
    if (request === controller) testing.value = false
  }
}
async function save() {
  if (busy.value || testing.value) return
  saving.value = true
  try {
    const config = draft.value.mode === 'chat' ? { ...chatStore.sag2DecisionConfig, mode: 'chat' as const } : checked()
    await chatStore.setSag2DecisionConfig(config)
    reset()
    emit('saved')
  } catch (error) { fail(error) }
  finally { saving.value = false }
}
async function onContextLimitChange(event: Event) {
  const input = event.target as HTMLInputElement
  try { await chatStore.setRetrievalContextChars(input.valueAsNumber) }
  catch (e) {
    input.value = String(chatStore.retrievalContextChars)
    ElMessage.error(e instanceof Error ? e.message : '保存失败')
  }
}

async function onRebuildIndexes() {
  rebuildingIndexes.value = true
  try {
    const { rebuilt, errors } = await chatStore.rebuildAllIndexes()
    if (errors.length) ElMessage.warning(`已重建 ${rebuilt} 篇，${errors.length} 篇失败：${errors[0]}`)
    else ElMessage.success(`已重建 ${rebuilt} 篇论文索引`)
  } catch (e) { ElMessage.error(e instanceof Error ? e.message : '重建失败，请重试') }
  finally { rebuildingIndexes.value = false }
}

</script>

<template>
  <section class="decision" data-test="ek5-settings">
    <div class="body">
      <div class="line top">
        <h2>论文检索</h2>
        <div class="modes" data-test="sag2-mode">
          <button :aria-pressed="draft.mode === 'chat'" @click="draft.mode = 'chat'">跟随对话模型</button>
          <button :aria-pressed="draft.mode === 'jev'" @click="independent">独立决策模型</button>
        </div>
      </div>
      <p v-if="chatStore.sag2DecisionStatus === 'invalid'" class="error">原决策配置无效，请重新保存。</p>
      <form v-if="draft.mode === 'jev'" class="sag2-decision-form" @submit.prevent="save">
        <div class="pair">
          <div class="picker" @focusout="closeMenu" @keydown.esc="escapeMenu">
            服务平台
            <button ref="platformButton" type="button" class="field" data-test="platform" :aria-expanded="menu" @click="menu = !menu">
              <DecisionMark :platform="platform" />{{ providers[platform].name }}<ArrowDown class="right" />
            </button>
            <div v-if="menu" class="menu">
              <button v-for="p in platforms" :key="p" type="button" :data-platform="p" @click="p === platform ? menu = false : choose(p)">
                <DecisionMark :platform="p" />{{ providers[p].name }}
                <small class="right">{{ available(p).length ? '可复用 Key' : '' }}</small><Check v-if="platform === p" />
              </button>
            </div>
          </div>
          <label data-test="sag2-model">决策模型
            <input v-model="draft.model" :readonly="platform === 'edge'" class="field" placeholder="模型 ID" spellcheck="false" />
          </label>
        </div>
        <label v-if="platform === 'ali'">业务空间 ID
          <span class="field"><input v-model="workspace" placeholder="ws-…" spellcheck="false" @input="address(aliBase(($event.target as HTMLInputElement).value.trim()))" /><small>北京</small></span>
          <small class="url"><Lock />{{ draft.baseUrl || '北京 · 兼容模式' }}</small>
        </label>
        <label v-else data-test="sag2-base-url">{{ platform === 'custom' ? 'Base URL' : '服务地址' }}
          <span class="field"><Lock v-if="platform !== 'custom'" />
            <input :value="draft.baseUrl" :readonly="platform !== 'custom'" placeholder="https://api.example.com/v1" spellcheck="false"
              @input="address(($event.target as HTMLInputElement).value)" />
          </span>
        </label>
        <div data-test="sag2-api-key">
          <div class="line">API Key
            <button v-if="draft.keyProfileId" type="button" @click="useSource()">单独填写</button>
            <button v-else-if="candidates.length" type="button" @click="reuse">复用对话密钥</button>
          </div>
          <div v-if="draft.keyProfileId" class="field linked">
            <Link />
            <select v-model="draft.keyProfileId" aria-label="复用对话密钥">
              <option v-if="!resolved.apiKey" disabled :value="draft.keyProfileId">原对话密钥不可用</option>
              <option v-for="p in candidates" :key="p.id" :value="p.id">{{ p.name }} / {{ p.model }}</option>
            </select>
            <small v-if="resolved.apiKey">自动复用</small>
          </div>
          <input v-else v-model="draft.apiKey" class="field" aria-label="API Key" type="password" autocomplete="new-password" placeholder="粘贴 API Key" />
        </div>
        <div class="probe">
          <button type="button" data-test="sag2-probe" :disabled="testing || saving" @click="probe">
            <ConnectionPulse />{{ testing ? '测试中…' : '测试连接' }}
          </button>
          <span v-if="result" role="status" class="jev-result" :class="{ error: !result.ok }">{{ result.message }}</span>
          <span v-else-if="!dirty && chatStore.sag2DecisionStatus === 'missing-key'" class="error" role="status">
            {{ draft.keyProfileId ? '请重新选择密钥来源或单独填写' : '请补充 API Key' }}
          </span>
        </div>
      </form>
      <p v-else-if="result" class="error" role="status">{{ result.message }}</p>
      <div class="limits">
        <label class="line">参考内容上限
          <span class="field"><input type="number" min="4000" max="1000000" :value="chatStore.retrievalContextChars"
            @change="onContextLimitChange" /><small>字符</small></span>
        </label>
        <div class="line">本地论文索引
          <button data-test="rebuild-ek5" :disabled="busy" @click="onRebuildIndexes"><Refresh />{{ rebuildingIndexes ? '重建中…' : '重建索引' }}</button>
        </div>
      </div>
    </div>
    <footer class="line">
      <small v-if="draft.mode === 'jev'"><Lock />检索时，问题和候选段落将发送至{{ providers[platform].name }}。</small>
      <button class="right" data-test="sag2-save" :disabled="busy || testing" @click="save">保存并返回</button>
    </footer>
  </section>
</template>

<style scoped>
.decision { display: flex; flex-direction: column; height: 100%; min-height: 0; min-width: 0; padding-inline: clamp(18px, 3vw, 40px); font-size: 14px; }
.body { overflow: auto; flex: 1; padding: 24px 3px 12px; }
.line, button, .field, small, .probe, .modes { display: flex; align-items: center; gap: 9px; }
.line { justify-content: space-between; }
.top { margin-bottom: 21px; flex-wrap: wrap; }
h2 { margin: 0; font-size: 21px; }
svg { width: 18px; height: 18px; flex: none; }
.right { margin-left: auto; }
button, input, select { font: inherit; color: inherit; border: 0; min-width: 0; background: transparent; padding: 0; }
button { cursor: pointer; white-space: nowrap; font-size: 13px; color: var(--pine); }
button:hover { filter: brightness(.8); }
button:disabled { opacity: .55; cursor: default; }
.modes { padding: 3px; background: var(--soft); border-radius: 10px; gap: 0; }
.modes button { padding: 8px 15px; border-radius: 7px; color: var(--gray); }
.modes [aria-pressed=true] { background: white; box-shadow: 0 1px 5px #26352821; color: var(--pine); font-weight: 600; }
form, .limits { display: grid; gap: 14px; font-size: 13px; font-weight: 550; }
.pair { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 20px; }
.field { width: 100%; margin-top: 7px; height: 42px; border: 1px solid #dce0d9; border-radius: 9px; padding: 0 13px; font-weight: 400; font-size: 14px; color: #252f2c; }
.field:focus-within, button:focus-visible { outline: 2px solid #689482; }
input, select { width: 100%; outline: none; }
input, input.field { font: 13px ui-monospace, monospace; }
.picker { position: relative; }
.picker svg { width: 21px; height: 21px; }
.picker .right, small svg { width: auto; height: 14px; }
.menu { position: absolute; z-index: 2; top: calc(100% + 5px); width: 100%; min-width: 248px; background: white; padding: 5px; border: 1px solid var(--edge); box-shadow: 0 10px 28px #202c2521; border-radius: 11px; }
.menu button { color: inherit; padding: 10px; border-radius: 7px; width: 100%; }
.menu button:hover, .menu button:focus { background: var(--soft); }
.menu small, .linked small, .linked, .probe { color: var(--pine); }
.linked { background: #f2f8f5; border-color: #d8e8e0; }
small { font-weight: 400; color: var(--gray); font-size: 12px; white-space: nowrap; gap: 6px; }
.url { margin-top: 6px; white-space: normal; overflow-wrap: anywhere; user-select: text; }
.probe { font-weight: 400; user-select: text; gap: 16px; }
.probe button { color: inherit; border: 1px solid #a6bbae; padding: 7px 14px; border-radius: 8px; }
.error { color: #ac4133; }
.limits { border-top: 1px solid var(--edge); margin-top: 17px; padding-top: 14px; font-size: 14px; font-weight: 400; }
.limits .field { width: 154px; height: 36px; margin: 0; }
.limits input { text-align: right; }
footer { border-top: 1px solid var(--edge); padding: 16px 0; }
footer small { white-space: normal; }
footer button { background: var(--wood); color: white; font-size: 14px; font-weight: 600; padding: 10px 20px; border-radius: 9px; }
@media (max-width: 620px) {
  .pair { grid-template-columns: 1fr; }
  .modes button { padding: 7px 10px; }
}
</style>
