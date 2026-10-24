//! GitHub / Gitee 的 HTTP 客户端。
//!
//! 只包同步用得到的几个接口，不做通用 SDK：
//! - 读：用户信息、仓库列表、目录树、单个 blob
//! - 写：GitHub 走 Git Data 四步（blob → tree → commit → 移动 ref），
//!   Gitee 没有 Git Data 写接口，走它的批量提交 `POST /repos/{o}/{r}/commits`
//!
//! 两个平台的返回结构高度相似（Gitee 基本照着 GitHub 的字段做的），
//! 所以字段都用 serde_json::Value 现取，不给每个响应写一套结构体。

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

pub const GH_API: &str = "https://api.github.com";
pub const GITEE_API: &str = "https://gitee.com/api/v5";

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Github,
    Gitee,
}

impl Provider {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_lowercase().as_str() {
            "github" => Ok(Self::Github),
            "gitee" => Ok(Self::Gitee),
            other => Err(format!("不认识的平台：{other}")),
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Github => "GitHub",
            Self::Gitee => "Gitee",
        }
    }
}

#[derive(Serialize, Clone)]
pub struct Account {
    pub provider: Provider,
    pub login: String,
    pub name: String,
    pub avatar: String,
}

#[derive(Serialize, Clone)]
pub struct RemoteRepo {
    pub owner: String,
    pub name: String,
    pub branch: String,
    pub private: bool,
    pub updated: String,
}

#[derive(Serialize, Clone)]
pub struct RemoteFile {
    pub path: String,
    pub sha: String,
    pub size: u64,
}

/// 一次提交里的一项改动
pub struct Change {
    pub path: String,
    /// None 表示删除
    pub data: Option<Vec<u8>>,
    /// 远端是不是已经有这个文件（Gitee 要区分 create / update）
    pub existed: bool,
}

// ---------------- 底层请求 ----------------

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(45))
        .user_agent("Mojian/0.1")
        .build()
}

fn build(provider: Provider, token: &str, method: &str, path: &str) -> ureq::Request {
    let base = match provider {
        Provider::Github => GH_API,
        Provider::Gitee => GITEE_API,
    };
    let mut url = format!("{base}{path}");

    // Gitee 支持 access_token 查询参数，比塞 header 少踩坑
    if provider == Provider::Gitee {
        let sep = if url.contains('?') { '&' } else { '?' };
        url = format!("{url}{sep}access_token={}", encode(&token));
    }

    let request = match method {
        "GET" => agent().get(&url),
        "POST" => agent().post(&url),
        "PUT" => agent().put(&url),
        "PATCH" => agent().patch(&url),
        "DELETE" => agent().delete(&url),
        _ => agent().get(&url),
    };

    match provider {
        Provider::Github => request
            .set("Authorization", &format!("Bearer {token}"))
            .set("Accept", "application/vnd.github+json")
            .set("X-GitHub-Api-Version", "2022-11-28"),
        Provider::Gitee => request.set("Accept", "application/json"),
    }
}

/// 极简的查询参数转义（token 里只会出现 ASCII，够用）
fn encode(raw: &str) -> String {
    raw.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            other => format!("%{other:02X}"),
        })
        .collect()
}

fn finish(provider: Provider, result: Result<ureq::Response, ureq::Error>) -> Result<Value, String> {
    match result {
        Ok(response) => {
            let text = response.into_string().map_err(|e| format!("读取响应失败：{e}"))?;
            if text.trim().is_empty() {
                return Ok(Value::Null);
            }
            serde_json::from_str(&text).map_err(|e| format!("响应不是 JSON：{e}"))
        }
        Err(ureq::Error::Status(code, response)) => {
            let body = response.into_string().unwrap_or_default();
            Err(http_error(provider, code, &body))
        }
        Err(e) => Err(format!("连不上 {}：{e}", provider.label())),
    }
}

/// 把 HTTP 错误码翻成人话：401/403/404 是最常见的三种
fn http_error(provider: Provider, code: u16, body: &str) -> String {
    // 尽量把 API 返回的 message 抠出来，比只给状态码有用
    let detail = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v.get("message")
                .and_then(|m| m.as_str())
                .map(|s| s.to_string())
        })
        .unwrap_or_else(|| body.chars().take(300).collect());

    let hint = match code {
        401 => "登录状态失效了，重新登录一次",
        403 => "没有权限，或者触发了接口频率限制（等一会儿再试）",
        404 => "仓库 / 分支不存在，或者这个账号看不到它",
        422 => "请求被拒绝，通常是分支名不对或者文件太大",
        429 => "操作太频繁，等一会儿再试",
        _ => "接口返回了错误",
    };

    if detail.is_empty() {
        format!("{}：{hint}（{code}）", provider.label())
    } else {
        format!("{}：{hint}\n\n{detail}（{code}）", provider.label())
    }
}

fn get(provider: Provider, token: &str, path: &str) -> Result<Value, String> {
    finish(provider, build(provider, token, "GET", path).call())
}

fn send(
    provider: Provider,
    token: &str,
    method: &str,
    path: &str,
    body: Value,
) -> Result<Value, String> {
    finish(provider, build(provider, token, method, path).send_json(body))
}

// ---------------- 账号 ----------------

pub fn user(provider: Provider, token: &str) -> Result<Account, String> {
    let v = get(provider, token, "/user")?;
    let login = v["login"].as_str().unwrap_or_default().to_string();
    if login.is_empty() {
        return Err("这个令牌拿不到用户信息，检查一下权限范围".to_string());
    }
    Ok(Account {
        provider,
        name: v["name"].as_str().unwrap_or(&login).to_string(),
        avatar: v["avatar_url"].as_str().unwrap_or_default().to_string(),
        login,
    })
}

pub fn repos(provider: Provider, token: &str) -> Result<Vec<RemoteRepo>, String> {
    let path = match provider {
        Provider::Github => "/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator",
        Provider::Gitee => "/user/repos?per_page=100&sort=updated&visibility=all",
    };
    let v = get(provider, token, path)?;
    let items = v.as_array().ok_or("仓库列表格式不对")?;

    Ok(items
        .iter()
        .filter_map(|item| {
            let full = item["full_name"].as_str()?;
            let (owner, name) = full.split_once('/')?;
            Some(RemoteRepo {
                owner: owner.to_string(),
                name: name.to_string(),
                branch: item["default_branch"].as_str().unwrap_or("main").to_string(),
                private: item["private"].as_bool().unwrap_or(false),
                updated: item["updated_at"].as_str().unwrap_or_default().to_string(),
            })
        })
        .collect())
}

// ---------------- 读仓库 ----------------

pub fn tree(
    provider: Provider,
    token: &str,
    owner: &str,
    repo: &str,
    branch: &str,
) -> Result<Vec<RemoteFile>, String> {
    let path = format!("/repos/{owner}/{repo}/git/trees/{branch}?recursive=1");
    let v = match get(provider, token, &path) {
        Ok(v) => v,
        // 刚建好的空仓库没有分支，接口给 404：这里当成"什么都没有"，
        // 让首次推送去创建第一笔提交，而不是报错挡住用户
        Err(err) if err.contains("（404）") => return Ok(Vec::new()),
        Err(err) => return Err(err),
    };

    // 空仓库会返回 404 / 空树，当成"什么都没有"处理，不算错
    if v.is_null() {
        return Ok(Vec::new());
    }
    if v["truncated"].as_bool().unwrap_or(false) {
        return Err("仓库文件太多，目录树被接口截断了。这种规模的仓库请继续用 git 同步".to_string());
    }

    let items = match v["tree"].as_array() {
        Some(list) => list,
        None => return Ok(Vec::new()),
    };

    Ok(items
        .iter()
        .filter(|item| item["type"].as_str() == Some("blob"))
        .filter_map(|item| {
            Some(RemoteFile {
                path: item["path"].as_str()?.to_string(),
                sha: item["sha"].as_str()?.to_string(),
                size: item["size"].as_u64().unwrap_or(0),
            })
        })
        .collect())
}

pub fn blob(provider: Provider, token: &str, owner: &str, repo: &str, sha: &str) -> Result<Vec<u8>, String> {
    let path = format!("/repos/{owner}/{repo}/git/blobs/{sha}");
    let v = get(provider, token, &path)?;
    let content = v["content"].as_str().ok_or("这个 blob 没有内容")?;
    let encoding = v["encoding"].as_str().unwrap_or("base64");

    if encoding == "base64" {
        // GitHub 的 base64 每 60 个字符插一个换行，先清掉
        let clean: String = content.chars().filter(|c| !c.is_whitespace()).collect();
        STANDARD
            .decode(clean.as_bytes())
            .map_err(|e| format!("文件内容解码失败：{e}"))
    } else {
        Ok(content.as_bytes().to_vec())
    }
}

// ---------------- 写仓库 ----------------

pub fn commit(
    provider: Provider,
    token: &str,
    owner: &str,
    repo: &str,
    branch: &str,
    message: &str,
    changes: &[Change],
) -> Result<(), String> {
    if changes.is_empty() {
        return Ok(());
    }
    match provider {
        Provider::Github => commit_github(token, owner, repo, branch, message, changes),
        Provider::Gitee => commit_gitee(token, owner, repo, branch, message, changes),
    }
}

/// GitHub：blob → tree → commit → 移动 ref，全程一次请求一件事，最后一步才改分支
fn commit_github(
    token: &str,
    owner: &str,
    repo: &str,
    branch: &str,
    message: &str,
    changes: &[Change],
) -> Result<(), String> {
    let p = Provider::Github;

    // 现有分支头；空仓库时拿不到，那就创建第一笔提交
    let head = get(p, token, &format!("/repos/{owner}/{repo}/git/ref/heads/{branch}"))
        .ok()
        .and_then(|v| v["object"]["sha"].as_str().map(|s| s.to_string()));

    let base_tree = match &head {
        Some(sha) => get(p, token, &format!("/repos/{owner}/{repo}/git/commits/{sha}"))
            .ok()
            .and_then(|v| v["tree"]["sha"].as_str().map(|s| s.to_string())),
        None => None,
    };

    let mut entries: Vec<Value> = Vec::new();
    for change in changes {
        match &change.data {
            Some(bytes) => {
                let blob = send(
                    p,
                    token,
                    "POST",
                    &format!("/repos/{owner}/{repo}/git/blobs"),
                    json!({ "content": STANDARD.encode(bytes), "encoding": "base64" }),
                )?;
                let sha = blob["sha"].as_str().ok_or("创建 blob 失败")?.to_string();
                entries.push(json!({
                    "path": change.path,
                    "mode": "100644",
                    "type": "blob",
                    "sha": sha,
                }));
            }
            // GitHub 里删除 = 在 tree 里把 sha 置空
            None => entries.push(json!({
                "path": change.path,
                "mode": "100644",
                "type": "blob",
                "sha": Value::Null,
            })),
        }
    }

    let mut body = json!({ "tree": entries });
    if let Some(tree) = &base_tree {
        body["base_tree"] = json!(tree);
    }
    let tree = send(p, token, "POST", &format!("/repos/{owner}/{repo}/git/trees"), body)?;
    let tree_sha = tree["sha"].as_str().ok_or("创建 tree 失败")?.to_string();

    let mut commit_body = json!({ "message": message, "tree": tree_sha });
    if let Some(head) = &head {
        commit_body["parents"] = json!([head]);
    }
    let commit = send(
        p,
        token,
        "POST",
        &format!("/repos/{owner}/{repo}/git/commits"),
        commit_body,
    )?;
    let commit_sha = commit["sha"].as_str().ok_or("创建 commit 失败")?.to_string();

    match head {
        Some(_) => {
            send(
                p,
                token,
                "PATCH",
                &format!("/repos/{owner}/{repo}/git/refs/heads/{branch}"),
                json!({ "sha": commit_sha, "force": false }),
            )?;
        }
        None => {
            send(
                p,
                token,
                "POST",
                &format!("/repos/{owner}/{repo}/git/refs"),
                json!({ "ref": format!("refs/heads/{branch}"), "sha": commit_sha }),
            )?;
        }
    }

    Ok(())
}

/// Gitee：没有 Git Data 写接口，用批量提交，一次请求一个提交
fn commit_gitee(
    token: &str,
    owner: &str,
    repo: &str,
    branch: &str,
    message: &str,
    changes: &[Change],
) -> Result<(), String> {
    let actions: Vec<Value> = changes
        .iter()
        .map(|change| match &change.data {
            Some(bytes) => json!({
                "action": if change.existed { "update" } else { "create" },
                "path": change.path,
                "content": STANDARD.encode(bytes),
                "encoding": "base64",
            }),
            None => json!({ "action": "delete", "path": change.path }),
        })
        .collect();

    send(
        Provider::Gitee,
        token,
        "POST",
        &format!("/repos/{owner}/{repo}/commits"),
        json!({ "branch": branch, "message": message, "actions": actions }),
    )?;

    Ok(())
}

/// 新建空仓库。
/// 不勾 auto_init：带 README 的话远端会先有一个文件，第一次推就变成
/// "远端有新内容，先拉取"，小白会卡在这。空仓库让首次推送直接成为第一笔提交。
pub fn create_repo(
    provider: Provider,
    token: &str,
    name: &str,
    private: bool,
) -> Result<RemoteRepo, String> {
    let body = json!({
        "name": name,
        "private": private,
        "auto_init": false,
        "description": "墨笺笔记",
    });
    let v = send(provider, token, "POST", "/user/repos", body)?;

    let full = v["full_name"]
        .as_str()
        .ok_or("创建成功了但没拿到仓库名")?
        .to_string();
    let (owner, repo) = full.split_once('/').ok_or("返回的 full_name 格式不对")?;

    Ok(RemoteRepo {
        owner: owner.to_string(),
        name: repo.to_string(),
        branch: v["default_branch"].as_str().unwrap_or("main").to_string(),
        private,
        updated: v["updated_at"].as_str().unwrap_or_default().to_string(),
    })
}

// ---------------- OAuth ----------------

#[derive(Serialize, Clone)]
pub struct DeviceStart {
    pub device_code: String,
    pub user_code: String,
    pub url: String,
    pub interval: u64,
}

/// GitHub 设备码流程：不用回调地址，桌面和手机都能用
pub fn github_device_start(client_id: &str) -> Result<DeviceStart, String> {
    let response = agent()
        .post("https://github.com/login/device/code")
        .set("Accept", "application/json")
        .send_form(&[("client_id", client_id), ("scope", "repo")]);

    let v = finish(Provider::Github, response)?;
    Ok(DeviceStart {
        device_code: v["device_code"].as_str().ok_or("设备码响应缺字段")?.to_string(),
        user_code: v["user_code"].as_str().ok_or("设备码响应缺字段")?.to_string(),
        url: v["verification_uri"]
            .as_str()
            .unwrap_or("https://github.com/login/device")
            .to_string(),
        interval: v["interval"].as_u64().unwrap_or(5).max(2),
    })
}

/// 轮询一次：没授权返回 Ok(None)，授权了返回 token
pub fn github_device_poll(client_id: &str, device_code: &str) -> Result<Option<String>, String> {
    let response = agent()
        .post("https://github.com/login/oauth/access_token")
        .set("Accept", "application/json")
        .send_form(&[
            ("client_id", client_id),
            ("device_code", device_code),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ]);

    let v = finish(Provider::Github, response)?;
    if let Some(token) = v["access_token"].as_str() {
        return Ok(Some(token.to_string()));
    }

    match v["error"].as_str().unwrap_or("") {
        "authorization_pending" | "slow_down" => Ok(None),
        "expired_token" => Err("验证码过期了，重新点一次登录".to_string()),
        "access_denied" => Err("你在浏览器里取消了授权".to_string()),
        other => Err(format!("授权失败：{other}")),
    }
}

pub fn gitee_authorize_url(client_id: &str, redirect: &str) -> String {
    format!(
        "https://gitee.com/oauth/authorize?client_id={}&redirect_uri={}&response_type=code&scope=projects%20user_info",
        encode(client_id),
        encode(redirect)
    )
}

pub fn gitee_exchange(
    client_id: &str,
    client_secret: &str,
    redirect: &str,
    code: &str,
) -> Result<String, String> {
    let response = agent().post("https://gitee.com/oauth/token").send_form(&[
        ("grant_type", "authorization_code"),
        ("code", code),
        ("client_id", client_id),
        ("client_secret", client_secret),
        ("redirect_uri", redirect),
    ]);

    let v = finish(Provider::Gitee, response)?;
    v["access_token"]
        .as_str()
        .map(|s| s.to_string())
        .ok_or_else(|| "Gitee 没有返回 access_token".to_string())
}
