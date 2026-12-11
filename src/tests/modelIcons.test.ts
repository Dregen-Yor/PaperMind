import { describe, expect, it } from 'vitest'
import { modelIconUrl } from '../utils/modelIcons'

/** 图标 URL 在小资产下被 Vite 内联为 data URL（含 <title>），大资产是文件路径（含文件名）；
 * 解码后按品牌名断言，两种模式都成立。 */
const brand = (url: string) => decodeURIComponent(url).toLowerCase()

describe('modelIconUrl', () => {
  it('按模型 id 子串匹配厂商图标（大小写与厂商前缀内嵌均可）', () => {
    expect(brand(modelIconUrl('openai', 'deepseek-flash', ''))).toContain('deepseek')
    expect(brand(modelIconUrl('openai', 'DeepSeek-V4-Flash', ''))).toContain('deepseek')
    expect(brand(modelIconUrl('anthropic', 'claude-sonnet-4-5', ''))).toContain('claude')
    expect(brand(modelIconUrl('openai', 'gpt-4o', ''))).toContain('openai')
    expect(brand(modelIconUrl('openai', 'o3', ''))).toContain('openai')
    expect(brand(modelIconUrl('openai', 'kimi-k2', ''))).toContain('kimi')
    expect(brand(modelIconUrl('openai', 'glm-4-plus', ''))).toContain('zhipu')
    expect(brand(modelIconUrl('openai', 'qwen-max', ''))).toContain('qwen')
    expect(brand(modelIconUrl('openai', 'doubao-pro', ''))).toContain('doubao')
  })

  it('中转站内嵌厂商名的模型也能命中（按规则顺序取第一个）', () => {
    // 同时含 volcengine 与 deepseek，deepseek 规则在前，取大鲸鱼
    expect(brand(modelIconUrl('anthropic', 'ByteDance-volcengine/DeepSeek-V4-Flash-GA', 'https://xplt.sdu.edu.cn:4000')))
      .toContain('deepseek')
  })

  it('不同厂商返回不同图标', () => {
    const deepseek = modelIconUrl('openai', 'deepseek-flash', '')
    const openai = modelIconUrl('openai', 'gpt-4o', '')
    const claude = modelIconUrl('anthropic', 'claude-3-5-sonnet', '')
    expect(deepseek).not.toBe('')
    expect(deepseek).not.toEqual(openai)
    expect(openai).not.toEqual(claude)
  })

  it('o 系列必须锚定开头，避免误伤其他命名里的 o+数字', () => {
    expect(modelIconUrl('openai', 'my-o3-model', '')).toBe('')
  })

  it('模型名看不出厂商时，按服务地址域名兜底', () => {
    expect(brand(modelIconUrl('openai', 'my-model', 'https://api.deepseek.com'))).toContain('deepseek')
    expect(brand(modelIconUrl('openai', 'my-model', 'https://api.openai.com/v1'))).toContain('openai')
    expect(brand(modelIconUrl('openai', 'my-model', 'https://api.anthropic.com'))).toContain('claude')
  })

  it('本地 Ollama 的未知模型回退到 Ollama 图标；完全未知返回空串', () => {
    expect(brand(modelIconUrl('ollama', 'llama3:8b', 'http://localhost:11434'))).toContain('ollama')
    expect(modelIconUrl('openai', 'totally-unknown-model', 'https://relay.example.com')).toBe('')
  })
})
