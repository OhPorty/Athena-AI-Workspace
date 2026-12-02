//! What toolchains need in a sandboxed command's environment, worked out outside the sandbox.
//!
//! The sandbox can't see the places toolchains keep their caches and settings (your home folder, your registry), and
//! some can't find themselves or what they depend on from inside it. So the connector, which can, tells them:
//!
//! - caches and homes in the session's private folder (Go, .NET and NuGet, like Cargo's, npm's and pip's; on Linux
//!   and macOS also the XDG settings, cache and data folders);
//! - Go: where it's installed (GOROOT), which go can't work out from inside the sandbox on Windows;
//! - Git: your name and e-mail for commits, in a settings file of its own (your ~/.gitconfig can't be read, and can
//!   hold credentials, so nothing else of it is copied);
//! - Windows: Visual Studio's developer environment (what a "Developer Command Prompt" has: the C/C++ compiler,
//!   linker, nmake and the Windows SDK on PATH, LIB and INCLUDE). Inside the sandbox Visual Studio's records can't be
//!   read, so rustc, cc and CMake can't find it themselves (rustc then takes another link.exe from PATH, which fails).
//!   Found with vswhere and vcvars, as Microsoft documents, outside the sandbox, once per run of the connector.
//!
//! Only fixed lookups run outside the sandbox here (vswhere, vcvars, `git config`), never anything Athena asked for.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

/// Variables for every sandboxed command in a session whose private folder is `temp`, and the PATH to give it.
pub fn for_commands(temp: &Path, path: Vec<PathBuf>) -> (Vec<(String, std::ffi::OsString)>, Vec<PathBuf>) {
    let mut vars: Vec<(String, std::ffi::OsString)> = Vec::new();
    let mut put = |k: &str, v: std::ffi::OsString| vars.push((k.to_string(), v));
    // Caches and homes: the private folder (read only everywhere else).
    put("GOPATH", temp.join("go").into());
    put("GOCACHE", temp.join("go-build").into());
    put("GOMODCACHE", temp.join("go").join("pkg").join("mod").into());
    put("DOTNET_CLI_HOME", temp.join("dotnet").into());
    put("NUGET_PACKAGES", temp.join("nuget").into());
    // Linux and macOS: settings, caches and data that tools keep in your home folder (~/.config, ~/.cache,
    // ~/.local/share), which the sandbox can't read or write, go to private ones, like APPDATA on Windows. Git, for
    // one, stops at an unreadable ~/.config/git/ignore.
    #[cfg(unix)]
    for (k, dir) in [("XDG_CONFIG_HOME", "config"), ("XDG_CACHE_HOME", "cache"), ("XDG_DATA_HOME", "share"), ("XDG_STATE_HOME", "state")] {
        put(k, temp.join(dir).into());
    }
    // .NET's first run and telemetry read and write your registry and home folder, which the sandbox refuses.
    put("DOTNET_CLI_TELEMETRY_OPTOUT", "1".into());
    put("DOTNET_NOLOGO", "1".into());
    put("DOTNET_SKIP_FIRST_TIME_EXPERIENCE", "1".into());
    put("DOTNET_GENERATE_ASPNET_CERTIFICATE", "false".into());
    // .NET's build servers (the compiler server and MSBuild's reusable nodes) talk over named pipes the sandbox
    // refuses: the build still works without them, after tens of thousands of refused attempts.
    put("UseSharedCompilation", "false".into());
    put("MSBUILDDISABLENODEREUSE", "1".into());
    put("DOTNET_CLI_USE_MSBUILD_SERVER", "0".into());
    // Linux: a private runtime folder (what XDG_RUNTIME_DIR names is /run/user/<you>, where your session's sockets
    // are); .NET keeps its named mutexes' files there when it's set, instead of a /tmp the sandbox can't write.
    #[cfg(unix)]
    {
        // It has to exist, private to you (the spec's mode); .NET doesn't make it.
        use std::os::unix::fs::PermissionsExt;
        let run = temp.join("run");
        if std::fs::create_dir_all(&run).is_ok() {
            let _ = std::fs::set_permissions(&run, std::fs::Permissions::from_mode(0o700));
        }
        put("XDG_RUNTIME_DIR", run.into());
        // .NET's write-xor-execute memory mapping can't be set up in the sandbox ("Failed to create CoreCLR,
        // HRESULT: 0x8007000E" when the compiler starts); without it .NET runs as it did before .NET 7.
        put("DOTNET_EnableWriteXorExecute", "0".into());
    }
    if std::env::var_os("GOROOT").is_none() {
        if let Some(root) = goroot() {
            put("GOROOT", root.into());
        }
    }
    if let Some(file) = git_settings(temp) {
        put("GIT_CONFIG_GLOBAL", file.into());
    }
    #[cfg(windows)]
    if let Some(dir) = python_site(temp) {
        let mut paths = vec![dir];
        paths.extend(std::env::var_os("PYTHONPATH").map(|v| std::env::split_paths(&v).collect::<Vec<_>>()).unwrap_or_default());
        if let Ok(joined) = std::env::join_paths(paths) {
            put("PYTHONPATH", joined);
        }
    }
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut path = path;
    #[cfg(windows)]
    if let Some(dev) = msvc() {
        for (k, v) in dev {
            if k.eq_ignore_ascii_case("PATH") {
                // Visual Studio's folders first, then the rest as it was.
                let mut front: Vec<PathBuf> = std::env::split_paths(v).filter(|p| !path.contains(p)).collect();
                front.append(&mut path);
                path = front;
            } else {
                put(k, v.into());
            }
        }
        // Microsoft's C/C++ compiler writes debug information through a separate server process (mspdbsrv) that it
        // can't reach from the sandbox ("C1902: Program database manager mismatch"); kept in each object file
        // instead (/Z7, as Rust's cc does), it needs none. _CL_ comes after the build's own options, so it wins.
        put("_CL_", "/Z7".into());
    }
    (vars, path)
}

/// Where Go is installed, from where `go` is on PATH (its bin folder's parent, when that has Go's sources).
pub fn goroot() -> Option<PathBuf> {
    static ROOT: OnceLock<Option<PathBuf>> = OnceLock::new();
    ROOT.get_or_init(|| {
        let exe = if cfg!(windows) { "go.exe" } else { "go" };
        let bin = std::env::split_paths(&std::env::var_os("PATH")?).find(|d| d.join(exe).is_file())?;
        let real = plain(std::fs::canonicalize(bin.join(exe)).ok()?);
        let root = real.parent()?.parent()?.to_path_buf();
        root.join("src").is_dir().then_some(root)
    })
    .clone()
}

/// Windows, Python 3.12.4 and later: a folder made "for this user only" (os.mkdir mode 0o700, which tempfile,
/// pytest and pip use for every temporary folder) gets permissions that name only you, administrators and SYSTEM,
/// not the sandbox, so Python can't use the folder it just made. Not fixed in Python yet (cpython#134587). A
/// sitecustomize, which Python runs at start, makes such folders the ordinary way inside the sandbox: they get the
/// session folder's permissions (you and this sandbox), which is what keeps them private here anyway.
#[cfg(windows)]
fn python_site(temp: &Path) -> Option<PathBuf> {
    const SITE: &str = r#"# Written by athena-connect for commands in its sandbox. Python 3.12.4+ makes a folder created with mode 0o700
# (tempfile, pytest, pip) private to the user in a way that leaves out the sandbox (cpython#134587), so here such
# folders are made the ordinary way and get the session folder's permissions, which already keep them private.
import os as _os

if _os.name == "nt":
    _athena_mkdir = _os.mkdir

    def mkdir(path, mode=0o777, *, dir_fd=None):
        if mode == 0o700:
            mode = 0o777
        return _athena_mkdir(path, mode) if dir_fd is None else _athena_mkdir(path, mode, dir_fd=dir_fd)

    mkdir.__doc__ = _athena_mkdir.__doc__
    _os.mkdir = mkdir

# Then the sitecustomize that would have run without this one, if there is one.
import sys as _sys
import importlib.util as _util

_here = _os.path.dirname(_os.path.abspath(__file__))
for _p in _sys.path:
    _f = _os.path.join(_p or ".", "sitecustomize.py")
    if _p and _os.path.abspath(_p) != _here and _os.path.isfile(_f):
        _spec = _util.spec_from_file_location("_next_sitecustomize", _f)
        _spec.loader.exec_module(_util.module_from_spec(_spec))
        break
"#;
    let dir = temp.join("python-site");
    let file = dir.join("sitecustomize.py");
    if !file.exists() {
        std::fs::create_dir_all(&dir).ok()?;
        std::fs::write(&file, SITE).ok()?;
    }
    Some(dir)
}

/// A path as programs expect it: Windows' long form (\\?\C:\..., what canonicalize gives) as the ordinary one
/// (C:\...). Go, for one, can't use the long form as its GOROOT.
fn plain(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p
    }
}

/// A Git settings file for the session: your name and e-mail (for commits), nothing else.
fn git_settings(temp: &Path) -> Option<PathBuf> {
    static WHO: OnceLock<Option<(String, String)>> = OnceLock::new();
    let (name, email) = WHO
        .get_or_init(|| {
            let get = |key: &str| {
                let out = Command::new("git").args(["config", "--global", "--get", key]).output().ok()?;
                let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
                (!v.is_empty()).then_some(v)
            };
            Command::new("git").arg("--version").output().ok()?;
            Some((get("user.name").unwrap_or_default(), get("user.email").unwrap_or_default()))
        })
        .clone()?;
    let file = temp.join("gitconfig");
    if !file.exists() {
        let quote = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
        let mut text = String::new();
        if !name.is_empty() || !email.is_empty() {
            text.push_str("[user]\n");
            if !name.is_empty() {
                text.push_str(&format!("\tname = \"{}\"\n", quote(&name)));
            }
            if !email.is_empty() {
                text.push_str(&format!("\temail = \"{}\"\n", quote(&email)));
            }
        }
        std::fs::write(&file, text).ok()?;
    }
    Some(file)
}

/// Visual Studio's developer environment: the variables vcvars sets or changes, PATH among them.
#[cfg(windows)]
fn msvc() -> Option<&'static Vec<(String, String)>> {
    static ENV: OnceLock<Option<Vec<(String, String)>>> = OnceLock::new();
    ENV.get_or_init(|| {
        // Already in a developer prompt: the environment says it all.
        if std::env::var_os("VCINSTALLDIR").is_some() {
            return None;
        }
        let x86 = std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| "C:\\Program Files (x86)".into());
        let vswhere = PathBuf::from(x86).join("Microsoft Visual Studio").join("Installer").join("vswhere.exe");
        let out = Command::new(vswhere).args(["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"]).output().ok()?;
        let install = String::from_utf8_lossy(&out.stdout).lines().next()?.trim().to_string();
        let script = if cfg!(target_arch = "aarch64") { "vcvarsarm64.bat" } else { "vcvars64.bat" };
        let vcvars = PathBuf::from(&install).join("VC").join("Auxiliary").join("Build").join(script);
        if !vcvars.is_file() {
            return None;
        }
        // cmd reads its own quoting: the line goes to it as written.
        use std::os::windows::process::CommandExt;
        let out = Command::new("cmd").raw_arg(format!("/d /s /c \"\"{}\" >nul 2>&1 && set\"", vcvars.display())).output().ok()?;
        if !out.status.success() {
            return None;
        }
        let before: std::collections::HashMap<String, String> = std::env::vars().map(|(k, v)| (k.to_uppercase(), v)).collect();
        let changed: Vec<(String, String)> = String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|l| l.split_once('='))
            .filter(|(k, v)| !k.is_empty() && before.get(&k.to_uppercase()).is_none_or(|old| old != v))
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        changed.iter().any(|(k, _)| k.eq_ignore_ascii_case("INCLUDE")).then_some(changed)
    })
    .as_ref()
}

/// For the person: whether Visual Studio's developer environment was found (Windows), shown when commands are on.
pub fn msvc_found() -> Option<bool> {
    #[cfg(windows)]
    {
        Some(std::env::var_os("VCINSTALLDIR").is_some() || msvc().is_some())
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::plain;
    use std::path::PathBuf;

    #[test]
    fn long_windows_paths_become_ordinary_ones() {
        assert_eq!(plain(PathBuf::from(r"\\?\C:\hostedtoolcache\go\x64")), PathBuf::from(r"C:\hostedtoolcache\go\x64"));
        assert_eq!(plain(PathBuf::from(r"\\?\UNC\server\share\go")), PathBuf::from(r"\\server\share\go"));
        assert_eq!(plain(PathBuf::from("/usr/local/go")), PathBuf::from("/usr/local/go"));
    }
}
