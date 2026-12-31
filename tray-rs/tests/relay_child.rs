use hex_relay_tray::health::{check_health, HealthResult};
use hex_relay_tray::win::job_process::JobChild;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

fn project_root() -> PathBuf { Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf() }
fn node_exe() -> PathBuf {
    let out = std::process::Command::new("where.exe").arg("node").output().unwrap();
    PathBuf::from(String::from_utf8_lossy(&out.stdout).lines().next().unwrap().trim())
}
#[test]
fn real_relay_under_job_with_pinned_tls_and_stdin_shutdown() {
    let dir = std::env::temp_dir().join(format!("hex-relay-child-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir); std::fs::create_dir_all(&dir).unwrap();
    let port = { let l = TcpListener::bind(("127.0.0.1", 0)).unwrap(); l.local_addr().unwrap().port() };
    let root = project_root();
    let cert = root.join("tray-rs/tests/fixtures/tls/server.crt");
    let key = root.join("tray-rs/tests/fixtures/tls/server.key");
    let config = serde_json::json!({
        "listen": {"host": "127.0.0.1", "port": port},
        "tls": {"certFile": cert.to_string_lossy(), "keyFile": key.to_string_lossy()},
        "hexDiscoveryFile": dir.join("missing-discovery.json").to_string_lossy(),
        "devices": [{"id": "test", "tokenSha256": "0".repeat(64), "enabled": true}]
    });
    let config_path = dir.join("config.json"); std::fs::write(&config_path, serde_json::to_string(&config).unwrap()).unwrap();
    let args = vec![root.join("src/main.js").to_string_lossy().to_string(), "--config".into(), config_path.to_string_lossy().to_string(), "--shutdown-on-stdin".into()];
    let mut child = JobChild::spawn(&node_exe(), &args, &root).expect("spawn relay");
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut healthy = false;
    while Instant::now() < deadline {
        if check_health("127.0.0.1", port, &cert, 1) == HealthResult::Healthy { healthy = true; break; }
        if child.wait_timeout(10).is_some() { break; }
    }
    assert!(healthy, "relay did not become healthy with pinned TLS");
    assert_eq!(check_health("localhost", port, &cert, 2), HealthResult::Healthy);
    let wrong = check_health("127.0.0.1", port, &root.join(".runtime/tls/server.crt"), 1);
    assert_ne!(wrong, HealthResult::Healthy);
    child.send_stdin(b"shutdown\n").unwrap();
    assert_eq!(child.wait_timeout(5000), Some(0));
    let _ = std::fs::remove_dir_all(&dir);
}
