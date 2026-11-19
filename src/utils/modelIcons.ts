/**
 * 模型厂商图标：按下拉里的模型名 / 服务地址在本地匹配，离线可用、不向第三方发请求。
 * 图标资产来自 lobe-icons（MIT），位于 assets/brand/model-icons/*.svg；匹配不到返回空串，视图按无图标渲染。
 */

const ICON_ASSETS: Record<string, string> = {
  deepseek: new URL('../../assets/brand/model-icons/deepseek-color.svg', import.meta.url).href,
  claude: new URL('../../assets/brand/model-icons/claude-color.svg', import.meta.url).href,
  openai: new URL('../../assets/brand/model-icons/openai.svg', import.meta.url).href,
  ollama: new URL('../../assets/brand/model-icons/ollama.svg', import.meta.url).href,
  kimi: new URL('../../assets/brand/model-icons/kimi-color.svg', import.meta.url).href,
  zhipu: new URL('../../assets/brand/model-icons/zhipu-color.svg', import.meta.url).href,
  qwen: new URL('../../assets/brand/model-icons/qwen-color.svg', import.meta.url).href,
  doubao: new URL('../../assets/brand/model-icons/doubao-color.svg', import.meta.url).href,
}

function assetUrl(name: string): string {
  return ICON_ASSETS[name] ?? ''
}

// 按模型 id 子串匹配（顺序即优先级）。o 系列例外：必须锚定开头，避免误伤含 "o3" 的其他命名。
const MODEL_RULES: Array<[RegExp, string]> = [
  [/deepseek/, 'deepseek'],
  [/claude/, 'claude'],
  [/(?:\b|\/)gpt|chatgpt|davinci/, 'openai'],
  [/^o[1-9](?:$|-|\.)/, 'openai'],
  [/kimi|moonshot/, 'kimi'],
  [/glm|zhipu/, 'zhipu'],
  [/qwen|qwq|qvq|tongyi/, 'qwen'],
  [/doubao|bytedance|volcengine/, 'doubao'],
]

// 模型名看不出来时，按服务地址的域名兜底
const HOST_RULES: Array<[RegExp, string]> = [
  [/deepseek\.com/, 'deepseek'],
  [/anthropic\.com/, 'claude'],
  [/openai\.com/, 'openai'],
  [/moonshot\.cn/, 'kimi'],
  [/bigmodel\.cn/, 'zhipu'],
  [/dashscope\.aliyuncs\.com/, 'qwen'],
  [/volces\.com|volcengine/, 'doubao'],
]

/** 返回该模型应显示的图标 URL；匹配不到返回 ''。 */
export function modelIconUrl(provider: string, model: string, baseUrl: string): string {
  const id = model.toLowerCase()
  for (const [pattern, icon] of MODEL_RULES) {
    if (pattern.test(id)) return assetUrl(icon)
  }
  const host = baseUrl.toLowerCase()
  for (const [pattern, icon] of HOST_RULES) {
    if (pattern.test(host)) return assetUrl(icon)
  }
  if (provider === 'ollama') return assetUrl('ollama')
  return ''
}
