// What Athena asks the connector to do: every path stays inside the folder.
#![cfg(target_os = "linux")]

use athena_connect::ops::Folder;
use serde_json::json;
use std::path::PathBuf;

fn setup() -> (tempfile::TempDir, PathBuf, Folder) {
    let base = tempfile::tempdir().unwrap();
    let folder = base.path().join("project");
    std::fs::create_dir_all(folder.join("src")).unwrap();
    std::fs::write(folder.join("src/main.rs"), "fn main() {}\n").unwrap();
    std::fs::write(base.path().join("secret.txt"), "outside").unwrap();
    let mut f = Folder::new(&folder).unwrap();
    f.helper = PathBuf::from(env!("CARGO_BIN_EXE_athena-connect"));
    f.enable_commands();
    assert_eq!(f.commands, athena_connect::sandbox::Support::Available, "the sandbox should prove itself here");
    (base, folder, f)
}

#[test]
fn file_operations_stay_in_the_folder() {
    let (base, folder, f) = setup();
    let read = f.handle("read", &json!({ "path": "src/main.rs" })).unwrap();
    assert_eq!(read["text"], "fn main() {}\n");

    for path in ["../secret.txt", base.path().join("secret.txt").to_str().unwrap(), "/etc/passwd", "src/../../secret.txt"] {
        assert!(f.handle("read", &json!({ "path": path })).is_err(), "read {path}");
        assert!(f.handle("write", &json!({ "path": path, "text": "x" })).is_err(), "write {path}");
        assert!(f.handle("stat", &json!({ "path": path })).is_err(), "stat {path}");
        assert!(f.handle("glob", &json!({ "path": path, "pattern": "*" })).is_err(), "glob {path}");
        assert!(f.handle("grep", &json!({ "path": path, "pattern": "o" })).is_err(), "grep {path}");
    }
    assert_eq!(std::fs::read_to_string(base.path().join("secret.txt")).unwrap(), "outside");

    // A link inside the folder that points out of it is refused too.
    std::os::unix::fs::symlink(base.path().join("secret.txt"), folder.join("link.txt")).unwrap();
    assert!(f.handle("read", &json!({ "path": "link.txt" })).is_err());
    assert!(f.handle("write", &json!({ "path": "link.txt", "text": "x" })).is_err());
    assert_eq!(std::fs::read_to_string(base.path().join("secret.txt")).unwrap(), "outside");
    f.cleanup();
}

#[test]
fn writes_refuse_a_file_changed_since_it_was_read() {
    let (_base, folder, f) = setup();
    let read = f.handle("read", &json!({ "path": "src/main.rs" })).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    std::fs::write(folder.join("src/main.rs"), "fn main() { changed() }\n").unwrap();
    assert!(f.handle("write", &json!({ "path": "src/main.rs", "text": "x", "expectMtime": read["mtime"] })).is_err());
    let w = f.handle("write", &json!({ "path": "new/dir/a.txt", "text": "hi" })).unwrap();
    assert_eq!(w["path"], "new/dir/a.txt");
    assert_eq!(std::fs::read_to_string(folder.join("new/dir/a.txt")).unwrap(), "hi");
    f.cleanup();
}

#[test]
fn glob_and_grep_find_files_inside() {
    let (_base, _folder, f) = setup();
    let g = f.handle("glob", &json!({ "pattern": "**/*.rs" })).unwrap();
    assert!(g.to_string().contains("src/main.rs"), "{g}");
    let r = f.handle("grep", &json!({ "pattern": "fn main" })).unwrap();
    assert!(r.to_string().contains("src/main.rs"), "{r}");
    f.cleanup();
}

#[test]
fn commands_run_confined() {
    let (base, folder, f) = setup();
    let ok = f.handle("exec", &json!({ "command": "echo hi > made.txt && cat made.txt" })).unwrap();
    assert_eq!(ok["code"], 0, "{ok}");
    assert!(folder.join("made.txt").exists());
    let out = f.handle("exec", &json!({ "command": format!("cat {0}/secret.txt; echo x > {0}/secret.txt", base.path().display()) })).unwrap();
    assert!(!out["output"].as_str().unwrap().contains("outside"), "{out}");
    assert_eq!(std::fs::read_to_string(base.path().join("secret.txt")).unwrap(), "outside");

    let started = f.handle("exec_start", &json!({ "command": "sleep 30" })).unwrap();
    let job = started["job"].as_str().unwrap().to_string();
    assert_eq!(f.handle("exec_output", &json!({ "job": job })).unwrap()["running"], true);
    f.handle("exec_kill", &json!({ "job": job })).unwrap();
    assert_eq!(f.handle("exec_output", &json!({ "job": job })).unwrap()["running"], false);
    let temp = f.temp.clone();
    f.cleanup();
    assert!(!temp.exists());
}

#[test]
fn commands_stay_off_when_the_sandbox_does_not_hold() {
    let base = tempfile::tempdir().unwrap();
    let folder = base.path().join("project");
    std::fs::create_dir_all(&folder).unwrap();
    // A stand-in helper that runs commands without any confinement: the check must catch it.
    let fake = base.path().join("unconfined-helper");
    std::fs::write(&fake, "#!/bin/sh\nexec /bin/sh -c \"$3\"\n").unwrap();
    std::process::Command::new("chmod").arg("755").arg(&fake).status().unwrap();
    let mut f = Folder::new(&folder).unwrap();
    f.helper = fake;
    f.enable_commands();
    match &f.commands {
        athena_connect::sandbox::Support::Unavailable(why) => assert!(why.contains("outside the folder"), "{why}"),
        other => panic!("commands were turned on with a leaky sandbox: {other:?}"),
    }
    assert!(f.handle("exec", &json!({ "command": "echo hi" })).is_err());
    f.cleanup();
}

/// The start-up self-check: programs installed on this computer that commands can't reach are named as such (never
/// as missing). Here everything on PATH that commands can reach isn't listed.
#[test]
fn the_self_check_names_only_what_the_sandbox_cannot_reach() {
    let (_base, _folder, f) = setup();
    let unreachable = f.unreachable();
    println!("installed but out of reach: {unreachable:?}");
    // git is on every machine these tests run on, and its folder (/usr/bin) is readable to commands.
    assert!(!unreachable.iter().any(|(p, _)| p == "git"), "{unreachable:?}");
}

/// A path the person allows (the model asks; Athena asks the person; the connector checks and opens it): read only,
/// for this folder, remembered; taken back with disallow. A secret store is refused whoever approves.
#[test]
fn a_path_the_person_allows_is_readable_and_can_be_taken_back() {
    let config = tempfile::tempdir().unwrap();
    std::env::set_var("XDG_CONFIG_HOME", config.path()); // keep this test's list out of the real config folder
    let (base, folder, f) = setup();
    let tool = base.path().join("sometool");
    std::fs::create_dir_all(&tool).unwrap();
    std::fs::write(tool.join("data.txt"), "tool-data").unwrap();
    let read = |f: &Folder| f.handle("exec", &json!({ "command": format!("cat {}/data.txt", tool.display()) })).unwrap();
    assert!(!read(&f)["output"].as_str().unwrap().contains("tool-data"), "not readable before it's allowed");

    let ok = f.handle("allow", &json!({ "path": tool.display().to_string() })).unwrap();
    assert!(ok["allowed"].as_str().unwrap().ends_with("sometool"), "{ok}");
    assert!(read(&f)["output"].as_str().unwrap().contains("tool-data"), "readable once allowed");
    let write = f.handle("exec", &json!({ "command": format!("echo x > {}/data.txt", tool.display()) })).unwrap();
    assert_ne!(write["code"], 0, "read only: {write}");
    assert_eq!(std::fs::read_to_string(tool.join("data.txt")).unwrap(), "tool-data");
    // Remembered for this folder: a new session there has it too.
    let again = Folder::new(&folder).unwrap();
    assert_eq!(athena_connect::allow::load(again.jail.root()).len(), 1);

    let secret = dirs::home_dir().unwrap().join(".ssh");
    if secret.exists() {
        let e = f.handle("allow", &json!({ "path": secret.display().to_string() })).unwrap_err();
        assert!(e.contains("credentials"), "{e}");
    }
    assert!(f.handle("allow", &json!({ "path": "/" })).is_err(), "never a whole drive");

    assert!(athena_connect::allow::remove(&folder, &tool).unwrap().is_some());
    assert!(athena_connect::allow::load(&folder).is_empty());
}

/// A folder's dependency cache lasts between sessions, and only that folder's commands can reach it: another
/// project's can't read or change what this one builds with.
#[test]
fn the_dependency_cache_lasts_between_sessions_and_is_the_folders_own() {
    let data = tempfile::tempdir().unwrap();
    std::env::set_var("XDG_DATA_HOME", data.path()); // keep this test's caches out of the real data folder
    let base = tempfile::tempdir().unwrap();
    let (a, b) = (base.path().join("a"), base.path().join("b"));
    std::fs::create_dir_all(&a).unwrap();
    std::fs::create_dir_all(&b).unwrap();
    let session = |folder: &std::path::Path| {
        let mut f = Folder::new(folder).unwrap();
        f.helper = PathBuf::from(env!("CARGO_BIN_EXE_athena-connect"));
        f.enable_commands();
        f
    };
    let first = session(&a);
    let out = first.handle("exec", &json!({ "command": "mkdir -p \"$CARGO_HOME/registry\" && echo cached > \"$CARGO_HOME/registry/mark\" && echo ok" })).unwrap();
    assert_eq!(out["code"], 0, "{out}");
    let cache = first.cache.clone();
    drop(first);
    let second = session(&a);
    assert_eq!(second.cache, cache);
    let out = second.handle("exec", &json!({ "command": "cat \"$CARGO_HOME/registry/mark\"" })).unwrap();
    assert!(out["output"].as_str().unwrap().contains("cached"), "the next session has it: {out}");
    let other = session(&b);
    assert_ne!(other.cache, cache);
    let mark = cache.join("cargo").join("registry").join("mark");
    let out = other.handle("exec", &json!({ "command": format!("cat '{}'; echo tampered > '{}'", mark.display(), mark.display()) })).unwrap();
    assert!(!out["output"].as_str().unwrap().contains("cached"), "another folder's commands can't read it: {out}");
    assert_eq!(std::fs::read_to_string(&mark).unwrap().trim(), "cached", "or change it");
}

#[test]
fn an_address_opened_to_the_browser_is_marked_where_a_program_prints_it() {
    use athena_connect::ops::mark_addresses;
    let mut opened = std::collections::HashMap::new();
    opened.insert(3500u16, 53500u16);
    let out = mark_addresses("Rail sim running at http://localhost:3500\nalso 127.0.0.1:3500 and http://localhost:8080 and localhost:35001", &opened);
    assert!(out.contains("http://localhost:3500 (in the person's browser: http://localhost:53500)"), "{out}");
    assert!(out.contains("127.0.0.1:3500 (in the person's browser: http://localhost:53500)"), "{out}");
    assert!(out.contains("http://localhost:8080 and"), "a port that wasn't opened stays as it is: {out}");
    assert!(out.contains("localhost:35001") && !out.contains("35001 (in"), "{out}");
    assert_eq!(mark_addresses("http://localhost:3500", &std::collections::HashMap::new()), "http://localhost:3500");
}

/// Athena's browser reaches a server the folder's commands run, through the connector, and nothing else on this
/// computer: a port held by another program is refused.
#[cfg(target_os = "linux")]
#[test]
fn a_server_the_folders_commands_run_can_be_opened_for_athenas_browser_and_nothing_else() {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD;
    let (_base, folder, f) = setup();
    if which("python3").is_none() {
        return;
    }
    // Not the folder's: a listener this test itself holds.
    let other = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let other_port = other.local_addr().unwrap().port();
    let e = f.handle("tcp_open", &json!({ "port": other_port })).unwrap_err();
    assert!(e.contains("Nothing this folder's commands run is listening"), "{e}");

    std::fs::write(folder.join("index.html"), "<h1>inside-ok</h1>").unwrap();
    let port = { let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap(); l.local_addr().unwrap().port() };
    let job = f.handle("exec_start", &json!({ "command": format!("python3 -m http.server {port} --bind 127.0.0.1") })).unwrap();
    let mut opened = None;
    for _ in 0..50 {
        if let Ok(v) = f.handle("tcp_open", &json!({ "port": port })) {
            opened = Some(v);
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    let stream = opened.expect("the folder's own server opens")["stream"].as_str().unwrap().to_string();
    f.handle("tcp_write", &json!({ "stream": stream, "data": b64.encode("GET /index.html HTTP/1.0\r\n\r\n") })).unwrap();
    let mut got = Vec::new();
    for _ in 0..20 {
        let r = f.handle("tcp_read", &json!({ "stream": stream, "waitMs": 2000 })).unwrap();
        got.extend(b64.decode(r["data"].as_str().unwrap()).unwrap());
        if r["closed"].as_bool().unwrap() {
            break;
        }
    }
    let text = String::from_utf8_lossy(&got);
    assert!(text.contains("200") && text.contains("inside-ok"), "{text}");
    f.handle("tcp_close", &json!({ "stream": stream })).unwrap();
    let _ = f.handle("exec_kill", &json!({ "job": job["job"] }));
    drop(other);
    f.cleanup();
}

#[cfg(target_os = "linux")]
fn which(program: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?).map(|d| d.join(program)).find(|p| p.is_file())
}
