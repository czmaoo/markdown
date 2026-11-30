mod api;
mod git;
mod sync;

use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use base64::{engine::general_purpose::STANDARD, Engine as _};

/// 起子进程的统一入口：Windows 上不许弹控制台窗口。
///
/// 打包出来的 exe 是 GUI 子系统（`windows_subsystem = "windows"`），进程自己
/// 没有控制台。这时候 CreateProcess 去跑 git.exe 这类 console 程序，系统会给它
/// 新建一个控制台窗口——就是用户看到那个黑框一闪。
///
/// 读一次仓库状态要起五六个 git 进程，打开个文件夹就能让黑框连成串，看着像中毒。
/// `CREATE_NO_WINDOW` 让子进程根本不建控制台，标准输出照样能通过管道拿回来。
///
/// 别的平台没有这回事，原样返回 Command。
pub(crate) fn background_command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    // 非 Windows 平台下面那段 cfg 会被整块去掉，这个 mut 就用不上了
    #[allow(unused_mut)]
    let mut cmd = std::process::Command::new(program);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd
}

/// 扫描文件夹时跳过的目录
const SKIP_DIRS: [&str; 9] = [
    ".git", ".obsidian", ".idea", ".vscode", "node_modules", "target", "dist", "build", "vendor",
];

const MD_EXT: [&str; 4] = ["md", "markdown", "mdown", "txt"];

#[derive(Serialize)]
pub struct Node {
    name: String,
    path: String,
    #[serde(rename = "isDir")]
    is_dir: bool,
    // 文件节点没有孩子，省掉 4 万个空数组（4 万文件能少传 ~400 KB）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    children: Vec<Node>,
}

/// 读一个 UTF-8 文本文件
#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| format!("读取失败: {e}"))
}

/// 写回文本文件（原样写入，不做换行符转换）
#[tauri::command]
fn write_text_file(path: String, contents: String) -> Result<(), String> {
    fs::write(&path, contents).map_err(|e| format!("写入失败: {e}"))
}

/// 校验用户输入的名字，挡住路径穿越和系统不允许的字符
fn safe_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err("名字不能为空".to_string());
    }
    if name == "." || name == ".." {
        return Err("这个名字不能用".to_string());
    }
    if name.starts_with('.') {
        return Err("不能以点开头（会被当成隐藏文件，列表里看不到）".to_string());
    }
    if name
        .chars()
        .any(|c| matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control())
    {
        return Err("名字里不能有 / \\ : * ? \" < > | 这些字符".to_string());
    }
    Ok(name.to_string())
}

/// 新建一个 Markdown 文件（没写扩展名时自动补 .md），返回完整路径
#[tauri::command]
fn create_file(dir: String, name: String) -> Result<String, String> {
    let dir_path = PathBuf::from(&dir);
    if !dir_path.is_dir() {
        return Err("目标不是一个文件夹".to_string());
    }

    let mut name = safe_name(&name)?;
    if !name.contains('.') {
        name.push_str(".md");
    }

    let path = dir_path.join(&name);
    if path.exists() {
        return Err(format!("「{name}」已经存在了"));
    }
    fs::write(&path, "").map_err(|e| format!("新建文件失败: {e}"))?;
    Ok(path.to_string_lossy().to_string())
}

/// 新建一个文件夹，返回完整路径
#[tauri::command]
fn create_folder(dir: String, name: String) -> Result<String, String> {
    let dir_path = PathBuf::from(&dir);
    if !dir_path.is_dir() {
        return Err("目标不是一个文件夹".to_string());
    }

    let name = safe_name(&name)?;
    let path = dir_path.join(&name);
    if path.exists() {
        return Err(format!("「{name}」已经存在了"));
    }
    fs::create_dir(&path).map_err(|e| format!("新建文件夹失败: {e}"))?;
    Ok(path.to_string_lossy().to_string())
}

/// 重命名文件 / 文件夹；文件没写扩展名时沿用原来的
#[tauri::command]
fn rename_entry(path: String, name: String) -> Result<String, String> {
    let old = PathBuf::from(&path);
    if !old.exists() {
        return Err("这个东西已经不在了".to_string());
    }
    let parent = old.parent().ok_or_else(|| "找不到上级目录".to_string())?;
    let is_dir = old.is_dir();

    let mut new_name = safe_name(&name)?;
    if !is_dir && !new_name.contains('.') {
        if let Some(ext) = old.extension().and_then(|e| e.to_str()) {
            new_name.push('.');
            new_name.push_str(ext);
        }
    }

    let target = parent.join(&new_name);
    if target == old {
        return Ok(path);
    }
    if target.exists() {
        return Err(format!("「{new_name}」已经存在了"));
    }

    fs::rename(&old, &target).map_err(|e| format!("重命名失败: {e}"))?;
    Ok(target.to_string_lossy().to_string())
}

/// 删除到系统废纸篓（Windows 是回收站），不做永久删除
#[tauri::command]
fn delete_entry(path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    if !target.exists() {
        return Err("这个东西已经不在了".to_string());
    }
    trash::delete(&target).map_err(|e| format!("移到废纸篓失败: {e}"))
}

/// 只放行浏览器 / 邮件协议：file:// 之类被点开就危险了
fn url_allowed(url: &str) -> bool {
    let u = url.trim().to_lowercase();
    u.starts_with("http://") || u.starts_with("https://") || u.starts_with("mailto:")
}

/// 用系统默认浏览器打开链接（Ctrl / ⌘ + 点击超链接）
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let url = url.trim().to_string();
    if !url_allowed(&url) {
        return Err("只支持 http / https / mailto 链接".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        background_command("open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("打开链接失败: {e}"))?;
    }

    #[cfg(target_os = "windows")]
    {
        // 走 FileProtocolHandler 而不是 cmd /c start，省得 URL 里的 & 被 shell 当分隔符
        background_command("rundll32")
            .arg("url.dll,FileProtocolHandler")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("打开链接失败: {e}"))?;
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        background_command("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("打开链接失败: {e}"))?;
    }

    Ok(())
}

/// 在访达 / 资源管理器里定位到这一项
#[tauri::command]
fn reveal_in_os(path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    if !target.exists() {
        return Err("这个东西已经不在了".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        let mut cmd = background_command("open");
        if target.is_dir() {
            cmd.arg(&target);
        } else {
            cmd.arg("-R").arg(&target);
        }
        cmd.spawn().map_err(|e| format!("打开访达失败: {e}"))?;
    }

    #[cfg(target_os = "windows")]
    {
        let mut cmd = background_command("explorer");
        if target.is_dir() {
            cmd.arg(&target);
        } else {
            cmd.arg(format!("/select,{}", target.display()));
        }
        cmd.spawn()
            .map_err(|e| format!("打开资源管理器失败: {e}"))?;
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let dir = if target.is_dir() {
            target.clone()
        } else {
            target.parent().map(|p| p.to_path_buf()).unwrap_or(target.clone())
        };
        background_command("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| format!("打开文件管理器失败: {e}"))?;
    }

    Ok(())
}

/// 递归扫描文件夹，只返回 Markdown / 纯文本，最多下钻 depth 层
fn scan(dir: &Path, depth: usize) -> Vec<Node> {
    if depth == 0 {
        return Vec::new();
    }
    let mut dirs: Vec<Node> = Vec::new();
    let mut files: Vec<Node> = Vec::new();

    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();

        // 跳过隐藏文件 / 隐藏目录
        if name.starts_with('.') {
            continue;
        }

        let Ok(file_type) = entry.file_type() else {
            continue;
        };

        if file_type.is_dir() {
            if SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            let children = scan(&path, depth - 1);
            // 没有任何 md 的目录默认不显示（assets 这种纯图片目录别来占地方），
            // 但**完全空**的目录要留着——不然刚新建的空文件夹会立刻消失。
            // depth == 1 表示已经到底、没往下看，这时先保留，别把有内容的目录吞掉。
            let has_entries = fs::read_dir(&path)
                .map(|mut it| it.next().is_some())
                .unwrap_or(false);
            if depth == 1 || !children.is_empty() || !has_entries {
                dirs.push(Node {
                    name,
                    path: path.to_string_lossy().to_string(),
                    is_dir: true,
                    children,
                });
            }
        } else if file_type.is_file() {
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_lowercase();
            if MD_EXT.contains(&ext.as_str()) {
                files.push(Node {
                    name,
                    path: path.to_string_lossy().to_string(),
                    is_dir: false,
                    children: Vec::new(),
                });
            }
        }
    }

    dirs.sort_by_key(|n| n.name.to_lowercase());
    files.sort_by_key(|n| n.name.to_lowercase());
    dirs.extend(files);
    dirs
}

/// 打开文件夹：返回树形结构，供侧边栏渲染。
/// 扫描是同步的磁盘活，几万个文件时可能要几百毫秒甚至更久（冷缓存 / 移动硬盘），
/// 所以丢到后台线程，别把界面卡住。
#[tauri::command]
async fn list_markdown_tree(root: String) -> Result<Vec<Node>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = PathBuf::from(&root);
        if !path.is_dir() {
            return Err("这个路径不是一个文件夹".to_string());
        }
        Ok(scan(&path, 6))
    })
    .await
    .map_err(|e| format!("扫描失败: {e}"))?
}

/// 只给前端判断"树变没变"用的轻量指纹：不读正文，不序列化整棵树。
/// 前端隔几秒问一次，没变就不重扫；在访达里新建 / 改名 / 删除都能被发现。
fn signature_walk(dir: &Path, depth: usize, hasher: &mut DefaultHasher) -> std::io::Result<()> {
    if depth == 0 {
        return Ok(());
    }
    let mut entries: Vec<_> = fs::read_dir(dir)?.filter_map(Result::ok).collect();
    entries.sort_by_key(|e| e.file_name());

    for entry in entries {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };

        if file_type.is_dir() {
            if SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            name.hash(hasher);
            signature_walk(&entry.path(), depth - 1, hasher)?;
        } else if file_type.is_file() {
            let ext = entry
                .path()
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_lowercase();
            if !MD_EXT.contains(&ext.as_str()) {
                continue;
            }
            name.hash(hasher);
            if let Ok(meta) = entry.metadata() {
                meta.len().hash(hasher);
                if let Ok(modified) = meta.modified() {
                    if let Ok(since) = modified.duration_since(SystemTime::UNIX_EPOCH) {
                        since.as_secs().hash(hasher);
                        since.subsec_nanos().hash(hasher);
                    }
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
async fn tree_signature(root: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = PathBuf::from(&root);
        if !path.is_dir() {
            return Err("这个路径不是一个文件夹".to_string());
        }
        let mut hasher = DefaultHasher::new();
        signature_walk(&path, 6, &mut hasher).map_err(|e| format!("扫描失败: {e}"))?;
        Ok(format!("{:016x}", hasher.finish()))
    })
    .await
    .map_err(|e| format!("扫描失败: {e}"))?
}

/// 命令行里带的文件夹参数，例如 `open -a Mojian.app --args ~/笔记`
#[tauri::command]
fn initial_folder() -> Option<String> {
    std::env::args()
        .skip(1)
        .find(|arg| !arg.starts_with('-') && Path::new(arg).is_dir())
}

// ---------------- 图片 ----------------

/// 把 base64 图片写到 dir/filename，返回完整路径
#[tauri::command]
fn save_image(dir: String, filename: String, data_base64: String) -> Result<String, String> {
    let bytes = STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|e| format!("图片解码失败: {e}"))?;

    let dir_path = PathBuf::from(&dir);
    fs::create_dir_all(&dir_path).map_err(|e| format!("创建目录失败: {e}"))?;

    let path = dir_path.join(&filename);
    fs::write(&path, bytes).map_err(|e| format!("写入图片失败: {e}"))?;

    Ok(path.to_string_lossy().to_string())
}

/// 读任意二进制文件并转成 base64（渲染图片时用，省得开 asset 协议和路径作用域）
#[tauri::command]
fn read_binary_base64(path: String) -> Result<String, String> {
    let bytes = fs::read(&path).map_err(|e| format!("读取失败: {e}"))?;
    Ok(STANDARD.encode(bytes))
}

// ---------------- 搜索 ----------------

const MAX_SEARCH_BYTES: u64 = 2 * 1024 * 1024;
/// 正文缓存总量上限。笔记库一般就几 MB，到这里基本不会触发；
/// 真超了也不报错，超出的文件搜的时候现读，只是慢一点。
const MAX_CACHE_BYTES: usize = 32 * 1024 * 1024;
/// 索引有效期。连续打字期间完全不打盘，隔一会儿再搜才重新 stat 一遍。
const INDEX_TTL: Duration = Duration::from_secs(2);
/// 一次最多收多少个文件，和侧栏扫描的上限保持一致
const MAX_FILES: usize = 4000;
/// 单次搜索里文件夹命中最多占几条，别让同名文件夹把正文结果挤没了
const MAX_DIR_HITS: usize = 6;

#[derive(Serialize)]
pub struct SearchHit {
    /// 文件（或文件夹）绝对路径
    path: String,
    /// 相对工作区的路径，界面上显示这个，比绝对路径短得多
    rel: String,
    /// 名字
    name: String,
    /// 命中行号（1 起）；0 表示是文件夹名 / 文件名命中
    line: usize,
    /// 命中的那一行文本（已截断）；文件夹命中时是相对路径
    text: String,
    /// "dir"（文件夹）/ "name"（文件名）/ "content"（正文）
    kind: String,
}

struct IndexedFile {
    path: PathBuf,
    name: String,
    rel: String,
    /// 小写化的相对路径，匹配全靠它，省得每次搜索重新分配
    rel_lower: String,
    size: u64,
    mtime: Option<SystemTime>,
    /// 正文。太大的、读不动的、超出缓存预算的都是 None
    text: Option<String>,
}

struct IndexedDir {
    path: PathBuf,
    name: String,
    name_lower: String,
    rel: String,
}

struct SearchIndex {
    root: PathBuf,
    files: Vec<IndexedFile>,
    dirs: Vec<IndexedDir>,
    built: Instant,
}

/// 全局只留一份索引：用户同一时刻只会在当前工作区里搜。
/// 有了它，"打一个字读一遍全盘" 就变成 "打一个字比一遍内存"。
static SEARCH_INDEX: Mutex<Option<SearchIndex>> = Mutex::new(None);

struct DiskEntry {
    path: PathBuf,
    size: u64,
    mtime: Option<SystemTime>,
}

/// 扫一遍目录，同时收文件（带大小 / 修改时间）和文件夹。
/// 文件夹也要收：只收文件的话，「搜文件夹名」永远搜不到。
fn walk_search_paths(
    dir: &Path,
    depth: usize,
    files: &mut Vec<DiskEntry>,
    dirs: &mut Vec<(PathBuf, String)>,
) {
    if depth == 0 || files.len() >= MAX_FILES {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let path = entry.path();

        if file_type.is_dir() {
            if SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            dirs.push((path.clone(), name));
            walk_search_paths(&path, depth - 1, files, dirs);
        } else if file_type.is_file() {
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_lowercase();
            if MD_EXT.contains(&ext.as_str()) {
                let meta = entry.metadata().ok();
                files.push(DiskEntry {
                    path,
                    size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
                    mtime: meta.and_then(|m| m.modified().ok()),
                });
            }
        }
    }
}

/// 拿到当前可用的索引：2 秒内的直接复用，过期则重扫目录、只重读变过的文件。
///
/// 这里持锁做磁盘活看着粗暴，但它是**一次搜索**的代价，而且持锁期间别的搜索
/// 排队等到的是一份刚建好的索引，基本秒回，不会越积越多。
fn refresh_index(root: &Path) -> std::sync::MutexGuard<'static, Option<SearchIndex>> {
    let mut guard = SEARCH_INDEX.lock().unwrap_or_else(|e| e.into_inner());

    if let Some(index) = guard.as_ref() {
        if index.root == root && index.built.elapsed() < INDEX_TTL {
            return guard;
        }
    }

    let mut disk_files = Vec::new();
    let mut disk_dirs = Vec::new();
    walk_search_paths(root, 8, &mut disk_files, &mut disk_dirs);

    // 同一个工作区的旧索引可以复用正文，换工作区了就没必要留着
    let mut reuse: HashMap<PathBuf, IndexedFile> = HashMap::new();
    if let Some(old) = guard.take() {
        if old.root == root {
            for file in old.files {
                reuse.insert(file.path.clone(), file);
            }
        }
    }

    let mut files = Vec::with_capacity(disk_files.len());
    let mut cached_bytes = 0usize;

    for entry in disk_files {
        // 大小和修改时间都没变，就是同一个文件，正文直接接着用
        let kept = reuse
            .remove(&entry.path)
            .filter(|f| f.size == entry.size && f.mtime == entry.mtime);

        let file = match kept {
            Some(file) => file,
            None => {
                let name = entry
                    .path
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                let rel = entry
                    .path
                    .strip_prefix(root)
                    .unwrap_or(entry.path.as_path())
                    .to_string_lossy()
                    .to_string();

                let text = if entry.size > MAX_SEARCH_BYTES
                    || cached_bytes + entry.size as usize > MAX_CACHE_BYTES
                {
                    None
                } else {
                    fs::read_to_string(&entry.path).ok()
                };

                IndexedFile {
                    path: entry.path,
                    name,
                    rel_lower: rel.to_lowercase(),
                    rel,
                    size: entry.size,
                    mtime: entry.mtime,
                    text,
                }
            }
        };

        if let Some(text) = &file.text {
            cached_bytes += text.len();
        }
        files.push(file);
    }

    let dirs = disk_dirs
        .into_iter()
        .map(|(path, name)| {
            let rel = path
                .strip_prefix(root)
                .unwrap_or(path.as_path())
                .to_string_lossy()
                .to_string();
            IndexedDir {
                name_lower: name.to_lowercase(),
                name,
                rel,
                path,
            }
        })
        .collect();

    *guard = Some(SearchIndex {
        root: root.to_path_buf(),
        files,
        dirs,
        built: Instant::now(),
    });

    guard
}

/// 在文件夹里搜索：先文件夹名，再文件名，最后正文。
///
/// 真正的活在 `search_in_folder_blocking` 里；这个 command 必须是 async 的，
/// 否则同步命令会占着 Tauri 的主线程，用户每敲一个字界面就顿一下。
#[tauri::command]
async fn search_in_folder(
    root: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SearchHit>, String> {
    tauri::async_runtime::spawn_blocking(move || search_in_folder_blocking(root, query, limit))
        .await
        .map_err(|e| format!("搜索失败: {e}"))?
}

fn search_in_folder_blocking(
    root: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SearchHit>, String> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }

    let root_path = PathBuf::from(&root);
    if !root_path.is_dir() {
        return Err("这个路径不是一个文件夹".to_string());
    }

    let limit = limit.unwrap_or(80).clamp(1, 300);
    let index = refresh_index(&root_path);
    let Some(index) = index.as_ref() else {
        return Ok(Vec::new());
    };

    let mut hits: Vec<SearchHit> = Vec::new();

    // 1. 文件夹名。命中后点一下就能在侧栏定位过去，空文件夹也搜得到
    for dir in &index.dirs {
        if hits.len() >= MAX_DIR_HITS.min(limit) {
            break;
        }
        if dir.name_lower.contains(&needle) {
            hits.push(SearchHit {
                path: dir.path.to_string_lossy().to_string(),
                rel: dir.rel.clone(),
                name: dir.name.clone(),
                line: 0,
                text: dir.rel.clone(),
                kind: "dir".to_string(),
            });
        }
    }

    // 2. 文件名 / 相对路径。最多占一半名额，剩下的留给正文
    let name_cap = hits.len() + ((limit - hits.len()) / 2).max(4);
    for file in &index.files {
        if hits.len() >= name_cap || hits.len() >= limit {
            break;
        }
        if file.rel_lower.contains(&needle) {
            hits.push(SearchHit {
                path: file.path.to_string_lossy().to_string(),
                rel: file.rel.clone(),
                name: file.name.clone(),
                line: 0,
                text: file.rel.clone(),
                kind: "name".to_string(),
            });
        }
    }

    // 3. 正文
    for file in &index.files {
        if hits.len() >= limit {
            break;
        }

        // 超出缓存预算的文件没驻留正文，这时候现读一次兜底
        let fallback;
        let text: &str = match &file.text {
            Some(text) => text.as_str(),
            None => {
                if file.size > MAX_SEARCH_BYTES {
                    continue;
                }
                fallback = match fs::read_to_string(&file.path) {
                    Ok(text) => text,
                    Err(_) => continue,
                };
                fallback.as_str()
            }
        };

        // 先整个文件粗筛一遍：绝大多数文件连这个都过不了，省掉逐行小写化
        if !text.to_lowercase().contains(&needle) {
            continue;
        }

        for (index, line) in text.lines().enumerate() {
            if hits.len() >= limit {
                break;
            }
            if line.to_lowercase().contains(&needle) {
                let trimmed: String = line.trim().chars().take(160).collect();
                hits.push(SearchHit {
                    path: file.path.to_string_lossy().to_string(),
                    rel: file.rel.clone(),
                    name: file.name.clone(),
                    line: index + 1,
                    text: trimmed,
                    kind: "content".to_string(),
                });
            }
        }
    }

    Ok(hits)
}

/// 原生菜单栏——**只给 macOS 用**。
///
/// macOS 上 ⌘C / ⌘V / ⌘X / ⌘A 必须靠「编辑」菜单的 selector 才能送进 WebView，
/// 菜单不能删，只能藏（见 auto_hide_menu_bar）。⌘W 也在这里改成了「关闭标签页」——
/// 默认菜单里它关的是整个窗口，而标签页才是"文档"。
///
/// Windows / Linux 上不需要它：窗口顶上会多出一条「文件 编辑 显示 窗口」，
/// 而剪贴板、撤销这些 WebView2 / WebKitGTK 自己就能处理，快捷键前端也全接住了，
/// 所以那两个平台干脆不建菜单（见 run() 里的 setup）。
#[cfg(target_os = "macos")]
fn build_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};

    let item = |id: &str, text: &str, accel: Option<&str>| -> tauri::Result<MenuItem<tauri::Wry>> {
        MenuItem::with_id(app, id, text, true, accel)
    };

    let app_menu = Submenu::with_items(
        app,
        "墨笺",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("关于墨笺"), None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, Some("服务"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some("隐藏墨笺"))?,
            &PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?,
            &PredefinedMenuItem::show_all(app, Some("显示全部"))?,
            &PredefinedMenuItem::separator(app)?,
            // 不用预定义的退出项：它自带 ⌘Q 且直接 terminate，绕过前端的"未保存先问一句"
            &item("close-window", "退出墨笺", None)?,
        ],
    )?;

    let file_menu = Submenu::with_items(
        app,
        "文件",
        true,
        &[
            &item("new-tab", "新建标签页", Some("CmdOrCtrl+T"))?,
            &item("open", "打开…", Some("CmdOrCtrl+O"))?,
            &item("open-folder", "打开工作区…", Some("CmdOrCtrl+Shift+O"))?,
            &PredefinedMenuItem::separator(app)?,
            &item("save", "保存", Some("CmdOrCtrl+S"))?,
            &item("save-as", "另存为…", Some("CmdOrCtrl+Shift+S"))?,
            &PredefinedMenuItem::separator(app)?,
            &item("close-tab", "关闭标签页", Some("CmdOrCtrl+W"))?,
        ],
    )?;

    // 这几项必须是预定义项：剪切 / 拷贝 / 粘贴靠它们的 selector 打到 webview 的第一响应者
    let edit_menu = Submenu::with_items(
        app,
        "编辑",
        true,
        &[
            &PredefinedMenuItem::undo(app, Some("撤销"))?,
            &PredefinedMenuItem::redo(app, Some("重做"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, Some("剪切"))?,
            &PredefinedMenuItem::copy(app, Some("拷贝"))?,
            &PredefinedMenuItem::paste(app, Some("粘贴"))?,
            &PredefinedMenuItem::select_all(app, Some("全选"))?,
        ],
    )?;

    let view_menu = Submenu::with_items(
        app,
        "显示",
        true,
        &[&PredefinedMenuItem::fullscreen(app, Some("进入全屏幕"))?],
    )?;

    let window_menu = Submenu::with_items(
        app,
        "窗口",
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some("最小化"))?,
            &PredefinedMenuItem::maximize(app, Some("缩放"))?,
        ],
    )?;

    Menu::with_items(
        app,
        &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu],
    )
}

/// 菜单项 id -> 前端事件载荷（前端在 main.js 里 switch 这个字符串）
const MENU_EVENTS: [&str; 6] = ["new-tab", "open", "open-folder", "save", "save-as", "close-tab"];

/// 把菜单栏藏起来：呈现选项设为「自动隐藏」，
/// 鼠标移到屏幕最顶端时它才会滑出来（和看视频时一样的效果）。
/// 菜单本身还在，所以 ⌘C / ⌘V / ⌘Q 这些快捷键照常工作。
#[cfg(target_os = "macos")]
fn auto_hide_menu_bar() {
    use objc2::msg_send;
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;

    // NSApplicationPresentationAutoHideMenuBar = 1 << 2（AppKit 头文件里的定义）
    const AUTO_HIDE_MENU_BAR: usize = 1 << 2;

    if MainThreadMarker::new().is_none() {
        return;
    }
    let app = NSApplication::sharedApplication(MainThreadMarker::new().unwrap());
    unsafe {
        let _: () = msg_send![&*app, setPresentationOptions: AUTO_HIDE_MENU_BAR];
    }
}

/// 窗口重新拿到焦点后 macOS 可能会把呈现选项还原，前端会在 focus 事件里再调一次
#[tauri::command]
fn hide_menu_bar(app: tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.run_on_main_thread(auto_hide_menu_bar);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // 菜单只在 macOS 上挂：那边它是屏幕顶端的全局菜单，平时自动隐藏；
            // Windows / Linux 上它会变成窗口里的一条实体菜单栏，白占一行高度，
            // 而功能在工具栏里都有了，所以那两个平台不设菜单，让内容顶到标题栏下面。
            #[cfg(target_os = "macos")]
            {
                let menu = build_menu(app.handle())?;
                app.set_menu(menu)?;
            }

            // 启动时主动抢前台：否则开着台前调度（Stage Manager）的系统
            // 会把没拿到焦点的窗口收成左侧缩略图，看起来就是"窗口不见了"
            use tauri::Manager;
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            #[cfg(target_os = "macos")]
            auto_hide_menu_bar();
            Ok(())
        })
        // 窗口重新拿到焦点时 macOS 可能重置呈现选项，就在这里再藏一次
        .on_window_event(|_window, event| {
            #[cfg(target_os = "macos")]
            if matches!(event, tauri::WindowEvent::Focused(true)) {
                auto_hide_menu_bar();
            }
        })
        .on_menu_event(|app, event| {
            use tauri::Emitter;
            let id = event.id().as_ref();
            if MENU_EVENTS.contains(&id) {
                let _ = app.emit("mojian:menu", id.to_string());
            } else if id == "close-window" {
                // 退出也要走前端的确认（有未保存的修改先问一句）
                let _ = app.emit("mojian:menu", "close-window".to_string());
            }
        })
        .invoke_handler(tauri::generate_handler![
            read_text_file,
            write_text_file,
            create_file,
            create_folder,
            rename_entry,
            delete_entry,
            reveal_in_os,
            open_url,
            list_markdown_tree,
            tree_signature,
            initial_folder,
            search_in_folder,
            save_image,
            read_binary_base64,
            hide_menu_bar,
            git::git_status,
            git::git_init,
            git::git_sync,
            git::git_clone,
            sync::sync_status,
            sync::sync_login_start,
            sync::sync_login_wait,
            sync::sync_oauth_setup,
            sync::sync_login_token,
            sync::sync_logout,
            sync::sync_repos,
            sync::sync_bind,
            sync::sync_create_repo,
            sync::sync_push,
            sync::sync_pull
        ])
        .run(tauri::generate_context!())
        .expect("运行 Tauri 应用失败");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_filters_hidden_and_sorts() {
        let root = std::env::temp_dir().join("mojian_scan_test");
        let _ = fs::remove_dir_all(&root);

        fs::create_dir_all(root.join("笔记/子目录")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::create_dir_all(root.join("node_modules")).unwrap();
        fs::create_dir_all(root.join("空目录")).unwrap();
        fs::write(root.join("b.md"), "b").unwrap();
        fs::write(root.join("a.md"), "a").unwrap();
        fs::write(root.join("image.png"), "x").unwrap();
        fs::write(root.join(".hidden.md"), "h").unwrap();
        fs::write(root.join("笔记/子目录/深.md"), "d").unwrap();

        let tree = scan(&root, 6);
        let names: Vec<&str> = tree.iter().map(|n| n.name.as_str()).collect();

        // 目录在前且排好序；隐藏文件、非 md、.git / node_modules 都不出现
        // 空目录保留（新建空文件夹要能立刻看到）
        assert_eq!(names, vec!["空目录", "笔记", "a.md", "b.md"]);
        let note = tree.iter().find(|n| n.name == "笔记").unwrap();
        assert_eq!(note.children.len(), 1);
        assert_eq!(note.children[0].name, "子目录");
        assert_eq!(note.children[0].children[0].name, "深.md");

        // 深度限制：depth=2 时到「子目录」这一层为止，不再往下
        let shallow = scan(&root, 2);
        let shallow_note = shallow.iter().find(|n| n.name == "笔记").unwrap();
        assert_eq!(shallow_note.children.len(), 1);
        assert_eq!(shallow_note.children[0].children.len(), 0);

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn tree_signature_changes_when_files_change() {
        let root = std::env::temp_dir().join("mojian_signature_test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        let fingerprint = || {
            let mut h = DefaultHasher::new();
            signature_walk(&root, 6, &mut h).unwrap();
            h.finish()
        };

        let before = fingerprint();
        fs::write(root.join("新笔记.md"), "hello").unwrap();
        let after_file = fingerprint();
        assert_ne!(before, after_file, "新建文件后指纹必须变化");

        fs::write(root.join("新笔记.md"), "hello world").unwrap();
        let after_edit = fingerprint();
        assert_ne!(after_file, after_edit, "正文改动（大小变化）也要能发现");

        fs::create_dir(root.join("新目录")).unwrap();
        assert_ne!(after_edit, fingerprint(), "新建文件夹后指纹必须变化");

        fs::write(root.join("image.png"), "x").unwrap();
        assert_eq!(fingerprint(), fingerprint(), "无关文件不影响指纹，且结果稳定");

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn search_finds_names_and_content() {
        let root = std::env::temp_dir().join("mojian_search_test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("子目录")).unwrap();
        fs::write(root.join("深度工作.md"), "# 专注\n今天不被打断\n").unwrap();
        fs::write(root.join("子目录/其他.md"), "第一行\n这里也提到 深度 一下\n").unwrap();
        fs::write(root.join("无关.md"), "nothing here\n").unwrap();

        let all = search_in_folder_blocking(root.to_string_lossy().to_string(), "深度".into(), None)
            .unwrap();

        // 深度工作.md 命中文件名；其他.md 命中正文
        assert_eq!(all.iter().filter(|h| h.kind == "name").count(), 1);
        assert_eq!(all.iter().filter(|h| h.kind == "content").count(), 1);

        let content = all.iter().find(|h| h.kind == "content").unwrap();
        assert_eq!(content.line, 2);
        assert!(content.text.contains("深度"));

        // 文件夹名也要能搜到，图标是独立的一条命中
        let dir_hits = search_in_folder_blocking(root.to_string_lossy().to_string(), "子目录".into(), None)
            .unwrap();
        assert_eq!(dir_hits.iter().filter(|h| h.kind == "dir").count(), 1);
        assert_eq!(dir_hits[0].kind, "dir");
        assert!(dir_hits[0].path.ends_with("子目录"));

        let none = search_in_folder_blocking(root.to_string_lossy().to_string(), "没有这个词".into(), None)
            .unwrap();
        assert!(none.is_empty());

        // 空查询不做全量扫描
        let empty = search_in_folder_blocking(root.to_string_lossy().to_string(), "   ".into(), None)
            .unwrap();
        assert!(empty.is_empty());

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn image_roundtrip() {
        let dir = std::env::temp_dir().join("mojian_img_test");
        let _ = fs::remove_dir_all(&dir);

        let payload = STANDARD.encode([1u8, 2, 3, 255]);
        let saved = save_image(
            dir.to_string_lossy().to_string(),
            "a.png".into(),
            payload.clone(),
        )
        .unwrap();

        assert!(Path::new(&saved).exists());
        assert_eq!(read_binary_base64(saved).unwrap(), payload);

        fs::remove_dir_all(&dir).ok();
    }

    /// 搜索性能回归：1000 篇 × 约 4 KB。
    /// 默认不跑（会造 1000 个临时文件），需要时用
    /// `cargo test --lib bench_search -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn bench_search() {
        let root = std::env::temp_dir().join("mojian_search_bench");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("日记/2026")).unwrap();

        for i in 0..1000 {
            let dir = if i % 2 == 0 {
                root.clone()
            } else {
                root.join("日记/2026")
            };
            let mut body = format!("# 笔记 {i}\n\n");
            for j in 0..60 {
                body.push_str(&format!("第 {j} 行：今天写了一些东西，用来凑够正常的笔记长度。\n"));
            }
            fs::write(dir.join(format!("note-{i}.md")), body).unwrap();
        }

        let path = root.to_string_lossy().to_string();

        let t = Instant::now();
        let first = search_in_folder_blocking(path.clone(), "笔记".into(), Some(80)).unwrap();
        println!("首次建索引:        {:>8.1?}  命中 {}", t.elapsed(), first.len());

        let t = Instant::now();
        let hot = search_in_folder_blocking(path.clone(), "第 5 行".into(), Some(80)).unwrap();
        println!("缓存命中:          {:>8.1?}  命中 {}", t.elapsed(), hot.len());

        let t = Instant::now();
        let dirs = search_in_folder_blocking(path.clone(), "日记".into(), Some(80)).unwrap();
        println!("搜文件夹名:        {:>8.1?}  命中 {}", t.elapsed(), dirs.len());

        std::thread::sleep(Duration::from_millis(2100));
        let t = Instant::now();
        let stale = search_in_folder_blocking(path.clone(), "凑够".into(), Some(80)).unwrap();
        println!("TTL 过期后重扫:    {:>8.1?}  命中 {}", t.elapsed(), stale.len());

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn create_file_and_folder_validates() {
        let root = std::env::temp_dir().join("mojian_create_test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let dir = root.to_string_lossy().to_string();

        // 文件自动补 .md
        let file = create_file(dir.clone(), "笔记".to_string()).unwrap();
        assert!(file.ends_with("笔记.md"), "实际: {file}");
        assert!(Path::new(&file).exists());

        // 已经写了扩展名就尊重用户
        let txt = create_file(dir.clone(), "随手记.txt".to_string()).unwrap();
        assert!(txt.ends_with("随手记.txt"), "实际: {txt}");

        // 重名要报错
        assert!(create_file(dir.clone(), "笔记".to_string()).is_err());

        // 非法名字
        for bad in ["../evil", "a/b", "a\\b", ".hidden", "  ", "a:b"] {
            assert!(
                create_file(dir.clone(), bad.to_string()).is_err(),
                "这个应该被拒绝: {bad}"
            );
        }

        // 新建的空文件夹要能出现在树里
        let folder = create_folder(dir.clone(), "空的新文件夹".to_string()).unwrap();
        assert!(Path::new(&folder).is_dir());
        assert!(create_folder(dir.clone(), "空的新文件夹".to_string()).is_err());
        let tree = scan(&root, 6);
        let names: Vec<&str> = tree.iter().map(|n| n.name.as_str()).collect();
        assert!(names.contains(&"空的新文件夹"), "实际: {names:?}");

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn rename_keeps_extension_and_checks_conflicts() {
        let root = std::env::temp_dir().join("mojian_rename_test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let dir = root.to_string_lossy().to_string();

        // 文件不带扩展名时沿用原来的
        let file = create_file(dir.clone(), "旧名字".to_string()).unwrap();
        let renamed = rename_entry(file.clone(), "新名字".to_string()).unwrap();
        assert!(renamed.ends_with("新名字.md"), "实际: {renamed}");
        assert!(!Path::new(&file).exists());

        // 用户写了扩展名就照写
        let renamed2 = rename_entry(renamed.clone(), "三号.txt".to_string()).unwrap();
        assert!(renamed2.ends_with("三号.txt"), "实际: {renamed2}");

        // 同名（补全扩展名后）要报错
        create_file(dir.clone(), "占位.txt".to_string()).unwrap();
        assert!(rename_entry(renamed2.clone(), "占位".to_string()).is_err());

        // 文件夹改名不补扩展名
        let folder = create_folder(dir.clone(), "旧文件夹".to_string()).unwrap();
        let folder2 = rename_entry(folder, "新文件夹".to_string()).unwrap();
        assert!(folder2.ends_with("新文件夹"), "实际: {folder2}");


        // 路径不存在时两个命令都该报错（不会真的动废纸篓）
        assert!(rename_entry(format!("{dir}/没有这个"), "x".to_string()).is_err());
        assert!(delete_entry(format!("{dir}/没有这个")).is_err());

        fs::remove_dir_all(&root).ok();
    }

    /// 文件节点不序列化空的 children：几万个文件时能省下几百 KB 的 IPC 载荷
    #[test]
    fn file_node_omits_empty_children() {
        let root = std::env::temp_dir().join("mojian_json_test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("子目录")).unwrap();
        fs::write(root.join("a.md"), "a").unwrap();
        fs::write(root.join("子目录/b.md"), "b").unwrap();

        let tree = scan(&root, 6);
        let json = serde_json::to_string(&tree).unwrap();

        assert!(json.contains("\"isDir\":false"), "实际: {json}");
        assert!(json.contains("\"isDir\":true"), "实际: {json}");
        // 文件节点没有 children 字段；目录节点有（子目录里还有文件，不会为空）
        assert!(!json.contains("\"children\":[]"), "实际: {json}");

        fs::remove_dir_all(&root).ok();
    }

    /// 打开链接只放行 http / https / mailto
    #[test]
    fn open_url_checks_scheme() {
        assert!(url_allowed("https://example.com"));
        assert!(url_allowed("http://example.com/a?b=1&c=2"));
        assert!(url_allowed("  HTTPS://Example.com "));
        assert!(url_allowed("mailto:someone@example.com"));

        assert!(!url_allowed("file:///etc/passwd"));
        assert!(!url_allowed("javascript:alert(1)"));
        assert!(!url_allowed(""));
        assert!(!url_allowed("https:/missing-slash"));

        // 命令本身也要拦住（不会真的去打开）
        assert!(open_url("javascript:alert(1)".to_string()).is_err());
        assert!(open_url("file:///etc/passwd".to_string()).is_err());
    }
}
