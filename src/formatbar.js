/**
 * 手机上的格式快捷栏。
 *
 * 桌面靠 ⌘B / ⌘I 这些快捷键，手机没键盘，只能给按钮。
 * 命令都复用 editor.js 里已有的实现，这里只负责画按钮、转接，以及"哪些按钮常驻"。
 *
 * 两个细节：
 * 1. 按钮用 pointerdown + preventDefault，不用 click——否则点一下编辑区就失焦，软键盘收起来。
 * 2. 常驻哪些按钮存在 localStorage，末尾的「⋯」里是全集，点一下就能加/减。
 */

import { wrapSelection, setHeading } from "./editor.js"

/** 行首前缀开关：整块选中时统一加或统一去 */
function togglePrefix(view, prefix) {
  const { state } = view
  const sel = state.selection.main
  const first = state.doc.lineAt(sel.from).number
  const last = state.doc.lineAt(sel.to).number

  let all = true
  for (let n = first; n <= last; n++) {
    if (!state.doc.line(n).text.startsWith(prefix)) {
      all = false
      break
    }
  }

  const changes = []
  for (let n = first; n <= last; n++) {
    const line = state.doc.line(n)
    if (all) {
      changes.push({ from: line.from, to: line.from + prefix.length, insert: "" })
    } else if (!line.text.startsWith(prefix)) {
      changes.push({ from: line.from, insert: prefix })
    }
  }

  if (changes.length) view.dispatch({ changes })
  return true
}

/** 标题点一下往上跳一级，到 H3 之后再点回正文 */
function cycleHeading(view) {
  const state = view.state
  const line = state.doc.lineAt(state.selection.main.head)
  const match = line.text.match(/^(#{1,6})[ \t]+/)
  const level = match ? match[1].length : 0
  return setHeading(level >= 3 ? 0 : level + 1)(view)
}

/** 链接：有选区就把选中的字当文字，光标落在 url 上；没选区给个占位 */
function insertLink(view) {
  const { state } = view
  const sel = state.selection.main
  const label = state.sliceDoc(sel.from, sel.to) || "文字"
  const insert = `[${label}](url)`
  const urlFrom = sel.from + label.length + 3

  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert },
    selection: { anchor: urlFrom, head: urlFrom + 3 }
  })
  return true
}

/** 代码块：包住选区；空选区就插一对围栏，光标停在中间那行 */
function insertCodeBlock(view) {
  const { state } = view
  const sel = state.selection.main
  const text = state.sliceDoc(sel.from, sel.to)

  if (!text) {
    const line = state.doc.lineAt(sel.from)
    const atLineStart = sel.from === line.from
    const pad = atLineStart ? 0 : 1
    const insert = (atLineStart ? "" : "\n") + "```\n\n```\n"
    view.dispatch({
      changes: { from: sel.from, insert },
      selection: { anchor: sel.from + pad + 4 }
    })
    return true
  }

  const insert = "```\n" + text + "\n```"
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert },
    selection: { anchor: sel.from + 4, head: sel.from + 4 + text.length }
  })
  return true
}

/** 分割线：自己占一行，前面不是行首就垫个换行 */
function insertHr(view) {
  const { state } = view
  const sel = state.selection.main
  const line = state.doc.lineAt(sel.from)
  const atLineStart = sel.from === line.from
  const insert = (atLineStart ? "" : "\n") + "---\n"

  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert },
    selection: { anchor: sel.from + insert.length }
  })
  return true
}

/** 表格：插一张两列的空表，光标落在第一个单元格 */
function insertTable(view) {
  const { state } = view
  const sel = state.selection.main
  const line = state.doc.lineAt(sel.from)
  const atLineStart = sel.from === line.from
  const pad = atLineStart ? 0 : 1
  const table = "| 列 1 | 列 2 |\n| --- | --- |\n|  |  |\n"
  const insert = (atLineStart ? "" : "\n") + table
  const caret = sel.from + pad + 2

  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert },
    selection: { anchor: caret, head: caret + 3 }
  })
  return true
}

const ICONS = {
  list: '<path d="M5.6 4.4h8M5.6 8h8M5.6 11.6h8"/><circle cx="2.9" cy="4.4" r=".9"/><circle cx="2.9" cy="8" r=".9"/><circle cx="2.9" cy="11.6" r=".9"/>',
  ol: '<path d="M6 4.4h7.6M6 8h7.6M6 11.6h7.6"/><path d="M2.1 3.4h1v2.2M2.1 7h1.2l-1.2 2.1M2.1 10.3h1.2v2.2H2.1"/>',
  quote: '<path d="M5.2 3.4v9.2"/><path d="M8.2 5.6h4.2M8.2 8h4.2M8.2 10.4h2.6"/>',
  task: '<rect x="2.2" y="2.6" width="7.2" height="7.2" rx="1.4"/><path d="M4 6.4l1.5 1.5 2.6-2.9"/><path d="M11.6 6.2h2.2M11.6 9.4h2.2"/>',
  link: '<path d="M6.6 9.4a2.6 2.6 0 0 0 3.7 0l2-2a2.6 2.6 0 0 0-3.7-3.7l-.9.9"/><path d="M9.4 6.6a2.6 2.6 0 0 0-3.7 0l-2 2a2.6 2.6 0 0 0 3.7 3.7l.9-.9"/>',
  image: '<rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.8"/><circle cx="5.6" cy="6.4" r="1.1"/><path d="M3.2 11.4l3.2-3 2.4 2.2 2-1.8 2.6 2.4"/>',
  block: '<path d="M6.2 4.4 3.4 8l2.8 3.6M9.8 4.4 12.6 8l-2.8 3.6"/><path d="M2.6 13h10.8"/>',
  hr: '<path d="M2.4 8h11.2"/><path d="M5 4.8h6M5 11.2h6" opacity=".45"/>',
  table: '<rect x="2.2" y="3.4" width="11.6" height="9.2" rx="1.4"/><path d="M2.2 6.6h11.6M6.4 3.4v9.2"/>',
  more: '<circle cx="3.4" cy="8" r="1"/><circle cx="8" cy="8" r="1"/><circle cx="12.6" cy="8" r="1"/>'
}

function iconSvg(paths) {
  return `<svg viewBox="0 0 16 16" aria-hidden="true">${paths}</svg>`
}

/** 全集。常驻列表按这个顺序排 */
const ACTIONS = [
  { id: "bold", label: "<b>B</b>", title: "加粗", run: (v) => wrapSelection("**")(v) },
  { id: "italic", label: "<i>I</i>", title: "斜体", run: (v) => wrapSelection("*")(v) },
  { id: "strike", label: "<s>S</s>", title: "删除线", run: (v) => wrapSelection("~~")(v) },
  { id: "code", label: "&lt;&gt;", title: "行内代码", run: (v) => wrapSelection("`")(v) },
  { id: "link", icon: ICONS.link, title: "链接", run: insertLink },
  { id: "image", icon: ICONS.image, title: "图片", run: () => {} },
  { id: "head", label: "H", title: "标题", run: cycleHeading },
  { id: "ul", icon: ICONS.list, title: "无序列表", run: (v) => togglePrefix(v, "- ") },
  { id: "ol", icon: ICONS.ol, title: "有序列表", run: (v) => togglePrefix(v, "1. ") },
  { id: "task", icon: ICONS.task, title: "待办", run: (v) => togglePrefix(v, "- [ ] ") },
  { id: "quote", icon: ICONS.quote, title: "引用", run: (v) => togglePrefix(v, "> ") },
  { id: "codeblock", icon: ICONS.block, title: "代码块", run: insertCodeBlock },
  { id: "hr", icon: ICONS.hr, title: "分割线", run: insertHr },
  { id: "table", icon: ICONS.table, title: "表格", run: insertTable }
]

const DEFAULT_IDS = ["bold", "italic", "strike", "code", "head", "ul", "task"]
const STORE_KEY = "mojian:fmtbar"

export function createFormatBar({ el, getView, onPickImage }) {
  el.id = "formatbar"
  el.setAttribute("role", "toolbar")
  el.setAttribute("aria-label", "文字格式")
  el.hidden = true
  el.textContent = ""

  const panel = document.createElement("div")
  panel.id = "format-panel"
  panel.hidden = true
  panel.setAttribute("role", "dialog")
  panel.setAttribute("aria-label", "选择显示的按钮")
  document.body.appendChild(panel)

  // 图片要开系统文件框，得由外面接
  ACTIONS.find((a) => a.id === "image").run = () => onPickImage?.()

  function readIds() {
    try {
      const raw = localStorage.getItem(STORE_KEY)
      if (!raw) return [...DEFAULT_IDS]
      const list = JSON.parse(raw)
      if (!Array.isArray(list)) return [...DEFAULT_IDS]
      return list.filter((id) => ACTIONS.some((a) => a.id === id))
    } catch {
      return [...DEFAULT_IDS]
    }
  }

  function writeIds(ids) {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(ids))
    } catch {
      /* 忽略 */
    }
  }

  /** 点了就生效；用 pointerdown 是为了不把编辑区的焦点抢走 */
  function bindAction(btn, action) {
    btn.addEventListener("pointerdown", (event) => {
      event.preventDefault()
      const view = getView()
      if (!view) return
      action.run(view)
      view.focus()
    })
  }

  function renderBar() {
    el.textContent = ""

    // 按钮多了要能横向滚动，但「⋯」必须永远露在外面——所以它是滚动区外面的兄弟
    const strip = document.createElement("div")
    strip.className = "fb-strip"

    for (const id of readIds()) {
      const action = ACTIONS.find((a) => a.id === id)
      if (!action) continue
      const btn = document.createElement("button")
      btn.type = "button"
      btn.className = "fb-btn"
      btn.dataset.action = action.id
      btn.title = action.title
      btn.setAttribute("aria-label", action.title)
      btn.innerHTML = action.icon ? iconSvg(action.icon) : `<span class="fb-text">${action.label}</span>`
      bindAction(btn, action)
      strip.appendChild(btn)
    }
    el.appendChild(strip)

    const more = document.createElement("button")
    more.type = "button"
    more.className = "fb-btn fb-more"
    more.title = "选择显示的按钮"
    more.setAttribute("aria-label", "选择显示的按钮")
    more.innerHTML = iconSvg(ICONS.more)
    more.addEventListener("pointerdown", (event) => {
      event.preventDefault()
      togglePanel()
    })
    el.appendChild(more)
  }

  function renderPanel() {
    const ids = readIds()
    panel.textContent = ""

    const head = document.createElement("div")
    head.className = "fp-head"
    head.textContent = "显示在快捷栏上的按钮"
    panel.appendChild(head)

    const grid = document.createElement("div")
    grid.className = "fp-grid"

    for (const action of ACTIONS) {
      const on = ids.includes(action.id)
      const item = document.createElement("button")
      item.type = "button"
      item.className = on ? "fp-item is-on" : "fp-item"
      item.dataset.action = action.id
      item.setAttribute("aria-pressed", on ? "true" : "false")
      item.innerHTML =
        `<span class="fp-ico">${action.icon ? iconSvg(action.icon) : `<span class="fb-text">${action.label}</span>`}</span>` +
        `<span class="fp-name">${action.title}</span>`

      item.addEventListener("click", () => {
        const now = readIds()
        // 加回来的时候按 ACTIONS 的顺序插回去，别让用户加的跑到最后
        const next = now.includes(action.id)
          ? now.filter((id) => id !== action.id)
          : ACTIONS.filter((a) => now.includes(a.id) || a.id === action.id).map((a) => a.id)
        writeIds(next)
        renderBar()
        renderPanel()
        placePanel()
      })

      grid.appendChild(item)
    }

    panel.appendChild(grid)
  }

  function placePanel() {
    const rect = el.getBoundingClientRect()
    const width = panel.offsetWidth || 320
    const height = panel.offsetHeight || 320

    let left = (window.innerWidth - width) / 2
    left = Math.min(Math.max(8, left), window.innerWidth - width - 8)
    // 挂在快捷栏上方
    const top = Math.max(8, rect.top - height - 8)

    panel.style.left = `${Math.round(left)}px`
    panel.style.top = `${Math.round(top)}px`
  }

  function closePanel() {
    if (panel.hidden) return
    panel.hidden = true
  }

  function togglePanel() {
    if (!panel.hidden) {
      closePanel()
      return
    }
    renderPanel()
    panel.hidden = false
    placePanel()
    requestAnimationFrame(placePanel)
  }

  document.addEventListener("pointerdown", (event) => {
    if (panel.hidden) return
    if (panel.contains(event.target) || el.contains(event.target)) return
    closePanel()
  })

  document.addEventListener("keydown", (event) => {
    if (!panel.hidden && event.key === "Escape") closePanel()
  })

  window.addEventListener("resize", closePanel)

  renderBar()

  return {
    el,
    setVisible(visible) {
      el.hidden = !visible
      if (!visible) closePanel()
    }
  }
}
