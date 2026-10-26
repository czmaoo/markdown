//! Git 同步：直接调系统装的 git，不引入 libgit2。
//!
//! 三个理由：
//! 1. 体积。libgit2 静态链接进去至少 1–2 MB，`git2` crate 还会拖一堆 C 依赖。
//! 2. 认证。SSH 密钥、凭据助手这些用户早就配好了，重新实现一遍没有意义。
//! 3. 行为一致。用户终端里 `git push` 能成，这里就能成。
//!
//! 约定：
//! - 远端固定叫 `github` / `gitee`，`github` 优先当主远端（拉取只用主远端，
//!   两个都拉会变成两条互不相干的历史线）
//! - 拉取一律 `--rebase --autostash`；冲突了就 `rebase --abort` 回滚，
//!   绝不给用户留一个半截 rebase 状态——那个状态普通人根本退不出来
//! - 所有调用都设 `GIT_TERMINAL_PROMPT=0`：GUI 进程没有终端，
//!   等密码输入等于永久卡死

use serde::Serialize;
use std::path::Path;
use std::sync::OnceLock;

use crate::background_command;

/// 新建仓库时写进去的忽略规则，只挡系统垃圾文件，别替用户决定该忽略什么
const GITIGNORE: &str = ".DS_Store\nThumbs.db\ndesktop.ini\n*.swp\n*~";

#[derive(Serialize)]
pub struct GitRemote {
    name: String,
    url: String,
    /// 显示用的名字：GitHub / Gitee / 其它域名
    label: String,
}

#[derive(Serialize, Debug)]
pub struct GitFile {
    path: String,
    /// new / mod / del / conflict
    kind: String,
}

#[derive(Serialize)]
pub struct GitStatus {
    /// 这台机器上有没有 git
    installed: bool,
    version: String,
    /// 仓库根目录；不是仓库时为 None
    repo: Option<String>,
    branch: String,
    /// 上游，形如 `github/main`；没设过就是 None
    upstream: Option<String>,
    ahead: u32,
    behind: u32,
    remotes: Vec<GitRemote>,
    changes: Vec<GitFile>,
    last_message: String,
    /// 最后一次提交的时间（Unix 秒）；0 表示没有提交。
    /// 不直接要 git 的相对时间——那玩意跟着系统语言走，GUI 进程里只会吐出英文
    last_time: i64,
}

impl GitStatus {
    fn empty(installed: bool, version: String) -> Self {
        Self {
            installed,
            version,
            repo: None,
            branch: String::new(),
            upstream: None,
            ahead: 0,
            behind: 0,
            remotes: Vec::new(),
            changes: Vec::new(),
            last_message: String::new(),
            last_time: 0,
        }
    }
}

#[derive(Serialize)]
pub struct SyncReport {
    ok: bool,
    /// 干了什么，按顺序
    steps: Vec<String>,
    error: Option<String>,
    /// 冲突的文件（已回滚）
    conflicts: Vec<String>,
    status: GitStatus,
}

// ---------------- 调 git ----------------

/// 找可用的 git。
///
/// 关键是**不能只靠 PATH**：从 Finder / 开始菜单启动的 GUI 进程拿到的是
/// launchd 给的最小 PATH（macOS 上只有 /usr/bin:/bin:/usr/sbin:/sbin），
/// 用 Homebrew 装 git 的人（/opt/homebrew/bin）在那里根本找不到。
/// 所以 PATH 里没有就挨个试常见安装位置，找到哪个用哪个，进程内缓存一次。
fn git_bin() -> &'static str {
    static BIN: OnceLock<String> = OnceLock::new();

    BIN.get_or_init(|| {
        let candidates: &[&str] = if cfg!(windows) {
            &[
                "git",
                r"C:\Program Files\Git\cmd\git.exe",
                r"C:\Program Files (x86)\Git\cmd\git.exe",
                r"C:\Program Files\Git\bin\git.exe",
            ]
        } else {
            &[
                "git",
                "/opt/homebrew/bin/git", // Apple Silicon 的 Homebrew
                "/usr/local/bin/git",    // Intel 的 Homebrew / 官方安装包
                "/usr/bin/git",          // 系统自带（需要装命令行工具）
                "/opt/local/bin/git",    // MacPorts
            ]
        };

        for candidate in candidates {
            let works = background_command(candidate)
                .arg("--version")
                .output()
                .map(|out| out.status.success())
                .unwrap_or(false);
            if works {
                return candidate.to_string();
            }
        }

        // 一个都没有也返回 "git"，让后面的报错里出现正常的命令名
        "git".to_string()
    })
}

fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = background_command(git_bin())
        .args(args)
        .current_dir(dir)
        // 没终端可问，别等；凭据助手 / ssh-agent 该有的自然会成功
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "这台电脑上没装 git，同步功能用不了。\n\
                 macOS：终端里跑一次 git --version，按提示装「命令行开发者工具」\n\
                 Windows：去 git-scm.com 下载安装"
                    .to_string()
            } else {
                format!("调用 git 失败：{e}")
            }
        })?;

    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim_end().to_string())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(friendly_error(&stderr))
    }
}

/// 把 git 的英文报错翻成能照着做的中文。
/// 没命中就原样返回——原文比「同步失败」有用得多。
fn friendly_error(raw: &str) -> String {
    let low = raw.to_lowercase();
    let hint = if low.contains("could not resolve host") || low.contains("network is unreachable") {
        "连不上服务器，检查网络"
    } else if low.contains("permission denied (publickey)") {
        "SSH 密钥没配好。先在终端跑一次 git push，确认能推上去，再回来同步"
    } else if low.contains("host key verification failed") {
        "第一次连这台服务器，需要先在终端确认一次指纹"
    } else if low.contains("authentication failed")
        || low.contains("could not read username")
        || low.contains("terminal prompts disabled")
    {
        "服务器要密码，但这个窗口没法输入。先在终端跑一次 git push 把凭据存进系统钥匙串"
    } else if low.contains("repository not found") {
        "仓库不存在或没有权限。检查地址有没有拼错，仓库是不是私有的"
    } else if low.contains("non-fast-forward")
        || low.contains("fetch first")
        || low.contains("rejected")
    {
        "远端有你本地没有的提交，先拉取再推送"
    } else if low.contains("not a git repository") {
        "这个文件夹还不是 git 仓库"
    } else if low.contains("please tell me who you are") {
        "还没配 git 用户名和邮箱。先在终端跑：\n\
         git config --global user.name \"你的名字\"\n\
         git config --global user.email \"你的邮箱\""
    } else {
        return raw.to_string();
    };
    format!("{hint}\n\n{raw}")
}

fn is_repo(dir: &Path) -> bool {
    git(dir, &["rev-parse", "--is-inside-work-tree"])
        .map(|s| s.trim() == "true")
        .unwrap_or(false)
}

/// 一次问完两件事：是不是工作区、仓库根在哪。
///
/// 拆成两条 `rev-parse` 就是两次进程创建；Windows 上一次 CreateProcess 三四十
/// 毫秒，刷新状态时这种开销全落在用户等待里。不是仓库时整条命令会失败，
/// 返回 None 就够了。
fn work_tree(dir: &Path) -> Option<String> {
    let out = git(dir, &["rev-parse", "--is-inside-work-tree", "--show-toplevel"]).ok()?;
    let mut lines = out.lines();
    if lines.next()?.trim() != "true" {
        return None;
    }
    Some(lines.next().unwrap_or("").trim().to_string())
}

/// `git --version` 每次刷新都问一遍没有意义，进程内缓存。
/// 顺带用它判断这台机器装没装 git。
fn git_version() -> Option<String> {
    static VERSION: OnceLock<String> = OnceLock::new();
    if let Some(v) = VERSION.get() {
        return Some(v.clone());
    }

    // 不设 cwd：当前目录可能已经被删了、或者挂在掉线的网络盘上，
    // 那是路径的问题，跟 git 装没装无关
    let out = background_command(git_bin()).arg("--version").output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() {
        return None;
    }
    // 只在成功时落缓存：用户刚装完 git 回来点一下刷新就该认出来，不用重启
    let _ = VERSION.set(text.clone());
    Some(text)
}

fn branch_of(dir: &Path) -> String {
    git(dir, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap_or_default()
}

fn parse_remotes(text: &str) -> Vec<GitRemote> {
    let mut out: Vec<GitRemote> = Vec::new();
    for line in text.lines() {
        // github\tgit@github.com:me/notes.git (fetch)
        if !line.ends_with("(fetch)") {
            continue;
        }
        let mut parts = line.split_whitespace();
        let (Some(name), Some(url)) = (parts.next(), parts.next()) else {
            continue;
        };
        if out.iter().any(|r| r.name == name) {
            continue;
        }
        out.push(GitRemote {
            name: name.to_string(),
            url: url.to_string(),
            label: remote_label(url),
        });
    }
    out
}

fn remote_label(url: &str) -> String {
    let low = url.to_lowercase();
    if low.contains("github.com") {
        "GitHub".to_string()
    } else if low.contains("gitee.com") {
        "Gitee".to_string()
    } else if low.contains("gitlab") {
        "GitLab".to_string()
    } else if low.contains("gitcode") {
        "GitCode".to_string()
    } else {
        // 自建服务器就把域名亮出来
        host_of(url)
    }
}

fn host_of(url: &str) -> String {
    let without_user = match url.split_once('@') {
        Some((_, rest)) => rest, // git@host:path
        None => url,
    };
    let after_scheme = match without_user.split_once("://") {
        Some((_, rest)) => rest,
        None => without_user,
    };

    let host = after_scheme.split([':', '/']).next().unwrap_or("");
    if !host.is_empty() {
        return host.to_string();
    }

    // file:///tmp/笔记.git 这种没有域名，用最后一段当名字
    after_scheme
        .rsplit('/')
        .find(|s| !s.is_empty())
        .unwrap_or("远端")
        .trim_end_matches(".git")
        .to_string()
}

/// `git status --porcelain=v2 --branch` 的解析结果
struct Porcelain {
    branch: String,
    upstream: Option<String>,
    ahead: u32,
    behind: u32,
    changes: Vec<GitFile>,
}

impl Porcelain {
    fn empty() -> Self {
        Self {
            branch: String::new(),
            upstream: None,
            ahead: 0,
            behind: 0,
            changes: Vec::new(),
        }
    }
}

/// 从 porcelain v2 里取第 `n` 个空格分隔字段之后的全部内容。
///
/// 路径里能带空格，所以不能用 `nth(n)` 只取一个字段；改名行（`2 ...`）后面
/// 跟的是 `path\t原路径`，只要 tab 前面那截。
fn field_path(line: &str, n: usize) -> String {
    let joined = line.split(' ').skip(n).collect::<Vec<_>>().join(" ");
    joined.split('\t').next().unwrap_or("").trim().to_string()
}

/// 把 `XY` 映射成前端认的四种状态。
///
/// X 是暂存区、Y 是工作区，任一侧是 D 就算删除、A 就算新增；改名 / 修改都归到 mod。
fn change_kind(xy: &str) -> &'static str {
    if xy.contains('U') || xy == "AA" || xy == "DD" {
        "conflict"
    } else if xy.contains('D') {
        "del"
    } else if xy.contains('A') {
        "new"
    } else {
        "mod"
    }
}

/// 一次 `git status --porcelain=v2 --branch` 就能拿到分支、上游、领先落后和改动列表。
///
/// 以前这些是五条命令分头问的（rev-parse × 4 + status + rev-list），每次都起一个
/// git 进程；Windows 上光进程创建就得两百多毫秒，还会带出一串控制台窗口。
///
/// 输出长这样：
/// ```text
/// # branch.oid 6f2a...
/// # branch.head main
/// # branch.upstream github/main
/// # branch.ab +1 -0
/// 1 .M N... 100644 100644 100644 3b5c... 3b5c... 日记/十月.md
/// 2 R. N... 100644 100644 100644 abc... abc... R100 新.md\t旧.md
/// u UU N... 100644 100644 100644 100644 aaa... bbb... ccc... 冲突.md
/// ? 新笔记.md
/// ```
fn parse_porcelain_v2(text: &str) -> Porcelain {
    let mut out = Porcelain::empty();

    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("# branch.head ") {
            let name = rest.trim();
            // detached HEAD 时 git 给的是 (detached)，沿用 rev-parse 的叫法
            out.branch = if name == "(detached)" {
                "HEAD".to_string()
            } else {
                name.to_string()
            };
            continue;
        }
        if let Some(rest) = line.strip_prefix("# branch.upstream ") {
            let name = rest.trim();
            if !name.is_empty() {
                out.upstream = Some(name.to_string());
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("# branch.ab ") {
            // `+领先 -落后`
            for token in rest.split_whitespace() {
                if let Some(n) = token.strip_prefix('+') {
                    out.ahead = n.parse().unwrap_or(0);
                } else if let Some(n) = token.strip_prefix('-') {
                    out.behind = n.parse().unwrap_or(0);
                }
            }
            continue;
        }
        if line.starts_with("# ") {
            continue;
        }

        // 剩下的都是改动行，首字符区分类型
        let (kind, path) = match line.chars().next() {
            Some('?') => ("new", field_path(line, 1)),
            // 未合并（冲突）：u XY sub m1 m2 m3 mW h1 h2 h3 path
            Some('u') => ("conflict", field_path(line, 10)),
            // 普通改动：1 XY sub mH mI mW hH hI path
            // 改名/复制：2 XY sub mH mI mW hH hI Xscore path\t原路径
            Some('1') | Some('2') => {
                let xy = line.split(' ').nth(1).unwrap_or("");
                let at = if line.starts_with('2') { 9 } else { 8 };
                (change_kind(xy), field_path(line, at))
            }
            // `!` 是被忽略的文件，不关心
            _ => continue,
        };

        if !path.is_empty() {
            out.changes.push(GitFile {
                path,
                kind: kind.to_string(),
            });
        }
    }

    out
}

/// 主远端：优先 github，其次 gitee，最后随便哪个
fn primary_remote(remotes: &[GitRemote]) -> Option<String> {
    ["github", "gitee", "origin"]
        .iter()
        .find(|name| remotes.iter().any(|r| r.name == **name))
        .map(|name| name.to_string())
        .or_else(|| remotes.first().map(|r| r.name.clone()))
}

/// 提交前先确认配了身份，否则 git 会抛一句很难懂的 "Please tell me who you are"
fn ensure_identity(dir: &Path) -> Result<(), String> {
    match git(dir, &["config", "user.email"]) {
        Ok(email) if !email.trim().is_empty() => Ok(()),
        _ => Err(friendly_error(
            "fatal: Please tell me who you are.\n\n请先配置：\n\
             git config --global user.name \"你的名字\"\n\
             git config --global user.email \"你的邮箱\"",
        )),
    }
}

/// 读一次仓库状态。不是仓库也会正常返回（repo 为 None），让前端去引导初始化。
///
/// 全程只起四个 git 进程（版本号首次之后不再问）：
/// rev-parse → status --porcelain=v2 → remote -v → log -1。
/// 之前是九个，Windows 上打开一个文件夹能明显卡一下。
fn snapshot(root: &str) -> Result<GitStatus, String> {
    let dir = Path::new(root);
    if !dir.is_dir() {
        return Err("这个路径不是一个文件夹".to_string());
    }

    let Some(version) = git_version() else {
        return Ok(GitStatus::empty(false, String::new()));
    };

    // 一次问完「是不是仓库」和「根在哪」；不是仓库就没必要往下问
    let Some(repo) = work_tree(dir) else {
        return Ok(GitStatus::empty(true, version));
    };
    // 文件夹可能是仓库里的一层，统一按仓库根目录来操作
    let repo = if repo.is_empty() {
        root.to_string()
    } else {
        repo
    };
    let workdir = Path::new(&repo);

    let porcelain = parse_porcelain_v2(
        &git(
            workdir,
            // core.quotepath=false：否则中文文件名会被转成 \344\270\255 这种
            &["-c", "core.quotepath=false", "status", "--porcelain=v2", "--branch"],
        )
        .unwrap_or_default(),
    );

    let mut remotes = parse_remotes(&git(workdir, &["remote", "-v"]).unwrap_or_default());
    // 主远端排前面，用户一眼能看出拉取走的是哪个
    if let Some(primary) = primary_remote(&remotes) {
        remotes.sort_by_key(|r| usize::from(r.name != primary));
    }

    let log = git(workdir, &["log", "-1", "--pretty=%s%n%ct"]).unwrap_or_default();
    let mut lines = log.lines();
    let last_message = lines.next().unwrap_or_default().to_string();
    let last_time = lines
        .next()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(0);

    Ok(GitStatus {
        installed: true,
        version,
        repo: Some(repo),
        branch: porcelain.branch,
        upstream: porcelain.upstream,
        ahead: porcelain.ahead,
        behind: porcelain.behind,
        remotes,
        changes: porcelain.changes,
        last_message,
        last_time,
    })
}

// ---------------- 命令 ----------------

#[tauri::command]
pub async fn git_status(root: String) -> Result<GitStatus, String> {
    tauri::async_runtime::spawn_blocking(move || snapshot(&root))
        .await
        .map_err(|e| format!("读取仓库状态失败：{e}"))?
}

/// 把文件夹变成仓库：init + .gitignore + 首次提交 + 配远端。
/// 不联网，推不推由用户点「同步」决定。
fn init_repo(root: &str, github: &str, gitee: &str) -> Result<(), String> {
    let dir = Path::new(root);
    if !dir.is_dir() {
        return Err("这个路径不是一个文件夹".to_string());
    }
    if is_repo(dir) {
        return Err("这个文件夹已经是 git 仓库了".to_string());
    }

    let github = github.trim();
    let gitee = gitee.trim();
    if github.is_empty() && gitee.is_empty() {
        return Err("至少填一个仓库地址".to_string());
    }
    ensure_identity(dir)?;

    // -b main 需要 git 2.28+，老版本退回去直接改 HEAD
    if git(dir, &["init", "-b", "main"]).is_err() {
        git(dir, &["init"])?;
        git(dir, &["symbolic-ref", "HEAD", "refs/heads/main"])?;
    }

    let ignore = dir.join(".gitignore");
    if !ignore.exists() {
        std::fs::write(&ignore, GITIGNORE).map_err(|e| format!("写 .gitignore 失败：{e}"))?;
    }

    if !github.is_empty() {
        git(dir, &["remote", "add", "github", github])?;
    }
    if !gitee.is_empty() {
        git(dir, &["remote", "add", "gitee", gitee])?;
    }

    git(dir, &["add", "-A"])?;
    // 空文件夹没东西可提交，这里不算失败
    let _ = git(dir, &["commit", "-m", "初始提交", "--no-gpg-sign"]);

    Ok(())
}

#[tauri::command]
pub async fn git_init(
    root: String,
    github: Option<String>,
    gitee: Option<String>,
) -> Result<GitStatus, String> {
    let status_root = root.clone();
    let github = github.unwrap_or_default();
    let gitee = gitee.unwrap_or_default();

    tauri::async_runtime::spawn_blocking(move || init_repo(&root, &github, &gitee))
        .await
        .map_err(|e| format!("初始化失败：{e}"))??;

    snapshot(&status_root)
}

/// 从地址里猜仓库名：git@github.com:me/笔记.git → 笔记
fn repo_name_from_url(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/').trim_end_matches(".git");
    let tail = trimmed
        .rsplit(['/', ':'])
        .find(|s| !s.is_empty())
        .unwrap_or("笔记");
    // 名字里带空格之类会把文件夹搞得很难看，换掉
    tail.chars()
        .map(|c| if c.is_control() || "/\\:*?\"<>|".contains(c) { '-' } else { c })
        .collect()
}

/// 在 parent 下面克隆一份，返回克隆出来的目录路径
#[tauri::command]
pub async fn git_clone(url: String, parent: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let url = url.trim().to_string();
        if url.is_empty() {
            return Err("仓库地址不能为空".to_string());
        }
        let parent_path = Path::new(&parent);
        if !parent_path.is_dir() {
            return Err("保存位置不是一个文件夹".to_string());
        }

        let name = repo_name_from_url(&url);
        let dest = parent_path.join(&name);
        if dest.exists() {
            return Err(format!("「{name}」已经存在了，换一个保存位置"));
        }

        let dest_str = dest.to_string_lossy().to_string();
        git(parent_path, &["clone", &url, &dest_str])?;
        Ok(dest_str)
    })
    .await
    .map_err(|e| format!("克隆失败：{e}"))?
}

/// 拉取。冲突时回滚，返回冲突文件列表。
fn pull_from(dir: &Path, remote: &str, steps: &mut Vec<String>) -> Result<(), (Vec<String>, String)> {
    let branch = branch_of(dir);
    if branch.is_empty() || branch == "HEAD" {
        return Err((Vec::new(), "当前不在任何分支上，没法拉取".to_string()));
    }

    git(dir, &["fetch", remote, "--prune"]).map_err(|e| (Vec::new(), e))?;

    let remote_ref = format!("{remote}/{branch}");
    // 远端还没有这个分支（刚建的空仓库）：没什么可拉的
    let exists = git(
        dir,
        &["rev-parse", "--verify", "--quiet", &format!("refs/remotes/{remote_ref}")],
    )
    .is_ok();
    if !exists {
        steps.push(format!("{remote} 上还没有 {branch} 分支，跳过拉取"));
        return Ok(());
    }

    let has_upstream = git(dir, &["rev-parse", "--abbrev-ref", "@{u}"]).is_ok();
    let result = if has_upstream {
        git(dir, &["pull", "--rebase", "--autostash", remote, &branch])
    } else {
        // 本地还没跟踪远端（比如仓库是带 README 建的），直接 rebase 到它上面，
        // 这样两边历史能接上，而不是变成两条平行线
        git(dir, &["rebase", &remote_ref])
    };

    match result {
        Ok(_) => {
            let _ = git(dir, &["branch", "--set-upstream-to", &remote_ref, &branch]);
            steps.push(format!("从 {remote} 拉取完成"));
            Ok(())
        }
        Err(e) => {
            let conflicts = git(dir, &["diff", "--name-only", "--diff-filter=U"])
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>();
            // 回滚到拉取前，别把烂摊子留给用户
            let _ = git(dir, &["rebase", "--abort"]);
            let _ = git(dir, &["merge", "--abort"]);
            Err((conflicts, e))
        }
    }
}

/// 同步：提交 → 拉取 → 推到所有远端。
fn sync_repo(
    root: &str,
    message: Option<String>,
    do_pull: bool,
    do_push: bool,
) -> Result<SyncReport, String> {
    let dir = Path::new(root);
    if !dir.is_dir() {
        return Err("这个路径不是一个文件夹".to_string());
    }
    if !is_repo(dir) {
        return Err("这个文件夹还不是 git 仓库".to_string());
    }

    let mut steps: Vec<String> = Vec::new();
    let conflicts: Vec<String> = Vec::new();

    // 提前把报告写好，出错时只填 error 返回，中间状态一并带回去
    let finish = |steps: Vec<String>, error: Option<String>, conflicts: Vec<String>| SyncReport {
        ok: error.is_none(),
        status: snapshot(root).unwrap_or_else(|_| GitStatus::empty(true, String::new())),
        steps,
        error,
        conflicts,
    };

    // 1. 提交本地改动
    if let Err(e) = ensure_identity(dir) {
        return Ok(finish(steps, Some(e), conflicts));
    }
    if let Err(e) = git(dir, &["add", "-A"]) {
        return Ok(finish(steps, Some(e), conflicts));
    }
    // --quiet 有差异时返回非 0，正好用来判断有没有东西要提交
    let has_staged = git(dir, &["diff", "--cached", "--quiet"]).is_err();
    if has_staged {
        let msg = message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("笔记同步");
        if let Err(e) = git(dir, &["commit", "-m", msg, "--no-gpg-sign"]) {
            return Ok(finish(steps, Some(e), conflicts));
        }
        steps.push("已提交本地修改".to_string());
    }

    let remotes = parse_remotes(&git(dir, &["remote", "-v"]).unwrap_or_default());
    if remotes.is_empty() {
        return Ok(finish(
            steps,
            Some("还没有配远端仓库地址".to_string()),
            conflicts,
        ));
    }
    let primary = primary_remote(&remotes);

    // 2. 拉取（只从主远端拉，两个都拉会拉出两条历史线）
    if do_pull {
        if let Some(remote) = primary.as_deref() {
            if let Err((files, err)) = pull_from(dir, remote, &mut steps) {
                return Ok(finish(steps, Some(err), files));
            }
        }
    }

    // 3. 推到每个远端
    if do_push {
        let branch = branch_of(dir);
        for remote in &remotes {
            let result = if Some(&remote.name) == primary.as_ref() {
                // 主远端顺手设置上游
                git(dir, &["push", "-u", &remote.name, &branch])
            } else {
                // 次要远端只推，不抢上游
                let refspec = format!("HEAD:refs/heads/{branch}");
                git(dir, &["push", &remote.name, &refspec])
            };
            match result {
                Ok(_) => steps.push(format!("已推送到 {}", remote.label)),
                Err(e) => return Ok(finish(steps, Some(e), conflicts)),
            }
        }
    }

    Ok(finish(steps, None, conflicts))
}

#[tauri::command]
pub async fn git_sync(
    root: String,
    message: Option<String>,
    pull: Option<bool>,
    push: Option<bool>,
) -> Result<SyncReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        sync_repo(
            &root,
            message,
            pull.unwrap_or(true),
            push.unwrap_or(true),
        )
    })
    .await
    .map_err(|e| format!("同步失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_v2() {
        let text = "\
# branch.oid 6f2a9c
# branch.head main
# branch.upstream github/main
# branch.ab +1 -2
1 .M N... 100644 100644 100644 3b5c1d 3b5c1d 日记/十月.md
2 R. N... 100644 100644 100644 abc123 abc123 R100 新名字.md\t旧名字.md
u UU N... 100644 100644 100644 100644 aaa111 bbb222 ccc333 冲突.md
? 新 笔记.md
! 被忽略.log";

        let p = parse_porcelain_v2(text);
        assert_eq!(p.branch, "main");
        assert_eq!(p.upstream.as_deref(), Some("github/main"));
        assert_eq!(p.ahead, 1);
        assert_eq!(p.behind, 2);
        assert_eq!(
            p.changes.len(),
            4,
            "改名的原路径、被忽略的文件都不该算进来：{:?}",
            p.changes
        );

        assert_eq!(p.changes[0].path, "日记/十月.md");
        assert_eq!(p.changes[0].kind, "mod");
        // 改名只留新名字
        assert_eq!(p.changes[1].path, "新名字.md");
        assert_eq!(p.changes[1].kind, "mod");
        assert_eq!(p.changes[2].kind, "conflict");
        // 路径里的空格不能丢
        assert_eq!(p.changes[3].path, "新 笔记.md");
        assert_eq!(p.changes[3].kind, "new");
    }

    #[test]
    fn handles_empty_and_detached_repos() {
        // 空仓库：有分支名，没有上游，没有改动
        let p = parse_porcelain_v2("# branch.oid (initial)\n# branch.head main\n");
        assert_eq!(p.branch, "main");
        assert!(p.upstream.is_none());
        assert_eq!((p.ahead, p.behind), (0, 0));
        assert!(p.changes.is_empty());

        // detached HEAD 沿用 rev-parse 的叫法
        let p = parse_porcelain_v2("# branch.head (detached)\n");
        assert_eq!(p.branch, "HEAD");

        // 兜底：什么都解析不出来也不能 panic
        assert!(parse_porcelain_v2("").changes.is_empty());
    }

    #[test]
    fn maps_change_kinds() {
        assert_eq!(change_kind("D."), "del");
        assert_eq!(change_kind(".D"), "del");
        assert_eq!(change_kind("A."), "new");
        assert_eq!(change_kind(".A"), "new");
        assert_eq!(change_kind("UU"), "conflict");
        assert_eq!(change_kind("AA"), "conflict");
        assert_eq!(change_kind("DD"), "conflict");
        assert_eq!(change_kind("M."), "mod");
        assert_eq!(change_kind("R."), "mod");
    }

    #[test]
    fn labels_known_hosts() {
        assert_eq!(remote_label("git@github.com:me/notes.git"), "GitHub");
        assert_eq!(remote_label("https://gitee.com/me/notes.git"), "Gitee");
        assert_eq!(remote_label("git@gitlab.com:me/n.git"), "GitLab");
        assert_eq!(
            remote_label("ssh://git@git.example.com:22/a/b.git"),
            "git.example.com"
        );
    }

    #[test]
    fn parses_remote_list() {
        let text = "github\tgit@github.com:me/notes.git (fetch)\n\
                    github\tgit@github.com:me/notes.git (push)\n\
                    gitee\thttps://gitee.com/me/notes.git (fetch)";
        let remotes = parse_remotes(text);
        assert_eq!(remotes.len(), 2);
        assert_eq!(remotes[0].name, "github");
        assert_eq!(remotes[1].label, "Gitee");
    }

    #[test]
    fn primary_prefers_github() {
        let remotes = parse_remotes(
            "gitee\thttps://gitee.com/a/b (fetch)\ngithub\tgit@github.com:a/b (fetch)",
        );
        assert_eq!(primary_remote(&remotes).as_deref(), Some("github"));

        // 只有 gitee 时就用 gitee
        let only_gitee = parse_remotes("gitee\thttps://gitee.com/a/b (fetch)");
        assert_eq!(primary_remote(&only_gitee).as_deref(), Some("gitee"));
    }

    #[test]
    fn translates_common_errors() {
        assert!(friendly_error("fatal: Permission denied (publickey).").contains("SSH"));
        assert!(
            friendly_error("fatal: unable to access: Could not resolve host: github.com")
                .contains("网络")
        );
        assert!(friendly_error("fatal: Please tell me who you are.").contains("user.email"));

        // 不认识的错误原样返回，别吞掉原文
        assert_eq!(friendly_error("fatal: something odd"), "fatal: something odd");
    }

    #[test]
    fn finds_a_usable_git() {
        let bin = git_bin();
        assert!(!bin.is_empty());
        // 缓存过：同一个进程里两次结果必须一致
        assert_eq!(bin, git_bin());

        let out = background_command(bin).arg("--version").output().unwrap();
        assert!(out.status.success(), "解析出来的 git 跑不起来：{bin}");
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(text.to_lowercase().contains("git version"), "{text}");
    }

    // ---------- 完整流程：拿本地裸仓库当 GitHub / Gitee ----------
    //
    // 这些用例会真的跑 git，所以身份信息从临时 HOME 里读，
    // 不碰用户自己的 ~/.gitconfig。HOME 是进程级的，只能串行跑。

    use std::path::PathBuf;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn with_temp_home<T>(f: impl FnOnce() -> T) -> T {
        let guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let home = std::env::temp_dir().join("mojian_git_home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join(".gitconfig"),
            "[user]\n\tname = 墨笺测试\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n",
        )
        .unwrap();

        let old = std::env::var_os("HOME");
        std::env::set_var("HOME", &home);
        let out = f();
        match old {
            Some(v) => std::env::set_var("HOME", v),
            None => std::env::remove_var("HOME"),
        }
        drop(guard);
        out
    }

    struct Fixture {
        base: PathBuf,
        notes: PathBuf,
        github: PathBuf,
        gitee: PathBuf,
    }

    fn fixture(name: &str) -> Fixture {
        let base = std::env::temp_dir().join(format!("mojian_git_{name}"));
        let _ = std::fs::remove_dir_all(&base);

        let notes = base.join("笔记");
        std::fs::create_dir_all(&notes).unwrap();
        std::fs::write(notes.join("a.md"), "# 甲\n").unwrap();

        for repo in ["github.git", "gitee.git"] {
            let path = base.join(repo);
            std::fs::create_dir_all(&path).unwrap();
            git(&path, &["init", "--bare", "-b", "main"]).unwrap();
        }

        Fixture {
            github: base.join("github.git"),
            gitee: base.join("gitee.git"),
            notes,
            base,
        }
    }

    fn file_url(path: &Path) -> String {
        format!("file://{}", path.display())
    }

    #[test]
    fn init_then_sync_pushes_to_both_remotes() {
        with_temp_home(|| {
            let f = fixture("push");
            let notes = f.notes.to_string_lossy().to_string();

            init_repo(&notes, &file_url(&f.github), &file_url(&f.gitee)).unwrap();

            let status = snapshot(&notes).unwrap();
            assert!(status.repo.is_some());
            assert_eq!(status.branch, "main");
            assert_eq!(status.remotes.len(), 2);
            assert!(status.changes.is_empty(), "首次提交后不该还有未提交的改动");

            let report = sync_repo(&notes, None, true, true).unwrap();
            assert!(report.ok, "同步该成功：{:?}", report.error);
            assert_eq!(
                report.steps.iter().filter(|s| s.contains("已推送")).count(),
                2,
                "两个远端都该收到推送：{:?}",
                report.steps
            );

            // 两个裸仓库里都该有 main，且指向同一个提交
            let head = git(&f.github, &["rev-parse", "main"]).unwrap();
            let head2 = git(&f.gitee, &["rev-parse", "main"]).unwrap();
            assert_eq!(head, head2);
            assert!(!head.is_empty());

            // 推完是干净的
            let after = snapshot(&notes).unwrap();
            assert_eq!(after.ahead, 0);
            assert_eq!(after.changes.len(), 0);
        });
    }

    #[test]
    fn sync_pulls_changes_made_elsewhere() {
        with_temp_home(|| {
            let f = fixture("pull");
            let notes = f.notes.to_string_lossy().to_string();
            init_repo(&notes, &file_url(&f.github), "").unwrap();
            sync_repo(&notes, None, true, true).unwrap();

            // 另一台电脑：clone 下来写一篇，推回去
            let other = f.base.join("另一台");
            git(
                &f.base,
                &["clone", &file_url(&f.github), other.to_str().unwrap()],
            )
            .unwrap();
            std::fs::write(other.join("b.md"), "# 乙\n").unwrap();
            git(&other, &["add", "-A"]).unwrap();
            git(&other, &["commit", "-m", "另一台写的"]).unwrap();
            git(&other, &["push", "origin", "main"]).unwrap();

            let report = sync_repo(&notes, None, true, false).unwrap();
            assert!(report.ok, "拉取该成功：{:?}", report.error);
            assert!(f.notes.join("b.md").exists(), "拉下来该看到新文件");
            assert_eq!(report.status.behind, 0);
        });
    }

    #[test]
    fn conflict_rolls_back_instead_of_leaving_rebase() {
        with_temp_home(|| {
            let f = fixture("conflict");
            let notes = f.notes.to_string_lossy().to_string();
            init_repo(&notes, &file_url(&f.github), "").unwrap();
            sync_repo(&notes, None, true, true).unwrap();

            let other = f.base.join("另一台");
            git(
                &f.base,
                &["clone", &file_url(&f.github), other.to_str().unwrap()],
            )
            .unwrap();
            std::fs::write(other.join("a.md"), "# 别人改的\n").unwrap();
            git(&other, &["add", "-A"]).unwrap();
            git(&other, &["commit", "-m", "别人的改动"]).unwrap();
            git(&other, &["push", "origin", "main"]).unwrap();

            // 本地改了同一个文件
            std::fs::write(f.notes.join("a.md"), "# 我改的\n").unwrap();

            let report = sync_repo(&notes, None, true, true).unwrap();
            assert!(!report.ok, "冲突时不该报成功");
            assert!(
                report.conflicts.iter().any(|p| p.contains("a.md")),
                "该点名冲突文件：{:?}",
                report.conflicts
            );

            // 关键：不能把仓库丢在 rebase 里
            assert!(!f.notes.join(".git/rebase-merge").exists(), "不该停在 rebase 中");
            assert!(!f.notes.join(".git/rebase-apply").exists(), "不该停在 rebase 中");

            // 本地内容保持原样，没被别人的覆盖
            assert_eq!(
                std::fs::read_to_string(f.notes.join("a.md")).unwrap(),
                "# 我改的\n"
            );
        });
    }

    #[test]
    fn syncs_onto_remote_that_already_has_readme() {
        // 最常见的情况：在网站上建仓库时勾了「初始化 README」，
        // 本地和远端成了两条互不相关的历史线
        with_temp_home(|| {
            let f = fixture("readme");
            let notes = f.notes.to_string_lossy().to_string();

            let seed = f.base.join("seed");
            git(
                &f.base,
                &["clone", &file_url(&f.github), seed.to_str().unwrap()],
            )
            .unwrap();
            std::fs::write(seed.join("README.md"), "# 仓库说明\n").unwrap();
            git(&seed, &["add", "-A"]).unwrap();
            git(&seed, &["commit", "-m", "建仓库时写的 README"]).unwrap();
            git(&seed, &["push", "origin", "main"]).unwrap();

            init_repo(&notes, &file_url(&f.github), "").unwrap();
            let report = sync_repo(&notes, None, true, true).unwrap();

            assert!(report.ok, "该能接上远端历史：{:?}", report.error);
            assert!(f.notes.join("README.md").exists(), "README 该被拉下来");

            // 远端现在该有两条提交：README 和本地那笔
            let count = git(&f.github, &["rev-list", "--count", "main"]).unwrap();
            assert_eq!(count.trim(), "2", "本地提交该接在 README 后面");
        });
    }

    #[test]
    fn init_refuses_empty_and_repeated() {
        with_temp_home(|| {
            let f = fixture("init");
            let notes = f.notes.to_string_lossy().to_string();

            assert!(init_repo(&notes, "  ", "").is_err(), "两个地址都空该报错");

            init_repo(&notes, &file_url(&f.github), "").unwrap();
            assert!(init_repo(&notes, &file_url(&f.github), "").is_err(), "重复初始化该报错");
        });
    }

    #[test]
    fn sync_without_remote_says_so() {
        with_temp_home(|| {
            let f = fixture("noremote");
            let notes = f.notes.to_string_lossy().to_string();
            init_repo(&notes, &file_url(&f.github), "").unwrap();
            git(&f.notes, &["remote", "remove", "github"]).unwrap();

            let report = sync_repo(&notes, None, true, true).unwrap();
            assert!(!report.ok);
            assert!(report.error.unwrap().contains("远端"));
        });
    }
}
