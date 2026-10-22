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

export function createSidebar({
  mount,
  onOpen,
  onClose,
  onCreate,
  onRename,
  onDelete,
  onReveal,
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
    pending: null
  }

  // ---------- 右键菜单 ----------

  const menu = document.createElement("div")
  menu.className = "sb-menu"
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
    button.className = className ? `sb-menu-item ${className}` : "sb-menu-item"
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
    line.className = "sb-menu-sep"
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
    input.addEventListener("blur", () => finish(false))

    wrap.append(caret, input)
    return wrap
  }

  // ---------- 渲染 ----------

  function row(node, depth, fragment) {
    // 正在重命名这一项：直接用输入框顶掉它
    if (state.pending?.mode === "rename" && state.pending.path === node.path) {
      fragment.appendChild(pendingRow(depth, node.name, true))
    } else {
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
      if (node.isDir) {
        caret.textContent = state.collapsed.has(node.path) ? "▸" : "▾"
      }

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

      fragment.appendChild(button)
    }

    if (node.isDir && !state.collapsed.has(node.path)) {
      if (state.pending?.mode === "create" && state.pending.dir === node.path) {
        fragment.appendChild(pendingRow(depth + 1))
      }
      for (const child of node.children) row(child, depth + 1, fragment)
    }
  }

  function render() {
    mount.textContent = ""

    const header = document.createElement("div")
    header.className = "sb-header"

    const title = document.createElement("span")
    title.className = "sb-title"
    title.textContent = basename(state.root)
    title.title = state.root || ""

    const close = document.createElement("button")
    close.type = "button"
    close.className = "sb-close"
    close.textContent = "×"
    close.title = "收起文件夹"
    close.addEventListener("click", () => onClose?.())

    header.append(title, close)
    mount.appendChild(header)

    if (!state.nodes.length && !state.pending) {
      const empty = document.createElement("div")
      empty.className = "sb-empty"
      empty.textContent = "这个文件夹里没有 .md 文件，右键可以新建"
      mount.appendChild(empty)
      return
    }

    const list = document.createDocumentFragment()
    if (state.pending?.mode === "create" && state.pending.depth === 0) {
      list.appendChild(pendingRow(0))
    }
    for (const node of state.nodes) row(node, 0, list)
    mount.appendChild(list)
  }

  return {
    setTree(root, nodes) {
      state.root = root
      // 后端只按字节序给个稳定顺序，真正的显示顺序在这里定，浏览器端也一样
      state.nodes = sortTree([...(nodes || [])])
      state.collapsed.clear()
      state.pending = null
      mount.hidden = !state.visible
      render()
      onVisibilityChange?.(!!state.root && state.visible)
    },
    /** 只切换面板显隐，不动文件夹本身 */
    setVisible(visible) {
      state.visible = !!visible
      mount.hidden = !state.visible || !state.root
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
    setActive(path) {
      state.active = path
      if (state.root) render()
    },
    close() {
      state.root = null
      state.nodes = []
      state.active = null
      state.pending = null
      state.collapsed.clear()
      closeMenu()
      mount.hidden = true
      mount.textContent = ""
      onVisibilityChange?.(false)
    },
    get root() {
      return state.root
    }
  }
}
