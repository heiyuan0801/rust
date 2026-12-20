//! Explicit, signed binary updates. Trust is established locally. The HTTP
//! interface cannot set the signing key, choose a URL or upload an executable.
use crate::{ApiError, AppState, random_id, secrets};
use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    extract::State,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use ring::{digest, rand::SystemRandom, signature, signature::KeyPair};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::sync::{Mutex, watch};
use url::Url;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_SIZE: usize = 160 * 1024 * 1024;
const SCHEMA: u8 = 5;
fn platform() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Source {
    url: String,
    public_key: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Signed {
    payload: String,
    signature: String,
}
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
struct Release {
    version: String,
    platform: String,
    schema: u8,
    file: String,
    bytes: usize,
    sha256: String,
    notes: String,
}
fn checksum(b: &[u8]) -> String {
    digest::digest(&digest::SHA256, b)
        .as_ref()
        .iter()
        .map(|v| format!("{v:02x}"))
        .collect()
}
fn version(v: &str) -> Result<[u32; 3]> {
    let values: Vec<_> = v
        .split('.')
        .map(str::parse::<u32>)
        .collect::<Result<_, _>>()?;
    ensure!(
        values.len() == 3 && format!("{}.{}.{}", values[0], values[1], values[2]) == v,
        "invalid version"
    );
    Ok([values[0], values[1], values[2]])
}
impl Release {
    fn new(data: &[u8], v: String, notes: String) -> Self {
        Self {
            file: format!("prismgate-{v}-{}", platform()),
            version: v,
            platform: platform(),
            schema: SCHEMA,
            bytes: data.len(),
            sha256: checksum(data),
            notes,
        }
    }
    fn validate(&self) -> Result<()> {
        version(&self.version)?;
        ensure!(
            self.schema == SCHEMA
                && self.platform == platform()
                && self.bytes > 0
                && self.bytes <= MAX_SIZE
                && self.sha256.len() == 64
                && self.sha256.bytes().all(|c| c.is_ascii_hexdigit())
                && self.notes.len() <= 4000
                && (self.file == format!("prismgate-{}-{}", self.version, self.platform)
                    || self.file == format!("wangguan-rs-{}-{}", self.version, self.platform)),
            "invalid release"
        );
        Ok(())
    }
    fn matches(&self, data: &[u8]) -> bool {
        self.bytes == data.len() && self.sha256 == checksum(data)
    }
}
fn verify(key: &[u8], body: &[u8]) -> Result<Release> {
    let signed: Signed = serde_json::from_slice(body)?;
    let raw = B64.decode(signed.payload)?;
    signature::UnparsedPublicKey::new(&signature::ED25519, key)
        .verify(&raw, &B64.decode(signed.signature)?)
        .map_err(|_| anyhow::anyhow!("untrusted release"))?;
    let manifest: Release = serde_json::from_slice(&raw)?;
    manifest.validate()?;
    Ok(manifest)
}
fn load_source(home: &Path) -> Result<(Url, Vec<u8>)> {
    let source: Source = serde_json::from_slice(&fs::read(home.join("update-source.json"))?)?;
    let key = B64.decode(source.public_key.trim())?;
    let url = Url::parse(&source.url)?;
    ensure!(
        key.len() == 32
            && url.has_host()
            && (url.scheme() == "https"
                || (cfg!(test) && url.scheme() == "http" && url.host_str() == Some("127.0.0.1")))
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none()
            && url.query().is_none()
            && !url.path().ends_with('/'),
        "invalid source"
    );
    Ok((url, key))
}
fn private_file(path: &Path, data: &[u8], executable: bool) -> Result<()> {
    let tmp = path.with_extension(format!("{}.part", random_id()));
    let result = (|| -> Result<()> {
        secrets::write_private(&tmp, data)?;
        #[cfg(unix)]
        if executable {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp, fs::Permissions::from_mode(0o700))?;
        }
        fs::File::open(&tmp)?.sync_all()?;
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}
/// Release packaging runs separately, offline. The gateway only needs a public key.
pub fn packaging_command() -> Result<bool> {
    let args: Vec<_> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("--update-info") => println!(
            "{}",
            json!({"version":VERSION,"platform":platform(),"schema":SCHEMA})
        ),
        Some("--update-keygen") => {
            ensure!(args.len() == 3, "--update-keygen <new-private-key-file>");
            let key = signature::Ed25519KeyPair::generate_pkcs8(&SystemRandom::new())
                .map_err(|_| anyhow::anyhow!("key generation failed"))?;
            let pair = signature::Ed25519KeyPair::from_pkcs8(key.as_ref())
                .map_err(|_| anyhow::anyhow!("bad key"))?;
            secrets::write_private(Path::new(&args[2]), key.as_ref())?;
            println!("{}", B64.encode(pair.public_key().as_ref()));
        }
        Some("--sign-update") => {
            ensure!(
                args.len() == 5,
                "--sign-update <private-key-file> <output-directory> <notes>"
            );
            let pair = signature::Ed25519KeyPair::from_pkcs8(&fs::read(&args[2])?)
                .map_err(|_| anyhow::anyhow!("invalid signing key"))?;
            let data = fs::read(std::env::current_exe()?)?;
            let release = Release::new(&data, VERSION.to_string(), args[4].clone());
            release.validate()?;
            let payload = serde_json::to_vec(&release)?;
            let signed = Signed {
                payload: B64.encode(&payload),
                signature: B64.encode(pair.sign(&payload).as_ref()),
            };
            let dir = Path::new(&args[3]);
            fs::create_dir_all(dir)?;
            private_file(&dir.join(&release.file), &data, false)?;
            private_file(
                &dir.join("release.json"),
                &serde_json::to_vec(&signed)?,
                false,
            )?;
        }
        _ => return Ok(false),
    }
    Ok(true)
}

#[derive(Clone)]
pub struct Prepared {
    release: Release,
    path: PathBuf,
}
pub(crate) struct Manager {
    home: PathBuf,
    gate: Mutex<()>,
    next: watch::Sender<Option<Prepared>>,
    executable: Option<(PathBuf, String)>,
}
impl Manager {
    pub(crate) fn new(home: &Path) -> Self {
        Self {
            home: home.to_owned(),
            gate: Mutex::new(()),
            next: watch::channel(None).0,
            executable: None,
        }
    }
    fn dir(&self) -> PathBuf {
        self.home.join("updates")
    }
    fn previous(&self) -> Option<Release> {
        let meta: Release =
            serde_json::from_slice(&fs::read(self.dir().join("previous.json")).ok()?).ok()?;
        meta.validate().ok()?;
        if meta.version == VERSION || !self.dir().join("previous.bin").is_file() {
            return None;
        }
        Some(meta)
    }
}
impl AppState {
    // Called only by the standalone executable, never by embedded routers or tests.
    pub fn enable_updates(&mut self) -> Result<watch::Receiver<Option<Prepared>>> {
        let manager = std::sync::Arc::get_mut(&mut self.updates).context("already serving")?;
        let path = std::env::current_exe()?;
        manager.executable = Some((path.clone(), checksum(&fs::read(&path)?)));
        Ok(manager.next.subscribe())
    }
}
pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/updates", get(status))
        .route("/updates/check", post(check))
        .route("/updates/install", post(install))
        .route("/updates/rollback", post(rollback))
}
type Reply = Result<Json<Value>, ApiError>;
async fn status(State(s): State<AppState>) -> Reply {
    let m = &s.updates;
    let source = load_source(&m.home).ok();
    let previous = m.previous().map(|p| p.version);
    let result = fs::read_to_string(m.dir().join("result"))
        .ok()
        .filter(|v| matches!(v.as_str(), "installed" | "failed" | "reverted"));
    Ok(Json(
        json!({"version":VERSION,"platform":platform(),"configured":source.is_some(),
        "source_host":source.as_ref().and_then(|(u,_)|u.host_str()),"previous":previous,
        "supported":cfg!(all(unix,not(feature="postgres")))&&m.executable.is_some(),"switching":m.next.borrow().is_some(),"result":result}),
    ))
}
async fn download(s: &AppState, url: Url, max: usize) -> Result<Vec<u8>, ApiError> {
    let failed = || ApiError::upstream("下载失败，请检查更新源和网络连接");
    let mut res = s
        .http
        .get(url)
        .timeout(Duration::from_secs(90))
        .send()
        .await
        .map_err(|_| failed())?;
    if !res.status().is_success() || res.content_length().is_some_and(|v| v > max as u64) {
        return Err(failed());
    }
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| failed())? {
        if body.len() + chunk.len() > max {
            return Err(failed());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}
async fn remote(s: &AppState) -> Result<(Url, Release), ApiError> {
    let (url, key) = load_source(&s.updates.home)
        .map_err(|_| ApiError::bad("请先在网关数据目录配置可信更新源和公钥"))?;
    let raw = download(s, url.clone(), 16384).await?;
    let release =
        verify(&key, &raw).map_err(|_| ApiError::bad("更新签名、平台或数据库版本不匹配"))?;
    let artifact = url
        .join(&release.file)
        .map_err(|_| ApiError::bad("更新包地址无效"))?;
    Ok((artifact, release))
}
fn newer(release: &Release) -> bool {
    version(&release.version).unwrap() > version(VERSION).unwrap()
}
async fn check(State(s): State<AppState>) -> Reply {
    let (_, r) = remote(&s).await?;
    Ok(Json(json!({"available":newer(&r),"release":r})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    version: String,
    sha256: String,
    confirm: bool,
}
async fn install(State(s): State<AppState>, Json(c): Json<Choice>) -> Reply {
    prepare(&s, c, false).await
}
async fn rollback(State(s): State<AppState>, Json(c): Json<Choice>) -> Reply {
    prepare(&s, c, true).await
}
async fn prepare(s: &AppState, c: Choice, rollback: bool) -> Reply {
    let m = &s.updates;
    let _guard = m
        .gate
        .try_lock()
        .map_err(|_| ApiError::conflict("正在准备更新"))?;
    if !c.confirm
        || !cfg!(all(unix, not(feature = "postgres")))
        || m.executable.is_none()
        || m.next.receiver_count() == 0
        || m.next.borrow().is_some()
    {
        return Err(ApiError::bad("请在支持更新的独立网关上确认操作"));
    }
    let dir = m.dir();
    fs::create_dir_all(&dir).map_err(|_| ApiError::internal())?;
    let invalid = || ApiError::bad("版本已变化或更新包校验失败，请重新检查");
    let (release, artifact) = if rollback {
        let prev = m.previous().ok_or_else(invalid)?;
        if prev.version != c.version {
            return Err(invalid());
        }
        (
            prev,
            fs::read(dir.join("previous.bin")).map_err(|_| invalid())?,
        )
    } else {
        let (url, r) = remote(s).await?;
        if !newer(&r) || r.version != c.version || r.sha256 != c.sha256 {
            return Err(invalid());
        }
        let bytes = download(s, url, r.bytes).await?;
        (r, bytes)
    };
    if !release.matches(&artifact) {
        return Err(invalid());
    }
    let (path, hash) = m.executable.as_ref().unwrap();
    if checksum(&fs::read(path).map_err(|_| invalid())?) != *hash {
        return Err(ApiError::conflict("磁盘程序已被更换，请先重新启动网关"));
    }
    let staged = dir.join("pending.bin");
    private_file(&staged, &artifact, true).map_err(|_| ApiError::internal())?;
    let mut cmd = tokio::process::Command::new(&staged);
    cmd.arg("--update-info").kill_on_drop(true);
    let reply = tokio::time::timeout(Duration::from_secs(10), cmd.output())
        .await
        .map_err(|_| invalid())?
        .map_err(|_| invalid())?;
    let report: Value = serde_json::from_slice(&reply.stdout).map_err(|_| invalid())?;
    if !reply.status.success()
        || report != json!({"version":release.version,"platform":platform(),"schema":SCHEMA})
    {
        return Err(invalid());
    }
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM meter_requests WHERE state='active')",
    )
    .fetch_one(&s.db)
    .await?
    {
        return Err(ApiError::conflict("仍有请求在执行，请稍后再试"));
    }
    let version = release.version.clone();
    m.next
        .send(Some(Prepared {
            release,
            path: staged,
        }))
        .map_err(|_| ApiError::internal())?;
    Ok(Json(json!({"switching":true,"version":version})))
}

// After graceful shutdown and while holding the data-directory lock, take a
// consistent snapshot and replace the executable atomically on its own volume.
pub async fn activate(home: &Path, port: u16, lock: fs::File, p: Prepared) -> Result<()> {
    let dir = home.join("updates");
    let exe = std::env::current_exe()?;
    let before = fs::read(&exe)?;
    let switch = async {
        let data = fs::read(&p.path)?;
        ensure!(p.release.matches(&data), "staged release changed");
        let destination =
            home.join("backups")
                .join(format!("update-{}-{}", crate::now(), random_id()));
        fs::create_dir_all(&destination)?;
        let db = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                sqlx::sqlite::SqliteConnectOptions::new().filename(home.join("gateway.db")),
            )
            .await?;
        sqlx::query("VACUUM INTO ?")
            .bind(
                destination
                    .join("gateway.db")
                    .to_str()
                    .context("invalid path")?,
            )
            .execute(&db)
            .await?;
        db.close().await;
        let old = Release::new(&before, VERSION.into(), String::new());
        private_file(&dir.join("previous.bin"), &before, true)?;
        private_file(
            &dir.join("previous.json"),
            &serde_json::to_vec(&old)?,
            false,
        )?;
        private_file(&exe, &data, true)?;
        Ok::<_, anyhow::Error>(())
    }
    .await;
    drop(lock);
    let _ = fs::remove_file(p.path);
    if switch.is_ok() && start(&exe, home, port, &p.release.version).await.is_ok() {
        private_file(&dir.join("result"), b"installed", false)?;
        return Ok(());
    }
    tracing::error!("Update interrupted, restoring previous executable");
    if switch.is_ok() {
        private_file(&exe, &before, true)?;
    }
    start(&exe, home, port, VERSION).await?;
    private_file(&dir.join("result"), b"reverted", false)?;
    Ok(())
}

fn health_host() -> String {
    match crate::env_var("PRISMGATE_HOST", "WG_HOST")
        .and_then(|s| s.parse::<std::net::IpAddr>().ok())
    {
        Some(std::net::IpAddr::V4(ip)) if !ip.is_unspecified() => ip.to_string(),
        Some(std::net::IpAddr::V6(ip)) if ip.is_unspecified() => "[::1]".into(),
        Some(std::net::IpAddr::V6(ip)) => format!("[{ip}]"),
        _ => "127.0.0.1".into(),
    }
}

async fn start(path: &Path, home: &Path, port: u16, version: &str) -> Result<()> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(550))
        .build()?;
    let probe_host = health_host();
    let mut child = tokio::process::Command::new(path)
        .env("PRISMGATE_HOME", home)
        .env("PRISMGATE_PORT", port.to_string())
        .env("WG_HOME", home)
        .env("WG_PORT", port.to_string())
        .spawn()?;
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        ensure!(child.try_wait()?.is_none(), "new process stopped");
        if let Ok(r) = client
            .get(format!("http://{probe_host}:{port}/health"))
            .send()
            .await
            && r.status().is_success()
            && let Ok(v) = r.json::<Value>().await
            && (v["service"] == "prismgate" || v["service"] == "wangguan-rs")
            && v["version"] == version
        {
            if let Some(id) = child.id() {
                let _ = private_file(&home.join("gateway.pid"), id.to_string().as_bytes(), false);
            }
            return Ok(());
        }
    }
    let _ = child.kill().await;
    anyhow::bail!("startup health check failed")
}

#[cfg(all(test, not(feature = "postgres")))]
mod tests {
    use super::*;
    use std::sync::Arc;
    fn signer() -> signature::Ed25519KeyPair {
        let k = signature::Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        signature::Ed25519KeyPair::from_pkcs8(k.as_ref()).unwrap()
    }
    fn signed(pair: &signature::Ed25519KeyPair, release: &Release) -> Vec<u8> {
        let payload = serde_json::to_vec(release).unwrap();
        serde_json::to_vec(&Signed {
            payload: B64.encode(&payload),
            signature: B64.encode(pair.sign(&payload).as_ref()),
        })
        .unwrap()
    }

    #[test]
    fn manifest_requires_the_pinned_signer_matching_platform_and_safe_filename() {
        let pair = signer();
        let pubkey = pair.public_key().as_ref();
        let mut r = Release::new(b"original", "1.10.0".into(), String::new());
        assert!(version("1.10.0").unwrap() > version("1.2.1").unwrap());
        let encoded = signed(&pair, &r);
        assert_eq!(verify(pubkey, &encoded).unwrap(), r);
        assert!(!r.matches(b"modified"));
        assert!(verify(signer().public_key().as_ref(), &encoded).is_err());
        r.file = "../other".to_string();
        assert!(verify(pubkey, &signed(&pair, &r)).is_err());
        r = Release::new(b"original", "1.0.0".into(), String::new());
        r.schema += 1;
        assert!(verify(pubkey, &signed(&pair, &r)).is_err());
        r.schema = SCHEMA;
        r.platform = "other".into();
        assert!(verify(pubkey, &signed(&pair, &r)).is_err());
        for name in ["1..2", "0.2", "1.0.4/../../../bin", "1.0.0-beta", "1.0.1.2"] {
            assert!(version(name).is_err());
        }
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn verifies_download_confirmation_and_preflight_before_switch() {
        let pair = signer();
        let info = json!({"version":"99.0.1","schema":SCHEMA,"platform":platform()});
        let data = format!("#!/bin/sh\nprintf '%s\\n' '{info}'\n").into_bytes();
        let release = Release::new(&data, "99.0.1".into(), "fixture".into());
        let manifest = signed(&pair, &release);
        let tampered = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let bad = tampered.clone();
        let source = Router::new()
            .route("/release.json", get(move || async move { manifest }))
            .route(
                &format!("/{}", release.file),
                get(move || async move {
                    let mut bytes = data;
                    if bad.load(std::sync::atomic::Ordering::SeqCst) {
                        bytes[0] = b'!';
                    }
                    bytes
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/release.json", listener.local_addr().unwrap());
        let srv = tokio::spawn(async move { axum::serve(listener, source).await.unwrap() });
        let home = tempfile::tempdir().unwrap();
        let (mut s, writer) = crate::initialize(home.path()).await.unwrap();
        let next = s.enable_updates().unwrap();
        assert!(remote(&s).await.is_err());
        fs::write(
            home.path().join("update-source.json"),
            json!({"url":url,"public_key":B64.encode(pair.public_key())}).to_string(),
        )
        .unwrap();
        assert_eq!(remote(&s).await.unwrap().1, release);
        let choice = |confirmed: bool| Choice {
            version: release.version.clone(),
            sha256: release.sha256.clone(),
            confirm: confirmed,
        };
        assert!(prepare(&s, choice(false), false).await.is_err());
        assert!(prepare(&s, choice(true), false).await.is_err());
        assert!(next.borrow().is_none());
        tampered.store(false, std::sync::atomic::Ordering::SeqCst);
        let mut changed = choice(true);
        changed.sha256.clear();
        assert!(prepare(&s, changed, false).await.is_err());
        let Json(reply) = prepare(&s, choice(true), false).await.unwrap();
        assert_eq!(reply["version"], "99.0.1");
        assert_eq!(next.borrow().as_ref().unwrap().release, release);
        assert!(prepare(&s, choice(true), false).await.is_err());
        writer.abort();
        srv.abort();
    }
}
