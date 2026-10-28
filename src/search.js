/**
 * 全局搜索面板（⌘⇧F）。
 * 只负责界面与键盘导航，真正的检索逻辑由外部通过 runQuery 注入。
 */

function highlight(el, text, query) {
  if (!query) {
    el.textContent = text
    return
  }
  const lower = text.toLowerCase()
  const needle = query.toLowerCase()
  let cursor = 0

  while (cursor <= text.length) {
    const index = lower.indexOf(needle, cursor)
    if (index < 0) {
      if (cursor < text.length) el.appendChild(document.createTextNode(text.slice(cursor)))
      break
    }
    if (index > cursor) el.appendChild(document.createTextNode(text.slice(cursor, index)))
    const mark = document.createElement("mark")
    mark.textContent = text.slice(index, index + needle.length)
    el.appendChild(mark)
    cursor = index + needle.length
  }
}

export function createSearch({ mount, runQuery, onOpen, onClose }) {
  let items = []
  let query = ""
  let active = 0
  let seq = 0
  let timer = 0

  const panel = document.createElement("div")
  panel.className = "search-panel"

  const input = document.createElement("input")
  input.className = "search-input"
  input.type = "text"
  input.placeholder = "搜索文件夹名、文件名或正文…"
  input.spellcheck = false
  input.autocomplete = "off"

  const body = document.createElement("div")
  body.className = "search-body"

  panel.append(input, body)
  mount.appendChild(panel)

  // ---------- 渲染 ----------

  function hint(text) {
    body.textContent = ""
    const el = document.createElement("div")
    el.className = "search-hint"
    el.textContent = text
    body.appendChild(el)
  }

  function render() {
    body.textContent = ""
    const list = document.createElement("div")
    list.className = "search-list"

    items.forEach((item, index) => {
      const row = document.createElement("div")
      row.className = "search-item" + (index === active ? " is-active" : "")
      row.title = item.path

      const head = document.createElement("div")
      head.className = "si-head"

      // 文件夹给个 ▸，跟侧栏的折叠箭头是同一套语言
      if (item.kind === "dir") {
        const caret = document.createElement("span")
        caret.className = "si-caret"
        caret.textContent = "▸"
        head.appendChild(caret)
      }

      const name = document.createElement("span")
      name.className = "si-name"
      highlight(name, item.name, query)

      const meta = document.createElement("span")
      meta.className = "si-meta"
      if (item.kind === "dir") {
        // 顶层文件夹的相对路径就是名字，别重复显示一遍
        meta.textContent = !item.rel || item.rel === item.name ? "文件夹" : item.rel
      } else {
        meta.textContent = item.rel || item.text || item.path
      }

      head.append(name, meta)
      row.appendChild(head)

      if (item.line > 0) {
        const text = document.createElement("div")
        text.className = "si-text"
        highlight(text, item.text || "", query)
        row.appendChild(text)
      }

      row.addEventListener("mousedown", (event) => {
        event.preventDefault()
        onOpen?.(item, query)
      })
      // 只换高亮，不重建整张列表——鼠标扫过去时重建 80 行会明显发涩
      row.addEventListener("mouseover", () => {
        if (active === index) return
        active = index
        paintActive()
      })

      list.appendChild(row)
    })

    body.appendChild(list)
    list.children[active]?.scrollIntoView({ block: "nearest" })
  }

  /** 只切 .is-active，不碰 DOM 结构 */
  function paintActive() {
    const rows = body.querySelectorAll(".search-item")
    rows.forEach((row, index) => row.classList.toggle("is-active", index === active))
  }

  function moveActive(next) {
    if (!items.length) return
    active = next
    paintActive()
    body.querySelectorAll(".search-item")[active]?.scrollIntoView({ block: "nearest" })
  }

  // ---------- 检索 ----------

  async function search() {
    const q = input.value.trim()
    query = q

    if (!q) {
      items = []
      hint("输入关键词，搜文件夹名、文件名和正文")
      return
    }

    const ticket = ++seq
    hint("搜索中…")

    try {
      const result = await runQuery(q)
      if (ticket !== seq) return // 输入太快，丢弃过期结果
      items = result || []
      active = 0
      if (!items.length) {
        hint(`没有找到包含“${q}”的文件夹、文件名或正文`)
        return
      }
      render()
    } catch (err) {
      if (ticket === seq) hint(String(err))
    }
  }

  function schedule() {
    clearTimeout(timer)
    // 后端有索引缓存，命中期基本是内存比对，防抖可以短一点，反馈更跟手
    timer = setTimeout(search, 120)
  }

  // ---------- 键盘 ----------

  input.addEventListener("input", schedule)

  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault()
      api.close()
      return
    }
    if (event.key === "ArrowDown") {
      event.preventDefault()
      if (!items.length) return
      moveActive((active + 1) % items.length)
      return
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      if (!items.length) return
      moveActive((active - 1 + items.length) % items.length)
      return
    }
    if (event.key === "Enter") {
      event.preventDefault()
      const item = items[active]
      if (item) onOpen?.(item, query)
    }
  })

  // 点空白处关闭
  mount.addEventListener("mousedown", (event) => {
    if (event.target === mount) api.close()
  })

  const api = {
    open() {
      mount.hidden = false
      input.value = ""
      items = []
      active = 0
      query = ""
      hint("输入关键词，搜文件夹名、文件名和正文")
      input.focus()
    },
    close() {
      if (mount.hidden) return
      mount.hidden = true
      items = []
      body.textContent = ""
      // 焦点回到编辑器，别留在已经隐藏的输入框里
      onClose?.()
    },
    get isOpen() {
      return !mount.hidden
    },
    /** 调试 / 测试用：直接喂结果 */
    setResults(list, q) {
      query = q || ""
      items = list || []
      active = 0
      items.length ? render() : hint("没有找到匹配")
    }
  }

  return api
}
