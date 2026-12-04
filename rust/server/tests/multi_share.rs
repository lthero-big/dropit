#[test]
fn multi_item_share_and_runtime_limit_parity() {
    let status = std::process::Command::new("node")
        .arg("tests/multi-share.mjs")
        .env("RUST_SERVER_BIN", env!("CARGO_BIN_EXE_dropit-server"))
        .status()
        .expect("Node 22 and dropit-server binary must be available");
    assert!(status.success(), "multi-item share parity checks failed");
}
