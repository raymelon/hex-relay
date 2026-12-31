use crate::config::{discovery_shape_ok, read_runtime, read_settings, RuntimeConfig, TraySettings};
use crate::health::{check_health, HealthResult};
use crate::icon_renderer::icon_for;
use crate::icon_style::{load_preferences, save_preferences, IconStyle, TrayPreferences};
use crate::logging::LogWriter;
use crate::supervisor::{Action, HexPresence, Preconditions, RelayPhase, Supervisor, UserCommand};
use crate::tray::{build_view, IconState, TrayViewModel, APP_TITLE, IDENTITY_NOTE};
use crate::win::icon_picker::{open_picker, PickerEvent, PickerHandle, PickerReply};
use crate::win::ipc::status_line;
use crate::win::job_process::JobChild;
use crate::win::net::check_listen;
use crate::win::wmi_worker::WmiPoller;
use std::fs::File;
use std::os::windows::process::CommandExt;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub struct Engine {
    pub sup: Supervisor,
    pub runtime: Option<RuntimeConfig>,
    pub settings: Option<TraySettings>,
    pub log: Arc<Mutex<LogWriter>>,
    wmi: Option<WmiPoller>,
    child: Option<JobChild>,
    started: Instant,
    last_health_check: Option<Instant>,
    last_precheck: Option<Instant>,
    last_discovery_check: Option<Instant>,
    pub api_ready: Option<bool>,
    pub should_exit: bool,
    pub config_error: Option<String>,
}

impl Engine {
    pub fn new(settings_path: &PathBuf) -> Self {
        let fallback_log = PathBuf::from(".runtime/logs/tray.log");
        let mut settings = None;
        let mut runtime = None;
        let mut config_error = None;
        let mut log_path = fallback_log;
        match read_settings(settings_path) {
            Ok(s) => {
                log_path = s.log_dir.join("tray.log");
                match read_runtime(&s) { Ok(r) => runtime = Some(r), Err(e) => config_error = Some(e) }
                settings = Some(s);
            }
            Err(e) => config_error = Some(e),
        }
        let log = Arc::new(Mutex::new(LogWriter::new(&log_path, 1024 * 1024, 3, 2048).unwrap_or_else(|_| LogWriter::new(&std::env::temp_dir().join("hex-relay-tray.log"), 1024 * 1024, 3, 2048).unwrap())));
        let mut sup = Supervisor::new();
        if let Some(e) = &config_error { sup.pre.config_ok = false; sup.last_error = Some(e.clone()); }
        let versions_root = std::env::var_os("APPDATA").map(|a| PathBuf::from(a).join("hex").join("versions")).unwrap_or_else(|| PathBuf::from("hex-versions-unavailable"));
        let wmi = Some(WmiPoller::start(versions_root, None, Duration::from_secs(2)));
        Self { sup, runtime, settings, log, wmi, child: None, started: Instant::now(), last_health_check: None, last_precheck: None, last_discovery_check: None, api_ready: None, should_exit: false, config_error }
    }

    fn now_ms(&self) -> u64 { self.started.elapsed().as_millis() as u64 }
    fn log(&self, message: &str) { if let Ok(mut w) = self.log.lock() { let _ = w.write_line(message); } }
    fn hex_text(&self) -> &'static str { match self.sup.hex { HexPresence::Unknown => "unknown", HexPresence::Absent => "absent", HexPresence::Present { .. } => "present" } }
    fn relay_text(&self) -> &'static str {
        match self.sup.phase { RelayPhase::Running { .. } => "running", RelayPhase::Starting { .. } => "starting", RelayPhase::WaitingNetwork => "waiting-network", RelayPhase::Stopping { .. } => "stopping", RelayPhase::Backoff { .. } => "backoff", RelayPhase::Fault { .. } => "fault", RelayPhase::Stopped { .. } => "stopped" }
    }
    pub fn endpoint(&self) -> String {
        if let Some(r) = &self.runtime { format!("https://{}:{}", r.listen_host, r.listen_port) } else { "https://127.0.0.1:7443".into() }
    }
    pub fn status_text(&self) -> String {
        let pid = self.child.as_ref().map(|c| c.pid);
        status_line(self.hex_text(), self.relay_text(), pid, &self.endpoint(), self.sup.last_error.as_deref())
    }
    pub fn view(&self) -> TrayViewModel {
        if let Some(r) = &self.runtime { build_view(&self.sup, &r.listen_host, r.listen_port, self.api_ready, Some(r.paired_devices)) } else { build_view(&self.sup, "127.0.0.1", 7443, self.api_ready, None) }
    }

    pub fn handle_command(&mut self, verb: &str, now: u64) {
        self.log(&format!("command received: {verb}"));
        // Settings writes config immediately before asking for a restart; reload it before the supervisor spawns.
        if let Some(settings) = &self.settings {
            match read_runtime(settings) { Ok(refreshed) => { self.runtime = Some(refreshed); self.config_error = None; } Err(e) => self.config_error = Some(e) }
        }
        let cmd = match verb { "start" | "start-relay" => Some(UserCommand::Start), "stop" | "stop-relay" => Some(UserCommand::Stop), "restart-relay" => Some(UserCommand::Restart), "exit" => Some(UserCommand::Exit), _ => None };
        if let Some(c) = cmd {
            if matches!(c, UserCommand::Exit) { self.should_exit = true; }
            let actions = self.sup.command(now, c); self.execute_actions(actions, now);
        }
    }

    pub fn tick(&mut self) -> bool {
        let now = self.now_ms();
        let snapshots: Vec<_> = if let Some(p) = &self.wmi { let mut v = Vec::new(); while let Some(s) = p.try_recv() { v.push(s); } v } else { Vec::new() };
        for snapshot in snapshots { let actions = self.sup.on_hex_poll(now, snapshot); self.execute_actions(actions, now); }
        if self.last_precheck.map(|t| t.elapsed() >= Duration::from_secs(2)).unwrap_or(true) {
            self.last_precheck = Some(Instant::now());
            let pre = if self.runtime.is_some() && matches!(self.sup.phase, RelayPhase::Stopped { .. } | RelayPhase::WaitingNetwork | RelayPhase::Fault { .. } | RelayPhase::Backoff { .. }) {
                let r = self.runtime.as_ref().unwrap();
                let n = check_listen(&r.listen_host, r.listen_port);
                Preconditions { config_ok: true, network_ok: n.network_ok, port_conflict: n.port_conflict }
            } else { Preconditions { config_ok: self.runtime.is_some(), network_ok: true, port_conflict: None } };
            let mut pre = pre; if let Some(e) = &self.config_error { pre.config_ok = false; self.sup.last_error = Some(e.clone()); }
            let actions = self.sup.set_preconditions(now, pre); self.execute_actions(actions, now);
        }
        if self.last_discovery_check.map(|t| t.elapsed() >= Duration::from_secs(2)).unwrap_or(true) {
            self.last_discovery_check = Some(Instant::now());
            if let Some(settings) = &self.settings {
                if let Ok(refreshed) = read_runtime(settings) {
                    if self.runtime.as_ref() != Some(&refreshed) { self.runtime = Some(refreshed); }
                }
            }
            self.api_ready = self.runtime.as_ref().map(|r| discovery_shape_ok(&r.discovery_path));
        }
        let actions = self.sup.tick(now); self.execute_actions(actions, now);
        let due = match &self.sup.phase { RelayPhase::Starting { .. } => self.last_health_check.map(|t| t.elapsed() >= Duration::from_millis(300)).unwrap_or(true), RelayPhase::Running { .. } => self.last_health_check.map(|t| t.elapsed() >= Duration::from_secs(5)).unwrap_or(true), _ => false };
        if due {
            self.last_health_check = Some(Instant::now());
            if let Some(r) = &self.runtime {
                let status = check_health(&r.listen_host, r.listen_port, &r.cert_path, 2);
                let healthy = status == HealthResult::Healthy;
                if !healthy { self.log(&format!("health check non-healthy: {status:?}")); }
                let actions = self.sup.health_result(now, healthy); self.execute_actions(actions, now);
            }
        }
        let mut exited = None;
        if let Some(c) = self.child.as_ref() { if let Some(code) = c.wait_timeout(0) { exited = Some((code, self.child.take().unwrap())); } }
        if let Some((code, child)) = exited {
            let pid = child.pid; drop(child);
            self.log(&format!("relay exited pid={pid} code={code}"));
            let actions = self.sup.child_exited(now, &format!("code {code}")); self.execute_actions(actions, now);
        }
        if self.should_exit && self.child.is_none() && !matches!(self.sup.phase, RelayPhase::Stopping { .. }) { return true; }
        false
    }

    fn execute_actions(&mut self, actions: Vec<Action>, now: u64) {
        for action in actions {
            match action {
                Action::SpawnRelay { .. } => self.spawn_relay(now),
                Action::StopRelay { .. } => {
                    let mut sent_pid = None;
                    if let Some(c) = self.child.as_mut() {
                        let pid = c.pid;
                        if c.send_stdin(b"shutdown\n").is_ok() { sent_pid = Some(pid); }
                        c.close_stdin();
                    }
                    if let Some(pid) = sent_pid { self.log(&format!("graceful shutdown requested pid={pid}")); }
                }
                Action::ForceKill => {
                    let pid = self.child.as_mut().map(|c| { let p = c.pid; c.terminate(1); p });
                    if let Some(pid) = pid { self.log(&format!("force terminating pid={pid}")); }
                }
                Action::NotifyFault => self.log("supervisor fault state entered"),
                Action::NotifyRecovery => self.log("supervisor recovered"),
                Action::StateChanged => {}
            }
        }
    }

    fn spawn_relay(&mut self, now: u64) {
        if self.child.is_some() { return; }
        let Some(r) = self.runtime.clone() else { let a = self.sup.child_exited(now, "config unavailable"); self.execute_actions(a, now); return; };
        let config_arg = r.config_path.to_string_lossy().to_string();
        let args = vec!["src\\main.js".to_string(), "--config".to_string(), config_arg, "--shutdown-on-stdin".to_string()];
        match JobChild::spawn(&r.node_exe, &args, &r.project_root) {
            Ok(mut child) => {
                let pid = child.pid;
                self.log(&format!("relay spawned pid={pid}"));
                if let Some(out) = child.stdout.take() { spawn_reader(out, "relay.out", self.log.clone()); }
                if let Some(err) = child.stderr.take() { spawn_reader(err, "relay.err", self.log.clone()); }
                self.child = Some(child);
            }
            Err(e) => {
                self.log(&format!("relay spawn failed: {}", e.kind()));
                let a = self.sup.child_exited(now, "spawn failed"); self.execute_actions(a, now);
            }
        }
    }
}

fn spawn_reader(file: File, prefix: &'static str, log: Arc<Mutex<LogWriter>>) {
    std::thread::spawn(move || {
        let reader = BufReader::new(file);
        for line in reader.lines().map_while(Result::ok) {
            let clean: String = line.chars().take(400).collect();
            if let Ok(mut w) = log.lock() { let _ = w.write_line(&format!("{prefix}: {clean}")); }
        }
    });
}

pub fn effective_style(saved: IconStyle, preview: Option<IconStyle>) -> IconStyle { preview.unwrap_or(saved) }
pub fn icon_key(vm: &TrayViewModel, style: IconStyle) -> (IconState, IconStyle) { (vm.icon, style) }
pub fn should_refresh_icon(last_key: Option<(IconState, IconStyle)>, vm: &TrayViewModel, style: IconStyle) -> bool { last_key != Some(icon_key(vm, style)) }

pub fn run_tray_loop(settings_path: PathBuf, cmd_rx: std::sync::mpsc::Receiver<String>, status_shared: Arc<Mutex<String>>) {
    use tray_icon::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tray_icon::{TrayIcon, TrayIconBuilder};
    use winit::application::ApplicationHandler;
    use winit::event::WindowEvent;
    use winit::event_loop::{ActiveEventLoop, EventLoop};
    use winit::window::WindowId;
    struct App { engine: Engine, tray: Option<TrayIcon>, status_item: MenuItem, start: MenuItem, stop: MenuItem, restart: MenuItem, icon_style_item: MenuItem, pair_surface: MenuItem, manage_devices: MenuItem, settings_item: MenuItem, open_logs: MenuItem, exit: MenuItem, last_vm: Option<TrayViewModel>, last_icon_key: Option<(IconState, IconStyle)>, saved_style: IconStyle, preview_style: Option<IconStyle>, picker: Option<PickerHandle>, picker_rx: Option<std::sync::mpsc::Receiver<PickerEvent>>, preferences_path: PathBuf, cmd_rx: std::sync::mpsc::Receiver<String>, status_shared: Arc<Mutex<String>>, log_dir: PathBuf }
    impl App {
        fn apply(&mut self, now: u64) {
            let paired = self.engine.runtime.as_ref().map(|r| r.paired_devices).unwrap_or(0);
            self.manage_devices.set_enabled(paired > 0);
            let vm = self.engine.view();
            if let Ok(mut status) = self.status_shared.lock() { *status = self.engine.status_text(); }
            let style = effective_style(self.saved_style, self.preview_style);
            let vm_changed = self.last_vm.as_ref() != Some(&vm);
            let refresh_icon = should_refresh_icon(self.last_icon_key, &vm, style);
            if vm_changed {
                if let Some(tray) = &self.tray { let _ = tray.set_tooltip(Some(vm.tooltip.clone())); }
                self.status_item.set_text(vm.header.chars().take(120).collect::<String>());
                self.start.set_enabled(vm.can_start); self.stop.set_enabled(vm.can_stop); self.restart.set_enabled(vm.can_restart);
            }
            if refresh_icon {
                if let Some(tray) = &self.tray { let _ = tray.set_icon(Some(icon_for(style, vm.icon))); }
                self.last_icon_key = Some(icon_key(&vm, style));
            }
            if vm_changed { self.last_vm = Some(vm); }
            let _ = now;
        }
        fn open_or_focus_picker(&mut self) {
            if let Some(handle) = &self.picker {
                if handle.is_open() { handle.focus(); return; }
                self.preview_style = None; self.picker = None; self.picker_rx = None;
            }
            let (tx, rx) = std::sync::mpsc::channel();
            match open_picker(self.saved_style, tx) {
                Ok(handle) => { self.picker = Some(handle); self.picker_rx = Some(rx); self.engine.log("icon style picker opened"); }
                Err(message) => self.engine.log(&format!("icon style picker open failed: {message}")),
            }
        }
        fn process_picker_events(&mut self) {
            let mut events = Vec::new();
            if let Some(rx) = &self.picker_rx { while let Ok(event) = rx.try_recv() { events.push(event); } }
            for event in events {
                match event {
                    PickerEvent::Choose(style) => { if self.picker.is_some() { self.preview_style = Some(style); } }
                    PickerEvent::Save(style) => {
                        if self.picker.is_none() { continue; }
                        let preferences = TrayPreferences::new(style);
                        match save_preferences(&self.preferences_path, &preferences) {
                            Ok(()) => {
                                self.saved_style = style; self.preview_style = None;
                                if let Some(handle) = &self.picker { handle.reply(PickerReply::Saved); }
                                self.picker = None; self.picker_rx = None;
                                self.engine.log("icon style preference saved");
                            }
                            Err(error) => {
                                self.preview_style = None;
                                if let Some(handle) = &self.picker { handle.reply(PickerReply::SaveFailed); }
                                self.engine.log(&format!("icon style preference save failed: {}", error.kind()));
                            }
                        }
                    }
                    PickerEvent::Cancel => {
                        self.preview_style = None; self.picker = None; self.picker_rx = None;
                        self.engine.log("icon style preview cancelled");
                    }
                }
            }
            if self.picker.as_ref().map(|handle| !handle.is_open()).unwrap_or(false) {
                self.preview_style = None; self.picker = None; self.picker_rx = None;
            }
        }
    }
    impl ApplicationHandler for App {
        fn resumed(&mut self, _event_loop: &ActiveEventLoop) {}
        fn window_event(&mut self, _event_loop: &ActiveEventLoop, _id: WindowId, _event: WindowEvent) {}
        fn about_to_wait(&mut self, event_loop: &ActiveEventLoop) {
            let now = self.engine.now_ms();
            while let Ok(verb) = self.cmd_rx.try_recv() { self.engine.handle_command(&verb, now); }
            while let Ok(event) = tray_icon::menu::MenuEvent::receiver().try_recv() {
                if event.id == self.exit.id() { if let Some(handle) = &self.picker { handle.close(); } self.engine.handle_command("exit", now); }
                else if event.id == self.start.id() { self.engine.handle_command("start", now); }
                else if event.id == self.stop.id() { self.engine.handle_command("stop", now); }
                else if event.id == self.restart.id() { self.engine.handle_command("restart-relay", now); }
                else if event.id == self.icon_style_item.id() { self.open_or_focus_picker(); }
                else if event.id == self.pair_surface.id() || event.id == self.manage_devices.id() || event.id == self.settings_item.id() {
                    if let Some(r) = &self.engine.runtime {
                        let (script_name, label) = if event.id == self.pair_surface.id() { ("pair-device.ps1", "pair device") } else if event.id == self.manage_devices.id() { ("manage-devices.ps1", "manage devices") } else { ("settings.ps1", "settings") };
                        let script = r.project_root.join("scripts").join(script_name);
                        let mut command = std::process::Command::new("powershell.exe");
                        command.args(["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File"]).arg(&script);
                        command.creation_flags(0x08000000); // CREATE_NO_WINDOW: GUI only, no console flash.
                        match command.spawn() {
                            Ok(_) => self.engine.log(&format!("{label} GUI opened")),
                            Err(e) => self.engine.log(&format!("{label} GUI failed: {}", e.kind())),
                        }
                    }
                }
                else if event.id == self.open_logs.id() { let _ = std::process::Command::new("explorer.exe").arg(&self.log_dir).status(); }
            }
            self.process_picker_events();
            if self.engine.tick() { if let Some(handle) = &self.picker { handle.close(); } self.tray.take(); event_loop.exit(); return; }
            self.apply(now);
            event_loop.set_control_flow(winit::event_loop::ControlFlow::WaitUntil(Instant::now() + Duration::from_millis(150)));
        }
        fn exiting(&mut self, _event_loop: &ActiveEventLoop) { self.tray.take(); }
    }
    let preferences_path = settings_path.parent().unwrap_or_else(|| std::path::Path::new(".")).join("tray-preferences.json");
    let loaded_preferences = load_preferences(&preferences_path);
    let saved_style = loaded_preferences.preferences.icon_style;
    let engine = Engine::new(&settings_path);
    if let Some(warning) = &loaded_preferences.warning { engine.log(warning); }
    let log_dir = engine.settings.as_ref().map(|s| s.log_dir.clone()).unwrap_or_else(|| PathBuf::from(".runtime/logs"));
    let menu = Menu::new();
    let identity_item = MenuItem::with_id("identity", format!("{APP_TITLE} - {IDENTITY_NOTE}"), false, None);
    let status_item = MenuItem::with_id("status", "Hex Relay status: starting", false, None);
    let start = MenuItem::with_id("start-relay", "Start Relay", true, None);
    let stop = MenuItem::with_id("stop-relay", "Stop Relay", false, None);
    let restart = MenuItem::with_id("restart-relay", "Restart Relay", false, None);
    let icon_style_item = MenuItem::with_id("icon-style", "Icon style...", true, None);
    let pair_surface = MenuItem::with_id("pair-surface", "Pair Device...", true, None);
    let manage_devices = MenuItem::with_id("manage-devices", "Paired Devices...", true, None);
    let settings_item = MenuItem::with_id("settings", "Settings...", true, None);
    let open_logs = MenuItem::with_id("open-logs", "Open Logs Folder", true, None);
    let exit = MenuItem::with_id("exit", "Exit (stops relay)", true, None);
    let _ = menu.append(&identity_item); let _ = menu.append(&status_item); let _ = menu.append(&PredefinedMenuItem::separator());
    let _ = menu.append(&start); let _ = menu.append(&stop); let _ = menu.append(&restart); let _ = menu.append(&icon_style_item); let _ = menu.append(&pair_surface); let _ = menu.append(&manage_devices); let _ = menu.append(&settings_item); let _ = menu.append(&PredefinedMenuItem::separator());
    let _ = menu.append(&open_logs); let _ = menu.append(&exit);
    let initial_tooltip = format!("{APP_TITLE} - {IDENTITY_NOTE} | starting"); let tray = TrayIconBuilder::new().with_menu(Box::new(menu)).with_tooltip(initial_tooltip).with_icon(icon_for(saved_style, IconState::Amber)).build().ok();
    let mut app = App { engine, tray, status_item, start, stop, restart, icon_style_item, pair_surface, manage_devices, settings_item, open_logs, exit, last_vm: None, last_icon_key: None, saved_style, preview_style: None, picker: None, picker_rx: None, preferences_path, cmd_rx, status_shared, log_dir };
    app.apply(0);
    if let Ok(event_loop) = EventLoop::new() { let _ = event_loop.run_app(&mut app); }
}





#[cfg(test)]
mod icon_asset_tests {
    use crate::tray::IconState;
    const ORIGINAL: &[u8] = include_bytes!("../assets/icons/original-32.rgba");
    #[test]
    fn tinted_glyph_assets_preserve_alpha_shape_and_apply_status_color() {
        assert_eq!(ORIGINAL.len(), 32 * 32 * 4);
        assert_eq!(ORIGINAL[3], 0, "tray glyph background must be transparent, not an app tile");
        let center = (16 * 32 + 16) * 4;
        assert!(ORIGINAL[center + 3] > 0, "Hex emblem visible at center");
        for (state, expected_rgb) in [
            (IconState::Green, [24u8, 158, 84]),
            (IconState::Amber, [200u8, 128, 0]),
            (IconState::Gray, [107u8, 114u8, 128u8]),
            (IconState::Red, [205u8, 55u8, 55u8]),
        ] {
            let bytes: &[u8] = match state { IconState::Green => include_bytes!("../assets/icons/tint-green-32.rgba"), IconState::Amber => include_bytes!("../assets/icons/tint-amber-32.rgba"), IconState::Gray => include_bytes!("../assets/icons/tint-gray-32.rgba"), IconState::Red => include_bytes!("../assets/icons/tint-red-32.rgba") };
            assert_eq!(bytes.len(), 32 * 32 * 4);
            let mut visible = 0usize;
            for i in (0..4096).step_by(4) {
                assert_eq!(bytes[i + 3], ORIGINAL[i + 3], "alpha silhouette preserved for {state:?}");
                if ORIGINAL[i + 3] > 0 {
                    visible += 1;
                    assert_eq!([bytes[i], bytes[i + 1], bytes[i + 2]], expected_rgb, "status tint for {state:?} at byte {i}");
                }
            }
            assert!(visible > 100, "glyph must remain visible");
            assert_eq!([bytes[center], bytes[center + 1], bytes[center + 2]], expected_rgb);
            assert_eq!(bytes[3], 0, "corner stays transparent (no tile/badge)");
        }
    }
}



#[cfg(test)]
mod style_state_tests {
    use super::*;
    #[test]
    fn effective_style_prefers_preview_and_reverts_on_none() {
        assert_eq!(effective_style(IconStyle::default(), None), IconStyle::Vortex);
        assert_eq!(effective_style(IconStyle::ColoredGlyph, None), IconStyle::ColoredGlyph);
        assert_eq!(effective_style(IconStyle::ColoredGlyph, Some(IconStyle::Vortex)), IconStyle::Vortex);
        assert_eq!(effective_style(IconStyle::OriginalWithDot, None), IconStyle::OriginalWithDot);
    }
    #[test]
    fn icon_refresh_key_includes_style_even_when_view_is_unchanged() {
        let vm = TrayViewModel { icon: IconState::Green, tooltip: String::new(), header: String::new(), last_error: None, endpoint: String::new(), can_start: false, can_stop: true, can_restart: true };
        assert!(should_refresh_icon(None, &vm, IconStyle::Vortex));
        let key = Some(icon_key(&vm, IconStyle::Vortex));
        assert!(!should_refresh_icon(key, &vm, IconStyle::Vortex));
        assert!(should_refresh_icon(key, &vm, IconStyle::ColoredGlyph));
        assert!(should_refresh_icon(key, &vm, IconStyle::OriginalWithDot));
        let mut vm2 = vm.clone(); vm2.icon = IconState::Red;
        assert!(should_refresh_icon(key, &vm2, IconStyle::Vortex));
    }
}


