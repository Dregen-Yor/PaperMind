<template>
  <el-dialog :model-value="true" title="设置" class="connection-dialog" modal-class="connection-overlay"
    :transition="{ name: 'settings', css: false }"
    align-center append-to-body :show-close="false" :before-close="close" @closed="settingsOpen = false">
    <div class="window">
      <header class="row">
        <button @click="back"><Back />返回</button>
        <button class="right" aria-label="关闭设置" @click="close"><Close /></button>
      </header>
      <div id="columns" :class="{ other: tab !== 'services' }" :data-stage="stage">
        <nav>
          <h2>设置</h2>
          <button v-for="item in tabs" :key="item.id" :class="{ on: tab === item.id }" @click="navigate(item.id)">
            <component :is="item.icon" />{{ item.name }}
          </button>
        </nav>
        <template v-if="tab === 'services'">
          <aside id="services">
            <div class="search row">
              <Search /><input v-model="query" aria-label="搜索服务" placeholder="搜索模型服务…" />
              <button id="filter" title="仅看已配置" aria-label="仅看已配置" :aria-pressed="configured" @click="configured = !configured"><Filter /></button>
            </div>
            <div id="list">
              <template v-for="group in groups" :key="group.name">
                <div class="group">{{ group.name }}</div>
                <button v-for="item in group.items" :key="item.id || item.name"
                  :class="{ on: item.id ? item.id === draft.id : !draft.id && !draft.custom && item.name === draft.name }"
                  :title="item.baseUrl" @click="edit(item)">
                  <img v-if="logo(item)" :src="logo(item)" alt="" /><Connection v-else />
                  <span class="cut">{{ item.name }}</span><span v-if="ready(item)" class="dot right" title="已配置" />
                </button>
              </template>
              <p v-if="!groups.length" class="note">没有匹配的服务</p>
            </div>
            <button class="outline" @click="edit(blank())"><Plus />添加服务</button>
          </aside>
          <div id="detail" ref="detail">
            <div class="row hero">
              <img v-if="logo(draft)" :src="logo(draft)" alt="" /><Connection v-else />
              <h1 class="cut">{{ draft.name || '添加自定义服务' }}</h1>
              <span v-if="draft.id && !dirty && ready(draft)" class="badge right row"><span class="dot" />已配置</span>
            </div>
            <button v-if="!draft.custom" class="outline" data-copy-preset @click="copyPreset">复制为自定义服务（不复制密钥）</button>
            <div v-if="draft.custom" class="pair block">
              <div><label for="service-name">服务名称</label><div class="field"><input id="service-name" v-model="draft.name" maxlength="64" placeholder="自定义服务" /></div></div>
              <div><label for="protocol">接口协议</label><div class="field"><select id="protocol" v-model="draft.provider" @change="resetTarget">
                <option value="openai">OpenAI 兼容</option><option value="anthropic">Anthropic 兼容</option><option value="ollama">Ollama</option>
              </select></div></div>
            </div>
            <div class="block">
              <label for="base-url">{{ draft.custom ? 'Base URL' : '服务地址' }}</label>
              <div class="field">
                <Link v-if="editableUrl" /><Lock v-else />
                <input id="base-url" v-model="draft.baseUrl" :readonly="!editableUrl" autocomplete="off" spellcheck="false"
                  placeholder="https://api.example.com/v1" @input="resetTarget" />
              </div>
            </div>
            <div v-if="draft.provider !== 'ollama'" class="block">
              <label for="service-key">API Key</label>
              <div class="field">
                <input id="service-key" v-model="draft.apiKey" type="password" autocomplete="new-password" placeholder="粘贴 API Key" @input="invalidate" />
                <button v-if="draft.apiKey" @click="draft.apiKey = ''; invalidate()">清除</button>
              </div>
            </div>
            <div class="divider row">
              <b>可选模型</b><small>已启用 {{ enabled.length }}</small>
              <button class="green right" :disabled="loading" @click="discover()"><Refresh />{{ loading && !checking ? '获取中…' : '获取模型' }}</button>
              <button class="green" data-test="probe-connection" :disabled="loading" @click="discover(true)">
                <ConnectionPulse />{{ loading && checking ? '测试中…' : '测试连接' }}
              </button>
            </div>
            <p class="status" role="status">{{ status }}</p>
            <input v-if="known.length > 8" v-model="filter" class="field block" placeholder="搜索模型 ID" />
            <div class="models">
              <div v-for="model in filtered" :key="model" class="model row">
                <img v-if="logo(draft, model)" :src="logo(draft, model)" alt="" /><Cpu v-else />
                <span class="cut" :title="model">{{ model }}</span>
                <button class="toggle right" role="switch" :aria-label="model" :aria-checked="enabled.includes(model)" @click="toggle(model)" />
                <button class="delete" :aria-label="'移除 ' + model" title="从列表移除" @click="forget(model)"><Delete /></button>
              </div>
            </div>
            <div v-if="manual" class="field">
              <input ref="modelInput" v-model.trim="modelId" placeholder="输入模型 ID" @keydown.enter.prevent="include" />
              <button @click="include">添加</button>
              <button @click="manual = false; modelId = error = ''">取消</button>
            </div>
            <button v-else class="green add" @click="manual = true; nextTick(() => modelInput?.focus())"><Plus />手动添加</button>
            <details :key="draft.id || draft.baseUrl">
              <summary>高级参数</summary>
              <div class="pair">
                <label>回答发散度<input v-model.number="draft.temperature" class="field" type="number" min="0" max="2" step="0.1" /></label>
                <label>输出上限（0 不限）<input v-model.number="draft.maxTokens" class="field" type="number" min="0" :max="MAX_TOKENS_LIMIT" /></label>
              </div>
              <label v-if="draft.provider !== 'openai'">Top K（0 不限）<input v-model.number="draft.topK" class="field" type="number" min="0" /></label>
              <label>系统提示词<textarea v-model="draft.systemPrompt" rows="4" /></label>
              <div class="row templates">
                <button v-for="item in PROMPT_TEMPLATES" :key="item.name" class="green" @click="draft.systemPrompt = item.prompt">{{ item.name }}</button>
              </div>
            </details>
            <div class="save row">
              <button v-if="draft.id" class="delete" title="删除服务" aria-label="删除服务" @click="remove"><Delete /></button>
              <small role="alert" class="error">{{ error }}</small>
              <button v-if="dirty" class="green" :disabled="saving" @click="load(original)">撤销修改</button>
              <button class="primary" :disabled="saving" @click="save">保存并返回</button>
            </div>
          </div>
        </template>
        <div v-else-if="tab === 'default'" id="detail">
          <h1>默认模型</h1>
          <p class="note">聊天框中切换的模型也会作为下次默认选择。</p>
          <p v-if="!services.some(ready)" class="note">尚未启用模型。请先选择服务、配置连接并启用至少一个模型。</p>
          <ModelChoices v-else :profiles="services.filter(ready)" :model-value="store.chatProfileId" />
          <button class="green add" @click="navigate('services')"><Connection />管理模型服务</button>
        </div>
        <DecisionSettings v-else-if="tab === 'retrieval'" v-show="stage !== 'nav' || !narrow"
          ref="decision" @saved="settingsOpen = false" />
        <SettingsView v-else v-show="stage !== 'nav' || !narrow" ref="legacy" :section="tab" />
      </div>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, ref, nextTick, onBeforeUnmount, defineAsyncComponent } from 'vue'
import { Back, Close, Search, Filter, Plus, Connection, Box, Reading, Folder, Link, Lock, Refresh, Cpu, Delete } from '@element-plus/icons-vue'
import { ElMessageBox, ElMessage } from 'element-plus'
import ConnectionPulse from './ConnectionPulse.vue'
import ModelChoices from './ModelChoices.vue'
import { settingsOpen } from '../composables/useSettingsWindow'
import { PROMPT_TEMPLATES, ChatProfileActivationError, DEFAULT_PROFILE, isFactoryProfile, MAX_TOKENS_LIMIT, useChatStore, type LLMProfile } from '../stores/chat'
import { llmProfileError } from '../utils/llmProfile'
import { modelIconUrl } from '../utils/modelIcons'

const DecisionSettings = defineAsyncComponent(() => import('./DecisionSettings.vue'))
const decision = ref<InstanceType<typeof DecisionSettings>>()
const SettingsView = defineAsyncComponent(() => import('../views/SettingsView.vue'))
const store = useChatStore()
const legacy = ref<InstanceType<typeof SettingsView>>()
const tabs = [
  { id: 'services', name: '模型服务', icon: Connection },
  { id: 'default', name: '默认模型', icon: Box },
  { id: 'retrieval', name: '论文检索', icon: Reading },
  { id: 'data', name: '数据管理', icon: Folder },
] as const
type Tab = typeof tabs[number]['id']
const tab = ref<Tab>('services')
const stage = ref('list')
const media = window.matchMedia('(max-width:805px)')
const narrow = ref(media.matches)
function resize() { narrow.value = media.matches }
media.addEventListener('change', resize)
onBeforeUnmount(() => media.removeEventListener('change', resize))

function blank(): LLMProfile {
  return { ...DEFAULT_PROFILE, id: '', name: '', baseUrl: '', model: '', custom: true }
}
function preset(name: string, baseUrl: string, provider: LLMProfile['provider'] = 'openai'): LLMProfile {
  return { ...blank(), name, baseUrl, provider, custom: false }
}
const presets = [
  preset('DeepSeek', 'https://api.deepseek.com'),
  preset('OpenAI', 'https://api.openai.com/v1'),
  preset('Anthropic', 'https://api.anthropic.com', 'anthropic'),
  preset('Ollama', 'http://localhost:11434', 'ollama'),
]
function ready(p: LLMProfile) { return !llmProfileError(p) }
function logo(p: LLMProfile, model = '') { return modelIconUrl(p.provider, model, p.baseUrl) }
const pristine = isFactoryProfile
const services = computed(() => {
  const all: LLMProfile[] = store.profiles.filter(p => !pristine(p)).map(p => ({ ...p, custom: true }))
  for (const base of presets) {
    const match = store.profiles.find(p => !p.custom && !pristine(p) && p.name === base.name && p.provider === base.provider
      && (p.baseUrl === base.baseUrl || base.provider === 'ollama'))
    const existing = all.find(p => p.id === match?.id)
    if (existing) existing.custom = false
    else all.push(base)
  }
  return all
})
const query = ref('')
const configured = ref(false)
const groups = computed(() => ['自定义', '官方服务', '本地'].map((name, index) => ({
  name,
  items: services.value.filter(p => (p.custom ? 0 : p.provider === 'ollama' ? 2 : 1) === index
    && (!configured.value || ready(p)) && p.name.toLowerCase().includes(query.value.trim().toLowerCase())),
})).filter(group => group.items.length))
const detail = ref<HTMLElement>()
const modelInput = ref<HTMLInputElement>()
const draft = ref(blank())
const enabled = ref<string[]>([])
const known = ref<string[]>([])
const filter = ref('')
const filtered = computed(() => known.value.filter(id => id.toLowerCase().includes(filter.value.toLowerCase())))
const editableUrl = computed(() => draft.value.custom || draft.value.provider === 'ollama')
const manual = ref(false)
const modelId = ref('')
const status = ref('')
const error = ref('')
const loading = ref(false)
const saving = ref(false)
const baseline = ref('')
const fingerprint = computed(() => JSON.stringify([draft.value, enabled.value, known.value, modelId.value]))
const dirty = computed(() => baseline.value !== fingerprint.value)
let version = 0
function invalidate() {
  version++
  loading.value = false
  error.value = status.value = ''
}
function resetTarget() {
  invalidate()
  draft.value.apiKey = ''
  enabled.value = []
  known.value = []
  filter.value = modelId.value = ''
}
let original: LLMProfile
function load(p: LLMProfile) {
  original = p
  invalidate()
  draft.value = { ...p }
  enabled.value = [...(p.models ?? (p.model ? [p.model] : []))]
  known.value = [...new Set([...enabled.value, ...p.availableModels ?? []])]
  manual.value = false
  filter.value = modelId.value = ''
  baseline.value = fingerprint.value
  if (detail.value) detail.value.scrollTop = 0
}
function current() { return services.value.find(p => p.id === store.chatProfileId) ?? services.value[0] }
load(current())
async function canLeave() {
  if (saving.value || legacy.value?.restoreBusy || decision.value?.busy) return false
  if (!dirty.value && !decision.value?.dirty) return true
  try {
    await ElMessageBox.confirm('离开后将丢弃尚未保存的修改。', '未保存的修改', { confirmButtonText: '放弃修改', cancelButtonText: '继续编辑' })
    decision.value?.reset()
    return true
  } catch { return false }
}
function copyPreset() {
  const { name, provider, baseUrl } = draft.value
  void edit({ ...blank(), name: name + ' 副本', provider, baseUrl, apiKey: '' })
}
async function edit(p: LLMProfile) {
  if (!await canLeave()) return
  load(p)
  stage.value = 'detail'
}
async function navigate(id: Tab) {
  if (!await canLeave()) return
  load(current())
  tab.value = id
  stage.value = id === 'services' ? 'list' : 'detail'
}
async function close() {
  if (await canLeave()) settingsOpen.value = false
}
async function back() {
  if (!narrow.value || stage.value === 'nav') return close()
  if (!await canLeave()) return
  load(current())
  stage.value = stage.value === 'detail' && tab.value === 'services' ? 'list' : 'nav'
}
function forget(model: string) {
  invalidate()
  enabled.value = enabled.value.filter(m => m !== model)
  known.value = known.value.filter(m => m !== model)
  filter.value = ''
}
function toggle(model: string) {
  error.value = ''
  if (enabled.value.includes(model)) enabled.value = enabled.value.filter(m => m !== model)
  else if (connection()) enabled.value.push(model)
}
function include() {
  const id = modelId.value
  if (!id || /[\r\n]/.test(id)) {
    error.value = '请输入有效的模型 ID'
    return
  }
  error.value = ''
  if (!known.value.includes(id)) known.value.unshift(id)
  if (!enabled.value.includes(id)) toggle(id)
  filter.value = modelId.value = ''
  manual.value = false
  status.value = ''
}
function connection() {
  const p = draft.value
  const baseUrl = p.baseUrl.trim().replace(/\/+$/, '')
  const apiKey = p.provider === 'ollama' ? '' : p.apiKey.trim()
  error.value = llmProfileError({ ...p, baseUrl, apiKey, model: 'probe', models: undefined })
  if (!baseUrl) error.value = '请填写服务地址'
  if (/\/(chat\/completions|messages|api\/chat|models)$/i.test(baseUrl)) error.value = '请填写 Base URL，去掉末尾的请求路径'
  if (p.provider === 'anthropic' && /\/v1$/.test(baseUrl)) error.value = 'Anthropic 会自动补全 /v1，请去掉地址末尾的 /v1'
  if (!error.value) return { baseUrl, apiKey, provider: p.provider }
}
const checking = ref(false)
async function discover(checkOnly = false) {
  checking.value = checkOnly
  const target = connection()
  if (!target) return
  invalidate()
  const request = version
  loading.value = true
  try {
    const result = await store.probeLlmProvider(target)
    if (request !== version) return
    if (checkOnly) {
      if (result.ok) status.value = '连接成功'
      else if (result.message.startsWith('API Key 无效')) error.value = 'API Key 无效或无权限'
      else if (result.message.startsWith('服务可达，但未提供模型列表')) status.value = '服务可达，未提供模型列表，无法验证密钥'
      else error.value = '连接测试失败，请检查地址、密钥和网络'
      return
    }
    if (!result.ok || !result.models.length) {
      status.value = result.message.startsWith('API Key 无效') ? 'API Key 无效或无权限' : '未获取到模型，请检查连接或手动添加'
      return
    }
    known.value = [...new Set([...enabled.value, ...known.value, ...result.models])]
    filter.value = ''
    if (!enabled.value.length && result.models.length === 1) toggle(result.models[0])
    status.value = result.message
  } catch {
    if (request === version) error.value = checkOnly ? '连接测试失败' : '未获取到模型，请检查连接或手动添加'
  } finally {
    if (request === version) loading.value = false
  }
}
async function save() {
  if (saving.value) return
  if (modelId.value) include()
  const target = connection()
  if (!target) return
  const { id, ...fields } = draft.value
  const name = fields.name.trim()
  if (!name) { error.value = '请填写服务名称'; return }
  if (!enabled.value.length) { error.value = '请获取并启用模型，或手动添加模型 ID'; return }
  if (!Number.isFinite(fields.temperature) || fields.temperature < 0 || fields.temperature > 2
    || !Number.isSafeInteger(fields.topK) || fields.topK < 0
    || !Number.isInteger(fields.maxTokens) || fields.maxTokens < 0 || fields.maxTokens > MAX_TOKENS_LIMIT) {
    error.value = '请检查高级参数中的数值范围'
    return
  }
  const profile = {
    ...fields, ...target, name, models: [...enabled.value], availableModels: [...known.value],
    model: enabled.value.includes(fields.model) ? fields.model : enabled.value[0],
  }
  invalidate()
  saving.value = true
  try {
    const existing = id || store.profiles.find(pristine)?.id
    if (existing) await store.updateProfile(existing, profile)
    else await store.addProfile(profile)
    settingsOpen.value = false
  } catch (e) {
    if (e instanceof ChatProfileActivationError) {
      ElMessage.warning(e.message)
      settingsOpen.value = false
    } else error.value = '保存失败，请重试'
  } finally { saving.value = false }
}
async function remove() {
  if (saving.value) return
  try {
    await ElMessageBox.confirm(`删除「${draft.value.name}」和它的所有模型？`, '删除服务', { confirmButtonText: '删除', cancelButtonText: '取消' })
  } catch { return }
  saving.value = true
  try {
    await store.removeProfile(draft.value.id)
    load(current())
    stage.value = 'list'
  } catch { error.value = '删除失败，请重试' }
  finally { saving.value = false }
}
</script>

<style>
.el-overlay.connection-overlay { background: #292d2838; }
.el-dialog.connection-dialog {
  width: min(1000px, 95vw);
  padding: 0;
  border-radius: 17px;
  overflow: hidden;
  box-shadow: 0 24px 85px #28251d30, 0 4px 14px #28251d0c;
}
.connection-dialog > .el-dialog__header { display: none; }
</style>

<style scoped>
.window { height: min(650px, 92dvh); color: #282e2b; font: 14px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; }
header { border-bottom: 1px solid var(--edge); }
nav button, #list button { width: 100%; justify-content: start; text-align: left; }
nav .on { color: var(--wood); background: #eae4da; }
#list .on { background: var(--tint); color: var(--pine); }
.models { overflow: auto; max-height: 230px; }
.add { align-self: start; margin: 3px 0 8px; }
.delete, .error { color: #ad4437; }
summary { color: var(--gray); cursor: pointer; font-size: 13px; padding: 10px 0; }
details { margin-bottom: 12px; }
.templates { flex-wrap: wrap; gap: 0; }
textarea { border: 1px solid var(--edge); border-radius: 9px; padding: 10px; width: 100%; resize: vertical; }
.window { --paper: #fcfbf8; --edge: #e5e5de; --soft: #f1f2ed; --ink: #282e2b; --gray: #676e69; --pine: #396b5c; --wood: #74533c; --tint: #e7f0eb; }
button, textarea, input, select { font: inherit; color: inherit; background: transparent; border: 0; min-width: 0; }
input, select { width: 100%; }
button, select { cursor: pointer; }
button, .row, i { display: flex; align-items: center; gap: 9px; }
button { justify-content: center; padding: 7px 9px; border-radius: 8px; white-space: nowrap; }
button:hover { background: var(--soft); }
button:disabled { opacity: .48; cursor: default; }
:focus-visible { outline: 2px solid var(--pine); outline-offset: 2px; }
.right { margin-left: auto; }
i, svg, img { width: 18px; height: 18px; flex: none; }
h1, h2, p { margin: 0; }
small, .caption { color: var(--gray); font-size: 12px; }
.green { color: var(--pine); font-size: 13px; }
header { height: 50px; background: #f9f8f4; color: var(--gray); padding: 0 13px; }
#back { font-size: 14px; }
#columns { display: grid; grid-template-columns: 176px 247px minmax(0,1fr); height: calc(100% - 50px); }
nav, #services, #detail { display: flex; flex-direction: column; min-width: 0; }
nav, #services { border-right: 1px solid var(--edge); min-height: 0; }
nav { background: #f5f4ef; padding: 22px 12px; }
h2 { font-size: 20px; padding: 0 12px; margin-bottom: 21px; }
nav button { padding: 10px 12px; margin-bottom: 5px; gap: 11px; }
nav button.on { font-weight: 600; }
#services { padding: 19px 14px 17px; background: #fcfcf9; }
.search, .outline, .field { border-radius: 9px; background: white; border: 1px solid #dcdfd7; }
.search { padding: 0 5px 0 10px; color: var(--gray); gap: 4px; min-height: 38px; }
.search input { font-size: 13px; outline: none; }
.search:focus-within { border-color: var(--pine); }
.search button { padding: 4px; }
.search svg { width: 16px; }
#filter[aria-pressed=true] { color: var(--pine); background: var(--tint); }
#list { flex: 1; overflow: auto; margin: 12px 0; }
#list button { height: 45px; gap: 11px; margin-bottom: 2px; padding: 8px 11px; }
#list button img { width: 21px; height: 21px; }
.cut { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: #57967b; flex: none; }
.group, .cap { font-size: 12px; color: var(--gray); margin: 16px 10px 6px; }
#list .group:first-child { margin-top: 5px; }
#detail { padding: 21px 30px 12px; overflow: auto; background: #fff; }
h1 { font-size: 19px; font-weight: 600; }
.hero { min-height: 37px; margin-bottom: 12px; gap: 11px; }
.hero img, .hero>svg { width: 28px; height: 28px; }
.hero>svg { color: var(--pine); }
.badge { font-size: 12px; color: var(--pine); white-space: nowrap; gap: 6px; }
label { display: block; font-size: 13px; font-weight: 500; margin-bottom: 6px; }
.field { display: flex; align-items: center; gap: 9px; padding: 0 11px; height: 39px; flex: none; font-size: 13px; }
.field input, .field select { outline: none; padding: 0; }
.field:focus-within { border-color: var(--pine); box-shadow: 0 0 0 3px var(--tint); }
.field button { font-size: 12px; padding: 3px 7px; color: var(--pine); }
.field svg { color: var(--gray); width: 15px; }
.field span { font-family: ui-monospace,monospace; letter-spacing: .8px; white-space: nowrap; overflow: hidden; }
.pair { display: grid; gap: 15px; grid-template-columns: 1fr 1fr; }
.block { margin-bottom: 11px; }
.divider { flex-wrap: wrap; border-top: 1px solid var(--edge); margin: 4px 0 3px; padding-top: 8px; }
.model { gap: 11px; min-height: 37px; font-size: 14px; }
.model img { width: 20px; height: 20px; }
.toggle { width: 32px; height: 19px; border-radius: 14px; background: #d8dcd7; padding: 3px; justify-content: start; flex: none; }
.toggle:after { content: ''; background: white; width: 13px; height: 13px; border-radius: 50%; box-shadow: 0 1px 3px #0002; }
.toggle[aria-checked=true] { background: #4a796b; justify-content: end; }
.toggle:hover { background: #aebbb5; }
.status { font-size: 12px; color: var(--pine); margin-bottom: 6px; }
.save { margin-top: auto; position: sticky; bottom: -12px; background: white; padding: 12px 0; border-top: 1px solid var(--edge); gap: 7px; }
.save small { flex: 1; }
.primary { background: var(--wood); color: white; padding: 8px 17px; font-weight: 500; font-size: 13px; }
.primary:hover { background: #5d402e; }
.note { padding: 12px; color: var(--gray); }
#columns.other { grid-template-columns: 176px 1fr; }
.other #services { display: none; }
@media(max-width:960px){
  #columns { grid-template-columns: 145px 205px minmax(0,1fr); }
  #detail { padding: 18px; }
  nav { padding-inline: 7px; }}
@media(max-width:805px){
  #columns, #columns.other { display: block; }
  nav, #services, #detail { height: 100%; }
  .window { height: 94dvh; }
  #columns:not(.other) #services { display: flex; }
  #columns:not([data-stage=nav]) nav, #columns:not([data-stage=list]) #services, #columns:not([data-stage=detail]) #detail { display: none; }
  .pair { grid-template-columns: 1fr; gap: 10px; }
  .model { font-size: 13px; }
  #detail { padding: 16px; }
  .field { gap: 4px; }
  .hero { margin-bottom: 12px; }

 }
#detail > * { flex-shrink: 0; }
.status:empty { display: none; }
</style>
