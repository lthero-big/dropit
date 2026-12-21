#[test]
fn text_direct_link_parity() {
    let status = std::process::Command::new("node")
        .arg("tests/text-direct-link.mjs")
        .env("RUST_SERVER_BIN", env!("CARGO_BIN_EXE_dropit-server"))
        .status()
        .expect("Node 22 and dropit-server binary must be available");
    assert!(status.success(), "text direct link parity checks failed");
}
