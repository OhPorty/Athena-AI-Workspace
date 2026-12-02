//! `athena-connect setup-null`: let commands in the sandbox open Windows' null device (NUL).
//!
//! Before Windows 11 24H2 the null device doesn't let sandboxed (AppContainer) programs open it, and cargo, git
//! and Python all do, so they fail in the sandbox ("failed to open NUL device: Access is denied"). Opening it to
//! the sandbox's own capability fixes that, but only an administrator can change the device's permissions, and
//! Windows resets them at every restart. So this, approved once as administrator:
//!
//! - opens the null device to the capability only athena-connect's sandboxes hold (read and write: reads end at
//!   once, writes go nowhere; other sandboxed apps are unaffected);
//! - copies athena-connect to Program Files, where only administrators can change it, and adds a startup task that
//!   runs that copy (as SYSTEM) to open it again after each restart. Never the copy in your user folder: a task
//!   running as SYSTEM from a folder you can write would let anything running as you take over the computer.
//!
//! `athena-connect setup-null --undo` removes the task and the copy (the device stays open until the next restart).

use std::path::PathBuf;
use std::process::Command;

/// The startup task's name in Task Scheduler.
pub const TASK: &str = "athena-connect null device";

/// `athena-connect setup-null [--undo]`.
pub fn setup(undo: bool) -> Result<(), String> {
    if !cfg!(windows) {
        println!("Only Windows needs this: commands here can already use /dev/null.");
        return Ok(());
    }
    if !undo && crate::sandbox::null_device_open() && task_exists() {
        println!("Already set up: commands in the sandbox can use NUL, and a startup task keeps it that way after a restart.");
        return Ok(());
    }
    if elevated() {
        return if undo { remove() } else { install() };
    }
    // Ask Windows for administrator approval (the UAC prompt) and run this again with it.
    println!("Asking Windows for administrator approval…");
    let me = std::env::current_exe().map_err(|e| format!("couldn't find athena-connect itself: {e}"))?;
    let args = if undo { "'setup-null','--undo'" } else { "'setup-null'" };
    let script = format!("$p = Start-Process -FilePath '{}' -ArgumentList {args} -Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode", me.display().to_string().replace('\'', "''"));
    let status = Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &script]).status().map_err(|e| format!("couldn't ask for administrator approval: {e}"))?;
    if !status.success() && !undo && !crate::sandbox::null_device_open() {
        return Err("it wasn't approved, or didn't work (nothing was changed). Try again, or run athena-connect setup-null from a terminal opened as administrator".into());
    }
    report(undo);
    Ok(())
}

/// What's in place now, in plain words.
fn report(undo: bool) {
    let open = crate::sandbox::null_device_open();
    let task = task_exists();
    if undo {
        println!("{}", if task { "The startup task is still there (removing it wasn't approved, or didn't work)." } else { "Removed the startup task and athena-connect's copy in Program Files. Commands can use NUL until the next restart." });
    } else if open && task {
        println!("Done: commands in the sandbox can use NUL now, and a startup task opens it again after each restart.");
    } else if open {
        println!("Commands in the sandbox can use NUL now, but the startup task couldn't be added, so run this again after a restart.");
    } else {
        println!("Commands in the sandbox still can't use NUL.");
    }
}

/// Running as administrator: the null device's permissions can be changed.
fn elevated() -> bool {
    Command::new("net").arg("session").output().map(|o| o.status.success()).unwrap_or(false)
}

fn install() -> Result<(), String> {
    crate::sandbox::open_null_device()?;
    let copy = protected_copy()?;
    let action = format!("\"{}\" __open-null", copy.display());
    run(Command::new("schtasks").args(["/Create", "/TN", TASK, "/TR", &action, "/SC", "ONSTART", "/RU", "SYSTEM", "/RL", "HIGHEST", "/F"]), "adding the startup task")?;
    report(false);
    Ok(())
}

fn remove() -> Result<(), String> {
    if task_exists() {
        run(Command::new("schtasks").args(["/Delete", "/TN", TASK, "/F"]), "removing the startup task")?;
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

fn program_files() -> Option<PathBuf> {
    std::env::var_os("ProgramW6432").or_else(|| std::env::var_os("ProgramFiles")).map(|p| PathBuf::from(p).join("athena-connect"))
}

fn task_exists() -> bool {
    Command::new("schtasks").args(["/Query", "/TN", TASK]).output().map(|o| o.status.success()).unwrap_or(false)
}

fn run(cmd: &mut Command, what: &str) -> Result<(), String> {
    let out = cmd.output().map_err(|e| format!("{what} failed: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let said = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    Err(format!("{what} failed: {}", said.trim()))
}
