import { EditorState, EditorSelection, RangeSet } from "@codemirror/state"
import {
  EditorView,
  keymap,
  drawSelection,
  placeholder,
  rectangularSelection,
  crosshairCursor
} from "@codemirror/view"
import { history, historyKeymap, defaultKeymap } from "@codemirror/commands"
import { searchKeymap, highlightSelectionMatches, search } from "@codemirror/search"
import { markdownLivePreview, sourceMode, blockField, linkAtPos } from "./markdown.js"

// ---------- 主题（颜色全部走 CSS 变量，方便深浅色切换）----------
const cmTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "transparent",
    color: "var(--fg)",
    // 字号走 CSS 变量，用户在状态栏里能调（--editor-font 由 main.js 写在 :root 上）
    fontSize: "var(--editor-font, 16px)"
  },
  ".cm-scroller": {
    fontFamily: "var(--font)",
    lineHeight: "1.9",
    overflow: "auto"
  },
  ".cm-content": {
    padding: "20px 6vw 40vh",
    caretColor: "var(--accent)"
  },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)", borderLeftWidth: "2px" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "var(--selection)"
  },
  ".cm-activeLine": { backgroundColor: "transparent" },
  ".cm-selectionMatch": { backgroundColor: "var(--selection-match)" },
  ".cm-panels": { backgroundColor: "var(--panel)", color: "var(--fg)" },
  ".cm-searchMatch": { backgroundColor: "var(--selection-match)", outline: "1px solid var(--accent)" }
})

// ---------- 编辑命令 ----------

// 行首的引用 / 列表 / 任务框 / 标题：多行加行内标记时要原样留着，
// 否则 `- 条目` 变成 `~~- 条目~~`，列表语法就废了
const LINE_PREFIX =
  /^(\s*(?:(?:#{1,6}[ \t]+)|(?:>[ \t]*)|(?:[-*+][ \t]+(?:\[[ xX]\][ \t]+)?)|(?:\d{1,9}[.)][ \t]+))*)/

function splitLine(line) {
  const m = line.match(LINE_PREFIX)
  const prefix = m ? m[0] : ""
  return [prefix, line.slice(prefix.length)]
}

function isMarked(body, marker) {
  const t = body.trim()
  return t.length >= marker.length * 2 && t.startsWith(marker) && t.endsWith(marker)
}

/** 加标记，保留正文两侧的空白 */
function addMarks(body, marker) {
  const lead = body.match(/^\s*/)[0]
  const rest = body.slice(lead.length)
  const trail = rest.match(/\s*$/)[0]
  const core = rest.slice(0, rest.length - trail.length)
  return lead + marker + core + marker + trail
}

/** 去标记，保留正文两侧的空白 */
function dropMarks(body, marker) {
  const lead = body.match(/^\s*/)[0]
  const rest = body.slice(lead.length)
  const trail = rest.match(/\s*$/)[0]
  const core = rest.slice(0, rest.length - trail.length)
  const ml = marker.length
  return lead + core.slice(ml, core.length - ml) + trail
}

/** 空列表项（只有 -、*、1. 之类）不参与加标记 */
function isMarkerOnly(body) {
  return /^[-*+]$|^\d{1,9}[.)]$/.test(body.trim())
}

function wrapSelection(marker) {
  return (view) => {
    const { state } = view
    const tr = state.changeByRange((range) => {
      const text = state.sliceDoc(range.from, range.to)

      // 行内标记不能跨行（标准 Markdown 只认行内），多行选区按行拆开包
      if (text.includes("\n")) {
        // 选区正好停在下一行行首时，别把那一行算进来
        const lastPos =
          range.to > range.from && state.doc.lineAt(range.to).from === range.to
            ? range.to - 1
            : range.to
        const from = state.doc.lineAt(range.from).from
        const to = state.doc.lineAt(lastPos).to
        const block = state.sliceDoc(from, to)
        const lines = block.split("\n")
        const parts = lines.map(splitLine)

        const targets = parts.filter(([, body]) => body.trim() && !isMarkerOnly(body))
        const allMarked = targets.length > 0 && targets.every(([, body]) => isMarked(body, marker))
        const anyMarked = targets.some(([, body]) => isMarked(body, marker))

        // 整块被一对标记包住（手打的，或早期版本把多行选区包成了一对 ~~...~~）：
        // 先把外层剥掉，再逐行重包，这样一次按键就能变成合法写法
        const trimmed = block.trim()
        const blockMarked =
          !anyMarked &&
          trimmed.length >= marker.length * 2 &&
          trimmed.startsWith(marker) &&
          trimmed.endsWith(marker)

        let source = block
        if (blockMarked) {
          const lead = block.match(/^\s*/)[0]
          const trail = block.match(/\s*$/)[0]
          source = lead + trimmed.slice(marker.length, trimmed.length - marker.length) + trail
        }

        const out = source
          .split("\n")
          .map((line) => {
            const [prefix, body] = splitLine(line)
            if (!body.trim() || isMarkerOnly(body)) return line
            if (blockMarked) return prefix + addMarks(body, marker)
            if (allMarked) return prefix + dropMarks(body, marker)
            return prefix + (isMarked(body, marker) ? body : addMarks(body, marker))
          })
          .join("\n")

        return {
          changes: { from, to, insert: out },
          range: EditorSelection.range(from, from + out.length)
        }
      }

      if (range.empty) {
        return {
          changes: { from: range.from, insert: marker + marker },
          range: EditorSelection.cursor(range.from + marker.length)
        }
      }

      if (text.length >= marker.length * 2 && text.startsWith(marker) && text.endsWith(marker)) {
        const inner = text.slice(marker.length, text.length - marker.length)
        return {
          changes: { from: range.from, to: range.to, insert: inner },
          range: EditorSelection.range(range.from, range.from + inner.length)
        }
      }

      return {
        changes: { from: range.from, to: range.to, insert: marker + text + marker },
        range: EditorSelection.range(range.from + marker.length, range.to + marker.length)
      }
    })
    view.dispatch(tr)
    return true
  }
}

function setHeading(level) {
  return (view) => {
    const { state } = view
    const line = state.doc.lineAt(state.selection.main.head)
    const text = line.text
    const existing = text.match(/^( {0,3})(#{1,6})([ \t]+)/)

    let insert
    let from = line.from
    let to = line.from

    if (level === 0) {
      if (!existing) return true
      to = line.from + existing[0].length
      insert = ""
    } else if (existing) {
      to = line.from + existing[0].length
      insert = "#".repeat(level) + " "
    } else {
      to = line.from
      insert = "#".repeat(level) + " "
    }

    view.dispatch({ changes: { from, to, insert } })
    return true
  }
}

/** 回车自动延续列表；空项回车退出列表 */
function continueList(view) {
  const { state } = view
  const range = state.selection.main
  if (!range.empty) return false

  const line = state.doc.lineAt(range.head)
  const before = line.text.slice(0, range.head - line.from)
  const m = before.match(/^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(\[[ xX]\][ \t]+)?/)
  if (!m) return false

  const rest = before.slice(m[0].length)

  // 空列表项 -> 退出列表
  if (rest.trim() === "") {
    view.dispatch({
      changes: { from: line.from, to: range.head, insert: "\n" },
      selection: { anchor: line.from + 1 }
    })
    return true
  }

  let marker = m[2]
  if (/^\d/.test(marker)) {
    marker = String(parseInt(marker, 10) + 1) + marker.slice(-1)
  }
  const box = m[4] ? "[ ] " : ""
  const insert = "\n" + m[1] + marker + m[3] + box
  view.dispatch(state.replaceSelection(insert))
  return true
}

function insertSpaces(view) {
  view.dispatch(view.state.replaceSelection("    "))
  return true
}

const myKeymap = [
  { key: "Enter", run: continueList },
  { key: "Tab", run: insertSpaces },
  { key: "Mod-b", run: wrapSelection("**") },
  { key: "Mod-i", run: wrapSelection("*") },
  { key: "Mod-e", run: wrapSelection("`") },
  { key: "Mod-1", run: setHeading(1) },
  { key: "Mod-2", run: setHeading(2) },
  { key: "Mod-3", run: setHeading(3) },
  { key: "Mod-0", run: setHeading(0) }
]

export function createEditor({ parent, doc, onChange, onImageFile, onOpenLink }) {
  // 粘贴 / 拖入图片：交给外部保存并插入 Markdown
  function pickImage(event) {
    if (!onImageFile) return false
    const items = event.clipboardData?.items || event.dataTransfer?.items
    if (!items) return false
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile()
        if (file) {
          event.preventDefault()
          onImageFile(file)
          return true
        }
      }
    }
    return false
  }

  // macOS 上 Ctrl+点击会先 mousedown(button=2) 再 contextmenu，两个都接就开了两次；
  // 同一地址 600ms 内只认第一次
  let lastLinkOpen = { url: "", at: 0 }

  /**
   * Ctrl / ⌘ + 点击链接 → 交给系统默认浏览器。
   * 链接文字上带 data-href，点不到（点在隐藏的 []( ) 标记上、或源码模式）就按位置再找一遍。
   * macOS 上 Ctrl+点击被系统当成右键（button=2 还会弹系统菜单），所以右按钮也认。
   */
  function openLinkAt(event, view) {
    if (!(event.metaKey || event.ctrlKey)) return false
    if (event.button !== 0 && event.button !== 2) return false

    let url = event.target?.closest?.("[data-href]")?.dataset.href || null
    if (!url) {
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
      if (pos == null) return false
      url = linkAtPos(view.state, pos)
    }
    if (!url) return false

    const now = Date.now()
    if (url === lastLinkOpen.url && now - lastLinkOpen.at < 600) {
      event.preventDefault()
      event.stopPropagation()
      return true
    }
    lastLinkOpen = { url, at: now }

    // 别让 CodeMirror 顺手把光标挪到点击处，也别弹系统右键菜单
    event.preventDefault()
    event.stopPropagation()
    onOpenLink?.(url)
    return true
  }

  const buildState = (text) =>
    EditorState.create({
      doc: text,
      extensions: [
        history(),
        drawSelection(),
        rectangularSelection(),
        crosshairCursor(),
        EditorView.lineWrapping,
        placeholder("开始写点什么…"),
        sourceMode,
        markdownLivePreview,
        blockField,
        EditorView.atomicRanges.of(
          (view) => view.plugin(markdownLivePreview)?.atomics ?? RangeSet.empty
        ),
        keymap.of(myKeymap),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
        // 查找 / 替换面板放在顶部（默认是底部）
        search({ top: true }),
        highlightSelectionMatches(),
        cmTheme,
        // 把 CodeMirror 自带查找面板的文案换成中文
        EditorState.phrases.of({
          Find: "查找",
          Replace: "替换",
          next: "下一个",
          previous: "上一个",
          all: "全部",
          "match case": "区分大小写",
          regexp: "正则",
          "by word": "整词",
          replace: "替换",
          "replace all": "全部替换",
          close: "关闭",
          "current match": "当前匹配",
          "on line": "第",
          "replaced match on line $": "已替换第 $ 行的匹配",
          "replaced $ matches": "已替换 $ 处",
          "Go to line": "跳到行",
          go: "跳转"
        }),
        EditorView.contentAttributes.of({
          spellcheck: "false",
          autocorrect: "off",
          autocapitalize: "off",
          translate: "no"
        }),
        EditorView.domEventHandlers({
          paste: (event) => pickImage(event),
          drop: (event) => pickImage(event),
          mousedown: (event, view) => openLinkAt(event, view),
          // Ctrl+点击在 macOS 上等于右键：这里要把系统菜单按住，只在链接上生效，
          // 别处的右键菜单（复制粘贴那些）照旧
          contextmenu: (event, view) => openLinkAt(event, view),
          keydown: (event, view) => {
            // 删除线：Alt+Shift+5（和 Typora 一致）。
            // macOS 上按住 Option 会把 event.key 变成别的字符，所以认 event.code。
            if (
              event.altKey &&
              event.shiftKey &&
              (event.code === "Digit5" || event.key === "%" || event.key === "5")
            ) {
              event.preventDefault()
              return wrapSelection("~~")(view)
            }
            return false
          }
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) onChange?.(update.state.doc.toString())
        })
      ]
    })

  const view = new EditorView({ parent, state: buildState(doc) })

  // 每个标签页各存一份 EditorState（撤销历史、光标、折叠都跟着各自走），
  // 切标签页就是 view.setState(tab.state)，不用重新建编辑器
  view.createState = buildState

  // 按住 Ctrl / ⌘ 时链接变成手型，让人知道能点。
  // 键盘事件管"按没按"，鼠标移动再兜一次底——否则中间失焦（切窗口、拖动）会把状态弄丢。
  const setLinkCursor = (on) => view.dom.classList.toggle("is-linknav", on)
  const syncFromModifiers = (event) => setLinkCursor(event.metaKey || event.ctrlKey)
  view.dom.addEventListener("mousemove", syncFromModifiers)
  window.addEventListener("keydown", syncFromModifiers)
  window.addEventListener("keyup", (event) => {
    if (event.key === "Meta" || event.key === "Control") setLinkCursor(false)
    else syncFromModifiers(event)
  })
  // 切走窗口时按键状态收不到 keyup，得复位
  window.addEventListener("blur", () => setLinkCursor(false))

  return view
}

export { wrapSelection, setHeading }
