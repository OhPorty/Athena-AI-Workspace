//! Installing a toolchain a command needs, after the person said yes in Athena.
//!
//! This is the one thing the connector does outside the folder, because a toolchain lives in your user account,
//! not in a project. So it only runs these fixed recipes, from each toolchain's official source; what to run is
//! never taken from Athena.

use std::path::{Path, PathBuf};
use std::process::Command;

/// The toolchains this computer can install, by id ("rust", "node", "python", "git").
pub fn installable() -> Vec<&'static str> {
    let mut out = Vec::new();
    if cfg!(windows) || cfg!(target_os = "linux") {
        out.push("rust");
    }
    if cfg!(windows) && has_winget() {
        out.extend(["node", "python", "git"]);
    }
    out
}

/// The programs that show a toolchain is installed.
fn programs(id: &str) -> &'static [&'static str] {
    match id {
        "rust" => &["cargo", "rustc"],
        "node" => &["node"],
        "python" => &["python", "python3"],
        "git" => &["git"],
        _ => &[],
    }
}

/// The toolchains already installed on this computer, and the folder each one's programs are in. Looked for outside
/// the sandbox (PATH and Rust's usual folders), so Athena knows "not found" in a command means "not reachable from
/// there", not "missing", and never offers to install what's already here.
pub fn installed() -> Vec<(&'static str, PathBuf)> {
    let mut dirs: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
    if let Some(c) = std::env::var_os("CARGO_HOME").filter(|v| !v.is_empty()) {
        dirs.push(PathBuf::from(c).join("bin"));
    }
    if let Some(h) = dirs::home_dir() {
        dirs.push(h.join(".cargo").join("bin"));
    }
    ["rust", "node", "python", "git"].into_iter().filter_map(|id| find(programs(id), &dirs).map(|d| (id, d))).collect()
}

fn find(programs: &[&str], dirs: &[PathBuf]) -> Option<PathBuf> {
    dirs.iter()
        // Windows' "python" in WindowsApps is a link to the Store, not Python.
        .filter(|d| !d.to_string_lossy().to_lowercase().contains("windowsapps"))
        .find(|d| programs.iter().any(|p| d.join(if cfg!(windows) { format!("{p}.exe") } else { p.to_string() }).is_file()))
        .cloned()
}

fn has_winget() -> bool {
    Command::new("winget").arg("--version").output().map(|o| o.status.success()).unwrap_or(false)
}

/// Install a toolchain. Returns a short description of what was installed, or why it failed.
///
/// Installers run from a folder of their own, never the session's temp folder: that one carries the sandbox's low
/// integrity label, and on Windows a program started from a file with that label runs at low integrity too, so it
/// can't write to your user folder (rustup exited with 1).
pub fn install(id: &str) -> Result<String, String> {
    println!("\nInstalling {id} (you said yes in Athena)…");
    let dir = installer_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("couldn't make a folder for the installer: {e}"))?;
    let result = match id {
        "rust" => rust(&dir),
        "node" => winget("OpenJS.NodeJS.LTS", false),
        "python" => winget("Python.Python.3.12", true),
        "git" => winget("Git.Git", false),
        other => Err(format!("this connector doesn't install {other}")),
    };
    let _ = std::fs::remove_dir_all(&dir);
    #[cfg(windows)]
    refresh_path();
    match &result {
        Ok(what) => println!("Installed {what}.\n"),
        Err(e) => println!("Installing {id} failed: {e}\n"),
    }
    result
}

/// Rust through rustup, for this user only (no administrator rights needed).
fn rust(temp: &Path) -> Result<String, String> {
    if cfg!(windows) {
        let exe = temp.join("rustup-init.exe");
        download("https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe", &exe)?;
        // The GNU toolchain links with its own bundled tools, so it doesn't need Microsoft's C++ Build Tools.
        run(Command::new(&exe).args(["-y", "--profile", "minimal", "--default-host", "x86_64-pc-windows-gnu"]))?;
    } else {
        let script = temp.join("rustup-init.sh");
        download("https://sh.rustup.rs", &script)?;
        run(Command::new("sh").arg(&script).args(["-y", "--profile", "minimal"]))?;
    }
    let cargo = dirs::home_dir().map(|h| h.join(".cargo").join("bin")).unwrap_or_default();
    let version = Command::new(cargo.join(if cfg!(windows) { "cargo.exe" } else { "cargo" })).arg("--version").output().ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
    Ok(if version.is_empty() { "Rust".into() } else { version })
}

fn winget(package: &str, user_scope: bool) -> Result<String, String> {
    let mut cmd = Command::new("winget");
    cmd.args(["install", "--id", package, "-e", "--silent", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"]);
    if user_scope {
        cmd.args(["--scope", "user"]);
    }
    run(&mut cmd)?;
    Ok(package.to_string())
}

fn download(url: &str, to: &Path) -> Result<(), String> {
    let res = ureq::get(url).call().map_err(|e| format!("couldn't download {url}: {e}"))?;
    let mut body = res.into_body();
    let bytes = body.with_config().limit(200 * 1024 * 1024).read_to_vec().map_err(|e| format!("couldn't download {url}: {e}"))?;
    std::fs::write(to, bytes).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(to, std::fs::Permissions::from_mode(0o755));
    }
    Ok(())
}

/// Where installers are downloaded and run from: a new folder in the system's temp folder, outside every sandbox.
pub fn installer_dir() -> std::path::PathBuf {
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    std::env::temp_dir().join(format!("athena-connect-install-{}-{stamp}", std::process::id()))
}

/// Run an installer, showing its output in this terminal; when it fails, its last words say why.
fn run(cmd: &mut Command) -> Result<(), String> {
    let out = cmd.output().map_err(|e| format!("couldn't start the installer: {e}"))?;
    let said = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    print!("{said}");
    if out.status.success() {
        return Ok(());
    }
    let code = out.status.code().map(|c| c.to_string()).unwrap_or_else(|| "a signal".into());
    let tail: Vec<&str> = said.lines().filter(|l| !l.trim().is_empty()).collect();
    let tail = tail[tail.len().saturating_sub(6)..].join(" / ");
    Err(if tail.is_empty() { format!("the installer exited with {code}") } else { format!("the installer exited with {code}: {}", tail.chars().take(600).collect::<String>()) })
}

/// Installers add their folders to your PATH in the registry; pick those up so commands find them now.
#[cfg(windows)]
fn refresh_path() {
    let out = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"])
        .output();
    if let Ok(o) = out {
        let fresh = String::from_utf8_lossy(&o.stdout).trim().to_string();
        if !fresh.is_empty() {
            let mut all: Vec<std::path::PathBuf> = std::env::split_paths(&fresh).collect();
            for p in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
                if !all.contains(&p) {
                    all.push(p);
                }
            }
            if let Ok(joined) = std::env::join_paths(all) {
                std::env::set_var("PATH", joined);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installers_never_run_from_a_session_folder() {
        let dir = installer_dir();
        assert!(dir.starts_with(std::env::temp_dir()));
        assert!(dir.file_name().unwrap().to_string_lossy().starts_with("athena-connect-install-"), "{}", dir.display());
        assert_ne!(dir, installer_dir(), "each install gets a folder of its own");
    }

    #[cfg(unix)]
    #[test]
    fn a_failing_installer_says_why() {
        let e = run(Command::new("sh").args(["-c", "echo working; echo 'error: could not write to /home/x/.cargo' >&2; exit 1"])).unwrap_err();
        assert!(e.contains("exited with 1") && e.contains("could not write to /home/x/.cargo"), "{e}");
        assert!(run(&mut Command::new("true")).is_ok());
    }

    #[test]
    fn finds_a_toolchain_wherever_its_folder_is() {
        let t = tempfile::tempdir().unwrap();
        let bin = t.path().join("dev").join("rust").join("cargo").join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join(if cfg!(windows) { "cargo.exe" } else { "cargo" }), "").unwrap();
        let dirs = vec![t.path().join("nothing"), bin.clone()];
        assert_eq!(find(programs("rust"), &dirs), Some(bin));
        assert_eq!(find(programs("node"), &dirs), None);
    }
}
