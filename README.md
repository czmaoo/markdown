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
│   ├── welcome.js          首次打开的示例文档
│   └── style.css           纸感配色、深浅色变量、各类 md-* 样式
├── src-tauri/
│   ├── Cargo.toml          Rust 依赖与 release 优化（opt-level="s" + lto + strip）
│   ├── tauri.conf.json     窗口、构建命令、图标
│   ├── capabilities/       权限清单（默认只开 core:default）
│   ├── icons/              桌面图标（含 Windows .ico）
│   └── src/{main,lib}.rs   入口 + 读/写文件命令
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
- **关闭前确认**：有未保存修改时拦下关闭动作
- 浏览器里退化为文件选择 + 下载，方便不起 Tauri 也能开发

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
