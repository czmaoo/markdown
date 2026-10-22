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
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search"
import { markdownLivePreview, sourceMode, blockField } from "./markdown.js"

// ---------- 主题（颜色全部走 CSS 变量，方便深浅色切换）----------
const cmTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "transparent",
    color: "var(--fg)",
    fontSize: "16px"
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

function wrapSelection(marker) {
  return (view) => {
    const { state } = view
    const tr = state.changeByRange((range) => {
      const text = state.sliceDoc(range.from, range.to)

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

export function createEditor({ parent, doc, onChange, onImageFile }) {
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

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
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
  })

  return view
}

export { wrapSelection, setHeading }
