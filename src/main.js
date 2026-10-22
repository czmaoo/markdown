import "./style.css"
import { createEditor } from "./editor.js"
import { createSidebar, sortTree } from "./sidebar.js"
import { createSearch } from "./search.js"
import { createHelp } from "./help.js"
import { setSourceMode, setImageResolver, tableRangeAt } from "./markdown.js"
import { WELCOME } from "./welcome.js"

import { invoke } from "@tauri-apps/api/core"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { open as openDialog, save as saveDialog, message as showMessage, confirm as askConfirm } from "@tauri-apps/plugin-dialog"
import { EditorView } from "@codemirror/view"
import { closeSearchPanel, searchPanelOpen } from "@codemirror/search"

const $ = (id) => document.getElementById(id)
const el = {
  filename: $("filename"),
  dirty: $("dirty"),
  counts: $("counts"),
  editor: $("editor"),
  sidebar: $("sidebar")
}

const DRAFT_KEY = "mojian:draft"
const FOLDER_KEY = "mojian:folder"
const SESSION_KEY = "mojian:session"
const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window

let fileName = "未命名.md"
let currentPath = null
let dirty = false
let draftTimer = 0
let sidebar = null
let currentTree = []
const fileCache = new Map()

// ---------- 草稿 ----------

function readDraft() {
  try {
    const raw = localStorage.getItem(DRAFT_KEY)
    if (!raw) return null
    const data = JSON.parse(raw)
    if (typeof data.text !== "string") return null
    return data
  } catch {
    return null
  }
}

function writeDraft(text) {
  try {
    localStorage.setItem(
      DRAFT_KEY,
      JSON.stringify({ text, name: fileName, path: currentPath, at: Date.now() })
    )
  } catch {
    /* 空间满了就算了，不影响编辑 */
  }
}

// ---------- 会话（上次开着哪个文件）----------

function readSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    if (!raw) return null
    const data = JSON.parse(raw)
    return data && typeof data.path === "string" ? data : null
  } catch {
    return null
  }
}

function rememberSession(path) {
  try {
    if (path) {
      localStorage.setItem(SESSION_KEY, JSON.stringify({ path, at: Date.now() }))
    } else {
      localStorage.removeItem(SESSION_KEY)
    }
  } catch {
    /* 忽略 */
  }
}

function scheduleDraft() {
  clearTimeout(draftTimer)
  draftTimer = setTimeout(() => writeDraft(view.state.doc.toString()), 500)
}

// ---------- 状态 ----------

function titleOf() {
  return `${dirty ? "• " : ""}${fileName} — 墨笺`
}

function setDirty(value) {
  dirty = value
  el.dirty.classList.toggle("on", dirty)
  document.title = titleOf()
  if (isTauri) {
    getCurrentWindow().setTitle(titleOf()).catch(() => {})
  }
}

function setFileName(name, path = currentPath) {
  fileName = name || "未命名.md"
  currentPath = path
  el.filename.textContent = fileName
  el.filename.title = path || ""
  document.title = titleOf()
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

/** 把一份文本装进编辑器（打开文件、新建都走这里） */
function applyDocument(text, name, path = null) {
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    selection: { anchor: 0 }
  })
  setFileName(name, path)
  setDirty(false)
  updateCounts()
  writeDraft(text)
  rememberSession(path)
  sidebar?.setActive(path)
  view.focus()
}

async function reportError(err, title) {
  const text = String(err)
  if (isTauri) {
    await showMessage(text, { title, kind: "error" }).catch(() => {})
  } else {
    window.alert(`${title}\n\n${text}`)
  }
}

/** 切换文档前确认，避免静默丢掉未保存的修改 */
async function askDiscard() {
  if (!dirty) return true
  const question = "当前文档有未保存的修改，切换后会丢失。要继续吗？"
  if (isTauri) {
    return await askConfirm(question, {
      title: "墨笺",
      kind: "warning",
      okLabel: "继续",
      cancelLabel: "取消"
    }).catch(() => false)
  }
  return window.confirm(question)
}

// ---------- 文件夹 ----------

function applyFolder(root, nodes) {
  // 排序只在这里做一次，firstFile / 侧边栏 / 浏览器兜底搜索看到的是同一个顺序
  currentTree = sortTree(nodes || [])
  fileCache.clear()
  sidebar?.setTree(root, currentTree)
  // 主动打开文件夹时总是把面板亮出来，别让人以为没打开
  setSidebarVisible(true)
  if (isTauri && root) {
    try {
      localStorage.setItem(FOLDER_KEY, root)
    } catch {
      /* 忽略 */
    }
  }
  if (currentPath) sidebar?.setActive(currentPath)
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
        title: "打开文件夹"
      })
      if (!root || Array.isArray(root)) return
      const nodes = await invoke("list_markdown_tree", { root })
      applyFolder(root, nodes)
    } catch (err) {
      await reportError(err, "打开文件夹失败")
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

async function openFromTree(node) {  if (!(await askDiscard())) return
  try {
    const text = node.file ? await node.file.text() : await invoke("read_text_file", { path: node.path })
    applyDocument(cleanBom(text), node.name, node.path)
  } catch (err) {
    await reportError(err, "打开失败")
  }
}

// ---------- 新建文件 / 文件夹 ----------

/** 重新扫描当前文件夹，保留折叠状态 */
async function refreshTree() {
  const root = sidebar?.root
  if (!isTauri || !root) return
  const nodes = await invoke("list_markdown_tree", { root })
  currentTree = nodes
  sidebar.updateTree(nodes)
}

async function createEntry({ dir, kind, name }) {
  if (!isTauri) {
    await reportError("浏览器里没有文件系统权限，新建请用桌面版（npm run desktop）。", "浏览器不支持")
    return
  }

  try {
    // 新建文件会切走当前文档，先确认没保存的修改（取消就干脆不建）
    if (kind === "file" && !(await askDiscard())) return

    const path = await invoke(kind === "dir" ? "create_folder" : "create_file", { dir, name })
    await refreshTree()
    if (kind === "file") applyDocument("", basename(path), path)
  } catch (err) {
    await reportError(err, kind === "dir" ? "新建文件夹失败" : "新建文件失败")
  }
}

async function renameEntry({ path, name }) {
  if (!isTauri) return
  try {
    const newPath = await invoke("rename_entry", { path, name })

    // 改的就是当前打开的文档：标题、会话路径都要跟着走
    if (currentPath === path) {
      setFileName(basename(newPath), newPath)
      rememberSession(newPath)
    }

    await refreshTree()
    if (currentPath === newPath) sidebar?.setActive(newPath)
  } catch (err) {
    await reportError(err, "重命名失败")
  }
}

async function deleteEntry(target) {
  if (!isTauri) return

  // 删的可能是当前文档，或当前文档所在的文件夹
  const inUse =
    currentPath && (currentPath === target.path || currentPath.startsWith(target.path + "/"))
  const note = inUse && dirty ? "当前文档还有没保存的修改，也会一起丢掉。" : ""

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
    // 别让编辑器继续指着一个已经不存在的文件
    if (inUse) newDocument()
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
      const path = await openDialog({
        multiple: false,
        directory: false,
        title: "打开 Markdown 文件",
        filters: [{ name: "Markdown", extensions: ["md", "markdown", "txt"] }]
      })
      if (!path || Array.isArray(path)) return
      const contents = await invoke("read_text_file", { path })
      applyDocument(cleanBom(contents), basename(path), path)
    } catch (err) {
      await showMessage(String(err), { title: "打开失败", kind: "error" })
    }
    return
  }

  const input = document.createElement("input")
  input.type = "file"
  input.accept = ".md,.markdown,.txt,text/markdown,text/plain"
  input.addEventListener("change", () => {
    const file = input.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      applyDocument(cleanBom(String(reader.result ?? "")), file.name, null)
    }
    reader.readAsText(file, "utf-8")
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
      writeDraft(text)
      rememberSession(currentPath)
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
  writeDraft(text)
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
    setFileName(basename(path), path)
    setDirty(false)
    writeDraft(text)
    rememberSession(path)
  } catch (err) {
    await showMessage(String(err), { title: "保存失败", kind: "error" })
  }
}

function newDocument() {
  applyDocument("", "未命名.md", null)
  setDirty(false)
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

async function handleImageFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer())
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

// ---------- 启动 ----------

// 上次打开的文件：先读回来再建编辑器，避免"先闪一下欢迎页"
const session = readSession()
let boot = { text: WELCOME, name: "未命名.md", path: null, dirty: false }

if (isTauri && session?.path) {
  try {
    const text = cleanBom(await invoke("read_text_file", { path: session.path }))
    boot = { text, name: basename(session.path), path: session.path, dirty: false }
  } catch {
    // 文件被删了或移动了，就安静地退回草稿 / 欢迎页
    rememberSession(null)
  }
}

// 草稿只覆盖两种情况：同一个文件的未保存修改，或者本来就没有文件
const draft = readDraft()
if (draft && typeof draft.text === "string" && draft.text.length > 0) {
  const sameFile = draft.path && boot.path && draft.path === boot.path

  if (sameFile) {
    // 和磁盘内容一致就当作已保存，否则标成未保存
    boot = {
      text: draft.text,
      name: boot.name,
      path: boot.path,
      dirty: draft.text !== boot.text
    }
  } else if (!draft.path && !boot.path) {
    // 没有归属的草稿 -> 当作未命名文档
    boot = {
      text: draft.text,
      name: draft.name || "未命名.md",
      path: null,
      dirty: true
    }
  }
  // 其余情况（草稿属于别的文件 / 旧版本没记路径）：以会话里的文件为准，
  // 绝不把 A 文件的草稿文本写进 B 文件
}

const view = createEditor({
  parent: el.editor,
  doc: boot.text,
  onImageFile: handleImageFile,
  onChange: () => {
    if (!dirty) setDirty(true)
    scheduleDraft()
    updateCounts()
  }
})

setFileName(boot.name, boot.path)
setDirty(boot.dirty)
updateCounts()
rememberSession(boot.path)
view.focus()

sidebar = createSidebar({
  mount: el.sidebar,
  onOpen: openFromTree,
  onCreate: createEntry,
  onRename: renameEntry,
  onDelete: deleteEntry,
  onReveal: revealEntry,
  native: isTauri,
  onVisibilityChange: () => syncSidebarButton(),
  onClose: () => {
    sidebar?.close()
    currentTree = []
    fileCache.clear()
    try {
      localStorage.removeItem(FOLDER_KEY)
    } catch {
      /* 忽略 */
    }
  }
})

// ---------- 文件树显隐（状态栏左下角）----------

const SIDEBAR_KEY = "mojian:sidebar"
const btnSidebar = $("btn-sidebar")

function syncSidebarButton() {
  const hasFolder = !!sidebar?.root
  btnSidebar.hidden = !hasFolder
  if (!hasFolder) return

  const shown = !el.sidebar.hidden
  btnSidebar.classList.toggle("is-on", shown)
  btnSidebar.title = shown ? "隐藏文件树" : "显示文件树"
  btnSidebar.setAttribute("aria-pressed", shown ? "true" : "false")
}

function setSidebarVisible(visible, remember = true) {
  sidebar?.setVisible(visible)
  if (remember) {
    try {
      localStorage.setItem(SIDEBAR_KEY, visible ? "0" : "1")
    } catch {
      /* 忽略 */
    }
  }
}

// 上次是不是把文件树收起来了
sidebar.setVisible(localStorage.getItem(SIDEBAR_KEY) !== "1")
syncSidebarButton()
btnSidebar.addEventListener("click", () => setSidebarVisible(el.sidebar.hidden))

// ---------- 搜索 ----------

async function runQuery(q) {
  if (isTauri) {
    const root = sidebar?.root
    if (!root) return []
    return invoke("search_in_folder", { root, query: q, limit: 80 })
  }

  // 浏览器兜底：在内存里的文件树上搜
  const needle = q.toLowerCase()
  const files = []
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (node.isDir) walk(node.children)
      else if (node.file) files.push(node)
    }
  }
  walk(currentTree)
  if (!files.length) return []

  const hits = []

  for (const node of files) {
    if (hits.length >= 80) break
    if (node.path.toLowerCase().includes(needle)) {
      hits.push({ path: node.path, name: node.name, line: 0, text: node.path, kind: "name", node })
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

  if (hit.path !== currentPath) {
    if (!(await askDiscard())) return
    try {
      const text = hit.node?.file
        ? await hit.node.file.text()
        : await invoke("read_text_file", { path: hit.path })
      applyDocument(cleanBom(text), hit.name, hit.path)
    } catch (err) {
      await reportError(err, "打开失败")
      return
    }
  }

  jumpTo(hit, query)
  view.focus()
}

const searchUI = createSearch({
  mount: $("search-overlay"),
  runQuery,
  onOpen: openHit,
  onClose: () => view.focus()
})

// 上次打开的文件夹，下次启动自动恢复
if (isTauri) {
  const saved = localStorage.getItem(FOLDER_KEY)
  if (saved) {
    invoke("list_markdown_tree", { root: saved })
      .then((nodes) => {
        sidebar?.setTree(saved, nodes)
        if (currentPath) sidebar?.setActive(currentPath)
      })
      .catch(() => {
        try {
          localStorage.removeItem(FOLDER_KEY)
        } catch {
          /* 忽略 */
        }
      })
  }

  // 命令行带了文件夹参数就优先用它：open -a Mojian.app --args ~/笔记
  invoke("initial_folder")
    .then((folder) => {
      if (!folder) return null
      return invoke("list_markdown_tree", { root: folder }).then((nodes) => {
        applyFolder(folder, nodes)
        // 启动时没有草稿的话，顺手打开第一篇文章，别让编辑区空着
        if (!draft) {
          const first = firstFile(nodes)
          if (first) return openFromTree(first)
        }
        return null
      })
    })
    .catch(() => {})
}

$("btn-open").addEventListener("click", openFile)
$("btn-folder").addEventListener("click", openFolder)
$("btn-save").addEventListener("click", saveFile)

// ---------- 说明 ----------

const helpUI = createHelp({ mount: $("help-overlay") })
$("btn-help").addEventListener("click", () => helpUI.toggle())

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
      event.preventDefault()
      openFile()
    } else if (key === "n" && !event.shiftKey) {
      event.preventDefault()
      newDocument()
    }
  },
  { capture: true }
)

// ---------- 关闭保护 ----------

if (isTauri) {
  // 桌面端：拦住关闭，先问一句；确认后再真正销毁窗口
  getCurrentWindow()
    .onCloseRequested(async (event) => {
      if (!dirty) return
      event.preventDefault()
      const discard = await askConfirm("当前文档有未保存的修改，确定关闭吗？", {
        title: "墨笺",
        kind: "warning",
        okLabel: "放弃修改",
        cancelLabel: "继续编辑"
      })
      if (discard) {
        dirty = false
        await getCurrentWindow().destroy()
      }
    })
    .catch(() => {})
} else {
  window.addEventListener("beforeunload", (event) => {
    if (!dirty) return
    event.preventDefault()
    event.returnValue = ""
  })
}

// 调试用
window.__mojian = {
  view,
  sidebar,
  search: searchUI,
  help: helpUI,
  isTauri,
  source: applySource,
  path: () => currentPath
}
