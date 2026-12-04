// Real work in the sandbox, for every toolchain this machine has.
//
// The other tests prove commands can't get out of the folder; these find what ordinary work can't do in it.
// Windows' sandbox quietly refuses things developer tools rely on (the null device, drive-letter lookups, Visual
// Studio's records, MSYS start-up), and so far each was found only when someone's real task hit it. Here a small
// real project per toolchain is built, tested and installed into, inside the sandbox, the way Athena's model would.
//
// Run by the toolchains workflow: `cargo test --test toolchains -- --ignored --nocapture`. It reports, it doesn't
// judge: one line per step, which the workflow turns into a summary and annotations.
//   toolchain-result: <toolchain> | <step> | pass|fail|skip | <why: the end of what it printed>
// A toolchain this machine doesn't have is skipped, and says so.

use athena_connect::ops::Folder;
use athena_connect::sandbox::Support;
use serde_json::json;
use std::path::{Path, PathBuf};

/// One toolchain: what it needs on this machine, a small project, and the steps (Windows' command, then Unix's).
struct Case {
    name: &'static str,
    needs: &'static [&'static str],
    files: &'static [(&'static str, &'static str)],
    steps: &'static [(&'static str, &'static str, &'static str)],
    only: Option<&'static str>,
    /// Windows: a known gap, why (a failure there is reported as such, not as news).
    gap: Option<&'static str>,
}

const CASES: &[Case] = &[
    Case {
        name: "rust",
        needs: &["cargo"],
        files: &[
            ("Cargo.toml", "[package]\nname = \"probe\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[dependencies]\nitoa = \"1\"\n"),
            ("build.rs", "fn main() { println!(\"cargo:rerun-if-changed=build.rs\"); }\n"),
            ("src/main.rs", "fn main() { println!(\"{}\", itoa::Buffer::new().format(42)); }\n\n#[test]\nfn works() { assert_eq!(itoa::Buffer::new().format(1), \"1\"); }\n"),
        ],
        steps: &[("build (links, with a build script)", "cargo build", "cargo build"), ("test", "cargo test", "cargo test"), ("run", "cargo run -q", "cargo run -q")],
        only: None,
        gap: None,
    },
    Case {
        name: "rust-c",
        needs: &["cargo"],
        files: &[
            ("Cargo.toml", "[package]\nname = \"probe_c\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[build-dependencies]\ncc = \"1\"\n"),
            ("build.rs", "fn main() { cc::Build::new().file(\"add.c\").compile(\"add\"); }\n"),
            ("add.c", "int add(int a, int b) { return a + b; }\n"),
            ("src/main.rs", "extern \"C\" { fn add(a: i32, b: i32) -> i32; }\nfn main() { println!(\"{}\", unsafe { add(2, 3) }); }\n"),
        ],
        steps: &[("build (compiles C through cc)", "cargo build", "cargo build"), ("run", "cargo run -q", "cargo run -q")],
        only: None,
        gap: None,
    },
    // Every program a command starts can read its own /proc entries (.NET needs them), and sees only this command's
    // processes, not the rest of the computer's.
    Case {
        name: "own-proc",
        needs: &[],
        files: &[],
        steps: &[(
            "a child reads its own /proc, and sees only its own processes",
            "",
            "bash -c 'head -1 /proc/self/status' && n=$(ls -d /proc/[0-9]* | wc -l) && echo \"processes visible: $n\" && [ \"$n\" -lt 20 ]",
        )],
        only: Some("unix"),
        gap: None,
    },
    Case {
        name: "git",
        needs: &["git"],
        files: &[("readme.txt", "hello\n")],
        steps: &[
            ("init", "git init -q", "git init -q"),
            ("commit", "git add readme.txt; git -c user.name=t -c user.email=t@example.com commit -q -m first", "git add readme.txt && git -c user.name=t -c user.email=t@example.com commit -q -m first"),
            ("status and log", "git status --short; git log --oneline", "git status --short && git log --oneline"),
            ("diff", "Add-Content readme.txt more; git diff --stat", "echo more >> readme.txt && git diff --stat"),
        ],
        only: None,
        gap: None,
    },
    Case {
        name: "git-hook",
        needs: &["git"],
        files: &[("hooks/pre-commit", "#!/bin/sh\necho hook-ran\n"), ("a.txt", "a\n")],
        steps: &[
            ("init", "git init -q", "git init -q"),
            ("commit runs a shell hook", "git add a.txt; git -c core.hooksPath=hooks -c user.name=t -c user.email=t@example.com commit -q -m first", "git add a.txt && git -c core.hooksPath=hooks -c user.name=t -c user.email=t@example.com commit -q -m first"),
        ],
        only: None,
        gap: Some("MSYS programs (Git's sh) can't start in an AppContainer until msys2-runtime #403 / git-for-windows/msys2-runtime #148 are released"),
    },
    Case {
        name: "python",
        needs: &["python"],
        files: &[("probe.py", "import subprocess, sys, os, tempfile\nsubprocess.run([sys.executable, '-c', 'print(1)'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=True)\nwith tempfile.TemporaryDirectory() as d:\n    open(os.path.join(d, 'x'), 'w').write('x')\nprint('python-ok', os.path.realpath('.'))\n")],
        steps: &[
            ("script with subprocess, DEVNULL, tempfile, realpath", "python probe.py", "python3 probe.py"),
            // Windows: in two steps. `python -m venv` runs ensurepip without PYTHONPATH, so without the sitecustomize
            // that lets Python use its private temp folders in the sandbox (see the python-venv-with-pip gap).
            ("make a venv", "python -m venv --without-pip .venv; .venv\\Scripts\\python -m ensurepip --upgrade --default-pip", "python3 -m venv .venv"),
            ("pip install into it", ".venv\\Scripts\\python -m pip install -q six", ".venv/bin/python -m pip install -q six"),
            ("use it", ".venv\\Scripts\\python -c \"import six; print('six', six.__version__)\"", ".venv/bin/python -c \"import six; print('six', six.__version__)\""),
        ],
        only: None,
        gap: None,
    },
    Case {
        name: "node",
        needs: &["node", "npm"],
        files: &[
            ("package.json", "{\"name\":\"probe\",\"version\":\"1.0.0\",\"private\":true,\"scripts\":{\"test\":\"node index.js\"},\"dependencies\":{\"is-number\":\"7.0.0\"}}\n"),
            ("index.js", "const isNumber = require('is-number');\nconst { execFileSync } = require('child_process');\nexecFileSync(process.execPath, ['-e', '1'], { stdio: 'ignore' });\nconsole.log('node-ok', isNumber(5), require('fs').realpathSync('.'));\n"),
        ],
        steps: &[("npm install", "npm install --no-audit --no-fund", "npm install --no-audit --no-fund"), ("npm test (spawns node)", "npm test", "npm test")],
        only: None,
        gap: None,
    },
    Case {
        name: "dotnet",
        needs: &["dotnet"],
        files: &[],
        steps: &[("new console app", "dotnet new console -o app --force", "dotnet new console -o app --force"), ("build", "dotnet build app", "dotnet build app"), ("run", "dotnet run --project app", "dotnet run --project app")],
        only: None,
        gap: None,
    },
    Case {
        name: "go",
        needs: &["go"],
        files: &[("go.mod", "module probe\n\ngo 1.21\n"), ("main.go", "package main\n\nimport (\n\t\"fmt\"\n\t\"os/exec\"\n)\n\nfunc main() {\n\t_ = exec.Command(\"go\", \"version\").Run()\n\tfmt.Println(\"go-ok\")\n}\n"), ("main_test.go", "package main\n\nimport \"testing\"\n\nfunc TestOk(t *testing.T) {}\n")],
        steps: &[("build", "go build -o probe.exe .", "go build -o probe ."), ("test", "go test ./...", "go test ./...")],
        only: None,
        gap: None,
    },
    Case {
        name: "cmake-c",
        needs: &["cmake"],
        files: &[("CMakeLists.txt", "cmake_minimum_required(VERSION 3.10)\nproject(probe C)\nadd_executable(probe main.c)\n"), ("main.c", "#include <stdio.h>\nint main(void) { printf(\"c-ok\\n\"); return 0; }\n")],
        steps: &[("configure (finds a C compiler)", "cmake -S . -B build", "cmake -S . -B build"), ("build", "cmake --build build", "cmake --build build")],
        only: None,
        gap: None,
    },
    // Not a toolchain: where Node and npm are, as seen from inside the sandbox (npm wasn't found there).
    Case {
        name: "diagnose-node",
        needs: &["node"],
        files: &[],
        steps: &[("where node and npm are", "'PATH entries with node:'; $env:PATH -split ';' | Where-Object { $_ -match 'node' }; 'found:'; Get-Command node, npm, npm.cmd, npm.ps1 -All -ErrorAction SilentlyContinue | ForEach-Object { $_.Source }; 'readable:'; Get-Command node -ErrorAction SilentlyContinue | ForEach-Object { Get-ChildItem (Split-Path $_.Source) -Name -ErrorAction SilentlyContinue | Select-Object -First 15 }", "")],
        only: Some("windows"),
        gap: None,
    },
    // Not a toolchain: a venv's Python and ensurepip one step at a time, seen from inside the sandbox (making a venv
    // fails there, and venv hides what ensurepip said).
    Case {
        name: "diagnose-python",
        needs: &["python"],
        files: &[],
        steps: &[
            ("venv without pip", "python -m venv --without-pip .v", ""),
            ("its Python: start-up file, private temp folder", ".v\\Scripts\\python -c \"import sys, os, tempfile; print('prefix', sys.prefix, 'isolated', sys.flags.isolated); print('PYTHONPATH', os.environ.get('PYTHONPATH')); import sitecustomize; print('site', sitecustomize.__file__); d = tempfile.mkdtemp(); open(os.path.join(d, 'x'), 'w').write('x'); print('temp ok', d)\"", ""),
            ("ensurepip, with what it says", ".v\\Scripts\\python -m ensurepip --upgrade --default-pip", ""),
            ("a second venv without pip", "python -m venv --without-pip .w", ""),
            ("ensurepip through its real path (as venv runs it)", "$real = python -c \"import os; print(os.path.realpath(r'.w\\Scripts\\python.exe'))\"; \"real path: $real\"; & $real -c \"import sys; print('started', sys.executable, sys.prefix)\"; & $real -m ensurepip --upgrade --default-pip", ""),
        ],
        only: Some("windows"),
        gap: None,
    },
    Case {
        name: "python-venv-with-pip",
        needs: &["python"],
        files: &[],
        steps: &[("python -m venv (with pip, in one step)", "python -m venv .venv", "")],
        only: Some("windows"),
        gap: Some("venv runs ensurepip without PYTHONPATH, so Python's private temp folders (cpython#134587) can't be fixed for it; two steps work: venv --without-pip, then the venv's python -m ensurepip"),
    },
    Case {
        name: "msys",
        needs: &["git"],
        files: &[],
        // Git for Windows' sh.exe sits in usr\bin under Git's own folder, however many folders up from git.exe that is.
        steps: &[("Git for Windows' sh (MSYS)", "$d = Split-Path (Get-Command git).Source; while ($d -and -not (Test-Path (Join-Path $d 'usr\\bin\\sh.exe'))) { $d = Split-Path $d }; & (Join-Path $d 'usr\\bin\\sh.exe') -c 'echo msys-ok'", "")],
        only: Some("windows"),
        gap: Some("MSYS programs (Git's sh) can't start in an AppContainer until msys2-runtime #403 / git-for-windows/msys2-runtime #148 are released"),
    },
];

#[test]
#[ignore = "real toolchains, long: run by the toolchains workflow"]
fn real_work_in_the_sandbox() {
    let exe = env!("CARGO_BIN_EXE_athena-connect");
    // As a person would have it after `athena-connect setup` (this machine runs as administrator, and Linux's sudo
    // needs no password here).
    let setup = std::process::Command::new(exe).arg("setup").output().unwrap();
    println!("setup: {} {}", String::from_utf8_lossy(&setup.stdout).trim(), String::from_utf8_lossy(&setup.stderr).trim());
    let helper = athena_connect::setup::helper_for(PathBuf::from(exe));
    println!("sandbox helper: {}", helper.display());
    let base = tempfile::tempdir().unwrap();
    let os = if cfg!(windows) { "windows" } else { "unix" };
    let (mut passed, mut failed, mut skipped) = (0, 0, 0);
    for case in CASES {
        if case.only.is_some_and(|o| o != os) {
            continue;
        }
        if let Some(missing) = case.needs.iter().find(|p| !on_path(p)) {
            report(case.name, "-", "skip", &format!("this machine has no {missing}"));
            skipped += 1;
            continue;
        }
        let folder = base.path().join(case.name);
        for (path, text) in case.files {
            let p = folder.join(path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, text).unwrap();
            executable(&p);
        }
        std::fs::create_dir_all(&folder).unwrap();
        let mut f = Folder::new(&folder).unwrap();
        f.helper = helper.clone();
        f.enable_commands();
        if f.commands != Support::Available {
            report(case.name, "-", "fail", &format!("commands are off: {:?}", f.commands));
            failed += 1;
            continue;
        }
        let mut broken = false;
        for (step, windows, unix) in case.steps {
            if broken {
                report(case.name, step, "skip", "an earlier step failed");
                skipped += 1;
                continue;
            }
            let command = if cfg!(windows) { windows } else { unix };
            let out = f.handle("exec", &json!({ "command": command, "timeoutMs": 900_000 })).unwrap_or_else(|e| json!({ "code": -1, "output": e, "timedOut": false }));
            let said = out["output"].as_str().unwrap_or("").to_string();
            if out["code"] == 0 && out["timedOut"] != true {
                report(case.name, step, "pass", &tail(&said, if case.name.starts_with("diagnose") { 40 } else { 3 }));
                passed += 1;
            } else {
                let why = if out["timedOut"] == true { format!("timed out. {}", tail(&said, 30)) } else { format!("exit {}. {}", out["code"], tail(&said, 30)) };
                match case.gap.filter(|_| cfg!(windows)) {
                    Some(known) => report(case.name, step, "known-gap", &format!("{known}. {why}")),
                    None => report(case.name, step, "fail", &why),
                }
                failed += 1;
                broken = true;
            }
        }
    }
    println!("toolchain-summary: {passed} passed, {failed} failed, {skipped} skipped");
}

/// One result line for the workflow (one line: line breaks become " ⏎ ").
fn report(case: &str, step: &str, result: &str, why: &str) {
    let why: String = why.replace(['\r'], "").replace('\n', " ⏎ ").chars().take(1500).collect();
    println!("toolchain-result: {case} | {step} | {result} | {why}");
}

/// The last `n` non-empty lines of what a command printed.
fn tail(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.lines().map(str::trim_end).filter(|l| !l.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

/// Whether this machine has a program on PATH (outside the sandbox).
fn on_path(program: &str) -> bool {
    let exts: Vec<String> = if cfg!(windows) { std::env::var("PATHEXT").unwrap_or(".EXE;.CMD;.BAT".into()).split(';').map(|e| e.to_lowercase()).collect() } else { vec![String::new()] };
    let names: Vec<String> = if program == "python" && !cfg!(windows) { vec!["python3".into()] } else { vec![program.into()] };
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).any(|dir| names.iter().any(|n| exts.iter().any(|e| dir.join(format!("{n}{e}")).is_file())))
}

#[cfg(unix)]
fn executable(p: &Path) {
    use std::os::unix::fs::PermissionsExt;
    if p.to_string_lossy().contains("hooks") {
        let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755));
    }
}

#[cfg(not(unix))]
fn executable(_: &Path) {}

/// Can a person's browser reach a dev server started inside the sandbox? (Windows' loopback isolation keeps
/// AppContainers off localhost; whether that holds for connections INTO the container, and what lifts it, isn't
/// documented.) A server starts inside; this process, outside, connects to it: as is, with a loopback exemption for
/// the folder's container, and through the computer's own network address. Reports each as a toolchain-result line.
#[test]
#[ignore = "diagnostic: run by the toolchains workflow"]
fn diagnose_loopback_into_the_sandbox() {
    if !cfg!(windows) || !on_path("node") {
        return;
    }
    let exe = env!("CARGO_BIN_EXE_athena-connect");
    let base = tempfile::tempdir().unwrap();
    let folder = base.path().join("server");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("serve.js"), "const http = require('http');\nprocess.on('uncaughtException', (e) => { console.log('server error: ' + e.stack); });\nfor (const [host, port] of [['127.0.0.1', 3591], ['0.0.0.0', 3592]]) http.createServer((q, s) => s.end('inside-ok')).on('error', (e) => console.log('listen ' + host + ':' + port + ' failed: ' + e.message)).listen(port, host, () => console.log('listening on ' + host + ':' + port));\nsetInterval(() => {}, 1000);\n").unwrap();
    std::fs::write(folder.join("ask.js"), "require('http').get('http://127.0.0.1:3591', (r) => { let b = ''; r.on('data', (c) => b += c); r.on('end', () => console.log('answer: ' + b)); }).on('error', (e) => console.log('ask failed: ' + e.message));\n").unwrap();
    let mut f = Folder::new(&folder).unwrap();
    f.helper = athena_connect::setup::helper_for(PathBuf::from(exe));
    f.enable_commands();
    let started = f.handle("exec_start", &json!({ "command": "node serve.js" })).unwrap();
    // Wait (up to 30 s) until both listeners say they're up, or the server stops.
    let job = started["job"].as_str().unwrap_or("").to_string();
    let mut said = started["output"].as_str().unwrap_or("").to_string();
    let mut running = true;
    for _ in 0..60 {
        if said.matches("listening on").count() >= 2 || !running {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(500));
        let o = f.handle("exec_output", &json!({ "job": job })).unwrap();
        said.push_str(o["output"].as_str().unwrap_or(""));
        running = o["running"].as_bool().unwrap_or(false);
    }
    let up = said.matches("listening on").count() >= 2;
    report("diagnose-loopback", "server listening inside", if up { "pass" } else { "fail" }, &format!("running: {running}; said: {said}"));
    let netstat = std::process::Command::new("netstat").args(["-ano", "-p", "TCP"]).output().map(|o| String::from_utf8_lossy(&o.stdout).lines().filter(|l| l.contains(":3591") || l.contains(":3592")).collect::<Vec<_>>().join("\n")).unwrap_or_default();
    report("diagnose-loopback", "listeners seen from outside (netstat)", if netstat.contains("LISTENING") { "pass" } else { "fail" }, &netstat);
    let inside = f.handle("exec", &json!({ "command": "node ask.js", "timeoutMs": 30000 })).unwrap();
    report("diagnose-loopback", "reached from inside (node, same container)", if inside["output"].as_str().unwrap_or("").contains("inside-ok") { "pass" } else { "fail" }, inside["output"].as_str().unwrap_or(""));
    let get = |addr: &str| -> String {
        use std::io::{Read, Write};
        let sock: std::net::SocketAddr = addr.parse().unwrap();
        match std::net::TcpStream::connect_timeout(&sock, std::time::Duration::from_secs(4)) {
            Err(e) => format!("connect failed: {e}"),
            Ok(mut s) => {
                let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(4)));
                let _ = s.write_all(b"GET / HTTP/1.0\r\n\r\n");
                let mut buf = String::new();
                match s.read_to_string(&mut buf) {
                    Ok(_) if buf.contains("inside-ok") => "inside-ok".into(),
                    Ok(_) => format!("connected, but no answer: {buf}"),
                    Err(e) => format!("connected, then: {e}"),
                }
            }
        }
    };
    let lan = std::net::UdpSocket::bind("0.0.0.0:0").and_then(|u| u.connect("8.8.8.8:80").map(|_| u)).and_then(|u| u.local_addr()).map(|a| a.ip().to_string()).unwrap_or_else(|_| "127.0.0.1".into());
    let try_all = |when: &str| {
        for (what, addr) in [("127.0.0.1", "127.0.0.1:3591".to_string()), ("own network address", format!("{lan}:3592"))] {
            let r = get(&addr);
            report("diagnose-loopback", &format!("from outside via {what}, {when}"), if r == "inside-ok" { "pass" } else { "fail" }, &r);
        }
    };
    try_all("as is");
    let container = athena_connect::sandbox::Fence::for_folder(f.jail.root(), &std::env::temp_dir()).container.unwrap_or_default();
    let ex = std::process::Command::new("CheckNetIsolation").args(["LoopbackExempt", "-a", &format!("-n={container}")]).output().unwrap();
    report("diagnose-loopback", "loopback exemption added", if ex.status.success() { "pass" } else { "fail" }, &format!("{}{}", String::from_utf8_lossy(&ex.stdout), String::from_utf8_lossy(&ex.stderr)));
    std::thread::sleep(std::time::Duration::from_secs(2));
    try_all("with the exemption");
    let _ = std::process::Command::new("CheckNetIsolation").args(["LoopbackExempt", "-d", &format!("-n={container}")]).output();
    let o = f.handle("exec_output", &json!({ "job": job })).unwrap_or_default();
    report("diagnose-loopback", "server's later output", "pass", o["output"].as_str().unwrap_or(""));
    let _ = f.handle("exec_kill", &json!({ "job": job }));
}
