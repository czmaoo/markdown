/**
 * 版本同步面板（状态栏右下角那个「同步」）。
 *
 * 只负责界面和交互，真正的 git 操作全在 Rust 侧的 git.rs 里。
 * 三种状态：
 *   1. 没开文件夹 / 没装 git —— 按钮禁用，点开告诉用户缺什么
 *   2. 文件夹还不是仓库 —— 填地址，一键变成仓库并推上去
 *   3. 已经是仓库 —— 看状态、拉取、同步
 */

import { invoke } from "@tauri-apps/api/core"
import { open as openDialog } from "@tauri-apps/plugin-dialog"
import { createAccountSync } from "./sync.js"

const $ = (id) => document.getElementById(id)
const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window

/// 同步方式按工作区记：同一个文件夹下次打开还是上次选的那种
const ENGINE_PREFIX = "mojian:engine:"

function engineOf(root) {
  if (!root) return null
  try {
    const stored = localStorage.getItem(ENGINE_PREFIX + encodeURIComponent(root))
    return stored === "git" || stored === "http" ? stored : null
  } catch {
    return null
  }
}

function setEngine(root, engine) {
  try {
    localStorage.setItem(ENGINE_PREFIX + encodeURIComponent(root), engine)
  } catch {
    /* 忽略 */
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function basename(path) {
  const parts = String(path).split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || "笔记"
}

/** 浏览器地址栏复制来的会带 /tree/main 之类，截回 owner/repo */
export function normalizeUrl(raw) {
  let url = String(raw || "").trim()
  if (!url) return ""

  const browser = url.match(
    /^(https?:\/\/[^/]+\/[^/]+\/[^/]+?)(?:\/(?:tree|blob|commits?|releases?)\/.*)?\/?$/
  )
  if (browser) url = browser[1]

  // https 地址补上 .git，git 才认；SSH 短写（git@host:a/b）本来就是全的
  if (/^https?:\/\//i.test(url) && !url.endsWith(".git")) url += ".git"
  return url
}

const KIND_LABEL = { new: "新增", mod: "修改", del: "删除", conflict: "冲突" }

/** git 的相对时间跟系统语言走，GUI 里只会给英文，自己算一遍 */
export function timeAgo(seconds) {
  if (!seconds) return ""
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - seconds)
  if (diff < 60) return "刚刚"
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)} 天前`

  const date = new Date(seconds * 1000)
  const sameYear = date.getFullYear() === new Date().getFullYear()
  const stamp = `${date.getMonth() + 1} 月 ${date.getDate()} 日`
  return sameYear ? stamp : `${date.getFullYear()} 年 ${stamp}`
}

export function createGitPanel({ mount, button, getRoot, beforeSync, onChange, onCloned }) {
  const state = {
    open: false,
    root: null,
    status: null,
    /// "git" | "http" | null（还没选）
    engine: null,
    busy: false,
    error: "",
    conflicts: [],
    steps: [],
    // 没打开文件夹时：null 是引导页，"clone" 是克隆表单
    mode: null,
    // 未初始化时用户填的地址
    draft: { github: "", gitee: "" },
    // 克隆表单
    clone: { url: "", parent: "" }
  }

  // 账号同步（不依赖 git，走 HTTP API）
  const accountSync = createAccountSync({
    getRoot,
    onChange,
    onUpdate: () => renderButton()
  })

  // ---------- 骨架 ----------

  const pop = el("div", "git-pop")
  pop.hidden = true
  pop.setAttribute("role", "dialog")
  pop.setAttribute("aria-label", "版本同步")

  const head = el("header", "git-head")
  const headTitle = el("span", "git-title", "版本同步")
  const headSub = el("span", "git-sub", "")
  const closeBtn = el("button", "git-close")
  closeBtn.type = "button"
  closeBtn.setAttribute("aria-label", "关闭")
  closeBtn.innerHTML =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.4 4.4l7.2 7.2M11.6 4.4l-7.2 7.2"/></svg>'
  head.append(headTitle, headSub, el("span", "spacer"), closeBtn)

  const body = el("div", "git-body")
  const foot = el("footer", "git-foot")

  pop.append(head, body, foot)
  mount.appendChild(pop)

  closeBtn.addEventListener("click", () => close())

  // 点外面关掉（点自己不算）
  document.addEventListener("pointerdown", (event) => {
    if (!state.open) return
    if (pop.contains(event.target) || button.contains(event.target)) return
    close()
  })

  document.addEventListener("keydown", (event) => {
    if (state.open && event.key === "Escape") {
      event.stopPropagation()
      close()
    }
  })

  // ---------- 打开 / 关闭 ----------

  function open() {
    state.open = true
    pop.hidden = false
    state.error = ""
    state.conflicts = []
    state.steps = []
    // 打开面板时联网比对一次：光看本地快照不知道远端有没有新东西
    refresh().then(() => {
      if (state.engine === "http") accountSync.touch(true)
    })
    render()
  }

  function close() {
    state.open = false
    pop.hidden = true
    renderButton()
  }

  function toggle() {
    if (state.open) close()
    else open()
    renderButton()
  }

  button.addEventListener("click", () => toggle())

  // ---------- 读状态 ----------

  // 路径比较不能直接用 ===：macOS / Windows 的文件系统不区分大小写，用户选的
  // 是 Markdown编辑器、git 从 .git 里读出来的是 markdown编辑器，分隔符也可能
  // 混着 \ 和 /。不归一化的话下面每个判断都会认成「换了文件夹」。
  function samePath(a, b) {
    if (!a || !b) return a === b
    const norm = (p) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
    return norm(a) === norm(b)
  }

  // 同一时刻只允许读一次。保存、切文件、窗口重新聚焦挨得近时会连着触发，
  // 每次都起一串 git 进程既慢又让状态栏乱跳
  let inflight = null
  let touchTimer = 0
  function refresh() {
    if (inflight) return inflight
    inflight = readStatus().finally(() => {
      inflight = null
      // 读的途中又换了文件夹：这一份已经是上一个目录的了，重读一次
      if (!samePath(getRoot(), state.root)) refresh()
    })
    return inflight
  }

  async function readStatus() {
    const root = getRoot()
    state.root = root
    // 浏览器里没有后端，按钮直接藏掉
    if (!root || !isTauri) {
      state.status = null
      render()
      renderButton()
      return
    }

    const stored = engineOf(root)

    // 账号同步：压根不碰 git，没装 git 的机器也能跑
    if (stored === "http") {
      state.engine = "http"
      state.status = null
      render()
      renderButton()
      await accountSync.touch(false)
      renderButton()
      return
    }

    try {
      state.status = await invoke("git_status", { root })
      if (state.status?.repo) state.root = state.status.repo
    } catch (err) {
      state.status = null
      state.error = String(err)
    }

    // 没选过同步方式：已经是 git 仓库的话直接用 git，否则让用户选
    if (!stored && state.status?.repo) {
      state.engine = "git"
      setEngine(root, "git")
    } else {
      state.engine = stored === "git" ? "git" : null
    }

    render()
    renderButton()
  }

  // ---------- 渲染 ----------

  function renderButton() {
    const status = state.status
    const root = getRoot()

    button.hidden = !isTauri
    if (button.hidden) return

    button.classList.remove("is-dirty", "is-on", "is-off")
    let label = "同步"
    let title = "版本同步"
    let hint = ""

    if (!root) {
      // 还没打开文件夹也得留着入口：新电脑上第一件事就是在这里克隆
      title = "同步到 GitHub / Gitee"
    } else if (state.engine === "http") {
      hint = `　（${root}）`
      const summary = accountSync.summary()
      if (!summary) {
        label = "未登录"
        title = "用 GitHub / Gitee 账号同步，不用装 git"
        button.classList.add("is-off")
      } else {
        label = summary.label
        title = "账号同步"
        if (summary.tone === "dirty") button.classList.add("is-dirty")
        else if (summary.tone === "off") button.classList.add("is-off")
      }
    } else if (state.engine === null) {
      label = "未设置"
      title = "选一种同步方式"
      button.classList.add("is-off")
    } else if (!status?.installed) {
      label = "无 git"
      title = "这台机器上没找到 git"
      button.classList.add("is-off")
    } else if (!status?.repo) {
      label = "未同步"
      title = "把这个文件夹同步到 GitHub / Gitee"
    } else {
      hint = `　（${root}）`
      const changes = status.changes?.length || 0
      const { ahead, behind } = status
      if (changes) {
        label = `${changes} 处改动`
        title = `有 ${changes} 个文件还没提交`
        button.classList.add("is-dirty")
      } else if (!status.upstream) {
        // 建好了仓库但一次都没推上去，别显示"已同步"骗人
        label = "未推送"
        title = "还没推送过，点开同步一下"
        button.classList.add("is-off")
      } else if (ahead && behind) {
        label = `↑${ahead} ↓${behind}`
        title = `领先 ${ahead} 个提交，落后 ${behind} 个`
        button.classList.add("is-dirty")
      } else if (ahead) {
        label = `↑${ahead}`
        title = `有 ${ahead} 个提交没推上去`
        button.classList.add("is-dirty")
      } else if (behind) {
        label = `↓${behind}`
        title = `远端有 ${behind} 个提交没拉下来`
      } else {
        label = "已同步"
        title = "本地和远端一致"
      }
    }

    if (state.busy) label = "同步中…"
    button.textContent = label
    button.title = title + hint
  }

  function render() {
    const status = state.status
    const root = getRoot()

    headSub.textContent = status?.repo
      ? basename(status.repo)
      : state.engine === "http"
        ? "账号同步"
        : ""

    body.replaceChildren()
    foot.replaceChildren()
    foot.hidden = true

    if (!root) {
      if (state.mode === "clone") renderClone()
      else renderNoFolder()
      renderFeedback()
      return
    }

    // 账号同步：整块交给 sync.js，这边只负责挂上去
    if (state.engine === "http") {
      body.appendChild(accountSync.el)
      return
    }

    if (state.engine === null) {
      renderEngineChoice(root)
      return
    }

    if (!status) {
      body.appendChild(emptyHint("读取中…", ""))
      return
    }

    if (!status.installed) {
      body.appendChild(
        emptyHint(
          "这台电脑上没找到 git",
          "同步功能直接用系统装的 git。macOS 跑一次 git --version 会提示安装；Windows 去 git-scm.com 下载。装完重启墨笺。"
        )
      )
      return
    }

    if (!status.repo) {
      renderSetup(root)
    } else {
      renderRepo(status)
    }

    renderFeedback()
  }

  function emptyHint(title, text) {
    const box = el("div", "git-empty")
    box.appendChild(el("b", "", title))
    if (text) box.appendChild(el("p", "", text))
    return box
  }

  /** 第一次给这个工作区配同步：二选一，选完记住 */
  function renderEngineChoice(root) {
    body.appendChild(
      el(
        "p",
        "git-lead",
        "同一个文件夹只用一种同步方式，选好之后会记住，随时能在这个面板里换。"
      )
    )

    const list = el("div", "engine-list")

    const card = (title, desc, badge, action, disabled, disabledHint) => {
      const item = el("button", "engine-card")
      item.type = "button"
      item.disabled = !!disabled

      const head = el("div", "engine-head")
      head.appendChild(el("b", "engine-title", title))
      if (badge) head.appendChild(el("span", "engine-badge", badge))
      item.appendChild(head)
      item.appendChild(el("p", "engine-desc", disabled ? disabledHint : desc))

      item.addEventListener("click", () => {
        if (disabled) return
        action()
      })
      return item
    }

    list.appendChild(
      card(
        "账号同步",
        "用 GitHub / Gitee 账号登录，不用装 git，手机和别的电脑上也能用。",
        "推荐",
        async () => {
          setEngine(root, "http")
          state.engine = "http"
          state.error = ""
          render()
          renderButton()
          await accountSync.touch(false)
          renderButton()
        }
      )
    )

    const gitReady = !!state.status?.installed
    list.appendChild(
      card(
        "git 仓库",
        "用本机 git 提交推送，能做真正的三方合并，适合仓库大、改动多的情况。",
        "",
        () => {
          setEngine(root, "git")
          state.engine = "git"
          state.error = ""
          render()
          renderButton()
        },
        !gitReady,
        "这台电脑上没找到 git，装好之后再回来选这个。现在可以先用账号同步。"
      )
    )

    body.appendChild(list)
  }

  /** 没打开文件夹：引导 + 克隆入口 */
  function renderNoFolder() {
    foot.hidden = true
    body.appendChild(
      emptyHint("先打开一个文件夹", "同步的对象是整个文件夹，里面的笔记和图片会一起传。")
    )

    const toClone = el("button", "git-btn git-wide", "在新电脑上克隆一份")
    toClone.type = "button"
    toClone.addEventListener("click", () => {
      state.mode = "clone"
      state.error = ""
      render()
    })
    body.appendChild(toClone)
  }

  /** 克隆表单：换台电脑时第一步 */
  function renderClone() {
    const intro = el(
      "p",
      "git-lead",
      "把远端仓库拉下来，之后就在这个文件夹里写，改完点同步。"
    )

    const form = el("div", "git-form")

    const urlField = el("label", "git-field")
    urlField.appendChild(el("span", "git-field-label", "仓库地址"))
    const urlInput = document.createElement("input")
    urlInput.type = "text"
    urlInput.spellcheck = false
    urlInput.placeholder = "git@github.com:用户名/笔记.git"
    urlInput.value = state.clone.url
    urlInput.addEventListener("input", () => {
      state.clone.url = urlInput.value
    })
    urlField.appendChild(urlInput)

    const destField = el("div", "git-field")
    destField.appendChild(el("span", "git-field-label", "保存到"))
    const pick = el(
      "button",
      "git-pick",
      state.clone.parent ? shortPath(state.clone.parent) : "选择文件夹…"
    )
    pick.type = "button"
    pick.title = state.clone.parent || ""
    pick.addEventListener("click", async () => {
      try {
        const dir = await openDialog({ directory: true, multiple: false, title: "选择保存位置" })
        if (!dir || Array.isArray(dir)) return
        state.clone.parent = dir
        render()
      } catch (err) {
        state.error = String(err)
        render()
      }
    })
    destField.appendChild(pick)
    form.append(urlField, destField)

    // 地址填的是 https 时补 .git，浏览器地址栏粘过来的也能用
    const ready = !!normalizeUrl(state.clone.url) && !!state.clone.parent

    const submit = el("button", "git-primary", state.busy ? "正在克隆…" : "开始克隆")
    submit.type = "button"
    submit.disabled = state.busy || !ready
    submit.addEventListener("click", async () => {
      if (state.busy) return
      state.busy = true
      state.error = ""
      render()

      try {
        const path = await invoke("git_clone", {
          url: normalizeUrl(state.clone.url),
          parent: state.clone.parent
        })
        state.busy = false
        state.mode = null
        state.clone = { url: "", parent: "" }
        render()
        await onCloned?.(path)
      } catch (err) {
        state.busy = false
        state.error = String(err)
        render()
      }
      renderButton()
    })

    const back = el("button", "git-btn", "返回")
    back.type = "button"
    back.disabled = state.busy
    back.addEventListener("click", () => {
      state.mode = null
      state.error = ""
      render()
    })

    body.append(intro, form)
    foot.hidden = false
    foot.append(back, submit)
  }

  /** ~/笔记/仓库 → 只显示最后两段，太长塞不下 */
  function shortPath(path) {
    const parts = String(path).split(/[\\/]/).filter(Boolean)
    if (parts.length <= 2) return path
    return "…/" + parts.slice(-2).join("/")
  }

  /** 还没初始化：填两个地址 */
  function renderSetup(root) {
    const intro = el("p", "git-lead", "把这个文件夹变成一个 git 仓库，笔记和图片就能推到 GitHub 或 Gitee，换台电脑拉下来接着写。")

    const form = el("div", "git-form")

    const mkField = (key, label, placeholder) => {
      const wrap = el("label", "git-field")
      wrap.appendChild(el("span", "git-field-label", label))
      const input = document.createElement("input")
      input.type = "text"
      input.spellcheck = false
      input.autocomplete = "off"
      input.placeholder = placeholder
      input.value = state.draft[key] || ""
      input.addEventListener("input", () => {
        state.draft[key] = input.value
      })
      wrap.appendChild(input)
      return wrap
    }

    form.append(
      mkField("github", "GitHub", "git@github.com:用户名/笔记.git"),
      mkField("gitee", "Gitee", "git@gitee.com:用户名/笔记.git")
    )

    const tip = el(
      "p",
      "git-tip",
      "可以只填一个。先在网站上建好空仓库（别勾「初始化 README」），再把地址粘进来。SSH 地址最省事，不用每次输密码。"
    )

    const submit = el("button", "git-primary", state.busy ? "正在创建…" : "创建仓库并同步")
    submit.type = "button"
    submit.disabled = state.busy
    submit.addEventListener("click", async () => {
      const github = normalizeUrl(state.draft.github)
      const gitee = normalizeUrl(state.draft.gitee)
      if (!github && !gitee) {
        state.error = "至少填一个仓库地址"
        render()
        return
      }
      await run("正在创建仓库…", async () => {
        state.status = await invoke("git_init", { root, github, gitee })
        return await invoke("git_sync", { root, pull: true, push: true })
      })
    })

    body.append(intro, form, tip, submit)
    foot.hidden = true
  }

  /** 已经是仓库：状态 + 操作 */
  function renderRepo(status) {
    foot.hidden = false

    // 1. 概览
    const summary = el("div", "git-summary")

    const line = el("div", "git-summary-line")
    line.appendChild(el("span", "git-branch", status.branch || "（未知分支）"))
    if (status.ahead) line.appendChild(el("span", "git-tag", `↑${status.ahead} 未推送`))
    if (status.behind) line.appendChild(el("span", "git-tag", `↓${status.behind} 未拉取`))
    if (!status.upstream) {
      line.appendChild(el("span", "git-tag is-quiet", "还没推送过"))
    } else if (!status.ahead && !status.behind) {
      line.appendChild(el("span", "git-tag is-quiet", "与远端一致"))
    }
    summary.appendChild(line)

    if (status.last_message) {
      summary.appendChild(
        el("div", "git-last", `${timeAgo(status.last_time)}　${status.last_message}`.trim())
      )
    }
    body.appendChild(summary)

    // 2. 改动
    const changes = status.changes || []
    const section = el("section", "git-section")
    const sectionHead = el("div", "git-section-head")
    sectionHead.appendChild(el("span", "", changes.length ? `待提交 · ${changes.length}` : "待提交"))
    section.appendChild(sectionHead)

    if (!changes.length) {
      section.appendChild(el("p", "git-none", "没有未提交的改动"))
    } else {
      const list = el("ul", "git-files")
      for (const file of changes.slice(0, 6)) {
        const item = el("li", `git-file is-${file.kind}`)
        item.appendChild(el("span", "git-file-kind", KIND_LABEL[file.kind] || ""))
        item.appendChild(el("span", "git-file-path", file.path))
        list.appendChild(item)
      }
      if (changes.length > 6) {
        list.appendChild(el("li", "git-file is-more", `还有 ${changes.length - 6} 个…`))
      }
      section.appendChild(list)
    }
    body.appendChild(section)

    // 3. 远端
    const remotes = status.remotes || []
    const remoteBox = el("section", "git-section")
    remoteBox.appendChild(el("div", "git-section-head", "远端"))
    if (!remotes.length) {
      remoteBox.appendChild(el("p", "git-none", "还没配远端地址"))
    } else {
      const list = el("ul", "git-remotes")
      for (const remote of remotes) {
        const item = el("li", "git-remote")
        item.appendChild(el("span", "git-dot"))
        item.appendChild(el("span", "git-remote-label", remote.label))
        const url = el("span", "git-remote-url", prettyUrl(remote.url))
        url.title = remote.url
        item.appendChild(url)
        list.appendChild(item)
      }
      remoteBox.appendChild(list)
    }
    body.appendChild(remoteBox)

    // 4. 按钮
    const pullBtn = el("button", "git-btn", "仅拉取")
    pullBtn.type = "button"
    pullBtn.disabled = state.busy
    pullBtn.title = "只从主远端拉取，不提交也不推送"
    pullBtn.addEventListener("click", () => {
      run("正在拉取…", () => invoke("git_sync", { root: state.root, pull: true, push: false }))
    })

    const syncBtn = el("button", "git-primary", state.busy ? "同步中…" : "同步")
    syncBtn.type = "button"
    syncBtn.disabled = state.busy
    syncBtn.title = "保存 → 提交 → 拉取 → 推送到所有远端"
    syncBtn.addEventListener("click", () => {
      run("正在同步…", () => invoke("git_sync", { root: state.root, pull: true, push: true }))
    })

    foot.append(pullBtn, syncBtn)
  }

  function prettyUrl(url) {
    // git@github.com:me/notes.git → me/notes
    const m = String(url).match(/[:/]([^/:]+\/[^/:]+?)(?:\.git)?$/)
    return m ? m[1] : url
  }

  /** 错误 / 冲突 / 过程日志 */
  function renderFeedback() {
    if (state.error) {
      const box = el("div", "git-alert")
      box.appendChild(el("b", "", "没能完成"))
      box.appendChild(el("pre", "git-alert-text", state.error))
      body.appendChild(box)
    }

    if (state.conflicts?.length) {
      const box = el("div", "git-alert")
      box.appendChild(el("b", "", "有冲突，已回滚"))
      box.appendChild(
        el("p", "git-alert-text", "两边改了同一处，自动合并会丢东西，所以退回了同步前的状态。下面这些文件需要手动处理：")
      )
      const list = el("ul", "git-conflicts")
      for (const path of state.conflicts) list.appendChild(el("li", "", path))
      box.appendChild(list)
      body.appendChild(box)
    }

    if (state.steps?.length) {
      const list = el("ul", "git-steps")
      for (const step of state.steps) list.appendChild(el("li", "", step))
      body.appendChild(list)
    }
  }

  // ---------- 执行 ----------

  async function run(pendingLabel, task) {
    if (state.busy) return
    state.busy = true
    state.error = ""
    state.conflicts = []
    state.steps = []
    const root = state.root || getRoot()

    renderButton()
    const label = pendingLabel
    const progress = el("p", "git-progress", label)
    body.appendChild(progress)

    try {
      // 先把没保存的标签页写盘，否则提交的是磁盘上的旧内容
      await beforeSync?.()

      const report = await task()

      if (report) {
        state.status = report.status
        state.root = report.status?.repo || root
        state.error = report.error || ""
        state.conflicts = report.conflicts || []
        state.steps = report.steps || []
        if (report.ok) onChange?.()
      }
    } catch (err) {
      state.error = String(err)
    } finally {
      state.busy = false
      render()
      renderButton()
    }
  }

  // ---------- 对外 ----------

  renderButton()

  return {
    open,
    close,
    toggle,
    refresh,
    get isOpen() {
      return state.open
    },
    /** 文件夹换了、文件存了之后调一下，状态栏的文字才跟得上 */
    touch() {
      const root = getRoot()

      // 换了文件夹要立刻刷：慢一步按钮上就还是上一个目录的改动数
      if (!samePath(root, state.root)) {
        clearTimeout(touchTimer)
        touchTimer = 0
        return refresh()
      }

      // 连续保存、连点几下树时合并成一次，别每下都去起一串 git 进程
      clearTimeout(touchTimer)
      touchTimer = setTimeout(() => {
        touchTimer = 0
        if (root) {
          refresh()
        } else {
          state.status = null
          renderButton()
          if (state.open) render()
        }
      }, 400)
    }
  }
}
