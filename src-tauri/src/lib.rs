use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD, Engine as _};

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
            // 空目录（或者里面没有 md）就不显示
            if !children.is_empty() {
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

/// 打开文件夹：返回树形结构，供侧边栏渲染
#[tauri::command]
fn list_markdown_tree(root: String) -> Result<Vec<Node>, String> {
    let path = PathBuf::from(&root);
    if !path.is_dir() {
        return Err("这个路径不是一个文件夹".to_string());
    }
    Ok(scan(&path, 6))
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

#[derive(Serialize)]
pub struct SearchHit {
    /// 文件绝对路径
    path: String,
    /// 文件名
    name: String,
    /// 命中行号（1 起）；0 表示是文件名 / 路径命中
    line: usize,
    /// 命中的那一行文本（已截断）
    text: String,
    /// "name" 或 "content"
    kind: String,
}

fn collect_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth == 0 || out.len() >= 4000 {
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
            collect_files(&path, depth - 1, out);
        } else if file_type.is_file() {
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_lowercase();
            if MD_EXT.contains(&ext.as_str()) {
                out.push(path);
            }
        }
    }
}

/// 在文件夹里做全文搜索：先匹配文件名，再匹配正文
#[tauri::command]
fn search_in_folder(root: String, query: String, limit: Option<usize>) -> Result<Vec<SearchHit>, String> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }

    let root_path = PathBuf::from(&root);
    if !root_path.is_dir() {
        return Err("这个路径不是一个文件夹".to_string());
    }

    let limit = limit.unwrap_or(80).clamp(1, 300);
    let mut files = Vec::new();
    collect_files(&root_path, 8, &mut files);

    let mut hits: Vec<SearchHit> = Vec::new();

    // 1. 文件名 / 相对路径
    for path in &files {
        if hits.len() >= limit {
            break;
        }
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        let rel = path
            .strip_prefix(&root_path)
            .unwrap_or(path)
            .to_string_lossy()
            .to_string();

        if rel.to_lowercase().contains(&needle) {
            hits.push(SearchHit {
                path: path.to_string_lossy().to_string(),
                name,
                line: 0,
                text: rel,
                kind: "name".to_string(),
            });
        }
    }

    // 2. 正文
    for path in &files {
        if hits.len() >= limit {
            break;
        }
        if fs::metadata(path).map(|m| m.len()).unwrap_or(0) > MAX_SEARCH_BYTES {
            continue;
        }
        let Ok(content) = fs::read_to_string(path) else {
            continue;
        };
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();

        for (index, line) in content.lines().enumerate() {
            if hits.len() >= limit {
                break;
            }
            if line.to_lowercase().contains(&needle) {
                let trimmed: String = line.trim().chars().take(160).collect();
                hits.push(SearchHit {
                    path: path.to_string_lossy().to_string(),
                    name: name.clone(),
                    line: index + 1,
                    text: trimmed,
                    kind: "content".to_string(),
                });
            }
        }
    }

    Ok(hits)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // 启动时主动抢前台：否则开着台前调度（Stage Manager）的系统
            // 会把没拿到焦点的窗口收成左侧缩略图，看起来就是"窗口不见了"
            use tauri::Manager;
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            read_text_file,
            write_text_file,
            list_markdown_tree,
            initial_folder,
            search_in_folder,
            save_image,
            read_binary_base64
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

        // 目录在前且排好序；隐藏文件、非 md、空目录、.git / node_modules 都不出现
        assert_eq!(names, vec!["笔记", "a.md", "b.md"]);
        assert_eq!(tree[0].children.len(), 1);
        assert_eq!(tree[0].children[0].name, "子目录");
        assert_eq!(tree[0].children[0].children[0].name, "深.md");

        // 深度限制：depth=1 时不再下钻
        let shallow = scan(&root, 1);
        assert_eq!(shallow[0].children.len(), 0);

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

        let all = search_in_folder(root.to_string_lossy().to_string(), "深度".into(), None).unwrap();

        // 深度工作.md 命中文件名；其他.md 命中正文
        assert_eq!(all.iter().filter(|h| h.kind == "name").count(), 1);
        assert_eq!(all.iter().filter(|h| h.kind == "content").count(), 1);

        let content = all.iter().find(|h| h.kind == "content").unwrap();
        assert_eq!(content.line, 2);
        assert!(content.text.contains("深度"));

        let none = search_in_folder(root.to_string_lossy().to_string(), "没有这个词".into(), None).unwrap();
        assert!(none.is_empty());

        // 空查询不做全量扫描
        let empty = search_in_folder(root.to_string_lossy().to_string(), "   ".into(), None).unwrap();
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
}
