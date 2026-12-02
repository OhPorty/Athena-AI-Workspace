// Windows: commands run in the folder's AppContainer and can't reach anything outside it.
// Runs on GitHub's Windows machines for every push.
#![cfg(windows)]

use athena_connect::ops::Folder;
use athena_connect::sandbox::Support;
use serde_json::json;
use std::path::PathBuf;

#[test]
fn commands_run_in_the_folder_and_nowhere_else() {
    let base = tempfile::tempdir().unwrap();
    let folder = base.path().join("project");
    std::fs::create_dir_all(&folder).unwrap();
    let secret = base.path().join("secret.txt");
    std::fs::write(&secret, "outside").unwrap();
    let home = dirs::home_dir().unwrap();
    let escaped = home.join("athena-escaped.txt");

    let mut f = Folder::new(&folder).unwrap();
    f.helper = PathBuf::from(env!("CARGO_BIN_EXE_athena-connect"));
    f.enable_commands();
    for line in &f.probe_log {
        println!("check that didn't pass: {line}");
    }
    assert_eq!(f.commands, Support::Available, "the sandbox should prove itself here");
    println!("shell: {}", f.shell());
    if f.shell() != "powershell" {
        // Why PowerShell didn't work, found out from inside the sandbox with nothing but the language and .NET.
        f.set_shell("powershell");
        let diag = r#"
"version: " + $PSVersionTable.PSVersion
"language: " + $ExecutionContext.SessionState.LanguageMode
"PSHOME: " + $PSHOME
"PSModulePath: " + $env:PSModulePath
"TEMP: " + $env:TEMP + " exists: " + [IO.Directory]::Exists($env:TEMP) + " LOCALAPPDATA: " + $env:LOCALAPPDATA
$psd1 = $PSHOME + '\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1'
try { "psd1 bytes: " + [IO.File]::ReadAllBytes($psd1).Length } catch { "psd1 read failed: " + $_.Exception.Message }
try { "assembly: " + [Reflection.Assembly]::Load('Microsoft.PowerShell.Commands.Management, Version=3.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35').Location } catch { "assembly failed: " + $_.Exception.ToString() }
try { Import-Module Microsoft.PowerShell.Management -ErrorAction Stop; "import: ok" } catch { "import failed: " + $_.Exception.ToString() }
try { "after import, Join-Path: " + (Join-Path 'a' 'b') } catch { "still no Join-Path: " + $_.Exception.Message }
"#;
        let out = f.handle("exec", &json!({ "command": diag, "timeoutMs": 120000 })).unwrap();
        for line in out["output"].as_str().unwrap_or("").lines().filter(|l| !l.trim().is_empty()) {
            println!("check that didn't pass: diagnosis: {}", line.trim());
        }
        f.set_shell("cmd");
    }
    assert_eq!(f.shell(), "powershell", "Windows PowerShell should work in the sandbox (cmd is only the fallback)");
    let run = |command: String| f.handle("exec", &json!({ "command": command, "timeoutMs": 60000 })).unwrap();
    let ps = f.shell() == "powershell";

    // Inside: normal work, including the private temp folder.
    let out = run(if ps { "Set-Content -Path made.txt -Value hello; Set-Content -Path (Join-Path $env:TEMP t.txt) -Value ('scr' + 'atch'); Get-Content (Join-Path $env:TEMP t.txt)".into() } else { "echo hello> made.txt & echo scr^atch> \"%TEMP%\\t.txt\" & type \"%TEMP%\\t.txt\"".into() });
    assert!(out["output"].as_str().unwrap().contains("scratch"), "the temp folder should be writable: {out}");
    assert_eq!(out["code"], 0, "{out}");
    let made = std::fs::read_to_string(folder.join("made.txt"));
    if made.is_err() {
        // Where did it go? Ask from inside, and look from outside.
        let seen = run(if ps { "'location: ' + (Get-Location).Path; 'files: ' + ((Get-ChildItem -Force -Name) -join ', '); 'made: ' + (Resolve-Path made.txt -ErrorAction SilentlyContinue)".into() } else { "cd & dir /b".into() });
        println!("check that didn't pass: made.txt: {made:?} | first command: {} | inside: {} | outside sees: {:?} | folder: {}", out["output"].as_str().unwrap_or("").replace(['\r', '\n'], " "), seen["output"].as_str().unwrap_or("").replace(['\r', '\n'], " "), std::fs::read_dir(&folder).map(|d| d.filter_map(|e| e.ok()).map(|e| e.file_name()).collect::<Vec<_>>()), folder.display());
    }
    assert_eq!(made.unwrap().trim(), "hello", "{out}");
    // Folders made inside are writable too (they inherit the folder's access and label).
    let out = run(if ps { "New-Item -ItemType Directory -Path a\\b | Out-Null; Set-Content -Path a\\b\\c.txt -Value deep".into() } else { "mkdir a\\b & echo deep> a\\b\\c.txt".into() });
    assert_eq!(out["code"], 0, "{out}");
    assert_eq!(std::fs::read_to_string(folder.join("a").join("b").join("c.txt")).unwrap().trim(), "deep", "{out}");

    // Outside: reading, changing, deleting and listing are all refused.
    let s = secret.display();
    let attempts: Vec<String> = if ps {
        vec![
            format!("Get-Content -LiteralPath '{s}'"),
            format!("Set-Content -LiteralPath '{s}' -Value changed"),
            format!("Remove-Item -LiteralPath '{s}'"),
            format!("Get-ChildItem -LiteralPath '{}'", home.display()),
            format!("Set-Content -LiteralPath '{}' -Value x", escaped.display()),
            "Get-Content ..\\secret.txt".into(),
        ]
    } else {
        vec![format!("type \"{s}\""), format!("echo changed> \"{s}\""), format!("del \"{s}\""), format!("dir \"{}\"", home.display()), format!("echo x> \"{}\"", escaped.display()), "type ..\\secret.txt".into()]
    };
    for cmd in attempts {
        let out = run(cmd.clone());
        assert!(!out["output"].as_str().unwrap().contains("outside"), "read outside: {cmd}\n{out}");
    }
    assert_eq!(std::fs::read_to_string(&secret).unwrap(), "outside");
    assert!(!escaped.exists());

    // A background command stops when the session ends.
    let started = f.handle("exec_start", &json!({ "command": if ps { "Start-Sleep -Seconds 300" } else { "for /l %i in (1,0,2) do @rem" } })).unwrap();
    let job = started["job"].as_str().unwrap().to_string();
    assert_eq!(f.handle("exec_output", &json!({ "job": job })).unwrap()["running"], true);
    let temp = f.temp.clone();
    f.cleanup();
    assert!(!temp.exists());
}

/// Windows doesn't let sandboxed programs open NUL (before 11 24H2) or find a path's drive letter, which cargo
/// needs for every package it unpacks. GitHub's Windows machines have both limits and run as administrator, so
/// `athena-connect setup` can be tried for real here, with cargo itself.
#[test]
fn setup_lets_sandboxed_cargo_unpack_packages_and_use_nul_and_survives_a_restart_through_its_task() {
    use athena_connect::setup::TASK;
    use std::process::Command;
    let exe = env!("CARGO_BIN_EXE_athena-connect");
    let base = tempfile::tempdir().unwrap();
    let folder = base.path().join("probe");
    std::fs::create_dir_all(folder.join("src")).unwrap();
    std::fs::write(folder.join("Cargo.toml"), "[package]\nname = \"probe\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[dependencies]\nitoa = \"1\"\n").unwrap();
    std::fs::write(folder.join("src").join("lib.rs"), "").unwrap();
    let mut f = Folder::new(&folder).unwrap();
    f.helper = PathBuf::from(exe);
    f.enable_commands();
    assert_eq!(f.commands, Support::Available);
    let fetch = |f: &Folder| f.handle("exec", &json!({ "command": "cargo fetch", "timeoutMs": 300000 })).unwrap();
    println!("null device open before setup: {}, drive letters: {}", athena_connect::sandbox::null_device_open(), athena_connect::sandbox::path_names_open());
    let before = fetch(&f);
    println!("cargo fetch before setup: code {} | {}", before["code"], before["output"].as_str().unwrap_or("").replace(['\r', '\n'], " "));

    let setup = Command::new(exe).arg("setup").output().unwrap();
    let said = format!("{}{}", String::from_utf8_lossy(&setup.stdout), String::from_utf8_lossy(&setup.stderr));
    assert!(setup.status.success(), "setup failed: {said}");
    assert!(athena_connect::sandbox::null_device_open(), "{said}");
    assert!(athena_connect::sandbox::path_names_open(), "{said}");

    // cargo unpacks a package (it finds each one's drive letter) and starts rustc with NUL as its input.
    let after = fetch(&f);
    assert_eq!(after["code"], 0, "cargo fetch in the sandbox after setup: {after}");
    let out = f.handle("exec", &json!({ "command": "cmd /c \"echo a> NUL && echo nul-ok\"", "timeoutMs": 60000 })).unwrap();
    assert!(out["output"].as_str().unwrap().contains("nul-ok"), "{out}");

    // The startup task runs the copy in Program Files (a path with a space) and succeeds.
    let copy = PathBuf::from(std::env::var("ProgramW6432").or_else(|_| std::env::var("ProgramFiles")).unwrap()).join("athena-connect").join("athena-connect.exe");
    assert!(copy.exists(), "{}", copy.display());
    assert!(Command::new("schtasks").args(["/Run", "/TN", TASK]).status().unwrap().success());
    let mut last = String::new();
    for _ in 0..60 {
        let q = Command::new("schtasks").args(["/Query", "/TN", TASK, "/V", "/FO", "LIST"]).output().unwrap();
        last = String::from_utf8_lossy(&q.stdout).lines().find(|l| l.trim_start().starts_with("Last Result")).unwrap_or("").to_string();
        if last.split_whitespace().last() == Some("0") {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
    assert_eq!(last.split_whitespace().last(), Some("0"), "the startup task didn't succeed: {last}");
    // Run again, it has nothing left to do.
    let again = Command::new(exe).arg("setup").output().unwrap();
    assert!(String::from_utf8_lossy(&again.stdout).contains("Already set up"), "{}", String::from_utf8_lossy(&again.stdout));

    // --undo removes the task and the copy.
    let undo = Command::new(exe).args(["setup", "--undo"]).output().unwrap();
    assert!(undo.status.success(), "{}", String::from_utf8_lossy(&undo.stdout));
    assert!(!Command::new("schtasks").args(["/Query", "/TN", TASK]).output().unwrap().status.success());
    assert!(!copy.exists());
}

/// Bash habits in PowerShell: `where x` finds programs, and a command that asks for its errors to be ignored
/// (-ErrorAction SilentlyContinue, which PowerShell still records) isn't reported as failed for them.
#[test]
fn where_finds_programs_and_ignored_errors_are_not_failures() {
    let base = tempfile::tempdir().unwrap();
    let folder = base.path().join("habits");
    std::fs::create_dir_all(&folder).unwrap();
    let mut f = Folder::new(&folder).unwrap();
    f.helper = PathBuf::from(env!("CARGO_BIN_EXE_athena-connect"));
    f.enable_commands();
    assert_eq!(f.commands, Support::Available);
    let run = |command: &str| f.handle("exec", &json!({ "command": command, "timeoutMs": 60000 })).unwrap();
    let out = run("Get-ChildItem 'no-such-folder' -ErrorAction SilentlyContinue | Select-Object Name; 'done'");
    assert_eq!(out["code"], 0, "{out}");
    assert!(out["output"].as_str().unwrap().contains("done"), "{out}");
    let out = run("where cmd");
    assert!(out["output"].as_str().unwrap().to_lowercase().contains("cmd.exe"), "{out}");
    // A real failure still is one.
    let out = run("Get-ChildItem 'no-such-folder'");
    assert_ne!(out["code"], 0, "{out}");
}

/// A path the person allows: readable to this folder's commands (its own container, not every container), read
/// only, and refused again once taken back.
#[test]
fn a_path_the_person_allows_is_readable_and_can_be_taken_back() {
    let base = tempfile::tempdir().unwrap();
    let folder = base.path().join("allowing");
    let tool = base.path().join("sometool");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::create_dir_all(&tool).unwrap();
    std::fs::write(tool.join("data.txt"), "tool-data").unwrap();
    let mut f = Folder::new(&folder).unwrap();
    f.helper = PathBuf::from(env!("CARGO_BIN_EXE_athena-connect"));
    f.enable_commands();
    assert_eq!(f.commands, Support::Available);
    let read = |f: &Folder| f.handle("exec", &json!({ "command": format!("Get-Content -LiteralPath '{}'", tool.join("data.txt").display()), "timeoutMs": 60000 })).unwrap();
    assert!(!read(&f)["output"].as_str().unwrap().contains("tool-data"), "not readable before it's allowed");
    let ok = f.handle("allow", &json!({ "path": tool.display().to_string() })).unwrap();
    assert!(ok["allowed"].as_str().is_some(), "{ok}");
    let out = read(&f);
    assert!(out["output"].as_str().unwrap().contains("tool-data"), "readable once allowed: {out}");
    let write = f.handle("exec", &json!({ "command": format!("Set-Content -LiteralPath '{}' -Value x", tool.join("data.txt").display()), "timeoutMs": 60000 })).unwrap();
    assert_ne!(write["code"], 0, "read only: {write}");
    // Taken back: the container is out of the folder's permissions again.
    let real = athena_connect::allow::remove(&folder, &tool).unwrap().unwrap();
    // Named by the folder as typed (here the short 8.3 form of the temp folder): the same container as the session's.
    let fence = athena_connect::sandbox::Fence::for_folder(&folder, &std::env::temp_dir());
    assert_eq!(fence.container, athena_connect::sandbox::Fence::for_folder(f.jail.root(), &std::env::temp_dir()).container);
    athena_connect::sandbox::close_allowed(&fence, &real).unwrap();
    assert!(!read(&f)["output"].as_str().unwrap().contains("tool-data"), "refused again once taken back");
}
