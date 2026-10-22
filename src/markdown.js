import { Decoration, EditorView, ViewPlugin, WidgetType } from "@codemirror/view"
import { RangeSet, StateEffect, StateField } from "@codemirror/state"

/**
 * Markdown 实时排版内核。
 *
 * 只做一件事：把纯文本 + 一组正则，翻译成 CodeMirror 的装饰（Decoration）。
 * 语法规则和 Swift 原生版完全一致，只是换了渲染层。
 *
 * 两条原则：
 * 1. 渲染模式下语法标记永远隐藏，光标点击不会让源码冒出来；
 * 2. 想看源码就切「源码模式」（右下角按钮），那是纯文本，不再有任何装饰。
 */

// ---------- 源码模式开关 ----------
export const setSourceMode = StateEffect.define()

export const sourceMode = StateField.define({
  create: () => false,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setSourceMode)) return effect.value
    }
    return value
  }
})

// ---------- 行级规则 ----------
const RE_FENCE = /^ {0,3}(`{3,}|~{3,})/
const RE_HEADING = /^( {0,3})(#{1,6})([ \t]+)/
const RE_QUOTE = /^( {0,3})(>)([ \t]?)/
const RE_TASK = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)(\[[ xX]\])/
const RE_LIST = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)/
const RE_HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/

// ---------- 行内规则 ----------
// 注意：全部避开后行断言（lookbehind），老版本 iOS WebView 会直接语法报错
const RE_CODE = /(`+)([^`\n]+?)\1/g
const RE_BOLD = /(\*\*|__)(\S(?:.*?\S)?)\1/g
// 删除线：GFM 对 ~~ 里的空白很宽容，`~~   文字   ~~` 也要渲染，
// 所以这里不要求两端非空白（加粗仍按 CommonMark 的规则，空格夹着不算）
const RE_STRIKE = /(~~)(.+?)~~/g
const RE_ITALIC = /([*_])([^\s*_](?:[^*_]*?[^\s*_])?)\1/g
const RE_LINK = /(!?)\[([^\]\n]*)\]\(([^)\n]*)\)/g
// 裸链接：只认带协议的，中文标点当边界，免得把后面一整句都吞进来
const RE_AUTOLINK = /(?:https?:\/\/|mailto:)[^\s<>"'`（）【】《》「」『』，。；：！？、]+/g

/** 链接尾巴上的标点不算地址：`看 https://a.com。` 里的句号要去掉 */
function trimUrl(raw) {
  let url = raw
  const tail = /[.,;:!?、。，；：！？'"”’)\]}>】》」』]$/
  while (url.length > 1 && tail.test(url)) {
    // 配对的右括号留着（维基百科那种 /wiki/Foo_(bar)），不配对的才砍
    if (url.endsWith(")")) {
      const left = (url.match(/\(/g) || []).length
      const right = (url.match(/\)/g) || []).length
      if (left >= right) break
    }
    url = url.slice(0, -1)
  }
  return url
}

// 链接 decoration 按地址缓存：每次重排都 new 一遍会让 CodeMirror 多比一轮
const linkCache = new Map()
function linkMark(url) {
  let deco = linkCache.get(url)
  if (!deco) {
    deco = Decoration.mark({
      class: "md-link",
      // 按住 Ctrl / ⌘ 点击时靠它拿到地址（见 editor.js 的 mousedown）
      attributes: { "data-href": url, title: url }
    })
    if (linkCache.size > 500) linkCache.clear()
    linkCache.set(url, deco)
  }
  return deco
}

/** 某个文档位置上的链接地址（源码模式 / 点在隐藏标记上时的兜底） */
export function linkAtPos(state, pos) {
  const line = state.doc.lineAt(pos)
  const off = pos - line.from

  for (const m of line.text.matchAll(RE_LINK)) {
    if (off < m.index || off > m.index + m[0].length) continue
    if (m[1]) continue // 图片不算
    const url = m[3].trim()
    if (url) return url
  }

  for (const m of line.text.matchAll(RE_AUTOLINK)) {
    const url = trimUrl(m[0])
    if (off >= m.index && off <= m.index + url.length) return url
  }

  return null
}

// ---------- 装饰对象（复用，别每次 new）----------
const LINE = {
  h1: Decoration.line({ class: "md-h1" }),
  h2: Decoration.line({ class: "md-h2" }),
  h3: Decoration.line({ class: "md-h3" }),
  h4: Decoration.line({ class: "md-h4" }),
  h5: Decoration.line({ class: "md-h5" }),
  h6: Decoration.line({ class: "md-h6" }),
  quote: Decoration.line({ class: "md-quote" }),
  list: Decoration.line({ class: "md-list" }),
  code: Decoration.line({ class: "md-codeblock" }),
  fenceTop: Decoration.line({ class: "md-fence-top" }),
  fenceBottom: Decoration.line({ class: "md-fence-bottom" }),
  hr: Decoration.line({ class: "md-hr" }),
  taskDone: Decoration.line({ class: "md-task-done" })
}

const MARK = {
  strong: Decoration.mark({ class: "md-strong" }),
  em: Decoration.mark({ class: "md-em" }),
  strike: Decoration.mark({ class: "md-strike" }),
  code: Decoration.mark({ class: "md-code" }),
  link: Decoration.mark({ class: "md-link" }),
  url: Decoration.mark({ class: "md-url" }),
  bullet: Decoration.mark({ class: "md-bullet" })
}

const HIDE = Decoration.replace({})

// ---------- 勾选框 ----------
class CheckboxWidget extends WidgetType {
  constructor(checked, pos) {
    super()
    this.checked = checked
    this.pos = pos
  }

  eq(other) {
    return other.checked === this.checked && other.pos === this.pos
  }

  toDOM(view) {
    const box = document.createElement("span")
    box.className = "md-checkbox" + (this.checked ? " is-checked" : "")
    box.setAttribute("role", "checkbox")
    box.setAttribute("aria-checked", String(this.checked))
    box.addEventListener("mousedown", (event) => {
      event.preventDefault()
      view.dispatch({
        changes: { from: this.pos, to: this.pos + 3, insert: this.checked ? "[ ]" : "[x]" }
      })
    })
    return box
  }

  ignoreEvent() {
    return false
  }
}

/** 无序列表的小圆点，替换掉源文本里的 - * + */
class BulletWidget extends WidgetType {
  toDOM() {
    const dot = document.createElement("span")
    dot.className = "md-dot"
    dot.textContent = "•"
    return dot
  }

  eq() {
    return true
  }

  ignoreEvent() {
    return true
  }
}

// ---------- 工具 ----------

/** 藏掉一段标记，同时登记成"原子区间"，避免光标停在看不见的字符里 */
function pushHide(ctx, from, to) {
  if (to <= from) return
  const range = HIDE.range(from, to)
  ctx.ranges.push(range)
  ctx.atomics.push(range)
}

/**
 * 处理一行里的行内语法。
 * @param {string} text 整行文本
 * @param {number} start 行内起点（相对行首）
 * @param {number} end 行内终点
 * @param {number} base 该行在文档中的绝对起点
 */
function inline(text, start, end, base, ctx) {
  if (end <= start) return
  const slice = text.slice(start, end)
  const origin = base + start
  const blocked = []

  const isBlocked = (s, e) => blocked.some(([a, b]) => s < b && e > a)
  const hide = (s, e) => pushHide(ctx, s, e)

  // 行内代码优先级最高
  for (const m of slice.matchAll(RE_CODE)) {
    const s = origin + m.index
    const e = s + m[0].length
    ctx.ranges.push(MARK.code.range(s, e))
    const ticks = m[1].length
    hide(s, s + ticks)
    hide(e - ticks, e)
    blocked.push([s, e])
  }

  // 加粗
  for (const m of slice.matchAll(RE_BOLD)) {
    const s = origin + m.index
    const e = s + m[0].length
    if (isBlocked(s, e)) continue
    const k = m[1].length
    ctx.ranges.push(MARK.strong.range(s + k, e - k))
    hide(s, s + k)
    hide(e - k, e)
    blocked.push([s, e])
  }

  // 删除线
  for (const m of slice.matchAll(RE_STRIKE)) {
    const s = origin + m.index
    const e = s + m[0].length
    if (isBlocked(s, e)) continue
    ctx.ranges.push(MARK.strike.range(s + 2, e - 2))
    hide(s, s + 2)
    hide(e - 2, e)
    blocked.push([s, e])
  }

  // 斜体：额外检查前后字符，避免把 snake_case 和 ** 当成斜体
  for (const m of slice.matchAll(RE_ITALIC)) {
    const s = origin + m.index
    const e = s + m[0].length
    if (isBlocked(s, e)) continue
    const before = s > origin ? text[s - base - 1] : ""
    const after = e - base < text.length ? text[e - base] : ""
    if (/[\w*_]/.test(before) || /[\w*_]/.test(after)) continue
    ctx.ranges.push(MARK.em.range(s + 1, e - 1))
    hide(s, s + 1)
    hide(e - 1, e)
    blocked.push([s, e])
  }

  // 链接 / 图片
  for (const m of slice.matchAll(RE_LINK)) {
    const s = origin + m.index
    const e = s + m[0].length
    if (isBlocked(s, e)) continue
    const bang = m[1].length
    const textStart = s + bang + 1
    const textEnd = textStart + m[2].length
    const url = m[3].trim()
    // 图片没有可点的文字，仍用普通样式
    ctx.ranges.push((bang ? MARK.link : linkMark(url)).range(textStart, textEnd))
    ctx.ranges.push(MARK.url.range(textEnd + 1, e))
    hide(s, textStart)
    hide(textEnd, textEnd + 1)
    hide(textEnd + 1, e)
    blocked.push([s, e])
  }

  // 裸链接（https://… / mailto:），排在最后，前面已登记的区间都跳过
  for (const m of slice.matchAll(RE_AUTOLINK)) {
    const s = origin + m.index
    const url = trimUrl(m[0])
    const e = s + url.length
    if (e <= s || isBlocked(s, e)) continue
    ctx.ranges.push(linkMark(url).range(s, e))
    blocked.push([s, e])
  }
}

// ---------- 表格 ----------

function splitRow(text) {
  let s = text.trim()
  if (s.startsWith("|")) s = s.slice(1)
  if (s.endsWith("|")) s = s.slice(0, -1)
  return s.split("|").map((cell) => cell.trim())
}

function isTableRow(text) {
  const t = text.trim()
  if (!t.startsWith("|")) return false
  return (t.match(/\|/g) || []).length >= 2
}

function isSeparatorRow(text) {
  const cells = splitRow(text)
  if (!cells.length) return false
  return cells.every((cell) => /^:?-{1,}:?$/.test(cell))
}

/** 从某一行开始识别一个完整表格块，返回起止行号 */
function tableBlock(doc, lineNo) {
  if (lineNo + 1 > doc.lines) return null
  if (!isTableRow(doc.line(lineNo).text)) return null
  if (!isSeparatorRow(doc.line(lineNo + 1).text)) return null

  let last = lineNo + 1
  while (last + 1 <= doc.lines && isTableRow(doc.line(last + 1).text)) last++
  return { first: lineNo, last }
}

/** 光标所在位置是否落在某个表格块里（用于"回到渲染模式时把光标挪出去"） */
export function tableRangeAt(state, pos) {
  const doc = state.doc
  let n = doc.lineAt(pos).number
  while (n > 1 && isTableRow(doc.line(n - 1).text)) n--

  const block = tableBlock(doc, n)
  if (!block) return null
  if (doc.lineAt(pos).number > block.last) return null

  return {
    from: doc.line(n).from,
    to: Math.min(doc.line(block.last).to + 1, doc.length)
  }
}

/** 单元格里的行内语法：只处理最常见的几种，保持轻量 */
function appendInline(frag, text) {
  const re = /(`+)([^`]+?)\1|(\*\*)(.+?)\3|(~~)(.+?)\5|\[([^\]]*)\]\(([^)]*)\)/g
  let last = 0
  let m
  while ((m = re.exec(text))) {
    if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)))
    if (m[2] !== undefined) {
      const el = document.createElement("code")
      el.textContent = m[2]
      frag.appendChild(el)
    } else if (m[4] !== undefined) {
      const el = document.createElement("strong")
      el.textContent = m[4]
      frag.appendChild(el)
    } else if (m[6] !== undefined) {
      const el = document.createElement("s")
      el.textContent = m[6]
      frag.appendChild(el)
    } else if (m[7] !== undefined) {
      const el = document.createElement("span")
      el.className = "md-link"
      el.textContent = m[7]
      frag.appendChild(el)
    }
    last = m.index + m[0].length
  }
  if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)))
}

class TableWidget extends WidgetType {
  constructor(from, to, model) {
    super()
    this.from = from
    this.to = to
    this.model = model
    this.key = JSON.stringify(model)
  }

  eq(other) {
    return other.key === this.key && other.from === this.from
  }

  toDOM() {
    const wrap = document.createElement("div")
    wrap.className = "md-table"
    // 只给个提示，不做任何点击跳转
    wrap.title = "要改表格就点右下角「源码」"

    const table = document.createElement("table")

    const thead = document.createElement("thead")
    const headRow = document.createElement("tr")
    this.model.header.forEach((cell, i) => {
      const th = document.createElement("th")
      if (this.model.align[i]) th.style.textAlign = this.model.align[i]
      appendInline(th, cell)
      headRow.appendChild(th)
    })
    thead.appendChild(headRow)
    table.appendChild(thead)

    const tbody = document.createElement("tbody")
    for (const row of this.model.rows) {
      const tr = document.createElement("tr")
      this.model.header.forEach((_, i) => {
        const td = document.createElement("td")
        if (this.model.align[i]) td.style.textAlign = this.model.align[i]
        appendInline(td, row[i] ?? "")
        tr.appendChild(td)
      })
      tbody.appendChild(tr)
    }
    table.appendChild(tbody)
    wrap.appendChild(table)

    return wrap
  }

  ignoreEvent() {
    return true
  }
}

// ---------- 图片 ----------

let imageResolver = (src) => Promise.resolve(src)

/** 由外部注入：把 Markdown 里的相对路径解析成 WebView 能加载的地址 */
export function setImageResolver(resolver) {
  imageResolver = resolver
}

// 独占一行的图片才渲染成图片，行内图片仍然保持链接形态
const RE_IMAGE_LINE = /^ {0,3}!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)[ \t]*$/

class ImageWidget extends WidgetType {
  constructor(alt, src) {
    super()
    this.alt = alt
    this.src = src
  }

  eq(other) {
    return other.alt === this.alt && other.src === this.src
  }

  toDOM() {
    const wrap = document.createElement("div")
    wrap.className = "md-image"

    const img = document.createElement("img")
    img.alt = this.alt
    img.decoding = "async"
    wrap.appendChild(img)

    imageResolver(this.src)
      .then((url) => {
        if (url) img.src = url
      })
      .catch(() => {
        wrap.classList.add("is-broken")
        img.alt = this.alt || "图片"
      })

    return wrap
  }

  ignoreEvent() {
    return true
  }
}

function tableModel(doc, block) {
  const headerLine = doc.line(block.first)
  const sepLine = doc.line(block.first + 1)

  const header = splitRow(headerLine.text)
  const align = splitRow(sepLine.text).map((cell) => {
    const left = cell.startsWith(":")
    const right = cell.endsWith(":")
    if (left && right) return "center"
    if (right) return "right"
    return ""
  })

  const rows = []
  for (let n = block.first + 2; n <= block.last; n++) {
    rows.push(splitRow(doc.line(n).text))
  }

  return { header, align, rows }
}

/**
 * 块级元素必须由 StateField 提供：CodeMirror 不允许 ViewPlugin 产生块级装饰。
 * 目前负责表格和独占一行的图片。
 */
function buildBlocks(state, isSource) {
  if (isSource) return Decoration.none

  const doc = state.doc
  const ranges = []
  let inFence = false
  let n = 1

  while (n <= doc.lines) {
    const text = doc.line(n).text

    if (RE_FENCE.test(text)) {
      inFence = !inFence
      n++
      continue
    }
    if (inFence) {
      n++
      continue
    }

    const block = tableBlock(doc, n)
    if (block) {
      const from = doc.line(block.first).from
      const to = Math.min(doc.line(block.last).to + 1, doc.length)
      ranges.push(
        Decoration.replace({
          widget: new TableWidget(from, to, tableModel(doc, block)),
          block: true
        }).range(from, to)
      )
      n = block.last + 1
      continue
    }

    const image = RE_IMAGE_LINE.exec(text)
    if (image) {
      const line = doc.line(n)
      const to = Math.min(line.to + 1, doc.length)
      ranges.push(
        Decoration.replace({
          widget: new ImageWidget(image[1], image[2]),
          block: true
        }).range(line.from, to)
      )
      n++
      continue
    }

    n++
  }

  return Decoration.set(ranges, true)
}

export const blockField = StateField.define({
  // 注意：create 阶段不能去读别的 state field，那时 state 还没初始化完
  create: (state) => buildBlocks(state, false),
  update(deco, tr) {
    const modeChanged = tr.startState.field(sourceMode) !== tr.state.field(sourceMode)
    if (tr.docChanged || modeChanged) {
      return buildBlocks(tr.state, tr.state.field(sourceMode))
    }
    return deco
  },
  provide: (field) => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.of((view) => view.state.field(field))
  ]
})

// ---------- 主构建 ----------

const EMPTY = { decorations: Decoration.none, atomics: RangeSet.empty }

function build(view) {
  const { state } = view
  const doc = state.doc

  // 源码模式：一点装饰都不加
  if (state.field(sourceMode)) return EMPTY

  const ctx = { ranges: [], atomics: [] }

  // 只处理视口附近的行，但围栏状态必须从头扫，否则代码块判断会错
  let first = doc.lines
  let last = 1
  for (const r of view.visibleRanges) {
    first = Math.min(first, doc.lineAt(r.from).number)
    last = Math.max(last, doc.lineAt(r.to).number)
  }
  first = Math.max(1, first - 2)
  last = Math.min(doc.lines, last + 2)

  let inFence = false

  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n)
    const text = line.text
    const visible = n >= first && n <= last

    // 代码围栏
    if (RE_FENCE.test(text)) {
      if (visible) {
        ctx.ranges.push((inFence ? LINE.fenceBottom : LINE.fenceTop).range(line.from))
        ctx.ranges.push(LINE.code.range(line.from))
        pushHide(ctx, line.from, line.to)
      }
      inFence = !inFence
      continue
    }

    if (inFence) {
      if (visible) ctx.ranges.push(LINE.code.range(line.from))
      continue
    }

    if (!visible) continue

    // 表格整块由 tableField 渲染成 <table>，这里跳过，别重复装饰
    const block = tableBlock(doc, n)
    if (block) {
      n = block.last
      continue
    }

    // 独占一行的图片也交给 blockField
    if (RE_IMAGE_LINE.test(text)) continue

    // 标题
    const h = RE_HEADING.exec(text)
    if (h) {
      const level = h[2].length
      ctx.ranges.push(LINE["h" + level].range(line.from))
      const prefix = h[0].length
      pushHide(ctx, line.from, line.from + prefix)
      inline(text, prefix, text.length, line.from, ctx)
      continue
    }

    // 引用
    const q = RE_QUOTE.exec(text)
    if (q) {
      ctx.ranges.push(LINE.quote.range(line.from))
      const prefix = q[0].length
      pushHide(ctx, line.from, line.from + prefix)
      inline(text, prefix, text.length, line.from, ctx)
      continue
    }

    // 分割线：不显示原文，直接画成一条线
    if (RE_HR.test(text)) {
      ctx.ranges.push(LINE.hr.range(line.from))
      pushHide(ctx, line.from, line.to)
      continue
    }

    // 任务列表
    const task = RE_TASK.exec(text)
    if (task) {
      const checked = /[xX]/.test(task[2])
      ctx.ranges.push(LINE.list.range(line.from))
      if (checked) ctx.ranges.push(LINE.taskDone.range(line.from))

      // 任务行不画圆点，只保留勾选框（和 Typora 一致）
      const listMatch = RE_LIST.exec(text)
      if (listMatch && !/^\d/.test(listMatch[2])) {
        const ms = line.from + listMatch[1].length
        pushHide(ctx, ms, ms + listMatch[2].length)
      }

      const boxStart = line.from + task[1].length
      const box = Decoration.replace({
        widget: new CheckboxWidget(checked, boxStart)
      }).range(boxStart, boxStart + 3)
      ctx.ranges.push(box)
      ctx.atomics.push(box)

      inline(text, task[0].length, text.length, line.from, ctx)
      continue
    }

    // 无序 / 有序列表
    const item = RE_LIST.exec(text)
    if (item) {
      ctx.ranges.push(LINE.list.range(line.from))
      const markerStart = line.from + item[1].length
      const markerEnd = markerStart + item[2].length
      if (/^\d/.test(item[2])) {
        ctx.ranges.push(MARK.bullet.range(markerStart, markerEnd))
      } else {
        const dot = Decoration.replace({ widget: new BulletWidget() }).range(markerStart, markerEnd)
        ctx.ranges.push(dot)
        ctx.atomics.push(dot)
      }
      inline(text, item[0].length, text.length, line.from, ctx)
      continue
    }

    // 普通段落
    inline(text, 0, text.length, line.from, ctx)
  }

  return {
    decorations: Decoration.set(ctx.ranges, true),
    atomics: RangeSet.of(ctx.atomics, true)
  }
}

export const markdownLivePreview = ViewPlugin.fromClass(
  class {
    constructor(view) {
      const result = build(view)
      this.decorations = result.decorations
      this.atomics = result.atomics
      this.isSource = view.state.field(sourceMode)
    }

    update(update) {
      const nowSource = update.state.field(sourceMode)
      // 光标移动不再触发重排：标记恒定隐藏，没有"当前行例外"了
      if (
        update.docChanged ||
        update.viewportChanged ||
        nowSource !== this.isSource
      ) {
        const result = build(update.view)
        this.decorations = result.decorations
        this.atomics = result.atomics
        this.isSource = nowSource
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations
  }
)
