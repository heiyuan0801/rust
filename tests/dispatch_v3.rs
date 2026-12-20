//! Real process, ephemeral DB, and loopback-only relays.
#![cfg(not(feature = "postgres"))]
#[test]
fn dispatch_v3() {
    let result = std::process::Command::new("python3")
        .arg("-B")
        .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/dispatch_v3.py"))
        .arg(env!("CARGO_BIN_EXE_wangguan-rs"))
        .status()
        .expect("Python 3 for mock relays");
    assert!(result.success());
}
