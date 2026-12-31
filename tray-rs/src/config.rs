use serde::Deserialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Deserialize, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TraySettings {
    pub node_exe: PathBuf,
    pub project_root: PathBuf,
    pub config_path: PathBuf,
    pub log_dir: PathBuf,
    #[serde(default)]
    pub version: String,
}

#[derive(Debug, Clone, Deserialize)]
struct RelayConfigRaw {
    listen: ListenRaw,
    #[serde(default)]
    tls: Option<TlsRaw>,
    #[serde(rename = "hexDiscoveryFile")]
    hex_discovery_file: String,
    #[serde(default)]
    devices: Vec<DeviceRaw>,
    #[serde(default)]
    pairing: Option<PairingRaw>,
}
#[derive(Debug, Clone, Deserialize)]
struct ListenRaw { host: String, port: u16 }
#[derive(Debug, Clone, Deserialize)]
struct TlsRaw { #[serde(rename = "certFile")] cert_file: String }
#[derive(Debug, Clone, Deserialize)]
struct DeviceRaw { #[serde(default)] enabled: bool }
#[derive(Debug, Clone, Deserialize)]
struct PairingRaw { #[serde(default)] enabled: bool }

#[derive(Debug, Clone, PartialEq)]
pub struct RuntimeConfig {
    pub listen_host: String,
    pub listen_port: u16,
    pub cert_path: PathBuf,
    pub discovery_path: PathBuf,
    pub node_exe: PathBuf,
    pub project_root: PathBuf,
    pub config_path: PathBuf,
    pub log_dir: PathBuf,
    pub pairing_enabled: bool,
    pub paired_devices: usize,
}

pub fn read_settings(path: &Path) -> Result<TraySettings, String> {
    let text = std::fs::read_to_string(path).map_err(|_| "settings file is unreadable".to_string())?;
    let settings: TraySettings = serde_json::from_str(&text).map_err(|_| "settings JSON is invalid".to_string())?;
    if settings.node_exe.as_os_str().is_empty() || settings.project_root.as_os_str().is_empty()
        || settings.config_path.as_os_str().is_empty() || settings.log_dir.as_os_str().is_empty() {
        return Err("settings path is empty".to_string());
    }
    if !settings.node_exe.is_file() { return Err("node executable not found".to_string()); }
    if !settings.config_path.is_file() { return Err("relay config not found".to_string()); }
    if !settings.project_root.is_dir() { return Err("project root not found".to_string()); }
    Ok(settings)
}

pub fn read_runtime(settings: &TraySettings) -> Result<RuntimeConfig, String> {
    let text = std::fs::read_to_string(&settings.config_path).map_err(|_| "relay config unreadable".to_string())?;
    let raw: RelayConfigRaw = serde_json::from_str(&text).map_err(|_| "relay config JSON invalid".to_string())?;
    if raw.listen.host.trim().is_empty() || raw.listen.port == 0 {
        return Err("relay listen host/port invalid".to_string());
    }
    let tls = raw.tls.ok_or_else(|| "TLS config is required".to_string())?;
    let base = settings.config_path.parent().unwrap_or_else(|| Path::new("."));
    let cert_path = resolve(base, &tls.cert_file);
    let discovery_path = resolve(base, &raw.hex_discovery_file);
    if !cert_path.is_file() { return Err("TLS public certificate not found".to_string()); }
    let cert_text = std::fs::read_to_string(&cert_path).map_err(|_| "TLS public certificate unreadable".to_string())?;
    if !cert_text.contains("BEGIN CERTIFICATE") { return Err("TLS public certificate is not PEM".to_string()); }
    let pairing_enabled = raw.pairing.map(|pairing| pairing.enabled).unwrap_or(false);
    let paired_devices = raw.devices.iter().filter(|device| device.enabled).count();
    Ok(RuntimeConfig {
        listen_host: raw.listen.host,
        listen_port: raw.listen.port,
        cert_path,
        discovery_path,
        node_exe: settings.node_exe.clone(),
        project_root: settings.project_root.clone(),
        config_path: settings.config_path.clone(),
        log_dir: settings.log_dir.clone(),
        pairing_enabled,
        paired_devices,
    })
}

fn resolve(base: &Path, value: &str) -> PathBuf {
    let p = Path::new(value);
    if p.is_absolute() { p.to_path_buf() } else { base.join(p) }
}

pub fn discovery_shape_ok(path: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else { return false; };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { return false; };
    let Some(port) = v.get("port").and_then(|x| x.as_u64()) else { return false; };
    let Some(token) = v.get("token").and_then(|x| x.as_str()) else { return false; };
    (1..=65535).contains(&port) && !token.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("hex-relay-config-test-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    #[test]
    fn config_reads_only_non_secret_fields_and_resolves_paths() {
        let d = fixture_dir("ok");
        std::fs::write(d.join("node.exe"), b"x").unwrap();
        std::fs::create_dir_all(d.join("tls")).unwrap();
        std::fs::write(d.join("tls/server.crt"), "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n").unwrap();
        std::fs::write(d.join("config.json"), r#"{"listen":{"host":"127.0.0.1","port":7443},"tls":{"certFile":"tls/server.crt","keyFile":"tls/server.key"},"hexDiscoveryFile":"disc.json","devices":[{"id":"x","tokenSha256":"deadbeef"}]}"#).unwrap();
        let settings = TraySettings { node_exe: d.join("node.exe"), project_root: d.clone(), config_path: d.join("config.json"), log_dir: d.join("logs"), version: "t".into() };
        std::fs::write(d.join("settings.json"), serde_json::to_string(&settings).unwrap()).unwrap();
        let loaded = read_settings(&d.join("settings.json")).unwrap();
        let runtime = read_runtime(&loaded).unwrap();
        assert_eq!(runtime.listen_port, 7443);
        assert_eq!(runtime.cert_path, d.join("tls/server.crt"));
        assert_eq!(runtime.discovery_path, d.join("disc.json"));
        std::fs::remove_dir_all(&d).unwrap();
    }
    #[test]
    fn config_reads_pairing_setup_and_enabled_device_count_only() {
        let d = fixture_dir("pairing");
        std::fs::create_dir_all(d.join("tls")).unwrap();
        std::fs::write(d.join("tls/server.crt"), "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n").unwrap();
        std::fs::write(d.join("config.json"), r#"{"listen":{"host":"127.0.0.1","port":7443},"tls":{"certFile":"tls/server.crt","keyFile":"tls/server.key"},"hexDiscoveryFile":"disc.json","pairing":{"enabled":true},"devices":[]}"#).unwrap();
        let settings = TraySettings { node_exe: std::env::current_exe().unwrap(), project_root: d.clone(), config_path: d.join("config.json"), log_dir: d.join("logs"), version: String::new() };
        let runtime = read_runtime(&settings).unwrap();
        assert!(runtime.pairing_enabled);
        assert_eq!(runtime.paired_devices, 0);
        std::fs::write(d.join("config.json"), r#"{"listen":{"host":"127.0.0.1","port":7443},"tls":{"certFile":"tls/server.crt","keyFile":"tls/server.key"},"hexDiscoveryFile":"disc.json","pairing":{"enabled":true},"devices":[{"id":"a","tokenSha256":"secret-hash","enabled":true},{"id":"b","tokenSha256":"other","enabled":false}]}"#).unwrap();
        let runtime = read_runtime(&settings).unwrap();
        assert!(runtime.pairing_enabled);
        assert_eq!(runtime.paired_devices, 1);
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn config_rejects_missing_tls_and_bad_json() {
        let d = fixture_dir("bad");
        std::fs::write(d.join("config.json"), r#"{"listen":{"host":"0.0.0.0","port":7443},"hexDiscoveryFile":"x"}"#).unwrap();
        let settings = TraySettings { node_exe: std::env::current_exe().unwrap(), project_root: d.clone(), config_path: d.join("config.json"), log_dir: d.join("logs"), version: String::new() };
        assert!(read_runtime(&settings).unwrap_err().contains("TLS"));
        std::fs::write(d.join("config.json"), "{bad").unwrap();
        assert!(read_runtime(&settings).is_err());
        std::fs::write(d.join("disc.json"), r#"{"port":1234,"token":"fake-sentinel"}"#).unwrap();
        assert!(discovery_shape_ok(&d.join("disc.json")));
        assert!(!discovery_shape_ok(&d.join("missing.json")));
        std::fs::remove_dir_all(&d).unwrap();
    }
}

