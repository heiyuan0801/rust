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
    if let Some(path) = env::var_os("WG_HOME") {
        return Ok(PathBuf::from(path));
    }
    let home =
        PathBuf::from(env::var_os("HOME").context("Set WG_HOME to a private data directory")?);
    if cfg!(target_os = "macos") {
        Ok(home.join("Library/Application Support/Wangguan-RS"))
    } else {
        Ok(home.join(".local/share/wangguan-rs"))
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_max_level(tracing::Level::INFO)
        .with_ansi(false)
        .init();
    if wangguan_rs::update::packaging_command()? {
        return Ok(());
    }
    let home = home_dir()?;
    if env::args().nth(1).as_deref() == Some("--mcp") {
        return wangguan_rs::mcp::run_stdio(&home).await;
    }
    let host: IpAddr = env::var("WG_HOST")
        .unwrap_or_else(|_| "127.0.0.1".into())
        .parse()
        .context("Invalid WG_HOST")?;
    let port: u16 = env::var("WG_PORT")
        .unwrap_or_else(|_| "8091".into())
        .parse()
        .context("Invalid WG_PORT")?;
    let mut dir = fs::DirBuilder::new();
    dir.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dir.mode(0o700);
    }
    dir.create(&home)?;
    let meta = fs::symlink_metadata(&home)?;
    ensure!(meta.is_dir(), "Invalid WG_HOME directory");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            meta.permissions().mode() & 0o077 == 0,
            "WG_HOME must be private (0700)"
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
            wangguan_rs::import_sqlite(&home).await?;
            tracing::info!(
                "SQLite v5 copied to PostgreSQL. Verify the destination before starting it."
            );
            return Ok(());
        }
    }
    let listener = TcpListener::bind((host, port))
        .await
        .context("Cannot bind gateway")?;
    let (mut state, writer) = wangguan_rs::initialize(&home).await?;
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
        "Gateway ready at http://{} (admin token in {}/admin.token)",
        addr,
        home.display()
    );
    let scheduler = tokio::spawn(state.clone().run_scheduler());
    axum::serve(listener, wangguan_rs::router(state))
        .with_graceful_shutdown(async move {
            tokio::select! {_=shutdown()=>{},_=notify.changed()=>{}}
        })
        .await?;
    scheduler.abort();
    let _ = scheduler.await;
    let _ = tokio::time::timeout(Duration::from_secs(5), writer).await;
    let pending = update.borrow().clone();
    if let Some(pending) = pending {
        wangguan_rs::update::activate(&home, port, lock, pending).await?;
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
