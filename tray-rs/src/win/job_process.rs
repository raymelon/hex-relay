use std::ffi::{c_void, OsStr};
use std::fs::File;
use std::io::{self, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{FromRawHandle, RawHandle};
use std::path::Path;
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE, WAIT_OBJECT_0};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject, TerminateJobObject, JobObjectExtendedLimitInformation, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{CreateProcessW, GetExitCodeProcess, ResumeThread, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED, PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOW};

struct OwnedHandle(HANDLE);
impl Drop for OwnedHandle { fn drop(&mut self) { if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE { unsafe { CloseHandle(self.0); } } } }

fn wide(s: &OsStr) -> Vec<u16> { s.encode_wide().chain(std::iter::once(0)).collect() }
fn quote(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| c == ' ' || c == '\t' || c == '"') { return arg.to_string(); }
    let mut out = String::from("\""); let mut bs = 0;
    for c in arg.chars() { if c == '\\' { bs += 1; } else if c == '"' { for _ in 0..=bs { out.push('\\'); } out.push('"'); bs = 0; } else { for _ in 0..bs { out.push('\\'); } bs = 0; out.push(c); } }
    for _ in 0..(bs * 2) { out.push('\\'); } out.push('"'); out
}

fn make_pipe(child_reads: bool) -> io::Result<(OwnedHandle, OwnedHandle)> {
    let mut read: HANDLE = std::ptr::null_mut(); let mut write: HANDLE = std::ptr::null_mut();
    let sa = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: std::ptr::null_mut(), bInheritHandle: 1 };
    if unsafe { CreatePipe(&mut read, &mut write, &sa, 0) } == 0 { return Err(io::Error::last_os_error()); }
    let (r, w) = (OwnedHandle(read), OwnedHandle(write));
    let parent = if child_reads { w.0 } else { r.0 };
    if unsafe { SetHandleInformation(parent, HANDLE_FLAG_INHERIT, 0) } == 0 { return Err(io::Error::last_os_error()); }
    Ok(if child_reads { (w, r) } else { (r, w) })
}

pub struct JobChild {
    job: Option<OwnedHandle>, process: Option<OwnedHandle>, pub pid: u32,
    stdin: Option<File>, pub stdout: Option<File>, pub stderr: Option<File>,
}

impl JobChild {
    pub fn spawn(program: &Path, args: &[String], cwd: &Path) -> io::Result<Self> {
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() { return Err(io::Error::last_os_error()); }
        let job = OwnedHandle(job);
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if unsafe { SetInformationJobObject(job.0, JobObjectExtendedLimitInformation, &info as *const _ as *const c_void, std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32) } == 0 { return Err(io::Error::last_os_error()); }

        let (stdin_parent, stdin_child) = make_pipe(true)?;
        let (stdout_parent, stdout_child) = make_pipe(false)?;
        let (stderr_parent, stderr_child) = make_pipe(false)?;
        let mut cmdline = format!("\"{}\"", program.to_string_lossy().replace('"', "\\\""));
        for a in args { cmdline.push(' '); cmdline.push_str(&quote(a)); }
        let mut cmd_w = wide(OsStr::new(&cmdline));
        let prog_w = wide(program.as_os_str());
        let cwd_w = wide(cwd.as_os_str());
        let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = stdin_child.0; si.hStdOutput = stdout_child.0; si.hStdError = stderr_child.0;
        let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe { CreateProcessW(prog_w.as_ptr(), cmd_w.as_mut_ptr(), std::ptr::null(), std::ptr::null(), 1, CREATE_SUSPENDED | CREATE_NO_WINDOW, std::ptr::null(), cwd_w.as_ptr(), &si, &mut pi) };
        if ok == 0 { return Err(io::Error::last_os_error()); }
        drop(stdin_child); drop(stdout_child); drop(stderr_child);
        let process = OwnedHandle(pi.hProcess);
        let thread = OwnedHandle(pi.hThread);
        if unsafe { AssignProcessToJobObject(job.0, process.0) } == 0 {
            unsafe { TerminateJobObject(job.0, 1); }
            return Err(io::Error::last_os_error());
        }
        if unsafe { ResumeThread(thread.0) } == u32::MAX { unsafe { TerminateJobObject(job.0, 1); } return Err(io::Error::last_os_error()); }
        drop(thread);
        let stdin = unsafe { File::from_raw_handle(stdin_parent.0 as RawHandle) }; std::mem::forget(stdin_parent);
        let stdout = unsafe { File::from_raw_handle(stdout_parent.0 as RawHandle) }; std::mem::forget(stdout_parent);
        let stderr = unsafe { File::from_raw_handle(stderr_parent.0 as RawHandle) }; std::mem::forget(stderr_parent);
        Ok(Self { job: Some(job), process: Some(process), pid: pi.dwProcessId, stdin: Some(stdin), stdout: Some(stdout), stderr: Some(stderr) })
    }
    pub fn send_stdin(&mut self, data: &[u8]) -> io::Result<()> { if let Some(f) = self.stdin.as_mut() { f.write_all(data)?; f.flush() } else { Err(io::Error::new(io::ErrorKind::BrokenPipe, "stdin closed")) } }
    pub fn close_stdin(&mut self) { self.stdin.take(); }
    pub fn wait_timeout(&self, ms: u32) -> Option<u32> {
        let Some(proc) = &self.process else { return None; };
        let r = unsafe { WaitForSingleObject(proc.0, ms) };
        if r == WAIT_OBJECT_0 { let mut code = 0u32; unsafe { GetExitCodeProcess(proc.0, &mut code); } Some(code) } else { None }
    }
    pub fn terminate(&mut self, code: u32) {
        if let Some(job) = self.job.as_ref() { unsafe { TerminateJobObject(job.0, code); } }
        if let Some(proc) = self.process.as_ref() { unsafe { WaitForSingleObject(proc.0, 3000); } }
    }
}
impl Drop for JobChild {
    fn drop(&mut self) {
        self.stdin.take();
        if let Some(job) = self.job.take() { unsafe { TerminateJobObject(job.0, 1); WaitForSingleObject(self.process.as_ref().map(|p| p.0).unwrap_or(std::ptr::null_mut()), 2000); } drop(job); }
        self.process.take();
    }
}

pub fn close_handle_error() -> io::Error { io::Error::from_raw_os_error(unsafe { GetLastError() } as i32) }

#[cfg(test)]
pub fn dummy_command_for_tests(script_body: &str) -> Vec<String> {
    vec!["-e".to_string(), script_body.to_string()]
}



