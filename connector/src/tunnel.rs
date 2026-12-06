//! Connections from Athena to a server this folder's commands run (a dev server), so Athena's own browser can open
//! the page there and test it. Each connection is carried by ordinary requests: `tcp_open` (a port), `tcp_write`,
//! `tcp_read` (waits a little for data) and `tcp_close`.
//!
//! Only ports this folder's own commands listen on can be opened, never another program's on this computer: on Windows
//! the ports the relay opened for the folder's sandbox (whose listening process is checked to be in that sandbox, see
//! relay.rs), on Linux a port whose listening socket belongs to one of the folder's commands.

use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;
/// The most one read returns, and the longest it waits for data.
const READ_MAX: usize = 256 * 1024;
const WAIT_MAX_MS: u64 = 15_000;

#[derive(Default)]
pub struct Tunnels {
    streams: Mutex<HashMap<String, Arc<Mutex<TcpStream>>>>,
    next: Mutex<u64>,
}

impl Tunnels {
    /// Connect to `addr` (already checked to be one of the folder's own servers).
    pub fn open(&self, addr: SocketAddr) -> Result<Value, String> {
        let s = TcpStream::connect_timeout(&addr, Duration::from_secs(5)).map_err(|e| format!("couldn't connect to the server: {e}"))?;
        let _ = s.set_nodelay(true);
        let mut n = self.next.lock().unwrap();
        *n += 1;
        let id = format!("tcp{}", *n);
        self.streams.lock().unwrap().insert(id.clone(), Arc::new(Mutex::new(s)));
        Ok(json!({ "stream": id }))
    }

    fn stream(&self, args: &Value) -> Result<Arc<Mutex<TcpStream>>, String> {
        let id = args.get("stream").and_then(Value::as_str).unwrap_or("");
        self.streams.lock().unwrap().get(id).cloned().ok_or_else(|| format!("There's no connection {id}."))
    }

    pub fn write(&self, args: &Value) -> Result<Value, String> {
        let data = B64.decode(args.get("data").and_then(Value::as_str).unwrap_or("")).map_err(|e| format!("the data isn't base64: {e}"))?;
        let s = self.stream(args)?;
        // A clone, so a read waiting on the same connection doesn't hold up the write.
        let mut w = s.lock().unwrap().try_clone().map_err(|e| e.to_string())?;
        w.write_all(&data).map_err(|e| format!("the server closed the connection: {e}"))?;
        Ok(json!({ "written": data.len() }))
    }

    /// What the server has sent, waiting up to `waitMs` for some; `closed` once it has closed its side.
    pub fn read(&self, args: &Value) -> Result<Value, String> {
        let wait = args.get("waitMs").and_then(Value::as_u64).unwrap_or(5_000).clamp(1, WAIT_MAX_MS);
        let s = self.stream(args)?;
        let mut r = s.lock().unwrap().try_clone().map_err(|e| e.to_string())?;
        r.set_read_timeout(Some(Duration::from_millis(wait))).map_err(|e| e.to_string())?;
        let mut buf = vec![0u8; READ_MAX];
        match r.read(&mut buf) {
            Ok(0) => Ok(json!({ "data": "", "closed": true })),
            Ok(n) => Ok(json!({ "data": B64.encode(&buf[..n]), "closed": false })),
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => Ok(json!({ "data": "", "closed": false })),
            Err(_) => Ok(json!({ "data": "", "closed": true })),
        }
    }

    pub fn close(&self, args: &Value) -> Result<Value, String> {
        let id = args.get("stream").and_then(Value::as_str).unwrap_or("");
        if let Some(s) = self.streams.lock().unwrap().remove(id) {
            let _ = s.lock().unwrap().shutdown(Shutdown::Both);
        }
        Ok(json!({ "closed": true }))
    }

    pub fn close_all(&self) {
        for (_, s) in self.streams.lock().unwrap().drain() {
            let _ = s.lock().unwrap().shutdown(Shutdown::Both);
        }
    }
}

/// Linux: whether something listening on `port` (IPv4 or IPv6) is one of the processes under `roots` (the folder's
/// commands), by the listening socket's owner in /proc.
#[cfg(target_os = "linux")]
pub fn owned_by(port: u16, roots: &[u32]) -> bool {
    let mut inodes = Vec::new();
    for table in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(text) = std::fs::read_to_string(table) else { continue };
        for line in text.lines().skip(1) {
            let f: Vec<&str> = line.split_whitespace().collect();
            // local address "HEX:PORT", state 0A = LISTEN, inode in column 10.
            let (Some(local), Some(state), Some(inode)) = (f.get(1), f.get(3), f.get(9)) else { continue };
            let p = local.rsplit(':').next().and_then(|h| u16::from_str_radix(h, 16).ok());
            if p == Some(port) && *state == "0A" {
                inodes.push(format!("socket:[{inode}]"));
            }
        }
    }
    if inodes.is_empty() {
        return false;
    }
    let Ok(procs) = std::fs::read_dir("/proc") else { return false };
    for entry in procs.flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else { continue };
        let Ok(fds) = std::fs::read_dir(format!("/proc/{pid}/fd")) else { continue };
        let holds = fds.flatten().any(|fd| std::fs::read_link(fd.path()).map(|l| inodes.iter().any(|i| l.to_string_lossy() == *i)).unwrap_or(false));
        if holds && descends_from(pid, roots) {
            return true;
        }
    }
    false
}

/// Linux: whether `pid` is one of `roots` or started by one of them (any depth).
#[cfg(target_os = "linux")]
fn descends_from(mut pid: u32, roots: &[u32]) -> bool {
    for _ in 0..64 {
        if roots.contains(&pid) {
            return true;
        }
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else { return false };
        // "pid (name) state ppid ...": the name may hold spaces and brackets, so read after the last ')'.
        let Some(ppid) = stat.rsplit_once(')').and_then(|(_, rest)| rest.split_whitespace().nth(1)).and_then(|p| p.parse::<u32>().ok()) else { return false };
        if ppid <= 1 {
            return false;
        }
        pid = ppid;
    }
    false
}
