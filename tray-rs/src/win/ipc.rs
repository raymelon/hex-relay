use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::windows::io::{FromRawHandle, RawHandle};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, LocalFree, ERROR_ALREADY_EXISTS, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
use windows_sys::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, FlushFileBuffers, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX};
use windows_sys::Win32::System::Pipes::{ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, WaitNamedPipeW, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_WAIT, PIPE_UNLIMITED_INSTANCES};
use windows_sys::Win32::System::Threading::CreateMutexW;

pub const COMMANDS: [&str; 6] = ["show", "status", "start-relay", "stop-relay", "restart-relay", "exit"];
pub fn parse_command(raw: &str) -> Option<&'static str> {
    let s = raw.trim();
    if s.len() > 64 { return None; }
    COMMANDS.iter().copied().find(|c| *c == s)
}
pub fn status_line(hex: &str, relay: &str, pid: Option<u32>, endpoint: &str, last_error: Option<&str>) -> String {
    let err = last_error.unwrap_or("-").replace(['\r', '\n'], " ");
    let err: String = err.chars().take(160).collect();
    format!("hex={} relay={} pid={} endpoint={} error={}", hex, relay, pid.map(|p| p.to_string()).unwrap_or_else(|| "-".into()), endpoint, err)
}
pub struct InstanceMutex(HANDLE);
impl InstanceMutex {
    pub fn acquire(name: &str) -> Option<Self> {
        let mut w: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let h = unsafe { CreateMutexW(std::ptr::null(), 1, w.as_mut_ptr()) };
        if h.is_null() { return None; }
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS { unsafe { CloseHandle(h); } None } else { Some(Self(h)) }
    }
}
impl Drop for InstanceMutex { fn drop(&mut self) { if !self.0.is_null() { unsafe { CloseHandle(self.0); } } } }
impl std::fmt::Debug for InstanceMutex { fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("InstanceMutex") } }
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fixed_verb_protocol_rejects_unknown_and_oversize() {
        assert_eq!(parse_command("status\n"), Some("status"));
        assert_eq!(parse_command(" show "), Some("show"));
        assert_eq!(parse_command("rm -rf"), None);
        assert_eq!(parse_command("start-relay"), Some("start-relay"));
        assert_eq!(parse_command(&"a".repeat(100)), None);
        let line = status_line("present", "running", Some(42), "https://127.0.0.1:7443", Some("bad\nline"));
        assert!(line.contains("pid=42") && !line.contains('\n') && !line.contains("Bearer"));
    }
    #[test]
    fn mutex_is_single_instance() {
        let name = format!("Local\\HexRelayTrayTest-{}", std::process::id());
        let first = InstanceMutex::acquire(&name).unwrap();
        assert!(InstanceMutex::acquire(&name).is_none());
        drop(first);
        assert!(InstanceMutex::acquire(&name).is_some());
    }
}



fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }

pub fn default_pipe_name() -> String {
    let user: String = std::env::var("USERNAME").unwrap_or_else(|_| "user".into()).to_ascii_lowercase().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
    format!("\\\\.\\pipe\\hex-relay-tray-{}", if user.is_empty() { "user".to_string() } else { user })
}

struct OwnedSecurityDescriptor(*mut core::ffi::c_void);
impl Drop for OwnedSecurityDescriptor { fn drop(&mut self) { if !self.0.is_null() { unsafe { LocalFree(self.0); } } } }

pub fn current_user_sid_string() -> std::io::Result<String> {
    let mut token: HANDLE = std::ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 { return Err(std::io::Error::last_os_error()); }
    let result = (|| {
        let mut needed = 0u32;
        unsafe { GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed); }
        if needed == 0 { return Err(std::io::Error::last_os_error()); }
        let mut buf = vec![0u8; needed as usize];
        if unsafe { GetTokenInformation(token, TokenUser, buf.as_mut_ptr() as *mut core::ffi::c_void, needed, &mut needed) } == 0 { return Err(std::io::Error::last_os_error()); }
        let user = unsafe { &*(buf.as_ptr() as *const TOKEN_USER) };
        let mut sid_ptr: *mut u16 = std::ptr::null_mut();
        if unsafe { ConvertSidToStringSidW(user.User.Sid, &mut sid_ptr) } == 0 { return Err(std::io::Error::last_os_error()); }
        let mut len = 0usize; while unsafe { *sid_ptr.add(len) } != 0 { len += 1; }
        let sid = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(sid_ptr, len) });
        unsafe { LocalFree(sid_ptr as *mut core::ffi::c_void); }
        Ok(sid)
    })();
    unsafe { CloseHandle(token); }
    result
}

pub fn pipe_sddl_for_sid(sid: &str) -> String { format!("O:{sid}D:P(A;;GA;;;{sid})") }

fn build_pipe_security() -> std::io::Result<(SECURITY_ATTRIBUTES, OwnedSecurityDescriptor)> {
    let sid = current_user_sid_string()?;
    let sddl = pipe_sddl_for_sid(&sid);
    let w = wide(&sddl);
    let mut sd: *mut core::ffi::c_void = std::ptr::null_mut();
    if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(w.as_ptr(), SDDL_REVISION_1, &mut sd, std::ptr::null_mut()) } == 0 { return Err(std::io::Error::last_os_error()); }
    let owned = OwnedSecurityDescriptor(sd);
    let sa = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: sd, bInheritHandle: 0 };
    Ok((sa, owned))
}

fn create_pipe_instance(name_w: &[u16], sa: *const SECURITY_ATTRIBUTES) -> std::io::Result<HANDLE> {
    let h = unsafe { CreateNamedPipeW(name_w.as_ptr(), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT, PIPE_UNLIMITED_INSTANCES, 4096, 4096, 0, sa) };
    if h == INVALID_HANDLE_VALUE || h.is_null() { Err(std::io::Error::last_os_error()) } else { Ok(h) }
}

pub struct PipeServer { pub join: JoinHandle<()> }
impl PipeServer {
    pub fn start<F>(name: String, handler: F) -> std::io::Result<Self>
    where F: Fn(&str) -> String + Send + Sync + 'static {
        let handler = Arc::new(handler);
        // Create first instance synchronously so startup errors are reported.
        let w = wide(&name);
        let (sa, _sd_guard) = build_pipe_security()?;
        let first = create_pipe_instance(&w, &sa)? as usize;
        let join = thread::spawn(move || {
            let mut handle = first as HANDLE;
            loop {
                let connected = unsafe { ConnectNamedPipe(handle, std::ptr::null_mut()) };
                if connected == 0 {
                    let err = unsafe { GetLastError() };
                    if err != ERROR_PIPE_CONNECTED { unsafe { CloseHandle(handle); } continue_after_error(&name, &handler); continue; }
                }
                let mut file = unsafe { File::from_raw_handle(handle as RawHandle) };
                let mut buf = [0u8; 257];
                let n = file.read(&mut buf).unwrap_or(0);
                let raw = String::from_utf8_lossy(&buf[..n.min(256)]).to_string();
                let verb = parse_command(&raw).unwrap_or("invalid");
                let response = match verb { "invalid" => "error invalid-command\n".to_string(), v => handler(v) };
                let _ = file.write_all(response.as_bytes()); let _ = file.flush(); let _ = unsafe { FlushFileBuffers(handle) };
                let raw_handle = handle;
                let _ = unsafe { DisconnectNamedPipe(raw_handle) };
                std::mem::forget(file);
                handle = raw_handle;
            }
        });
        Ok(Self { join })
    }
}

fn continue_after_error<F: Fn(&str) -> String>(_name: &str, _handler: &Arc<F>) {}

pub fn send_command(name: &str, verb: &str, timeout_ms: u32) -> std::io::Result<String> {
    if parse_command(verb).is_none() { return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid command")); }
    let w = wide(name);
    let deadline = std::time::Instant::now() + Duration::from_millis(timeout_ms as u64);
    loop {
        let h = unsafe { CreateFileW(w.as_ptr(), 0xC0000000, 0, std::ptr::null(), 3, 0, std::ptr::null_mut()) };
        if h != INVALID_HANDLE_VALUE && !h.is_null() {
            let mut file = unsafe { File::from_raw_handle(h as RawHandle) };
            file.write_all(format!("{verb}\n").as_bytes())?; file.flush()?;
            let mut out = String::new(); let mut reader = BufReader::new(file); let n = reader.read_line(&mut out)?; if n == 0 { return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "empty pipe response")); }
            return Ok(out);
        }
        let err = unsafe { GetLastError() };
        if std::time::Instant::now() >= deadline { return Err(std::io::Error::last_os_error()); }
        if err == ERROR_PIPE_BUSY { unsafe { WaitNamedPipeW(w.as_ptr(), 200); } } else { let _ = err; thread::sleep(Duration::from_millis(50)); }
    }
}

pub fn status_response(hex: &str, relay: &str, pid: Option<u32>, endpoint: &str, last_error: Option<&str>) -> String {
    format!("{}\n", status_line(hex, relay, pid, endpoint, last_error))
}

#[cfg(test)]
mod pipe_tests {
    use super::*;
    #[test]
    fn named_pipe_round_trip_and_invalid_rejected() {
        let name = format!("\\\\.\\pipe\\hex-relay-ipc-test-{}", std::process::id());
        let server = PipeServer::start(name.clone(), |v| format!("ok {v}\n")).unwrap();
        let reply = send_command(&name, "status", 2000).unwrap();
        assert_eq!(reply, "ok status\n");
        let bad = send_command(&name, "rm -rf", 2000);
        assert!(bad.is_err());
        drop(server); // thread remains blocked on accept; process exit cleans it up
    }
}



#[cfg(test)]
mod acl_tests {
    use super::*;
    #[test]
    fn sddl_is_owner_current_user_only_and_actual_sid_resolves() {
        let sid = current_user_sid_string().expect("current user SID");
        assert!(sid.starts_with("S-1-"), "unexpected SID format");
        let sddl = pipe_sddl_for_sid(&sid);
        assert_eq!(sddl, format!("O:{sid}D:P(A;;GA;;;{sid})"));
        assert!(!sddl.contains("WD") && !sddl.contains("BU") && !sddl.contains("BA") && !sddl.contains("SY"));
        let (_sa, _guard) = build_pipe_security().expect("explicit pipe security descriptor");
    }
}


