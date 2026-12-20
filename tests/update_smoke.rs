//! Only a copy inside a disposable home is replaced. No release is published.
#![cfg(not(feature = "postgres"))]
#[test]
#[cfg(unix)]
fn update_switch_and_recovery() {
    let result = std::process::Command::new("python3")
        .arg("-B")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/update_smoke.py"
        ))
        .arg(env!("CARGO_BIN_EXE_wangguan-rs"))
        .status()
        .unwrap();
    assert!(result.success());
}
