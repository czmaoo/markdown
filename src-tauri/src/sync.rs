//! 账号同步：不装 git，直接跟 GitHub / Gitee 的 HTTP API 打交道。
//!
//! 同步模型是"三方比对"：本地文件、远端文件、上次同步时的快照（manifest）。
//! 三份一比就能分清"谁改了"：
//!   本地变了远端没变 → 传上去
//!   本地没变远端变了 → 拉下来
//!   两边都变了       → 报冲突，一个字节都不动
//!   本地删了 / 远端删了 → 跟着删，但只在另一边没动过的前提下
//!
//! 快照存在应用配置目录里，不写进笔记文件夹——它是"这台设备看到过什么"，
//! 属于本机状态；写进文件夹反而会被同步到别的设备上，互相打架。

use crate::api::{self, Change, Provider};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;

/// 单个文件上限：接口走 JSON + base64，太大又慢又容易超时
const MAX_FILE_BYTES: u64 = 20 * 1024 * 1024;
/// 目录最多扫几层，防止误选到根目录把整块盘算一遍
const MAX_DEPTH: usize = 8;
const SKIP_DIRS: [&str; 4] = [".git", ".mojian", "node_modules", "target"];

// ---------------- 数据结构 ----------------

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct FileState {
    /// 上次同步时本地文件内容的 sha256
    pub local: String,
    /// 上次同步时远端 blob 的 sha
    pub remote: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Manifest {
    pub provider: String,
    pub owner: String,
    pub repo: String,
    pub branch: String,
    #[serde(default)]
    pub files: BTreeMap<String, FileState>,
    #[serde(default)]
    pub last_sync: i64,
    #[serde(default)]
    pub last_message: String,
}

#[derive(Serialize)]
pub struct SyncState {
    logged_in: bool,
    /// 登录的是哪个平台：github / gitee；没登录时为空
    provider: String,
    login: String,
    name: String,
    avatar: String,
    /// 这个工作区绑定的仓库；没绑就是 null
    repo: Option<RepoRef>,
    last_sync: i64,
    file_count: usize,
    /// 下面三个只在联网比对过之后才有意义
    compared: bool,
    upload: usize,
    download: usize,
    conflicts: Vec<String>,
}

#[derive(Serialize, Clone)]
pub struct RepoRef {
    provider: String,
    owner: String,
    repo: String,
    branch: String,
}

#[derive(Serialize)]
pub struct SyncReport {
    ok: bool,
    uploaded: usize,
    downloaded: usize,
    deleted_remote: usize,
    deleted_local: usize,
    /// 太大 / 软链接之类跳过的文件
    skipped: Vec<String>,
    conflicts: Vec<String>,
    error: Option<String>,
    state: SyncState,
}

#[derive(Serialize)]
pub struct LoginStart {
    /// "device" = 显示 code，让用户去 url 里输入；"browser" = 已经打开了浏览器，等回调；
    /// "config" = 还没配 OAuth 应用，前端要引导填 client_id
    kind: String,
    code: String,
    url: String,
    interval: u64,
    /// 配置目录，kind=config 时告诉用户东西存哪
    hint: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Credential {
    token: String,
    login: String,
    name: String,
    avatar: String,
}

// ---------------- 本地存储 ----------------

fn key(provider: Provider) -> &'static str {
    match provider {
        Provider::Github => "github",
        Provider::Gitee => "gitee",
    }
}

fn config_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("找不到配置目录：{e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败：{e}"))?;
    Ok(dir)
}

fn read_json<T: for<'de> Deserialize<'de> + Default>(path: &Path) -> T {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let text = serde_json::to_string_pretty(value).map_err(|e| format!("序列化失败：{e}"))?;
    std::fs::write(path, text).map_err(|e| format!("写配置失败：{e}"))?;
    // 令牌文件只给自己读
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn credentials_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(config_dir(app)?.join("credentials.json"))
}

fn state_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(config_dir(app)?.join("sync-state.json"))
}

fn load_credentials(app: &tauri::AppHandle) -> BTreeMap<String, Credential> {
    credentials_path(app)
        .map(|path| read_json(&path))
        .unwrap_or_default()
}

fn load_credential(app: &tauri::AppHandle, provider: Provider) -> Option<Credential> {
    load_credentials(app)
        .get(key(provider))
        .filter(|c| !c.token.is_empty())
        .cloned()
}

fn save_credential(app: &tauri::AppHandle, provider: Provider, cred: Credential) -> Result<(), String> {
    let mut all = load_credentials(app);
    all.insert(key(provider).to_string(), cred);
    write_json(&credentials_path(app)?, &all)
}

/// 所有工作区的快照都在这一个文件里，按工作区绝对路径分
fn load_manifests(app: &tauri::AppHandle) -> BTreeMap<String, Manifest> {
    state_path(app)
        .map(|path| read_json(&path))
        .unwrap_or_default()
}

fn save_manifests(
    app: &tauri::AppHandle,
    all: &BTreeMap<String, Manifest>,
) -> Result<(), String> {
    write_json(&state_path(app)?, all)
}

// ---------------- 本地文件扫描 ----------------

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn walk(dir: &Path, prefix: &str, depth: usize, out: &mut BTreeMap<String, PathBuf>) {
    if depth == 0 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        // 隐藏文件（.DS_Store、.git 之类）不参与同步，笔记里也用不上
        if name.starts_with('.') {
            continue;
        }
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        let rel = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };

        if kind.is_dir() {
            if SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            walk(&path, &rel, depth - 1, out);
        } else if kind.is_file() {
            out.insert(rel, path);
        }
    }
}

/// 扫出本地所有参与同步的文件，返回 path → (绝对路径, 内容 sha256)
fn scan_local(root: &Path) -> BTreeMap<String, (PathBuf, String)> {
    let mut files = BTreeMap::new();
    walk(root, "", MAX_DEPTH, &mut files);

    files
        .into_iter()
        .filter_map(|(rel, path)| {
            let meta = std::fs::metadata(&path).ok()?;
            if meta.len() > MAX_FILE_BYTES {
                return None;
            }
            let bytes = std::fs::read(&path).ok()?;
            Some((rel, (path, sha256_hex(&bytes))))
        })
        .collect()
}

// ---------------- 三方比对（纯函数，单测覆盖） ----------------

#[derive(Debug, Default, PartialEq)]
pub struct Plan {
    pub upload: Vec<String>,
    pub download: Vec<String>,
    pub delete_remote: Vec<String>,
    pub delete_local: Vec<String>,
    pub conflicts: Vec<String>,
}

impl Plan {
    pub fn is_empty(&self) -> bool {
        self.upload.is_empty()
            && self.download.is_empty()
            && self.delete_remote.is_empty()
            && self.delete_local.is_empty()
    }
}

pub fn plan(
    local: &BTreeMap<String, String>,
    remote: &BTreeMap<String, String>,
    base: &BTreeMap<String, FileState>,
) -> Plan {
    let mut result = Plan::default();
    let mut paths: Vec<&String> = local.keys().chain(remote.keys()).collect();
    paths.sort();
    paths.dedup();

    for path in paths {
        let lh = local.get(path);
        let rs = remote.get(path);
        let prev = base.get(path);

        match (lh, rs) {
            // 两边都有：看谁动过
            (Some(lh), Some(rs)) => {
                let local_changed = prev.map(|s| &s.local) != Some(lh);
                let remote_changed = prev.map(|s| &s.remote) != Some(rs);

                if !local_changed && !remote_changed {
                    continue;
                }
                if local_changed && !remote_changed {
                    result.upload.push(path.clone());
                } else if !local_changed && remote_changed {
                    result.download.push(path.clone());
                } else {
                    // 两边都动过。内容其实一样的话（比如同一段文字两边都写了）不算冲突
                    if prev.is_some() && lh == rs {
                        continue;
                    }
                    result.conflicts.push(path.clone());
                }
            }
            // 只有本地有
            (Some(lh), None) => match prev {
                Some(state) if &state.local == lh => result.delete_local.push(path.clone()),
                Some(_) => result.conflicts.push(path.clone()),
                None => result.upload.push(path.clone()),
            },
            // 只有远端有
            (None, Some(rs)) => match prev {
                Some(state) if &state.remote == rs => result.delete_remote.push(path.clone()),
                Some(_) => result.conflicts.push(path.clone()),
                None => result.download.push(path.clone()),
            },
            (None, None) => {}
        }
    }

    result
}

// ---------------- 联网拿远端快照 ----------------

struct Remote {
    provider: Provider,
    token: String,
    owner: String,
    repo: String,
    branch: String,
}

impl Remote {
    fn tree(&self) -> Result<Vec<api::RemoteFile>, String> {
        api::tree(
            self.provider,
            &self.token,
            &self.owner,
            &self.repo,
            &self.branch,
        )
    }
}

fn remote_of(app: &tauri::AppHandle, manifest: &Manifest) -> Result<Remote, String> {
    let provider = Provider::parse(&manifest.provider)?;
    let cred = load_credential(app, provider).ok_or("还没登录")?;
    Ok(Remote {
        provider,
        token: cred.token,
        owner: manifest.owner.clone(),
        repo: manifest.repo.clone(),
        branch: manifest.branch.clone(),
    })
}

fn shas(files: &[api::RemoteFile]) -> BTreeMap<String, String> {
    files
        .iter()
        .map(|f| (f.path.clone(), f.sha.clone()))
        .collect()
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn empty_state(app: &tauri::AppHandle, provider: Option<Provider>) -> SyncState {
    let cred = provider.and_then(|p| load_credential(app, p));
    SyncState {
        logged_in: cred.is_some(),
        provider: provider.map(|p| key(p).to_string()).unwrap_or_default(),
        login: cred.as_ref().map(|c| c.login.clone()).unwrap_or_default(),
        name: cred.as_ref().map(|c| c.name.clone()).unwrap_or_default(),
        avatar: cred.as_ref().map(|c| c.avatar.clone()).unwrap_or_default(),
        repo: None,
        last_sync: 0,
        file_count: 0,
        compared: false,
        upload: 0,
        download: 0,
        conflicts: Vec::new(),
    }
}

fn build_state(app: &tauri::AppHandle, root: &str, online: bool) -> Result<SyncState, String> {
    let manifests = load_manifests(app);
    let manifest = manifests.get(root);

    let provider = manifest
        .map(|m| Provider::parse(&m.provider))
        .transpose()
        .ok()
        .flatten();

    let mut state = empty_state(app, provider);
    let Some(manifest) = manifest else {
        state.file_count = scan_local(Path::new(root)).len();
        return Ok(state);
    };

    state.repo = Some(RepoRef {
        provider: manifest.provider.clone(),
        owner: manifest.owner.clone(),
        repo: manifest.repo.clone(),
        branch: manifest.branch.clone(),
    });
    state.last_sync = manifest.last_sync;

    let local = scan_local(Path::new(root));
    state.file_count = local.len();

    let local_hashes: BTreeMap<String, String> = local
        .iter()
        .map(|(path, (_, hash))| (path.clone(), hash.clone()))
        .collect();
    // 先不联网也能看出"本地有几个文件动过"
    state.upload = plan(&local_hashes, &BTreeMap::new(), &manifest.files).upload.len();

    if !online {
        return Ok(state);
    }

    match remote_of(app, manifest).and_then(|remote| remote.tree()) {
        Ok(files) => {
            let remote_hashes = shas(&files);
            let p = plan(&local_hashes, &remote_hashes, &manifest.files);
            state.compared = true;
            state.upload = p.upload.len() + p.delete_remote.len();
            state.download = p.download.len() + p.delete_local.len();
            state.conflicts = p.conflicts;
        }
        Err(err) => {
            // 联网失败不算致命：本地信息照旧显示，把原因带回去
            state.conflicts = vec![err];
        }
    }

    Ok(state)
}

// ---------------- 命令 ----------------

#[tauri::command]
pub async fn sync_status(
    app: tauri::AppHandle,
    root: String,
    online: Option<bool>,
) -> Result<SyncState, String> {
    tauri::async_runtime::spawn_blocking(move || build_state(&app, &root, online.unwrap_or(false)))
        .await
        .map_err(|e| format!("读取同步状态失败：{e}"))?
}

/// 验证令牌并存下来。OAuth 走完之后也调它，只是 token 来源不同。
#[tauri::command]
pub async fn sync_login_token(
    app: tauri::AppHandle,
    provider: String,
    token: String,
) -> Result<SyncState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let provider = Provider::parse(&provider)?;
        let token = token.trim().to_string();
        if token.is_empty() {
            return Err("令牌不能为空".to_string());
        }
        let account = api::user(provider, &token)?;
        save_credential(
            &app,
            provider,
            Credential {
                token,
                login: account.login,
                name: account.name,
                avatar: account.avatar,
            },
        )?;
        Ok(empty_state(&app, Some(provider)))
    })
    .await
    .map_err(|e| format!("登录失败：{e}"))?
}

#[tauri::command]
pub async fn sync_logout(app: tauri::AppHandle, provider: String) -> Result<SyncState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let provider = Provider::parse(&provider)?;
        let mut all = load_credentials(&app);
        all.remove(key(provider));
        write_json(&credentials_path(&app)?, &all)?;
        Ok(empty_state(&app, None))
    })
    .await
    .map_err(|e| format!("退出登录失败：{e}"))?
}

#[tauri::command]
pub async fn sync_repos(
    app: tauri::AppHandle,
    provider: String,
) -> Result<Vec<api::RemoteRepo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let provider = Provider::parse(&provider)?;
        let cred = load_credential(&app, provider).ok_or("还没登录")?;
        api::repos(provider, &cred.token)
    })
    .await
    .map_err(|e| format!("获取仓库列表失败：{e}"))?
}

/// 新建一个私有仓库并直接绑到当前工作区——小白不该被"先去网站上建仓库"卡住
#[tauri::command]
pub async fn sync_create_repo(
    app: tauri::AppHandle,
    root: String,
    provider: String,
    name: String,
    private: Option<bool>,
) -> Result<api::RemoteRepo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let provider = Provider::parse(&provider)?;
        let cred = load_credential(&app, provider).ok_or("还没登录")?;

        let name = name.trim().to_string();
        if name.is_empty() {
            return Err("仓库名不能为空".to_string());
        }
        // 仓库名有限制：字母数字、- _ . 都行，但空格和中文会被拒
        if name.chars().any(|c| c.is_whitespace()) {
            return Err("仓库名不能带空格".to_string());
        }

        let repo = api::create_repo(provider, &cred.token, &name, private.unwrap_or(true))?;

        let mut all = load_manifests(&app);
        let manifest = all.entry(root.clone()).or_default();
        manifest.files.clear();
        manifest.provider = key(provider).to_string();
        manifest.owner = repo.owner.clone();
        manifest.repo = repo.name.clone();
        manifest.branch = repo.branch.clone();
        save_manifests(&app, &all)?;

        Ok(repo)
    })
    .await
    .map_err(|e| format!("新建仓库失败：{e}"))?
}

/// 把这个工作区绑到某个仓库上（不联网，绑定即生效）
#[tauri::command]
pub async fn sync_bind(
    app: tauri::AppHandle,
    root: String,
    provider: String,
    owner: String,
    repo: String,
    branch: String,
) -> Result<SyncState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let provider = Provider::parse(&provider)?;
        if load_credential(&app, provider).is_none() {
            return Err(format!("还没登录 {}", provider.label()));
        }

        let mut all = load_manifests(&app);
        let manifest = all.entry(root.clone()).or_default();
        // 换仓库等于重新开始，之前的快照不能再用来判断谁改了
        if manifest.owner != owner || manifest.repo != repo || manifest.branch != branch {
            manifest.files.clear();
        }
        manifest.provider = key(provider).to_string();
        manifest.owner = owner;
        manifest.repo = repo;
        manifest.branch = branch;
        save_manifests(&app, &all)?;

        build_state(&app, &root, false)
    })
    .await
    .map_err(|e| format!("绑定仓库失败：{e}"))?
}

fn push_inner(app: &tauri::AppHandle, root: &str) -> Result<SyncReport, String> {
    let mut all = load_manifests(app);
    let manifest = all.get(root).cloned().ok_or("这个工作区还没绑定仓库")?;
    let remote = remote_of(app, &manifest)?;

    let local = scan_local(Path::new(root));
    let local_hashes: BTreeMap<String, String> = local
        .iter()
        .map(|(path, (_, hash))| (path.clone(), hash.clone()))
        .collect();

    let files = remote.tree()?;
    let remote_hashes = shas(&files);
    let p = plan(&local_hashes, &remote_hashes, &manifest.files);

    let mut report = SyncReport {
        ok: true,
        uploaded: 0,
        downloaded: 0,
        deleted_remote: 0,
        deleted_local: 0,
        skipped: Vec::new(),
        conflicts: p.conflicts.clone(),
        error: None,
        state: empty_state(app, Some(remote.provider)),
    };

    if !p.conflicts.is_empty() {
        report.ok = false;
        report.error = Some("有文件两边都改过，先处理冲突再推".to_string());
        return Ok(report);
    }
    if p.download.len() + p.delete_local.len() > 0 {
        report.ok = false;
        report.error = Some("远端有新内容，先拉取再推送".to_string());
        return Ok(report);
    }

    let mut changes: Vec<Change> = Vec::new();
    for path in &p.upload {
        let Some((abs, _)) = local.get(path) else {
            continue;
        };
        match std::fs::read(abs) {
            Ok(bytes) => changes.push(Change {
                path: path.clone(),
                data: Some(bytes),
                existed: remote_hashes.contains_key(path),
            }),
            Err(_) => report.skipped.push(path.clone()),
        }
    }
    for path in &p.delete_remote {
        changes.push(Change {
            path: path.clone(),
            data: None,
            existed: true,
        });
    }

    if changes.is_empty() {
        report.error = Some("没有需要上传的改动".to_string());
        report.state = build_state(app, root, true)?;
        return Ok(report);
    }

    api::commit(
        remote.provider,
        &remote.token,
        &remote.owner,
        &remote.repo,
        &remote.branch,
        "墨笺同步",
        &changes,
    )?;

    report.uploaded = p.upload.len();
    report.deleted_remote = p.delete_remote.len();

    // 提交后重新取一次目录树，快照按新状态重建，后面判断才不会错位
    if let Ok(fresh) = remote.tree() {
        let fresh_hashes = shas(&fresh);
        let local_now = scan_local(Path::new(root));
        let manifest = all.entry(root.to_string()).or_default();
        manifest.files = rebuild(&local_now, &fresh_hashes);
        manifest.last_sync = now();
        save_manifests(app, &all)?;
    }

    report.state = build_state(app, root, true)?;
    Ok(report)
}

fn rebuild(
    local: &BTreeMap<String, (PathBuf, String)>,
    remote: &BTreeMap<String, String>,
) -> BTreeMap<String, FileState> {
    remote
        .iter()
        .filter_map(|(path, sha)| {
            let (_, hash) = local.get(path)?;
            Some((
                path.clone(),
                FileState {
                    local: hash.clone(),
                    remote: sha.clone(),
                },
            ))
        })
        .collect()
}

fn pull_inner(app: &tauri::AppHandle, root: &str) -> Result<SyncReport, String> {
    let mut all = load_manifests(app);
    let manifest = all.get(root).cloned().ok_or("这个工作区还没绑定仓库")?;
    let remote = remote_of(app, &manifest)?;

    let local = scan_local(Path::new(root));
    let local_hashes: BTreeMap<String, String> = local
        .iter()
        .map(|(path, (_, hash))| (path.clone(), hash.clone()))
        .collect();

    let files = remote.tree()?;
    let remote_hashes = shas(&files);
    let p = plan(&local_hashes, &remote_hashes, &manifest.files);

    let mut report = SyncReport {
        ok: true,
        uploaded: 0,
        downloaded: 0,
        deleted_remote: 0,
        deleted_local: 0,
        skipped: Vec::new(),
        conflicts: p.conflicts.clone(),
        error: None,
        state: empty_state(app, Some(remote.provider)),
    };

    if !p.conflicts.is_empty() {
        report.ok = false;
        report.error = Some("有文件两边都改过，先处理冲突再拉".to_string());
        return Ok(report);
    }

    let root_path = Path::new(root);
    for path in &p.download {
        let Some(entry) = files.iter().find(|f| &f.path == path) else {
            continue;
        };
        match api::blob(
            remote.provider,
            &remote.token,
            &remote.owner,
            &remote.repo,
            &entry.sha,
        ) {
            Ok(bytes) => {
                let target = root_path.join(path);
                if let Some(parent) = target.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                if std::fs::write(&target, bytes).is_ok() {
                    report.downloaded += 1;
                } else {
                    report.skipped.push(path.clone());
                }
            }
            Err(_) => report.skipped.push(path.clone()),
        }
    }

    for path in &p.delete_local {
        let target = root_path.join(path);
        if std::fs::remove_file(&target).is_ok() {
            report.deleted_local += 1;
        }
    }

    let local_now = scan_local(root_path);
    let manifest = all.entry(root.to_string()).or_default();
    manifest.files = rebuild(&local_now, &remote_hashes);
    manifest.last_sync = now();
    save_manifests(app, &all)?;

    report.state = build_state(app, root, true)?;
    Ok(report)
}

#[tauri::command]
pub async fn sync_push(app: tauri::AppHandle, root: String) -> Result<SyncReport, String> {
    tauri::async_runtime::spawn_blocking(move || push_inner(&app, &root))
        .await
        .map_err(|e| format!("推送失败：{e}"))?
}

#[tauri::command]
pub async fn sync_pull(app: tauri::AppHandle, root: String) -> Result<SyncReport, String> {
    tauri::async_runtime::spawn_blocking(move || pull_inner(&app, &root))
        .await
        .map_err(|e| format!("拉取失败：{e}"))?
}

// ---------------- 登录流程 ----------------

#[derive(Default)]
struct OAuthConfig {
    github_client_id: Option<String>,
    gitee_client_id: Option<String>,
    gitee_client_secret: Option<String>,
    gitee_redirect: String,
}

#[derive(Default, Deserialize, Serialize)]
struct OAuthFile {
    #[serde(default)]
    github_client_id: String,
    #[serde(default)]
    gitee_client_id: String,
    #[serde(default)]
    gitee_client_secret: String,
    #[serde(default)]
    gitee_redirect: String,
}

fn oauth_config(app: &tauri::AppHandle) -> OAuthConfig {
    let file: OAuthFile = config_dir(app)
        .map(|dir| read_json(&dir.join("oauth.json")))
        .unwrap_or_default();

    let pick = |env: &str, from_file: &str| {
        std::env::var(env)
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| Some(from_file.to_string()).filter(|s| !s.trim().is_empty()))
    };

    OAuthConfig {
        github_client_id: pick("MOJIAN_GITHUB_CLIENT_ID", &file.github_client_id),
        gitee_client_id: pick("MOJIAN_GITEE_CLIENT_ID", &file.gitee_client_id),
        gitee_client_secret: pick("MOJIAN_GITEE_CLIENT_SECRET", &file.gitee_client_secret),
        gitee_redirect: if file.gitee_redirect.trim().is_empty() {
            "http://127.0.0.1:45678/callback".to_string()
        } else {
            file.gitee_redirect
        },
    }
}

/// 待完成的登录：GitHub 存 device_code 用来轮询，Gitee 存回调拿到的 code
#[derive(Default)]
struct Pending {
    github: Option<(String, String)>, // (client_id, device_code)
    gitee_code: Option<String>,
    gitee_error: Option<String>,
}

static PENDING: Mutex<Pending> = Mutex::new(Pending {
    github: None,
    gitee_code: None,
    gitee_error: None,
});

#[tauri::command]
pub async fn sync_login_start(
    app: tauri::AppHandle,
    provider: String,
) -> Result<LoginStart, String> {
    let provider = Provider::parse(&provider)?;
    let config = oauth_config(&app);

    // 没配 OAuth 应用不是错误：告诉前端去引导用户填 client_id
    let need_config = |app: &tauri::AppHandle| -> LoginStart {
        LoginStart {
            kind: "config".to_string(),
            code: String::new(),
            url: String::new(),
            interval: 0,
            hint: config_dir(app)
                .map(|dir| dir.to_string_lossy().to_string())
                .unwrap_or_default(),
        }
    };

    match provider {
        Provider::Github => {
            let Some(client_id) = config.github_client_id.clone() else {
                return Ok(need_config(&app));
            };
            let start = api::github_device_start(&client_id)?;

            let mut pending = PENDING.lock().map_err(|_| "状态锁坏了")?;
            pending.github = Some((client_id, start.device_code.clone()));

            Ok(LoginStart {
                kind: "device".to_string(),
                code: start.user_code,
                url: start.url,
                interval: start.interval,
                hint: String::new(),
            })
        }
        Provider::Gitee => {
            let Some(client_id) = config.gitee_client_id.clone() else {
                return Ok(need_config(&app));
            };
            if config.gitee_client_secret.is_none() {
                return Ok(need_config(&app));
            }
            let url = api::gitee_authorize_url(&client_id, &config.gitee_redirect);

            {
                let mut pending = PENDING.lock().map_err(|_| "状态锁坏了")?;
                pending.gitee_code = None;
                pending.gitee_error = None;
            }
            start_loopback(&config.gitee_redirect)?;
            open_browser(&url);

            Ok(LoginStart {
                kind: "browser".to_string(),
                code: String::new(),
                url,
                interval: 2,
                hint: String::new(),
            })
        }
    }
}

/// 在应用里直接填 OAuth 应用信息，不用手动去改 JSON 文件
#[tauri::command]
pub async fn sync_oauth_setup(
    app: tauri::AppHandle,
    provider: String,
    client_id: String,
    client_secret: Option<String>,
    redirect: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let provider = Provider::parse(&provider)?;
        let client_id = client_id.trim().to_string();
        if client_id.is_empty() {
            return Err("Client ID 不能为空".to_string());
        }

        let dir = config_dir(&app)?;
        let path = dir.join("oauth.json");
        let mut file: OAuthFile = read_json(&path);

        match provider {
            Provider::Github => file.github_client_id = client_id,
            Provider::Gitee => {
                let secret = client_secret.unwrap_or_default().trim().to_string();
                if secret.is_empty() {
                    return Err("Gitee 还需要 Client Secret".to_string());
                }
                file.gitee_client_id = client_id;
                file.gitee_client_secret = secret;
                if let Some(redirect) = redirect.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                    file.gitee_redirect = redirect;
                }
            }
        }

        write_json(&path, &file)
    })
    .await
    .map_err(|e| format!("保存 OAuth 配置失败：{e}"))?
}

#[tauri::command]
pub async fn sync_login_wait(
    app: tauri::AppHandle,
    provider: String,
) -> Result<SyncState, String> {
    let provider = Provider::parse(&provider)?;
    let config = oauth_config(&app);

    // 放在阻塞线程里等，别卡住主线程
    let token = match provider {
        Provider::Github => {
            let (client_id, device_code) = {
                let pending = PENDING.lock().map_err(|_| "状态锁坏了")?;
                pending.github.clone().ok_or("没有进行中的登录，先点一次登录")?
            };
            let deadline = SystemTime::now() + Duration::from_secs(300);
            loop {
                if SystemTime::now() > deadline {
                    return Err("等太久没授权，重新点一次登录".to_string());
                }
                match api::github_device_poll(&client_id, &device_code)? {
                    Some(token) => break token,
                    None => std::thread::sleep(Duration::from_secs(5)),
                }
            }
        }
        Provider::Gitee => {
            let deadline = SystemTime::now() + Duration::from_secs(300);
            loop {
                {
                    let mut pending = PENDING.lock().map_err(|_| "状态锁坏了")?;
                    if let Some(err) = pending.gitee_error.take() {
                        return Err(err);
                    }
                    if let Some(code) = pending.gitee_code.take() {
                        let client_id = config.gitee_client_id.clone().ok_or("缺 client_id")?;
                        let secret = config
                            .gitee_client_secret
                            .clone()
                            .ok_or("缺 client_secret")?;
                        break api::gitee_exchange(
                            &client_id,
                            &secret,
                            &config.gitee_redirect,
                            &code,
                        )?;
                    }
                }
                if SystemTime::now() > deadline {
                    return Err("等太久没回调，重新点一次登录".to_string());
                }
                std::thread::sleep(Duration::from_millis(800));
            }
        }
    };

    let task = {
        let app = app.clone();
        let provider = provider;
        let token = token.clone();
        move || -> Result<SyncState, String> {
            let account = api::user(provider, &token)?;
            save_credential(
                &app,
                provider,
                Credential {
                    token,
                    login: account.login,
                    name: account.name,
                    avatar: account.avatar,
                },
            )?;
            Ok(empty_state(&app, Some(provider)))
        }
    };
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|e| format!("保存登录状态失败：{e}"))?
}

/// 起一个只处理一次回调的本地 HTTP 服务（Gitee 的 OAuth 需要回调地址）
fn start_loopback(redirect: &str) -> Result<(), String> {
    let addr = redirect
        .trim_start_matches("http://")
        .split('/')
        .next()
        .ok_or("回调地址格式不对")?;
    if !addr.starts_with("127.0.0.1") && !addr.starts_with("localhost") {
        return Err("回调地址必须是本机地址（127.0.0.1）".to_string());
    }

    let listener = TcpListener::bind(addr).map_err(|e| {
        format!("本地回调端口被占用了（{addr}）：{e}\n关掉占用的程序，或者改 oauth.json 里的回调地址")
    })?;

    std::thread::spawn(move || {
        // 只等一次，超时就退出，免得留个线程挂着
        let _ = listener.set_nonblocking(false);
        for stream in listener.incoming().take(1).flatten() {
            handle_callback(stream);
        }
    });

    Ok(())
}

fn handle_callback(mut stream: std::net::TcpStream) {
    let mut buffer = [0u8; 4096];
    let read = stream.read(&mut buffer).unwrap_or(0);
    let request = String::from_utf8_lossy(&buffer[..read]).to_string();

    let code = request
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|target| target.split_once('?'))
        .map(|(_, query)| query)
        .and_then(|query| {
            query.split('&').find_map(|pair| {
                pair.strip_prefix("code=").map(|value| {
                    value.split('&').next().unwrap_or(value).to_string()
                })
            })
        });

    if let Ok(mut pending) = PENDING.lock() {
        match code {
            Some(code) => pending.gitee_code = Some(code),
            None => pending.gitee_error = Some("回调里没有 code，可能是在授权页点了取消".to_string()),
        }
    }

    let body = "<!doctype html><meta charset=utf-8><title>墨笺</title>\
                <body style=\"font:16px -apple-system,sans-serif;padding:48px;text-align:center;color:#2c2b29\">\
                <p>授权完成，可以回到墨笺了。</p></body>";
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn open_browser(url: &str) {
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(url).spawn();
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("cmd")
        .args(["/C", "start", "", url])
        .spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let _ = std::process::Command::new("xdg-open").arg(url).spawn();
}

// ---------------- 单测 ----------------

#[cfg(test)]
mod tests {
    use super::*;

    fn map(items: &[(&str, &str)]) -> BTreeMap<String, String> {
        items
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn base(items: &[(&str, &str, &str)]) -> BTreeMap<String, FileState> {
        items
            .iter()
            .map(|(k, l, r)| {
                (
                    k.to_string(),
                    FileState {
                        local: l.to_string(),
                        remote: r.to_string(),
                    },
                )
            })
            .collect()
    }

    #[test]
    fn uploads_new_local_file() {
        let local = map(&[("a.md", "h1")]);
        let p = plan(&local, &BTreeMap::new(), &BTreeMap::new());
        assert_eq!(p.upload, vec!["a.md"]);
        assert!(p.conflicts.is_empty());
    }

    #[test]
    fn downloads_new_remote_file() {
        let remote = map(&[("b.md", "r1")]);
        let p = plan(&BTreeMap::new(), &remote, &BTreeMap::new());
        assert_eq!(p.download, vec!["b.md"]);
    }

    #[test]
    fn ignores_unchanged_files() {
        let local = map(&[("a.md", "h1")]);
        let remote = map(&[("a.md", "r1")]);
        let snapshot = base(&[("a.md", "h1", "r1")]);
        let p = plan(&local, &remote, &snapshot);
        assert!(p.is_empty(), "{p:?}");
    }

    #[test]
    fn uploads_when_only_local_changed() {
        let local = map(&[("a.md", "h2")]);
        let remote = map(&[("a.md", "r1")]);
        let snapshot = base(&[("a.md", "h1", "r1")]);
        let p = plan(&local, &remote, &snapshot);
        assert_eq!(p.upload, vec!["a.md"]);
    }

    #[test]
    fn downloads_when_only_remote_changed() {
        let local = map(&[("a.md", "h1")]);
        let remote = map(&[("a.md", "r2")]);
        let snapshot = base(&[("a.md", "h1", "r1")]);
        let p = plan(&local, &remote, &snapshot);
        assert_eq!(p.download, vec!["a.md"]);
    }

    #[test]
    fn both_changed_is_conflict() {
        let local = map(&[("a.md", "h2")]);
        let remote = map(&[("a.md", "r2")]);
        let snapshot = base(&[("a.md", "h1", "r1")]);
        let p = plan(&local, &remote, &snapshot);
        assert_eq!(p.conflicts, vec!["a.md"]);
        assert!(p.upload.is_empty() && p.download.is_empty());
    }

    #[test]
    fn local_delete_removes_remote() {
        let remote = map(&[("a.md", "r1")]);
        let snapshot = base(&[("a.md", "h1", "r1")]);
        let p = plan(&BTreeMap::new(), &remote, &snapshot);
        assert_eq!(p.delete_remote, vec!["a.md"]);
    }

    #[test]
    fn remote_delete_removes_local() {
        let local = map(&[("a.md", "h1")]);
        let snapshot = base(&[("a.md", "h1", "r1")]);
        let p = plan(&local, &BTreeMap::new(), &snapshot);
        assert_eq!(p.delete_local, vec!["a.md"]);
    }

    #[test]
    fn delete_plus_edit_is_conflict() {
        // 远端删了，本地又改过：不能跟着删，会丢内容
        let local = map(&[("a.md", "h2")]);
        let snapshot = base(&[("a.md", "h1", "r1")]);
        let p = plan(&local, &BTreeMap::new(), &snapshot);
        assert_eq!(p.conflicts, vec!["a.md"]);
        assert!(p.delete_local.is_empty());
    }

    #[test]
    fn scans_and_skips_hidden() {
        let root = std::env::temp_dir().join("mojian_sync_scan");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("子目录")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join("a.md"), "a").unwrap();
        std::fs::write(root.join("子目录/b.md"), "b").unwrap();
        std::fs::write(root.join(".DS_Store"), "x").unwrap();
        std::fs::write(root.join(".git/config"), "x").unwrap();

        let files = scan_local(&root);
        let names: Vec<&String> = files.keys().collect();
        assert_eq!(names, vec!["a.md", "子目录/b.md"]);

        std::fs::remove_dir_all(&root).ok();
    }
}
