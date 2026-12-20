use anyhow::{Context, Result, ensure};
use std::{
    env,
    fs::{self, OpenOptions},
    net::IpAddr,
    path::PathBuf,
    time::Duration,
};
use tokio::net::TcpListener;

fn home_dir() -> Result<PathBuf> {
    if let Some(path) = prismgate::env_var_os("PRISMGATE_HOME", "WG_HOME") {
        return Ok(PathBuf::from(path));
    }
    let home = PathBuf::from(
        env::var_os("HOME").context("Set PRISMGATE_HOME (or WG_HOME) to a private data directory")?,
    );
    let (primary, legacy) = if cfg!(target_os = "macos") {
        (
            home.join("Library/Application Support/PrismGate"),
            home.join("Library/Application Support/Wangguan-RS"),
        )
    } else {
        (
            home.join(".local/share/prismgate"),
            home.join(".local/share/wangguan-rs"),
        )
    };
    if !primary.exists() && legacy.exists() {
        Ok(legacy)
    } else {
        Ok(primary)
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_max_level(tracing::Level::INFO)
        .with_ansi(false)
        .init();
    if prismgate::update::packaging_command()? {
        return Ok(());
    }
    let home = home_dir()?;
    if env::args().nth(1).as_deref() == Some("--mcp") {
        return prismgate::mcp::run_stdio(&home).await;
    }
    let host: IpAddr = prismgate::env_var("PRISMGATE_HOST", "WG_HOST")
        .unwrap_or_else(|| "127.0.0.1".into())
        .parse()
        .context("Invalid PRISMGATE_HOST / WG_HOST")?;
    let port: u16 = prismgate::env_var("PRISMGATE_PORT", "WG_PORT")
        .unwrap_or_else(|| "8091".into())
        .parse()
        .context("Invalid PRISMGATE_PORT / WG_PORT")?;
    let mut dir = fs::DirBuilder::new();
    dir.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dir.mode(0o700);
    }
    dir.create(&home)?;
    let meta = fs::symlink_metadata(&home)?;
    ensure!(meta.is_dir(), "Invalid PRISMGATE_HOME directory");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            meta.permissions().mode() & 0o077 == 0,
            "PRISMGATE_HOME must be private (0700)"
        );
    }
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(home.join("gateway.lock"))?;
    lock.try_lock()
        .context("This data directory is already in use")?;
    if env::args().nth(1).as_deref() == Some("--import-sqlite") {
        #[cfg(not(feature = "postgres"))]
        anyhow::bail!("--import-sqlite requires the postgres feature");
        #[cfg(feature = "postgres")]
        {
            prismgate::import_sqlite(&home).await?;
            tracing::info!(
                "SQLite v5 copied to PostgreSQL. Verify the destination before starting it."
            );
            return Ok(());
        }
    }
    let listener = TcpListener::bind((host, port))
        .await
        .context("Cannot bind gateway")?;
    let (mut state, writer) = prismgate::initialize(&home).await?;
    let update = state.enable_updates()?;
    let mut notify = update.clone();
    let addr = listener.local_addr()?;
    let port = addr.port();
    let local_host = match addr.ip() {
        IpAddr::V4(ip) if !ip.is_unspecified() => ip.to_string(),
        IpAddr::V6(ip) if ip.is_unspecified() => "[::1]".into(),
        IpAddr::V6(ip) => format!("[{ip}]"),
        _ => "127.0.0.1".into(),
    };
    state.set_local_base(format!("http://{local_host}:{port}"));
    tracing::info!(
        "PrismGate ready at http://{} (admin token in {}/admin.token)",
        addr,
        home.display()
    );
    let scheduler = tokio::spawn(state.clone().run_scheduler());
    axum::serve(listener, prismgate::router(state))
        .with_graceful_shutdown(async move {
            tokio::select! {_=shutdown()=>{},_=notify.changed()=>{}}
        })
        .await?;
    scheduler.abort();
    let _ = scheduler.await;
    let _ = tokio::time::timeout(Duration::from_secs(5), writer).await;
    let pending = update.borrow().clone();
    if let Some(pending) = pending {
        prismgate::update::activate(&home, port, lock, pending).await?;
    }
    Ok(())
}

async fn shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).expect("SIGTERM");
        tokio::select! { _=term.recv()=>{}, _=tokio::signal::ctrl_c()=>{} }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}
