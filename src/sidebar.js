/**
 * 左侧文件树。
 * 只负责"把一棵树画出来 + 高亮当前文件"，读写文件由调用方处理。
 */

function basename(path) {
  const parts = String(path).split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || "文件夹"
}

export function createSidebar({ mount, onOpen, onClose }) {
  const state = {
    root: null,
    nodes: [],
    active: null,
    collapsed: new Set()
  }

  function row(node, depth, fragment) {
    const button = document.createElement("button")
    button.type = "button"
    button.className = "sb-row"
    if (node.isDir) button.classList.add("is-dir")
    if (!node.isDir && node.path === state.active) button.classList.add("is-active")
    button.style.paddingLeft = `${10 + depth * 12}px`
    button.title = node.path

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

    if (node.isDir && !state.collapsed.has(node.path)) {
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

    if (!state.nodes.length) {
      const empty = document.createElement("div")
      empty.className = "sb-empty"
      empty.textContent = "这个文件夹里没有 .md 文件"
      mount.appendChild(empty)
      return
    }

    const list = document.createDocumentFragment()
    for (const node of state.nodes) row(node, 0, list)
    mount.appendChild(list)
  }

  return {
    setTree(root, nodes) {
      state.root = root
      state.nodes = nodes || []
      state.collapsed.clear()
      mount.hidden = false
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
      mount.hidden = true
      mount.textContent = ""
    },
    get root() {
      return state.root
    }
  }
}
