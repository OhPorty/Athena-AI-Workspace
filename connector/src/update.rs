//! `athena-connect update`: the latest release in place of this program, checked against the release's SHA256SUMS
//! (as the install scripts do).
//!
//! A running program can't be overwritten on Windows, but it can be renamed: this one is moved aside (and removed the
//! next time athena-connect starts), and the new one takes its name. Terminals already running it keep the version
//! they started with until it's started again there.

use sha2::{Digest, Sha256};
use std::path::Path;

const REPO: &str = "OhPorty/athena-connect";

/// This computer's build, as the releases name it.
fn asset() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Some("athena-connect-windows-x86_64.exe"),
        ("linux", "x86_64") => Some("athena-connect-linux-x86_64"),
        ("linux", "aarch64") => Some("athena-connect-linux-aarch64"),
        _ => None,
    }
}

pub fn update() -> Result<(), String> {
    let asset = asset().ok_or_else(|| format!("there's no release for {} on {}; build it with cargo instead", std::env::consts::ARCH, std::env::consts::OS))?;
    let current = env!("CARGO_PKG_VERSION");
    let latest = latest_tag()?;
    if !newer(&latest, current) {
        println!("athena-connect {current} is the latest release.");
        return Ok(());
    }
    let base = format!("https://github.com/{REPO}/releases/download/{latest}");
    println!("Downloading athena-connect {latest}...");
    let program = fetch(&format!("{base}/{asset}"), 200 * 1024 * 1024)?;
    let sums = String::from_utf8_lossy(&fetch(&format!("{base}/SHA256SUMS"), 1024 * 1024)?).into_owned();
    let expected = sums.lines().find_map(|l| l.strip_suffix(&format!(" {asset}")).or_else(|| l.strip_suffix(&format!(" *{asset}")))).map(|h| h.trim().to_lowercase());
    let actual: String = Sha256::digest(&program).iter().map(|b| format!("{b:02x}")).collect();
    if expected.as_deref() != Some(actual.as_str()) {
        return Err(format!("the download doesn't match the release's checksum; athena-connect {current} is left as it was"));
    }
    let exe = std::env::current_exe().map_err(|e| format!("couldn't find athena-connect itself: {e}"))?;
    replace(&exe, &program)?;
    println!("Updated athena-connect {current} to {latest} ({}).", exe.display());
    println!("Terminals already running athena-connect keep {current} until you close it there and start it again.");
    if crate::setup::copy_is_stale() {
        println!("Run `athena-connect setup` again so the copy it keeps for the sandbox's setup is {latest} too.");
    }
    Ok(())
}

/// The latest release's tag (like v0.3.3).
fn latest_tag() -> Result<String, String> {
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");
    let mut res = ureq::get(&url).header("Accept", "application/vnd.github+json").call().map_err(|e| format!("couldn't ask GitHub for the latest release: {e}"))?;
    let v: serde_json::Value = res.body_mut().read_json().map_err(|e| format!("couldn't read the latest release: {e}"))?;
    v["tag_name"].as_str().map(str::to_string).ok_or_else(|| "GitHub didn't say which release is the latest".to_string())
}

fn fetch(url: &str, limit: u64) -> Result<Vec<u8>, String> {
    let res = ureq::get(url).call().map_err(|e| format!("couldn't download {url}: {e}"))?;
    res.into_body().with_config().limit(limit).read_to_vec().map_err(|e| format!("couldn't download {url}: {e}"))
}

/// Whether release `tag` (v0.3.3) is newer than version `current` (0.3.2).
fn newer(tag: &str, current: &str) -> bool {
    let parts = |v: &str| -> Vec<u64> { v.trim_start_matches('v').split(['.', '-']).map_while(|p| p.parse().ok()).collect() };
    parts(tag) > parts(current)
}

/// Put `program` where `exe` is: written next to it, the running one moved aside, the new one in its place.
fn replace(exe: &Path, program: &[u8]) -> Result<(), String> {
    let name = exe.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "athena-connect".into());
    let new = exe.with_file_name(format!("{name}.new"));
    std::fs::write(&new, program).map_err(|e| format!("couldn't write {}: {e}", new.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&new, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let old = exe.with_file_name(format!("{name}.old-{stamp}"));
    std::fs::rename(exe, &old).map_err(|e| {
        let _ = std::fs::remove_file(&new);
        format!("couldn't move the current athena-connect aside: {e}")
    })?;
    if let Err(e) = std::fs::rename(&new, exe) {
        let _ = std::fs::rename(&old, exe);
        let _ = std::fs::remove_file(&new);
        return Err(format!("couldn't put the new athena-connect in place: {e}"));
    }
    // On Linux it can go now; on Windows only once nothing runs it (see tidy).
    let _ = std::fs::remove_file(&old);
    Ok(())
}

/// Remove copies an update moved aside that nothing runs any more.
pub fn tidy() {
    let Ok(exe) = std::env::current_exe() else { return };
    let (Some(dir), Some(name)) = (exe.parent(), exe.file_name()) else { return };
    let prefix = format!("{}.old-", name.to_string_lossy());
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if e.file_name().to_string_lossy().starts_with(&prefix) {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{newer, replace};

    #[test]
    fn checksums_are_written_as_sha256sums_does() {
        use sha2::{Digest, Sha256};
        let hex: String = Sha256::digest(b"abc").iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn a_release_is_newer_only_by_its_numbers() {
        assert!(newer("v0.3.3", "0.3.2"));
        assert!(newer("v0.10.0", "0.9.9"));
        assert!(!newer("v0.3.3", "0.3.3"));
        assert!(!newer("v0.3.2", "0.3.3"));
    }

    #[test]
    fn the_new_program_takes_the_old_ones_place() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("athena-connect");
        std::fs::write(&exe, b"old").unwrap();
        replace(&exe, b"new").unwrap();
        assert_eq!(std::fs::read(&exe).unwrap(), b"new");
        let left: Vec<String> = std::fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(left, vec!["athena-connect".to_string()], "nothing else left behind on Linux");
    }
}
