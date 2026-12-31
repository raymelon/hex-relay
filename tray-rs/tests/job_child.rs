use hex_relay_tray::win::job_process::JobChild;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn node_exe() -> PathBuf {
    let out = std::process::Command::new("where.exe").arg("node").output().expect("where node");
    let text = String::from_utf8_lossy(&out.stdout);
    PathBuf::from(text.lines().next().expect("node path").trim())
}
fn temp_script(name: &str, body: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("hex-relay-job-test-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d); std::fs::create_dir_all(&d).unwrap();
    let p = d.join("dummy.js"); std::fs::write(&p, body).unwrap(); p
}
fn spawn_script(p: &PathBuf) -> JobChild { JobChild::spawn(&node_exe(), &[p.to_string_lossy().to_string()], p.parent().unwrap()).expect("spawn job child") }

#[test]
fn stdin_shutdown_line_and_eof_exit_zero() {
    let script = "process.stdin.setEncoding('utf8');process.stdin.on('data',d=>{if(d.includes('shutdown'))process.exit(0)});process.stdin.on('end',()=>process.exit(0));process.stdout.write('ready\\n');setInterval(()=>{},1000);";
    let p = temp_script("stdin", script);
    let mut c = spawn_script(&p);
    let mut out = c.stdout.take().unwrap(); let mut buf = [0u8; 16]; let n = out.read(&mut buf).unwrap(); assert_eq!(&buf[..n], b"ready\n");
    c.send_stdin(b"shutdown\n").unwrap();
    assert_eq!(c.wait_timeout(3000), Some(0));
    let mut c2 = spawn_script(&p); c2.close_stdin(); assert_eq!(c2.wait_timeout(3000), Some(0));
}

#[test]
fn hung_child_is_terminated_after_wait_timeout() {
    let p = temp_script("hang", "setInterval(()=>{},1000);");
    let mut c = spawn_script(&p);
    std::thread::sleep(Duration::from_millis(150));
    assert_eq!(c.wait_timeout(100), None);
    c.close_stdin();
    assert_eq!(c.wait_timeout(100), None);
    c.terminate(7);
    assert_eq!(c.wait_timeout(3000), Some(7));
}

#[test]
fn dropping_job_kills_running_child() {
    let p = temp_script("jobkill", "setInterval(()=>{},1000);");
    let c = spawn_script(&p); let pid = c.pid;
    std::thread::sleep(Duration::from_millis(150));
    drop(c);
    let start = Instant::now();
    loop {
        let out = std::process::Command::new("tasklist.exe").args(["/FI", &format!("PID eq {pid}"), "/NH"]).output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        if !text.contains(&pid.to_string()) { break; }
        assert!(start.elapsed() < Duration::from_secs(5), "child still alive after Job drop");
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn large_stdout_and_stderr_drain_without_deadlock() {
    let script = "process.stdout.write('o'.repeat(300000));process.stderr.write('e'.repeat(300000));process.stdin.once('data',()=>process.exit(0));setInterval(()=>{},1000);";
    let p = temp_script("drain", script);
    let mut c = spawn_script(&p);
    let mut so = c.stdout.take().unwrap(); let mut se = c.stderr.take().unwrap();
    let t1 = std::thread::spawn(move || { let mut v = Vec::new(); so.read_to_end(&mut v).unwrap(); v.len() });
    let t2 = std::thread::spawn(move || { let mut v = Vec::new(); se.read_to_end(&mut v).unwrap(); v.len() });
    std::thread::sleep(Duration::from_millis(250));
    c.send_stdin(b"shutdown\n").unwrap(); c.close_stdin();
    assert_eq!(c.wait_timeout(3000), Some(0));
    assert_eq!(t1.join().unwrap(), 300000); assert_eq!(t2.join().unwrap(), 300000);
    let _ = std::io::stdout().flush();
}

