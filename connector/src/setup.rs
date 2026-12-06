//! `athena-connect setup`: let commands in the Windows sandbox do two things ordinary tools need and Windows
//! doesn't allow sandboxed (AppContainer) programs.
//!
//! - Open the null device (NUL; Windows before 11 24H2). cargo, git and Python use it, and fail without it
//!   ("failed to open NUL device: Access is denied").
//! - Find a path's drive letter (Rust's canonicalize, and anything else that asks Windows for a path's final
//!   name). cargo does it for every package it unpacks ("Access is denied. (os error 5) while canonicalizing").
//!
//! Both need an administrator to change who may use a few of Windows' own objects, and Windows resets them at
//! every restart. So this, approved once as administrator:
//!
//! - opens the null device (read and write: reads end at once, writes go nowhere) and, read only, the names Windows
//!   resolves drive letters through, each to a capability only athena-connect's sandboxes hold (other sandboxed
//!   apps are unaffected; commands still can't open anything outside the folder);
//! - copies athena-connect to Program Files, where only administrators can change it, and adds a startup task that
//!   runs that copy (as SYSTEM) to do it again after each restart. Never the copy in your user folder: a task
//!   running as SYSTEM from a folder you can write would let anything running as you take over the computer.
//!
//! `athena-connect setup --undo` removes the task and the copy (what was opened stays open until the next restart).
//!
//! Linux: Landlock can only open /proc/self as it is when the sandbox is made, so a program a command starts
//! couldn't read its own /proc entries (.NET's compiler, for one, can't start without them), and opening all of /proc
//! would show every process on the computer. So each command gets its own process list and /proc, in a user
//! namespace (sandbox.rs). Ubuntu lets only programs with an AppArmor profile that allows it make one; there, setup
//! asks for sudo once to copy athena-connect where only root can change it (/usr/local/lib/athena-connect) and to
//! install a profile allowing that copy, and only that copy, a user namespace. Elsewhere there's nothing to do.

use std::path::PathBuf;
use std::process::Command;

/// The startup task's name in Task Scheduler.
pub const TASK: &str = "athena-connect sandbox setup";
/// What 0.2.4 called it (setup-null): replaced by this one.
const OLD_TASK: &str = "athena-connect null device";

/// `athena-connect setup [--undo]`. `report_to`: the approved copy of this, run hidden, writes what went wrong
/// there for the one that asked for approval to show.
pub fn setup(undo: bool, report_to: Option<&str>) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let _ = report_to;
        return linux(undo);
    }
    #[allow(unreachable_code)]
    if !cfg!(windows) {
        let _ = report_to;
        println!("Nothing to set up on this system.");
        return Ok(());
    }
    if !undo && crate::sandbox::devices_open() && task_exists(TASK) && copy_is_current() {
        println!("Already set up: commands in the sandbox can use NUL and find drive letters, and a startup task keeps it that way after a restart.");
        return Ok(());
    }
    if elevated() {
        let done = if undo { remove() } else { install() };
        if let (Err(e), Some(path)) = (&done, report_to) {
            let _ = std::fs::write(path, e);
        }
        return done;
    }
    // Ask Windows for administrator approval (the UAC prompt) and run this again with it.
    println!("Asking Windows for administrator approval…");
    let me = std::env::current_exe().map_err(|e| format!("couldn't find athena-connect itself: {e}"))?;
    let note = std::env::temp_dir().join(format!("athena-connect-setup-{}.txt", std::process::id()));
    let _ = std::fs::remove_file(&note);
    let quoted = |s: &str| format!("'{}'", s.replace('\'', "''"));
    let mut args = vec![quoted("setup")];
    if undo {
        args.push(quoted("--undo"));
    }
    args.extend([quoted("--report"), quoted(&format!("\"{}\"", note.display()))]);
    let script = format!("$p = Start-Process -FilePath {} -ArgumentList {} -Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode", quoted(&me.display().to_string()), args.join(","));
    let status = Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &script]).status().map_err(|e| format!("couldn't ask for administrator approval: {e}"))?;
    let said = std::fs::read_to_string(&note).ok();
    let _ = std::fs::remove_file(&note);
    if let Some(e) = &said {
        println!("With administrator approval, this went wrong: {e}");
    }
    if !status.success() && said.is_none() && !undo && !crate::sandbox::devices_open() {
        return Err("it wasn't approved, or didn't work (nothing was changed). Try again, or run athena-connect setup from a terminal opened as administrator".into());
    }
    report(undo);
    Ok(())
}

/// What's in place now, in plain words.
fn report(undo: bool) {
    let null = crate::sandbox::null_device_open();
    let paths = crate::sandbox::path_names_open();
    let task = task_exists(TASK);
    if undo {
        println!("{}", if task { "The startup task is still there (removing it wasn't approved, or didn't work)." } else { "Removed the startup task and athena-connect's copy in Program Files. What was opened stays open until the next restart." });
        return;
    }
    match (null, paths, task) {
        (true, true, true) => println!("Done: commands in the sandbox can use NUL and find drive letters now, and a startup task does it again after each restart."),
        (true, true, false) => println!("Commands in the sandbox can use NUL and find drive letters now, but the startup task couldn't be added, so run this again after a restart."),
        (false, _, _) => println!("Commands in the sandbox still can't use NUL."),
        (true, false, _) => println!("Commands in the sandbox can use NUL now, but still can't find drive letters."),
    }
}

/// Running as administrator.
pub fn elevated() -> bool {
    Command::new("net").arg("session").output().map(|o| o.status.success()).unwrap_or(false)
}

fn install() -> Result<(), String> {
    crate::sandbox::open_devices()?;
    let copy = protected_copy()?;
    let action = format!("\"{}\" __open-devices", copy.display());
    run(Command::new("schtasks").args(["/Create", "/TN", TASK, "/TR", &action, "/SC", "ONSTART", "/RU", "SYSTEM", "/RL", "HIGHEST", "/F"]), "adding the startup task")?;
    if task_exists(OLD_TASK) {
        let _ = run(Command::new("schtasks").args(["/Delete", "/TN", OLD_TASK, "/F"]), "removing the old startup task");
    }
    report(false);
    Ok(())
}

fn remove() -> Result<(), String> {
    for task in [TASK, OLD_TASK] {
        if task_exists(task) {
            run(Command::new("schtasks").args(["/Delete", "/TN", task, "/F"]), "removing the startup task")?;
        }
    }
    if let Some(dir) = program_files() {
        let _ = std::fs::remove_dir_all(dir);
    }
    report(true);
    Ok(())
}

/// The startup task's copy of athena-connect, in Program Files (only administrators can change it).
fn protected_copy() -> Result<PathBuf, String> {
    let dir = program_files().ok_or("couldn't find Program Files")?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("couldn't make {}: {e}", dir.display()))?;
    let copy = dir.join("athena-connect.exe");
    let me = std::env::current_exe().map_err(|e| format!("couldn't find athena-connect itself: {e}"))?;
    if me != copy {
        std::fs::copy(&me, &copy).map_err(|e| format!("couldn't copy athena-connect to {}: {e}", copy.display()))?;
    }
    Ok(copy)
}

/// Whether `setup` keeps a copy of athena-connect (Program Files on Windows, /usr/local/lib on Linux) that isn't this
/// one: after an update, `setup` again brings it up to date.
pub fn copy_is_stale() -> bool {
    let copy = if cfg!(windows) { program_files_copy() } else { Some(PathBuf::from(LINUX_HELPER)) };
    let (Some(copy), Ok(me)) = (copy, std::env::current_exe()) else { return false };
    match (std::fs::read(&copy), std::fs::read(me)) {
        (Ok(a), Ok(b)) => a != b,
        _ => false,
    }
}

fn program_files_copy() -> Option<PathBuf> {
    program_files().map(|d| d.join("athena-connect.exe"))
}

/// Whether the task's copy is this athena-connect (an older one wouldn't do what this version needs).
fn copy_is_current() -> bool {
    let (Some(dir), Ok(me)) = (program_files(), std::env::current_exe()) else { return false };
    match (std::fs::read(dir.join("athena-connect.exe")), std::fs::read(me)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

fn program_files() -> Option<PathBuf> {
    std::env::var_os("ProgramW6432").or_else(|| std::env::var_os("ProgramFiles")).map(|p| PathBuf::from(p).join("athena-connect"))
}

fn task_exists(name: &str) -> bool {
    Command::new("schtasks").args(["/Query", "/TN", name]).output().map(|o| o.status.success()).unwrap_or(false)
}

fn run(cmd: &mut Command, what: &str) -> Result<(), String> {
    let out = cmd.output().map_err(|e| format!("{what} failed: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let said = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    Err(format!("{what} failed: {}", said.trim()))
}

/// Linux: setup's copy of athena-connect, which only root can change, used as the sandbox helper.
pub const LINUX_HELPER: &str = "/usr/local/lib/athena-connect/athena-connect";
/// Linux: the AppArmor profile that lets that copy (only) make a user namespace.
pub const LINUX_PROFILE: &str = "/etc/apparmor.d/athena-connect";

#[cfg(target_os = "linux")]
const PROFILE: &str = "# athena-connect: lets its sandbox helper (this copy, which only root can change) give each command its own
# process list and /proc (a user namespace), which Ubuntu refuses to programs without a profile. Nothing else changes.
abi <abi/4.0>,
include <tunables/global>

profile athena-connect /usr/local/lib/athena-connect/athena-connect flags=(unconfined) {
  userns,

  include if exists <local/athena-connect>
}
";

/// The sandbox helper to use: on Linux, setup's protected copy when it's this very athena-connect (only that copy
/// may make the namespace on Ubuntu); otherwise athena-connect itself.
pub fn helper_for(exe: PathBuf) -> PathBuf {
    #[cfg(target_os = "linux")]
    {
        let copy = PathBuf::from(LINUX_HELPER);
        if same_bytes(&exe, &copy) {
            return copy;
        }
    }
    exe
}

#[cfg(target_os = "linux")]
fn same_bytes(a: &std::path::Path, b: &std::path::Path) -> bool {
    match (std::fs::read(a), std::fs::read(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

#[cfg(target_os = "linux")]
fn linux(undo: bool) -> Result<(), String> {
    use crate::sandbox::private_proc_possible;
    use std::path::Path;
    let me = std::env::current_exe().map_err(|e| format!("couldn't find athena-connect itself: {e}"))?;
    let copy = Path::new(LINUX_HELPER);
    if undo {
        if !copy.exists() && !Path::new(LINUX_PROFILE).exists() {
            println!("Nothing to remove.");
            return Ok(());
        }
        println!("Removing the AppArmor profile and athena-connect's copy needs sudo (your password):");
        let ok = Command::new("sudo").arg(&me).args(["__setup-root", "--undo"]).status().map(|s| s.success()).unwrap_or(false);
        if !ok {
            return Err("it wasn't removed (sudo was refused or failed)".into());
        }
        println!("Removed. Commands run without their own process list again (.NET's compiler, for one, can't start).");
        return Ok(());
    }
    if private_proc_possible(&me) {
        println!("Nothing to set up: this computer lets the sandbox give each command its own process list already.");
        return Ok(());
    }
    if same_bytes(&me, copy) && private_proc_possible(copy) {
        println!("Already set up: each command in the sandbox gets its own process list.");
        return Ok(());
    }
    let restricted = std::fs::read_to_string("/proc/sys/kernel/apparmor_restrict_unprivileged_userns").map(|v| v.trim() == "1").unwrap_or(false);
    if !restricted {
        return Err("this computer doesn't let programs have their own process list (user namespaces are off), and it isn't Ubuntu's AppArmor restriction, which is the one setup can lift. Commands still run, without /proc; .NET's compiler, for one, can't start".into());
    }
    println!("Ubuntu lets only programs with an AppArmor profile give themselves their own process list. setup copies athena-connect to {LINUX_HELPER}, where only root can change it, and installs a profile allowing that copy (and nothing else) to; so it asks for sudo (your password):");
    let ok = Command::new("sudo").arg(&me).arg("__setup-root").status().map(|s| s.success()).unwrap_or(false);
    if !ok {
        return Err("it wasn't done (sudo was refused or failed); nothing was changed".into());
    }
    if private_proc_possible(copy) {
        println!("Done: each command in the sandbox gets its own process list and /proc (nothing else on this computer is visible to it).");
        Ok(())
    } else {
        Err("the profile is installed, but the sandbox still can't have its own process list; commands run without /proc as before".into())
    }
}

/// setup's part that runs as root (through sudo): the protected copy and the AppArmor profile, or (undo) removing them.
#[cfg(target_os = "linux")]
pub fn linux_root(undo: bool) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    if unsafe { libc::geteuid() } != 0 {
        return Err("this part runs as root (athena-connect setup runs it through sudo)".into());
    }
    let dir = std::path::Path::new(LINUX_HELPER).parent().ok_or("no folder for the copy")?;
    if undo {
        let _ = Command::new("apparmor_parser").args(["-R", LINUX_PROFILE]).output();
        let _ = std::fs::remove_file(LINUX_PROFILE);
        let _ = std::fs::remove_dir_all(dir);
        return Ok(());
    }
    let me = std::env::current_exe().map_err(|e| format!("couldn't find athena-connect itself: {e}"))?;
    std::fs::create_dir_all(dir).map_err(|e| format!("couldn't make {}: {e}", dir.display()))?;
    let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o755));
    // In place all at once: a half-written helper is never started.
    let partial = dir.join(".athena-connect.new");
    std::fs::copy(&me, &partial).map_err(|e| format!("couldn't copy athena-connect: {e}"))?;
    std::fs::set_permissions(&partial, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    std::fs::rename(&partial, LINUX_HELPER).map_err(|e| format!("couldn't put the copy in place: {e}"))?;
    std::fs::write(LINUX_PROFILE, PROFILE).map_err(|e| format!("couldn't write {LINUX_PROFILE}: {e}"))?;
    run(Command::new("apparmor_parser").args(["-r", LINUX_PROFILE]), "loading the AppArmor profile")
}

#[cfg(not(target_os = "linux"))]
pub fn linux_root(_undo: bool) -> Result<(), String> {
    Err("this is for Linux".into())
}

