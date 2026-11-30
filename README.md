# 墨笺 · Mojian

![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-4B5563)
![tauri](https://img.shields.io/badge/Tauri-2-24C8DB)
![codemirror](https://img.shields.io/badge/CodeMirror-6-D97757)
![license](https://img.shields.io/badge/license-MIT-2EA44F)

墨笺是一个轻量的跨平台 Markdown 编辑器。它把 Markdown 当纸来写：标题、列表、表格、图片在正文里直接排版好，语法标记默认隐藏；需要看原文时，一键切回源码。

桌面端使用 **Tauri 2 + 系统 WebView**，文本引擎是 **CodeMirror 6**，Markdown 渲染是一套自己写的装饰器。不内置浏览器内核，安装包通常在几 MB 量级。

> 当前版本 0.1.0，功能仍在迭代，欢迎试用和反馈。

## 下载

前往 [Releases](../../releases) 下载安装包。目前 CI 自动产出 Windows（NSIS）安装包；macOS / Linux 可以按下面的「构建」自行打包。

> 安装包没有代码签名，Windows 首次运行可能弹 SmartScreen，点「更多信息 → 仍要运行」即可。

## 界面

![渲染模式](预览-渲染模式.png)

| 文件树 | 全局搜索 |
| :---: | :---: |
| ![文件树](预览-文件树.png) | ![全局搜索](预览-全局搜索.png) |

| 表格渲染 | 源码模式 |
| :---: | :---: |
| ![表格](预览-表格.png) | ![源码模式](预览-源码模式.png) |

| 图片渲染 | 说明与快捷键 |
| :---: | :---: |
| ![图片渲染](预览-粘贴图片.png) | ![说明与快捷键](预览-说明.png) |

## 特性

### 写作

- **实时排版**：标题、加粗、斜体、删除线、行内代码、链接、引用、有序 / 无序列表、任务列表、代码块、分割线、表格。
- **语法标记始终隐藏**：光标点进正文也不会冒出 `#`、`**`、`-`；要看原文就点右下角「源码」或按 `⌘/` / `Ctrl+/`。
- **表格**：标准 `| a | b |` 写法会渲染成带表头、边框和对齐方式的表格。渲染态是只读的，改表格切到源码模式；单元格里支持行内代码、加粗、删除线和链接，不支持单元格内换行与嵌套表格。
- **任务列表**：方框可以直接点击勾选。
- **图片**：`⌘V` 粘贴截图、把图片拖进编辑区，或用格式栏选择图片，都会存到文档同级的 `assets/` 目录，以时间戳命名，并插入 `![](assets/xxx.png)`。独占一行的图片渲染成真图，行内图片保持链接形态。文档还没保存时会提示先保存。
- **链接**：按住 `⌘` / `Ctrl` 点击超链接或裸网址，用系统默认浏览器打开。
- **输入习惯**：回车自动延续列表（有序列表自动递增），空项回车退出列表；`Tab` 插入四个空格；`⌥↑` / `⌥↓`（Windows 为 `Alt+↑` / `Alt+↓`）整行移动。
- **阅读体验**：主题「跟随 / 浅色 / 深色」三态，正文字号 12–26 可调，状态栏显示字数（中文按字 + 英文按词）。
- **窄屏布局**：窗口变窄时文件树收进左侧抽屉，标签栏上方出现 14 个格式按钮；哪些按钮常驻可以在「⋯」里自选。

### 文件与工作区

- **单文件 / 文件夹**：支持 `.md`、`.markdown`、`.mdown`、`.txt`。打开文件夹后左侧递归扫描（最多 6 层），跳过隐藏目录和 `.git`、`node_modules`、`target`、`dist` 等目录。
- **多标签页**：同一个文件只会开一个标签；未保存的标签带圆点；中键关闭；右键可以关闭其他 / 左侧 / 右侧标签；`⌃Tab` 循环切换。
- **文件管理**：文件树标题栏的「＋」或右键新建文件 / 文件夹、重命名、删除到系统废纸篓、在访达 / 资源管理器中显示。
- **外部改动同步**：在访达 / 资源管理器里新建、改名或删除文件后，切回窗口会自动刷新；窗口一直开着时也会低频检查（目录指纹没变就不重扫）。标题栏的「↻」可手动刷新。
- **工作区**：一个文件夹 = 一个工作区 + 一套标签页会话 + 一份同步配置。工作笔记和生活笔记可以各用各的目录和仓库，切换时未保存的草稿留在各自工作区，切回来还在。
- **会话恢复**：退出再打开，自动恢复上次的工作区、标签页和未保存正文；文件被删除或移动时会安静跳过，不阻塞启动。
- **草稿**：正文停止输入约 0.5 秒后写入 localStorage。草稿不等于保存，磁盘上的文件不会被悄悄改动。
- **关闭保护**：有未保存修改时拦截关闭；批量关标签只确认一次。

### 搜索

- **文件内查找** `⌘F` / `Ctrl+F`：CodeMirror 搜索面板，支持下一个 / 上一个、正则、区分大小写和替换。
- **跨文件搜索** `⇧⌘F` / `Ctrl+Shift+F`：先匹配文件夹名和文件名，再扫描正文；结果显示命中行，`↑` `↓` 选择，回车跳转并选中关键词。
- **跳到指定行** `⌘⌥G` / `Ctrl+Alt+G`。
- 跨文件搜索会缓存索引 2 秒，连续输入时只在内存里比对；单次最多索引 4000 个文件，正文缓存上限 32 MB。

### 同步

状态栏右下角的「同步」把当前工作区同步到 GitHub / Gitee。第一次使用时选择一种方式，之后按工作区记住：

| | 账号同步 | git 仓库 |
| --- | --- | --- |
| 需要安装 git | 不需要 | 需要 |
| 登录方式 | GitHub / Gitee 账号授权，或用访问令牌 | SSH 密钥或系统凭据 |
| 移动端 | 可用 | 不可用 |
| 冲突处理 | 检测到两边都改过就停手，列出文件由你决定 | `pull --rebase`，能自动合并的先合并 |
| 适合 | 笔记 + 图片这种量级 | 仓库较大、多人修改、需要完整合并能力 |

**账号同步**直接调用 GitHub / Gitee 的 HTTP API：

- GitHub 使用设备码登录，Gitee 使用 OAuth 回调（本机一次性回调服务），也支持粘贴 Personal Access Token。
- 可以输入 `owner/repo`，也可以浏览自己的仓库列表；还能直接创建空仓库。
- 推送时把所有改动合成一个提交。
- 用「本地文件 / 远端文件 / 上次同步快照」三方比对：只有一边改了就直接同步，两边都改过就停下来列给你。快照存在应用配置目录，不写进笔记文件夹。
- 凭据也存在应用配置目录，不随笔记同步出去。

**git 仓库**直接调用系统 git，复用你已经配好的 SSH 密钥和凭据助手：

- 远端固定为 `github` / `gitee`，`github` 是主远端；只从主远端拉取，避免两条历史线。
- 日常同步 = 保存所有未保存标签页 → 提交 → `pull --rebase` → 推送。
- 两边改了同一处时中止 rebase 并回滚到同步前，列出冲突文件，不会把仓库卡在 rebase 状态。
- 换电脑时可以「在新电脑上克隆一份」。
- 所有 git 子进程都设置 `GIT_TERMINAL_PROMPT=0`，避免 GUI 进程卡在等密码。

### 平台

| 平台 | 状态 |
| --- | --- |
| Windows 10 / 11 | 已适配；CI 产出 NSIS 安装包并发布到 Releases |
| macOS | 已适配；产出 `.app` / `.dmg` |
| Linux | 可构建；需要 WebKitGTK 等系统依赖，CI 暂未覆盖 |
| iOS / Android | 保留 Tauri 2 移动端构建入口；需要 Xcode / Android Studio，尚未在真机上完整验证 |

## 快捷键

macOS 下 `⌘` 对应 Windows / Linux 的 `Ctrl`，`⇧` 对应 `Shift`，`⌥` 对应 `Alt`。

| 操作 | macOS | Windows / Linux |
| --- | --- | --- |
| 新建标签页 | `⌘N` / `⌘T` | `Ctrl+N` / `Ctrl+T` |
| 打开文件 | `⌘O` | `Ctrl+O` |
| 打开文件夹 | `⇧⌘O` | `Ctrl+Shift+O` |
| 保存 / 另存为 | `⌘S` / `⇧⌘S` | `Ctrl+S` / `Ctrl+Shift+S` |
| 关闭标签页 | `⌘W` | `Ctrl+W` |
| 切换标签页 | `⌃Tab` / `⌃⇧Tab` | `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| 加粗 / 斜体 / 行内代码 | `⌘B` / `⌘I` / `⌘E` | `Ctrl+B` / `Ctrl+I` / `Ctrl+E` |
| 删除线 | `⌥⇧5` | `Alt+Shift+5` |
| 一级 / 二级 / 三级标题 | `⌘1` / `⌘2` / `⌘3` | `Ctrl+1` / `Ctrl+2` / `Ctrl+3` |
| 正文（清除标题） | `⌘0` | `Ctrl+0` |
| 整行上移 / 下移 | `⌥↑` / `⌥↓` | `Alt+↑` / `Alt+↓` |
| 删除整行 | `⇧⌘K` | `Ctrl+Shift+K` |
| 文件内查找 | `⌘F` | `Ctrl+F` |
| 下一个 / 上一个 | `⌘G` / `⇧⌘G` | `Ctrl+G` / `Ctrl+Shift+G` |
| 跨文件搜索 | `⇧⌘F` | `Ctrl+Shift+F` |
| 跳到指定行 | `⌘⌥G` | `Ctrl+Alt+G` |
| 渲染 / 源码切换 | `⌘/` | `Ctrl+/` |
| 打开说明 | `⌘?` | `Ctrl+?` |

## 快速开始

### 环境

- Node.js 20 以上（建议 22 LTS）
- Rust stable（`rustup` 安装，1.77 以上）——只在跑桌面端时需要
- macOS：Xcode Command Line Tools（`xcode-select --install`）
- Windows：Microsoft C++ Build Tools（勾选「使用 C++ 的桌面开发」）和 WebView2 Runtime（Windows 11 通常自带）
- Linux：参考 [Tauri 2 的 Linux 依赖说明](https://v2.tauri.app/start/prerequisites/) 安装 WebKitGTK 等系统包

### 跑起来

```bash
npm install

# 浏览器里开发、调样式
npm run dev            # http://127.0.0.1:5199

# 桌面窗口（需要 Rust）
npm run desktop
```

浏览器模式没有本地文件系统能力：打开文件退化为文件选择 + 下载，图片以内联 data URL 显示。调界面和渲染够用，完整的文件读写、文件夹树和同步需要跑桌面端。

### 构建

```bash
npm run build                     # 前端产物 dist/

npm run desktop:build             # macOS：.app
npm run desktop:dmg               # macOS：.dmg（调用 hdiutil）

npx tauri build --bundles nsis    # Windows：NSIS 安装包
npx tauri build                   # Linux：按本机依赖产出 deb / rpm / AppImage
```

macOS 的 `.app` 已经可用，dmg 打包脚本在部分新版 macOS 上可能受系统自带 `bundle_dmg.sh` 影响，所以 `desktop:dmg` 直接用 `hdiutil` 手工打包。

### Windows 安装包与 CI

Windows 的 exe 只能在 Windows 上打。仓库里的 [`.github/workflows/build.yml`](.github/workflows/build.yml) 已经配好：

- 手动触发（Actions → build → Run workflow）
- push 到 `main`
- 打 `v*` 标签

**推 `v*` 标签会自动创建 GitHub Release，并把 NSIS 安装包上传到该 Release 的 Assets**；手动触发和 push 到 `main` 只在 Actions 的 Artifacts 里留产物，不会发版。

发布一个版本：

1. 把 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 三处版本号改成同一个值，提交并推送。
2. 打标签并推送：

   ```bash
   git tag v0.1.0
   git push origin v0.1.0
   ```

3. Actions 跑完后，仓库的 Releases 页面会出现 `v0.1.0`，Assets 里有 `Mojian_0.1.0_x64-setup.exe`，其他人可以直接下载安装。

没有本地 git 也可以在 GitHub 网页上操作：Releases → **Draft a new release** → 创建并发布 `v0.1.0` 标签，标签推送后会触发 workflow，安装包会自动补进这个 Release。

需要 macOS 包时，把 workflow 里被注释的 `macos` job 打开；macOS 产物未签名 / 未公证，首次打开需要在「系统设置 → 隐私与安全性」里允许。

### 移动端

```bash
npx tauri ios init
npm run ios

npx tauri android init
npm run android
```

需要 Xcode 或 Android Studio。移动端目前只做到「能构建」，软键盘、安全区域和手势还没有专门打磨。

## 项目结构

```text
.
├── index.html                  应用外壳：顶栏、编辑区、标签栏、状态栏
├── src/
│   ├── main.js                 应用逻辑：标签页、工作区、文件读写、会话、主题、字号
│   ├── editor.js               CodeMirror 装配、编辑命令、图片粘贴 / 拖入、链接点击
│   ├── markdown.js             渲染内核：行级 / 行内规则、表格和图片块
│   ├── sidebar.js              文件树、右键菜单、重命名
│   ├── search.js               跨文件搜索面板
│   ├── formatbar.js            窄屏格式栏
│   ├── workspaces.js           工作区菜单
│   ├── sync.js                 账号同步界面与流程
│   ├── git.js                  git 仓库同步界面与流程
│   ├── help.js                 快捷键 / 语法 / 使用提示
│   ├── welcome.js              首次打开的示例文档
│   └── style.css               纸感配色、深浅色变量、各类 md-* 样式
├── src-tauri/
│   ├── src/main.rs             入口
│   ├── src/lib.rs              文件命令、目录扫描、全局搜索、原生菜单
│   ├── src/git.rs              git 同步实现
│   ├── src/sync.rs             账号同步：三方比对、快照、OAuth
│   ├── src/api.rs              GitHub / Gitee HTTP 客户端
│   ├── capabilities/           权限清单
│   ├── icons/                  应用图标
│   └── tauri.conf.json         窗口、构建、打包配置
├── .github/workflows/build.yml Windows 安装包 CI
├── package.json
└── vite.config.js
```

## 实现说明

**编辑器里始终是 Markdown 原文。** 渲染不生成 HTML 文档模型，而是用一组正则找出语法区间，给 CodeMirror 挂 Decoration：该藏的标记换成空 widget，该有的样式挂到行或文字上；表格和独占一行的图片是块级 widget。源码模式只是把装饰关掉，两种模式共享同一份文本和撤销历史，不存在 HTML 与 Markdown 来回转换。

**文本引擎只做文本引擎。** CodeMirror 6 负责光标、输入法、撤销重做、大文档视口裁剪和查找面板；标题层级、列表圆点、任务框、表格样式全部由 `markdown.js` 控制，规则集中，改起来不用顺着框架的文档模型走。

**标签页按工作区保存。** 会话存在 localStorage：已保存的文件只存路径，下次从磁盘读；未保存的正文连文本一起存。切换工作区不弹「是否保存」，旧工作区的脏标签留在自己的会话里。同步拉取后只重读没有本地改动的标签页，脏标签绝不被覆盖。

**同步分两条路。** 账号同步走 GitHub / Gitee 的 HTTP API，用本地、远端、快照三方比对，不需要 git；git 模式直接调系统 git，保留 SSH 密钥、凭据助手和真正的合并能力。两条路的冲突策略都偏保守：不确定时停下来，让人决定。

**权限面尽量小。** `src-tauri/capabilities/default.json` 只开四项：`core:default`、`core:window:allow-set-title`、`core:window:allow-destroy`、`dialog:default`。文件读写走自建的 Rust 命令，没有开放 `fs` 插件；删除走系统废纸篓；`open_url` 只放行 `http` / `https` / `mailto`；图片以 data URL 渲染，省掉 asset 协议和路径作用域。

**平台细节。** Windows 起 git 等子进程时加 `CREATE_NO_WINDOW`，避免黑框连闪；macOS 保留原生菜单但设为自动隐藏，因为剪贴板快捷键要靠菜单 selector；目录扫描和全局搜索放在后台线程，几万个文件也不会卡住界面。

## 已知限制

- 数学公式（KaTeX）和 Mermaid 还没做。
- 代码块只有等宽排版和底色，没有语法高亮。
- 没有大纲 / 目录视图。
- 不能把 `.md` 文件直接拖进窗口打开（图片可以拖入）。
- 没有导出 PDF / HTML / 图片。
- 表格只支持标准 `|` 写法，单元格不支持换行和嵌套表格。
- 没有自动保存到磁盘；草稿只存在 localStorage。
- 文件树最多 6 层，跨文件搜索最多索引 4000 个文件。
- iOS / Android 还没有在真机上完整验证。

## 参与

- 发现 bug 或有建议，欢迎开 issue，附上系统、版本和复现步骤。
- 较大的改动先开 issue 对齐方向，再提 PR。
- 改 Rust 侧后建议跑一遍：

  ```bash
  cd src-tauri
  cargo test --lib
  ```

- 改前端后至少跑一次 `npm run build`。

## 致谢

墨笺构建在 [Tauri](https://tauri.app/)、[CodeMirror](https://codemirror.net/)、[Vite](https://vite.dev/) 等开源项目之上。

## 许可证

[MIT](LICENSE) © 2026 窗枝猫

简单说：可以自由使用、修改、分发，包括商业用途，保留版权声明即可，软件不提供任何担保。
