use std::io;
use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
use winreg::RegKey;

pub const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
pub const VALUE_NAME: &str = "HexRelayTray";

pub fn format_run_command(exe: &std::path::Path) -> String {
    format!("\"{}\"", exe.to_string_lossy())
}
pub fn ensure_autostart(exe: &std::path::Path) -> io::Result<()> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = hkcu.create_subkey(RUN_KEY)?;
    key.set_value(VALUE_NAME, &format_run_command(exe))
}
pub fn clear_autostart() -> io::Result<()> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu.open_subkey_with_flags(RUN_KEY, KEY_WRITE | KEY_READ)?;
    match key.delete_value(VALUE_NAME) { Ok(_) => Ok(()), Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()), Err(e) => Err(e) }
}
pub fn autostart_value() -> Option<String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu.open_subkey_with_flags(RUN_KEY, KEY_READ).ok()?;
    key.get_value::<String, _>(VALUE_NAME).ok()
}
pub fn startup_approved_disabled() -> bool {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok(key) = hkcu.open_subkey_with_flags(r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run", KEY_READ) else { return false; };
    match key.get_raw_value(VALUE_NAME) { Ok(v) if v.bytes.len() >= 4 => (u32::from_le_bytes([v.bytes[0], v.bytes[1], v.bytes[2], v.bytes[3]]) & 1) != 0, _ => false }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn formats_quoted_path_and_preserves_spaces() {
        let p = std::path::Path::new(r"C:\Users\Test User\hex-relay\.runtime\bin\hex-relay-tray.exe");
        assert_eq!(format_run_command(p), "\"C:\\Users\\Test User\\hex-relay\\.runtime\\bin\\hex-relay-tray.exe\"");
        assert_ne!(VALUE_NAME, "Hex");
    }
}
