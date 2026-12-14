const paths = {
  compass: '<circle cx="12" cy="12" r="9.5"/><path d="M2.5 12h19M12 2.5c6.2 5.4 6.2 13.6 0 19-6.2-5.4-6.2-13.6 0-19Z"/>',
  stars: '<path d="m11.5 2 2.9 6 6.6 1-4.8 4.6 1.1 6.6-5.8-3.1-5.9 3.1 1.2-6.6L2 9l6.6-1Z"/>',
  shelf: '<rect x="2" y="4" width="4" height="16" rx="1"/><path d="M10 4v16M2 8h4m-4 8h4"/><rect x="13.5" y="4" width="4" height="16" rx=".9" transform="rotate(-16 14 4)"/>',
  chat: '<path d="M4 16a9.6 8.4 0 1 1 4 3.1L3 21Z"/><path d="M8 12h.1m3.9 0h.1m3.9 0h.1" stroke-width="2.4"/>',
  settings: '<path d="m10 2-1 2.6-2 .9-2.7-.3-2 3.6 1.8 2v2.5l-1.8 2L4.4 19l2.7-.4 2 .9L10 22h4l1-2.6 2-.9 2.7.3 2-3.6-1.8-2v-2.5l1.8-2L19.6 5l-2.7.4-2-.9L14 2Z"/><circle cx="12" cy="12" r="3.4"/>',
  left: '<path d="m15 5-7 7 7 7"/>',
  right: '<path d="m9 5 7 7-7 7"/>',
  back: '<path d="M20 12H4m7-7-7 7 7 7"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  send: '<path d="M12 20V4m-7 7 7-7 7 7" stroke-width="2.1"/>',
  reload: '<path d="M20 10a8.3 8.3 0 1 0-.6 6M20 4v6h-6"/>',
  external: '<path d="M10 5H6q-3 0-3 3v10q0 3 3 3h10q3 0 3-3v-4M14 3h7v7m0-7L10 14"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V6a4 4 0 0 1 8 0v4"/>',
  history: '<path d="M3 4v5h5M3 9a9.1 9.1 0 1 1 1 8m8-10v5l3.5 2"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
  pen: '<path d="m17 4 3 3m-9 5-1 4 4-1 8-8-3-3ZM12 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-5"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  link: '<path d="m10 14 4-4m-4-2 3.5-3.5a4.3 4.3 0 0 1 6 6L16 14M8 10l-3.5 3.5a4.3 4.3 0 0 0 6 6L14 16"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2.5"/><path d="M15 5c0-1.6-1-2-2-2H5a2 2 0 0 0-2 2v8q0 2 2 2"/>',
  check: '<path d="m4 12 5 5L20 6"/>',
  summary: '<path d="M6 2.5h8l5 5v12q0 2-2 2H6q-2 0-2-2v-15q0-2 2-2Z"/><path d="M14 3v5h5M8 12h7m-7 4h5"/>',
  info: '<circle cx="12" cy="12" r="9.5"/><path d="M12 11v5m0-9v.3" stroke-width="2"/>',
  menu: '<path d="M4 8h16M4 15h16"/>',
  shield: '<path d="M12 2 4 5v6q0 6 8 11 8-5 8-11V5Z"/><path d="m9 12 2 2 4-4"/>',
  more: '<path d="M5 12h.1m6.8 0h.1m6.9 0h.1" stroke-width="3"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.8"/><path d="m16 16 5 5"/>',
  upload: '<path d="M12 15V3m-5 5 5-5 5 5M3 14v4q0 2 2 2h14q2 0 2-2v-4"/>',
  book: '<path d="M2 5q5-2 10 1 5-3 10-1v14q-5-2-10 1-5-3-10-1Zm10 1v14"/>',
  reader: '<circle cx="12" cy="8" r="4"/><path d="M4 20a8.3 7 0 0 1 16 0"/>',
  sliders: '<path d="M3 6h4m4 0h10M3 18h10m4 0h4M3 12h10m4 0h4"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="15" cy="18" r="2"/>',
  panel: '<rect x="2.5" y="4" rx="2" width="19" height="16"/><path d="M9 4v16"/>',
}
const icon = (name, size = 18) => `<svg width="${size}" height="${size}" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round" viewBox="0 0 24 24">${paths[name]}</svg>`
const button = (name, title, action = '', size = 18) => `<button type="button" class="tool" title="${title}" aria-label="${title}" ${action ? `data-do="${action}"` : 'disabled'}>${icon(name, size)}</button>`
const brand = '../../../assets/brand/'
const mark = `<img class="mark" src="${brand}papermind-mark.svg" alt="PaperMind">`
const scenes = ['first', 'home', 'chat', 'summary', 'paper', 'library']
const search = new URLSearchParams(location.search)
const review = document.querySelector('#review')
const app = document.querySelector('#app')
const formal = document.querySelector('#formal')
formal.checked = search.has('brand')
review.hidden = search.has('clean')
let view = 'home'
let blank = false
let pane = 'chat'
let model = 'DeepSeek V3'
const webPages = [
  ['How latent diffusion works', 'fieldnotes.example', '14:26', 'field'],
  ['The Illustrated Transformer', 'jalammar.github.io', '昨天', 'ripple'],
  ['Attention Is All You Need', 'arxiv.org', '12 月 10 日', 'archive'],
  ['Visualizing Attention', 'distill.pub', '12 月 8 日', 'distill'],
]
const papers = [
  ['High-Resolution Image Synthesis with Latent Diffusion Models', 'Robin Rombach, Andreas Blattmann, Dominik Lorenz et al.', '2022', '在读'],
  ['Denoising Diffusion Probabilistic Models', 'Jonathan Ho, Ajay Jain, Pieter Abbeel', '2020', '已读'],
  ['Auto-Encoding Variational Bayes', 'Diederik P. Kingma, Max Welling', '2014', '在读'],
  ['Attention Is All You Need', 'Ashish Vaswani, Noam Shazeer, Niki Parmar et al.', '2017', '未读'],
  ['Deep Residual Learning for Image Recognition', 'Kaiming He, Xiangyu Zhang, Shaoqing Ren, Jian Sun', '2016', '未读'],
]
function rail() {
  const nav = [['stars', '阅读星图', ''], ['shelf', '文献库', 'library'], ['compass', '网页问答', 'home'], ['chat', '论文问答', 'paper']]
  const sel = ['library', 'paper'].includes(view) ? view : 'home'
  return `<aside class="rail" aria-label="主导航">
    <button class="logo" data-view="library" title="文献库">${mark}</button>
    ${nav.map(([i, name, v]) => `<button aria-label="${name}" title="${name}" data-view="${v}" ${v ? '' : 'disabled'} aria-current="${sel === v}">${icon(i, 21)}</button>`).join('')}
    ${button('settings', '设置', '', 20)}
  </aside>`
}

function favicon(name) {
  const artwork = {
    field: '<path d="M2 10Q13 10 13 1L22 1Q22 16 2 13ZM2 16Q17 18 22 9L22 16Q16 23 2 20Z"/>',
    ripple: '<path d="M2 3h5v9c0 6 10 6 10 0V3h5v9C22 25 2 25 2 12Zm8 0h4v10h-4Z"/>',
    archive: '<path d="M3 3h5l13 18h-5Zm0 18 7-10 2 4-4 6Zm10-12 4-6h4l-6 9Z"/>',
    distill: '<path d="M4 14 12 1l8 13C22 25 2 25 4 14Z"/>',
  }
  return `<svg class="${name}" width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${artwork[name]}</svg>`
}
function webRows(all = false) {
  return webPages.slice(0, all ? 4 : 3).map(([title, domain, time, logo], index) =>
    `<button class="web-row" data-view="${index === 0 ? 'chat' : ''}" title="${title}" ${index === 0 ? '' : 'disabled'}>
      ${favicon(logo)}<span><b>${title}</b><small>${domain}</small></span><time>${time}</time>
    </button>`).join('')
}
function start() {
  return `<main class="landing ${view}">
    <section>
      <img class="illustration" src="web-reading.svg" alt="">
      <form class="entry" data-go="chat">${icon('link', 23)}
        <input type="text" inputmode="url" autocomplete="off" spellcheck="false" aria-label="网页地址" placeholder="输入或粘贴网址">
        <button class="primary">打开</button>
      </form>
      ${view === 'home' ? `<section class="recent">
        <header><h2>最近网页</h2><button data-do="all">全部 ${icon('right', 13)}</button></header>
        ${webRows()}
      </section>` : ''}
    </section>
  </main>`
}
function avatar(who) {
  const reader = who === 'reader'
  const label = reader ? '你' : 'PaperMind'
  if (formal.checked) return `<span class="avatar alt ${who}" aria-label="${label}" title="${label}" role="img">${reader ? icon('reader', 22) : `<img src="${brand}papermind-mark-light.svg" alt="">`}</span>`
  return `<img class="avatar" src="${who}.svg" alt="${label}" title="${label}">`
}
function webToolbar() {
  return `<header class="tools">
    ${button('left', '返回最近网页', 'home')}
    ${button('right', '前进')}
    ${button('reload', '刷新', 'refresh', 17)}
    <form class="address" data-go="chat">
      ${icon('lock', 15)}
      <input aria-label="网页地址" value="https://fieldnotes.example/latent-diffusion" spellcheck="false">
    </form>
    ${button('external', '在浏览器中打开')}
  </header>`
}
function article() {
  return `<article lang="en" class="site">
    <header>${favicon('field')}<span>Fieldnotes</span>${icon('menu', 21)}</header>
    <section>
      <h1>How latent diffusion works</h1>
      <p class="byline">Mira Chen <span></span> March 18, 2025</p>
      <p>What if a model could paint a picture without working on every pixel? Latent diffusion moves the most expensive part of image generation into a smaller space.</p>
      <figure>
        <img src="latent.svg" alt="An image is encoded into a latent grid and decoded back into an image.">
        <figcaption>Figure 1. Encoding an image into a compact latent representation.</figcaption>
      </figure>
      <h2>From pixels to latents</h2>
      <p>Start with a 512 × 512 image. An encoder reduces its width and height by a factor of eight. The resulting grid has just 64 × 64 spatial positions, with four values at each position.</p>
      <p>During generation, the denoiser works on this smaller grid. The decoder turns the final latent representation back into pixels in a single pass.</p>
    </section>
  </article>`
}
function tabs() {
  return `<header class="tabs">
    <button data-do="web" class="mobile-tab" aria-pressed="${pane === 'web'}">网页</button>
    <button data-do="chat" aria-pressed="${pane === 'chat'}">问答</button>
    <button data-do="summary" aria-pressed="${pane === 'summary'}">摘要</button>
    <span class="spacer"></span>
    ${button('history', '网页和对话历史', 'history', 19)}
    ${pane === 'summary' ? button('reload', '重新生成摘要', 'generate') : button('pen', '新对话', 'new', 19)}
  </header>`
}
function composition(paper) {
  return `<div class="composer">
    <form class="composer-box" data-go="send">
      <textarea rows="2" aria-label="输入问题" placeholder="向${paper ? '论文' : '网页'}提问…"></textarea>
      <footer>
        ${button('plus', '快捷问题', 'prompts', 19)}
        <button type="button" class="model" data-do="model" title="切换模型">
          ${modelIcon()} ${model} ${icon('down', 14)}
        </button>
        <span class="spacer"></span>
        ${button('shield', '模型与数据说明', 'privacy', 17)}
        <button class="send" disabled title="Enter 发送，Shift + Enter 换行" aria-label="发送">${icon('send', 18)}</button>
      </footer>
    </form>
  </div>`
}
function modelIcon() {
  const picture = model.startsWith('Deep') ? 'deepseek-color' : 'openai'
  return `<img class="model-icon" src="${brand}model-icons/${picture}.svg" alt="">`
}
function dialogue(paper = false) {
  return `<div class="thread">
    <div class="messages">${blank ? '' : `<div class="exchange">
      <div class="question"><p>这里的 latent 是怎么压缩的？能快多少？</p>${avatar('reader')}</div>
      <div class="response">${avatar('papermind')}
        <section class="answer">
          <p>这里的 latent 是图像压缩后的特征表示。扩散模型在这个更小的空间里去噪。</p>
          <h3>怎么压缩？</h3>
          <p>以一张 512 × 512 的图像为例，编码器把宽和高都缩到原来的 1/8，得到 <b>64 × 64 × 4</b> 的特征图。每个位置用 4 个数表示局部特征。</p>
          <h3>能快多少？</h3>
          <p>去噪时处理的空间位置从 262,144 个降到 4,096 个，只剩原来的 <b>1/64</b>。实际耗时还取决于网络结构、采样步数和解码开销。</p>
          <footer class="response-tools">
            <button data-do="source">${icon(paper ? 'book' : 'link', 16)} ${paper ? '第 4 页' : '网页来源'} ${icon('down', 13)}</button>
            ${button('copy', '复制回答', 'copy', 16)}
          </footer>
        </section>
      </div>
    </div>`}</div>
    ${composition(paper)}
  </div>`
}
function summary() {
  return `<article class="report">
    <header>
      <button data-do="versions">${icon('history', 15)} 今天 14:26 ${icon('down', 13)}</button>
      <button data-do="privacy" title="模型与数据说明" aria-label="模型与数据说明">${icon('shield', 17)}</button>
    </header>
    <h1>潜空间扩散的工作原理</h1>
    <button data-do="source" class="summary-source">${icon('link', 16)} fieldnotes.example ${icon('down', 13)}</button>
    <p>潜空间扩散将大部分计算移到尺寸更小的特征图上，把图像生成分成压缩、去噪和还原三个阶段。</p>
    <h3>编码器保留什么？</h3>
    <p>编码器用更少的空间位置保留物体轮廓、构图和纹理等视觉信息。一张 512 × 512 的图片可以表示为 64 × 64 的网格，每个位置有 4 个通道。</p>
    <h3>为什么效率更高？</h3>
    <p>最耗时的去噪过程需要重复多次。每次只处理原来 1/64 的空间位置，最后再由解码器一次性还原到目标分辨率。</p>
    <h3>压缩的代价</h3>
    <p>压缩过强可能丢失小字和精细纹理。选择压缩比例时需要权衡细节与计算成本。</p>
  </article>`
}
function reading() {
  return `<main class="reading" data-pane="${pane}">
    ${webToolbar()}${tabs()}${article()}
    <div class="divider" title="调整网页与问答面板宽度" role="separator" aria-label="调整面板宽度" aria-valuemin="30" aria-valuemax="75" aria-valuenow="58" aria-orientation="vertical" tabindex="0"></div>
    <section class="side">${view === 'summary' ? summary() : dialogue()}</section>
  </main>`
}

function paperChat() {
  return `<main class="papers">
    <aside class="reference">
      <header>参考文献 ${button('plus', '选择文献', 'library')}</header>
      <h2>生成模型 ${icon('down', 15)}</h2>
      ${papers.slice(0, 3).map(([title, authors, year], i) => `<div class="paper-option">
        <span class="${!i ? 'selected' : ''}">${!i ? icon('check', 13) : ''}</span>
        <div>${title}<small>${authors.split(',')[0]}　${year}</small></div>
      </div>`).join('')}
      <h2>历史对话</h2>
      <button class="active-thread" data-do="paper">${icon('chat', 16)} latent 的压缩与效率</button>
      <p>${icon('chat', 16)} 扩散模型中的噪声调度</p>
      <p>${icon('chat', 16)} VAE 的重参数化技巧</p>
    </aside>
    <section class="paper-thread">
      <header>${button('panel', '参考文献', 'reference')}
        <h2>${blank ? '新对话' : 'latent 的压缩与效率'}</h2>
        <button class="ref-count" data-do="reference">${icon('book', 16)} 1 篇论文</button>
        ${button('pen', '新对话', 'new', 19)}
        ${button('sliders', '对话设置')}
      </header>${dialogue(true)}
    </section>
  </main>`
}
function library() {
  return `<main class="library"><section>
    <header><h1>文献库</h1><div class="spacer"></div>
      <button disabled>${icon('plus', 17)} 新建知识库</button>
      <button class="primary" disabled>${icon('upload', 17)} 导入文档</button>
    </header>
    <div class="collections"><button class="current" disabled>生成模型 <small>5</small></button>
      <button disabled>信息检索 <small>12</small></button><button disabled>阅读笔记 <small>8</small></button></div>
    <div class="filters">
      ${['全部', '未读', '在读', '已读'].map((s, i) => `<button aria-pressed="${!i}" data-filter="${s}">${s}</button>`).join('')}
      <div class="spacer"></div>
      <label>${icon('search', 17)}<input aria-label="搜索文献" placeholder="搜索标题、作者或标签"></label>
      <button disabled>全部格式 ${icon('down', 14)}</button><button disabled>最近添加 ${icon('down', 14)}</button>
    </div>
    <div class="catalogue">
      ${papers.map(([title, authors, year, status], i) => `<article data-status="${status}">
        <div class="cover cover-${i}"><span></span></div>
        <div class="paper-info"><h2>${title}</h2><p>${authors}</p></div>
        <time>${year}</time><span class="state">${status}</span>
        ${button('more', '文档操作', 'doc-actions')}
      </article>`).join('')}
      <p class="none">没有匹配的文献</p>
    </div>
  </section></main>`
}
function render(scene) {
  if (!scenes.includes(scene)) return
  view = scene
  pane = scene === 'summary' ? 'summary' : 'chat'
  blank = false
  review.querySelectorAll('[data-view]').forEach(item => item.setAttribute('aria-pressed', item.dataset.view === scene))
  app.innerHTML = rail() + ({ home: start, first: start, chat: reading, summary: reading, library, paper: paperChat })[scene]()
  const bar = app.querySelector('.divider')
  if (bar) {
    const layout = bar.parentElement
    const width = v => {
      const min = Math.max(30, 310 / layout.clientWidth * 100)
      const max = Math.min(75, 100 - 320 / layout.clientWidth * 100)
      const n = Math.max(min, Math.min(max, v))
      layout.style.setProperty('--ratio', n + '%')
      bar.setAttribute('aria-valuenow', Math.round(n))
    }
    bar.onpointerdown = e => bar.setPointerCapture(e.pointerId)
    bar.onpointermove = e => {
      if (bar.hasPointerCapture(e.pointerId)) width((e.clientX - layout.getBoundingClientRect().x) / layout.clientWidth * 100)
    }
    bar.ondblclick = () => width(58)
    bar.onkeydown = e => {
      const n = Number(bar.getAttribute('aria-valuenow'))
      width(({ ArrowLeft: n - 2, ArrowRight: n + 2, Home: 30, End: 75 })[e.key] ?? n)
    }
  }
}
function openExample() {
  render('chat')
  if (matchMedia('(max-width: 800px)').matches) selectTab('web')
}
function selectTab(next) {
  closePopup()
  pane = next
  const layout = app.querySelector('.reading')
  if (!layout) return
  if (next !== 'web') {
    view = next
    const side = app.querySelector('.side')
    if (!side.querySelector('.report')) side.insertAdjacentHTML('beforeend', summary())
    if (!side.querySelector('.thread')) side.insertAdjacentHTML('beforeend', dialogue())
    side.querySelector('.report').hidden = next !== 'summary'
    side.querySelector('.thread').hidden = next !== 'chat'
    review.querySelectorAll('[data-view]').forEach(item => item.setAttribute('aria-pressed', item.dataset.view === next))
  }
  layout.dataset.pane = next
  app.querySelector('.tabs').outerHTML = tabs()
}
let trigger
function closePopup() {
  document.querySelector('.popup')?.remove()
  if (trigger?.isConnected && document.activeElement === document.body) trigger.focus({ preventScroll: true })
  trigger = null
}
function popup(title, body, low = false) {
  const host = pane === 'web' ? app.querySelector('main') : app.querySelector('.side, .paper-thread, .landing, .library')
  host.insertAdjacentHTML('beforeend', `<section role="dialog" aria-label="${title}" class="popup ${low ? 'low' : ''}">
    <header><b>${title}</b>${button('close', '关闭', 'close', 16)}</header>${body}
  </section>`)
  trigger = document.activeElement
  host.querySelector('.popup button').focus({ preventScroll: true })
}
matchMedia('(max-width: 800px)').addEventListener('change', event => {
  if (pane === 'web' && !event.matches) selectTab(view)
})
function updateFilters() {
  const mode = document.querySelector('.filters [aria-pressed=true]').dataset.filter
  const text = document.querySelector('.filters input').value.toLowerCase().trim()
  for (const row of document.querySelectorAll('.catalogue article')) {
    row.hidden = (mode !== '全部' && mode !== row.dataset.status) || !row.textContent.toLowerCase().includes(text)
  }
}
document.addEventListener('click', async e => {
  const item = e.target.closest('button')
  if (!e.target.closest('.popup')) closePopup()
  if (!item) return
  const action = item.dataset.do
  if (item.dataset.view) return item.classList.contains('web-row') ? openExample() : render(item.dataset.view)
  if (item.dataset.filter) {
    document.querySelectorAll('[data-filter]').forEach(b => b.setAttribute('aria-pressed', b === item))
    return updateFilters()
  }
  if (!action) return
  closePopup()
  if (action === 'hide') review.hidden = true
  if (['chat', 'summary', 'web'].includes(action)) return selectTab(action)
  if (['library', 'paper', 'home'].includes(action)) return render(action)
  if (action === 'refresh') app.querySelector('.site').scrollTop = 0
  if (action === 'reference') app.querySelector('.papers').classList.toggle('switch')
  if (action === 'all') popup('网页历史', webRows(true))
  if (action === 'history') popup('本页对话', `<button data-view="chat">latent 的压缩与效率</button><h3>最近网页</h3>${webRows()}`)
  if (action === 'versions') popup('摘要历史', '<button data-view="summary">今天 14:26</button>')
  if (action === 'source') popup('来源', view === 'paper'
    ? `<p>${papers[0][0]}</p><p>第 4 页</p>`
    : `<p>How latent diffusion works</p><p>https://fieldnotes.example/latent-diffusion</p><p>读取于今天 14:26</p><details><summary>来源指纹</summary><p>${'ab6f054c'.repeat(8)}</p></details>`)
  if (action === 'privacy' || action === 'generate') popup('模型与数据', view === 'paper'
    ? '<p>提问时，问题、相关对话和选中的论文片段会发送给模型服务。</p>'
    : `<p>提问或生成摘要时，当前网页内容会发送给所选模型服务。</p><p>本机保留网页记录、问答、摘要及其引用图片，不保存网页正文。</p>${action === 'generate' ? '<button data-view="summary">重新生成</button>' : ''}`, action === 'privacy' && view !== 'summary')
  if (action === 'doc-actions') popup('文档操作', '<button disabled>编辑文档信息</button><button disabled>移动到知识库</button><button disabled>标记完成</button><button disabled>删除</button>')
  if (action === 'new') {
    if (pane === 'web') selectTab('chat')
    blank = true
    app.querySelector('.thread').outerHTML = dialogue(view === 'paper')
    if (view === 'paper') app.querySelector('.paper-thread h2').textContent = '新对话'
    app.querySelector('textarea').focus()
  }
  if (action === 'model') popup('对话配置', `<button data-do="deep">DeepSeek V3　deepseek-chat</button><button data-do="openai">GPT-4o　gpt-4o</button>`, true)
  if (['deep', 'openai'].includes(action)) {
    model = action === 'deep' ? 'DeepSeek V3' : 'GPT-4o'
    app.querySelector('.model').innerHTML = modelIcon() + ' ' + model + icon('down', 14)
  }
  if (action === 'prompts') popup('快捷问题', ['概括主要观点', '解释关键概念', '分析研究局限'].map(name => `<button data-do="prompt">${name}</button>`).join(''), true)
  if (action === 'prompt') {
    const box = app.querySelector('textarea')
    box.value = item.textContent
    box.dispatchEvent(new Event('input', { bubbles: true }))
    box.focus()
  }
  if (action === 'copy') {
    const body = item.closest('.answer')
    try {
      await navigator.clipboard.writeText([...body.querySelectorAll('p,h3')].map(p => p.textContent).join('\n'))
      item.innerHTML = icon('check', 16)
      setTimeout(() => { item.innerHTML = icon('copy', 16) }, 1400)
    } catch { popup('复制回答', '<p>浏览器未允许剪贴板访问，可直接选中回答复制。</p>') }
  }
})
document.addEventListener('submit', e => {
  e.preventDefault()
  if (e.target.dataset.go === 'chat') return openExample()
  const question = e.target.querySelector('textarea').value.trim()
  if (!question) return
  const list = app.querySelector('.messages')
  list.insertAdjacentHTML('beforeend', `<div class="exchange"><div class="question"><p></p>${avatar('reader')}</div><div class="response">${avatar('papermind')}<section class="answer"><p>这轮问答只在本地预览，未请求模型。</p></section></div></div>`)
  list.lastElementChild.querySelector('p').textContent = question
  list.scrollTop = list.scrollHeight
  e.target.reset()
  e.target.querySelector('.send').disabled = true
})
document.addEventListener('input', e => {
  if (e.target.matches('textarea')) app.querySelector('.send').disabled = !e.target.value.trim()
  if (e.target.matches('.filters input')) updateFilters()
})
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (document.querySelector('.popup')) closePopup()
    else review.hidden = false
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.target.matches('textarea')) {
    e.preventDefault()
    e.target.form.requestSubmit()
  }
})
formal.onchange = () => {
  if (!['chat', 'paper'].includes(view)) return render('chat')
  app.querySelectorAll('.avatar').forEach(el => { el.outerHTML = avatar(el.closest('.question') ? 'reader' : 'papermind') })
}
render(scenes.includes(search.get('view')) ? search.get('view') : 'home')
