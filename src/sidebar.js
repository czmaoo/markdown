/**
 * 左侧文件树。
 * 只负责"把一棵树画出来 + 高亮当前文件 + 右键新建"，读写文件由调用方处理。
 */

function basename(path) {
  const parts = String(path).split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || "文件夹"
}

function dirname(path) {
  return String(path).replace(/[\\/][^\\/]*$/, "")
}

// 排序：目录在前；同层按名称，中文按拼音、数字按大小（第2章 < 第10章）、忽略大小写
const collator = new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" })
const ASCII_START = /^[\x20-\x7E]/

function compareName(a, b) {
  // 英文 / 数字开头的排在中文前面，符合 Finder、VS Code 的习惯
  const aAscii = ASCII_START.test(a.name)
  const bAscii = ASCII_START.test(b.name)
  if (aAscii !== bAscii) return aAscii ? -1 : 1

  const diff = collator.compare(a.name, b.name)
  if (diff !== 0) return diff
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

export function sortTree(nodes) {
  const list = nodes || []
  list.sort((a, b) => (a.isDir === b.isDir ? compareName(a, b) : a.isDir ? -1 : 1))
  for (const node of list) {
    if (node.isDir && node.children?.length) sortTree(node.children)
  }
  return list
}

/** 树里所有文件夹的路径（含嵌套的），用来做"全部折叠" */
function allDirPaths(nodes, out = []) {
  for (const node of nodes || []) {
    if (!node.isDir) continue
    out.push(node.path)
    allDirPaths(node.children, out)
  }
  return out
}

/** 某个节点的全部祖先文件夹路径；找不到返回 null */
function findTrail(nodes, path, trail = []) {
  for (const node of nodes || []) {
    if (node.path === path) return trail
    if (node.isDir) {
      const found = findTrail(node.children, path, [...trail, node.path])
      if (found) return found
    }
  }
  return null
}

const ICON_EXPAND = `<svg viewBox="0 0 16 16" aria-hidden="true">
  <path d="M6.6 2.6H2.6v4" /><path d="M9.4 2.6h4v4" />
  <path d="M9.4 13.4h4v-4" /><path d="M6.6 13.4H2.6v-4" />
</svg>`

const ICON_COLLAPSE = `<svg viewBox="0 0 16 16" aria-hidden="true">
  <path d="M2.6 6.6h4V2.6" /><path d="M13.4 6.6h-4V2.6" />
  <path d="M13.4 9.4h-4v4" /><path d="M2.6 9.4h4v4" />
</svg>`

const ICON_PLUS = `<svg viewBox="0 0 16 16" aria-hidden="true">
  <path d="M8 3.2v9.6M3.2 8h9.6" />
</svg>`

const ICON_REFRESH = `<svg viewBox="0 0 16 16" aria-hidden="true">
  <path d="M13 7.2A5 5 0 1 0 12.6 10" />
  <path d="M13 3.4v3.9H9.1" />
</svg>`

export function createSidebar({
  mount,
  onOpen,
  onClose,
  onTitleClick,
  onCreate,
  onRename,
  onDelete,
  onReveal,
  onRefresh,
  onVisibilityChange,
  native = true
}) {
  const state = {
    root: null,
    nodes: [],
    active: null,
    collapsed: new Set(),
    // 面板显隐（关掉文件夹是另一回事：那会清空 root）
    visible: true,
    // 正在等用户输入名字：{ mode: "create", dir, kind, depth } 或 { mode: "rename", path, kind, depth, oldName }
    pending: null,
    // 虚拟化：摊平后的可见行 + 滚动容器 + 撑高的占位层
    flat: [],
    pendingEl: null,
    listEl: null,
    spaceEl: null
  }

  // ---------- 展开 / 折叠 ----------

  function expandAll() {
    state.collapsed.clear()
    render()
  }

  function collapseAll() {
    state.collapsed = new Set(allDirPaths(state.nodes))
    render()
  }

  function hasDir() {
    const walk = (nodes) => {
      for (const node of nodes || []) {
        if (node.isDir || walk(node.children)) return true
      }
      return false
    }
    return walk(state.nodes)
  }

  // ---------- 右键菜单 ----------

  const menu = document.createElement("div")
  menu.className = "ctx-menu"
  menu.hidden = true
  menu.setAttribute("role", "menu")
  document.body.appendChild(menu)

  // 右键点在哪一项上：{ dir, path, isDir, name }；空白处右键时 path 为空
  let menuTarget = null

  const platform = `${navigator.platform || ""} ${navigator.userAgent || ""}`
  const revealLabel = /mac|iphone|ipad/i.test(platform)
    ? "在访达中显示"
    : /win/i.test(platform)
      ? "在资源管理器中显示"
      : "在文件管理器中显示"

  function menuButton(label, run, className = "") {
    const button = document.createElement("button")
    button.type = "button"
    button.className = className ? `ctx-menu-item ${className}` : "ctx-menu-item"
    button.textContent = label
    button.addEventListener("click", () => {
      // 先把目标取出来：closeMenu() 会把 menuTarget 清掉
      const target = menuTarget
      closeMenu()
      run(target)
    })
    return button
  }

  function separator() {
    const line = document.createElement("div")
    line.className = "ctx-menu-sep"
    return line
  }

  function openMenu(x, y, target) {
    if (!state.root) return
    menuTarget = target
    menu.textContent = ""

    menu.append(
      menuButton("新建文件", (t) => startPending(t.dir, "file")),
      menuButton("新建文件夹", (t) => startPending(t.dir, "dir"))
    )

    if (native && target.path) {
      menu.append(separator())
      menu.append(menuButton(revealLabel, (t) => onReveal?.({ path: t.path })))
      menu.append(menuButton("重命名", (t) => startRename(t)))
      menu.append(menuButton("删除", (t) => onDelete?.(t), "is-danger"))
    }

    menu.hidden = false
    menu.style.left = "0px"
    menu.style.top = "0px"

    // 贴着鼠标，但别跑出窗口
    const box = menu.getBoundingClientRect()
    const left = Math.max(8, Math.min(x, window.innerWidth - box.width - 8))
    const top = Math.max(8, Math.min(y, window.innerHeight - box.height - 8))
    menu.style.left = `${left}px`
    menu.style.top = `${top}px`

    document.addEventListener("mousedown", onDocDown, true)
    document.addEventListener("keydown", onDocKey, true)
    window.addEventListener("blur", closeMenu)
  }

  function closeMenu() {
    if (menu.hidden) return
    menu.hidden = true
    menuTarget = null
    document.removeEventListener("mousedown", onDocDown, true)
    document.removeEventListener("keydown", onDocKey, true)
    window.removeEventListener("blur", closeMenu)
  }

  function onDocDown(event) {
    if (!menu.contains(event.target)) closeMenu()
  }

  function onDocKey(event) {
    if (event.key === "Escape") closeMenu()
  }

  mount.addEventListener("contextmenu", (event) => {
    if (!state.root) return
    event.preventDefault()

    const row = event.target.closest?.(".sb-row[data-path]")
    if (row) {
      const path = row.dataset.path
      const isDir = row.dataset.isDir === "1"
      openMenu(event.clientX, event.clientY, {
        dir: isDir ? path : dirname(path),
        path,
        isDir,
        name: row.dataset.name || basename(path)
      })
    } else {
      openMenu(event.clientX, event.clientY, { dir: state.root, path: null, isDir: true, name: "" })
    }
  })

  // ---------- 新建（行内输入）----------

  function depthOf(path) {
    if (!state.root || path === state.root) return -1
    let found = -1
    const walk = (nodes, depth) => {
      for (const node of nodes) {
        if (node.path === path) {
          found = depth
          return
        }
        if (node.isDir) walk(node.children, depth + 1)
      }
    }
    walk(state.nodes, 0)
    return found
  }

  function startPending(dir, kind) {
    const target = dir || state.root
    if (!target) return
    if (target !== state.root) state.collapsed.delete(target)
    state.pending = { mode: "create", dir: target, kind, depth: depthOf(target) + 1 }
    render()
    const input = mount.querySelector(".sb-input")
    if (input) {
      input.focus()
      input.select()
    }
  }

  function startRename(target) {
    if (!target?.path) return
    const depth = Math.max(0, depthOf(target.path))
    state.pending = {
      mode: "rename",
      path: target.path,
      kind: target.isDir ? "dir" : "file",
      depth,
      oldName: target.name
    }
    render()

    const input = mount.querySelector(".sb-input")
    if (!input) return
    input.focus()
    // 只选中主文件名，扩展名留着
    const dot = target.isDir ? -1 : target.name.lastIndexOf(".")
    if (dot > 0) input.setSelectionRange(0, dot)
    else input.select()
  }

  function pendingRow(depth, initialValue = "", renaming = false) {
    const wrap = document.createElement("div")
    wrap.className = "sb-row is-pending"
    wrap.style.paddingLeft = `${10 + depth * 12}px`

    const caret = document.createElement("span")
    caret.className = "sb-caret"

    const input = document.createElement("input")
    input.className = "sb-input"
    input.type = "text"
    input.spellcheck = false
    input.autocomplete = "off"
    input.value = initialValue
    input.placeholder = renaming
      ? "新名字，回车确认"
      : state.pending.kind === "dir"
        ? "文件夹名，回车确认"
        : "文件名，回车确认"

    let done = false
    const finish = (commit) => {
      if (done) return
      done = true
      const value = input.value.trim()
      const pending = state.pending
      state.pending = null
      state.pendingEl = null
      render()
      if (!commit || !value) return

      if (pending.mode === "rename") {
        if (value !== pending.oldName) onRename?.({ path: pending.path, name: value })
      } else {
        onCreate?.({ dir: pending.dir, kind: pending.kind, name: value })
      }
    }

    input.addEventListener("keydown", (event) => {
      // 输入法组词时的回车 / Esc 交给输入法
      if (event.isComposing) return
      if (event.key === "Enter") {
        event.preventDefault()
        finish(true)
      } else if (event.key === "Escape") {
        event.preventDefault()
        finish(false)
      }
      event.stopPropagation()
    })
    // 输入法状态下第一次回车往往只是确认候选词，没走到上面的 Enter 分支。
    // 失焦时直接提交，点别处也能建成，别让用户输入完却"什么都没发生"。
    input.addEventListener("blur", () => finish(true))

    wrap.append(caret, input)
    return wrap
  }

  // ---------- 渲染 ----------
  // 只画视口里的那几十行：几万个文件的文件夹也不会把 DOM 撑爆

  // 行高：桌面 26，手机上换 44（手指点得中）。两边必须同步改——
  // CSS 走 --sb-row-h，虚拟滚动按这个常量算偏移，任何一边单独改都会错位。
  let ROW_H = 26
  const OVERSCAN = 8 // 上下各多画几行，滚动时不会看到空白

  /** 把树摊平成"当前可见的行"；折叠的目录不带孩子 */
  function flatten(nodes, depth, out) {
    const pending = state.pending
    for (const node of nodes || []) {
      // 正在重命名这一项：用输入框顶掉它
      if (pending?.mode === "rename" && pending.path === node.path) {
        out.push({ kind: "rename", depth, node })
      } else {
        out.push({ kind: "row", depth, node })
      }
      if (node.isDir && !state.collapsed.has(node.path)) {
        if (pending?.mode === "create" && pending.dir === node.path) {
          out.push({ kind: "create", depth: depth + 1, dir: node.path })
        }
        flatten(node.children, depth + 1, out)
      }
    }
    return out
  }

  function buildFlat() {
    const out = []
    // 在根目录新建：没有父目录行可挂，单独占一行
    if (state.pending?.mode === "create" && state.pending.dir === state.root) {
      out.push({ kind: "create", depth: 0, dir: state.root })
    }
    flatten(state.nodes, 0, out)
    state.flat = out
    return out
  }

  function rowEl(node, depth) {
    const button = document.createElement("button")
    button.type = "button"
    button.className = "sb-row"
    if (node.isDir) button.classList.add("is-dir")
    if (!node.isDir && node.path === state.active) button.classList.add("is-active")
    button.style.paddingLeft = `${10 + depth * 12}px`
    button.title = node.path
    // 右键菜单靠这几个值定位目标
    button.dataset.path = node.path
    button.dataset.name = node.name
    button.dataset.isDir = node.isDir ? "1" : "0"
    button.dataset.dir = node.isDir ? node.path : dirname(node.path)

    const caret = document.createElement("span")
    caret.className = "sb-caret"
    if (node.isDir) caret.textContent = state.collapsed.has(node.path) ? "▸" : "▾"

    const label = document.createElement("span")
    label.className = "sb-label"
    label.textContent = node.name

    button.append(caret, label)

    button.addEventListener("click", () => {
      if (node.isDir) {
        if (state.collapsed.has(node.path)) state.collapsed.delete(node.path)
        else state.collapsed.add(node.path)
        render()
      } else {
        onOpen?.(node)
      }
    })

    return button
  }

  function entryEl(entry, index) {
    let el
    if (entry.kind === "row") {
      el = rowEl(entry.node, entry.depth)
    } else {
      // 输入行缓存着复用：滚动重画时若重建，正在打的字会跟着没了
      if (!state.pendingEl) {
        state.pendingEl =
          entry.kind === "rename" ? pendingRow(entry.depth, entry.node.name, true) : pendingRow(entry.depth)
      }
      el = state.pendingEl
    }
    el.style.top = `${index * ROW_H}px`
    return el
  }

  function paint() {
    const list = state.listEl
    const space = state.spaceEl
    if (!list || !space) return

    const total = state.flat.length
    space.style.height = `${total * ROW_H}px`

    const first = Math.max(0, Math.floor(list.scrollTop / ROW_H) - OVERSCAN)
    const last = Math.min(
      total,
      Math.ceil((list.scrollTop + list.clientHeight) / ROW_H) + OVERSCAN
    )

    // 正在输入的那行必须留在 DOM 里：滚出视口会触发 blur，等于把用户打的字丢了
    let lo = first
    let hi = last
    if (state.pending) {
      const at = state.flat.findIndex((entry) => entry.kind !== "row")
      if (at >= 0) {
        lo = Math.min(lo, at)
        hi = Math.max(hi, at + 1)
      }
    }

    const frag = document.createDocumentFragment()
    for (let i = lo; i < hi; i++) frag.appendChild(entryEl(state.flat[i], i))
    space.textContent = ""
    space.appendChild(frag)
  }

  let rafId = 0
  function schedulePaint() {
    if (rafId) return
    rafId = requestAnimationFrame(() => {
      rafId = 0
      paint()
    })
  }

  // 窗口缩放后可视行数变了，重画一次
  window.addEventListener("resize", schedulePaint)

  /** 当前文件不在视口里就滚过去 */
  function revealIndex(index) {
    const list = state.listEl
    if (!list || !list.clientHeight) return
    const top = index * ROW_H
    if (top >= list.scrollTop && top + ROW_H <= list.scrollTop + list.clientHeight) return
    list.scrollTop = Math.max(0, top - Math.round(list.clientHeight / 2))
    paint()
  }

  function headerEl() {
    const header = document.createElement("div")
    header.className = "sb-header"

    // 标题本身就是工作区切换入口，省一个按钮的位置
    const title = document.createElement("button")
    title.type = "button"
    title.className = "sb-title"
    title.title = "切换工作区"

    const nameEl = document.createElement("span")
    nameEl.className = "sb-title-name"
    nameEl.textContent = basename(state.root)

    const caret = document.createElement("span")
    caret.className = "sb-title-caret"
    caret.innerHTML =
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.2 6.4 8 9.2l2.8-2.8"/></svg>'

    title.append(nameEl, caret)
    title.addEventListener("click", () => onTitleClick?.(title))

    const tools = document.createElement("div")
    tools.className = "sb-tools"

    // 一个文件夹都没有时，展开/折叠全部没有意义，直接置灰
    const dirs = hasDir()

    // 新建不用非得右键：触屏、触控板或单纯没找到入口时，这里点一下就行
    const add = document.createElement("button")
    add.type = "button"
    add.className = "sb-icon"
    add.innerHTML = ICON_PLUS
    add.title = "新建文件 / 文件夹"
    add.setAttribute("aria-label", "新建文件 / 文件夹")
    add.addEventListener("click", () => {
      const box = add.getBoundingClientRect()
      openMenu(box.left, box.bottom + 4, { dir: state.root, path: null, isDir: true, name: "" })
    })

    // 在访达里改完文件可以点这里立刻同步，不用切窗口等焦点
    const refresh = document.createElement("button")
    refresh.type = "button"
    refresh.className = "sb-icon"
    refresh.innerHTML = ICON_REFRESH
    refresh.title = "刷新文件树"
    refresh.setAttribute("aria-label", "刷新文件树")
    refresh.addEventListener("click", async () => {
      if (refresh.disabled) return
      refresh.disabled = true
      try {
        await onRefresh?.()
      } finally {
        refresh.disabled = false
      }
    })

    const expand = document.createElement("button")
    expand.type = "button"
    expand.className = "sb-icon"
    expand.innerHTML = ICON_EXPAND
    expand.title = "全部展开"
    expand.setAttribute("aria-label", "全部展开")
    expand.disabled = !dirs
    expand.addEventListener("click", expandAll)

    const collapse = document.createElement("button")
    collapse.type = "button"
    collapse.className = "sb-icon"
    collapse.innerHTML = ICON_COLLAPSE
    collapse.title = "全部折叠"
    collapse.setAttribute("aria-label", "全部折叠")
    collapse.disabled = !dirs
    collapse.addEventListener("click", collapseAll)

    const close = document.createElement("button")
    close.type = "button"
    close.className = "sb-icon sb-close"
    close.textContent = "×"
    close.title = "收起文件夹"
    close.setAttribute("aria-label", "收起文件夹")
    close.addEventListener("click", () => onClose?.())

    tools.append(add, refresh, expand, collapse, close)
    header.append(title, tools)
    return header
  }

  function render() {
    const prevScroll = state.listEl?.scrollTop || 0
    mount.textContent = ""
    mount.appendChild(headerEl())
    state.listEl = null
    state.spaceEl = null

    buildFlat()
    if (!state.flat.length) {
      const empty = document.createElement("div")
      empty.className = "sb-empty"
      empty.textContent = "这个文件夹里没有 .md 文件，右键可以新建"
      mount.appendChild(empty)
      return
    }

    const list = document.createElement("div")
    list.className = "sb-list"
    const space = document.createElement("div")
    space.className = "sb-space"
    space.style.height = `${state.flat.length * ROW_H}px`
    list.appendChild(space)
    list.addEventListener("scroll", schedulePaint)
    mount.appendChild(list)

    state.listEl = list
    state.spaceEl = space
    // 容器高度刚定下来才有得滚，所以先还原位置再画
    list.scrollTop = prevScroll
    paint()
  }

  return {
    setTree(root, nodes) {
      state.root = root
      // 后端只按字节序给个稳定顺序，真正的显示顺序在这里定，浏览器端也一样
      state.nodes = sortTree([...(nodes || [])])
      // 默认全部折叠：只露出最外层，深层目录要展开自己点（或按头部的"全部展开"）
      state.collapsed = new Set(allDirPaths(state.nodes))
      state.pending = null
      state.pendingEl = null
      mount.hidden = !state.visible
      render()
      onVisibilityChange?.(!!state.root && state.visible)
    },
    /** 只切换面板显隐，不动文件夹本身 */
    setVisible(visible) {
      state.visible = !!visible
      mount.hidden = !state.visible || !state.root
      // 隐藏时 clientHeight 是 0，窗口算不出来；显示后必须重画一次
      if (state.visible) schedulePaint()
      onVisibilityChange?.(!!state.root && state.visible)
      return state.visible
    },
    get visible() {
      return !!state.root && state.visible
    },
    /** 新建 / 删除后刷新，保留折叠状态 */
    updateTree(nodes) {
      state.nodes = sortTree([...(nodes || [])])
      render()
    },
    /** 换行高（窄屏 / 手机用），重算完必须重画否则偏移全是错的 */
    setRowHeight(px) {
      if (!px || px === ROW_H) return
      ROW_H = px
      if (state.root) render()
    },
    setActive(path) {
      state.active = path
      if (!state.root) return
      // 默认全折叠的情况下，当前文件可能藏在深处：把它上面的目录逐层展开
      const trail = path ? findTrail(state.nodes, path) : null
      if (trail) for (const dir of trail) state.collapsed.delete(dir)
      render()
      // 展开出来还得滚到看得见的地方，否则还得自己找
      const at = path ? state.flat.findIndex((e) => e.kind === "row" && e.node.path === path) : -1
      if (at >= 0) revealIndex(at)
    },
    /**
     * 展开并滚到某个路径，**不动当前选中的文件**。
     * 全局搜索命中文件夹时用它：命中的是目录，不该把正在编辑的文件高亮弄丢。
     */
    revealPath(path) {
      if (!state.root || !path) return false
      const trail = findTrail(state.nodes, path)
      if (!trail) return false
      for (const dir of trail) state.collapsed.delete(dir)
      // 目标自己也是文件夹，顺手展开，直接看到里面的内容
      state.collapsed.delete(path)
      render()
      const at = state.flat.findIndex((e) => e.kind === "row" && e.node.path === path)
      if (at >= 0) revealIndex(at)
      return true
    },
    close() {
      state.root = null
      state.nodes = []
      state.active = null
      state.pending = null
      state.pendingEl = null
      state.collapsed.clear()
      state.flat = []
      state.listEl = null
      state.spaceEl = null
      closeMenu()
      mount.hidden = true
      mount.textContent = ""
      onVisibilityChange?.(false)
    },
    get root() {
      return state.root
    },
    /** 正在行内输入名字：这时重扫会把输入框换掉，先别刷 */
    hasPending() {
      return !!state.pending
    }
  }
}
