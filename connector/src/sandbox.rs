//! Running Athena's commands so they can't reach outside the folder.
//!
//! A command could name any path (`rm -rf ~`, `cat ~/.ssh/id_ed25519`), so
//! checking its text isn't enough: the operating system has to enforce it.
//! The connector starts every command through itself (`athena-connect
//! __run`), and that helper locks itself down before starting the shell, so
//! the lock covers the command and everything it starts.
//!
//! Linux: Landlock (kernel 6.2+). The command may read and write the folder
//! and a private temporary folder; it may read (not change) the system's
//! program folders and toolchains like Rust's; everything else, your home
//! folder included, doesn't exist as far as it can tell.
//! Windows: an AppContainer (see sandbox_windows.rs), with the same rules.
//!
//! Where commands can't be locked in, they're switched off rather than run
//! unconfined. And before turning them on, the connector proves the lock on
//! this computer: a test command must run, and must fail to read a file
//! outside the folder (see ops.rs).

use std::path::{Path, PathBuf};

/// What a confined command may see.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Fence {
    /// Read and write. The first is the folder itself.
    pub read_write: Vec<PathBuf>,
    /// Read only (and run programs from).
    pub read_only: Vec<PathBuf>,
    /// Windows: the folder's own AppContainer.
    #[serde(default)]
    pub container: Option<String>,
    /// The shell commands run in ("bash", "sh", "powershell" or "cmd").
    #[serde(default)]
    pub shell: Option<String>,
    /// Paths outside the folder that you've let this folder's commands read (allow.rs): read only.
    #[serde(default)]
    pub allowed: Vec<PathBuf>,
    /// Windows: a drive letter standing for the folder during the session (e.g. "Z:"), where commands start.
    /// PowerShell checks the folders above where it starts, which the sandbox can't see; a drive's root has none.
    #[serde(default)]
    pub drive: Option<String>,
}

/// System folders programs need, read only.
#[cfg(not(windows))]
const SYSTEM_READ_ONLY: &[&str] = &["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/opt", "/snap", "/sys", "/proc/self", "/proc/thread-self", "/proc/cpuinfo", "/proc/meminfo", "/proc/stat", "/proc/loadavg", "/proc/version", "/proc/sys"];

impl Fence {
    /// The fence for a folder: the folder and a private temp folder writable; system and toolchains readable.
    #[cfg(not(windows))]
    pub fn for_folder(folder: &Path, temp: &Path) -> Fence {
        let mut read_only: Vec<PathBuf> = SYSTEM_READ_ONLY.iter().map(PathBuf::from).filter(|p| p.exists()).collect();
        let tools: Vec<PathBuf> = toolchains(folder).into_iter().filter(|t| !read_only.iter().any(|s| t.starts_with(s))).collect();
        read_only.extend(tools);
        // Name lookups (every download): /etc/resolv.conf often points elsewhere, on Ubuntu into
        // /run/systemd/resolve, which nothing else here makes readable.
        let resolver = std::fs::canonicalize("/etc/resolv.conf").ok().and_then(|p| p.parent().map(Path::to_path_buf));
        for dir in resolver.into_iter().chain(std::iter::once(PathBuf::from("/run/systemd/resolve"))) {
            if dir.is_dir() && !read_only.iter().any(|s| dir.starts_with(s)) {
                read_only.push(dir);
            }
        }
        let shell = if Path::new("/bin/bash").exists() { "bash" } else { "sh" };
        let mut read_write = vec![folder.to_path_buf(), temp.to_path_buf(), PathBuf::from("/dev")];
        // .NET keeps its named mutexes' files in /tmp/.dotnet whatever TMPDIR says (dotnet/runtime#132827): once
        // .NET has made it (any run of dotnet on this computer), commands may use it.
        if Path::new("/tmp/.dotnet").is_dir() {
            read_write.push(PathBuf::from("/tmp/.dotnet"));
        }
        Fence { read_write, read_only, container: None, shell: Some(shell.into()), drive: None, allowed: crate::allow::load(folder) }
    }

    /// The fence for a folder: the folder and a private temp folder writable; toolchains readable
    /// (Windows' own folders are readable to every container already).
    #[cfg(windows)]
    pub fn for_folder(folder: &Path, temp: &Path) -> Fence {
        Fence { read_write: vec![folder.to_path_buf(), temp.to_path_buf()], read_only: toolchains(folder), container: Some(imp::container_name(folder)), shell: Some("powershell".into()), drive: None, allowed: crate::allow::load(folder) }
    }
}

/// Toolchain folders in your user folder, where installers put them by default.
const HOME_TOOLCHAINS: &[&str] = &[".cargo/bin", ".rustup", ".local/bin", ".local/lib", ".nvm", ".bun", ".deno", ".pyenv", "go/bin", ".dotnet"];

/// Toolchains installed on this computer, readable (not writable) by commands: the usual folders in your user
/// folder, Rust's homes (RUSTUP_HOME, CARGO_HOME's bin), and every program folder on PATH, wherever it is (a
/// toolchain on another drive, like H:\dev\rust\cargo\bin, is as much yours as one in your user folder).
/// Only program folders: not ~/.cargo itself, which holds crates.io tokens (commands get their own CARGO_HOME).
pub fn toolchains(folder: &Path) -> Vec<PathBuf> {
    let var = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    let mut path = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect::<Vec<_>>();
    // Go reads its own sources and tools from where it's installed, the folder above its bin.
    path.extend(crate::toolenv::goroot());
    program_folders(dirs::home_dir().as_deref(), folder, var("RUSTUP_HOME"), var("CARGO_HOME"), path, &system_folders(), |p| p.is_dir())
}

/// Folders every command can read already, so there's nothing to open.
fn system_folders() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        // Only Windows' own folder: Program Files usually lets containers read it, but not always (Node's installer
        // gives C:\Program Files\nodejs permissions without them), so toolchains there are opened like any other.
        std::env::var_os("SystemRoot").map(PathBuf::from).into_iter().collect()
    }
    #[cfg(not(windows))]
    {
        SYSTEM_READ_ONLY.iter().map(PathBuf::from).collect()
    }
}

/// Which of these folders commands may read and run from. Never a drive's root, your user folder, anything above it
/// or above the project folder (that would show what's around them), another user's folder, a folder directly in
/// your user folder (Documents, Desktop) or AppData itself.
fn program_folders(home: Option<&Path>, folder: &Path, rustup_home: Option<PathBuf>, cargo_home: Option<PathBuf>, path: Vec<PathBuf>, system: &[PathBuf], is_dir: impl Fn(&Path) -> bool) -> Vec<PathBuf> {
    let known: Vec<PathBuf> = home.map(|h| HOME_TOOLCHAINS.iter().map(|d| d.split('/').fold(h.to_path_buf(), |p, part| p.join(part))).collect()).unwrap_or_default();
    let candidates = known.iter().cloned().chain(rustup_home).chain(cargo_home.map(|c| c.join("bin"))).chain(path);
    let mut out: Vec<PathBuf> = Vec::new();
    for p in candidates {
        let lower = p.to_string_lossy().to_lowercase().replace('/', "\\");
        let named = p.components().filter(|c| matches!(c, std::path::Component::Normal(_))).count();
        let ok = p.is_absolute()
            && named > 0
            && !folder.starts_with(&p)
            && !p.starts_with(folder)
            && !system.iter().any(|s| p.starts_with(s))
            && !lower.contains("windowsapps")
            && !lower.ends_with("\\appdata\\local")
            && !lower.ends_with("\\appdata\\roaming")
            && match home {
                Some(h) if h.starts_with(&p) => false,
                Some(h) if p.starts_with(h) => known.contains(&p) || p.components().count() >= h.components().count() + 2,
                Some(h) => h.parent().is_none_or(|users| !p.starts_with(users)),
                None => true,
            }
            && is_dir(&p);
        if ok && !out.iter().any(|x| p.starts_with(x)) {
            out.retain(|x| !x.starts_with(&p));
            out.push(p);
        }
    }
    out
}

#[derive(Debug, PartialEq, Eq)]
pub enum Support {
    Available,
    /// Commands can't be confined here, so they're off. The reason, in plain words.
    Unavailable(String),
}

/// Whether commands can be confined on this computer (before trying it: see ops.rs).
pub fn support() -> Support {
    imp::support()
}

/// Set up before the first command (Windows: the container and its access). Nothing to do on Linux.
pub fn prepare(fence: &mut Fence) -> Result<(), String> {
    imp::prepare(fence)
}

/// Whether commands in the sandbox can open the null device (NUL, /dev/null). Always on Linux; on Windows before
/// 11 24H2 only after `athena-connect setup` (see sandbox_windows.rs).
pub fn null_device_open() -> bool {
    #[cfg(windows)]
    {
        imp::null_device_open()
    }
    #[cfg(not(windows))]
    {
        true
    }
}

/// Whether commands in the sandbox can find a path's drive letter (Rust's canonicalize). Always on Linux; on
/// Windows only after `athena-connect setup` (see sandbox_windows.rs).
pub fn path_names_open() -> bool {
    #[cfg(windows)]
    {
        imp::path_names_open()
    }
    #[cfg(not(windows))]
    {
        true
    }
}

/// Linux: whether commands get their own process list and /proc with this helper (after setup on Ubuntu).
pub fn private_proc_possible(helper: &Path) -> bool {
    #[cfg(target_os = "linux")]
    {
        imp::private_proc_possible(helper)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = helper;
        true
    }
}

/// `athena-connect __probe-proc` (Linux).
pub fn probe_proc() -> i32 {
    #[cfg(target_os = "linux")]
    {
        imp::probe_proc()
    }
    #[cfg(not(target_os = "linux"))]
    {
        0
    }
}

/// Whether `athena-connect setup` has nothing left to do here: commands can open NUL and find drive letters.
pub fn devices_open() -> bool {
    null_device_open() && path_names_open()
}

/// Open the null device and drive-letter names to the sandbox (Windows, as administrator; see setup.rs).
pub fn open_devices() -> Result<(), String> {
    #[cfg(windows)]
    {
        imp::open_devices()
    }
    #[cfg(not(windows))]
    {
        Ok(())
    }
}

/// Open a path you allowed to this folder's commands, read only (Windows: to the folder's own container; Linux: the
/// next command's sandbox has it). Errors say what to do (Windows: an administrator window for a path you can't
/// change the permissions of).
pub fn open_allowed(fence: &Fence, path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        imp::open_allowed(fence, path, true)
    }
    #[cfg(not(windows))]
    {
        let _ = (fence, path);
        Ok(())
    }
}

/// Take back a path you allowed (Windows: removes the folder's container from its permissions).
pub fn close_allowed(fence: &Fence, path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        imp::open_allowed(fence, path, false)
    }
    #[cfg(not(windows))]
    {
        let _ = (fence, path);
        Ok(())
    }
}

/// Let commands read toolchains added since `prepare` (Windows opens them to the sandbox; Linux reads the fence).
pub fn open_toolchains(fence: &Fence) {
    imp::open_toolchains(fence)
}

/// Undo what `prepare` set up for the session.
pub fn release(fence: &Fence) {
    imp::release(fence)
}

/// Run a command confined to the fence (the `__run` helper does this). Returns its exit code;
/// if it can't be confined, it doesn't run.
pub fn run(fence: &Fence, command: &str) -> i32 {
    imp::run(fence, command)
}

#[cfg(target_os = "linux")]
mod imp {
    use super::{Fence, Support};
    use landlock::{path_beneath_rules, Access, AccessFs, Compatible, Ruleset, RulesetAttr, RulesetCreatedAttr, RulesetStatus, ABI};

    /// ABI 3 (Linux 6.2) is the first that also stops truncating files outside; earlier ones leave a hole.
    const NEEDED: ABI = ABI::V3;

    pub fn support() -> Support {
        // Probe in a child thread-free way: create (but don't apply) a ruleset that requires ABI 3.
        match Ruleset::default().set_compatibility(landlock::CompatLevel::HardRequirement).handle_access(AccessFs::from_all(NEEDED)) {
            Ok(r) => match r.create() {
                Ok(_) => Support::Available,
                Err(e) => Support::Unavailable(format!("this kernel's Landlock can't confine commands ({e}); it needs Linux 6.2 or newer with Landlock enabled")),
            },
            Err(e) => Support::Unavailable(format!("this kernel's Landlock is too old to confine commands ({e}); it needs Linux 6.2 or newer")),
        }
    }

    pub fn prepare(_fence: &mut Fence) -> Result<(), String> {
        Ok(())
    }

    pub fn release(_fence: &Fence) {}

    pub fn open_toolchains(_fence: &Fence) {}

    pub fn run(fence: &Fence, command: &str) -> i32 {
        use std::os::unix::process::CommandExt;
        // Its own process list and /proc, where this computer allows it (see private_proc): then, and only then,
        // /proc is readable (it shows nothing but this command's own processes).
        let mut fence = fence.clone();
        match private_proc() {
            Private::Done(code) => return code,
            Private::Inside => fence.read_only.push(std::path::PathBuf::from("/proc")),
            Private::Unavailable => {}
        }
        let fence = &fence;
        if let Err(e) = restrict_self(fence) {
            // Never run a command we couldn't confine.
            eprintln!("athena-connect: refusing to run the command, because it couldn't be confined to the folder: {e}");
            return 126;
        }
        let shell = if fence.shell.as_deref() == Some("sh") { "/bin/sh" } else { "/bin/bash" };
        let err = std::process::Command::new(shell).arg("-c").arg(command).exec();
        eprintln!("athena-connect: couldn't start the shell: {err}");
        127
    }

    /// Where a command runs after private_proc.
    enum Private {
        /// In the command's own process namespace, with its own /proc mounted.
        Inside,
        /// This computer doesn't allow it (Ubuntu refuses user namespaces to programs without an AppArmor profile
        /// allowing them; athena-connect setup installs one): commands run as before, without /proc.
        Unavailable,
        /// The outside of it: the command ran inside and finished with this exit code.
        Done(i32),
    }

    /// Give the command its own process namespace and /proc. Landlock can only open /proc/self as it is when the
    /// rule is made, the helper's own, so a program the command starts couldn't read its own /proc entries (.NET's
    /// compiler, for one, can't start without them); and opening all of /proc would show every process on the
    /// computer. A /proc of its own shows only the command's processes, so it can be opened whole.
    ///
    /// The helper unshares a user, mount and PID namespace (mapping you to yourself), then forks: the child is the
    /// namespace's first process. It mounts a fresh /proc there and starts the command, then waits for it (and
    /// reaps whatever ends up with it); when it exits, everything left in the namespace goes with it.
    fn private_proc() -> Private {
        // Ubuntu without setup doesn't refuse the namespace, it makes a crippled one (mapping yourself into it then
        // fails, and there's no going back): so it's tried in a throwaway child first.
        if !namespace_works() {
            return Private::Unavailable;
        }
        unsafe {
            let (uid, gid) = (libc::getuid(), libc::getgid());
            if libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNS | libc::CLONE_NEWPID) != 0 {
                return Private::Unavailable;
            }
            // From here a failure can't be undone, so it stops the command rather than run it half set up.
            let map = std::fs::write("/proc/self/uid_map", format!("{uid} {uid} 1\n")).and_then(|_| std::fs::write("/proc/self/setgroups", "deny")).and_then(|_| std::fs::write("/proc/self/gid_map", format!("{gid} {gid} 1\n")));
            if let Err(e) = map {
                eprintln!("athena-connect: couldn't set up the command's own process list: {e}");
                return Private::Done(126);
            }
            match libc::fork() {
                -1 => {
                    eprintln!("athena-connect: couldn't start the command's own process list");
                    Private::Done(126)
                }
                0 => {
                    // The namespace's first process: its own /proc, unseen outside.
                    let none = c"none";
                    let root = c"/";
                    let proc_ = c"proc";
                    let at = c"/proc";
                    // Without its own /proc mounted, the command still runs, as it would without a namespace.
                    let mounted = libc::mount(none.as_ptr(), root.as_ptr(), std::ptr::null(), libc::MS_REC | libc::MS_PRIVATE, std::ptr::null()) == 0
                        && libc::mount(proc_.as_ptr(), at.as_ptr(), proc_.as_ptr(), libc::MS_NOSUID | libc::MS_NODEV | libc::MS_NOEXEC, std::ptr::null()) == 0;
                    match libc::fork() {
                        -1 => libc::_exit(126),
                        0 if mounted => Private::Inside,
                        0 => Private::Unavailable,
                        command => {
                            // Wait for the command, reaping anything else that ends up here meanwhile.
                            let mut status = 0;
                            loop {
                                let pid = libc::waitpid(-1, &mut status, 0);
                                if pid == command || (pid == -1 && std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR)) {
                                    break;
                                }
                            }
                            libc::_exit(exit_code(status))
                        }
                    }
                }
                child => {
                    let mut status = 0;
                    while libc::waitpid(child, &mut status, 0) == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {}
                    Private::Done(exit_code(status))
                }
            }
        }
    }

    /// Whether a user namespace with yourself mapped into it works here, tried in a child that then just exits.
    fn namespace_works() -> bool {
        unsafe {
            let (uid, gid) = (libc::getuid(), libc::getgid());
            match libc::fork() {
                -1 => false,
                0 => {
                    let ok = libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNS) == 0
                        && std::fs::write("/proc/self/uid_map", format!("{uid} {uid} 1\n")).is_ok()
                        && std::fs::write("/proc/self/setgroups", "deny").is_ok()
                        && std::fs::write("/proc/self/gid_map", format!("{gid} {gid} 1\n")).is_ok();
                    libc::_exit(if ok { 0 } else { 1 })
                }
                child => {
                    let mut status = 0;
                    while libc::waitpid(child, &mut status, 0) == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {}
                    libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0
                }
            }
        }
    }

    /// A wait status as an exit code (128 + the signal for a killed process, as shells report it).
    fn exit_code(status: i32) -> i32 {
        if libc::WIFEXITED(status) {
            libc::WEXITSTATUS(status)
        } else if libc::WIFSIGNALED(status) {
            128 + libc::WTERMSIG(status)
        } else {
            1
        }
    }

    /// Whether this computer lets `helper` give commands their own process list (run in a child: unsharing changes
    /// the process that does it).
    pub fn private_proc_possible(helper: &std::path::Path) -> bool {
        std::process::Command::new(helper).arg("__probe-proc").stdin(std::process::Stdio::null()).output().map(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).contains("own-proc")).unwrap_or(false)
    }

    /// `athena-connect __probe-proc`: set up a private /proc and show it works (prints "own-proc" from inside).
    pub fn probe_proc() -> i32 {
        match private_proc() {
            Private::Done(code) => code,
            Private::Inside => match std::fs::read_to_string("/proc/self/status") {
                Ok(_) => {
                    println!("own-proc");
                    0
                }
                Err(_) => 1,
            },
            Private::Unavailable => 1,
        }
    }

    fn restrict_self(fence: &Fence) -> Result<(), String> {
        let status = Ruleset::default()
            .set_compatibility(landlock::CompatLevel::HardRequirement)
            .handle_access(AccessFs::from_all(NEEDED))
            .and_then(|r| r.create())
            .and_then(|r| r.add_rules(path_beneath_rules(&fence.read_only, AccessFs::from_read(NEEDED))))
            .and_then(|r| r.add_rules(path_beneath_rules(&fence.allowed, AccessFs::from_read(NEEDED))))
            .and_then(|r| r.add_rules(path_beneath_rules(&fence.read_write, AccessFs::from_all(NEEDED))))
            .and_then(|r| r.restrict_self())
            .map_err(|e| e.to_string())?;
        match status.ruleset {
            RulesetStatus::FullyEnforced => Ok(()),
            other => Err(format!("the sandbox wasn't fully applied ({other:?})")),
        }
    }
}

#[cfg(windows)]
#[path = "sandbox_windows.rs"]
mod imp;

#[cfg(not(any(target_os = "linux", windows)))]
mod imp {
    use super::{Fence, Support};
    const NOT_YET: &str = "confining commands isn't built for this system yet";
    pub fn support() -> Support {
        Support::Unavailable(NOT_YET.into())
    }
    pub fn prepare(_fence: &mut Fence) -> Result<(), String> {
        Err(NOT_YET.into())
    }
    pub fn release(_fence: &Fence) {}
    pub fn open_toolchains(_fence: &Fence) {}
    pub fn run(_fence: &Fence, _command: &str) -> i32 {
        eprintln!("athena-connect: {NOT_YET}");
        126
    }
}

#[cfg(test)]
mod toolchain_tests {
    use super::*;

    /// A path written Unix-style, made absolute on this system (Windows needs a drive: "/home/sam" is C:\home\sam).
    fn abs(s: &str) -> PathBuf {
        if cfg!(windows) && s.starts_with('/') {
            PathBuf::from(format!("C:{}", s.replace('/', "\\")))
        } else {
            PathBuf::from(s)
        }
    }

    fn pick(path: &[&str], rustup: Option<&str>) -> Vec<PathBuf> {
        let path = path.iter().map(|p| abs(p)).collect();
        program_folders(Some(&abs("/home/sam")), &abs("/work/proj"), rustup.map(abs), None, path, &[abs("/usr")], |_| true)
    }

    #[test]
    fn a_toolchain_on_another_drive_is_opened_like_one_in_the_user_folder() {
        let got = pick(&["/data/dev/rust/cargo/bin", "/usr/bin"], Some("/data/dev/rust/rustup"));
        for want in ["/data/dev/rust/cargo/bin", "/data/dev/rust/rustup", "/home/sam/.cargo/bin", "/home/sam/.rustup"] {
            assert!(got.contains(&abs(want)), "{want} wasn't opened: {got:?}");
        }
        assert!(!got.iter().any(|p| p.starts_with(abs("/usr"))), "system folders are readable already: {got:?}");
    }

    #[test]
    fn never_opens_what_would_show_around_the_folder_or_your_files() {
        let bad = ["/", "/home", "/home/sam", "/home/sam/Documents", "/home/other/bin", "/work", "/work/proj/bin", "relative/bin"];
        let got = pick(&[&bad[..], &["/home/sam/tools/bin"]].concat(), None);
        for b in bad {
            assert!(!got.contains(&abs(b)), "{b} was opened: {got:?}");
        }
        assert!(got.contains(&abs("/home/sam/tools/bin")), "{got:?}");
    }
}
