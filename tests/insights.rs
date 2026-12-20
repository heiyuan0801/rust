//! Exercise actual HTTP routing, settlement, reporting and archiving in a private home.
#![cfg(not(feature = "postgres"))]
#[test]
fn costs_images_insights_and_archive() {
    let status = std::process::Command::new("python3")
        .args([
            "-B",
            concat!(env!("CARGO_MANIFEST_DIR"), "/tests/insights.py"),
            env!("CARGO_BIN_EXE_wangguan-rs"),
        ])
        .status()
        .unwrap();
    assert!(status.success());
}
