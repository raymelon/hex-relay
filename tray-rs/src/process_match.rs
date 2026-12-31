use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessCandidate {
    pub pid: u32,
    pub session_id: Option<u32>,
    pub executable_path: Option<String>,
    pub command_line: Option<String>,
    pub owner_matches: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MatchStatus { Match(u32), NoMatch, Uninspectable }

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RawHexStatus { Present { pid_count: usize }, Absent, Unknown }

pub fn tokenize_windows_command_line(cmd: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut has_token = false;
    let mut chars = cmd.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '\\' {
                let mut slashes = 1;
                while chars.peek() == Some(&'\\') { chars.next(); slashes += 1; }
                if chars.peek() == Some(&'"') {
                    for _ in 0..(slashes / 2) { cur.push('\\'); }
                    if slashes % 2 == 1 { cur.push('"'); chars.next(); } else { in_quotes = false; }
                } else { for _ in 0..slashes { cur.push('\\'); } }
            } else if c == '"' { in_quotes = false; }
            else { cur.push(c); }
        } else if c == '"' { in_quotes = true; has_token = true; }
        else if c == '\\' {
            let mut slashes = 1;
            while chars.peek() == Some(&'\\') { chars.next(); slashes += 1; }
            if chars.peek() == Some(&'"') {
                for _ in 0..(slashes / 2) { cur.push('\\'); }
                if slashes % 2 == 1 { cur.push('"'); chars.next(); } else { in_quotes = true; chars.next(); }
            } else { for _ in 0..slashes { cur.push('\\'); } }
        } else if c.is_whitespace() {
            if has_token { args.push(std::mem::take(&mut cur)); has_token = false; }
        } else { cur.push(c); has_token = true; }
    }
    if has_token { args.push(cur); }
    args
}

fn normalize(path: &str) -> String { path.replace('/', "\\").trim_end_matches('\\').to_ascii_lowercase() }

fn valid_version_dir(name: &str) -> bool {
    let parts: Vec<&str> = name.split('.').collect();
    parts.len() >= 2 && parts.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
}

pub fn match_process(candidate: &ProcessCandidate, versions_root: &Path, current_session: Option<u32>) -> MatchStatus {
    if candidate.owner_matches == Some(false) { return MatchStatus::NoMatch; }
    if let (Some(a), Some(b)) = (candidate.session_id, current_session) { if a != b { return MatchStatus::NoMatch; } }
    let (Some(exe), Some(cmd)) = (candidate.executable_path.as_deref(), candidate.command_line.as_deref()) else {
        return MatchStatus::Uninspectable;
    };
    if exe.trim().is_empty() || cmd.trim().is_empty() || candidate.owner_matches.is_none() && candidate.session_id.is_none() {
        return MatchStatus::Uninspectable;
    }
    let argv = tokenize_windows_command_line(cmd);
    if argv.len() < 2 || argv.len() > 3 { return MatchStatus::NoMatch; }
    if normalize(&argv[0]) != normalize(exe) { return MatchStatus::NoMatch; }
    let rest = &argv[1..];
    let args_ok = rest == ["app"] || rest == ["app", "--hidden"] || rest == ["--hidden", "app"];
    if !args_ok { return MatchStatus::NoMatch; }
    let root = normalize(&versions_root.to_string_lossy());
    let exe_norm = normalize(exe);
    let prefix = format!("{}\\", root);
    let Some(rel) = exe_norm.strip_prefix(&prefix) else { return MatchStatus::NoMatch; };
    let comps: Vec<&str> = rel.split('\\').collect();
    if comps.len() != 2 || comps[1] != "hex.exe" || !valid_version_dir(comps[0]) { return MatchStatus::NoMatch; }
    MatchStatus::Match(candidate.pid)
}

pub fn evaluate_snapshot(statuses: &[MatchStatus]) -> RawHexStatus {
    let mut pids = Vec::new();
    let mut unknown = false;
    for s in statuses {
        match s { MatchStatus::Match(pid) => pids.push(*pid), MatchStatus::Uninspectable => unknown = true, MatchStatus::NoMatch => {} }
    }
    if !pids.is_empty() { RawHexStatus::Present { pid_count: pids.len() } }
    else if unknown { RawHexStatus::Unknown }
    else { RawHexStatus::Absent }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    fn root() -> PathBuf { PathBuf::from(r"C:\Users\example\AppData\Roaming\hex\versions") }
    fn cand(pid: u32, exe: &str, cmd: &str) -> ProcessCandidate { ProcessCandidate { pid, session_id: Some(1), executable_path: Some(exe.into()), command_line: Some(cmd.into()), owner_matches: Some(true) } }
    const EXE: &str = r"C:\Users\example\AppData\Roaming\hex\versions\3.9.1\hex.exe";
    #[test]
    fn accepts_app_and_hidden_and_new_version() {
        assert_eq!(match_process(&cand(7, EXE, &format!("\"{EXE}\" app")), &root(), Some(1)), MatchStatus::Match(7));
        assert_eq!(match_process(&cand(7, EXE, &format!("\"{EXE}\" app --hidden")), &root(), Some(1)), MatchStatus::Match(7));
        let exe2 = EXE.replace("3.9.1", "3.10.0");
        assert_eq!(match_process(&cand(8, &exe2, &format!("{exe2} app")), &root(), Some(1)), MatchStatus::Match(8));
    }
    #[test]
    fn rejects_helpers_wrong_paths_extra_args_and_substrings() {
        let bad = [
            (r"C:\Users\example\AppData\Roaming\hex\versions\3.9.1\hex-helper.exe", "app"),
            (r"C:\Users\example\AppData\Roaming\hex\versions\3.9.1\updater.exe", "app"),
            (r"C:\Other\hex\versions\3.9.1\hex.exe", "app"),
            (EXE, "app --hidden --type=x"),
            (EXE, "app update"),
            (EXE, "helper app"),
            (r"C:\Users\example\AppData\Roaming\hex\versions\3.9.1\nested\hex.exe", "app"),
        ];
        for (exe, args) in bad { assert_eq!(match_process(&cand(1, exe, &format!("\"{exe}\" {args}")), &root(), Some(1)), MatchStatus::NoMatch, "{exe} {args}"); }
        let mut fake = cand(2, EXE, &format!("cmd /c \"{EXE}\" app"));
        fake.executable_path = Some(r"C:\Windows\System32\cmd.exe".into());
        assert_eq!(match_process(&fake, &root(), Some(1)), MatchStatus::NoMatch);
    }
    #[test]
    fn uninspectable_is_unknown_not_absent() {
        let mut c = cand(3, EXE, "");
        c.command_line = None;
        let snap = evaluate_snapshot(&[match_process(&c, &root(), Some(1))]);
        assert_eq!(snap, RawHexStatus::Unknown);
        assert_eq!(evaluate_snapshot(&[MatchStatus::NoMatch]), RawHexStatus::Absent);
        let mut other = cand(4, EXE, &format!("\"{EXE}\" app")); other.session_id = Some(2);
        assert_eq!(match_process(&other, &root(), Some(1)), MatchStatus::NoMatch);
    }
}
