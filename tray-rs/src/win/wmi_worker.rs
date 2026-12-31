use crate::process_match::{evaluate_snapshot, match_process, ProcessCandidate, RawHexStatus};
use serde::Deserialize;
use std::path::Path;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread::JoinHandle;
use std::time::Duration;

#[derive(Debug, Deserialize)]
struct Win32ProcessRow {
    #[serde(rename = "ProcessId")] process_id: u32,
    #[serde(rename = "ExecutablePath")] executable_path: Option<String>,
    #[serde(rename = "CommandLine")] command_line: Option<String>,
    #[serde(rename = "SessionId")] session_id: Option<u32>,
}

pub fn query_hex_processes(versions_root: &Path, current_session: Option<u32>) -> RawHexStatus {
    let con = match wmi::WMIConnection::new() { Ok(c) => c, Err(_) => return RawHexStatus::Unknown };
    let rows: Vec<Win32ProcessRow> = match con.raw_query("SELECT ProcessId, ExecutablePath, CommandLine, SessionId FROM Win32_Process WHERE Name = 'hex.exe'") { Ok(r) => r, Err(_) => return RawHexStatus::Unknown };
    let statuses: Vec<_> = rows.into_iter().map(|r| match_process(&ProcessCandidate { pid: r.process_id, session_id: r.session_id, executable_path: r.executable_path, command_line: r.command_line, owner_matches: Some(true) }, versions_root, current_session)).collect();
    evaluate_snapshot(&statuses)
}

pub struct WmiPoller { rx: Receiver<RawHexStatus>, stop: Sender<()>, join: Option<JoinHandle<()>> }
impl WmiPoller {
    pub fn start(versions_root: std::path::PathBuf, current_session: Option<u32>, interval: Duration) -> Self {
        let (tx, rx) = mpsc::channel(); let (stop_tx, stop_rx) = mpsc::channel();
        let join = std::thread::spawn(move || {
            loop {
                let status = query_hex_processes(&versions_root, current_session);
                if tx.send(status).is_err() { break; }
                match stop_rx.recv_timeout(interval) { Ok(_) | Err(RecvTimeoutError::Disconnected) => break, Err(RecvTimeoutError::Timeout) => {} }
            }
        });
        Self { rx, stop: stop_tx, join: Some(join) }
    }
    pub fn try_recv(&self) -> Option<RawHexStatus> { self.rx.try_recv().ok() }
    pub fn stop(mut self) { let _ = self.stop.send(()); if let Some(j) = self.join.take() { let _ = j.join(); } }
}
impl Drop for WmiPoller { fn drop(&mut self) { let _ = self.stop.send(()); } }
