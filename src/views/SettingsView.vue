<template>
  <div class="settings-view">
    <header class="view-header">
      <h1 class="font-display">设置</h1>
      <p class="header-desc">管理你的阅读模型与本地数据。</p>
    </header>

    <div class="settings-body">

      <!-- ── LLM 配置列表 ── -->
      <section class="settings-card">
        <div class="card-title-row">
          <div>
            <h3>模型配置</h3>
            <p class="card-desc">配置用于论文问答的模型，随时切换使用。</p>
          </div>
          <el-button data-test="add-profile" type="primary" size="small" @click="openNew">
            <el-icon><Plus /></el-icon> 新增配置
          </el-button>
        </div>

        <div class="profile-list">
          <div
            v-for="p in profiles"
            :key="p.id"
            class="profile-row"
            :class="{ 'is-chat': chatProfileId === p.id }"
          >
            <div class="profile-info">
              <span class="profile-name">{{ p.name }}</span>
              <span class="profile-sub">{{ p.provider }} · {{ p.model }}</span>
              <div class="profile-badges">
                <span v-if="chatProfileId === p.id" class="badge badge-chat">对话</span>

              </div>
            </div>
            <div class="profile-actions">
              <el-button size="small" plain @click="openEdit(p)">编辑</el-button>
              <el-tooltip content="至少保留一个配置" placement="top" :disabled="profiles.length > 1">
                <span class="tooltip-wrap">
                  <el-button
                    size="small"
                    plain
                    :disabled="profiles.length <= 1"
                    @click="doRemove(p.id)"
                  >删除</el-button>
                </span>
              </el-tooltip>
            </div>
          </div>
        </div>
      </section>

      <!-- ── 默认选择 ── -->
      <section class="settings-card">
        <h3>默认使用配置</h3>
        <p class="card-desc">选择用于回答问题的模型，选择后自动保存。</p>

        <div class="setting-row">
          <label>对话</label>
          <el-select v-model="chatProfileIdLocal" aria-label="默认对话模型" :loading="savingChatProfile" :disabled="savingChatProfile" @change="saveChatProfileSelection" style="width:240px">
            <el-option v-for="p in profiles" :key="p.id" :label="p.name" :value="p.id" />
          </el-select>
        </div>

      </section>

      <section class="settings-card" data-test="ek5-settings">
        <h3>论文检索</h3>
        <p class="card-desc">使用双语关键词和多跳检索查找论文证据。旧论文首次提问时自动更新索引。</p>
        <div class="setting-row">
          <label for="sag2-decision-mode">证据决策模型</label>
          <el-select id="sag2-decision-mode" v-model="sag2Draft.mode" data-test="sag2-mode"
            aria-label="证据决策模型" :disabled="savingSag2 || testingSag2" class="sag2-mode" @change="onSag2ModeChange">
            <el-option label="使用当前对话模型（默认）" value="chat" />
            <el-option label="JEV / System One 决策模型" value="jev" />
          </el-select>
        </div>
        <div v-if="chatStore.sag2DecisionStatus === 'invalid'" class="setting-row">
          <span role="status">已保存的决策配置损坏，请重新保存。</span>
          <el-button v-if="sag2Draft.mode === 'chat'" :loading="savingSag2" @click="saveSag2Decision">
            保存对话模型模式
          </el-button>
        </div>
        <el-form v-if="sag2Draft.mode === 'jev'" label-position="top" class="sag2-decision-form"
          :disabled="savingSag2 || testingSag2" @submit.prevent="saveSag2Decision">
          <p class="card-desc">检索会将候选论文片段发送给此决策服务。测试连接仅发送一条示例判断。</p>
          <p v-if="chatStore.sag2DecisionStatus === 'missing-key'" class="card-desc" role="status">
            已保存的 JEV 配置缺少 API Key。请填写并保存后再检索。
          </p>
          <el-form-item label="API 根地址" data-test="sag2-base-url">
            <el-input :model-value="sag2Draft.baseUrl"
              :placeholder="DEFAULT_SAG2_DECISION_CONFIG.baseUrl" @update:model-value="onSag2BaseUrlChange" />
          </el-form-item>
          <el-form-item label="模型" data-test="sag2-model">
            <el-input v-model="sag2Draft.model" :placeholder="DEFAULT_SAG2_DECISION_CONFIG.model" />
          </el-form-item>
          <el-form-item label="API Key" data-test="sag2-api-key">
            <el-input v-model="sag2Draft.apiKey" type="password" show-password autocomplete="off" />
          </el-form-item>
          <div class="sag2-actions">
            <el-button v-if="canCopyChatKey" data-test="sag2-copy-key" @click="copyChatKey">
              复制当前对话 API Key
            </el-button>
            <el-button data-test="sag2-probe" :loading="testingSag2" @click="testSag2Connection">测试连接</el-button>
            <el-button type="primary" native-type="submit" data-test="sag2-save" :loading="savingSag2">保存</el-button>
          </div>
        </el-form>
        <div class="setting-row">
          <label>参考内容上限</label>
          <el-input-number :model-value="chatStore.retrievalContextChars" :min="4000" :max="1000000" :step="10000"
            @change="onContextLimitChange" />
          <span class="card-desc">修改后自动保存</span>
          <span class="card-desc">用于回答的参考内容按字符计，多篇论文共用上限。超限时提示缩小范围。请根据回答模型的上下文容量调整，并为历史和回答留出空间。</span>
        </div>
        <div class="setting-row">
          <el-button data-test="rebuild-ek5" :loading="rebuildingIndexes" @click="onRebuildIndexes">重建论文索引</el-button>
          <span class="card-desc">在本地提取和切分 PDF 文本。</span>
        </div>
      </section>

      <section class="settings-card" data-test="docling-settings">
        <h3>官方 Docling 文档解析服务</h3>
        <p class="card-desc">论文 PDF、OCR、公式和表格解析内容会发送到 PaperMind 官方服务。服务地址、访问认证和解析能力均由项目统一维护。</p>
        <div class="setting-row">
          <label>官方服务地址</label>
          <span>{{ OFFICIAL_DOCLING_CONFIG.baseUrl }}</span>
        </div>
        <div class="action-row">
          <el-button data-test="docling-test" :loading="testingDocling" @click="testDocling">测试连接</el-button>
        </div>
      </section>

      <!-- ── 数据管理 ── -->
      <section class="settings-card">
        <h3>数据管理</h3>
        <p class="card-desc">论文、网页缓存与对话数据存储在本地，可随时导出备份。</p>
        <div class="action-row">
          <el-button @click="exportDialogVisible = true">导出数据</el-button>
          <el-button :disabled="restoreBusy" @click="triggerImport">从备份恢复</el-button>
          <el-button type="danger" plain @click="clearData">清空所有数据</el-button>
        </div>
        <input
          ref="importInput"
          type="file"
          accept="application/json,.json"
          style="display:none"
          @change="onImportFile"
        />
      </section>

      <!-- ── 导出备份 Dialog ── -->
      <el-dialog v-model="exportDialogVisible" title="导出备份" width="460px">
        <p class="card-desc">备份包含：知识库、论文（含 PDF 原文）、网页缓存与网页会话、对话与消息、高亮、索引与语义树、Docling 解析与原图、全部设置。</p>
        <el-checkbox v-model="exportIncludeApiKey">包含 API Key / Token（明文，分享前请谨慎）</el-checkbox>
        <template #footer>
          <el-button @click="exportDialogVisible = false">取消</el-button>
          <el-button type="primary" :loading="exporting" @click="doExport">导出</el-button>
        </template>
      </el-dialog>

      <el-dialog :model-value="!!restorePreview" title="从备份恢复：替换现有数据" width="540px" :close-on-click-modal="false" :close-on-press-escape="!restoreBusy" :show-close="!restoreBusy" @close="cancelRestore">
        <div v-if="restorePreview" data-test="restore-preview" class="restore-preview">
          <p><strong>这会替换全部现有资料和配置，不会合并。</strong>未包含在备份中的现有论文、笔记、对话与网页也会被移除。</p>
          <p>当前：{{ documentStore.documents.length }} 份文档、{{ chatStore.conversations.length }} 段对话、{{ documentStore.knowledgeBases.length }} 个知识库。</p>
          <p>备份：{{ restorePreview.papers }} 篇论文、{{ restorePreview.conversations }} 段对话、{{ restorePreview.knowledgeBases }} 个知识库、{{ restorePreview.highlights }} 条高亮、{{ restorePreview.webPages }} 个网页。</p>
          <p v-if="restorePreview.missingPdfs">其中 {{ restorePreview.missingPdfs }} 篇缺少 PDF；恢复后需要补回原文件才能阅读。</p>
          <p>模型配置也会被替换；备份可能未包含 API Key。建议先导出当前资料再继续。</p>
          <p v-if="restoreError" data-test="restore-error" class="restore-error" role="alert">{{ restoreError }}</p>
        </div>
        <template #footer>
          <el-button data-test="restore-cancel" :disabled="restoreBusy" @click="cancelRestore">取消</el-button>
          <el-button data-test="restore-backup-first" :disabled="restoreBusy" @click="backupBeforeRestore">先备份当前资料</el-button>
          <el-button data-test="restore-confirm" type="danger" :loading="restoreBusy" @click="confirmRestore">确认替换并恢复</el-button>
        </template>
      </el-dialog>

      <!-- ── 关于 ── -->
      <section class="settings-card about">
        <img class="about-mark" :src="paperMindMark" alt="" />
        <div>
          <h3>关于</h3>
          <p class="card-desc">PaperMind 0.1.0 — 你的本地论文阅读助手</p>
        </div>
      </section>
    </div>

    <!-- ── Profile 编辑 Dialog ── -->
    <el-dialog
      v-model="dialogVisible"
      :title="editingId ? '编辑配置' : '新增配置'"
      width="520px"
      :close-on-click-modal="false"
    >
      <el-form :model="form" label-position="top" size="default" class="profile-form">
        <el-form-item label="配置名称">
          <el-input v-model="form.name" placeholder="如：GPT-4o 精读、Ollama 本地…" />
        </el-form-item>

        <el-form-item label="模型提供商">
          <el-select v-model="form.provider" style="width:100%" @change="onProviderChange">
            <el-option label="OpenAI" value="openai" />
            <el-option label="Anthropic" value="anthropic" />
            <el-option label="Ollama (本地)" value="ollama" />
          </el-select>
        </el-form-item>

        <el-form-item label="模型名称">
          <div class="model-row">
            <el-select
              v-if="modelOptions.length"
              v-model="form.model"
              data-test="model-select"
              filterable allow-create default-first-option
              style="flex:1"
            >
              <template #label="{ label }">
                <span class="model-option">
                  <img v-if="iconFor(label)" class="model-option-icon" :src="iconFor(label)" alt="" />
                  <span>{{ label }}</span>
                </span>
              </template>
              <el-option v-for="m in modelOptions" :key="m" :label="m" :value="m">
                <span class="model-option">
                  <img v-if="iconFor(m)" class="model-option-icon" :src="iconFor(m)" alt="" />
                  <span>{{ m }}</span>
                </span>
              </el-option>
            </el-select>
            <el-input
              v-else
              v-model="form.model"
              data-test="model-input"
              autocomplete="off"
              spellcheck="false"
              placeholder="gpt-4o / claude-3-5-sonnet / llama3…"
            />
            <el-button data-test="fetch-models" :loading="probingModels" @click="fetchModels">
              {{ modelOptions.length ? '刷新列表' : '获取模型列表' }}
            </el-button>
            <button
              v-if="modelOptions.length"
              type="button"
              class="manual-model-link"
              data-test="manual-model"
              @click="modelOptions = []"
            >手动输入</button>
          </div>
        </el-form-item>

        <el-form-item label="API 地址">
          <el-input v-model="form.baseUrl" type="url" autocomplete="off" spellcheck="false" />
        </el-form-item>

        <el-form-item v-if="form.provider !== 'ollama'" label="API Key">
          <el-input v-model="form.apiKey" type="password" show-password autocomplete="off" spellcheck="false" placeholder="sk-…" />
        </el-form-item>

        <el-collapse class="advanced-collapse" data-test="advanced-collapse">
          <el-collapse-item title="高级配置" name="advanced">
            <el-form-item label="Temperature">
              <div class="slider-row">
                <el-slider v-model="form.temperature" :min="0" :max="2" :step="0.1" style="flex:1" />
                <span class="slider-val tabular-nums">{{ form.temperature }}</span>
              </div>
            </el-form-item>

            <el-form-item label="Max Tokens">
              <el-select v-model="form.maxTokens" data-test="max-tokens-select" style="width:100%">
                <el-option v-for="opt in maxTokensOptions" :key="opt.value" :label="opt.label" :value="opt.value" />
              </el-select>
              <p
                v-if="form.provider === 'anthropic' && form.maxTokens === UNLIMITED_MAX_TOKENS"
                class="slider-hint"
              >{{ ANTHROPIC_UNLIMITED_HINT }}</p>
            </el-form-item>

            <el-form-item label="Top-K（0 = 不限制）">
              <div class="slider-row">
                <el-slider v-model="form.topK" :min="0" :max="100" :step="1" style="flex:1" />
                <span class="slider-val tabular-nums">{{ form.topK === 0 ? '—' : form.topK }}</span>
              </div>
            </el-form-item>

            <el-form-item label="系统提示词">
              <el-input v-model="form.systemPrompt" type="textarea" :rows="5" resize="none" />
            </el-form-item>

            <el-form-item label="提示词模板（点击填入）">
              <div class="template-chips">
                <button
                  v-for="t in PROMPT_TEMPLATES"
                  :key="t.name"
                  type="button"
                  class="template-chip"
                  @click="form.systemPrompt = t.prompt"
                >{{ t.name }}</button>
              </div>
            </el-form-item>
          </el-collapse-item>
        </el-collapse>
      </el-form>

      <template #footer>
        <div class="dialog-footer">
          <div class="probe-area">
            <el-button data-test="probe-connection" :loading="probingConnection" @click="testConnection">测试连接</el-button>
            <span
              v-if="probeMessage"
              data-test="probe-result"
              class="probe-result"
              :class="probeOk ? 'probe-ok' : 'probe-fail'"
              role="status"
            >{{ probeMessage }}</span>
          </div>
          <div class="footer-actions">
            <el-button @click="dialogVisible = false">取消</el-button>
            <el-button type="primary" :disabled="!form.name || !form.model" @click="saveProfile">保存</el-button>
          </div>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, shallowRef, reactive, computed, watch, inject, onBeforeUnmount } from 'vue'
import { routerKey } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Plus } from '@element-plus/icons-vue'
import {
  useChatStore, PROMPT_TEMPLATES,
  UNLIMITED_MAX_TOKENS, CAPPED_MAX_TOKENS_DEFAULT,
  type LLMProfile,
} from '../stores/chat'
import { storeToRefs } from 'pinia'
import { useDocumentStore } from '../stores/document'
import { previewBackup, type BackupPreview } from '../utils/backupPreview'
import { modelIconUrl } from '../utils/modelIcons'
import { OFFICIAL_DOCLING_CONFIG } from '../utils/doclingConfig'
import { DEFAULT_SAG2_DECISION_CONFIG, normalizeSystemOneBaseUrl, type Sag2DecisionConfig } from '../utils/sag2/decisionConfig'
import { probeSystemOne } from '../utils/sag2/systemOneDecision'

const paperMindMark = new URL('../../assets/brand/papermind-mark.svg', import.meta.url).href

const chatStore = useChatStore()
const documentStore = useDocumentStore()
const { profiles, chatProfileId, sag2DecisionConfig } =
  storeToRefs(chatStore)

// 本地绑定，避免直接修改 store ref（select @change 时再写入）
const chatProfileIdLocal = ref(chatProfileId.value)
const savingChatProfile = ref(false)
watch(chatProfileId, id => { if (!savingChatProfile.value) chatProfileIdLocal.value = id })
const testingDocling = ref(false)
const rebuildingIndexes = ref(false)

const sag2Draft = reactive<Sag2DecisionConfig>({ ...sag2DecisionConfig.value })
const savingSag2 = ref(false)
const testingSag2 = ref(false)
let sag2ProbeController: AbortController | undefined
watch(sag2DecisionConfig, (config, previous) => {
  if (sag2Draft.mode === previous.mode && sag2Draft.baseUrl === previous.baseUrl
    && sag2Draft.model === previous.model && sag2Draft.apiKey === previous.apiKey) {
    Object.assign(sag2Draft, config)
  }
})

const canCopyChatKey = computed(() => {
  const profile = chatStore.chatProfile
  if (!profile.apiKey.trim()) return false
  try {
    return normalizeSystemOneBaseUrl(sag2Draft.baseUrl) === normalizeSystemOneBaseUrl(profile.baseUrl)
  } catch {
    return false
  }
})

function copyChatKey() {
  if (canCopyChatKey.value) sag2Draft.apiKey = chatStore.chatProfile.apiKey
}

function onSag2BaseUrlChange(baseUrl: string) {
  if (baseUrl === sag2Draft.baseUrl) return
  sag2Draft.baseUrl = baseUrl
  sag2Draft.apiKey = ''
}

async function saveSag2Decision() {
  if (savingSag2.value || testingSag2.value) return
  savingSag2.value = true
  try {
    const value = sag2Draft.mode === 'chat'
      ? { ...sag2DecisionConfig.value, mode: 'chat' as const }
      : { ...sag2Draft }
    await chatStore.setSag2DecisionConfig(value)
    Object.assign(sag2Draft, sag2DecisionConfig.value)
    ElMessage.success('已保存证据决策模型')
  } catch (error) {
    if (sag2Draft.mode === 'chat') sag2Draft.mode = sag2DecisionConfig.value.mode
    ElMessage.error(error instanceof Error ? error.message : '保存决策模型失败')
  } finally {
    savingSag2.value = false
  }
}

function onSag2ModeChange(mode: Sag2DecisionConfig['mode']) {
  if (mode === 'chat') void saveSag2Decision()
}

async function testSag2Connection() {
  if (testingSag2.value || savingSag2.value) return
  const controller = new AbortController()
  sag2ProbeController = controller
  testingSag2.value = true
  try {
    await probeSystemOne({ ...sag2Draft }, { signal: controller.signal })
    if (!controller.signal.aborted) ElMessage.success('JEV 连接成功，已收到有效的 System One 响应')
  } catch (error) {
    if (!controller.signal.aborted) ElMessage.error(error instanceof Error ? error.message : 'JEV 连接失败')
  } finally {
    testingSag2.value = false
    sag2ProbeController = undefined
  }
}

// ── Dialog state ──
const dialogVisible = ref(false)
const editingId = ref<string | null>(null)

const PROVIDER_BASE_URLS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  ollama: 'http://localhost:11434',
}

const EMPTY_FORM = (): Omit<LLMProfile, 'id'> => ({
  name: '',
  provider: 'openai',
  model: '',
  apiKey: '',
  baseUrl: 'https://api.openai.com/v1',
  temperature: 0.7,
  maxTokens: UNLIMITED_MAX_TOKENS,
  topK: 0,
  systemPrompt: '你是一个专业的学术论文阅读助手，帮助用户理解和分析论文内容。',
})

const form = reactive<Omit<LLMProfile, 'id'>>(EMPTY_FORM())
const formBaseline = ref('')
let restoredForReload = false
let restoreReloadTimer: number | undefined
const hasUnsavedChanges = computed(() => dialogVisible.value && JSON.stringify(form) !== formBaseline.value)
const router = inject(routerKey, null)
const removeLeaveGuard = router?.beforeEach(async (to, from) => {
  if (restoreBusy.value) return false
  if (to.fullPath === from.fullPath || !hasUnsavedChanges.value) return true
  try {
    await ElMessageBox.confirm('有尚未保存的设置，离开会丢弃这些修改。确认离开？', '未保存的修改', { type: 'warning', confirmButtonText: '放弃修改并离开', cancelButtonText: '继续编辑' })
    return true
  } catch { return false }
})
function warnBeforeUnload(event: BeforeUnloadEvent) {
  if (restoredForReload) return
  if (!hasUnsavedChanges.value && !restoreBusy.value) return
  event.preventDefault()
  event.returnValue = ''
}
window.addEventListener('beforeunload', warnBeforeUnload)
onBeforeUnmount(() => {
  sag2ProbeController?.abort()
  selectionVersion++
  if (restoreReloadTimer) clearTimeout(restoreReloadTimer)
  removeLeaveGuard?.()
  window.removeEventListener('beforeunload', warnBeforeUnload)
})

/** Max Tokens 预设档位；旧滑块/备份导入的非预设值会作为「自定义」原样展示，不悄悄改数据。 */
const MAX_TOKENS_PRESETS = [4096, 8192, 16384]
const maxTokensOptions = computed(() => {
  const options = [
    { label: '不设置上限', value: UNLIMITED_MAX_TOKENS },
    ...MAX_TOKENS_PRESETS.map(value => ({ label: String(value), value })),
  ]
  if (form.maxTokens > UNLIMITED_MAX_TOKENS && !MAX_TOKENS_PRESETS.includes(form.maxTokens)) {
    options.push({ label: `自定义（${form.maxTokens}）`, value: form.maxTokens })
  }
  return options
})

/** Anthropic 的 max_tokens 必填，选「不设置上限」时按兜底上限发送，提示里要说清楚。 */
const ANTHROPIC_UNLIMITED_HINT =
  `Anthropic 的 max_tokens 必填，按 ${CAPPED_MAX_TOKENS_DEFAULT} 发送（老模型上限更低时自动降级）`

// ── 连通性探测 / 模型列表 ──
const probingModels = ref(false)
const probingConnection = ref(false)
const modelOptions = ref<string[]>([])
const probeMessage = ref('')
const probeOk = ref(false)

// 服务端点变了，旧列表和旧结论都不可靠
watch([() => form.provider, () => form.baseUrl], () => {
  modelOptions.value = []
  probeMessage.value = ''
  probeOk.value = false
})

/** 下拉/选中态的模型图标：按当前表单的提供商与地址匹配。 */
function iconFor(model: string): string {
  return modelIconUrl(form.provider, model, form.baseUrl)
}

async function fetchModels() {
  probingModels.value = true
  try {
    const result = await chatStore.probeLlmProvider({ provider: form.provider, baseUrl: form.baseUrl, apiKey: form.apiKey })
    probeOk.value = result.ok
    probeMessage.value = result.message
    if (result.models.length) modelOptions.value = result.models
    else ElMessage.warning(result.message)
  }
  finally { probingModels.value = false }
}

async function testConnection() {
  probingConnection.value = true
  try {
    const result = await chatStore.probeLlmProvider({ provider: form.provider, baseUrl: form.baseUrl, apiKey: form.apiKey })
    probeOk.value = result.ok
    probeMessage.value = result.message
  }
  finally { probingConnection.value = false }
}

function resetProbeState() {
  modelOptions.value = []
  probeMessage.value = ''
  probeOk.value = false
}

function openNew() {
  editingId.value = null
  Object.assign(form, EMPTY_FORM())
  formBaseline.value = JSON.stringify(form)
  resetProbeState()
  dialogVisible.value = true
}

function openEdit(p: LLMProfile) {
  editingId.value = p.id
  Object.assign(form, { ...p })
  formBaseline.value = JSON.stringify(form)
  resetProbeState()
  dialogVisible.value = true
}

async function saveProfile() {
  if (editingId.value) {
    await chatStore.updateProfile(editingId.value, { ...form })
    ElMessage.success('配置已更新')
  } else {
    await chatStore.addProfile({ ...form })
    ElMessage.success('配置已添加')
  }
  dialogVisible.value = false
}

async function doRemove(id: string) {
  const profile = profiles.value.find(p => p.id === id)
  await ElMessageBox.confirm(`确认删除配置《${profile?.name ?? '未命名'}》？`, '删除配置', { type: 'warning' })
  await chatStore.removeProfile(id)
  // 同步本地选择器
  chatProfileIdLocal.value = chatProfileId.value
  ElMessage.success('已删除')
}

async function saveChatProfileSelection(id: string) {
  if (savingChatProfile.value) {
    chatProfileIdLocal.value = chatProfileId.value
    return
  }
  const previous = chatProfileId.value
  savingChatProfile.value = true
  try {
    await chatStore.setChatProfileId(id)
    chatStore.chatProfileId = id
    chatProfileIdLocal.value = id
  }
  catch (error) {
    chatStore.chatProfileId = previous
    chatProfileIdLocal.value = previous
    ElMessage.error(error instanceof Error ? error.message : '保存失败')
  }
  finally { savingChatProfile.value = false }
}
async function testDocling() {
  testingDocling.value = true
  try { ElMessage.success(await window.db.docling.testConnection()) }
  catch (error) { ElMessage.error(error instanceof Error ? error.message : '连接失败') }
  finally { testingDocling.value = false }
}

async function onContextLimitChange(value: number | undefined) {
  if (value === undefined) return
  try { await chatStore.setRetrievalContextChars(value) }
  catch (e) { ElMessage.error(e instanceof Error ? e.message : '保存失败') }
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

function onProviderChange() {
  const known = new Set(Object.values(PROVIDER_BASE_URLS))
  if (!form.baseUrl || known.has(form.baseUrl)) {
    form.baseUrl = PROVIDER_BASE_URLS[form.provider] ?? ''
  }
}

// ── Data management ──
const exportDialogVisible = ref(false)
const exportIncludeApiKey = ref(false)
const exporting = ref(false)

async function doExport() {
  exporting.value = true
  try {
    const result = await window.db.data.exportFile({ includeApiKey: exportIncludeApiKey.value })
    if (result.canceled) {
      ElMessage.info('已取消导出')
      return
    }
    ElMessage.success(`已导出到 ${result.filePath}`)
    exportDialogVisible.value = false
  } catch (err) {
    ElMessage.error(`导出失败：${err instanceof Error ? err.message : '未知错误'}`)
  } finally {
    exporting.value = false
  }
}

const importInput = ref<HTMLInputElement>()
const restorePreview = shallowRef<BackupPreview | null>(null)
const restoreBusy = ref(false)
const restoreError = ref('')
let selectionVersion = 0

function triggerImport() { importInput.value?.click() }

async function onImportFile(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  if (restoreBusy.value) return
  const version = ++selectionVersion
  try {
    const text = await file.text()
    const preview = previewBackup(JSON.parse(text))
    if (version !== selectionVersion) return
    restorePreview.value = preview
    restoreError.value = ''
  } catch (err) {
    ElMessage.error(`导入失败：${err instanceof Error ? err.message : '未知错误'}`)
  }
}

function cancelRestore() {
  if (restoreBusy.value) return
  selectionVersion++
  restorePreview.value = null
  restoreError.value = ''
}
async function backupBeforeRestore() {
  if (restoreBusy.value) return
  restoreBusy.value = true
  restoreError.value = ''
  try {
    const result = await window.db.data.exportFile({ includeApiKey: false })
    if (!result.canceled) ElMessage.success(`当前资料已备份到 ${result.filePath}，确认后可继续恢复`)
  } catch (error) { restoreError.value = error instanceof Error ? error.message : '备份失败' }
  finally { restoreBusy.value = false }
}
async function confirmRestore() {
  if (restoreBusy.value || !restorePreview.value) return
  restoreBusy.value = true
  restoreError.value = ''
  try {
    await window.db.data.import(restorePreview.value.data)
    // The restored settings replace local drafts; do not block the required reload.
    dialogVisible.value = false
    restoredForReload = true
    ElMessage.success('已恢复，正在刷新…')
    restoreReloadTimer = window.setTimeout(() => location.reload(), 800)
  } catch (error) {
    restoreError.value = error instanceof Error ? error.message : '恢复失败，请重试'
    restoreBusy.value = false
  }
}

async function clearData() {
  await ElMessageBox.confirm('将删除所有论文、网页缓存、对话和配置，此操作不可恢复。确认继续？', '清空数据', { type: 'warning' })
  await window.db.data.clear()
  ElMessage.success('已清空，刷新后生效')
  setTimeout(() => location.reload(), 800)
}
</script>

<style scoped>
.restore-preview { line-height: 1.7; }
.restore-preview p + p { margin-top: 12px; }
.restore-error { color: var(--danger); }
.settings-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}
.view-header {
  padding: 34px 40px 26px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.view-header h1 { font-size: 30px; font-weight: 500; text-wrap: balance; }
.header-desc { margin-top: 10px; font-size: 12px; color: var(--text-muted); }

.settings-body {
  flex: 1;
  overflow-y: auto;
  padding: 28px 40px 40px;
  width: 100%;
  max-width: 1000px;
  align-self: center;
}

.settings-card {
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 25px 28px;
  margin-bottom: 18px;

}
.settings-card h3 {
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 6px;
}
.card-desc {
  font-size: 13px;
  color: var(--text-muted);
  line-height: 1.85;
  margin-bottom: 16px;
}
.card-title-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}
.card-title-row > div { flex: 1; }
.card-title-row .card-desc { margin-bottom: 0; }

.sag2-mode { width: min(100%, 290px); }
.sag2-decision-form { max-width: 540px; margin-bottom: 20px; }
.sag2-decision-form .card-desc { margin-bottom: 10px; }
.sag2-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.sag2-actions .el-button + .el-button { margin-left: 0; }

/* Profile list */
.profile-list { display: flex; flex-direction: column; gap: 8px; }
.profile-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-base);
  transition: border-color 0.15s var(--ease-out);
}
.profile-row:hover { border-color: var(--border-light); }
.profile-row.is-chat, .profile-row.is-index { border-color: var(--border-light); background: var(--bg-base); box-shadow: inset 3px 0 0 var(--accent); }
.profile-info { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; min-width: 0; flex: 1; }
.profile-name { font-size: 14px; font-weight: 600; color: var(--text-primary); }
.profile-sub { font-size: 12px; color: var(--text-muted); }
.profile-badges { display: flex; gap: 4px; margin-left: 4px; }
.badge {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  letter-spacing: 0.3px;
}
.badge-chat { background: var(--accent-dim); color: var(--accent); }
.badge-index { background: var(--gold-dim); color: var(--gold); }
.profile-actions { display: flex; gap: 6px; flex-shrink: 0; }
.tooltip-wrap { display: inline-flex; }

/* Settings rows */
.setting-row {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-bottom: 18px;
}
.setting-row label { width: 80px; font-size: 13px; color: var(--text-secondary); flex-shrink: 0; }

.card-desc.inline-hint { margin-bottom: 0; font-size: 12px; }

.action-row { display: flex; gap: 8px; flex-wrap: wrap; }
.abstract-token-row { display: flex; gap: 8px; }
.card-desc code {
  color: var(--accent);
  background: var(--bg-elevated);
  padding: 1px 5px;
  border-radius: 4px;
}

/* About */
.about { display: flex; align-items: center; gap: 14px; }
.about .card-desc { margin-bottom: 0; }
.about-mark {
  width: 44px;
  height: 44px;
  display: block;
  object-fit: contain;
  flex-shrink: 0;
}

/* Dialog form */
.profile-form .form-row-two {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
}
.slider-row { display: flex; align-items: center; gap: 10px; width: 100%; }
.slider-val { font-size: 12px; color: var(--accent); min-width: 32px; text-align: right; }
.slider-hint { font-size: 12px; color: var(--text-muted); margin: 4px 0 0; }

.model-row { display: flex; align-items: center; gap: 8px; width: 100%; }
.model-option { display: flex; align-items: center; gap: 8px; min-width: 0; }
.model-option-icon { width: 16px; height: 16px; flex-shrink: 0; display: block; }
.manual-model-link {
  flex-shrink: 0;
  font-size: 12px;
  padding: 0;
  border: none;
  background: none;
  color: var(--accent);
  cursor: pointer;
  font-family: inherit;
  white-space: nowrap;
}
.manual-model-link:hover { color: var(--accent); text-decoration: underline; }

.advanced-collapse { margin-top: 2px; border-top: 1px solid var(--border); border-bottom: none; }

.dialog-footer { display: flex; justify-content: space-between; align-items: center; gap: 12px; width: 100%; }
.probe-area { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1; }
.probe-result { font-size: 12px; line-height: 1.4; min-width: 0; overflow-wrap: anywhere; }
.probe-ok { color: var(--el-color-success); }
.probe-fail { color: var(--el-color-danger); }
.footer-actions { display: flex; gap: 8px; flex-shrink: 0; }

.template-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.template-chip {
  font-size: 12px;
  padding: 4px 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg-base);
  color: var(--text-secondary);
  cursor: pointer;
  transition: border-color 0.15s var(--ease-out), color 0.15s var(--ease-out), background 0.15s var(--ease-out);
  font-family: inherit;
}
.template-chip:hover {
  border-color: var(--accent);
  color: var(--accent);
  background: var(--accent-dim);
}
@media (max-width: 900px) {
  .view-header { padding: 28px; }
  .settings-body { padding: 24px 28px; }
  .profile-info { align-items: flex-start; }
  .profile-sub { overflow-wrap: anywhere; }
}
@media (max-width: 600px) {
  .view-header { padding: 24px 20px 20px; }
  .settings-body { padding: 18px 16px 28px; }
  .settings-card { padding: 20px 18px; }
  .card-title-row { flex-direction: column; gap: 12px; }
  .profile-row { flex-wrap: wrap; gap: 14px; padding: 14px; }
  .profile-info { flex-basis: 100%; }
  .profile-sub { width: 100%; }
  .profile-badges { margin-left: 0; }
  .setting-row { flex-direction: column; align-items: flex-start; gap: 8px; }
  .setting-row :deep(.el-select) { max-width: 100%; width: 100% !important; }
  .abstract-token-row { flex-direction: column; align-items: stretch; }
  .profile-form .form-row-two { grid-template-columns: 1fr; gap: 0; }
  .action-row .el-button { font-size: 12px; }
  .card-desc code { overflow-wrap: anywhere; }
}
</style>
