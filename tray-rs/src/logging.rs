use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub struct LogWriter { path: PathBuf, max_bytes: u64, keep: usize, max_line: usize, file: Option<File>, size: u64 }
impl LogWriter {
    pub fn new(path: &Path, max_bytes: u64, keep: usize, max_line: usize) -> std::io::Result<Self> {
        if let Some(parent) = path.parent() { fs::create_dir_all(parent)?; }
        let file = OpenOptions::new().create(true).append(true).open(path)?;
        let size = file.metadata()?.len();
        Ok(Self { path: path.to_path_buf(), max_bytes, keep, max_line, file: Some(file), size })
    }
    fn rotate(&mut self) -> std::io::Result<()> {
        self.file.take();
        for i in (1..=self.keep).rev() {
            let src = if i == 1 { self.path.clone() } else { backup_path(&self.path, i - 1) };
            let dst = backup_path(&self.path, i);
            if src.exists() {
                if dst.exists() { let _ = fs::remove_file(&dst); }
                fs::rename(&src, &dst)?;
            }
        }
        self.file = Some(OpenOptions::new().create(true).append(true).open(&self.path)?);
        self.size = 0;
        Ok(())
    }
    pub fn write_line(&mut self, message: &str) -> std::io::Result<()> {
        let clean: String = message.chars().map(|c| if c == '\r' || c == '\n' { ' ' } else { c }).collect();
        let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let prefix = format!("[{ts}] ");
        let budget = self.max_line.saturating_sub(prefix.len()).max(1);
        let mut body: String = clean.chars().take(budget).collect();
        body.push('\n');
        let line = format!("{prefix}{body}");
        let bytes = line.as_bytes();
        if self.size > 0 && self.size + bytes.len() as u64 > self.max_bytes { self.rotate()?; }
        if let Some(file) = self.file.as_mut() { file.write_all(bytes)?; file.flush()?; }
        self.size += bytes.len() as u64;
        Ok(())
    }
}
fn backup_path(path: &Path, n: usize) -> PathBuf {
    let mut s = path.as_os_str().to_os_string();
    s.push(format!(".{n}"));
    PathBuf::from(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn dir(name: &str) -> PathBuf { let d = std::env::temp_dir().join(format!("hex-relay-log-{name}-{}", std::process::id())); let _ = fs::remove_dir_all(&d); fs::create_dir_all(&d).unwrap(); d }
    #[test]
    fn rotates_bounded_and_keeps_three() {
        let d = dir("rot"); let p = d.join("tray.log");
        let mut w = LogWriter::new(&p, 90, 3, 80).unwrap();
        for i in 0..40 { w.write_line(&format!("event {i}")).unwrap(); }
        assert!(p.exists());
        for n in 1..=3 { assert!(backup_path(&p, n).exists()); }
        assert!(!backup_path(&p, 4).exists());
        for path in [p.clone(), backup_path(&p,1), backup_path(&p,2), backup_path(&p,3)] { assert!(fs::metadata(path).unwrap().len() <= 90); }
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn caps_lines_and_strips_newlines_without_secret_sentinel() {
        let d = dir("cap"); let p = d.join("tray.log");
        let mut w = LogWriter::new(&p, 1000, 3, 32).unwrap();
        w.write_line(&format!("line1\nline2 {}", "x".repeat(100))).unwrap();
        let text = fs::read_to_string(&p).unwrap();
        assert_eq!(text.lines().count(), 1);
        assert!(text.len() <= 34);
        assert!(!text.contains('\r'));
        fs::remove_dir_all(d).unwrap();
    }
}

