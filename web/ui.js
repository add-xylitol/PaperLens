'use strict'
const $ = (s) => document.querySelector(s),
  app = $('#app'),
  modal = $('#modal'),
  topbar = $('#top')
const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  )
const ico = (name, sz = 18) =>
  `<svg width="${sz}" height="${sz}" class="ico" aria-hidden="true"><use href="/icons.svg#i-${name}"/></svg>`
const button = (id, label, icon, cls = '', attr = '') =>
  `<button data-act="${id}" class="${cls}" ${attr}>${icon ? ico(icon) : ''}${label}</button>`
const ib = (id, icon, title) => button(id, '', icon, 'iconbtn', `title="${title}" aria-label="${title}"`)
const levels = { plain: '通俗入门', deep: '研究精读', review: '审稿视角' }
const states = { ready: '已完成', reading: '精读中', queue: '排队中', paused: '已暂停', error: '待处理' }
const names = { txt: 'TXT', md: 'Markdown', pdf: 'PDF', url: '链接', html: '网页', docx: 'Word' }
const active = (d) => ['queue', 'reading'].includes(d.state)
const fmt = (n) => String(n).padStart(2, '0')
const pdf = () => paper.format === 'pdf'
let paper,
  jobs = [],
  profile,
  view,
  mode = 'url',
  upload = null,
  timer,
  toastTimer,
  submitting = false
let pg = 1,
  tab = 'overview',
  zoom = 1,
  anchor = '',
  origMode = 'image',
  phone = 'notes',
  busy = '',
  question = '',
  code = 0
const storageKey = (p) => 'paperlens:' + p.id
const math = (el) =>
  window.renderMathInElement?.(el, {
    throwOnError: false,
    trust: false,
    strict: 'ignore',
    delimiters: [
      { left: '$$', right: '$$', display: true },
      { left: '$', right: '$', display: false },
      { left: '\\(', right: '\\)', display: false },
      { left: '\\[', right: '\\]', display: true },
    ],
  })
function toast(msg) {
  clearTimeout(toastTimer)
  $('#toast').textContent = msg
  $('#toast').classList.add('on')
  toastTimer = setTimeout(() => $('#toast').classList.remove('on'), 4200)
}
async function api(path, body = null, h = {}) {
  const res = await fetch('/api/' + path, {
    method: body === null ? 'GET' : 'POST',
    headers: { 'X-PaperLens': '1', ...h },
    body,
  })
  const v = await res.json()
  if (!res.ok) throw Error(v.error || '请求未完成')
  return v
}
function dialog(title, html) {
  modal.innerHTML = `<div class="between"><h2>${title}</h2>${ib('close', 'x', '关闭')}</div>` + html
  if (!modal.open) modal.showModal()
}
function header() {
  topbar.innerHTML = `<div class="bar"><a class="brand" href="#home"><img src="/logo.svg" width="34" height="34" alt="">PaperLens</a>
 <nav><a href="#home" class="${view === 'home' ? 'chosen' : ''}">${ico('book-open-text')}论文精读</a>
 <a href="#library" class="${view === 'home' ? '' : 'chosen'}">${ico('library')}文献库</a></nav>
 <div class="row tools">${view === 'reader' ? button('export', '导出笔记', 'download', 'linebtn') : ''}${button('help', '<span>使用说明</span>', 'circle-help', 'muted', 'aria-label="使用说明"')}</div></div>`
}
function home() {
  header()
  app.innerHTML = `<div class="wrap">
 <div class="hero"><div><h1>读懂一篇论文<span>。</span></h1><p>梳理研究思路，逐页拆解方法与证据，随时回到原文核对。</p></div><img src="/plates.svg" alt=""></div>
 <section class="importer">
  <div class="inputs"><input type="file" id="file" accept=".pdf,.docx,.txt,.md" hidden>
  <button class="drop" id="drop" data-act="pick"></button>
  <div class="or">或</div>
  <div class="entry"><div class="switch">${button('url', '输入链接', 'link-2', 'sel')}${button('text', '粘贴正文', 'align-left')}</div>
  <textarea id="url" spellcheck="false" aria-label="文章链接" placeholder="粘贴论文链接、DOI 或 arXiv 编号"></textarea>
  <textarea id="text" aria-label="文章正文" hidden placeholder="粘贴文章标题和全文…"></textarea>
  <div class="hint" id="hint">支持公开网页、PDF 直链和 arXiv 论文</div>
  </div></div>
  <div class="actionrow"><label class="options">${ico('sliders-horizontal')}<span>精读视角</span><select id="level" aria-label="精读视角"><option value="deep">研究精读</option><option value="plain">通俗入门</option><option value="review">审稿视角</option></select>${ico('chevron-down', 15)}</label>
  ${button('focus', '关注重点', 'plus', 'muted', 'aria-expanded="false"')}
  <button data-act="start" class="primary" id="start">开始精读 ${ico('arrow-right', 19)}</button></div>
  <div id="focusbox" hidden><input id="focus" aria-label="关注重点" maxlength="300" placeholder="例如：我刚接触这个领域，请重点讲解图 2 和实验对照设置"></div>
 </section>
 <div class="privacy">${ico('shield-check', 16)}<span>文件和笔记保存在本机。开始后，正文和 PDF 页图将通过本机 Codex 发送给 OpenAI 分析，使用当前账号额度。</span></div>
 <div class="between recent"><h2>最近阅读</h2><a href="#library">全部文献 ${ico('chevron-right', 16)}</a></div><div id="list"></div></div>`
  upload = null
  mode = 'url'
  fillDrop()
  $('#file').onchange = (e) => choose(e.target.files[0])
  const el = $('#drop')
  el.ondragover = (e) => {
    e.preventDefault()
    el.classList.add('hover')
  }
  el.ondragleave = () => el.classList.remove('hover')
  el.ondrop = (e) => {
    e.preventDefault()
    el.classList.remove('hover')
    choose(e.dataTransfer.files[0])
  }
  for (let n of ['text', 'url'])
    $('#' + n).oninput = () => {
      if (upload) {
        upload = null
        fillDrop()
      }
    }
}
function fillDrop() {
  $('#drop').innerHTML = upload
    ? `<span class="cloud">${ico('file-check-2', 29)}</span><b>${esc(upload.name)}</b><small>${Math.max(1, Math.round(upload.size / 1024))} KB · 点击更换文件</small>`
    : `<span class="cloud">${ico('cloud-upload', 31)}</span><b><em>点击上传</em> 或拖入文件</b><small>PDF、DOCX、TXT、MD · 最大 40 MB</small>`
}
function choose(f) {
  if (!f) return
  if (!/\.(pdf|docx|txt|md)$/i.test(f.name) || f.size > 40 * 1024 ** 2 || !f.size) {
    toast('请选择 40 MB 以内的 PDF、DOCX、TXT 或 MD 文件。')
    return
  }
  upload = f
  $('#url').value = $('#text').value = $('#file').value = ''
  fillDrop()
}
async function submit() {
  if (submitting) return
  const val = $('#' + mode).value.trim()
  if (!upload && !val) {
    toast('请上传论文、输入链接或粘贴正文。')
    $('#' + mode).focus()
    return
  }
  if (!upload && mode === 'url' && val.length > 4000) {
    toast('地址过长，粘贴文章请使用「粘贴正文」。')
    return
  }
  if (!upload && mode === 'text' && val.length < 40) {
    toast('正文过短，请粘贴完整文章。')
    return
  }
  const kind = upload ? upload.name.split('.').pop().toLowerCase() : mode === 'url' ? 'url' : 'txt'
  const name = upload ? upload.name : val.split('\n')[0].slice(0, 95)
  submitting = true
  $('#start').disabled = true
  $('#start').textContent = '正在导入…'
  try {
    const { id } = await api('jobs', upload || val, {
      'X-Kind': kind,
      'X-Name': encodeURIComponent(name),
      'X-Level': $('#level').value,
      'X-Focus': encodeURIComponent($('#focus').value.trim()),
    })
    location.hash = id
  } finally {
    submitting = false
    if ($('#start')) {
      $('#start').disabled = false
      $('#start').innerHTML = '开始精读 ' + ico('arrow-right')
    }
  }
}
function library() {
  header()
  app.innerHTML = `<div class="wrap lib"><div class="between"><h1>文献库</h1><a class="primary" href="#home">${ico('plus')}新建精读</a></div><label class="search">${ico('search')}<input placeholder="搜索标题或文件名" id="search" type="search"></label><div id="list"></div></div>`
  $('#search').oninput = list
}
function list() {
  let term = $('#search')?.value.toLowerCase() || ''
  let rows = jobs.filter((x) => (x.name + ' ' + x.title).toLowerCase().includes(term))
  if (view === 'home') rows = rows.slice(0, 3)
  $('#list').innerHTML =
    rows
      .map((d) => {
        let time = new Date(d.created)
        return `<div class="docrow"><a href="#${d.id}">
 <div class="thumb">${d.format === 'pdf' ? `<img src="/api/${d.id}/p1.jpg" alt="">` : ico('file-text', 24)}</div>
 <div class="desc"><b>${d.sample ? '<span class="tag">示例</span>' : ''}${esc(d.title || d.name)}</b>
 <small>${names[d.format] || '文章'}${d.total ? ' · ' + d.total + (d.format === 'pdf' ? ' 页' : ' 段') : ''}　/　${levels[d.level]}　/　${time.getFullYear()}.${fmt(time.getMonth() + 1)}.${fmt(time.getDate())}</small></div>
 <span class="status ${d.state}">${ico(d.state === 'ready' ? 'circle-check' : active(d) ? 'clock-3' : 'info', 15)}${states[d.state]}${active(d) ? ' ' + d.progress + '%' : ''}</span>
 ${ico('arrow-up-right')}</a>${view === 'library' && !active(d) ? ib('delete:' + d.id, 'trash-2', '删除本地记录') : ''}</div>`
      })
      .join('') ||
    `<div class="empty">${term ? '没有匹配的论文。' : '导入论文后，精读记录会保存在这里。'}</div>`
}
async function refreshList(epoch) {
  profile = await api('jobs')
  if (code !== epoch) return
  jobs = profile.jobs
  list()
  if (!profile.codex && view === 'home')
    $('.privacy span').textContent = '未检测到 Codex CLI，请先在本机安装并登录 Codex。'
  if (jobs.some(active)) timer = setTimeout(() => refreshList(epoch).catch(error), 2200)
}
function progress(d) {
  if (d.state === 'ready') return ''
  return `<div class="progress ${d.state}"><div class="between">
 <div>${active(d) ? '<span class="spinner"></span>' : ico('circle-alert')}${esc(d.stage)} · ${d.progress}%</div>
 ${active(d) ? button('pause', '暂停', 'pause', 'plain') : button('resume', '继续处理', 'refresh-cw', 'plain')}</div>
 <div class="rail"><i style="width:${d.progress}%"></i></div>
 ${d.error ? '<p>' + esc(d.error) + '</p>' : ''}</div>`
}
const badge = (ref, text = '') =>
  `<button class="ref" data-act="ref:${esc(ref)}" title="查看原文 ${esc(ref)}">${ico('scan-line', 13)}${esc(text || ref.replace(/^P(\d+)B(\d+)$/, '$1 · $2'))}</button>`
function reader() {
  const d = paper
  header()
  document.title = (d.title || d.name) + ' · PaperLens'
  if (!d.pages) {
    app.innerHTML = `<div class="wrap prep"><a href="#home">${ico('arrow-left')} 返回导入</a><section><h2>${esc(d.name)}</h2>${progress(d)}<p>${active(d) ? '正在获取正文，离开本页后仍会继续。请保持本机服务运行。' : '可以回到首页换一个地址，或直接上传文件。'}</p></section></div>`
    return
  }
  app.innerHTML = `<div class="desk">
 <div class="dochead">${ib('back', 'arrow-left', '返回文献库')}<div><h2>${esc(d.title || d.name)}</h2><small>${levels[d.level]}　·　${names[d.format]}　·　已解读 ${d.done} / ${d.total} ${pdf() ? '页' : '段'}${d.focus ? '　·　' + esc(d.focus) : ''}</small></div>
 ${d.resolved && /^https?:\/\//i.test(d.resolved) ? `<a class="plain pdfopen" target="_blank" rel="noopener noreferrer" href="${esc(d.resolved)}">来源 ${ico('external-link', 14)}</a>` : ''}
 <div class="mobiletoggle">${button('original', '原文')}${button('notes', '讲解')}</div>
 ${pdf() ? `<a class="linebtn pdfopen" href="/api/${d.id}/source.pdf" target="_blank" rel="noopener">${ico('external-link', 15)}打开 PDF</a>` : ''}</div>
 ${progress(d)}
 <div class="split"><section id="source"></section><section class="notes"><div id="tabs"></div><div id="notes"></div></section></div></div>`
  showPhone()
  sourcePane()
  notesPane()
}
function showPhone() {
  $('.split').dataset.phone = phone
  for (const b of document.querySelectorAll('.mobiletoggle button'))
    b.classList.toggle('sel', b.dataset.act === phone)
}
function sourcePane() {
  const p = paper.pages[pg - 1],
    b = p.blocks.find((b) => b.id === anchor)
  const mode = pdf() ? origMode : 'text'
  const tr = paper.translations[pg]
  const hasText = mode === 'text'
  let preview
  if (!hasText) {
    const r = b?.box
    const highlight = r
      ? `<span id="glow" style="left:${r[0] * 100}%;top:${r[1] * 100}%;width:${(r[2] - r[0]) * 100}%;height:${(r[3] - r[1]) * 100}%"></span>`
      : ''
    preview = `<div class="pageimg" style="width:${zoom * 100}%"><img alt="第 ${pg} 页原文" src="/api/${paper.id}/p${pg}.jpg">${highlight}</div>`
  } else {
    preview = `<div class="raw">${p.blocks.map((x, i) => `<div class="block ${x.id === anchor ? 'marked' : ''}" data-id="${x.id}"><button data-act="quote:${x.id}" title="就本段提问">${x.id} ${ico('message-circle', 14)}</button><div>${esc(x.text)}</div>${tr ? '<p>' + esc(tr[i].text) + '</p>' : ''}</div>`).join('')}</div>`
  }
  $('#source').innerHTML =
    `<div class="pbar"><div class="pager">${ib('prev', 'chevron-left', '上一页')}<label><select id="pages" aria-label="跳转原文页">${paper.pages.map((x, i) => `<option value="${i + 1}" ${pg === i + 1 ? 'selected' : ''}>${i + 1} / ${paper.total}</option>`).join('')}</select>${ico('chevron-down', 14)}</label>${ib('next', 'chevron-right', '下一页')}</div>
 <div class="row">${hasText ? '' : ib('minus', 'minus', '缩小') + ib('plus', 'plus', '放大')}
 ${pdf() ? button('toggle-source', hasText ? '页图' : '文本', hasText ? 'image' : 'align-left', 'plain') : ''}
 ${button('translate', tr ? '双语' : busy === 'translate' ? '翻译中…' : '翻译本页', 'languages', 'plain', busy || paper.state !== 'ready' ? 'disabled' : '')}</div></div>
 ${p.ocr ? '<div class="warn">本页文字较少或经过 OCR，数字和公式请核对页图。</div>' : ''}
 ${paper.format === 'html' || paper.format === 'docx' ? '<div class="warn">按所提取的正文分段，未包含外部图片。请对照原件检查完整性。</div>' : ''}
 <div class="sourcebody">${preview}</div>
 ${b && !hasText ? `<button class="excerpt" data-act="toggle-source"><strong>${esc(b.id)}</strong> ${esc(b.text.slice(0, 160))}</button>` : ''}`
  $('#pages').onchange = (e) => jump(+e.target.value)
  $('[data-act="prev"]').disabled = pg <= 1
  $('[data-act="next"]').disabled = pg >= paper.total
  const seek = () => {
    const el = $('#glow') || $('.marked'),
      box = $('.sourcebody')
    if (el && box) {
      let a = el.getBoundingClientRect(),
        c = box.getBoundingClientRect()
      box.scrollTop += a.top - c.top - Math.max(24, (c.height - a.height) / 2)
      box.scrollLeft += (a.left + a.right - c.left - c.right) / 2
    }
  }
  if ($('.pageimg img')) $('.pageimg img').onload = seek
  requestAnimationFrame(seek)
  if (tr && hasText) document.querySelectorAll('.raw p').forEach(math)
}
function jump(n, ref = '') {
  if (n < 1 || n > paper.total) return
  pg = n
  anchor = ref
  localStorage.setItem(storageKey(paper), String(n))
  sourcePane()
  if (tab === 'detail') notesPane()
}
const tabs = { overview: '全篇导读', detail: '逐页精读', figures: '图表公式', quiz: '自测', ask: '追问' }
const item = (i) =>
  `<div class="item"><h4><span class="tag">${esc(i.kind)}</span>${esc(i.label)} ${badge(i.ref)}</h4><p>${esc(i.body)}</p></div>`
function mapHtml() {
  const pages = paper.details
  const marks = pages.map((row) => {
    let tally = [0, 0, 0]
    if (row)
      for (const entry of row.items)
        tally[/图|表/.test(entry.kind) ? 1 : /公式|推导/.test(entry.kind) ? 2 : 0]++
    return tally
  })
  const max = Math.max(1, ...pages.map((x) => x?.items.length || 0))
  const sum = pages.reduce((n, row) => n + (row?.items.length || 0), 0)
  const unit = pdf() ? '页' : '段'
  return `<section class="readmap"><div class="between"><h4>精读地图</h4><small>${pages.length} ${unit} · ${sum} 条讲解</small></div>
 <div class="hist">${marks
   .map((m, i) => {
     const r = pages[i],
       name = '第 ' + (i + 1) + ' ' + unit + '　' + (r?.title || '等待精读')
     return `<button data-act="map:${i + 1}" title="${esc(name)}" aria-label="${esc(name)}"><span class="plot">${m.map((n, j) => `<i class="stack s${j}" style="height:${(n / max) * 100}%"></i>`).join('')}</span><small>${i + 1}</small></button>`
   })
   .join('')}</div>
 <div class="legend"><span><i class="s0"></i>讲解与辨析</span><span><i class="s1"></i>图表</span><span><i class="s2"></i>公式</span><small>点击跳转</small></div></section>`
}
function overviewHtml(o) {
  return `<div class="lead"><small>核心发现</small><h3>${esc(o.subtitle)}</h3><p>${esc(o.thesis)}</p></div>${mapHtml()}
 <h3>作者想解决什么问题？</h3><p>${esc(o.question)}</p>
 <div class="example"><h4>${ico('lightbulb')} 用一个例子理解</h4><p>${esc(o.analogy)}</p></div>
 <h3>方法与论证</h3><div class="flow">${o.steps.map((s, i) => `<div><span>${i + 1}</span><h4>${esc(s.label)} ${badge(s.ref)}</h4><p>${esc(s.body)}</p></div>`).join('')}</div>
 <h3>哪些证据支持结论？</h3>${o.evidence.map((e) => `<div class="evidence"><h4>${esc(e.claim)} ${badge(e.ref)}</h4><p>${esc(e.detail)}</p><div><b>证据边界</b>　${esc(e.limit)}</div></div>`).join('')}
 <h3>局限与未解问题</h3><ul>${o.limits.map((x) => '<li>' + esc(x) + '</li>').join('')}</ul>
 <h3>关键术语</h3>${o.vocab.map((x) => `<details><summary>${esc(x.name)}</summary><p>${esc(x.definition)} ${badge(x.ref)}</p></details>`).join('')}
 ${button('tab:detail', '继续逐页精读', 'book-open', 'nextbtn')}`
}
function notesPane() {
  const o = paper.overview,
    a = paper.details[pg - 1],
    ready = paper.state === 'ready'
  $('#tabs').innerHTML = Object.entries(tabs)
    .map(([k, v]) => button('tab:' + k, v, null, tab === k ? 'chosen' : ''))
    .join('')
  let html = ''
  if (tab === 'overview' && o) html = overviewHtml(o)
  if (tab === 'detail') {
    html = `<label class="navigator"><select aria-label="精读目录" id="chapters">${paper.pages.map((p, i) => `<option ${p.n === pg ? 'selected' : ''} value="${p.n}">${fmt(p.n)}　${esc(paper.details[i]?.title || '等待精读')}</option>`).join('')}</select>${ico('chevron-down', 17)}</label>`
    if (a)
      html += `<div class="lead"><small>${pdf() ? '第 ' + pg + ' 页' : '第 ' + pg + ' 段'} · 阅读要点</small><h3>${esc(a.title)}</h3><p>${esc(a.gist)}</p></div>${a.items.map(item).join('')}
 <div class="between">${button('prev-read', '上一页', 'chevron-left', 'linebtn', pg === 1 ? 'disabled' : '')}${pg === paper.total ? button('tab:quiz', '开始自测', 'book-check', 'linebtn') : button('next-read', '下一页', 'chevron-right', 'linebtn')}</div>`
    else html += '<div class="empty">这一页还没有完成精读，可先浏览原文或已完成的页面。</div>'
  }
  if (tab === 'figures') {
    let a = paper.details
      .filter(Boolean)
      .flatMap((p) => p.items.filter((i) => /图|表|公式|推导/.test(i.kind)))
    html =
      '<p class="caption">从已完成的讲解中提取图表和公式。点击蓝色出处，定位到原文页及相关段落。</p>' +
      (a.map(item).join('') || '<div class="empty">暂未识别到单独的图表或公式讲解。</div>')
  }
  if (tab === 'quiz' && o)
    html =
      '<p class="caption">先试着自己回答，展开参考答案后再核对原文。</p>' +
      o.quiz
        .map(
          (q, i) =>
            `<section class="quiz"><small>问题 ${fmt(i + 1)}</small><h4>${esc(q.question)}</h4><details><summary>查看参考答案</summary><p>${esc(q.answer)} ${badge(q.ref)}</p></details></section>`,
        )
        .join('')
  if (tab === 'ask') {
    html =
      paper.questions
        .map(
          (q) =>
            `<div class="q">${esc(q.question)}</div><div class="answer">${esc(q.text)} <div>${q.refs.map((x) => badge(x)).join(' ')}</div></div>`,
        )
        .join('') ||
      '<div class="empty">问问文章里的方法、图表或证据。<br>回答会结合当前页和全文材料，附上可核对的出处。</div>'
    html += `<div class="compose"><textarea id="question" ${busy ? 'disabled' : ''} aria-label="追问问题" maxlength="1200" placeholder="例如，这一页的结论依赖哪些假设？">${esc(question)}</textarea><div class="between"><small>${ready ? '参考第 ' + pg + (pdf() ? ' 页' : ' 段') + ' 和全文材料' : '精读完成后可追问'}</small>${button('ask', busy === 'ask' ? '思考中…' : '提问', 'send', 'primary', busy || !ready ? 'disabled' : '')}</div></div>`
  }
  const box = $('#notes')
  box.innerHTML =
    html || '<div class="empty">正在梳理文章主线和证据。<br>已完成的部分可在「逐页精读」中查看。</div>'
  if ($('#chapters')) $('#chapters').onchange = (e) => jump(+e.target.value)
  if ($('#question')) $('#question').oninput = (e) => (question = e.target.value)
  math(box)
  box.scrollTop = tab === 'ask' ? box.scrollHeight : 0
}
function exportNotes() {
  if (!paper?.pages) {
    toast('还没有可导出的内容。')
    return
  }
  const d = paper,
    o = d.overview
  const lines = [
    '# ' + d.title,
    '',
    d.link ? '来源　' + d.link : '原文件　' + d.name,
    '精读视角　' +
      levels[d.level] +
      '　｜　已解读 ' +
      d.done +
      ' / ' +
      d.total +
      (pdf() ? ' 页' : ' 段') +
      (d.state === 'ready' ? '' : '（草稿）'),
    'P 为 PDF 物理页或正文分段，B 为该页的原文块。以下为模型讲解，请对照原文核查。',
  ]
  const add = (...values) => lines.push('', ...values)
  if (o) {
    add('## ' + o.subtitle, o.thesis)
    add('### 研究问题', o.question)
    add('### 直观例子', o.analogy)
    add('### 方法与论证')
    o.steps.forEach((s) => add('**' + s.label + '** 〔' + s.ref + '〕', s.body))
    add('### 关键证据')
    o.evidence.forEach((e) =>
      add('**' + e.claim + '** 〔' + e.ref + '〕', e.detail, '', '证据边界　' + e.limit),
    )
    add('### 局限', ...o.limits.map((t) => '- ' + t))
    add('### 术语', ...o.vocab.map((t) => '- **' + t.name + '**　' + t.definition + ' 〔' + t.ref + '〕'))
  }
  add('## 逐页精读')
  d.details.forEach((p, i) => {
    add('### ' + (i + 1) + '　' + (p?.title || '待完成'))
    if (!p) return
    add(p.gist)
    p.items.forEach((x) => add('**' + x.label + '** 〔' + x.ref + '〕', x.body))
    if (d.translations[i + 1])
      d.translations[i + 1].forEach((line, k) =>
        add('〔' + line.ref + '〕 ' + d.pages[i].blocks[k].text, '', line.text),
      )
  })
  if (o) {
    add('## 自测')
    o.quiz.forEach((q) => add('**' + q.question + '**', q.answer + ' 〔' + q.ref + '〕'))
  }
  if (d.questions.length) {
    add('## 追问记录')
    d.questions.forEach((q) => add('**' + q.question + '**', q.text + ' 〔' + q.refs.join('、') + '〕'))
  }
  const a = document.createElement('a')
  a.download = d.title.replace(/[^a-zA-Z0-9一-龥 ._-]/g, '').slice(0, 70) + '-精读.md'
  a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' }))
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}
async function supplement(action) {
  if (busy) return
  if (action === 'ask' && !question.trim()) {
    toast('请先输入想问的问题。')
    return
  }
  const epoch = code,
    num = pg
  busy = action
  if (action === 'translate' && paper.translations[pg]) {
    busy = ''
    origMode = 'text'
    sourcePane()
    toast('本页已显示双语对照。')
    return
  }
  if (action === 'translate') toast('正在翻译这一页，完成后会显示双语对照。')
  sourcePane()
  if (tab === 'ask') notesPane()
  try {
    const d = await api(paper.id + '/' + action, JSON.stringify({ page: num, question: question.trim() }))
    if (epoch !== code) return
    paper = d
    if (action === 'translate' && num === pg) {
      origMode = 'text'
      toast('本页双语对照已保存。')
    }
    if (action === 'ask') question = ''
  } finally {
    if (epoch === code) {
      busy = ''
      sourcePane()
      if (tab === 'ask') notesPane()
    }
  }
}
async function action(key) {
  let [a, v] = key.split(':')
  switch (a) {
    case 'pick':
      $('#file').click()
      break
    case 'start':
      await submit()
      break
    case 'url':
    case 'text':
      mode = a
      for (const k of ['url', 'text']) {
        $('#' + k).hidden = k !== a
        $('[data-act="' + k + '"]').classList.toggle('sel', k === a)
      }
      $('#hint').textContent =
        a === 'url' ? '支持公开网页、PDF 直链和 arXiv 论文' : '正文会按阅读长度自动分段，建议保留标题与小节。'
      $('#' + a).focus()
      break
    case 'focus':
      $('#focusbox').hidden = !$('#focusbox').hidden
      $('[data-act="focus"]').setAttribute('aria-expanded', !$('#focusbox').hidden)
      if (!$('#focusbox').hidden) $('#focus').focus()
      break
    case 'help':
      dialog(
        '使用说明',
        `<div class="guide"><h3>导入全文</h3><p>上传 PDF、DOCX、TXT 或 MD，也可以输入公开文章链接、DOI、arXiv 编号，或直接粘贴正文。支持 40 MB 以内、最多 150 页或分段的文章。</p>
 <h3>选择精读视角</h3><p>通俗入门会先讲具体例子，研究精读侧重方法与推导，审稿视角重点检查证据与局限。点「关注重点」可补充你的背景和问题。</p>
 <h3>回到原文</h3><p>蓝色编号中，前一项是文件页码或分段，后一项是文本块序号。点击可定位。图表可能定位在图注。扫描件、双栏或特殊公式可能识别不准，请看原页确认。</p>
 <h3>保存与隐私</h3><p>精读、翻译和追问使用本机 Codex 登录，相关文字及 PDF 页图会发给 OpenAI。文献记录留在本机，可在文献库删除。请只处理你有权提交的内容。</p>
 <p>服务运行时可以关闭页面，未完成的任务会继续。服务中断后，重开「启动论文精读.command」可从已保存的进度继续。</p>
 <p>本机环境　Codex CLI ${profile?.codex ? '已检测到' : '未检测到'} · 扫描识别 ${profile?.ocr ? '可用' : '未检测到'}</p></div>`,
      )
      break
    case 'close':
      modal.close()
      break
    case 'delete':
      dialog(
        '删除这篇文献？',
        `<p>将移除这篇文献的本地副本、精读结果和追问记录，你原来的文件不受影响。</p><div class="right">${button('close', '取消', null, 'linebtn')}${button('remove:' + v, '确认删除', 'trash-2', 'danger')}</div>`,
      )
      break
    case 'remove':
      await api(v + '/delete', '')
      modal.close()
      await refreshList(code)
      break
    case 'back':
      location.hash = 'library'
      break
    case 'export':
      exportNotes()
      break
    case 'pause':
    case 'resume':
      await api(paper.id + '/' + a, '')
      toast(a === 'pause' ? '正在保存进度…' : '已加入队列')
      await go()
      break
    case 'map':
      tab = 'detail'
      jump(+v)
      break
    case 'tab':
      tab = v
      notesPane()
      break
    case 'original':
    case 'notes':
      phone = a
      showPhone()
      if (a === 'original') sourcePane()
      else if (tab === 'ask') notesPane()
      break
    case 'toggle-source':
      origMode = origMode === 'text' ? 'image' : 'text'
      sourcePane()
      break
    case 'plus':
    case 'minus':
      zoom = Math.max(0.75, Math.min(2.5, zoom + (a === 'plus' ? 0.25 : -0.25)))
      sourcePane()
      break
    case 'ref': {
      const n = Number(v.match(/^P(\d+)/)?.[1])
      if (!n) return
      phone = 'original'
      showPhone()
      pg = n
      anchor = v
      localStorage.setItem(storageKey(paper), String(n))
      sourcePane()
      break
    }
    case 'quote':
      question = '请解释原文 ' + v + ' 这一段的含义以及它在论证中的作用。'
      tab = 'ask'
      phone = 'notes'
      showPhone()
      notesPane()
      $('#question').focus()
      break
    case 'prev':
    case 'next':
    case 'prev-read':
    case 'next-read':
      jump(pg + (a.startsWith('prev') ? -1 : 1))
      if (tab === 'ask') notesPane()
      break
    case 'ask':
    case 'translate':
      await supplement(a)
      break
  }
}
function error(e) {
  toast(e.message === 'Failed to fetch' ? '本机服务连接中断，请重新打开启动文件。' : e.message)
}
document.addEventListener('click', (e) => {
  let target = e.target.closest('button[data-act]')
  if (target && !target.disabled) action(target.dataset.act).catch(error)
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    if (view === 'home') submit().catch(error)
    else if ($('#question')) supplement('ask').catch(error)
  }
})
async function readDoc(uid, epoch) {
  const d = await api(uid)
  if (epoch !== code) return
  const first = !paper
  if (first) {
    pg = Math.min(d.total || 1, Math.max(1, Number(localStorage.getItem(storageKey(d))) || 1))
  }
  if (
    !paper ||
    paper.progress !== d.progress ||
    paper.done !== d.done ||
    paper.stage !== d.stage ||
    d.state !== paper.state ||
    paper.hasOverview !== d.hasOverview
  ) {
    const left = $('.sourcebody')?.scrollTop || 0,
      right = $('#notes')?.scrollTop || 0
    paper = d
    reader()
    if (!first && $('#notes')) {
      $('#notes').scrollTop = right
      $('.sourcebody').scrollTop = left
    }
  }
  if (active(d))
    timer = setTimeout(
      () =>
        readDoc(uid, epoch).catch((e) => {
          error(e)
          if (epoch === code) timer = setTimeout(() => go(), 5500)
        }),
      2300,
    )
}
async function go() {
  const epoch = ++code
  clearTimeout(timer)
  const hash = location.hash.slice(1)
  paper = null
  question = ''
  busy = ''
  tab = 'overview'
  origMode = 'image'
  phone = 'notes'
  anchor = ''
  zoom = 1
  view = hash === 'library' ? 'library' : /^[a-f0-9]{32}$/.test(hash) ? 'reader' : 'home'
  document.body.classList.toggle('reading', view === 'reader')
  document.title = 'PaperLens · 论文精读'
  modal.close()
  window.scrollTo(0, 0)
  if (view === 'reader') {
    await readDoc(hash, epoch)
    if (!profile) profile = await api('jobs')
  } else {
    if (view === 'home') home()
    else library()
    await refreshList(epoch)
  }
}
function launch() {
  go().catch((e) => {
    header()
    app.innerHTML = '<div class="empty">' + esc(e.message) + '<br><a href="#home">返回首页</a></div>'
  })
}
window.addEventListener('hashchange', launch)
launch()
