/**
 * 工作区切换菜单（顶栏左侧的「工作区 ▾」和侧边栏标题都能打开）。
 *
 * 一个工作区 = 一个文件夹 + 它自己的 git 仓库 + 它自己的标签页会话。
 * 这里只管画菜单和回调，存哪儿、怎么切都由 main.js 决定。
 */

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/** ~/笔记/工作 → 只留最后两段，路径太长菜单会被撑爆 */
function shortPath(path) {
  const parts = String(path).split(/[\\/]/).filter(Boolean)
  if (parts.length <= 2) return path
  return "…/" + parts.slice(-2).join("/")
}

const ICON_CHECK = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.6 8.3l2.9 2.9 5.9-6.4"/></svg>`

export function createWorkspaceMenu({ mount, anchor, onPick, onOpen, onRemove }) {
  const menu = el("div", "ws-menu")
  menu.hidden = true
  menu.setAttribute("role", "menu")
  menu.setAttribute("aria-label", "工作区")
  mount.appendChild(menu)

  let opened = false
  // 从顶栏按钮打开就贴着按钮，从侧边栏标题打开就贴着标题
  let currentAnchor = anchor

  function close() {
    if (!opened) return
    opened = false
    menu.hidden = true
    currentAnchor.removeAttribute("aria-expanded")
    anchor.setAttribute("aria-expanded", "false")
  }

  function place() {
    const rect = currentAnchor.getBoundingClientRect()
    const width = menu.offsetWidth || 288
    const height = menu.offsetHeight || 240
    const margin = 8

    // 默认贴着按钮右下角；右边放不下就向左翻，下面放不下就往上翻
    let left = rect.right - width
    left = Math.min(Math.max(margin, left), window.innerWidth - width - margin)

    let top = rect.bottom + 6
    if (top + height > window.innerHeight - margin) {
      top = Math.max(margin, rect.top - height - 6)
    }

    menu.style.left = `${Math.round(left)}px`
    menu.style.top = `${Math.round(top)}px`
  }

  function open(items, anchorEl) {
    currentAnchor = anchorEl || anchor
    render(items)
    menu.hidden = false
    opened = true
    anchor.setAttribute("aria-expanded", "false")
    currentAnchor.setAttribute("aria-expanded", "true")
    place()
    // 渲染完尺寸才准，再摆一次免得贴边
    requestAnimationFrame(place)
  }

  function render(items) {
    menu.textContent = ""

    const head = el("div", "ws-head", "工作区")
    menu.appendChild(head)

    if (!items.length) {
      menu.appendChild(
        el("p", "ws-empty", "还没有工作区。选一个文件夹，它就会成为一个独立的工作区，可以有自己的一套笔记和 git 仓库。")
      )
    } else {
      const list = el("ul", "ws-list")
      for (const item of items) {
        const row = el("li", item.active ? "ws-item is-active" : "ws-item")

        const pick = el("button", "ws-pick")
        pick.type = "button"
        pick.title = item.path
        pick.setAttribute("role", "menuitem")
        pick.addEventListener("click", () => {
          close()
          onPick?.(item.path)
        })

        const mark = el("span", "ws-mark")
        mark.innerHTML = ICON_CHECK
        pick.appendChild(mark)

        const text = el("span", "ws-text")
        text.appendChild(el("b", "ws-name", item.name))
        text.appendChild(el("small", "ws-path", shortPath(item.path)))
        pick.appendChild(text)

        const del = el("button", "ws-del")
        del.type = "button"
        del.title = "从列表移除（文件夹和文件都不动）"
        del.setAttribute("aria-label", `移除工作区 ${item.name}`)
        del.innerHTML =
          '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.6 4.6l6.8 6.8M11.4 4.6l-6.8 6.8"/></svg>'
        del.addEventListener("click", (event) => {
          event.stopPropagation()
          onRemove?.(item.path)
        })

        row.append(pick, del)
        list.appendChild(row)
      }
      menu.appendChild(list)
    }

    const add = el("button", "ws-add")
    add.type = "button"
    add.setAttribute("role", "menuitem")
    add.innerHTML =
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.6v8.8M3.6 8h8.8"/></svg><span>打开文件夹…</span>'
    add.addEventListener("click", () => {
      close()
      onOpen?.()
    })
    menu.appendChild(add)
  }

  // 点别处关掉
  document.addEventListener("pointerdown", (event) => {
    if (!opened) return
    const target = event.target
    if (menu.contains(target) || anchor.contains(target) || currentAnchor.contains(target)) return
    close()
  })

  document.addEventListener("keydown", (event) => {
    if (opened && event.key === "Escape") {
      event.stopPropagation()
      close()
    }
  })

  window.addEventListener("blur", close)
  window.addEventListener("resize", close)

  return {
    open,
    close,
    get isOpen() {
      return opened
    },
    toggle(items, anchorEl) {
      if (opened) close()
      else open(items, anchorEl)
    },
    /** 菜单开着的时候删了一项：原地重画，别跳位置 */
    refresh(items) {
      if (!opened) return
      render(items)
      place()
    }
  }
}
