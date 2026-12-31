#![cfg_attr(not(test), windows_subsystem = "windows")]
use hex_relay_tray::app::run_tray_loop;
use hex_relay_tray::win::{ipc, runkey};
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex};

fn emit(message: &str) {
    use std::io::Write;
    let mut out = std::io::stdout();
    let _ = out.write_all(format!("{message}\n").as_bytes());
    let _ = out.flush();
}

fn default_runtime_dir() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(bin) = exe.parent() {
            if bin.file_name().and_then(|n| n.to_str()).map(|n| n.eq_ignore_ascii_case("bin")).unwrap_or(false) {
                if let Some(runtime) = bin.parent() { return runtime.to_path_buf(); }
            }
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")).join(".runtime")
}
fn mutex_name() -> String {
    let user: String = std::env::var("USERNAME").unwrap_or_else(|_| "user".into()).to_ascii_lowercase().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
    format!("Local\\HexRelayTray-{}", if user.is_empty() { "user".into() } else { user })
}
fn client(verb: &str) -> i32 {
    match ipc::send_command(&ipc::default_pipe_name(), verb, 3000) {
        Ok(reply) => { emit(reply.trim_end()); 0 }
        Err(e) => { emit(&format!("hex-relay tray unavailable: {}", e.kind())); 1 }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let first = args.first().map(|s| s.as_str());
    match first {
        Some("--self-test") => { emit("Hex Relay - Unofficial/custom app for OpenCode Hex Dictation for remote transcription - self-test ok"); return; }
        Some("--status") => { std::process::exit(client("status")); }
        Some("--start-relay") => { std::process::exit(client("start-relay")); }
        Some("--stop-relay") => { std::process::exit(client("stop-relay")); }
        Some("--restart-relay") => { std::process::exit(client("restart-relay")); }
        Some("--exit") => { std::process::exit(client("exit")); }
        Some("--show") => { std::process::exit(client("show")); }
        Some("--set-autostart") => {
            let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("hex-relay-tray.exe"));
            match runkey::ensure_autostart(&exe) { Ok(_) => { emit("autostart set"); return; } Err(_) => std::process::exit(1) }
        }
        Some("--clear-autostart") => { if runkey::clear_autostart().is_ok() { emit("autostart cleared"); return; } else { std::process::exit(1); } }
        _ => {}
    }

    let _instance = match ipc::InstanceMutex::acquire(&mutex_name()) {
        Some(m) => m,
        None => { let _ = ipc::send_command(&ipc::default_pipe_name(), "show", 1000); return; }
    };
    let settings_path = default_runtime_dir().join("tray-settings.json");
    let (cmd_tx, cmd_rx) = mpsc::channel::<String>();
    let status_shared = Arc::new(Mutex::new(ipc::status_line("unknown", "starting", None, "https://127.0.0.1:7443", None)));
    let status_for_pipe = status_shared.clone();
    let _pipe = ipc::PipeServer::start(ipc::default_pipe_name(), move |verb| {
        match verb {
            "status" | "show" => format!("{}\n", status_for_pipe.lock().map(|s| s.clone()).unwrap_or_else(|_| "status unavailable".into())),
            "start-relay" | "stop-relay" | "restart-relay" | "exit" => { let _ = cmd_tx.send(verb.to_string()); format!("ok {verb}\n") }
            _ => "error invalid-command\n".to_string(),
        }
    });
    run_tray_loop(settings_path, cmd_rx, status_shared);
}


