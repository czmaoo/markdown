import "./style.css"
import { createEditor } from "./editor.js"
import { createSidebar, sortTree } from "./sidebar.js"
import { createGitPanel } from "./git.js"
import { createWorkspaceMenu } from "./workspaces.js"
import { createFormatBar } from "./formatbar.js"
import { createSearch } from "./search.js"
import { createHelp } from "./help.js"
import { setSourceMode, setImageResolver, tableRangeAt } from "./markdown.js"
import { WELCOME } from "./welcome.js"

import { invoke } from "@tauri-apps/api/core"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { listen } from "@tauri-apps/api/event"
import { open as openDialog, save as saveDialog, message as showMessage, confirm as askConfirm } from "@tauri-apps/plugin-dialog"
import { EditorView } from "@codemirror/view"
import { closeSearchPanel, searchPanelOpen } from "@codemirror/search"

const $ = (id) => document.getElementById(id)
const el = {
  filename: $("filename"),
  tabbar: $("tabbar"),
  tabs: $("tabs"),
  counts: $("counts"),
  editor: $("editor"),
  sidebar: $("sidebar"),
  body: $("body"),
  scrim: $("drawer-scrim")
}

/// 窄屏（手机）：文件树改成抽屉，顶栏换成 ☰ + 文件名 + 保存
const drawerQuery = window.matchMedia("(max-width: 720px)")
const isMobile = () => drawerQuery.matches

const SESSION_KEY = "mojian:session"
const LEGACY_DRAFT_KEY = "mojian:draft"
// 老版本只记一个文件夹，留着做一次性迁移
const LEGACY_FOLDER_KEY = "mojian:folder"
const WORKSPACE_KEY = "mojian:workspaces"
const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window

// 当前活动标签页的镜像：其余代码只管这三个变量，切标签页时统一回写 / 恢复
let fileName = "未命名.md"
let currentPath = null
let dirty = false

let draftTimer = 0
let sidebar = null
let gitPanel = null
let workspaceMenu = null
let currentTree = []
// 目录指纹：只在变的时候才重扫整棵树，避免每两秒传一次完整文件列表
let treeSignature = null
let treeSyncing = false
const fileCache = new Map()

// 工作区：一个文件夹一套笔记 + 一个 git 仓库 + 一份标签页会话
let workspaces = [] // [{ path }]
let activeWorkspace = null // 文件夹路径；null = 没打开工作区

// 必须在读会话之前定下来：会话是按工作区分开存的
{
  const stored = readWorkspaceStore()
  workspaces = stored.list
  activeWorkspace = stored.active
  saveWorkspaceStore() // 把老版本迁移的结果一并落盘
}

// ---------- 标签页 ----------

const TAB_LIMIT = 24
const tabs = []
let activeId = null
let tabSeq = 0

// ---------- 会话：上次开着哪些标签页 + 没保存的内容 ----------

/** 每个工作区各存一份会话，切回去还是原来那几个标签页 */
function sessionKeyFor(path = activeWorkspace) {
  return path ? `${SESSION_KEY}:${encodeURIComponent(path)}` : SESSION_KEY
}

/**
 * 会话就是把标签栏原样存下来：{ tabs: [{ path, name, dirty, text }], active, at }。
 * 已保存的文件只存路径（下次从磁盘读，磁盘才是真相），
 * 没保存的内容才连正文一起存，避免"重启就丢草稿"。
 */
function readSession(key = sessionKeyFor()) {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const data = JSON.parse(raw)
    if (!data || typeof data !== "object") return null

    // 旧版本只有 { path }：直接当成单标签页
    if (!Array.isArray(data.tabs)) {
      return typeof data.path === "string"
        ? { tabs: [{ path: data.path, name: basename(data.path) }], active: 0 }
        : null
    }
    return {
      tabs: data.tabs.filter((t) => t && typeof t === "object"),
      active: Number.isFinite(data.active) ? data.active : 0
    }
  } catch {
    return null
  }
}

function readLegacyDraft() {
  try {
    const raw = localStorage.getItem(LEGACY_DRAFT_KEY)
    if (!raw) return null
    const data = JSON.parse(raw)
    if (!data || typeof data.text !== "string" || !data.text) return null
    return { path: null, name: data.name || "未命名.md", text: data.text, dirty: true }
  } catch {
    return null
  }
}

/** 把当前所有标签页写进会话（每个标签页的正文从各自的 state 取，不用来回切视图） */
function saveSession() {
  try {
    const list = []
    let active = 0

    for (const tab of tabs) {
      const live = tab.id === activeId
      const text = live ? view.state.doc.toString() : tab.state.doc.toString()
      const isDirty = live ? dirty : tab.dirty
      // 又空又没名字的标签页不值得记；欢迎页也一样，下次启动自然会再给一张
      if (!tab.path && !isDirty && (!text || text === WELCOME)) continue
      if (live) active = list.length
      list.push({
        path: tab.path,
        name: tab.name,
        dirty: isDirty,
        text: isDirty ? text : undefined
      })
    }

    if (!list.length) {
      localStorage.removeItem(sessionKeyFor())
      return
    }
    localStorage.setItem(
      sessionKeyFor(),
      JSON.stringify({ tabs: list.slice(0, TAB_LIMIT), active, at: Date.now() })
    )
  } catch {
    /* 空间满了就算了，不影响编辑 */
  }
}

// ---------- 工作区 ----------

/**
 * 工作区列表存 localStorage：{ list: [{ path }], active }。
 * 只存路径，名字从 basename 现算——文件夹改名了也不会对不上。
 */
function readWorkspaceStore() {
  try {
    const raw = localStorage.getItem(WORKSPACE_KEY)
    if (raw) {
      const data = JSON.parse(raw)
      const list = Array.isArray(data?.list) ? data.list : []
      return {
        list: list.filter((item) => item && typeof item.path === "string" && item.path),
        active: typeof data?.active === "string" && data.active ? data.active : null
      }
    }
  } catch {
    /* 存坏了就当没有，下面还有迁移兜底 */
  }

  // 老版本只记了一个文件夹，把它搬成一个工作区，顺便把会话也接过去
  try {
    const legacy = localStorage.getItem(LEGACY_FOLDER_KEY)
    if (legacy) {
      const old = localStorage.getItem(SESSION_KEY)
      const next = sessionKeyFor(legacy)
      if (old && !localStorage.getItem(next)) localStorage.setItem(next, old)
      localStorage.removeItem(LEGACY_FOLDER_KEY)
      return { list: [{ path: legacy }], active: legacy }
    }
  } catch {
    /* 忽略 */
  }

  return { list: [], active: null }
}

function saveWorkspaceStore() {
  try {
    localStorage.setItem(
      WORKSPACE_KEY,
      JSON.stringify({ list: workspaces, active: activeWorkspace })
    )
  } catch {
    /* 忽略 */
  }
}

/** 顶栏那个按钮上显示的名字 */
function paintWorkspaceName() {
  const target = $("workspace-name")
  if (!target) return
  target.textContent = activeWorkspace ? basename(activeWorkspace) : "工作区"

  const btn = $("btn-workspace")
  if (!btn) return
  btn.classList.toggle("is-empty", !activeWorkspace)
  btn.title = activeWorkspace ? `当前工作区：${activeWorkspace}` : "切换工作区"
}

function workspaceModels() {
  return workspaces.map((item) => ({
    path: item.path,
    name: basename(item.path),
    active: item.path === activeWorkspace
  }))
}

function openWorkspaceMenu(anchorEl) {
  workspaceMenu?.toggle(workspaceModels(), anchorEl)
}

function scheduleDraft() {
  clearTimeout(draftTimer)
  draftTimer = setTimeout(saveSession, 500)
}

// ---------- 状态 ----------

function titleOf() {
  return `${dirty ? "• " : ""}${fileName} — 墨笺`
}

/** 顶栏中间那行字（标签栏挪到底部了，这里留一份当前文件名） */
function paintFileName() {
  el.filename.textContent = fileName
  el.filename.title = currentPath || ""
}

function setDirty(value) {
  dirty = value
  const tab = activeTab()
  if (tab) tab.dirty = value
  document.title = titleOf()
  if (isTauri) {
    getCurrentWindow().setTitle(titleOf()).catch(() => {})
  }
  renderTabs()
}

function setFileName(name, path = currentPath) {
  fileName = name || "未命名.md"
  currentPath = path
  const tab = activeTab()
  if (tab) {
    tab.name = fileName
    tab.path = currentPath
  }
  document.title = titleOf()
  paintFileName()
  renderTabs()
  sidebar?.setActive(currentPath)
}

function countOf(text) {
  const chars = [...text].length
  const lines = text.length === 0 ? 0 : text.split("\n").length
  const cjk = (text.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length
  const latin = (text.match(/[A-Za-z0-9_'-]+/g) || []).length
  return { chars, words: cjk + latin, lines }
}

function updateCounts() {
  const { chars, words, lines } = countOf(view.state.doc.toString())
  el.counts.textContent = `${chars.toLocaleString()} 字符 · ${words.toLocaleString()} 词 · ${lines} 行`
}

function basename(path) {
  return path.split(/[\\/]/).pop() || "未命名.md"
}

function cleanBom(text) {
  return text.replace(/^\uFEFF/, "")
}

// ---------- 标签页 ----------

function activeTab() {
  for (const tab of tabs) if (tab.id === activeId) return tab
  return null
}

/** 脏标记要问活动标签页的实时状态，后台标签页读自己存的那份 */
function tabIsDirty(tab) {
  return tab.id === activeId ? dirty : tab.dirty
}

function tabText(tab) {
  return tab.id === activeId ? view.state.doc.toString() : tab.state.doc.toString()
}

/** 把编辑器现状（state、滚动位置、脏标记）回写进活动标签页 */
function stashActive() {
  const tab = activeTab()
  if (!tab) return
  tab.state = view.state
  tab.dirty = dirty
  tab.scrollTop = view.scrollDOM.scrollTop
}

/** 这个标签页还是"没用过的空白页"吗（打开新文件时可以顶替它，别堆一堆空标签） */
function isPristine(tab) {
  if (!tab || tab.path || tabIsDirty(tab)) return false
  const text = tabText(tab)
  return text.length === 0 || text === WELCOME
}

function makeTab({ text = "", name = "未命名.md", path = null, dirty: isDirty = false }) {
  return {
    id: ++tabSeq,
    name,
    path,
    dirty: isDirty,
    state: view.createState(text),
    scrollTop: 0
  }
}

// 每个标签页的 DOM 缓存：切标签、改名时只更新不重建，
// 否则鼠标按下 / 抬起之间节点被换掉，关闭按钮就点不动了
const tabViews = new Map()

function buildTabNode(tab) {
  const node = document.createElement("div")
  node.className = "tab"
  node.setAttribute("role", "tab")

  const name = document.createElement("span")
  name.className = "tab-name"

  const mark = document.createElement("span")
  mark.className = "tab-mark"
  const dot = document.createElement("span")
  dot.className = "tab-dot"

  const close = document.createElement("button")
  close.type = "button"
  close.className = "tab-close"
  close.title = "关闭标签页"
  close.setAttribute("aria-label", "关闭标签页")
  close.textContent = "×"
  close.addEventListener("click", (event) => {
    event.stopPropagation()
    closeTab(tab.id)
  })

  mark.append(dot, close)
  node.append(name, mark)

  node.addEventListener("mousedown", (event) => {
    // 中键关闭，和浏览器一致
    if (event.button === 1) {
      event.preventDefault()
      closeTab(tab.id)
      return
    }
    if (event.button === 0) activateTab(tab.id)
  })

  // 右键只开菜单，不切换活动标签页（关别人时以被点中的那页为准）
  node.addEventListener("contextmenu", (event) => {
    event.preventDefault()
    event.stopPropagation()
    openTabMenu(event.clientX, event.clientY, tab)
  })

  return { node, name }
}

// ---------- 标签页右键菜单 ----------

const tabMenu = document.createElement("div")
tabMenu.className = "ctx-menu"
tabMenu.hidden = true
tabMenu.setAttribute("role", "menu")
document.body.appendChild(tabMenu)

// 右键点中的那个标签页；菜单里的动作都以它为准
let tabMenuTarget = null

function tabMenuItem(label, run, disabled = false) {
  const button = document.createElement("button")
  button.type = "button"
  button.className = "ctx-menu-item"
  button.textContent = label
  button.disabled = disabled
  if (!disabled) {
    button.addEventListener("click", () => {
      // 先把目标取出来：closeTabMenu() 会把 tabMenuTarget 清掉
      const target = tabMenuTarget
      closeTabMenu()
      run(target)
    })
  }
  return button
}

function tabMenuLine() {
  const line = document.createElement("div")
  line.className = "ctx-menu-sep"
  return line
}

function openTabMenu(x, y, tab) {
  const index = tabs.indexOf(tab)
  if (index < 0) return

  tabMenuTarget = tab
  tabMenu.textContent = ""
  tabMenu.append(
    tabMenuItem("关闭标签", (t) => closeTab(t.id)),
    tabMenuLine(),
    tabMenuItem(
      "关闭其他标签",
      (t) => closeTabs(tabs.filter((other) => other.id !== t.id), t),
      tabs.length < 2
    ),
    tabMenuItem(
      "关闭左侧标签",
      (t) => {
        const at = tabs.indexOf(t)
        closeTabs(at > 0 ? tabs.slice(0, at) : [], t)
      },
      index === 0
    ),
    tabMenuItem(
      "关闭右侧标签",
      (t) => {
        const at = tabs.indexOf(t)
        closeTabs(at >= 0 ? tabs.slice(at + 1) : [], t)
      },
      index === tabs.length - 1
    )
  )

  tabMenu.hidden = false
  tabMenu.style.left = "0px"
  tabMenu.style.top = "0px"

  // 标签栏在底部，菜单一律往上翻：贴着鼠标，但不盖住正在操作的那排标签
  const box = tabMenu.getBoundingClientRect()
  const barTop = el.tabbar ? el.tabbar.getBoundingClientRect().top : window.innerHeight
  const left = Math.max(8, Math.min(x, window.innerWidth - box.width - 8))
  const top = Math.max(8, Math.min(y - box.height - 6, barTop - box.height - 6))
  tabMenu.style.left = `${left}px`
  tabMenu.style.top = `${top}px`

  document.addEventListener("mousedown", onTabMenuDown, true)
  document.addEventListener("keydown", onTabMenuKey, true)
  window.addEventListener("blur", closeTabMenu)
}

function closeTabMenu() {
  if (tabMenu.hidden) return
  tabMenu.hidden = true
  tabMenuTarget = null
  document.removeEventListener("mousedown", onTabMenuDown, true)
  document.removeEventListener("keydown", onTabMenuKey, true)
  window.removeEventListener("blur", closeTabMenu)
}

function onTabMenuDown(event) {
  if (!tabMenu.contains(event.target)) closeTabMenu()
}

function onTabMenuKey(event) {
  if (event.key === "Escape") closeTabMenu()
}

function renderTabs() {
  const box = el.tabs
  const seen = new Set()
  let prev = null

  for (const tab of tabs) {
    seen.add(tab.id)
    let view_ = tabViews.get(tab.id)
    if (!view_) {
      view_ = buildTabNode(tab)
      tabViews.set(tab.id, view_)
    }

    view_.node.classList.toggle("is-active", tab.id === activeId)
    view_.node.classList.toggle("is-dirty", tabIsDirty(tab))
    view_.node.title = tab.path || tab.name
    if (view_.name.textContent !== tab.name) view_.name.textContent = tab.name

    const want = prev ? prev.nextSibling : box.firstChild
    if (view_.node !== want) box.insertBefore(view_.node, want)
    prev = view_.node
  }

  for (const [id, view_] of tabViews) {
    if (seen.has(id)) continue
    view_.node.remove()
    tabViews.delete(id)
  }

  revealActiveTab()
}

/** 活动标签页滚进可视范围（标签多了会横向滚） */
function revealActiveTab() {
  const box = el.tabs
  const active = tabViews.get(activeId)
  if (!active) return
  const nb = active.node.getBoundingClientRect()
  const bb = box.getBoundingClientRect()
  if (nb.left < bb.left) box.scrollLeft -= bb.left - nb.left + 4
  else if (nb.right > bb.right) box.scrollLeft += nb.right - bb.right + 4
}

function activateTab(id, { focus = true } = {}) {
  const tab = tabs.find((t) => t.id === id)
  if (!tab) return
  if (tab.id === activeId) {
    if (focus) view.focus()
    return
  }

  stashActive()
  activeId = tab.id
  view.setState(tab.state)

  fileName = tab.name
  currentPath = tab.path
  dirty = tab.dirty
  document.title = titleOf()
  paintFileName()
  if (isTauri) getCurrentWindow().setTitle(titleOf()).catch(() => {})

  updateCounts()
  sidebar?.setActive(currentPath)
  renderTabs()
  saveSession()

  // setState 会把滚动位置清零，等这一帧排完版再还原
  requestAnimationFrame(() => {
    if (focus) view.focus()
    view.scrollDOM.scrollTop = tab.scrollTop
  })
}

/** 关闭前的确认：多个脏标签页合成一句话，别一个个弹 */
async function confirmCloseMany(list) {
  const dirtyTabs = list.filter((tab) => tabIsDirty(tab))
  if (!dirtyTabs.length) return true
  const question =
    dirtyTabs.length === 1
      ? `「${dirtyTabs[0].name}」还有未保存的修改，关闭后会丢失。`
      : `有 ${dirtyTabs.length} 个标签页还没保存，关闭后会丢失。`
  if (isTauri) {
    return await askConfirm(question, {
      title: "墨笺",
      kind: "warning",
      okLabel: "关闭",
      cancelLabel: "取消"
    }).catch(() => false)
  }
  return window.confirm(question)
}

function detachTab(tab) {
  const index = tabs.indexOf(tab)
  if (index < 0) return -1
  tabs.splice(index, 1)
  if (tab.id === activeId) activeId = null
  const cached = tabViews.get(tab.id)
  if (cached) {
    cached.node.remove()
    tabViews.delete(tab.id)
  }
  return index
}

function openBlankTab() {
  activeId = null
  const tab = makeTab({ text: "", name: "未命名.md", path: null })
  tabs.push(tab)
  activateTab(tab.id)
  return tab
}

/** 有没有可用的活动标签页，没有就挑一个（实在没有就开空白页） */
function ensureActive(prefer = 0) {
  if (!tabs.length) return openBlankTab()
  if (activeId && activeTab()) return activeTab()
  activeId = null
  const tab = tabs[Math.min(Math.max(prefer, 0), tabs.length - 1)]
  activateTab(tab.id)
  return tab
}

async function closeTab(id) {
  const tab = tabs.find((t) => t.id === id)
  if (!tab) return

  if (!(await confirmCloseMany([tab]))) return

  // 确认框是异步的，回来时列表可能已经变了，重新取一次
  const index = tabs.indexOf(tab)
  if (index < 0) return

  detachTab(tab)
  // 关的是当前标签页（detachTab 已把 activeId 置空）就补位；关的是后台标签页就原地刷新
  if (!activeTab()) {
    ensureActive(index)
  } else {
    renderTabs()
  }

  saveSession()
  updateCounts()
  sidebar?.setActive(currentPath)
}

/**
 * 一次关掉一批标签页（右键菜单用）：脏页只问一次，
 * 关完让 fallback（右键点中的那页）或邻近的一页接位。
 */
async function closeTabs(victims, fallback = null) {
  if (!victims.length) return
  if (!(await confirmCloseMany(victims))) return

  // 确认框是异步的，回来时列表可能已经变了，重新对一遍
  const doomed = victims.filter((tab) => tabs.includes(tab))
  if (!doomed.length) return

  const at = tabs.findIndex((tab) => doomed.includes(tab))
  const lostActive = doomed.some((tab) => tab.id === activeId)

  for (const tab of doomed) detachTab(tab)

  if (lostActive) {
    // 被点中的那页通常要留着：它接位最符合直觉
    if (fallback && tabs.includes(fallback)) activateTab(fallback.id)
    else ensureActive(at)
  } else {
    renderTabs()
  }

  saveSession()
  updateCounts()
  sidebar?.setActive(currentPath)
}

function cycleTab(step) {
  if (tabs.length < 2) return
  const index = tabs.findIndex((t) => t.id === activeId)
  if (index < 0) return
  activateTab(tabs[(index + step + tabs.length) % tabs.length].id)
}

/**
 * 把一份文本装进标签页（打开文件、新建都走这里）：
 * 同一个路径已经开着就直接切过去，绝不再开第二个
 */
function showDocument(text, name, path = null) {
  if (path) {
    const opened = tabs.find((t) => t.path === path)
    if (opened) {
      activateTab(opened.id)
      return opened
    }
  }

  const name_ = name || "未命名.md"

  // 空白页（含欢迎页）直接顶替，免得每打开一篇就多留一个空标签
  const pristine = isPristine(activeTab()) ? activeTab() : null
  if (pristine) {
    pristine.state = view.createState(text)
    pristine.name = name_
    pristine.path = path
    pristine.dirty = false
    pristine.scrollTop = 0
    activeId = null
    activateTab(pristine.id)
    return pristine
  }

  const tab = makeTab({ text, name: name_, path })
  // 新标签插在当前标签右边，和浏览器一致
  const index = tabs.findIndex((t) => t.id === activeId)
  tabs.splice(index >= 0 ? index + 1 : tabs.length, 0, tab)
  activateTab(tab.id)
  return tab
}

async function reportError(err, title) {
  const text = String(err)
  if (isTauri) {
    await showMessage(text, { title, kind: "error" }).catch(() => {})
  } else {
    window.alert(`${title}\n\n${text}`)
  }
}

// ---------- 文件夹 / 工作区 ----------

function applyFolder(root, nodes) {
  // 排序只在这里做一次，firstFile / 侧边栏 / 浏览器兜底搜索看到的是同一个顺序
  currentTree = sortTree(nodes || [])
  fileCache.clear()
  treeSignature = null
  sidebar?.setTree(root, currentTree)
  // 主动打开文件夹时总是把面板亮出来，别让人以为没打开
  setSidebarVisible(true)
  if (currentPath) sidebar?.setActive(currentPath)
  gitPanel?.touch()
}

/**
 * 整批换掉标签栏（切工作区用）。
 * 旧标签的 DOM 不在这里删——renderTabs() 会把没见过的缓存节点清掉。
 * tabSeq 也不能归零，否则新标签会撞上旧 id，复用错节点。
 */
function replaceAllTabs(docs, activeIndex) {
  tabs.length = 0
  activeId = null

  const list = docs?.length ? docs : [{ text: WELCOME, name: "未命名.md", path: null, dirty: false }]
  for (const doc of list) {
    tabs.push(makeTab({ text: doc.text, name: doc.name, path: doc.path, dirty: doc.dirty }))
  }

  const index = Math.min(Math.max(activeIndex | 0, 0), tabs.length - 1)
  const tab = tabs[index]

  activeId = tab.id
  view.setState(tab.state)
  fileName = tab.name
  currentPath = tab.path
  dirty = tab.dirty
  document.title = titleOf()
  paintFileName()
  if (isTauri) getCurrentWindow().setTitle(titleOf()).catch(() => {})

  renderTabs()
  updateCounts()
  sidebar?.setActive(currentPath)
  view.focus()
}

/**
 * 切到另一个工作区：存旧会话 → 换活动区 → 读新目录 → 换回它的标签页。
 * 没保存的内容留在旧工作区的会话里，切回去还在，所以不用弹确认框。
 */
async function switchWorkspace(path, { openFirst = true } = {}) {
  path = path || null
  if (path === activeWorkspace && sidebar?.root === path) {
    workspaceMenu?.close()
    return
  }

  // 1. 把当前标签栏写进旧工作区的会话
  stashActive()
  saveSession()

  // 2. 换活动区（新目录顺手记进列表）
  const previous = activeWorkspace
  activeWorkspace = path
  if (path && !workspaces.some((item) => item.path === path)) {
    workspaces = [...workspaces, { path }]
  }
  saveWorkspaceStore()
  paintWorkspaceName()

  // 3. 关掉工作区
  if (!path) {
    currentTree = []
    treeSignature = null
    fileCache.clear()
    sidebar?.close()
    replaceAllTabs([{ text: WELCOME, name: "未命名.md", path: null, dirty: false }], 0)
    gitPanel?.touch()
    return
  }

  // 4. 读目录；读不出来就退回上一个工作区，别把界面留在半截状态
  let nodes = []
  if (isTauri) {
    try {
      nodes = await invoke("list_markdown_tree", { root: path })
    } catch (err) {
      await reportError(err, "打开工作区失败")
      activeWorkspace = previous
      saveWorkspaceStore()
      paintWorkspaceName()
      return
    }
  }

  // 5. 切标签页：有会话就用会话，没有就打开这个目录里的第一篇
  const saved = isTauri ? readSession(sessionKeyFor(path)) : null
  const restored = saved ? await docsFromSession(saved) : null

  if (restored?.docs.length) {
    replaceAllTabs(restored.docs, restored.active)
  } else {
    const tree = sortTree(nodes || [])
    const first = openFirst === false ? null : firstFile(tree)
    replaceAllTabs(
      [{ text: first ? "" : WELCOME, name: first ? first.name : "未命名.md", path: null, dirty: false }],
      0
    )
    applyFolder(path, tree)
    if (first) await openFromTree(first)
    saveSession()
    return
  }

  // 6. 侧边栏跟上
  applyFolder(path, sortTree(nodes || []))
  if (currentPath) sidebar?.setActive(currentPath)
  saveSession()
}

/** 从列表里移除一个工作区（只删记录，文件夹和里面的文件一根汗毛都不动） */
async function removeWorkspace(path) {
  workspaces = workspaces.filter((item) => item.path !== path)
  if (activeWorkspace === path) {
    saveWorkspaceStore()
    await switchWorkspace(null)
  }
  saveWorkspaceStore()
  workspaceMenu?.refresh(workspaceModels())
  paintWorkspaceName()
}

/** 浏览器端：把 webkitdirectory 拿到的 FileList 拼成树 */
function buildTreeFromFiles(files) {
  const root = { children: [] }

  for (const file of files) {
    const parts = file.webkitRelativePath.split("/")
    let node = root

    for (let i = 1; i < parts.length - 1; i++) {
      const name = parts[i]
      let dir = node.children.find((c) => c.isDir && c.name === name)
      if (!dir) {
        dir = { name, path: parts.slice(0, i + 1).join("/"), isDir: true, children: [] }
        node.children.push(dir)
      }
      node = dir
    }

    const name = parts[parts.length - 1]
    if (!/\.(md|markdown|mdown|txt)$/i.test(name)) continue
    node.children.push({ name, path: file.webkitRelativePath, isDir: false, file, children: [] })
  }

  // 排序交给 applyFolder → sortTree，这里不再自己排一遍
  return root.children
}

async function openFolder() {
  if (isTauri) {
    try {
      const root = await openDialog({
        directory: true,
        multiple: false,
        title: "打开工作区（选一个文件夹）"
      })
      if (!root || Array.isArray(root)) return
      await switchWorkspace(root)
    } catch (err) {
      await reportError(err, "打开工作区失败")
    }
    return
  }

  const input = document.createElement("input")
  input.type = "file"
  input.webkitdirectory = true
  input.multiple = true
  input.addEventListener("change", () => {
    const files = [...(input.files || [])]
    if (!files.length) return
    const rootName = files[0].webkitRelativePath.split("/")[0]
    applyFolder(rootName, buildTreeFromFiles(files))
  })
  input.click()
}

/** 找树里第一个文件（命令行带文件夹时自动打开一篇，免得编辑区空着） */
function firstFile(nodes) {
  for (const node of nodes || []) {
    if (!node.isDir) return node
    const found = firstFile(node.children)
    if (found) return found
  }
  return null
}

async function openFromTree(node) {
  try {
    // 已经开着的文件只是切标签页，不用再读盘，更不会丢当前文档
    const opened = tabs.find((t) => t.path === node.path)
    if (opened) {
      activateTab(opened.id)
      return
    }
    const text = node.file ? await node.file.text() : await invoke("read_text_file", { path: node.path })
    showDocument(cleanBom(text), node.name, node.path)
  } catch (err) {
    await reportError(err, "打开失败")
  }
}

// ---------- 新建文件 / 文件夹 ----------

/** 重新扫描当前文件夹，保留折叠状态 */
async function refreshTree() {
  const root = sidebar?.root
  if (!isTauri || !root || sidebar.hasPending()) return
  const nodes = await invoke("list_markdown_tree", { root })
  currentTree = nodes
  sidebar.updateTree(nodes)
  treeSignature = await invoke("tree_signature", { root }).catch(() => null)
  gitPanel?.touch()
}

/**
 * 外部（访达 / 资源管理器 / git 拉取）改动了文件后同步文件树。
 * 先问一个很便宜的目录指纹，只有变了才真正重扫；正在行内输入名字时跳过，
 * 免得把用户打到一半的字冲掉。
 */
async function syncTreeIfChanged() {
  const root = sidebar?.root
  if (!isTauri || !root || treeSyncing || sidebar.hasPending()) return
  treeSyncing = true
  try {
    const signature = await invoke("tree_signature", { root })
    if (signature === treeSignature) return
    await refreshTree()
  } catch {
    /* 检测失败静默跳过，别为此弹窗打扰 */
  } finally {
    treeSyncing = false
  }
}

async function createEntry({ dir, kind, name }) {
  if (!isTauri) {
    await reportError("浏览器里没有文件系统权限，新建请用桌面版（npm run desktop）。", "浏览器不支持")
    return
  }

  try {
    const path = await invoke(kind === "dir" ? "create_folder" : "create_file", { dir, name })
    await refreshTree()
    // 新建的空文件开在新标签页里，原来的文档还在
    if (kind === "file") showDocument("", basename(path), path)
  } catch (err) {
    await reportError(err, kind === "dir" ? "新建文件夹失败" : "新建文件失败")
  }
}

async function renameEntry({ path, name }) {
  if (!isTauri) return
  try {
    const newPath = await invoke("rename_entry", { path, name })

    // 改的可能是某个开着的文档，也可能是它所在的文件夹：所有相关标签页都要跟着换路径，
    // 否则再点一次文件树会在旧路径上开出一个"幽灵标签"
    for (const tab of tabs) {
      if (!tab.path) continue
      if (tab.path === path) {
        tab.path = newPath
        tab.name = basename(newPath)
        if (tab.id === activeId) {
          fileName = tab.name
          currentPath = newPath
          document.title = titleOf()
          paintFileName()
        }
      } else if (tab.path.startsWith(path + "/")) {
        tab.path = newPath + tab.path.slice(path.length)
      }
    }

    await refreshTree()
    renderTabs()
    sidebar?.setActive(currentPath)
    saveSession()
  } catch (err) {
    await reportError(err, "重命名失败")
  }
}

async function deleteEntry(target) {
  if (!isTauri) return

  // 删的可能是某个开着的文档，或它所在的文件夹
  const doomed = tabs.filter(
    (t) => t.path && (t.path === target.path || t.path.startsWith(target.path + "/"))
  )
  const note = doomed.length ? `\n（有 ${doomed.length} 个标签页指向它，会一起关掉）` : ""

  const ok = await askConfirm(`要把「${target.name}」移到废纸篓吗？${note}`, {
    title: "墨笺",
    kind: "warning",
    okLabel: "移到废纸篓",
    cancelLabel: "取消"
  }).catch(() => false)
  if (!ok) return

  try {
    await invoke("delete_entry", { path: target.path })
    await refreshTree()

    // 别让标签页继续指着一个已经不存在的文件
    let fallback = 0
    for (const tab of doomed) {
      const at = detachTab(tab)
      if (at >= 0) fallback = at
    }
    if (doomed.length) {
      ensureActive(fallback)
      saveSession()
      updateCounts()
    }
  } catch (err) {
    await reportError(err, "删除失败")
  }
}

async function revealEntry({ path }) {
  if (!isTauri) return
  try {
    await invoke("reveal_in_os", { path })
  } catch (err) {
    await reportError(err, "打开失败")
  }
}

// ---------- 打开 ----------

async function openFile() {
  if (isTauri) {
    try {
      // 一次可以选多个文件，各自开一个标签页
      const picked = await openDialog({
        multiple: true,
        directory: false,
        title: "打开 Markdown 文件",
        filters: [{ name: "Markdown", extensions: ["md", "markdown", "txt"] }]
      })
      if (!picked) return
      const paths = Array.isArray(picked) ? picked : [picked]

      let first = null
      for (const path of paths) {
        const opened = tabs.find((t) => t.path === path)
        if (opened) {
          first = first || opened
          continue
        }
        const contents = await invoke("read_text_file", { path })
        const tab = showDocument(cleanBom(contents), basename(path), path)
        first = first || tab
      }
      // 一次开了多个就停在第一个上（后面的都开在它右边）
      if (first) activateTab(first.id)
    } catch (err) {
      await showMessage(String(err), { title: "打开失败", kind: "error" })
    }
    return
  }

  const input = document.createElement("input")
  input.type = "file"
  input.accept = ".md,.markdown,.txt,text/markdown,text/plain"
  input.multiple = true
  input.addEventListener("change", () => {
    for (const file of [...(input.files || [])]) {
      const reader = new FileReader()
      reader.onload = () => {
        showDocument(cleanBom(String(reader.result ?? "")), file.name, null)
      }
      reader.readAsText(file, "utf-8")
    }
  })
  input.click()
}

// ---------- 保存 ----------

async function saveFile() {
  const text = view.state.doc.toString()

  if (isTauri) {
    if (!currentPath) return saveFileAs()
    try {
      await invoke("write_text_file", { path: currentPath, contents: text })
      setDirty(false)
      saveSession()
      gitPanel?.touch()
    } catch (err) {
      await showMessage(String(err), { title: "保存失败", kind: "error" })
    }
    return
  }

  const blob = new Blob([text], { type: "text/markdown;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = fileName || "未命名.md"
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  setDirty(false)
  saveSession()
}

async function saveFileAs() {
  const text = view.state.doc.toString()

  if (!isTauri) {
    // 浏览器里没有「另存为」，退化成下载
    return saveFile()
  }

  try {
    const path = await saveDialog({
      title: "另存为",
      defaultPath: currentPath || fileName,
      filters: [{ name: "Markdown", extensions: ["md"] }]
    })
    if (!path) return
    await invoke("write_text_file", { path, contents: text })

    // 另存成的路径要是已经被别的标签页占着，那个标签页就该让位，
    // 否则同一份文件会同时挂在两个标签上
    const other = tabs.find((t) => t.path === path && t.id !== activeId)
    if (other) detachTab(other)

    setFileName(basename(path), path)
    setDirty(false)
    saveSession()
    gitPanel?.touch()
  } catch (err) {
    await showMessage(String(err), { title: "保存失败", kind: "error" })
  }
}

/**
 * 同步前把所有脏标签页写回磁盘。
 * 不做这一步的话，提交上去的是磁盘上的旧内容，用户会以为改动丢在远端了。
 * 没保存过路径的新文档跳过——它们本来就不在文件夹里。
 */
async function saveAllDirty() {
  if (!isTauri) return 0
  let failed = 0

  for (const tab of tabs) {
    if (!tab.path || !tabIsDirty(tab)) continue
    const text = tabText(tab)
    try {
      await invoke("write_text_file", { path: tab.path, contents: text })
      tab.dirty = false
      if (tab.id === activeId) setDirty(false)
    } catch {
      failed += 1
    }
  }

  saveSession()
  renderTabs()
  return failed
}

/**
 * 拉取之后磁盘上的内容可能变了。
 * 只重读"没有本地改动"的标签页：脏的那些一旦覆盖就是真丢东西，
 * 留给用户自己决定（面板里会显示它们还没提交）。
 */
async function reloadCleanTabs() {
  if (!isTauri) return

  for (const tab of tabs) {
    if (!tab.path || tabIsDirty(tab)) continue

    let text
    try {
      text = cleanBom(await invoke("read_text_file", { path: tab.path }))
    } catch {
      continue // 文件被删了 / 改不了，保持原样
    }

    const shown = tabText(tab)
    if (text === shown) continue

    const change = { changes: { from: 0, to: shown.length, insert: text } }
    if (tab.id === activeId) {
      view.dispatch(change)
    } else {
      tab.state = tab.state.update(change).state
    }
  }

  updateCounts()
  saveSession()
}

function newDocument() {
  // 当前就是个没用过的空白页的话，别再开一个
  if (isPristine(activeTab())) {
    view.focus()
    return
  }
  openBlankTab()
}

// ---------- 图片 ----------

const imageCache = new Map()
const MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml"
}

function dirname(path) {
  return path.replace(/[\\/][^\\/]*$/, "")
}

function stampName(ext) {
  const d = new Date()
  const p = (n) => String(n).padStart(2, "0")
  return [
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`,
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  ].join("-") + `.${ext}`
}

function extOf(file) {
  const map = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/svg+xml": "svg"
  }
  return map[file.type] || "png"
}

function toBase64(bytes) {
  let binary = ""
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/** 渲染 Markdown 里的图片：相对路径 -> data URL（不开 asset 协议，省掉一堆作用域配置） */
setImageResolver(async (src) => {
  if (/^(https?:|data:|blob:)/i.test(src)) return src
  if (!isTauri || !currentPath) return src

  const abs = src.startsWith("/") ? src : `${dirname(currentPath)}/${src}`
  const cached = imageCache.get(abs)
  if (cached) return cached

  const base64 = await invoke("read_binary_base64", { path: abs })
  const ext = (abs.split(".").pop() || "").toLowerCase()
  const url = `data:${MIME[ext] || "image/png"};base64,${base64}`
  imageCache.set(abs, url)
  return url
})

function insertImage(markdown) {
  const selection = view.state.selection.main
  const line = view.state.doc.lineAt(selection.head)
  const before = line.text.slice(0, selection.head - line.from)
  const text = (before.trim().length > 0 ? "\n\n" : "") + markdown + "\n"
  view.dispatch({
    changes: { from: selection.from, to: selection.to, insert: text },
    selection: { anchor: selection.from + text.length }
  })
  view.focus()
}

/** 格式栏里的「图片」：用隐藏的 file input 唤起系统选择器，
    拿到的还是 File 对象，直接复用粘贴图片那条通路 */
function pickImageFile() {
  const input = document.createElement("input")
  input.type = "file"
  input.accept = "image/*"
  input.addEventListener("change", () => {
    const file = input.files && input.files[0]
    if (file) handleImageFile(file)
  })
  input.click()
}

async function handleImageFile(file) {  const bytes = new Uint8Array(await file.arrayBuffer())
  const name = stampName(extOf(file))

  // 浏览器没有文件系统，直接内联成 data URL
  if (!isTauri) {
    insertImage(`![](${`data:${file.type || "image/png"};base64,${toBase64(bytes)}`})`)
    return
  }

  if (!currentPath) {
    await showMessage("先保存一下文档，图片会存到文档同级的 assets 目录里。", {
      title: "还不能粘贴图片",
      kind: "warning"
    }).catch(() => {})
    return
  }

  try {
    const dir = `${dirname(currentPath)}/assets`
    await invoke("save_image", { dir, filename: name, dataBase64: toBase64(bytes) })
    insertImage(`![](assets/${name})`)
  } catch (err) {
    await reportError(err, "保存图片失败")
  }
}

/** Ctrl / ⌘ + 点击超链接：交给系统默认浏览器 */
async function openLink(url) {
  if (isTauri) {
    try {
      await invoke("open_url", { url })
    } catch (err) {
      await reportError(err, "打开链接失败")
    }
  } else {
    window.open(url, "_blank", "noopener")
  }
}

// ---------- 启动 ----------

/**
 * 把一份会话还原成"待建的标签页"：读盘、跳过读不到的、恢复没保存的草稿。
 * 启动和切换工作区都走这里。
 */
async function docsFromSession(saved) {
  const docs = []
  let active = 0

  for (const item of saved.tabs.slice(0, TAB_LIMIT)) {
    const path = typeof item.path === "string" ? item.path : null
    let text = ""

    if (path) {
      try {
        text = cleanBom(await invoke("read_text_file", { path }))
      } catch {
        continue
      }
    }

    // 会话里连正文一起存了 = 上次没保存，用存下来的，别让磁盘上的旧内容盖掉它
    const restored = item.dirty && typeof item.text === "string"
    if (restored) text = item.text

    docs.push({
      text,
      name: path ? basename(path) : item.name || "未命名.md",
      path,
      dirty: !!restored
    })
  }

  active = Math.min(Math.max(saved.active | 0, 0), Math.max(docs.length - 1, 0))
  return { docs, active }
}

/**
 * 恢复上次的标签栏：先读会话，再把每篇正文准备好，最后一次性建出来。
 * 读盘失败的（文件被删 / 移动了）安静跳过，别为了一篇打不开的文件挡住启动。
 */
async function loadBootTabs() {
  const saved = isTauri ? readSession() : null
  if (saved) {
    const restored = await docsFromSession(saved)
    if (restored.docs.length) return restored
  }

  // 第一次启动（或会话坏了）：先看老版本留下的草稿，再不行就给张欢迎页
  const legacy = isTauri ? readLegacyDraft() : null
  return {
    docs: [
      legacy
        ? { text: legacy.text, name: legacy.name, path: null, dirty: true }
        : { text: WELCOME, name: "未命名.md", path: null, dirty: false }
    ],
    active: 0
  }
}

const boot = await loadBootTabs()
const bootDoc = boot.docs[boot.active] || { text: "", name: "未命名.md", path: null, dirty: false }

const view = createEditor({
  parent: el.editor,
  doc: bootDoc.text,
  onImageFile: handleImageFile,
  onOpenLink: openLink,
  onChange: () => {
    if (!dirty) setDirty(true)
    scheduleDraft()
    updateCounts()
  }
})

// 会话里的标签页全部建出来；活动那篇直接复用编辑器里已经装好的 state
boot.docs.forEach((doc, index) => {
  if (index === boot.active) {
    tabs.push({
      id: ++tabSeq,
      name: bootDoc.name,
      path: bootDoc.path,
      dirty: bootDoc.dirty,
      state: view.state,
      scrollTop: 0
    })
  } else {
    tabs.push(makeTab({ text: doc.text, name: doc.name, path: doc.path, dirty: doc.dirty }))
  }
})

activeId = tabs[boot.active]?.id ?? null
fileName = bootDoc.name
currentPath = bootDoc.path
dirty = bootDoc.dirty
document.title = titleOf()
paintFileName()
if (isTauri) getCurrentWindow().setTitle(titleOf()).catch(() => {})
renderTabs()
updateCounts()
saveSession()
view.focus()

// 老草稿已经搬进新会话了，清掉免得下次又被读一遍
try {
  localStorage.removeItem(LEGACY_DRAFT_KEY)
} catch {
  /* 忽略 */
}

sidebar = createSidebar({
  mount: el.sidebar,
  // 手机上点完文件就把抽屉收起来，别挡着正文
  onOpen: async (node) => {
    await openFromTree(node)
    if (isMobile()) setDrawer(false)
  },
  onCreate: createEntry,
  onRename: renameEntry,
  onDelete: deleteEntry,
  onReveal: revealEntry,
  onRefresh: refreshTree,
  native: isTauri,
  onVisibilityChange: () => syncSidebarButton(),
  // 标题就是工作区入口，点一下换一个区
  onTitleClick: (anchorEl) => openWorkspaceMenu(anchorEl),
  onClose: () => {
    // 手机上的 × 只是收起抽屉；桌面上这个 × 关的是整个工作区
    if (isMobile()) {
      setDrawer(false)
      return
    }
    switchWorkspace(null)
  }
})

// 外部改动感知：切回窗口立刻查一次，窗口一直开着时低频轮询。
// 指纹命令本身很轻，而且只在真的变化时才会重扫并重建树。
if (isTauri) {
  window.addEventListener("focus", () => syncTreeIfChanged())
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) syncTreeIfChanged()
  })
  window.setInterval(() => {
    if (document.hidden || !document.hasFocus()) return
    syncTreeIfChanged()
  }, 2500)
}

// 同步面板：状态栏右下角那个按钮
gitPanel = createGitPanel({
  mount: document.body,
  button: $("btn-git"),
  getRoot: () => sidebar?.root || null,
  // 先存盘再同步，否则提交的是旧内容
  beforeSync: saveAllDirty,
  // 拉下来可能有新文件和新正文，文件树和标签页都要跟着走
  onChange: async () => {
    try {
      await refreshTree()
    } catch {
      /* 拉取后扫描失败不影响同步结果 */
    }
    await reloadCleanTabs()
  },
  // 新电脑上克隆完直接把那个文件夹打开
  onCloned: async (path) => {
    try {
      const nodes = await invoke("list_markdown_tree", { root: path })
      applyFolder(path, nodes)
      if (isPristine(activeTab())) {
        const first = firstFile(nodes)
        if (first) await openFromTree(first)
      }
    } catch (err) {
      await reportError(err, "打开克隆下来的文件夹失败")
    }
  }
})

// ---------- 工作区切换菜单 ----------

workspaceMenu = createWorkspaceMenu({
  mount: document.body,
  anchor: $("btn-workspace"),
  onPick: (path) => switchWorkspace(path),
  onOpen: () => openFolder(),
  onRemove: (path) => removeWorkspace(path)
})

$("btn-workspace").addEventListener("click", () => openWorkspaceMenu($("btn-workspace")))

// ---------- 文件树显隐（状态栏左下角 / 窄屏抽屉）----------

const SIDEBAR_KEY = "mojian:sidebar"
const btnSidebar = $("btn-sidebar")
const btnDrawer = $("btn-drawer")

/** 手机上的抽屉开合。桌面端这套不生效（侧栏是常驻的） */
function setDrawer(open) {
  const on = !!open && !!sidebar?.root
  // 关键：侧栏可能因为"上次在桌面隐藏过文件树"或者启动时直接恢复工作区而处于
  // hidden（display:none）。这时候只切 class 是滑不出来的，屏幕上只剩一层遮罩。
  if (on) sidebar.setVisible(true)
  el.body.classList.toggle("is-drawer-open", on)
  el.scrim.hidden = !on
  btnDrawer.setAttribute("aria-expanded", on ? "true" : "false")
  syncSidebarButton()
}

function drawerOpen() {
  return el.body.classList.contains("is-drawer-open")
}

function syncSidebarButton() {
  const hasFolder = !!sidebar?.root
  btnDrawer.hidden = !hasFolder
  // 手机上的入口是顶栏那三条杠，状态栏这个按钮没位置放
  btnSidebar.hidden = !hasFolder || isMobile()
  if (!hasFolder) return

  const shown = isMobile() ? drawerOpen() : !el.sidebar.hidden
  btnSidebar.classList.toggle("is-on", shown)
  btnSidebar.title = shown ? "隐藏文件树" : "显示文件树"
  btnSidebar.setAttribute("aria-pressed", shown ? "true" : "false")
}

function setSidebarVisible(visible, remember = true) {
  // 窄屏上"显示文件树"= 拉开抽屉；侧栏本身始终渲染，靠 transform 滑进来
  if (isMobile()) {
    if (visible && sidebar?.root) sidebar.setVisible(true)
    setDrawer(visible)
    return
  }

  sidebar?.setVisible(visible)
  if (remember) {
    try {
      localStorage.setItem(SIDEBAR_KEY, visible ? "0" : "1")
    } catch {
      /* 忽略 */
    }
  }
  syncSidebarButton()
}

// 上次是不是把文件树收起来了。窄屏上侧栏始终渲染，显隐交给抽屉的 transform 管，
// 否则会出现"点了三条杠只看到遮罩、面板打不开"
sidebar.setVisible(isMobile() ? true : localStorage.getItem(SIDEBAR_KEY) !== "1")
syncSidebarButton()
btnSidebar.addEventListener("click", () => setSidebarVisible(el.sidebar.hidden))
btnDrawer.addEventListener("click", () => setDrawer(!drawerOpen()))
el.scrim.addEventListener("click", () => setDrawer(false))

// 跨过断点时把两套状态各自复位，别让抽屉的样式漏到桌面上
drawerQuery.addEventListener("change", () => {
  sidebar?.setRowHeight(isMobile() ? 44 : 26)
  el.body.classList.remove("is-drawer-open")
  el.scrim.hidden = true
  if (!isMobile()) sidebar?.setVisible(localStorage.getItem(SIDEBAR_KEY) !== "1")
  syncSidebarButton()
})

sidebar.setRowHeight?.(isMobile() ? 44 : 26)

// ---------- 搜索 ----------

async function runQuery(q) {
  if (isTauri) {
    const root = sidebar?.root
    if (!root) return []
    return invoke("search_in_folder", { root, query: q, limit: 80 })
  }

  // 浏览器兜底：在内存里的文件树上搜
  const needle = q.toLowerCase()
  const rootPath = sidebar?.root
  const files = []
  const folders = []
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (node.isDir) {
        folders.push(node)
        walk(node.children)
      } else if (node.file) files.push(node)
    }
  }
  walk(currentTree)
  if (!files.length && !folders.length) return []

  const relOf = (path) => {
    if (!rootPath || !path.startsWith(rootPath)) return path
    return path.slice(rootPath.length).replace(/^[\\/]/, "")
  }

  const hits = []

  // 文件夹名先来，和后端一个顺序
  for (const node of folders) {
    if (hits.length >= 6) break
    if (node.name.toLowerCase().includes(needle)) {
      hits.push({
        path: node.path,
        rel: relOf(node.path),
        name: node.name,
        line: 0,
        text: relOf(node.path),
        kind: "dir",
        node
      })
    }
  }

  for (const node of files) {
    if (hits.length >= 80) break
    if (node.path.toLowerCase().includes(needle)) {
      hits.push({
        path: node.path,
        rel: relOf(node.path),
        name: node.name,
        line: 0,
        text: relOf(node.path),
        kind: "name",
        node
      })
    }
  }

  for (const node of files.slice(0, 300)) {
    if (hits.length >= 80) break
    let text = fileCache.get(node.path)
    if (text === undefined) {
      text = await node.file.text()
      fileCache.set(node.path, text)
    }
    const lines = text.split("\n")
    for (let i = 0; i < lines.length && hits.length < 80; i++) {
      if (lines[i].toLowerCase().includes(needle)) {
        hits.push({
          path: node.path,
          rel: relOf(node.path),
          name: node.name,
          line: i + 1,
          text: lines[i].trim().slice(0, 160),
          kind: "content",
          node
        })
      }
    }
  }

  return hits
}

function jumpTo(hit, query) {
  if (!hit.line) return
  const doc = view.state.doc
  const line = doc.line(Math.min(Math.max(1, hit.line), doc.lines))
  const index = query ? line.text.toLowerCase().indexOf(query.toLowerCase()) : -1
  const from = line.from + (index >= 0 ? index : 0)
  view.dispatch({
    selection: { anchor: from, head: index >= 0 ? from + query.length : from },
    effects: EditorView.scrollIntoView(line.from, { y: "center" })
  })
}

async function openHit(hit, query) {
  searchUI.close()

  // 文件夹命中：不打开文件，在侧栏里展开并滚过去
  if (hit.kind === "dir") {
    if (isMobile()) setDrawer(true)
    if (sidebar.revealPath?.(hit.path)) return
    // 树里没有了（刚被改名 / 删掉），别静悄悄地什么也不做
    await reportError(`没找到文件夹「${hit.name}」，可能刚被改名或删掉了。`, "定位失败")
    return
  }

  if (hit.path !== currentPath) {
    try {
      const opened = tabs.find((t) => t.path === hit.path)
      if (opened) {
        activateTab(opened.id)
      } else {
        const text = hit.node?.file
          ? await hit.node.file.text()
          : await invoke("read_text_file", { path: hit.path })
        showDocument(cleanBom(text), hit.name, hit.path)
      }
    } catch (err) {
      await reportError(err, "打开失败")
      return
    }
  }

  // activateTab 里的 setState 会重建视图，跳转要等它完成后再做
  requestAnimationFrame(() => {
    jumpTo(hit, query)
    view.focus()
  })
}

const searchUI = createSearch({
  mount: $("search-overlay"),
  runQuery,
  onOpen: openHit,
  onClose: () => view.focus()
})

// ---------- 格式快捷栏（窄屏才有：手机上没有 ⌘B 可按）----------

const formatBar = createFormatBar({
  el: $("formatbar"),
  getView: () => view,
  onPickImage: pickImageFile
})
formatBar.setVisible(isMobile())
drawerQuery.addEventListener("change", () => formatBar.setVisible(isMobile()))

// ---------- 工作区：恢复上次那个 ----------

paintWorkspaceName()

if (isTauri) {
  if (activeWorkspace) {
    invoke("list_markdown_tree", { root: activeWorkspace })
      .then((nodes) => {
        sidebar?.setTree(activeWorkspace, nodes)
        if (currentPath) sidebar?.setActive(currentPath)
        gitPanel?.touch()
      })
      .catch(async () => {
        // 文件夹被移走 / 硬盘没挂上：告诉用户一声，别让界面停在空树上
        await reportError(
          `工作区「${basename(activeWorkspace)}」的文件夹打不开了：\n${activeWorkspace}\n\n可能是移动了、改名了，或者外接硬盘没插。已经从列表里移除。`,
          "工作区打不开"
        )
        workspaces = workspaces.filter((item) => item.path !== activeWorkspace)
        await switchWorkspace(null)
      })
  }

  // 命令行带了文件夹参数就优先用它：open -a Mojian.app --args ~/笔记
  // 注意不能放进上面的 if：第一次打开（还没有工作区）时也得认这个参数
  invoke("initial_folder")
    .then(async (folder) => {
      if (!folder || folder === activeWorkspace) return
      await switchWorkspace(folder)
    })
    .catch(() => {})
}

$("btn-open").addEventListener("click", openFile)
$("btn-save").addEventListener("click", saveFile)
$("btn-newtab").addEventListener("click", newDocument)

// ---------- 说明 ----------

const helpUI = createHelp({ mount: $("help-overlay") })
$("btn-help").addEventListener("click", () => helpUI.toggle())

// ---------- 正文字号 ----------

const FONT_KEY = "mojian:font"
const FONT_MIN = 12
const FONT_MAX = 26

const zoomBtn = $("btn-zoom")
const zoomPop = $("zoom-pop")
const zoomValue = $("zoom-value")
const zoomMinus = $("zoom-minus")
const zoomPlus = $("zoom-plus")
const zoomReset = $("zoom-reset")

/** 没手动调过就跟断点默认走：桌面 16，窄屏 17（见 style.css） */
function defaultFont() {
  return isMobile() ? 17 : 16
}

function savedFont() {
  const raw = Number(localStorage.getItem(FONT_KEY))
  return Number.isFinite(raw) && raw >= FONT_MIN && raw <= FONT_MAX ? Math.round(raw) : 0
}

function currentFont() {
  return savedFont() || defaultFont()
}

/** px 传 0 = 恢复默认（去掉行内变量，交回 CSS 的断点默认） */
function applyFont(px) {
  const root = document.documentElement
  if (px) {
    const clamped = Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(px)))
    root.style.setProperty("--editor-font", `${clamped}px`)
    try {
      localStorage.setItem(FONT_KEY, String(clamped))
    } catch {
      /* 忽略 */
    }
  } else {
    root.style.removeProperty("--editor-font")
    try {
      localStorage.removeItem(FONT_KEY)
    } catch {
      /* 忽略 */
    }
  }
  paintZoom()
}

function paintZoom() {
  const px = currentFont()
  zoomValue.textContent = `${px}px`
  zoomMinus.disabled = px <= FONT_MIN
  zoomPlus.disabled = px >= FONT_MAX
  zoomReset.hidden = !savedFont()
}

function placeZoom() {
  const rect = zoomBtn.getBoundingClientRect()
  const width = zoomPop.offsetWidth || 178
  const height = zoomPop.offsetHeight || 118

  let left = rect.right - width
  left = Math.min(Math.max(8, left), window.innerWidth - width - 8)
  // 状态栏在最底下，弹层一律往上翻
  const top = Math.max(8, rect.top - height - 8)

  zoomPop.style.left = `${Math.round(left)}px`
  zoomPop.style.top = `${Math.round(top)}px`
}

function closeZoom() {
  if (zoomPop.hidden) return
  zoomPop.hidden = true
  zoomBtn.setAttribute("aria-expanded", "false")
}

function toggleZoom() {
  if (!zoomPop.hidden) {
    closeZoom()
    return
  }
  paintZoom()
  zoomPop.hidden = false
  zoomBtn.setAttribute("aria-expanded", "true")
  placeZoom()
  requestAnimationFrame(placeZoom)
}

zoomBtn.addEventListener("click", toggleZoom)
zoomMinus.addEventListener("click", () => applyFont(currentFont() - 1))
zoomPlus.addEventListener("click", () => applyFont(currentFont() + 1))
zoomReset.addEventListener("click", () => applyFont(0))

document.addEventListener("pointerdown", (event) => {
  if (zoomPop.hidden) return
  if (zoomPop.contains(event.target) || zoomBtn.contains(event.target)) return
  closeZoom()
})

document.addEventListener("keydown", (event) => {
  if (!zoomPop.hidden && event.key === "Escape") closeZoom()
})

// 跨断点时默认字号会变，标签上的数字要跟着更新
drawerQuery.addEventListener("change", () => paintZoom())

{
  const px = savedFont()
  if (px) document.documentElement.style.setProperty("--editor-font", `${px}px`)
  paintZoom()
}

// ---------- 主题 ----------

const THEME_KEY = "mojian:theme"
const themeBtn = $("btn-theme")

function applyTheme(mode) {
  const root = document.documentElement
  if (mode === "system") {
    root.removeAttribute("data-theme")
  } else {
    root.setAttribute("data-theme", mode)
  }
  themeBtn.textContent = mode === "system" ? "跟随" : mode === "light" ? "浅色" : "深色"
  try {
    localStorage.setItem(THEME_KEY, mode)
  } catch {
    /* 无痕模式忽略 */
  }
}

let themeMode = localStorage.getItem(THEME_KEY) || "system"
const forced = new URLSearchParams(location.search).get("theme")
if (forced === "dark" || forced === "light") themeMode = forced
applyTheme(themeMode)

themeBtn.addEventListener("click", () => {
  themeMode = themeMode === "system" ? "light" : themeMode === "light" ? "dark" : "system"
  applyTheme(themeMode)
})

// ---------- 源码模式 ----------

const SOURCE_KEY = "mojian:source"
const sourceBtn = $("btn-source")
const sourceLabel = $("source-label")
let sourceOn = false

function applySource(on) {
  sourceOn = on
  view.dispatch({ effects: setSourceMode.of(on) })

  // 从源码切回渲染时，如果光标还停在表格里，把它挪到表格末尾，
  // 否则会出现"在看不见的源码里打字"
  if (!on) {
    const range = tableRangeAt(view.state, view.state.selection.main.head)
    if (range) view.dispatch({ selection: { anchor: range.to } })
  }

  view.dom.classList.toggle("is-source", on)
  sourceLabel.textContent = on ? "渲染" : "源码"
  sourceBtn.classList.toggle("is-on", on)
  sourceBtn.title = on ? "回到渲染视图（⌘/）" : "查看 Markdown 源码（⌘/）"
  try {
    localStorage.setItem(SOURCE_KEY, on ? "1" : "0")
  } catch {
    /* 忽略 */
  }
}

applySource(localStorage.getItem(SOURCE_KEY) === "1")
sourceBtn.addEventListener("click", () => applySource(!sourceOn))

// ---------- 快捷键 ----------

document.addEventListener(
  "keydown",
  (event) => {
    // 说明弹窗打开时，别让背后的编辑器继续响应全局快捷键
    if (helpUI.isOpen) return

    const mod = event.metaKey || event.ctrlKey

    // 切标签页：⌃Tab / ⌃⇧Tab（不占用 ⌘ 组合，和浏览器一致）
    if (event.ctrlKey && !event.metaKey && event.key === "Tab") {
      event.preventDefault()
      cycleTab(event.shiftKey ? -1 : 1)
      return
    }
    // ⌘⇧[ / ⌘⇧] 也切标签页，macOS 上这是老习惯
    if (mod && event.shiftKey && (event.code === "BracketLeft" || event.code === "BracketRight")) {
      event.preventDefault()
      cycleTab(event.code === "BracketLeft" ? -1 : 1)
      return
    }

    if (!mod) return
    const key = event.key.toLowerCase()

    if (key === "f" && event.shiftKey) {
      event.preventDefault()
      // 已经开着就再按一次关掉
      searchUI.isOpen ? searchUI.close() : searchUI.open()
    } else if (key === "f") {
      // 文件内查找：面板开着就关掉，没开就交给编辑器自己的 keymap 打开
      if (searchPanelOpen(view.state)) {
        event.preventDefault()
        // 必须拦住冒泡，否则 CodeMirror 的 Mod-f 会在同一次按键里又把它打开
        event.stopPropagation()
        closeSearchPanel(view)
      }
    } else if (key === "s") {
      event.preventDefault()
      event.shiftKey ? saveFileAs() : saveFile()
    } else if (key === "?" || (key === "/" && event.shiftKey)) {
      // ⌘?（即 ⇧⌘/）——macOS 上「帮助」的老习惯
      event.preventDefault()
      helpUI.open()
    } else if (key === "/") {
      event.preventDefault()
      applySource(!sourceOn)
    } else if (key === "o") {
      // Windows 上没有原生菜单，⇧⌘O 得在这里接住，不然只有「打开文件」
      event.preventDefault()
      event.shiftKey ? openFolder() : openFile()
    } else if (key === "n" && !event.shiftKey) {
      event.preventDefault()
      newDocument()
    } else if (key === "t" && !event.shiftKey) {
      event.preventDefault()
      newDocument()
    } else if (key === "w" && !event.shiftKey) {
      event.preventDefault()
      if (activeId) closeTab(activeId)
    } else if (key === "q" && !event.shiftKey) {
      event.preventDefault()
      quitApp()
    }
  },
  { capture: true }
)

// ---------- 关闭保护 ----------

function dirtyCount() {
  let count = 0
  for (const tab of tabs) if (tabIsDirty(tab)) count++
  return count
}

async function confirmQuit() {
  const count = dirtyCount()
  if (!count) return true
  const question =
    count > 1
      ? `有 ${count} 个标签页还没保存，关掉就都丢了。`
      : `「${activeTab()?.name || fileName}」还没保存，关掉就丢了。`
  return await askConfirm(question, {
    title: "墨笺",
    kind: "warning",
    okLabel: "放弃修改",
    cancelLabel: "继续编辑"
  }).catch(() => false)
}

if (isTauri) {
  // 桌面端：拦住关闭，先问一句；确认后再真正销毁窗口
  getCurrentWindow()
    .onCloseRequested(async (event) => {
      if (!dirtyCount()) return
      event.preventDefault()
      if (await confirmQuit()) {
        for (const tab of tabs) tab.dirty = false
        dirty = false
        await getCurrentWindow().destroy()
      }
    })
    .catch(() => {})
} else {
  window.addEventListener("beforeunload", (event) => {
    if (!dirtyCount()) return
    event.preventDefault()
    event.returnValue = ""
  })
}

// ---------- 原生菜单事件 ----------

// 菜单栏平时是自动隐藏的（Rust 侧 auto_hide_menu_bar），但菜单还在：
// ⌘C / ⌘V / ⌘X / ⌘A 靠它的 selector 才能进 WebView；⌘W 等被菜单吃掉的键走事件回到这里
if (isTauri) {
  listen("mojian:menu", async (event) => {
    switch (event.payload) {
      case "new-tab":
        newDocument()
        break
      case "open":
        await openFile()
        break
      case "open-folder":
        await openFolder()
        break
      case "save":
        await saveFile()
        break
      case "save-as":
        await saveFileAs()
        break
      case "close-tab":
        if (activeId) await closeTab(activeId)
        break
      case "close-window":
        await quitApp()
        break
      default:
        break
    }
  }).catch(() => {})

  // macOS 切回应用时可能重置呈现选项，焦点回来就再藏一次
  getCurrentWindow()
    .onFocusChanged(({ payload: focused }) => {
      if (!focused) return
      invoke("hide_menu_bar").catch(() => {})
      // 切回来时顺手刷新一下同步状态：可能刚在终端推过、或者另一台电脑推过
      gitPanel?.touch()
    })
    .catch(() => {})
}

// ---------- 退出 ----------

// ⌘Q 现在归前端管：菜单里的「退出墨笺」不带快捷键，也是走这里先确认再关
async function quitApp() {
  if (isTauri) {
    if (await confirmQuit()) {
      for (const tab of tabs) tab.dirty = false
      dirty = false
      await getCurrentWindow().destroy()
    }
  } else {
    window.close()
  }
}

// 调试用
window.__mojian = {
  view,
  sidebar,
  search: searchUI,
  help: helpUI,
  isTauri,
  source: applySource,
  path: () => currentPath,
  tabs: () => tabs,
  active: () => activeId,
  activate: activateTab,
  close: closeTab
}









