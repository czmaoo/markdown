# 墨笺 · 跨平台版

一套代码覆盖 **Windows / macOS / iOS / Android** 的 Markdown 编辑器。
桌面端不打包 Chromium（对比 Typora / horseMD 的 Electron），直接用系统 WebView，壳子是 Rust 写的 Tauri 2。

## macOS 实测数据（2026-10-22，M 系列 / macOS 26）

| 指标 | 墨笺 Tauri 版 | 对比 |
| --- | --- | --- |
| 安装包 | **3.5 MB**（.app）/ 2.1 MB（.dmg） | Typora 约 200 MB |
| 主进程 | 27 MB | — |
| WebContent 进程 | 98 MB | — |
| **合计常驻** | **约 125 MB** | Typora 200–500 MB；原生 Swift 版 47 MB |
| 冷启动 | 约 0.3 秒 | Typora 1–3 秒 |

> 结论：比 Electron 轻一半以上，但**打不过纯原生**。WebView 那一层（WebContent 98 MB）是省不掉的税，
> 换来的是三端一套代码。如果哪天只做 macOS，原生版仍然是更好的选择。

---

## 现在能跑什么

```bash
cd cross
npm install

npm run dev        # 浏览器里看效果（http://127.0.0.1:5199）
npm run build      # 产出 dist/，这就是 WebView 里跑的静态资源
```

桌面 / 手机端需要各自的工具链，见下一节。

---

## 技术选型

| 层 | 选择 | 为什么 |
| --- | --- | --- |
| 应用外壳 | **Tauri 2** | 系统 WebView + Rust 后端；内存约为 Electron 的 1/3，包体 3–15 MB；官方支持 iOS/Android |
| 文本引擎 | **CodeMirror 6** | 光标、输入法、撤销重做、大文档视口裁剪全交给它。自己写 contenteditable 在中文输入法下会出大事 |
| Markdown 渲染 | **自己写**（`src/markdown.js`，约 400 行） | 10 条正则 → 装饰器，和 Swift 原生版完全同一套规则 |
| 构建 | Vite | 构建产物 313 KB（gzip 102 KB），零额外运行时 |

> 为什么不用 horseMD 的 Milkdown / ProseMirror：那套东西有自己的文档模型和 schema，包体 1 MB+，
> 二次改造要顺着它的规则走。CM6 只当"文本引擎"用，语法、样式、交互全在自己手里——
> 相当于把 Swift 版里的 `NSTextView` 换成了 `EditorView`，`MarkdownHighlighter` 换成了装饰器。

---

## 目录结构

```
cross/
├── index.html              外壳：顶栏 / 编辑区 / 状态栏
├── src/
│   ├── main.js             应用逻辑：文件读写、草稿、主题、状态栏
│   ├── editor.js           CodeMirror 装配 + 编辑命令（加粗、标题、列表续行）
│   ├── markdown.js         ← 渲染内核，语法规则都在这里
│   ├── sidebar.js          文件夹树
│   ├── search.js           全局搜索面板（⌘⇧F）
│   ├── help.js             说明弹窗：快捷键 / 语法速查 / 使用提示
│   ├── git.js              版本同步面板（同步方式选择 / 账号同步 / git / 克隆）
│   ├── sync.js             账号同步：登录、选仓库、拉取 / 推送
│   ├── workspaces.js       工作区切换菜单
│   ├── welcome.js          首次打开的示例文档
│   └── style.css           纸感配色、深浅色变量、各类 md-* 样式
├── src-tauri/
│   ├── Cargo.toml          Rust 依赖与 release 优化（opt-level="s" + lto + strip）
│   ├── tauri.conf.json     窗口、构建命令、图标
│   ├── capabilities/       权限清单（默认只开 core:default）
│   ├── icons/              桌面图标（含 Windows .ico）
│   └── src/{main,lib}.rs   入口 + 读/写文件命令
│   └── src/git.rs          git 同步：调系统 git，不引 libgit2
│   └── src/sync.rs         账号同步：三方比对、快照、OAuth 流程
│   └── src/api.rs          GitHub / Gitee 的 HTTP 客户端
└── dist/                   构建产物（git 忽略）
```

---

## 桌面端 / 移动端

macOS 已跑通；Windows 和移动端还需要各自的工具链。

```bash
# 1. 装 Rust（桌面端必须，已装好可跳过）
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

# 2. 桌面开发 / 打包
npm run desktop          # 开发模式，热更新，弹出一个真窗口
npm run desktop:build    # 出 Mojian.app（约 3.5 MB）
npm run desktop:dmg      # 再包一层 dmg

# 3. 移动端（还需 Xcode 或 Android Studio）
npx tauri ios init && npm run ios
npx tauri android init && npm run android
```

## 出 Windows 安装包（GitHub Actions）

Windows 的 exe 只能在 Windows 上打，所以借 GitHub 的免费 runner。配置已经写在
`.github/workflows/build.yml` 里了。

**前提：仓库根目录必须是 `cross/` 这个目录本身。**

```bash
cd cross
git init
git add .
git commit -m "init"
git branch -M main
git remote add origin https://github.com/<你的账号>/<仓库名>.git
git push -u origin main
```

然后：

1. 打开仓库 → **Actions** → 左侧选 `build` → 右侧 **Run workflow**
2. 等 3–5 分钟，进这次运行，页面最底部 **Artifacts** 下载 `mojian-windows`
3. 解压得到 `Mojian_0.1.0_x64-setup.exe`

也可以打 tag 自动触发：

```bash
git tag v0.1.0 && git push --tags
```

> 没买代码签名，Windows 首次运行会弹 SmartScreen「Windows 已保护你的电脑」，
> 点「更多信息 → 仍要运行」即可。要去掉这个提示得买签名证书（约 3000 元/年）。

> 如果你把整个「Markdown编辑器」目录当仓库根，workflow 里每一步都要加
> `working-directory: cross`，artifact 路径也要改成 `cross/src-tauri/...`。

### macOS 上踩到的坑

- `tauri build` 自带的 dmg 打包脚本在 macOS 26 上会挂（`bundle_dmg.sh` 解析 hdiutil 输出出错）。
  `.app` 本身没问题，所以 `desktop:build` 固定用 `--bundles app`，dmg 用 `hdiutil` 手动打。
- 项目路径里有中文（`Markdown编辑器`）会让某些 shell 脚本出问题，正式发版建议放在纯 ASCII 路径下构建。
- `open -a Mojian.app --args <目录>` **不会把参数传进来**（LaunchServices 丢掉 argv）。想让应用启动即打开某个目录，
  直接跑二进制：`Mojian.app/Contents/MacOS/mojian ~/笔记`。正常双击启动会恢复上次打开的文件夹。

### 验证状态

| 项 | 状态 |
| --- | --- |
| 浏览器渲染 / 编辑器内核 | ✅ 截图逐屏核对 |
| macOS 窗口启动 | ✅ 标题「未命名.md — 墨笺」，1000×760 |
| 权限清单被 Rust 接受 | ✅ 编译通过（Tauri 会在构建期校验权限标识符） |
| `setTitle` 生效 | ✅ 窗口标题随文件变化 |
| 原生文件对话框 | ⏳ 需要用鼠标点一下确认（编译已通过，插件已注册） |
| Windows / iOS / Android | ⏳ 未构建，缺工具链 |

- Windows 安装包必须在 Windows 上打（或用 GitHub Actions 的 `windows-latest`）
- iOS 上架需要 Apple Developer 账号（99 美元/年）
- Android 上架 Google Play 一次性 25 美元；国内商店还需要软件著作权

---

## 已实现

- 标题 / 加粗 / 斜体 / 行内代码 / 删除线 / 链接 / 引用 / 列表 / 任务列表 / 代码块 / 分割线 的实时排版
- **语法标记始终隐藏**：点进文字里也不会冒出 `#`、`**` 这类源码，看到的就是排好版的样子
- **表格渲染**：`| a | b |` 会渲染成真正的表格（表头底色、边框、`:` 对齐）；渲染模式下表格是只读的，
  点它不会跳转，要改就点右下角「源码」
- **图片粘贴**：⌘V 粘截图（或把图片拖进编辑区），自动存到文档同级 `assets/` 并以时间戳命名，
  插入 `![](assets/xxx.png)` 并直接渲染成真图；独占一行的 `![]()` 才会渲染，行内图片保持链接形态
- **文件内查找** ⌘F（CodeMirror 面板，已中文化）：下一个 ⌘G、上一个 ⇧⌘G，支持正则 / 区分大小写 / 替换
- **全局搜索** ⌘⇧F：先匹配文件名和相对路径，再扫正文，结果显示命中行，↑↓ 选择、回车跳转并选中关键词
- **右下角「源码」按钮**（或 ⌘/）随时切回 Markdown 原文，纯等宽文本、无任何装饰
- 无序列表渲染成圆点、任务列表渲染成可点击的复选框、分割线渲染成真横线
- 回车自动延续列表（含有序列表自动递增），空项回车退出列表；Tab 插入四空格
- ⌘B / ⌘I / ⌘E / ⌘K、⌘1–3 设标题、⌘0 回正文
- 深浅色跟随系统，也可以手动切「跟随 / 浅色 / 深色」并记住选择
- 草稿自动存 localStorage，刷新不丢
- **桌面端原生文件对话框**：打开 / 保存 / 另存为（⇧⌘S），窗口标题跟随文件名
- **文件夹模式**：打开一个文件夹，左侧递归列出所有 `.md`，点一下直接切换；切换前会拦未保存的修改；
  下次启动自动恢复上次打开的文件夹（Rust 侧 `list_markdown_tree`，跳过 `.git` / `node_modules` 等，最多 6 层）
- **会话恢复**：关掉再开，自动回到上次打开的文件夹和文件；未保存的修改会作为「有改动」恢复（标题带 •），
  文件被删或移动时安静降级，不会崩
- **手机格式栏**：窄屏时标签栏上方多一排按钮，末尾的「⋯」能挑哪些按钮常驻（选择存 `mojian:fmtbar`）。
  全集 14 个：加粗 / 斜体 / 删除线 / 行内代码 / 链接 / 图片 / 标题 / 无序列表 / 有序列表 /
  待办 / 引用 / 代码块 / 分割线 / 表格。桌面端不显示（有快捷键）
- **正文字号可调**：状态栏「Aa」− / ＋ 逐格改（12–26px），「恢复默认」跟着断点走
  （桌面 16、窄屏 17）。字号是 `--editor-font` 变量，CodeMirror 主题直接引用它，改一处全篇生效
- **窄屏 / 手机布局**：窗口宽度 ≤ 720px 时文件树收成左侧抽屉（顶栏三条杠开合，选完文件自动收起），
  顶栏只剩「☰ · 文件名 · 打开 · 保存 · 说明」，正文放大到 15px、行距 1.95，
  文件树行高从 26px 换成 44px（虚拟滚动按同一个值算，CSS 变量和 `ROW_H` 必须一起改）
- **工作区**：一个文件夹 = 一套笔记 + 一份标签页会话 + 一个 git 仓库，顶栏或侧边栏标题点开就切；
  工作笔记和生活笔记可以各用各的仓库，切换时标签页和未保存的草稿都跟着走
- **两种同步方式**：账号同步（GitHub / Gitee OAuth 或令牌，**不用装 git**，移动端可用）
  和 git 仓库（调系统 git，支持真正的三方合并），按工作区二选一
- **版本同步**：状态栏「同步」一顿点就完事；账号同步推送时把所有改动合成一个提交，
  两边都改过的文件会停下来列出来，不会替你选
- **关闭前确认**：有未保存修改时拦下关闭动作
- 浏览器里退化为文件选择 + 下载，方便不起 Tauri 也能开发

## 工作区

一个工作区 = **一个文件夹 + 一套标签页 + 它自己的 git 仓库**。工作上的笔记和生活上的笔记
各放一个文件夹，就各有各的仓库，随时切换，互不干扰。

- 顶栏左边的「文件夹名 ▾」或者侧边栏标题，点开就是工作区列表
- 点一下就切过去；列表里那一项右边会出现 ×（只从列表移除，文件夹和文件一根汗毛都不动）
- 菜单底部「打开文件夹…」把新目录加成工作区（⌘⇧O 同效）

切换时会**把当前标签栏存进旧工作区的会话，再恢复目标工作区上次那几个标签页**。
所以没保存的草稿也跟着留在原来的工作区里，切回去还在——不需要在切换时弹一堆「是否保存」。

工作区列表存在 localStorage（`mojian:workspaces`），会话按工作区分槽
（`mojian:session:<编码后的路径>`）。老版本只有一个 `mojian:folder` 的，启动时会自动
迁移成一个工作区，并把它原来的标签页会话一并接过去。

> 为什么不用「把两个文件夹塞进同一个窗口的树里」：git 仓库是按目录边界算的，
> 树根跨了两个仓库，状态栏那个同步按钮就没法回答"我现在在同步哪个仓库"。

## 同步到 GitHub / Gitee

右下角状态栏的「同步」把整个文件夹同步到 GitHub / Gitee。
第一次点开会让你选一种方式，选完按工作区记住，之后随时能在面板里换：

| | 账号同步 | git 仓库 |
| --- | --- | --- |
| 要装 git 吗 | **不用** | 要 |
| 登录 | GitHub / Gitee 账号授权 | SSH 密钥或凭据助手 |
| 移动端 | 能用 | 用不了（手机上没有 git） |
| 冲突处理 | 检测到就停手，让你自己定 | `pull --rebase`，能自动合的部分自动合 |
| 适合 | 笔记 + 图片这种量级 | 仓库大、多人改、需要真正的合并 |

### 账号同步

**登录**：面板里点「登录 GitHub」/「登录 Gitee」，跟着浏览器走完授权就行。
GitHub 用的是设备码（比回调地址省事，桌面和手机都能用）；Gitee 走 OAuth 回调，
墨笺会在本机起一个一次性回调服务接住 code。

**选仓库**：登录后可以输入 `owner/repo`，也可以点「浏览我的仓库」从列表里挑。

**日常**：「拉取」「推送」两个按钮。推送时会把所有改动合成**一个提交**，不是每个文件一个。

**三份数据比对**：本地文件、远端文件、上次同步时的快照。判断规则很直白——
本地改了远端没改就传上去，远端改了本地没改就拉下来，**两边都改过就停手**
（列出文件名，让你自己留下想要的那份），本地删了远端也跟着删，远端删了本地也跟着删。
快照存在应用配置目录里，不写进笔记文件夹。

**要让 OAuth 真正可用，得先注册应用**（作者一次性配置，**不需要手写文件**）：

1. 面板里点「登录 GitHub」，会直接弹出配置引导（因为没配过）
2. 点「打开 GitHub 创建页」→ Application name 随便填，**勾上 Enable Device Flow** → Register
3. 把 Client ID 粘回面板 →「保存并登录」

Gitee 同理，只是多一个 Client Secret，回调地址固定填 `http://127.0.0.1:45678/callback`。

配置存在应用配置目录的 `oauth.json`（macOS 是
`~/Library/Application Support/com.mojian.editor/oauth.json`），只在本机，
不会跟着笔记同步出去。想手动编辑也可以：

```json
{
  "github_client_id": "Iv1.xxxxxxxx",
  "gitee_client_id": "xxxxxxxx",
  "gitee_client_secret": "xxxxxxxx",
  "gitee_redirect": "http://127.0.0.1:45678/callback"
}
```

也可以用环境变量 `MOJIAN_GITHUB_CLIENT_ID` / `MOJIAN_GITEE_CLIENT_ID` /
`MOJIAN_GITEE_CLIENT_SECRET` 覆盖，调试时方便。

**没配 OAuth 也能用**：面板里有「改用访问令牌登录」，粘一个 Personal Access Token
（GitHub 勾 `repo`，Gitee 勾 `projects`）就行。令牌和授权都存在配置目录的
`credentials.json`，文件权限 600。

### git 仓库

选 git 方式后，面板会把整个文件夹当成一个 git 仓库，笔记和图片一起传。

**前提：这台电脑上得装 git。** 同步是直接调系统 git 的（理由见下面「几个实现决定」），
没装就用不了——面板会说明原因，而且一开始就会推荐你用账号同步。
macOS 一般自带（首次 `git --version` 会引导装「命令行开发者工具」）；
Windows 需要自己去 git-scm.com 装。找 git 的时候不只看 PATH，还会试
`/opt/homebrew/bin`、`/usr/local/bin`、`C:\Program Files\Git` 这些常见位置——
从 Finder 启动的 GUI 进程只拿到最小 PATH，光靠 PATH 会漏掉 Homebrew 装的那份。

**第一次（这台电脑上已经有笔记）**

1. 先在 GitHub / Gitee 建一个**空仓库**——别勾「初始化 README」，本地已经有内容了
2. 墨笺里打开笔记文件夹 → 点右下角「未同步」
3. 填仓库地址（GitHub / Gitee 各一个，也可以只填一个）→「创建仓库并同步」

SSH 地址（`git@github.com:用户名/笔记.git`）最省事，配好密钥就不用每次输密码。
HTTPS 地址也行，但第一次要在终端 `git push` 一次，把凭据存进系统钥匙串——
GUI 进程没有终端，遇到要输密码只会失败。**操作失败时面板会原样显示 git 的报错**，
照着提示在终端跑一次通常就好了（SSH 密钥没配、仓库不存在、网络不通都会分开提示）。

**换台电脑**

点「同步」→「在新电脑上克隆一份」，填地址、选保存位置，拉下来的文件夹会自动打开。

**日常**

点一下「同步」＝ 保存所有未保存的标签页 → 提交 → `pull --rebase` → 推送到两个远端。
面板里能看到待提交的文件、领先 / 落后几个提交、最近一次提交。

拉取之后如果远端有新内容，没改动的标签页会自动重新读盘；**有未保存改动的标签页绝不动**，
避免把人正在写的东西覆盖掉。

**冲突**

两边改了同一处时不做自动合并：中止 rebase、回滚到同步前，并列出冲突文件。
仓库不会卡在 rebase 状态里，本地内容也不会被覆盖，去终端或者别的工具解决完再同步就行。

**几个实现决定**

- 直接调系统 git（`git.rs`），不引 libgit2：省 1–2 MB，SSH 密钥和凭据助手直接复用用户已经配好的
- 远端固定叫 `github` / `gitee`，`github` 是主远端；**只从主远端拉取**，两个都拉会变成两条历史线
- 所有调用都设 `GIT_TERMINAL_PROMPT=0`，避免 GUI 进程卡在等密码
- 单元测试覆盖了解析、双远端推送、跨机拉取、冲突回滚、远端已有 README 等场景（`cargo test --lib git::`）

## 权限说明

`src-tauri/capabilities/default.json` 里只开了四项：

| 权限 | 用途 |
| --- | --- |
| `core:default` | 窗口、事件等基础能力 |
| `core:window:allow-set-title` | 标题栏显示文件名 |
| `core:window:allow-destroy` | 确认放弃修改后真正关闭窗口 |
| `dialog:default` | 原生打开 / 保存 / 提示框 |

文件读写走的是自建的 Rust 命令（`read_text_file` / `write_text_file`），**没有开放 `fs` 插件权限**——
因为一旦开了 fs 插件就要配作用域（scope），而编辑器本来就要读写用户任意选中的文件，不如自己写两条命令，权限面更小。

## 还没做

1. 拖 `.md` 文件进窗口打开（Tauri 需要监听 `drag-drop` 事件，不是 HTML5 那套）
2. 数学公式 / Mermaid
3. 多标签、大纲（文件夹树已经做了）
4. 移动端要专门处理软键盘顶起、安全区域、手势滚动
5. 最近打开列表（会话恢复已经做了）

> 表格的限制：必须是带前导 `|` 的标准写法；单元格里只解析行内代码 / 加粗 / 删除线 / 链接，
> 不支持单元格内换行和嵌套表格（真要这些就得上 ProseMirror 那种文档模型了）。

---

## 和 Swift 原生版的关系

`../墨笺.app` 是 macOS 原生版（47 MB 常驻内存），它的价值是**验证了渲染规则和排版参数**：

- 10 条正则规则原样搬到 `markdown.js`
- 配色（纸感 + 朱红）搬到 CSS 变量
- 排版参数（正文 16px、行距 5、代码块圆角 6、内边距 9）搬到 CSS

代码不能复用，但设计决策可以。两个版本可以并行维护，也可以等跨平台版稳定后放弃原生版。
