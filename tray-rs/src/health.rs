use std::path::Path;
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HealthResult { Healthy, HttpStatus(u16), TlsError(String), Timeout, Malformed, IoError(String) }

pub fn parse_health_response(status: u16, body: &str) -> HealthResult {
    if status != 200 { return HealthResult::HttpStatus(status); }
    let Ok(v) = serde_json::from_str::<serde_json::Value>(body) else { return HealthResult::Malformed; };
    if v.get("ok").and_then(|x| x.as_bool()) == Some(true) && v.get("service").and_then(|x| x.as_str()) == Some("hex-relay") {
        HealthResult::Healthy
    } else { HealthResult::Malformed }
}

pub fn check_health(host: &str, port: u16, cert_path: &Path, timeout_secs: u64) -> HealthResult {
    let pem = match std::fs::read(cert_path) { Ok(v) => v, Err(e) => return HealthResult::IoError(format!("cert read: {}", e.kind())) };
    let cert = match ureq::tls::Certificate::from_pem(&pem) { Ok(c) => c, Err(_) => return HealthResult::TlsError("invalid certificate PEM".into()) };
    let roots = ureq::tls::RootCerts::new_with_certs(&[cert]);
    let tls = ureq::tls::TlsConfig::builder().provider(ureq::tls::TlsProvider::NativeTls).root_certs(roots).build();
    let cfg = ureq::Agent::config_builder()
        .tls_config(tls)
        .timeout_connect(Some(Duration::from_secs(timeout_secs.min(2))))
        .timeout_recv_body(Some(Duration::from_secs(timeout_secs)))
        .build();
    let agent = ureq::Agent::new_with_config(cfg);
    let url = format!("https://{}:{}/v1/health", host, port);
    match agent.get(&url).call() {
        Ok(mut resp) => {
            let status = resp.status().as_u16();
            let body = match resp.body_mut().read_to_string() {
                Ok(s) => s,
                Err(_) => return HealthResult::Malformed,
            };
            parse_health_response(status, &body)
        }
        Err(ureq::Error::StatusCode(code)) => HealthResult::HttpStatus(code),
        Err(ureq::Error::Timeout(_)) => HealthResult::Timeout,
        Err(ureq::Error::Tls(_)) => HealthResult::TlsError("TLS validation failed".into()),
        Err(ureq::Error::Io(e)) if e.kind() == std::io::ErrorKind::TimedOut || e.kind() == std::io::ErrorKind::WouldBlock => HealthResult::Timeout,
        Err(_) => HealthResult::IoError("health request failed".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_only_exact_health_shape() {
        assert_eq!(parse_health_response(200, r#"{"ok":true,"service":"hex-relay","version":"0.1.0"}"#), HealthResult::Healthy);
        assert_eq!(parse_health_response(503, r#"{"ok":true,"service":"hex-relay"}"#), HealthResult::HttpStatus(503));
        assert_eq!(parse_health_response(200, "not json"), HealthResult::Malformed);
        assert_eq!(parse_health_response(200, r#"{"ok":false,"service":"hex-relay"}"#), HealthResult::Malformed);
        assert_eq!(parse_health_response(200, r#"{"ok":true,"service":"other"}"#), HealthResult::Malformed);
    }
}

