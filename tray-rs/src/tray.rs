use crate::supervisor::{HexPresence, RelayPhase, StopReason, Supervisor};

pub const APP_TITLE: &str = "Hex Relay";
pub const IDENTITY_NOTE: &str = "Unofficial/custom app for OpenCode Hex Dictation for remote transcription";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IconState { Green, Amber, Gray, Red }
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayViewModel {
    pub icon: IconState,
    pub tooltip: String,
    pub header: String,
    pub last_error: Option<String>,
    pub endpoint: String,
    pub can_start: bool,
    pub can_stop: bool,
    pub can_restart: bool,
}
pub fn build_view(sup: &Supervisor, endpoint_host: &str, endpoint_port: u16, api_ready: Option<bool>, paired_devices: Option<usize>) -> TrayViewModel {
    let hex_text = match sup.hex { HexPresence::Unknown => "Hex: unknown".to_string(), HexPresence::Absent => "Hex: absent".to_string(), HexPresence::Present { pid_count } => format!("Hex: present ({pid_count} pid)") };
    let (relay_text, icon) = match &sup.phase {
        RelayPhase::Running { .. } => ("relay: listening", IconState::Green),
        RelayPhase::Starting { .. } => ("relay: starting", IconState::Amber),
        RelayPhase::WaitingNetwork => ("relay: waiting for network/bind", IconState::Amber),
        RelayPhase::Stopping { .. } => ("relay: stopping", IconState::Amber),
        RelayPhase::Backoff { failures, .. } => if *failures >= 3 { ("relay: crash backoff", IconState::Red) } else { ("relay: restart backoff", IconState::Amber) },
        RelayPhase::Fault { .. } => ("relay: fault", IconState::Red),
        RelayPhase::Stopped { reason } => match reason { StopReason::ManualStop => ("relay: manually stopped", IconState::Gray), StopReason::Exit => ("relay: stopped for exit", IconState::Gray), _ => ("relay: idle", IconState::Gray) },
    };
    let setup_required = matches!(sup.phase, RelayPhase::Running { .. }) && paired_devices == Some(0);
    let mut icon = if icon == IconState::Green && !matches!(sup.hex, HexPresence::Present { .. }) { IconState::Amber } else if icon == IconState::Green && api_ready == Some(false) { IconState::Amber } else { icon };
    if setup_required { icon = IconState::Amber; }
    let endpoint = format!("https://{endpoint_host}:{endpoint_port}");
    let identity = format!("{APP_TITLE} - {IDENTITY_NOTE}");
    let tooltip = if setup_required { format!("{APP_TITLE} | Setup needed - no device paired") } else { match icon { IconState::Green => format!("{identity} | running | {hex_text}"), IconState::Amber => format!("{identity} | starting/waiting | {hex_text}"), IconState::Gray => format!("{identity} | idle | {hex_text}"), IconState::Red => format!("{identity} | fault | see logs") } };
    let api_text = match api_ready { Some(true) => "Hex API: ready", Some(false) => "Hex API: waiting/invalid", None => "Hex API: not checked" };
    let active = matches!(sup.phase, RelayPhase::Starting { .. } | RelayPhase::Running { .. });
    let header = if setup_required { format!("{APP_TITLE} | Setup needed - no device paired | {relay_text} | {endpoint}") } else { match paired_devices { Some(count) if count > 0 => format!("{hex_text} | {relay_text} | {endpoint} | {api_text} | paired: {count}"), _ => format!("{hex_text} | {relay_text} | {endpoint} | {api_text}") } };
    TrayViewModel {
        icon,
        tooltip,
        header,
        last_error: sup.last_error.clone(),
        endpoint,
        can_start: matches!(sup.hex, HexPresence::Present { .. }) && !active && !matches!(sup.phase, RelayPhase::Stopping { .. }),
        can_stop: active,
        can_restart: matches!(sup.hex, HexPresence::Present { .. }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::{Preconditions, UserCommand};
    use crate::process_match::RawHexStatus;
    // RFC 5737 TEST-NET-1 documentation address: dummy test data, not a real host or network.
    const TEST_HOST: &str = "192.0.2.10";
    fn ready_sup() -> Supervisor {
        let mut s = Supervisor::new();
        s.on_hex_poll(0, RawHexStatus::Present { pid_count: 1 }); s.on_hex_poll(100, RawHexStatus::Present { pid_count: 1 });
        s.health_result(200, true); s
    }
    #[test]
    fn green_running_and_endpoint_no_secret() {
        let v = build_view(&ready_sup(), TEST_HOST, 7443, Some(true), None);
        assert_eq!(v.icon, IconState::Green); assert!(v.tooltip.contains("running")); assert_eq!(v.endpoint, format!("https://{}:7443", TEST_HOST));
        assert!(v.tooltip.starts_with("Hex Relay - Unofficial/custom app for OpenCode Hex Dictation for remote transcription"));
        assert!(v.tooltip.len() <= 127); assert_eq!(APP_TITLE, "Hex Relay");
        assert!(v.can_stop && v.can_restart && !v.can_start); assert!(!v.header.contains("Bearer")); assert!(v.header.contains("Hex API: ready"));
        let v2 = build_view(&ready_sup(), TEST_HOST, 7443, Some(false), None); assert_eq!(v2.icon, IconState::Amber);
        assert!(v2.tooltip.len() <= 127, "amber tooltip too long: {}", v2.tooltip.len());
    }
    #[test]
    fn gray_absent_red_fault_menu_enablement() {
        let mut s = Supervisor::new(); s.on_hex_poll(0, RawHexStatus::Absent); s.on_hex_poll(100, RawHexStatus::Absent);
        let v = build_view(&s, "127.0.0.1", 7443, None, None); assert_eq!(v.icon, IconState::Gray); assert!(!v.can_start && !v.can_stop);
        let mut r = Supervisor::new(); r.pre = Preconditions { port_conflict: Some("pid 99".into()), ..Default::default() };
        r.on_hex_poll(0, RawHexStatus::Present { pid_count: 1 }); r.on_hex_poll(100, RawHexStatus::Present { pid_count: 1 });
        let v = build_view(&r, "127.0.0.1", 7443, None, None); assert_eq!(v.icon, IconState::Red); assert!(v.can_start); assert!(v.last_error.unwrap().contains("Port conflict"));
        let mut m = ready_sup(); m.command(300, UserCommand::Stop); m.child_exited(400, "0"); let v = build_view(&m, "x", 7443, None, None); assert_eq!(v.icon, IconState::Gray); assert_eq!(v.can_start, true);
    }
    #[test]
    fn fresh_pairing_runtime_shows_setup_needed_and_paired_count() {
        let v = build_view(&ready_sup(), TEST_HOST, 7443, Some(true), Some(0));
        assert_eq!(v.icon, IconState::Amber);
        assert!(v.tooltip.contains("Setup needed - no device paired"));
        assert!(v.tooltip.len() <= 127);
        assert!(v.header.contains("Setup needed - no device paired"));
        let paired = build_view(&ready_sup(), TEST_HOST, 7443, Some(true), Some(1));
        assert_eq!(paired.icon, IconState::Green);
        assert!(paired.header.contains("paired: 1"));
        assert!(!paired.header.contains("Setup needed"));
        let legacy = build_view(&ready_sup(), TEST_HOST, 7443, Some(true), None);
        assert_eq!(legacy.icon, IconState::Green);
        assert!(!legacy.header.contains("paired:"));
    }
}

pub const SUPPORTED_MENU_ACTIONS: [&str; 9] = ["start-relay", "stop-relay", "restart-relay", "icon-style", "pair-surface", "manage-devices", "settings", "open-logs", "exit"];
#[cfg(test)]
mod menu_catalog_tests {
    use super::*;
    #[test]
    fn unsupported_copy_endpoint_action_is_not_exposed() {
        assert!(!SUPPORTED_MENU_ACTIONS.iter().any(|a| a.contains("copy")));
        assert_eq!(SUPPORTED_MENU_ACTIONS.len(), 9); assert!(SUPPORTED_MENU_ACTIONS.contains(&"pair-surface"));
        assert!(SUPPORTED_MENU_ACTIONS.contains(&"manage-devices")); assert!(SUPPORTED_MENU_ACTIONS.contains(&"settings"));
        assert!(SUPPORTED_MENU_ACTIONS.contains(&"icon-style"));
    }
}



