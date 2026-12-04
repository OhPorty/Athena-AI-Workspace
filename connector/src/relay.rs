//! A dev server started inside the sandbox, opened to this computer's browser (Windows).
//!
//! Windows keeps every connection from the rest of the computer out of an AppContainer: a server a command starts
//! inside listens, and answers inside, but a browser here can't reach it, by 127.0.0.1 or by the computer's own
//! network address, and a loopback exemption doesn't change that (it's only for connections going out). So the
//! connector carries the traffic itself:
//!
//! - every second it looks for ports this folder's sandbox listens on (the listening process's token names the
//!   sandbox);
//! - for each, it listens on this computer's localhost (a nearby port: the server holds its own) and starts a small
//!   relay inside the same sandbox, where connections to the server work;
//! - the two talk over named pipes that only this folder's sandbox and this user may open (no network rule is
//!   lifted, and nothing needs administrator rights): per browser connection, one pipe each way.
//!
//! Whoever reaches the outside port reaches only the server, as a browser here would; it's on localhost only.

use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::fs::File;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::os::windows::io::FromRawHandle;
use std::process::{Child, Command, Stdio};
use std::ptr::null_mut;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, LocalFree, ERROR_PIPE_CONNECTED, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::NetworkManagement::IpHelper::{GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER};
use windows_sys::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
use windows_sys::Win32::Security::Isolation::DeriveAppContainerSidFromAppContainerName;
use windows_sys::Win32::Security::{EqualSid, FreeSid, GetTokenInformation, TokenAppContainerSid, TokenUser, PSID, SECURITY_ATTRIBUTES, TOKEN_APPCONTAINER_INFORMATION, TOKEN_QUERY, TOKEN_USER};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, FILE_READ_ATTRIBUTES, OPEN_EXISTING, PIPE_ACCESS_INBOUND, PIPE_ACCESS_OUTBOUND};
use windows_sys::Win32::System::Pipes::{ConnectNamedPipe, CreateNamedPipeW, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION};

/// The relay inside the sandbox (Windows PowerShell): per byte on the control pipe, it opens the next connection's
/// two pipes and a connection to the server, and copies both ways until either side ends.
pub const RELAY_SCRIPT: &str = r#"$ErrorActionPreference = 'Stop'
$name = $env:ATHENA_RELAY_PIPE
$port = [int]$env:ATHENA_RELAY_PORT
$hostAddr = $env:ATHENA_RELAY_HOST
$ctl = New-Object System.IO.Pipes.NamedPipeClientStream('.', "$name-ctl", [System.IO.Pipes.PipeDirection]::In)
$ctl.Connect(30000)
$b = New-Object byte[] 1
$conns = New-Object System.Collections.ArrayList
$read = $ctl.ReadAsync($b, 0, 1)
while ($true) {
  if ($read.Wait(500)) {
    if ($read.Result -ne 1) { break }
    $up = New-Object System.IO.Pipes.NamedPipeClientStream('.', "$name-up", [System.IO.Pipes.PipeDirection]::In)
    $up.Connect(15000)
    $down = New-Object System.IO.Pipes.NamedPipeClientStream('.', "$name-down", [System.IO.Pipes.PipeDirection]::Out)
    $down.Connect(15000)
    try {
      $tcp = New-Object System.Net.Sockets.TcpClient($hostAddr, $port)
      $s = $tcp.GetStream()
      [void]$conns.Add(@{ Tcp = $tcp; Up = $up; Down = $down; A = $up.CopyToAsync($s); B = $s.CopyToAsync($down) })
    } catch {
      [Console]::Error.WriteLine("couldn't reach port ${port}: $($_.Exception.Message)")
      $up.Dispose()
      $down.Dispose()
    }
    $read = $ctl.ReadAsync($b, 0, 1)
  }
  foreach ($c in @($conns)) {
    if ($c.A.IsCompleted -or $c.B.IsCompleted) {
      $c.Tcp.Close()
      $c.Up.Dispose()
      $c.Down.Dispose()
      $conns.Remove($c)
    }
  }
}
"#;

/// A command, as parts, so the watcher can start one relay after another from it.
pub struct Template {
    program: std::ffi::OsString,
    args: Vec<std::ffi::OsString>,
    envs: Vec<(std::ffi::OsString, Option<std::ffi::OsString>)>,
    dir: Option<std::path::PathBuf>,
}

impl Template {
    pub fn of(cmd: &Command) -> Template {
        Template {
            program: cmd.get_program().to_owned(),
            args: cmd.get_args().map(|a| a.to_owned()).collect(),
            envs: cmd.get_envs().map(|(k, v)| (k.to_owned(), v.map(|v| v.to_owned()))).collect(),
            dir: cmd.get_current_dir().map(|d| d.to_path_buf()),
        }
    }

    fn command(&self) -> Command {
        let mut c = Command::new(&self.program);
        c.args(&self.args);
        for (k, v) in &self.envs {
            match v {
                Some(v) => c.env(k, v),
                None => c.env_remove(k),
            };
        }
        if let Some(d) = &self.dir {
            c.current_dir(d);
        }
        c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        c
    }
}

/// The watcher for one folder: stops its relays when dropped (or with `stop`).
pub struct Watch {
    stop: Arc<AtomicBool>,
}

impl Watch {
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.stop();
    }
}

/// What a relay says (the outside address, or why it couldn't start), for the model and the person, with the ports
/// (inside, outside) once one is open.
pub type Announce = Arc<dyn Fn(&str, Option<(u16, u16)>) + Send + Sync>;

/// Look for servers in `container` (the folder's sandbox) and open each to this computer's browser.
pub fn watch(container: String, template: Template, announce: Announce) -> Watch {
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    std::thread::spawn(move || {
        let Some(sid) = (unsafe { Sid::of_container(&container) }) else { return };
        let (Some(user), Some(boxed)) = (unsafe { user_sid() }, unsafe { sid_text(sid.0) }) else { return };
        let sddl = format!("D:P(A;;GA;;;SY)(A;;GA;;;{user})(A;;GA;;;{boxed})S:(ML;;NW;;;LW)");
        let mut relays: HashMap<u16, Relay> = HashMap::new();
        let mut failed: HashSet<u16> = HashSet::new();
        while !flag.load(Ordering::SeqCst) {
            let listening = servers(unsafe { listeners(sid.0) });
            relays.retain(|port, r| {
                let keep = listening.contains_key(port) && !r.failed.load(Ordering::SeqCst);
                if !keep {
                    if r.failed.load(Ordering::SeqCst) {
                        failed.insert(*port);
                    }
                    r.stop();
                }
                keep
            });
            failed.retain(|p| listening.contains_key(p));
            for (port, host) in &listening {
                if !relays.contains_key(port) && !failed.contains(port) {
                    relays.insert(*port, Relay::start(*port, host.clone(), &sddl, &template, announce.clone()));
                }
            }
            std::thread::sleep(Duration::from_secs(1));
        }
        for r in relays.values() {
            r.stop();
        }
    });
    Watch { stop }
}

/// Listening addresses by port, as the address to reach each from inside (127.0.0.1 or ::1 for "everywhere";
/// IPv4 first).
fn servers(addrs: Vec<SocketAddr>) -> HashMap<u16, String> {
    let mut by_port: HashMap<u16, String> = HashMap::new();
    for a in addrs {
        let host = match a.ip() {
            IpAddr::V4(ip) if ip.is_unspecified() => "127.0.0.1".to_string(),
            IpAddr::V6(ip) if ip.is_unspecified() => "::1".to_string(),
            ip => ip.to_string(),
        };
        let v4 = a.is_ipv4();
        by_port.entry(a.port()).and_modify(|h| if v4 && h.contains(':') { *h = host.clone() }).or_insert(host);
    }
    by_port
}

struct Relay {
    stop: Arc<AtomicBool>,
    failed: Arc<AtomicBool>,
    child: Arc<Mutex<Option<Child>>>,
    outside: Arc<Mutex<Option<u16>>>,
}

impl Relay {
    fn start(port: u16, host: String, sddl: &str, template: &Template, announce: Announce) -> Relay {
        let r = Relay { stop: Arc::new(AtomicBool::new(false)), failed: Arc::new(AtomicBool::new(false)), child: Arc::new(Mutex::new(None)), outside: Arc::new(Mutex::new(None)) };
        let (stop, failed, child_slot, outside_slot) = (r.stop.clone(), r.failed.clone(), r.child.clone(), r.outside.clone());
        let sddl = sddl.to_string();
        let mut command = template.command();
        std::thread::spawn(move || {
            let fail = |why: String| {
                failed.store(true, Ordering::SeqCst);
                announce(&format!("Port {port} in the sandbox couldn't be opened to this computer's browser: {why}"), None);
            };
            // The outside port: 5173 → 55173, 3000 → 53000 (easy to tell apart), or any free one.
            let preferred = 50000 + port % 10000;
            let listener = match (preferred != port).then(|| TcpListener::bind(("127.0.0.1", preferred)).ok()).flatten() {
                Some(l) => l,
                None => match TcpListener::bind(("127.0.0.1", 0)) {
                    Ok(l) => l,
                    Err(e) => return fail(format!("no port to listen on here ({e})")),
                },
            };
            let outside = listener.local_addr().map(|a| a.port()).unwrap_or(0);
            let v6 = TcpListener::bind(("::1", outside)).ok();
            let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
            let name = format!("athena-connect-relay-{}-{port}-{stamp}", std::process::id());
            let ctl = match unsafe { make_pipe(&format!("{name}-ctl"), true, &sddl) } {
                Ok(p) => p,
                Err(e) => return fail(e),
            };
            command.env("ATHENA_RELAY_PIPE", &name).env("ATHENA_RELAY_PORT", port.to_string()).env("ATHENA_RELAY_HOST", &host);
            let mut child = match command.spawn() {
                Ok(c) => c,
                Err(e) => return fail(format!("the relay didn't start ({e})")),
            };
            let said = Arc::new(Mutex::new(Vec::new()));
            for s in [child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>)].into_iter().flatten() {
                let said = said.clone();
                std::thread::spawn(move || copy_into(s, &said));
            }
            *child_slot.lock().unwrap() = Some(child);
            let relay_said = || String::from_utf8_lossy(&said.lock().unwrap()).trim().to_string();
            if !wait_for_client(&ctl, &format!("{name}-ctl"), Duration::from_secs(60), &stop) {
                if let Some(mut c) = child_slot.lock().unwrap().take() {
                    let _ = c.kill();
                }
                if stop.load(Ordering::SeqCst) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(300));
                return fail(format!("the relay inside didn't connect ({})", relay_said()));
            }
            if stop.load(Ordering::SeqCst) {
                return;
            }
            *outside_slot.lock().unwrap() = Some(outside);
            announce(
                &format!("What's listening on port {port} in the sandbox opens in this computer's browser at http://localhost:{outside}; http://localhost:{port} works only inside the sandbox (commands here), not in the person's browser."),
                Some((port, outside)),
            );
            let ctl = Arc::new(Mutex::new(ctl));
            let accept = |listener: TcpListener| {
                let (ctl, stop, name, sddl) = (ctl.clone(), stop.clone(), name.clone(), sddl.clone());
                std::thread::spawn(move || {
                    for stream in listener.incoming() {
                        if stop.load(Ordering::SeqCst) {
                            break;
                        }
                        let Ok(stream) = stream else { continue };
                        // One connection's pipes at a time, so the relay's next pipes are this connection's.
                        let mut ctl = ctl.lock().unwrap();
                        let pipes = unsafe { (make_pipe(&format!("{name}-up"), true, &sddl), make_pipe(&format!("{name}-down"), false, &sddl)) };
                        let (Ok(up), Ok(down)) = pipes else { continue };
                        if ctl.write_all(&[1]).is_err() {
                            stop.store(true, Ordering::SeqCst);
                            break;
                        }
                        let wait = Duration::from_secs(15);
                        if !wait_for_client(&up, &format!("{name}-up"), wait, &stop) || !wait_for_client(&down, &format!("{name}-down"), wait, &stop) {
                            continue;
                        }
                        drop(ctl);
                        pump(stream, up, down);
                    }
                });
            };
            accept(listener);
            if let Some(v6) = v6 {
                accept(v6);
            }
            // Until stopped, or the relay ends (then it's said why).
            loop {
                std::thread::sleep(Duration::from_millis(500));
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                let ended = child_slot.lock().unwrap().as_mut().map(|c| c.try_wait().ok().flatten().is_some()).unwrap_or(true);
                if ended {
                    stop.store(true, Ordering::SeqCst);
                    fail(format!("the relay inside stopped ({})", relay_said()));
                    break;
                }
            }
            for addr in [format!("127.0.0.1:{outside}"), format!("[::1]:{outside}")] {
                if let Ok(a) = addr.parse::<SocketAddr>() {
                    let _ = TcpStream::connect_timeout(&a, Duration::from_millis(200));
                }
            }
        });
        r
    }

    fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(mut c) = self.child.lock().unwrap().take() {
            let _ = c.kill();
            let _ = c.wait();
        }
        if let Some(port) = *self.outside.lock().unwrap() {
            // Wake the accepting threads so they see the stop.
            for addr in [format!("127.0.0.1:{port}"), format!("[::1]:{port}")] {
                if let Ok(a) = addr.parse::<SocketAddr>() {
                    let _ = TcpStream::connect_timeout(&a, Duration::from_millis(200));
                }
            }
        }
    }
}

/// Copy a browser connection to the relay's pipes and back, until either side ends.
fn pump(stream: TcpStream, mut up: File, mut down: File) {
    let Ok(mut from_browser) = stream.try_clone() else { return };
    let mut to_browser = stream;
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut from_browser, &mut up);
        // Closing the pipe ends the relay's side of the connection (and so the other direction).
        drop(up);
    });
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut down, &mut to_browser);
        let _ = to_browser.shutdown(Shutdown::Both);
    });
}

fn copy_into(mut from: Box<dyn Read + Send>, into: &Mutex<Vec<u8>>) {
    let mut buf = [0u8; 4096];
    while let Ok(n) = from.read(&mut buf) {
        if n == 0 {
            break;
        }
        let mut o = into.lock().unwrap();
        if o.len() < 8000 {
            o.extend_from_slice(&buf[..n]);
        }
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// One instance of a named pipe (the server end): outbound (the connector writes) or inbound, that only `sddl`
/// lets open (this folder's sandbox and this user), local clients only.
unsafe fn make_pipe(name: &str, outbound: bool, sddl: &str) -> Result<File, String> {
    let mut sd: *mut c_void = null_mut();
    if ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl).as_ptr(), SDDL_REVISION_1, &mut sd, null_mut()) == 0 {
        return Err(format!("the pipe's permissions weren't accepted (Windows error {})", GetLastError()));
    }
    let sa = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: sd, bInheritHandle: 0 };
    let path = format!(r"\\.\pipe\{name}");
    let mode = if outbound { PIPE_ACCESS_OUTBOUND } else { PIPE_ACCESS_INBOUND };
    let h = CreateNamedPipeW(wide(&path).as_ptr(), mode, PIPE_TYPE_BYTE | PIPE_REJECT_REMOTE_CLIENTS, PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, &sa);
    LocalFree(sd);
    if h == INVALID_HANDLE_VALUE {
        return Err(format!("couldn't make the pipe (Windows error {})", GetLastError()));
    }
    Ok(File::from_raw_handle(h as _))
}

/// Wait until the relay opens this pipe; false if it didn't within `limit` (or the relay is stopping).
fn wait_for_client(pipe: &File, name: &str, limit: Duration, stop: &Arc<AtomicBool>) -> bool {
    use std::os::windows::io::AsRawHandle;
    let done = Arc::new(AtomicBool::new(false));
    let gave_up = Arc::new(AtomicBool::new(false));
    {
        let (done, gave_up, stop) = (done.clone(), gave_up.clone(), stop.clone());
        let path = format!(r"\\.\pipe\{name}");
        std::thread::spawn(move || {
            let start = Instant::now();
            while !done.load(Ordering::SeqCst) {
                if start.elapsed() > limit || stop.load(Ordering::SeqCst) {
                    // Nobody came: connect to it ourselves, which ends the wait.
                    gave_up.store(true, Ordering::SeqCst);
                    unsafe {
                        let h = CreateFileW(wide(&path).as_ptr(), FILE_READ_ATTRIBUTES, 0, std::ptr::null(), OPEN_EXISTING, 0, null_mut());
                        if h != INVALID_HANDLE_VALUE {
                            CloseHandle(h);
                        }
                    }
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        });
    }
    let ok = unsafe { ConnectNamedPipe(pipe.as_raw_handle() as HANDLE, null_mut()) != 0 || GetLastError() == ERROR_PIPE_CONNECTED };
    done.store(true, Ordering::SeqCst);
    ok && !gave_up.load(Ordering::SeqCst)
}

/// A SID from DeriveAppContainerSidFromAppContainerName (freed with FreeSid).
struct Sid(PSID);

impl Sid {
    unsafe fn of_container(name: &str) -> Option<Sid> {
        let mut sid: PSID = null_mut();
        (DeriveAppContainerSidFromAppContainerName(wide(name).as_ptr(), &mut sid) >= 0).then_some(Sid(sid))
    }
}

impl Drop for Sid {
    fn drop(&mut self) {
        unsafe {
            FreeSid(self.0);
        }
    }
}

unsafe fn sid_text(sid: PSID) -> Option<String> {
    let mut text: *mut u16 = null_mut();
    if ConvertSidToStringSidW(sid, &mut text) == 0 {
        return None;
    }
    let mut n = 0;
    while *text.add(n) != 0 {
        n += 1;
    }
    let s = String::from_utf16_lossy(std::slice::from_raw_parts(text, n));
    LocalFree(text as *mut c_void);
    Some(s)
}

/// This user's SID, as text.
unsafe fn user_sid() -> Option<String> {
    let mut token: HANDLE = null_mut();
    if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
        return None;
    }
    let mut buf = vec![0u64; 64];
    let mut len = 0u32;
    let ok = GetTokenInformation(token, TokenUser, buf.as_mut_ptr() as *mut c_void, (buf.len() * 8) as u32, &mut len);
    CloseHandle(token);
    if ok == 0 {
        return None;
    }
    sid_text((*(buf.as_ptr() as *const TOKEN_USER)).User.Sid)
}

/// Whether process `pid` runs in the sandbox `container`.
unsafe fn in_container(pid: u32, container: PSID) -> bool {
    let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if process.is_null() {
        return false;
    }
    let mut token: HANDLE = null_mut();
    let opened = OpenProcessToken(process, TOKEN_QUERY, &mut token) != 0;
    CloseHandle(process);
    if !opened {
        return false;
    }
    let mut buf = vec![0u64; 32];
    let mut len = 0u32;
    let ok = GetTokenInformation(token, TokenAppContainerSid, buf.as_mut_ptr() as *mut c_void, (buf.len() * 8) as u32, &mut len);
    CloseHandle(token);
    if ok == 0 {
        return false;
    }
    let sid = (*(buf.as_ptr() as *const TOKEN_APPCONTAINER_INFORMATION)).TokenAppContainer;
    !sid.is_null() && EqualSid(sid, container) != 0
}

/// The TCP addresses processes in `container` listen on (IPv4 and IPv6).
unsafe fn listeners(container: PSID) -> Vec<SocketAddr> {
    let mut found = Vec::new();
    let mut owners: HashMap<u32, bool> = HashMap::new();
    for family in [2u32, 23u32] {
        let mut size = 0u32;
        GetExtendedTcpTable(null_mut(), &mut size, 0, family, TCP_TABLE_OWNER_PID_LISTENER, 0);
        let mut buf = vec![0u64; size as usize / 8 + 64];
        size = (buf.len() * 8) as u32;
        if GetExtendedTcpTable(buf.as_mut_ptr() as *mut c_void, &mut size, 0, family, TCP_TABLE_OWNER_PID_LISTENER, 0) != 0 {
            continue;
        }
        let base = buf.as_ptr() as *const u8;
        let count = *(base as *const u32) as usize;
        for i in 0..count {
            let (addr, pid) = if family == 2 {
                let row = &*(base.add(4) as *const MIB_TCPROW_OWNER_PID).add(i);
                (SocketAddr::new(IpAddr::V4(Ipv4Addr::from(u32::from_be(row.dwLocalAddr))), u16::from_be(row.dwLocalPort as u16)), row.dwOwningPid)
            } else {
                let row = &*(base.add(4) as *const MIB_TCP6ROW_OWNER_PID).add(i);
                (SocketAddr::new(IpAddr::V6(Ipv6Addr::from(row.ucLocalAddr)), u16::from_be(row.dwLocalPort as u16)), row.dwOwningPid)
            };
            if *owners.entry(pid).or_insert_with(|| in_container(pid, container)) {
                found.push(addr);
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::servers;

    #[test]
    fn a_server_on_every_address_is_reached_on_loopback_ipv4_first() {
        let s = servers(vec!["[::]:5173".parse().unwrap(), "0.0.0.0:5173".parse().unwrap(), "[::1]:3000".parse().unwrap(), "127.0.0.1:8080".parse().unwrap()]);
        assert_eq!(s[&5173], "127.0.0.1");
        assert_eq!(s[&3000], "::1");
        assert_eq!(s[&8080], "127.0.0.1");
    }
}
