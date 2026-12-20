//! Exercise durable metering across failover and a streaming HTTP response.
#![cfg(not(feature = "postgres"))]
#[test]
fn meter_stream_and_failover() {
    let result = std::process::Command::new("python3")
        .arg("-B")
        .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/meter_smoke.py"))
        .arg(env!("CARGO_BIN_EXE_wangguan-rs"))
        .status()
        .expect("Python 3 is needed to run loopback relays");
    assert!(result.success());
}
