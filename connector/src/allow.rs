//! Paths outside the folder that you've let this folder's commands read: the long tail the sandbox can't anticipate
//! (a tool that keeps its data in C:\ProgramData\SomeTool, say).
//!
//! Only you decide: Athena's model can ask (Athena then asks you), or you run `athena-connect allow <path>` here.
//! Read only, for this folder's sandbox only, remembered per folder (in athena-connect's config folder) and shown at
//! every start. `athena-connect disallow <path>` takes one back; `athena-connect allowed` lists them.
//!
//! Whoever approves, some paths are never opened: a drive's root, your user folder or anything above it, anything
//! above the project folder, and the places credentials are kept (~/.ssh, ~/.aws, ...). An approval can't open
//! everything by accident.

use std::path::{Component, Path, PathBuf};

/// Where credentials are kept in a user folder: never opened, whoever asks.
const SECRETS: &[&str] = &[".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".netrc", ".git-credentials", ".config/gcloud", ".config/gh", ".password-store", ".local/share/keyrings", "AppData/Roaming/Microsoft/Credentials", "AppData/Local/Microsoft/Credentials", "AppData/Roaming/Microsoft/Protect"];

/// A path that may be opened to `folder`'s commands, as it really is (resolved), or why not.
pub fn check(folder: &Path, path: &Path, home: Option<&Path>) -> Result<PathBuf, String> {
    let real = std::fs::canonicalize(path).map_err(|e| format!("{} can't be opened: {e}", path.display()))?;
    let real = plain(real);
    let named = real.components().filter(|c| matches!(c, Component::Normal(_))).count();
    if named == 0 {
        return Err(format!("{} is a whole drive; open the folder that's needed instead", real.display()));
    }
    let folder = plain(std::fs::canonicalize(folder).unwrap_or_else(|_| folder.to_path_buf()));
    if real.starts_with(&folder) {
        return Err(format!("{} is in the project folder already", real.display()));
    }
    if folder.starts_with(&real) {
        return Err(format!("{} contains the project folder (and everything around it); open the folder that's needed instead", real.display()));
    }
    if let Some(home) = home {
        let home = plain(std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf()));
        if home.starts_with(&real) {
            return Err(format!("{} is your user folder or contains it; open the folder that's needed instead", real.display()));
        }
        for secret in SECRETS {
            let place = secret.split('/').fold(home.clone(), |p, part| p.join(part));
            if real.starts_with(&place) || place.starts_with(&real) {
                return Err(format!("{} is where credentials are kept ({}), which is never opened to commands", real.display(), place.display()));
            }
        }
        // Another user's folder (/home/x, C:\Users\x).
        if let Some(users) = home.parent() {
            if real.starts_with(users) && !real.starts_with(&home) {
                return Err(format!("{} is another user's folder", real.display()));
            }
        }
    }
    Ok(real)
}

/// The paths `folder`'s commands may also read (what you've allowed), as stored.
pub fn load(folder: &Path) -> Vec<PathBuf> {
    let Some(file) = store(folder) else { return Vec::new() };
    let Ok(text) = std::fs::read_to_string(file) else { return Vec::new() };
    serde_json::from_str::<Vec<PathBuf>>(&text).unwrap_or_default()
}

/// Remember one more (checked first); returns it as stored.
pub fn add(folder: &Path, path: &Path) -> Result<PathBuf, String> {
    let real = check(folder, path, dirs::home_dir().as_deref())?;
    let mut all = load(folder);
    if !all.contains(&real) {
        all.push(real.clone());
        save(folder, &all)?;
    }
    Ok(real)
}

/// Forget one; returns whether it was there.
pub fn remove(folder: &Path, path: &Path) -> Result<Option<PathBuf>, String> {
    let mut all = load(folder);
    let real = std::fs::canonicalize(path).map(plain).unwrap_or_else(|_| path.to_path_buf());
    let before = all.len();
    all.retain(|p| p != &real && p != path);
    if all.len() == before {
        return Ok(None);
    }
    save(folder, &all)?;
    Ok(Some(real))
}

fn save(folder: &Path, all: &[PathBuf]) -> Result<(), String> {
    let file = store(folder).ok_or("there's no config folder to remember it in")?;
    std::fs::create_dir_all(file.parent().unwrap()).map_err(|e| e.to_string())?;
    std::fs::write(&file, serde_json::to_string_pretty(all).unwrap()).map_err(|e| format!("couldn't remember it: {e}"))
}

/// Where a folder's list is kept: athena-connect's config folder, one file per project folder.
fn store(folder: &Path) -> Option<PathBuf> {
    Some(dirs::config_dir()?.join("athena-connect").join("allowed").join(format!("{}.json", folder_key(folder))))
}

/// A project folder's own name for what athena-connect keeps for it (allowed paths, the dependency cache): the same
/// for every spelling of the folder.
pub fn folder_key(folder: &Path) -> String {
    let folder = plain(std::fs::canonicalize(folder).unwrap_or_else(|_| folder.to_path_buf()));
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in folder.to_string_lossy().to_lowercase().bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100_0000_01b3);
    }
    format!("{h:016x}")
}

/// Windows' long form (\\?\C:\...) as the ordinary one.
fn plain(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    match s.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        _ => p,
    }
}

#[cfg(test)]
mod tests {
    use super::check;

    #[test]
    fn opens_a_tool_folder_but_never_too_much_or_a_secret() {
        let base = tempfile::tempdir().unwrap();
        let home = base.path().join("home").join("sam");
        let folder = home.join("projects").join("app");
        let tool = base.path().join("opt").join("sometool");
        for d in [&folder, &tool, &home.join(".ssh"), &home.join("Documents"), &base.path().join("home").join("other")] {
            std::fs::create_dir_all(d).unwrap();
        }
        let h = Some(home.as_path());
        assert!(check(&folder, &tool, h).is_ok());
        assert!(check(&folder, &home.join("Documents"), h).is_ok(), "a folder of yours you chose to open");
        for (bad, why) in [
            (home.clone(), "contains"),
            (home.join("projects"), "contains the project"),
            (home.join(".ssh"), "credentials"),
            (base.path().join("home").join("other"), "another user's"),
            (folder.join("src"), "in the project"),
            (std::path::PathBuf::from("/"), "whole drive"),
        ] {
            std::fs::create_dir_all(&bad).ok();
            let e = check(&folder, &bad, h).unwrap_err();
            assert!(e.contains(why), "{}: {e}", bad.display());
        }
        assert!(check(&folder, &base.path().join("missing"), h).is_err());
    }
}
