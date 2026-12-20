//! Tests the actual gateway process, including the on-disk restart path.
#![cfg(not(feature = "postgres"))]
use std::process::Command;

#[test]
fn two_local_upstreams() {
    let test = Command::new("python3")
        .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/smoke.py"))
        .arg(env!("CARGO_BIN_EXE_wangguan-rs"))
        .status()
        .expect("Python 3 is needed to run the mock HTTP upstreams");
    assert!(test.success());
}

#[test]
fn routing_and_health() {
    let test = Command::new("python3")
        .arg("-B")
        .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/routing_smoke.py"))
        .arg(env!("CARGO_BIN_EXE_wangguan-rs"))
        .status()
        .expect("Python 3 is needed to run the mock HTTP upstreams");
    assert!(test.success());
}
