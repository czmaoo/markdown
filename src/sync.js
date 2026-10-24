/**
 * 账号同步面板：登录 → 选仓库 → 拉取 / 推送。
 *
 * 跟 git 那套完全独立：不装 git 也能用，手机上也能用。
 * 后端在 sync.rs，走 GitHub / Gitee 的 HTTP 接口。
 */

import { invoke } from "@tauri-apps/api/core"

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function relative(seconds) {
  if (!seconds) return ""
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - seconds)
  if (diff < 60) return "刚刚"
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`

  const date = new Date(seconds * 1000)
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`
}

const PROVIDER_LABEL = { github: "GitHub", gitee: "Gitee" }

export function createAccountSync({ getRoot, onChange, onUpdate }) {
  const box = document.createElement("div")
  box.className = "acct"

  const state = {
    loading: true,
    busy: "",
    error: "",
    notice: "",
    status: null,
    view: "main", // main | token | repos | oauth | create
    login: null, // { provider, kind, code, url }
    repos: null,
    loadError: "",
    provider: "github",
    tokenValue: "",
    query: "",
    newRepoName: "mojian-notes",
    // 应用级 OAuth 配置（只需填一次）
    configPath: "",
    oauth: { client_id: "", client_secret: "", redirect: "http://127.0.0.1:45678/callback" }
  }

  // ---------- 读状态 ----------

  async function refresh(online = true) {
    const root = getRoot()
    if (!root) {
      state.status = null
      state.loading = false
      render()
      return
    }

    try {
      state.status = await invoke("sync_status", { root, online })
      state.loadError = ""
      // 默认操作哪个平台：跟着已登录的账号走，别让用户再选一次
      if (state.status?.provider) state.provider = state.status.provider
      else if (state.status?.repo?.provider) state.provider = state.status.repo.provider
    } catch (err) {
      state.loadError = String(err)
    }
    state.loading = false
    render()
    // 状态栏按钮上的字要靠它更新
    onUpdate?.()
  }

  // ---------- 登录 ----------

  async function startLogin(provider) {
    if (state.busy) return
    state.busy = "login"
    state.error = ""
    state.notice = ""
    state.provider = provider
    render()

    try {
      const start = await invoke("sync_login_start", { provider })

      // 后端发现还没配 OAuth 应用：不报错，就地引导填 client_id
      if (start.kind === "config") {
        state.busy = ""
        state.view = "oauth"
        state.configPath = start.hint || ""
        render()
        return
      }

      state.login = { provider, ...start }
      state.busy = ""
      render()

      // Gitee 是浏览器回调，GitHub 是设备码轮询，对前端来说都是"等一个结果"
      const result = await invoke("sync_login_wait", { provider })
      state.login = null
      state.status = result
      state.notice = `已登录 ${PROVIDER_LABEL[provider]}`
      state.view = "main"
      render()
      onChange?.()
      await refresh(false)
    } catch (err) {
      state.login = null
      state.busy = ""
      state.error = String(err)
      render()
    }
  }

  async function loginWithToken() {
    const token = state.tokenValue.trim()
    if (!token) {
      state.error = "先粘贴一个令牌"
      render()
      return
    }

    state.busy = "token"
    state.error = ""
    render()

    try {
      state.status = await invoke("sync_login_token", {
        provider: state.provider,
        token
      })
      state.tokenValue = ""
      state.view = "main"
      state.notice = `已登录 ${PROVIDER_LABEL[state.provider]}`
      onChange?.()
      await refresh(false)
    } catch (err) {
      state.error = String(err)
    } finally {
      state.busy = ""
      render()
    }
  }

  async function logout(provider) {
    state.busy = "logout"
    render()
    try {
      await invoke("sync_logout", { provider })
      state.notice = `已退出 ${PROVIDER_LABEL[provider]}`
      await refresh(false)
    } catch (err) {
      state.error = String(err)
    } finally {
      state.busy = ""
      render()
    }
  }

  // ---------- 仓库 ----------

  async function loadRepos(provider) {
    state.busy = "repos"
    state.error = ""
    render()
    try {
      state.repos = await invoke("sync_repos", { provider })
      state.view = "repos"
    } catch (err) {
      state.error = String(err)
    } finally {
      state.busy = ""
      render()
    }
  }

  async function bind(owner, repo, branch) {
    const root = getRoot()
    if (!root) return

    state.busy = "bind"
    state.error = ""
    render()
    try {
      state.status = await invoke("sync_bind", {
        root,
        provider: state.provider,
        owner,
        repo,
        branch: branch || "main"
      })
      state.view = "main"
      state.repos = null
      state.notice = `已绑定 ${owner}/${repo}`
      render()
      onChange?.()
      await refresh(true)
    } catch (err) {
      state.error = String(err)
    } finally {
      state.busy = ""
      render()
    }
  }

  // ---------- 同步 ----------

  async function run(kind) {
    const root = getRoot()
    if (!root || state.busy) return

    state.busy = kind
    state.error = ""
    state.notice = ""
    render()

    try {
      const report = await invoke(kind === "push" ? "sync_push" : "sync_pull", { root })
      state.status = report.state

      if (report.ok) {
        const parts = []
        if (report.uploaded) parts.push(`上传 ${report.uploaded} 个`)
        if (report.downloaded) parts.push(`下载 ${report.downloaded} 个`)
        if (report.deleted_remote) parts.push(`远端删除 ${report.deleted_remote} 个`)
        if (report.deleted_local) parts.push(`本地删除 ${report.deleted_local} 个`)
        state.notice = parts.length ? `完成：${parts.join("，")}` : "已经是最新的了"
        if (report.skipped.length) {
          state.notice += `（${report.skipped.length} 个文件跳过）`
        }
        onChange?.()
      } else {
        state.error = report.error || "没能完成"
      }

      if (report.conflicts?.length) {
        state.error = (state.error ? state.error + "\n\n" : "") + "这些文件两边都改过：\n" + report.conflicts.join("\n")
      }
    } catch (err) {
      state.error = String(err)
    } finally {
      state.busy = ""
      render()
    }
  }

  // ---------- 渲染 ----------

  function render() {
    box.replaceChildren()

    if (state.loading) {
      box.appendChild(el("p", "git-none", "读取中…"))
      return
    }

    const status = state.status
    if (state.view === "oauth") {
      renderOauthSetup()
    } else if (!status?.logged_in) {
      renderLogin()
    } else if (state.view === "repos") {
      renderRepoList()
    } else if (!status.repo) {
      renderBind()
    } else {
      renderBound(status)
    }

    if (state.error) {
      const alert = el("div", "git-alert")
      alert.appendChild(el("b", "", "没能完成"))
      alert.appendChild(el("pre", "git-alert-text", state.error))
      box.appendChild(alert)
    }
    if (state.notice) {
      box.appendChild(el("p", "acct-notice", state.notice))
    }
  }

  function renderLogin() {
    if (state.login) {
      renderWaiting()
      return
    }

    box.appendChild(
      el(
        "p",
        "git-lead",
        "登录一次就行。之后拉取、推送都在这个面板里点，不用装 git，也不用记命令。"
      )
    )

    const buttons = el("div", "acct-logins")
    for (const provider of ["github", "gitee"]) {
      const btn = el("button", "git-btn acct-login")
      btn.type = "button"
      btn.disabled = !!state.busy
      btn.appendChild(el("span", "acct-dot"))
      btn.appendChild(el("span", "", `登录 ${PROVIDER_LABEL[provider]}`))
      btn.addEventListener("click", () => startLogin(provider))
      buttons.appendChild(btn)
    }
    box.appendChild(buttons)

    if (state.view === "token") {
      renderTokenForm()
    } else {
      const alt = el("button", "acct-link", "没有 OAuth 应用？改用访问令牌登录")
      alt.type = "button"
      alt.addEventListener("click", () => {
        state.view = "token"
        state.error = ""
        render()
      })
      box.appendChild(alt)
    }

    box.appendChild(
      el(
        "p",
        "git-tip",
        "令牌 / 授权只保存在这台设备的配置目录里（文件权限 600），不会上传到任何地方。"
      )
    )
  }

  /** 还没配 OAuth 应用：就地引导，别让用户去翻 JSON 文件 */
  function renderOauthSetup() {
    const provider = state.provider
    const isGh = provider === "github"

    const head = el("div", "acct-row")
    const back = el("button", "acct-link", "← 返回")
    back.type = "button"
    back.addEventListener("click", () => {
      state.view = "main"
      state.error = ""
      render()
    })
    head.appendChild(back)
    head.appendChild(el("span", "git-sub", `配置 ${PROVIDER_LABEL[provider]} 授权`))
    box.appendChild(head)

    box.appendChild(
      el(
        "p",
        "git-lead",
        isGh
          ? "GitHub 登录要先登记一个「应用」，墨笺才能代表它去请求授权。这一步只做一次，配完就一直用。"
          : "Gitee 登录要先登记一个「应用」，墨笺才能代表它去请求授权。这一步只做一次，配完就一直用。"
      )
    )

    const steps = el("ol", "acct-steps")
    const lines = isGh
      ? [
          "点下面的按钮打开 GitHub 的创建页",
          "Application name 随便填（比如「墨笺」），Homepage URL 填 https://github.com",
          "**勾上 Enable Device Flow**，然后点 Register application",
          "把页面上的 Client ID 复制下来填到下面"
        ]
      : [
          "点下面的按钮打开 Gitee 的创建页",
          "应用名称随便填，应用主页填 https://gitee.com",
          "回调地址填 http://127.0.0.1:45678/callback，权限勾 projects",
          "把 Client ID 和 Client Secret 复制下来填到下面"
        ]
    for (const line of lines) {
      const item = document.createElement("li")
      item.textContent = line.replace(/\*\*/g, "")
      if (line.includes("**")) item.className = "is-key"
      steps.appendChild(item)
    }
    box.appendChild(steps)

    const openBtn = el("button", "git-btn git-wide", isGh ? "打开 GitHub 创建页" : "打开 Gitee 创建页")
    openBtn.type = "button"
    openBtn.addEventListener("click", () => {
      const url = isGh
        ? "https://github.com/settings/applications/new"
        : "https://gitee.com/oauth/applications/new"
      invoke("open_url", { url }).catch(() => {})
    })
    box.appendChild(openBtn)

    const form = el("div", "git-form")

    const mkField = (label, key, placeholder, type = "text") => {
      const wrap = el("label", "git-field")
      wrap.appendChild(el("span", "git-field-label", label))
      const input = document.createElement("input")
      input.type = type
      input.spellcheck = false
      input.autocomplete = "off"
      input.placeholder = placeholder
      input.value = state.oauth[key] || ""
      input.addEventListener("input", () => {
        state.oauth[key] = input.value
      })
      wrap.appendChild(input)
      return wrap
    }

    form.appendChild(mkField("Client ID", "client_id", isGh ? "Iv1.0123456789abcdef" : "在应用详情页里"))
    if (!isGh) {
      form.appendChild(mkField("Client Secret", "client_secret", "在应用详情页里", "password"))
      form.appendChild(mkField("回调地址", "redirect", "http://127.0.0.1:45678/callback"))
    }
    box.appendChild(form)

    const save = el("button", "git-primary git-wide", state.busy === "oauth" ? "保存中…" : "保存并登录")
    save.type = "button"
    save.disabled = !!state.busy
    save.addEventListener("click", saveOauth)
    box.appendChild(save)

    box.appendChild(
      el(
        "p",
        "git-tip",
        state.configPath
          ? `配置存在 ${state.configPath}/oauth.json，只在本机，不会跟着笔记同步出去。`
          : "配置只存在本机，不会跟着笔记同步出去。"
      )
    )
  }

  async function saveOauth() {
    const provider = state.provider
    if (!state.oauth.client_id.trim()) {
      state.error = "Client ID 不能为空"
      render()
      return
    }

    state.busy = "oauth"
    state.error = ""
    render()

    try {
      await invoke("sync_oauth_setup", {
        provider,
        clientId: state.oauth.client_id.trim(),
        clientSecret: provider === "gitee" ? state.oauth.client_secret.trim() : null,
        redirect: provider === "gitee" ? state.oauth.redirect.trim() : null
      })
      state.busy = ""
      state.view = "main"
      render()
      // 配完直接接着登录，省一次点击
      await startLogin(provider)
    } catch (err) {
      state.busy = ""
      state.error = String(err)
      render()
    }
  }


  function renderTokenForm() {
    const form = el("div", "git-form")

    const field = el("label", "git-field")
    field.appendChild(el("span", "git-field-label", `访问令牌（${PROVIDER_LABEL[state.provider]}）`))
    const input = document.createElement("input")
    input.type = "password"
    input.placeholder = "ghp_… 或 ghp_ 开头的 Personal Access Token"
    input.value = state.tokenValue
    input.addEventListener("input", () => {
      state.tokenValue = input.value
    })
    field.appendChild(input)
    form.appendChild(field)

    const row = el("div", "acct-row")
    const providerSel = document.createElement("select")
    providerSel.className = "acct-select"
    for (const provider of ["github", "gitee"]) {
      const option = document.createElement("option")
      option.value = provider
      option.textContent = PROVIDER_LABEL[provider]
      option.selected = provider === state.provider
      providerSel.appendChild(option)
    }
    providerSel.addEventListener("change", () => {
      state.provider = providerSel.value
      render()
    })

    const go = el("button", "git-primary", state.busy === "token" ? "验证中…" : "登录")
    go.type = "button"
    go.disabled = !!state.busy
    go.addEventListener("click", loginWithToken)
    row.append(providerSel, go)
    form.appendChild(row)

    box.appendChild(form)

    const hint = el("p", "git-tip")
    hint.innerHTML =
      'GitHub 去 <a href="#" data-url="https://github.com/settings/tokens/new?scopes=repo&description=Mojian">Settings → Tokens</a> 生成，勾 <b>repo</b>；' +
      'Gitee 去 <a href="#" data-url="https://gitee.com/personal_access_tokens/new">私人令牌</a> 生成，勾 <b>projects</b>。'
    hint.querySelectorAll("a").forEach((link) => {
      link.addEventListener("click", async (event) => {
        event.preventDefault()
        await invoke("open_url", { url: link.dataset.url }).catch(() => {})
      })
    })
    box.appendChild(hint)
  }

  function renderWaiting() {
    const login = state.login

    if (login.kind === "browser") {
      box.appendChild(el("p", "git-lead", `已经打开浏览器，登录 ${PROVIDER_LABEL[login.provider]} 并同意授权。`))
      const link = el("button", "acct-link", "没打开？点这里重试")
      link.type = "button"
      link.addEventListener("click", () => invoke("open_url", { url: login.url }).catch(() => {}))
      box.appendChild(link)
    } else {
      box.appendChild(el("p", "git-lead", "在浏览器里打开下面的地址，输入这串码："))

      const code = el("div", "acct-code", login.code)
      code.title = "点一下复制"
      code.addEventListener("click", () => {
        navigator.clipboard?.writeText(login.code).catch(() => {})
        code.classList.add("is-copied")
        setTimeout(() => code.classList.remove("is-copied"), 1200)
      })
      box.appendChild(code)

      const link = el("button", "acct-link", login.url.replace(/^https?:\/\//, ""))
      link.type = "button"
      link.addEventListener("click", () => invoke("open_url", { url: login.url }).catch(() => {}))
      box.appendChild(link)
    }

    box.appendChild(el("p", "git-progress", "等你在浏览器里完成授权…"))
  }

  function renderBind() {
    const status = state.status

    // 账号条
    box.appendChild(accountBar(status))

    box.appendChild(el("p", "git-lead", "这个工作区还没绑定仓库。填一个已有的仓库，或者从列表里挑。"))

    const form = el("div", "git-form")
    const field = el("label", "git-field")
    field.appendChild(el("span", "git-field-label", "仓库（owner/repo）"))
    const input = document.createElement("input")
    input.type = "text"
    input.placeholder = "chenyexiang/notes"
    input.value = state.query
    input.addEventListener("input", () => {
      state.query = input.value
    })
    field.appendChild(input)
    form.appendChild(field)

    const row = el("div", "acct-row")
    const go = el("button", "git-primary", state.busy === "bind" ? "绑定中…" : "绑定")
    go.type = "button"
    go.disabled = !!state.busy
    go.addEventListener("click", () => {
      const raw = state.query.trim().replace(/^https?:\/\/[^/]+\//, "").replace(/\.git$/, "")
      const [owner, repo] = raw.split("/")
      if (!owner || !repo) {
        state.error = "要写成 owner/repo，比如 chenyexiang/notes"
        render()
        return
      }
      bind(owner, repo, "")
    })

    const browse = el("button", "git-btn", state.busy === "repos" ? "读取中…" : "浏览我的仓库")
    browse.type = "button"
    browse.disabled = !!state.busy
    browse.addEventListener("click", () => loadRepos(state.provider))

    row.append(go, browse)
    form.appendChild(row)
    box.appendChild(form)

    // 一条龙：没有仓库的人不用先去网站建，这里直接建一个私有仓库并绑上
    if (state.view === "create") {
      const createWrap = el("div", "acct-create")
      createWrap.appendChild(el("p", "git-lead", "新建的仓库是私有的，只有你自己看得到。"))

      const nameField = el("label", "git-field")
      nameField.appendChild(el("span", "git-field-label", "仓库名"))
      const nameInput = document.createElement("input")
      nameInput.type = "text"
      nameInput.spellcheck = false
      nameInput.placeholder = "mojian-notes"
      nameInput.value = state.newRepoName
      nameInput.addEventListener("input", () => {
        state.newRepoName = nameInput.value
      })
      nameField.appendChild(nameInput)
      createWrap.appendChild(nameField)

      const actions = el("div", "acct-row")
      const back = el("button", "git-btn", "取消")
      back.type = "button"
      back.addEventListener("click", () => {
        state.view = "main"
        state.error = ""
        render()
      })
      const make = el("button", "git-primary", state.busy === "create" ? "创建中…" : "创建并绑定")
      make.type = "button"
      make.disabled = !!state.busy
      make.addEventListener("click", createRepo)
      actions.append(back, make)
      createWrap.appendChild(actions)

      box.appendChild(createWrap)
      return
    }

    const toCreate = el("button", "acct-link", "还没有仓库？用它新建一个")
    toCreate.type = "button"
    toCreate.addEventListener("click", () => {
      state.view = "create"
      state.error = ""
      render()
    })
    box.appendChild(toCreate)
  }

  async function createRepo() {
    const root = getRoot()
    if (!root) return

    state.busy = "create"
    state.error = ""
    render()

    try {
      const repo = await invoke("sync_create_repo", {
        root,
        provider: state.provider,
        name: state.newRepoName.trim(),
        private: true
      })
      state.notice = `已创建 ${repo.owner}/${repo.name}`
      state.view = "main"
      onChange?.()
      await refresh(true)
    } catch (err) {
      state.error = String(err)
    } finally {
      state.busy = ""
      render()
    }
  }

  function renderRepoList() {
    const head = el("div", "acct-row")
    const back = el("button", "acct-link", "← 返回")
    back.type = "button"
    back.addEventListener("click", () => {
      state.view = "main"
      state.repos = null
      render()
    })
    head.appendChild(back)
    head.appendChild(el("span", "git-sub", `${PROVIDER_LABEL[state.provider]} 的仓库`))
    box.appendChild(head)

    const repos = state.repos || []
    if (!repos.length) {
      box.appendChild(el("p", "git-none", "这个账号下没读到仓库"))
      return
    }

    const list = el("ul", "acct-repos")
    for (const repo of repos) {
      const item = el("li", "acct-repo")
      const btn = el("button", "acct-repo-btn")
      btn.type = "button"
      btn.disabled = !!state.busy
      btn.appendChild(el("span", "acct-repo-name", repo.name))
      btn.appendChild(el("span", "acct-repo-owner", repo.owner))
      if (repo.private) btn.appendChild(el("span", "acct-tag", "私有"))
      btn.addEventListener("click", () => bind(repo.owner, repo.name, repo.branch))
      item.appendChild(btn)
      list.appendChild(item)
    }
    box.appendChild(list)
  }

  function accountBar(status) {
    const bar = el("div", "acct-bar")
    bar.appendChild(el("span", "acct-dot"))
    const text = el("span", "acct-who", status.name || status.login)
    text.title = status.login
    bar.appendChild(text)
    bar.appendChild(el("span", "spacer"))

    const out = el("button", "acct-link acct-out", "退出")
    out.type = "button"
    out.disabled = !!state.busy
    out.addEventListener("click", () => logout(state.status.repo?.provider || "github"))
    bar.appendChild(out)
    return bar
  }

  function renderBound(status) {
    const repo = status.repo
    box.appendChild(accountBar({ ...status, name: `${repo.owner}/${repo.repo}` }))

    const line = el("div", "git-summary-line")
    line.appendChild(el("span", "git-branch", repo.branch || "main"))
    if (!status.compared) {
      line.appendChild(el("span", "git-tag is-quiet", "还没比对"))
    } else if (status.conflicts?.length) {
      line.appendChild(el("span", "git-tag", `${status.conflicts.length} 个冲突`))
    } else if (status.upload || status.download) {
      if (status.upload) line.appendChild(el("span", "git-tag", `↑${status.upload} 待上传`))
      if (status.download) line.appendChild(el("span", "git-tag", `↓${status.download} 待下载`))
    } else {
      line.appendChild(el("span", "git-tag is-quiet", "两边一致"))
    }

    const summary = el("div", "git-summary")
    summary.appendChild(line)
    summary.appendChild(
      el("div", "git-last", `${status.file_count} 个文件${status.last_sync ? `　上次同步 ${relative(status.last_sync)}` : ""}`)
    )
    box.appendChild(summary)

    if (status.conflicts?.length) {
      const box2 = el("div", "git-alert")
      box2.appendChild(el("b", "", "这些文件两边都改过"))
      const list = el("ul", "git-conflicts")
      for (const path of status.conflicts) list.appendChild(el("li", "", path))
      box2.appendChild(list)
      box2.appendChild(el("p", "git-alert-text", "先手动留下想要的那份，再同步。墨笺不会替你选。"))
      box.appendChild(box2)
    }

    const foot = el("div", "acct-actions")
    const pull = el("button", "git-btn", state.busy === "pull" ? "拉取中…" : "拉取")
    pull.type = "button"
    pull.disabled = !!state.busy
    pull.addEventListener("click", () => run("pull"))

    const push = el("button", "git-primary", state.busy === "push" ? "推送中…" : "推送")
    push.type = "button"
    push.disabled = !!state.busy
    push.addEventListener("click", () => run("push"))

    foot.append(pull, push)
    box.appendChild(foot)

    const refreshBtn = el("button", "acct-link", state.busy === "check" ? "检查中…" : "重新检查")
    refreshBtn.type = "button"
    refreshBtn.disabled = !!state.busy
    refreshBtn.addEventListener("click", async () => {
      state.busy = "check"
      render()
      await refresh(true)
      state.busy = ""
      render()
    })
    box.appendChild(refreshBtn)
  }

  // ---------- 对外 ----------

  /** 状态栏按钮上显示什么 */
  function summary() {
    const status = state.status
    if (!status?.logged_in) return null
    if (!status.repo) return { label: "待绑定", tone: "off" }
    if (status.conflicts?.length) return { label: `${status.conflicts.length} 个冲突`, tone: "dirty" }

    const pending = (status.upload || 0) + (status.download || 0)
    if (pending) return { label: `${pending} 处待同步`, tone: "dirty" }
    return { label: "已同步", tone: "ok" }
  }

  return {
    el: box,
    summary,
    async touch(online = false) {
      await refresh(online)
    },
    reset() {
      state.status = null
      state.login = null
      state.view = "main"
      state.error = ""
      state.notice = ""
      state.repos = null
      state.loading = true
    }
  }
}
