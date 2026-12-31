use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IconStyle {
    Vortex,
    ColoredGlyph,
    OriginalWithDot,
}

impl Default for IconStyle {
    fn default() -> Self { Self::Vortex }
}

pub const PREFERENCES_VERSION: u8 = 1;

impl IconStyle {
    pub const ALL: [IconStyle; 3] = [IconStyle::Vortex, IconStyle::ColoredGlyph, IconStyle::OriginalWithDot];
    pub fn name(self) -> &'static str {
        match self { IconStyle::Vortex => "Vortex", IconStyle::ColoredGlyph => "A - Colored glyph", IconStyle::OriginalWithDot => "B - Original glyph + status dot" }
    }
    pub fn short_name(self) -> &'static str {
        match self { IconStyle::Vortex => "Vortex", IconStyle::ColoredGlyph => "A", IconStyle::OriginalWithDot => "B" }
    }
    pub fn description(self) -> &'static str {
        match self { IconStyle::Vortex => "Silver Vortex swirl with a status-colored dot.", IconStyle::ColoredGlyph => "Whole Hex glyph tinted with the status color.", IconStyle::OriginalWithDot => "Original Hex glyph kept; a small status dot shows the state." }
    }
    pub fn next(self) -> Self { match self { IconStyle::Vortex => IconStyle::ColoredGlyph, IconStyle::ColoredGlyph => IconStyle::OriginalWithDot, IconStyle::OriginalWithDot => IconStyle::Vortex } }
    pub fn previous(self) -> Self { match self { IconStyle::Vortex => IconStyle::OriginalWithDot, IconStyle::ColoredGlyph => IconStyle::Vortex, IconStyle::OriginalWithDot => IconStyle::ColoredGlyph } }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrayPreferences {
    #[serde(default)]
    pub icon_style: IconStyle,
    #[serde(default)]
    pub preferences_version: u8,
}

impl TrayPreferences {
    pub fn new(icon_style: IconStyle) -> Self { Self { icon_style, preferences_version: PREFERENCES_VERSION } }
}

impl Default for TrayPreferences {
    fn default() -> Self { Self::new(IconStyle::default()) }
}

pub struct LoadResult {
    pub preferences: TrayPreferences,
    pub warning: Option<String>,
}

pub fn load_preferences(path: &Path) -> LoadResult {
    match fs::read_to_string(path) {
        Ok(text) => match serde_json::from_str::<TrayPreferences>(&text) {
            Ok(mut preferences) => {
                // Version 0 files predate Vortex. A/B were the only old choices, so migrate
                // them once to the new default; later explicit A/B saves carry version 1.
                if preferences.preferences_version < PREFERENCES_VERSION {
                    preferences.icon_style = IconStyle::Vortex;
                    preferences.preferences_version = PREFERENCES_VERSION;
                }
                LoadResult { preferences, warning: None }
            },
            Err(_) => LoadResult { preferences: TrayPreferences::default(), warning: Some("Tray preferences invalid; using default Vortex icon style".into()) },
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => LoadResult { preferences: TrayPreferences::default(), warning: None },
        Err(_) => LoadResult { preferences: TrayPreferences::default(), warning: Some("Tray preferences unreadable; using default Vortex icon style".into()) },
    }
}

#[cfg(windows)]
fn replace_file(temp: &Path, dest: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH};
    let mut tw: Vec<u16> = temp.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let mut dw: Vec<u16> = dest.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    if unsafe { MoveFileExW(tw.as_mut_ptr(), dw.as_mut_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) } == 0 {
        Err(io::Error::last_os_error())
    } else { Ok(()) }
}

#[cfg(not(windows))]
fn replace_file(temp: &Path, dest: &Path) -> io::Result<()> { fs::rename(temp, dest) }

pub fn save_preferences(path: &Path, preferences: &TrayPreferences) -> io::Result<()> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    if !parent.as_os_str().is_empty() { fs::create_dir_all(parent)?; }
    let mut text = serde_json::to_string_pretty(preferences).map_err(io::Error::other)?;
    text.push('\n');
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("tray-preferences.json");
    let temp: PathBuf = parent.join(format!(".{file_name}.tmp.{}.{}", std::process::id(), stamp));
    let write_result = (|| -> io::Result<()> {
        use std::io::Write;
        let mut file = fs::File::create(&temp)?;
        file.write_all(text.as_bytes())?;
        file.flush()?;
        file.sync_all()?;
        replace_file(&temp, path)
    })();
    if write_result.is_err() { let _ = fs::remove_file(&temp); }
    write_result
}

#[cfg(test)]
mod tests {
    use super::*;
    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hex-relay-prefs-{name}-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&dir).unwrap(); dir
    }
    #[test]
    fn defaults_names_serde_and_unknown_fallback() {
        assert_eq!(IconStyle::default(), IconStyle::Vortex);
        assert_eq!(IconStyle::ALL.map(|s| s.short_name()), ["Vortex", "A", "B"]);
        assert_eq!(IconStyle::ALL[0].name(), "Vortex");
        assert!(IconStyle::ALL[1].name().starts_with("A - "));
        assert!(IconStyle::ALL[2].name().contains("status dot"));
        assert_eq!(IconStyle::Vortex.next(), IconStyle::ColoredGlyph);
        assert_eq!(IconStyle::ColoredGlyph.next(), IconStyle::OriginalWithDot);
        assert_eq!(IconStyle::OriginalWithDot.next(), IconStyle::Vortex);
        assert_eq!(IconStyle::Vortex.previous(), IconStyle::OriginalWithDot);
        assert_eq!(IconStyle::ColoredGlyph.previous(), IconStyle::Vortex);
        assert_eq!(IconStyle::OriginalWithDot.previous(), IconStyle::ColoredGlyph);
        assert!(serde_json::to_string(&TrayPreferences::new(IconStyle::OriginalWithDot)).unwrap().contains("original_with_dot"));
        assert_eq!(serde_json::to_string(&IconStyle::Vortex).unwrap(), "\"vortex\"");
        let parsed: TrayPreferences = serde_json::from_str(r#"{"icon_style":"colored_glyph","preferences_version":1}"#).unwrap();
        assert_eq!(parsed.icon_style, IconStyle::ColoredGlyph);
        let d = temp_dir("load"); let p = d.join("tray-preferences.json");
        let missing = load_preferences(&p); assert_eq!(missing.preferences.icon_style, IconStyle::Vortex); assert!(missing.warning.is_none());
        fs::write(&p, "{bad").unwrap(); let bad = load_preferences(&p); assert_eq!(bad.preferences.icon_style, IconStyle::Vortex); assert!(bad.warning.is_some());
        fs::write(&p, r#"{"icon_style":"future_unknown"}"#).unwrap(); assert_eq!(load_preferences(&p).preferences.icon_style, IconStyle::Vortex);
        // Old preference files are migrated once to Vortex.
        fs::write(&p, r#"{"icon_style":"original_with_dot"}"#).unwrap(); let old = load_preferences(&p); assert_eq!(old.preferences.icon_style, IconStyle::Vortex); assert_eq!(old.preferences.preferences_version, PREFERENCES_VERSION);
        // Explicit legacy choices saved by the new version remain intact.
        fs::write(&p, r#"{"icon_style":"original_with_dot","preferences_version":1}"#).unwrap(); assert_eq!(load_preferences(&p).preferences.icon_style, IconStyle::OriginalWithDot);
        fs::write(&p, r#"{"icon_style":"colored_glyph","preferences_version":1}"#).unwrap(); assert_eq!(load_preferences(&p).preferences.icon_style, IconStyle::ColoredGlyph);
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn atomic_save_roundtrip_and_replace() {
        let d = temp_dir("save"); let p = d.join("tray-preferences.json");
        save_preferences(&p, &TrayPreferences::new(IconStyle::OriginalWithDot)).unwrap();
        assert_eq!(load_preferences(&p).preferences.icon_style, IconStyle::OriginalWithDot);
        save_preferences(&p, &TrayPreferences::new(IconStyle::ColoredGlyph)).unwrap();
        assert_eq!(load_preferences(&p).preferences.icon_style, IconStyle::ColoredGlyph);
        let text = fs::read_to_string(&p).unwrap();
        assert!(text.contains("colored_glyph") && text.contains("preferences_version") && !text.contains("rgba") && !text.contains("status"));
        let leftovers: Vec<_> = fs::read_dir(&d).unwrap().filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().contains(".tmp.")).collect();
        assert!(leftovers.is_empty());
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn failed_save_does_not_corrupt_existing_preferences() {
        use std::fs::OpenOptions;
        use std::os::windows::fs::OpenOptionsExt;
        let d = temp_dir("fail"); let p = d.join("tray-preferences.json");
        save_preferences(&p, &TrayPreferences::new(IconStyle::OriginalWithDot)).unwrap();
        // Hold the destination open without sharing so the atomic replace fails.
        let locked = OpenOptions::new().read(true).share_mode(0).open(&p).unwrap();
        assert!(save_preferences(&p, &TrayPreferences::new(IconStyle::ColoredGlyph)).is_err());
        drop(locked);
        assert_eq!(load_preferences(&p).preferences.icon_style, IconStyle::OriginalWithDot);
        let leftovers: Vec<_> = fs::read_dir(&d).unwrap().filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().contains(".tmp.")).collect();
        assert!(leftovers.is_empty(), "failed save cleans up temporary file");
        fs::remove_dir_all(d).unwrap();
    }
}

