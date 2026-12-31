use crate::process_match::RawHexStatus;

pub const BACKOFF_SECS: [u64; 6] = [1, 2, 5, 15, 30, 60];
pub const READY_TIMEOUT_MS: u64 = 15_000;
pub const STOP_GRACE_MS: u64 = 5_000;
pub const HEALTHY_RESET_MS: u64 = 60_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HexPresence { Unknown, Absent, Present { pid_count: usize } }
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StopReason { HexAbsent, ManualStop, Exit, ChildStopped, HealthFailure }
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RelayPhase {
    Stopped { reason: StopReason },
    WaitingNetwork,
    Starting { deadline_ms: u64 },
    Running { healthy_since_ms: u64 },
    Stopping { deadline_ms: u64, restart_on_stop: bool },
    Backoff { failures: u32, next_at_ms: u64 },
    Fault { reason: String },
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Preconditions { pub config_ok: bool, pub network_ok: bool, pub port_conflict: Option<String> }
impl Default for Preconditions { fn default() -> Self { Self { config_ok: true, network_ok: true, port_conflict: None } } }
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UserCommand { Start, Stop, Restart, Exit }
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    SpawnRelay { restart: bool }, StopRelay { force_after_ms: u64 }, ForceKill, StateChanged,
    NotifyFault, NotifyRecovery,
}

#[derive(Debug, Clone)]
pub struct Supervisor {
    pub hex: HexPresence,
    pub phase: RelayPhase,
    pub pre: Preconditions,
    pub manual_stop: bool,
    pub failures: u32,
    pub unhealthy_streak: u32,
    present_streak: u32,
    absent_streak: u32,
    restart_requested: bool,
    pub last_error: Option<String>,
    pub exit_requested: bool,
}

impl Supervisor {
    pub fn new() -> Self {
        Self { hex: HexPresence::Unknown, phase: RelayPhase::Stopped { reason: StopReason::HexAbsent }, pre: Preconditions::default(), manual_stop: false, failures: 0, unhealthy_streak: 0, present_streak: 0, absent_streak: 0, restart_requested: false, last_error: None, exit_requested: false }
    }
    fn is_active(&self) -> bool { matches!(self.phase, RelayPhase::Starting { .. } | RelayPhase::Running { .. } | RelayPhase::Stopping { .. }) }
    fn push_state(out: &mut Vec<Action>) { if !out.contains(&Action::StateChanged) { out.push(Action::StateChanged); } }
    fn maybe_start(&mut self, now_ms: u64, out: &mut Vec<Action>, manual_reset: bool) {
        if self.manual_stop || !matches!(self.hex, HexPresence::Present { .. }) { return; }
        if let HexPresence::Present { .. } = self.hex {} else { return; }
        if !self.pre.config_ok { self.phase = RelayPhase::Fault { reason: "Invalid configuration/TLS".into() }; self.last_error = Some("Invalid configuration/TLS".into()); out.push(Action::NotifyFault); Self::push_state(out); return; }
        if let Some(reason) = &self.pre.port_conflict { self.phase = RelayPhase::Fault { reason: format!("Port conflict: {reason}") }; self.last_error = Some(format!("Port conflict: {reason}")); out.push(Action::NotifyFault); Self::push_state(out); return; }
        if !self.pre.network_ok { self.phase = RelayPhase::WaitingNetwork; Self::push_state(out); return; }
        if manual_reset { self.failures = 0; }
        self.phase = RelayPhase::Starting { deadline_ms: now_ms + READY_TIMEOUT_MS };
        out.push(Action::SpawnRelay { restart: self.restart_requested });
        Self::push_state(out);
    }
    pub fn set_preconditions(&mut self, now_ms: u64, pre: Preconditions) -> Vec<Action> {
        let mut out = Vec::new();
        self.pre = pre;
        if matches!(self.phase, RelayPhase::Fault { .. }) {
            if self.pre.config_ok && self.pre.network_ok && self.pre.port_conflict.is_none() && matches!(self.hex, HexPresence::Present { .. }) && !self.manual_stop {
                self.phase = RelayPhase::Stopped { reason: StopReason::ChildStopped };
                self.maybe_start(now_ms, &mut out, false);
            }
            return out;
        }
        match &self.phase {
            RelayPhase::Running { .. } | RelayPhase::Stopping { .. } => {}
            RelayPhase::Backoff { .. } => {}
            _ => self.maybe_start(now_ms, &mut out, false),
        }
        out
    }
    pub fn on_hex_poll(&mut self, now_ms: u64, raw: RawHexStatus) -> Vec<Action> {
        let mut out = Vec::new();
        let prev = self.hex.clone();
        match raw {
            RawHexStatus::Present { pid_count } => {
                self.present_streak = self.present_streak.saturating_add(1);
                self.absent_streak = 0;
                if !matches!(self.hex, HexPresence::Present { .. }) { if self.present_streak >= 2 { self.hex = HexPresence::Present { pid_count }; } } else { self.hex = HexPresence::Present { pid_count }; }
            }
            RawHexStatus::Absent => {
                self.absent_streak = self.absent_streak.saturating_add(1);
                self.present_streak = 0;
                if self.absent_streak >= 2 { self.hex = HexPresence::Absent; }
            }
            RawHexStatus::Unknown => { self.present_streak = 0; self.absent_streak = 0; }
        }
        if matches!(prev, HexPresence::Present { .. }) != matches!(self.hex, HexPresence::Present { .. }) {
            match &self.hex {
                HexPresence::Present { .. } => {
                    if prev == HexPresence::Absent { self.manual_stop = false; }
                    if self.is_active() || matches!(self.phase, RelayPhase::Backoff { .. } | RelayPhase::WaitingNetwork | RelayPhase::Fault { .. }) {
                        if !self.manual_stop { self.maybe_start(now_ms, &mut out, false); }
                    } else { self.maybe_start(now_ms, &mut out, false); }
                }
                HexPresence::Absent => {
                    if matches!(self.phase, RelayPhase::Starting { .. } | RelayPhase::Running { .. }) {
                        self.restart_requested = false;
                        self.phase = RelayPhase::Stopping { deadline_ms: now_ms + STOP_GRACE_MS, restart_on_stop: false };
                        out.push(Action::StopRelay { force_after_ms: STOP_GRACE_MS });
                    } else {
                        self.phase = RelayPhase::Stopped { reason: StopReason::HexAbsent };
                    }
                }
                HexPresence::Unknown => {}
            }
            Self::push_state(&mut out);
        }
        out
    }
    pub fn command(&mut self, now_ms: u64, cmd: UserCommand) -> Vec<Action> {
        let mut out = Vec::new();
        match cmd {
            UserCommand::Start => {
                self.manual_stop = false;
                if matches!(self.phase, RelayPhase::Stopped { .. } | RelayPhase::WaitingNetwork | RelayPhase::Fault { .. }) { self.maybe_start(now_ms, &mut out, true); }
            }
            UserCommand::Stop => {
                self.manual_stop = true; self.restart_requested = false;
                if matches!(self.phase, RelayPhase::Starting { .. } | RelayPhase::Running { .. }) {
                    self.phase = RelayPhase::Stopping { deadline_ms: now_ms + STOP_GRACE_MS, restart_on_stop: false };
                    out.push(Action::StopRelay { force_after_ms: STOP_GRACE_MS });
                } else { self.phase = RelayPhase::Stopped { reason: StopReason::ManualStop }; }
                Self::push_state(&mut out);
            }
            UserCommand::Restart => {
                self.manual_stop = false; self.failures = 0; self.restart_requested = true;
                if matches!(self.phase, RelayPhase::Starting { .. } | RelayPhase::Running { .. }) {
                    self.phase = RelayPhase::Stopping { deadline_ms: now_ms + STOP_GRACE_MS, restart_on_stop: true };
                    out.push(Action::StopRelay { force_after_ms: STOP_GRACE_MS });
                } else if matches!(self.hex, HexPresence::Present { .. }) { self.maybe_start(now_ms, &mut out, true); }
                Self::push_state(&mut out);
            }
            UserCommand::Exit => {
                self.manual_stop = true; self.exit_requested = true; self.restart_requested = false;
                if matches!(self.phase, RelayPhase::Starting { .. } | RelayPhase::Running { .. }) {
                    self.phase = RelayPhase::Stopping { deadline_ms: now_ms + STOP_GRACE_MS, restart_on_stop: false };
                    out.push(Action::StopRelay { force_after_ms: STOP_GRACE_MS });
                } else { self.phase = RelayPhase::Stopped { reason: StopReason::Exit }; }
                Self::push_state(&mut out);
            }
        }
        out
    }
    fn schedule_failure(&mut self, now_ms: u64, reason: String, out: &mut Vec<Action>) {
        self.failures = self.failures.saturating_add(1);
        self.unhealthy_streak = 0;
        self.last_error = Some(reason);
        let idx = ((self.failures.saturating_sub(1)) as usize).min(BACKOFF_SECS.len() - 1);
        let next_at_ms = now_ms + BACKOFF_SECS[idx] * 1000;
        self.phase = RelayPhase::Backoff { failures: self.failures, next_at_ms };
        if self.failures >= 3 { out.push(Action::NotifyFault); }
        Self::push_state(out);
    }
    pub fn child_exited(&mut self, now_ms: u64, detail: &str) -> Vec<Action> {
        let mut out = Vec::new();
        match self.phase.clone() {
            RelayPhase::Stopping { restart_on_stop, .. } => {
                if self.exit_requested { self.phase = RelayPhase::Stopped { reason: StopReason::Exit }; Self::push_state(&mut out); return out; }
                if self.hex == HexPresence::Absent || self.manual_stop { self.phase = RelayPhase::Stopped { reason: StopReason::ChildStopped }; }
                else if restart_on_stop || self.restart_requested { self.restart_requested = false; self.maybe_start(now_ms, &mut out, true); }
                else { self.phase = RelayPhase::Stopped { reason: StopReason::ChildStopped }; }
            }
            RelayPhase::Starting { .. } | RelayPhase::Running { .. } => {
                self.schedule_failure(now_ms, format!("Relay exited: {detail}"), &mut out);
            }
            _ => {}
        }
        Self::push_state(&mut out);
        out
    }
    pub fn health_result(&mut self, now_ms: u64, healthy: bool) -> Vec<Action> {
        let mut out = Vec::new();
        match self.phase.clone() {
            RelayPhase::Starting { deadline_ms } => {
                if healthy { self.phase = RelayPhase::Running { healthy_since_ms: now_ms }; self.unhealthy_streak = 0; if self.failures > 0 { out.push(Action::NotifyRecovery); } Self::push_state(&mut out); }
                else if now_ms >= deadline_ms { self.schedule_failure(now_ms, "Relay readiness timeout".into(), &mut out); out.push(Action::ForceKill); }
            }
            RelayPhase::Running { healthy_since_ms } => {
                if healthy {
                    self.unhealthy_streak = 0;
                    if now_ms.saturating_sub(healthy_since_ms) >= HEALTHY_RESET_MS && self.failures > 0 { self.failures = 0; self.last_error = None; Self::push_state(&mut out); }
                } else {
                    self.unhealthy_streak = self.unhealthy_streak.saturating_add(1);
                    if self.unhealthy_streak >= 3 {
                        self.restart_requested = true;
                        self.phase = RelayPhase::Stopping { deadline_ms: now_ms + STOP_GRACE_MS, restart_on_stop: true };
                        self.last_error = Some("Repeated health check failures".into());
                        out.push(Action::StopRelay { force_after_ms: STOP_GRACE_MS });
                        Self::push_state(&mut out);
                    }
                }
            }
            _ => {}
        }
        out
    }
    pub fn tick(&mut self, now_ms: u64) -> Vec<Action> {
        let mut out = Vec::new();
        match self.phase.clone() {
            RelayPhase::Starting { deadline_ms } => {
                if now_ms >= deadline_ms { self.schedule_failure(now_ms, "Relay readiness timeout".into(), &mut out); out.push(Action::ForceKill); }
            }
            RelayPhase::Stopping { deadline_ms, .. } => {
                if now_ms >= deadline_ms { out.push(Action::ForceKill); }
            }
            RelayPhase::Backoff { next_at_ms, .. } => {
                if now_ms >= next_at_ms && matches!(self.hex, HexPresence::Present { .. }) && !self.manual_stop { self.maybe_start(now_ms, &mut out, false); }
            }
            RelayPhase::WaitingNetwork | RelayPhase::Fault { .. } => {}
            _ => {}
        }
        out
    }
}
impl Default for Supervisor { fn default() -> Self { Self::new() } }

#[cfg(test)]
mod tests {
    use super::*;
    fn present(now: u64, s: &mut Supervisor) -> Vec<Action> { s.on_hex_poll(now, RawHexStatus::Present { pid_count: 1 }); s.on_hex_poll(now + 100, RawHexStatus::Present { pid_count: 1 }) }
    #[test]
    fn debounce_present_absent_unknown() {
        let mut s = Supervisor::new();
        assert_eq!(s.hex, HexPresence::Unknown);
        let a = s.on_hex_poll(0, RawHexStatus::Present { pid_count: 1 });
        assert!(a.is_empty()); assert_eq!(s.hex, HexPresence::Unknown);
        s.on_hex_poll(100, RawHexStatus::Present { pid_count: 1 }); assert!(matches!(s.hex, HexPresence::Present { .. }));
        s.on_hex_poll(200, RawHexStatus::Unknown); assert!(matches!(s.hex, HexPresence::Present { .. }));
        s.on_hex_poll(300, RawHexStatus::Absent); assert!(matches!(s.hex, HexPresence::Present { .. }));
        s.on_hex_poll(400, RawHexStatus::Absent); assert_eq!(s.hex, HexPresence::Absent);
    }
    #[test]
    fn starts_only_when_present_and_preconditions_ok() {
        let mut s = Supervisor::new();
        let a = present(0, &mut s);
        assert!(matches!(s.phase, RelayPhase::Starting { .. }));
        assert!(a.iter().any(|x| matches!(x, Action::SpawnRelay { .. })));
        let mut s2 = Supervisor::new(); s2.pre.network_ok = false; let _ = present(0, &mut s2);
        assert_eq!(s2.phase, RelayPhase::WaitingNetwork);
        let mut s3 = Supervisor::new(); s3.pre.port_conflict = Some("pid 9".into()); let _ = present(0, &mut s3);
        assert!(matches!(s3.phase, RelayPhase::Fault { .. }));
    }
    #[test]
    fn pid_churn_nonempty_does_not_restart() {
        let mut s = Supervisor::new(); let _ = present(0, &mut s);
        assert_eq!(s.phase, RelayPhase::Starting { deadline_ms: 15_100 });
        let a = s.on_hex_poll(300, RawHexStatus::Present { pid_count: 2 });
        assert!(!a.iter().any(|x| matches!(x, Action::SpawnRelay { .. } | Action::StopRelay { .. })));
        assert_eq!(s.phase, RelayPhase::Starting { deadline_ms: 15_100 });
    }
    #[test]
    fn manual_stop_persists_until_start_or_hex_cycle() {
        let mut s = Supervisor::new(); present(0, &mut s); s.on_hex_poll(200, RawHexStatus::Present { pid_count: 1 });
        let a = s.command(300, UserCommand::Stop); assert!(a.iter().any(|x| matches!(x, Action::StopRelay { .. })));
        assert!(matches!(s.phase, RelayPhase::Stopping { .. }));
        s.child_exited(400, "code 0"); assert!(matches!(s.phase, RelayPhase::Stopped { reason: StopReason::ChildStopped }));
        let a = s.tick(10_000); assert!(!a.iter().any(|x| matches!(x, Action::SpawnRelay { .. })));
        let a = s.command(10_100, UserCommand::Start); assert!(a.iter().any(|x| matches!(x, Action::SpawnRelay { .. })));
        assert!(!s.manual_stop);
        s.command(10_200, UserCommand::Stop); s.child_exited(10_300, "0");
        s.on_hex_poll(10_400, RawHexStatus::Absent); s.on_hex_poll(10_500, RawHexStatus::Absent);
        s.on_hex_poll(10_600, RawHexStatus::Present { pid_count: 1 }); let a = s.on_hex_poll(10_700, RawHexStatus::Present { pid_count: 1 });
        assert!(a.iter().any(|x| matches!(x, Action::SpawnRelay { .. })));
    }
    #[test]
    fn backoff_sequence_and_recovery_reset() {
        let mut s = Supervisor::new(); present(0, &mut s); s.on_hex_poll(200, RawHexStatus::Present { pid_count: 1 });
        let expected = [1000u64, 2000, 5000, 15000, 30000, 60000, 60000];
        let mut now = 1000u64;
        for (i, delay) in expected.iter().enumerate() {
            let p = s.phase.clone(); if let RelayPhase::Starting { .. } = p {} else { let a = s.tick(now); assert!(a.iter().any(|x| matches!(x, Action::SpawnRelay { .. })), "iter {i}"); }
            s.child_exited(now + 10, "crash");
            assert_eq!(s.phase, RelayPhase::Backoff { failures: (i + 1) as u32, next_at_ms: now + 10 + delay });
            if i == 2 { assert!(s.failures >= 3); }
            now += 10 + delay + 1;
        }
        s.tick(now); s.health_result(now, true); s.health_result(now + 60_000, true);
        assert_eq!(s.failures, 0);
    }
    #[test]
    fn health_timeout_and_three_failures_restart() {
        let mut s = Supervisor::new(); present(0, &mut s); s.on_hex_poll(200, RawHexStatus::Present { pid_count: 1 });
        s.tick(15_200); assert!(matches!(s.phase, RelayPhase::Backoff { failures: 1, next_at_ms: 16_200 }));
        let mut s2 = Supervisor::new(); present(0, &mut s2); s2.on_hex_poll(200, RawHexStatus::Present { pid_count: 1 });
        s2.health_result(500, true); assert!(matches!(s2.phase, RelayPhase::Running { .. }));
        s2.health_result(600, false); s2.health_result(5000, false); assert!(matches!(s2.phase, RelayPhase::Running { .. }));
        let a = s2.health_result(10000, false); assert!(a.iter().any(|x| matches!(x, Action::StopRelay { .. })));
        assert!(matches!(s2.phase, RelayPhase::Stopping { restart_on_stop: true, .. }));
        s2.child_exited(11000, "stopped"); assert!(matches!(s2.phase, RelayPhase::Starting { .. }));
    }
    #[test]
    fn waiting_and_fault_do_not_flap_on_every_tick() {
        let mut s = Supervisor::new(); s.pre.network_ok = false; let _ = present(0, &mut s);
        assert_eq!(s.phase, RelayPhase::WaitingNetwork);
        assert!(s.tick(500).is_empty());
        let mut f = Supervisor::new(); f.pre.port_conflict = Some("busy".into()); let _ = present(0, &mut f);
        let before = f.phase.clone();
        assert!(f.tick(500).is_empty());
        assert_eq!(f.phase, before);
    }
}


