/**
 * 说明面板（顶栏「说明」/ ⌘? 打开）。
 * 左侧分栏导航，右侧内容：快捷键、语法速查、使用提示。
 * 只做界面，不依赖编辑器状态。
 */

const UA = (typeof navigator !== "undefined" && (navigator.platform || navigator.userAgent)) || ""
const IS_MAC = /mac|iphone|ipad|ipod/i.test(UA)

const MOD = IS_MAC ? "⌘" : "Ctrl"
const SHIFT = IS_MAC ? "⇧" : "Shift"
const ALT = IS_MAC ? "⌥" : "Alt"

const LABEL = { Mod: MOD, Shift: SHIFT, Alt: ALT, Ctrl: "Ctrl", Enter: "↵", Esc: "Esc", Tab: "Tab" }
// Mac 的习惯顺序：⌃⌥⇧⌘
const RANK = { Ctrl: 0, Alt: 1, Shift: 2, Mod: 3 }

const KEY_GROUPS = [
  {
    title: "文件",
    rows: [
      ["新建标签页", "Mod+N"],
      ["新建标签页（备用键）", "Mod+T"],
      ["打开文件", "Mod+O"],
      ["保存", "Mod+S"],
      ["另存为", "Mod+Shift+S"],
      ["退出", "Mod+Q"]
    ]
  },
  {
    title: "标签页",
    rows: [
      ["切换到下一个", "Ctrl+Tab"],
      ["切换到上一个", "Ctrl+Shift+Tab"],
      ["切换到下一个 / 上一个", "Mod+Shift+]|Mod+Shift+["],
      ["关闭当前标签页", "Mod+W"]
    ]
  },
  {
    title: "编辑",
    rows: [
      ["撤销", "Mod+Z"],
      ["重做", "Mod+Shift+Z"],
      ["剪切", "Mod+X"],
      ["拷贝", "Mod+C"],
      ["粘贴", "Mod+V"],
      ["全选", "Mod+A"],
      ["整行上移 / 下移", "Alt+↑|Alt+↓"],
      ["删除整行", "Mod+Shift+K"]
    ]
  },
  {
    title: "格式",
    rows: [
      ["加粗", "Mod+B"],
      ["斜体", "Mod+I"],
      ["删除线", "Alt+Shift+5"],
      ["行内代码", "Mod+E"],
      ["一级 / 二级 / 三级标题", "Mod+1|Mod+2|Mod+3"],
      ["正文（清除标题）", "Mod+0"],
      ["列表里回车续行", "Enter"],
      ["插入四个空格", "Tab"]
    ]
  },
  {
    title: "查找",
    rows: [
      ["文件内查找", "Mod+F"],
      ["下一个 / 上一个", "Mod+G|Mod+Shift+G"],
      ["跨文件搜索（需先开文件夹）", "Mod+Shift+F"],
      ["跳到指定行", "Mod+Alt+G"]
    ]
  },
  {
    title: "视图",
    rows: [
      ["渲染 / 源码切换", "Mod+/"],
      ["打开这份说明", "Mod+?"],
      ["关闭弹窗", "Esc"]
    ]
  }
]

const SYNTAX = [
  ["一级标题", "# 标题"],
  ["二级标题", "## 标题"],
  ["三级标题", "### 标题"],
  ["加粗", "**粗体**"],
  ["斜体", "*斜体*"],
  ["删除线", "~~删除~~"],
  ["行内代码", "`代码`"],
  ["代码块", "```js … ```"],
  ["引用", "> 引用"],
  ["链接", "[文字](https://)"],
  ["图片", "![](assets/a.png)"],
  ["无序列表", "- 项目"],
  ["有序列表", "1. 项目"],
  ["任务列表", "- [ ] 待办"],
  ["分割线", "---"],
  ["表格", "| 列 | 列 |\n| --- | --- |"]
]

const TIPS = [
  [
    "标签页",
    "打开文件不会再顶掉当前文档，而是新开一个标签页；同一篇文件只会有一个标签页，再点就切过去。标签上的圆点表示有未保存的修改，鼠标中键或标签上的 × 可以关掉。"
  ],
  [
    "文件夹模式",
    `顶栏「文件夹」选一个目录，左侧出现文件树；${MOD}${SHIFT}F 在这个目录里跨文件搜索。下次启动会自动恢复。`
  ],
  [
    "工作区",
    "一个工作区就是一个文件夹，有自己的标签页和 git 仓库。点顶栏左边的文件夹名（或侧边栏标题）就能切换，工作笔记和生活笔记可以各推各的仓库。切换时没保存的草稿留在原来的工作区里，切回去还在。"
  ],
  [
    "手机上的格式栏",
    "窗口窄的时候，标签栏上面会多一排按钮：加粗、斜体、删除线、行内代码、标题、列表等等，一共 14 种。选中文字再点就套上，没选就先把标记插进去；标题点一下跳一级，到 H3 再点回正文。最右边的「⋯」里能挑哪些按钮常驻，选完会记住。"
  ],
  [
    "字号",
    "状态栏右下角的「Aa」可以调正文字号，− / ＋ 一格一格来，12 到 26 之间；点「恢复默认」回到桌面 16、手机 17。这个设置记在这台设备上，不影响别的电脑。"
  ],
  [
    "版本同步",
    "状态栏右下角「同步」，第一次会让你选一种：账号同步（登录 GitHub / Gitee，不用装 git，手机也能用）或者 git 仓库（调本机 git，能做真正的合并）。之后点一下就是保存 + 拉取 + 推送。两边改了同一个文件时不会硬合并，会列出来让你自己定。"
  ],
  ["图片", "直接粘贴或拖进来，会存到文档同级的 assets/ 目录，正文里写的是相对路径。文档还没保存时会先提醒你保存。"],
  [
    "链接",
    `按住 ${MOD} 点击超链接，就用系统默认浏览器打开；正文里光秃秃的网址（https://…）也能这样点。`
  ],
  ["表格和图片的编辑", `光标进到表格或图片所在的行就显示源码，移开自动渲染；想看全文源码用 ${MOD}/。`],
  ["草稿", "正文每半秒写一次本地草稿，关掉窗口再打开会连着标签栏一起回来；没保存的内容也算在内。草稿不是保存，磁盘上仍是旧内容。"],
  ["主题", "顶栏「跟随 / 浅色 / 深色」三态循环，选择会记住。"],
  ["字数统计", "状态栏的「词」= 中文字符数 + 英文单词数，和 Word 的口径接近。"]
]

// ---------- 小工具 ----------

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function keycaps(spec) {
  const tokens = spec.split("+").map((raw, index) => ({
    raw,
    index,
    label: LABEL[raw] || raw
  }))
  tokens.sort((a, b) => (RANK[a.raw] ?? 9) - (RANK[b.raw] ?? 9) || a.index - b.index)
  return tokens.map((t) => t.label)
}

const SYMBOLS = new Set(["⌘", "⇧", "⌥", "↵", "↑", "↓", "←", "→"])

function keysNode(spec) {
  const wrap = el("span", "help-keys")
  for (const label of keycaps(spec)) {
    // 修饰键符号用系统字体渲染，等宽字体里这几个字形又小又糊
    wrap.appendChild(el("kbd", SYMBOLS.has(label) ? "is-sym" : "", label))
  }
  return wrap
}

/** "Mod+G|Mod+Shift+G" 里的 | 表示「或」，渲染成 kbd 组之间的斜杠 */
function keysGroupNode(spec) {
  const wrap = el("span", "help-keys")
  spec.split("|").forEach((part, i) => {
    if (i > 0) wrap.appendChild(el("span", "help-or", "/"))
    wrap.appendChild(keysNode(part))
  })
  return wrap
}

// ---------- 各分栏内容 ----------

function renderKeys() {
  const frag = document.createDocumentFragment()
  frag.appendChild(
    el(
      "p",
      "help-lead",
      IS_MAC
        ? "macOS 键位。Windows / Linux 上把 ⌘ 换成 Ctrl、⇧ 换成 Shift。"
        : "Windows / Linux 键位。macOS 上把 Ctrl 换成 ⌘、Shift 换成 ⇧。"
    )
  )

  for (const group of KEY_GROUPS) {
    const box = el("div", "help-group")
    box.appendChild(el("h3", "help-group-title", group.title))

    for (const [label, spec] of group.rows) {
      const row = el("div", "help-row")
      row.appendChild(el("span", "help-row-label", label))
      row.appendChild(keysGroupNode(spec))
      box.appendChild(row)
    }
    frag.appendChild(box)
  }
  return frag
}

function renderSyntax() {
  const frag = document.createDocumentFragment()
  frag.appendChild(el("p", "help-lead", "左边是名字，右边是写法。写的时候不用管它，光标移开就渲染成效果。"))

  const box = el("div", "help-group")
  for (const [label, code] of SYNTAX) {
    const multiline = code.includes("\n")
    const row = el("div", multiline ? "help-row is-block" : "help-row")
    row.appendChild(el("span", "help-row-label", label))
    if (multiline) {
      row.appendChild(el("pre", "help-pre", code))
    } else {
      row.appendChild(el("code", "help-code", code))
    }
    box.appendChild(row)
  }
  frag.appendChild(box)
  return frag
}

function renderTips() {
  const frag = document.createDocumentFragment()
  frag.appendChild(el("p", "help-lead", "几个不太容易自己发现的地方。"))

  const list = el("ul", "help-tips")
  for (const [title, text] of TIPS) {
    const item = el("li")
    item.appendChild(el("b", "", title))
    item.appendChild(document.createTextNode("　" + text))
    list.appendChild(item)
  }
  frag.appendChild(list)
  return frag
}

const SECTIONS = [
  { id: "keys", label: "快捷键", render: renderKeys },
  { id: "syntax", label: "语法速查", render: renderSyntax },
  { id: "tips", label: "使用提示", render: renderTips }
]

// ---------- 组件 ----------

export function createHelp({ mount }) {
  let current = 0
  let lastFocus = null

  const dialog = el("div", "help-dialog")
  dialog.tabIndex = -1
  dialog.setAttribute("role", "dialog")
  dialog.setAttribute("aria-modal", "true")
  dialog.setAttribute("aria-label", "墨笺说明")

  // 头部
  const head = el("header", "help-head")
  head.appendChild(el("span", "help-title", "说明"))
  head.appendChild(el("span", "help-sub", "墨笺 · 快捷键与语法"))
  head.appendChild(el("span", "spacer"))

  const escHint = el("span", "help-esc")
  escHint.appendChild(el("kbd", "", "Esc"))
  escHint.appendChild(el("span", "", "关闭"))
  head.appendChild(escHint)

  const closeBtn = el("button", "help-close")
  closeBtn.type = "button"
  closeBtn.setAttribute("aria-label", "关闭说明")
  closeBtn.innerHTML =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.4 4.4l7.2 7.2M11.6 4.4l-7.2 7.2"/></svg>'
  head.appendChild(closeBtn)

  // 主体
  const body = el("div", "help-body")
  const nav = el("nav", "help-nav")
  nav.setAttribute("role", "tablist")
  nav.setAttribute("aria-orientation", "vertical")

  const main = el("div", "help-main")
  // 内容区可以键盘滚动，但不占浏览器默认的 Tab 顺序（我们用上面的循环接管）
  main.tabIndex = -1

  const buttons = []
  const panels = SECTIONS.map((section, index) => {
    const button = el("button", "help-nav-item", section.label)
    button.type = "button"
    button.setAttribute("role", "tab")
    button.id = `help-tab-${section.id}`
    button.addEventListener("click", () => select(index, { focus: true }))

    const panel = el("div", "help-panel")
    panel.id = `help-panel-${section.id}`
    panel.setAttribute("role", "tabpanel")
    panel.setAttribute("aria-labelledby", button.id)
    panel.appendChild(section.render())

    buttons.push(button)
    nav.appendChild(button)
    main.appendChild(panel)
    return panel
  })

  body.append(nav, main)
  dialog.append(head, body)
  mount.appendChild(dialog)

  // ---------- 分栏切换 ----------

  function select(index, { focus = false } = {}) {
    current = Math.max(0, Math.min(SECTIONS.length - 1, index))
    buttons.forEach((button, i) => {
      const on = i === current
      button.classList.toggle("is-active", on)
      button.setAttribute("aria-selected", on ? "true" : "false")
      button.tabIndex = on ? 0 : -1
    })
    panels.forEach((panel, i) => {
      panel.hidden = i !== current
    })
    if (focus) buttons[current].focus()
  }

  // ---------- 焦点收束 ----------

  // 只有「关闭 → 当前分栏 → 内容区」三个落点，Tab 在弹窗里转圈
  function focusables() {
    return [closeBtn, buttons[current], main].filter((node) => node.offsetParent !== null)
  }

  dialog.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      api.close()
      return
    }

    const inNav = nav.contains(document.activeElement)
    if (inNav && (event.key === "ArrowDown" || event.key === "ArrowRight")) {
      event.preventDefault()
      select((current + 1) % SECTIONS.length, { focus: true })
      return
    }
    if (inNav && (event.key === "ArrowUp" || event.key === "ArrowLeft")) {
      event.preventDefault()
      select((current - 1 + SECTIONS.length) % SECTIONS.length, { focus: true })
      return
    }

    // 自己接管 Tab，别让焦点跑到弹窗后面去
    if (event.key === "Tab") {
      const nodes = focusables()
      if (!nodes.length) return
      event.preventDefault()
      const at = nodes.indexOf(document.activeElement)
      const step = event.shiftKey ? -1 : 1
      const next = at < 0 ? (event.shiftKey ? nodes.length - 1 : 0) : (at + step + nodes.length) % nodes.length
      nodes[next].focus()
    }
  })

  // 点空白处关闭
  mount.addEventListener("mousedown", (event) => {
    if (event.target === mount) api.close()
  })
  closeBtn.addEventListener("click", () => api.close())

  select(0)

  const api = {
    open() {
      if (!mount.hidden) return
      lastFocus = document.activeElement
      mount.hidden = false
      select(current)
      dialog.focus()
    },
    close() {
      if (mount.hidden) return
      mount.hidden = true
      const target = lastFocus
      lastFocus = null
      // 回到原来的位置，通常是编辑区
      if (target && typeof target.focus === "function") target.focus()
    },
    toggle() {
      mount.hidden ? api.open() : api.close()
    },
    get isOpen() {
      return !mount.hidden
    }
  }

  return api
}
