//! Windows: commands run in an AppContainer, the sandbox Windows uses for
//! Store apps and browser tabs. A process in one can open a file only if the
//! file's permissions name that container (or a capability it holds). Being
//! you isn't enough, and neither is "Everyone". So the connector grants:
//!
//! - the folder and the session's temp folder: full access, to this folder's
//!   own container (one per folder, so one folder's container can't open another),
//!   and a low integrity label: containers run at low integrity, and Windows
//!   doesn't let those write to anything labelled higher, whatever the
//!   permissions say (the same label Windows gives AppData\LocalLow);
//! - your toolchains (Rust, Node, Python...: the program folders on PATH and
//!   Rust's homes, on any drive; see sandbox::toolchains): read and run, to a
//!   capability every container gets.
//!
//! System folders (Windows, Program Files) already let containers read them.
//! Nothing else under your user folder does: documents, SSH keys and other
//! projects stay out of reach. Each command also runs in a job, so stopping
//! it stops everything it started.
//!
//! Two things Windows doesn't let containers do that ordinary tools need: open the null device (NUL; before
//! Windows 11 24H2), which cargo, git and Python use, and find a path's drive letter (Rust's canonicalize, which
//! cargo runs on every package it unpacks). `athena-connect setup` (once, as administrator) opens both to
//! capabilities only these containers hold; see open_devices and setup.rs.
//!
//! The grants stay on the folder after the session (they only let that
//! folder's own container in), so a big folder is set up once, not every time.

use super::{Fence, Support};
use std::ffi::{c_void, OsStr};
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
use windows_sys::Wdk::Storage::FileSystem::{NtOpenDirectoryObject, NtOpenSymbolicLinkObject};
use windows_sys::Win32::Foundation::{OBJ_CASE_INSENSITIVE, UNICODE_STRING, CloseHandle, GetLastError, LocalFree, SetHandleInformation, ERROR_ACCESS_DENIED, ERROR_SUCCESS, HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, ConvertStringSidToSidW, SDDL_REVISION_1, GetNamedSecurityInfoW, GetSecurityInfo, SetEntriesInAclW, SetNamedSecurityInfoW, SetSecurityInfo, EXPLICIT_ACCESS_W, GRANT_ACCESS, REVOKE_ACCESS, NO_MULTIPLE_TRUSTEE, SE_FILE_OBJECT, SE_KERNEL_OBJECT, SE_OBJECT_TYPE, TRUSTEE_IS_NAME, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W};
use windows_sys::Win32::Security::Isolation::{CreateAppContainerProfile, DeleteAppContainerProfile, DeriveAppContainerSidFromAppContainerName};
use windows_sys::Win32::Security::{
    DeriveCapabilitySidsFromName, InitializeSecurityDescriptor, SetFileSecurityW, SetSecurityDescriptorControl, SetSecurityDescriptorDacl, SECURITY_DESCRIPTOR, SE_DACL_AUTO_INHERITED, EqualSid, FreeSid, GetAce, GetAclInformation, GetSecurityDescriptorControl, GetSecurityDescriptorSacl, LABEL_SECURITY_INFORMATION, AclSizeInformation, ACCESS_ALLOWED_ACE, ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION, INHERITED_ACE, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SECURITY_CAPABILITIES, SE_DACL_PROTECTED, SID_AND_ATTRIBUTES,
    SUB_CONTAINERS_AND_OBJECTS_INHERIT,
};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, GetFileType, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TYPE_CHAR, OPEN_EXISTING, DefineDosDeviceW, QueryDosDeviceW, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW, GetVolumePathNameW, DDD_REMOVE_DEFINITION};
use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE};
use windows_sys::Win32::System::SystemServices::{SECURITY_DESCRIPTOR_REVISION, ACCESS_ALLOWED_ACE_TYPE, FILE_PERSISTENT_ACLS, SE_GROUP_ENABLED, SYSTEM_MANDATORY_LABEL_ACE_TYPE};
use windows_sys::Win32::System::Threading::{
    CreateMutexW, ReleaseMutex, CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess, InitializeProcThreadAttributeList, ResumeThread, TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject, CREATE_SUSPENDED, EXTENDED_STARTUPINFO_PRESENT, INFINITE, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

/// Read, write, delete, everything: for the folder and the temp folder.
const FULL: u32 = 0x001F_01FF;
/// Read and run: for toolchains.
const READ_RUN: u32 = 0x0012_00A9;
/// The capability every container gets, which toolchain folders are opened to.
const TOOLS: &str = "athenaConnectToolchains";
/// Network: downloads (cargo, npm, pip) and dev servers. Not this computer's local network.
const NETWORK: &[&str] = &["internetClient", "internetClientServer"];
/// The capability every container gets, which Windows' null device is opened to (by setup-null).
const NULL_DEVICE: &str = "athenaConnectNullDevice";
/// The capability every container gets, which the names Windows resolves drive letters through are opened to (by setup).
const PATH_NAMES: &str = "athenaConnectPathNames";
/// The null device itself, not whatever "NUL" means to a caller's drive mappings.
const NULL_PATH: &str = r"\\?\GLOBALROOT\Device\Null";
/// Read and write (FILE_GENERIC_READ | FILE_GENERIC_WRITE): reads end at once, writes go nowhere.
const NULL_ACCESS: u32 = 0x0012_019F;
const READ_CONTROL: u32 = 0x0002_0000;
const WRITE_DAC: u32 = 0x0004_0000;
const DRIVE_REMOTE: u32 = 4;
const ALREADY_EXISTS: i32 = 0x8007_00B7_u32 as i32;

pub fn support() -> Support {
    Support::Available
}

/// The folder's own container: the same name every time for the same folder.
pub fn container_name(folder: &Path) -> String {
    // The folder as the connector knows it (resolved, long names, no \\?\): any other spelling of the same folder
    // (a short 8.3 name, the current directory as typed) names the same container, so `athena-connect disallow`
    // takes back what the session granted.
    let folder = std::fs::canonicalize(folder).map(crate::jail::dunce).unwrap_or_else(|_| folder.to_path_buf());
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in folder.to_string_lossy().to_lowercase().bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100_0000_01b3);
    }
    format!("athena-connect.{h:016x}")
}

/// Before the first command: check the folder's drive can enforce permissions, create the
/// container, and open the folder, the temp folder and toolchains to it.
pub fn prepare(fence: &mut Fence) -> Result<(), String> {
    let folder = fence.read_write.first().ok_or("no folder")?.clone();
    let folder = folder.as_path();
    let name = fence.container.clone().ok_or("no container")?;
    let name = name.as_str();
    unsafe {
        check_volume(folder)?;
        let sid = create_container(name)?;
        for p in &fence.read_write {
            grant(p, sid.0, FULL).map_err(|e| format!("couldn't open {} to the sandbox: {e}", p.display()))?;
            label_low(p).map_err(|e| format!("couldn't let the sandbox write in {}: {e}", p.display()))?;
            show_parents(p, sid.0);
        }
        // What you've allowed this folder (allow.rs): to its own container only. One you can't change the
        // permissions of is reported when you allow it; here it's just tried again.
        for p in &fence.allowed {
            let _ = open_allowed_to(sid.0, p, true);
        }
        let tools = capability(TOOLS)?;
        for p in &fence.read_only {
            // A toolchain folder we can't change (installed by an administrator) just stays unreadable to commands.
            let _ = grant(p, tools.0, READ_RUN);
        }
        // A drive letter for the folder (unless it's a drive's root already), where commands start.
        if folder.parent().is_some() {
            fence.drive = Some(map_drive(folder)?);
        }
    }
    Ok(())
}

/// Give the folder a free drive letter for the session, like `subst`.
///
/// Choosing a letter and defining it is one step for every athena-connect on this computer: Windows doesn't refuse
/// a second definition of a letter, it puts it on top of the first, so two sessions starting at once could both
/// take Z: and one would start its commands in the other's folder.
unsafe fn map_drive(folder: &Path) -> Result<String, String> {
    let lock = CreateMutexW(null(), 0, wide("Local\\athena-connect-drive-letters").as_ptr());
    if lock.is_null() {
        return Err(last_error("choosing a drive letter"));
    }
    WaitForSingleObject(lock, 60_000);
    let _unlock = Guard(|| {
        ReleaseMutex(lock);
        CloseHandle(lock);
    });
    let used = GetLogicalDrives();
    let defined = |l: u8| {
        let mut buf = [0u16; 512];
        QueryDosDeviceW(wide(format!("{}:", l as char)).as_ptr(), buf.as_mut_ptr(), buf.len() as u32) != 0
    };
    let letter = (b'D'..=b'Z').rev().find(|&l| used & (1 << (l - b'A')) == 0 && !defined(l)).ok_or("there's no free drive letter for the folder")?;
    let drive = format!("{}:", letter as char);
    if DefineDosDeviceW(0, wide(&drive).as_ptr(), wide(folder).as_ptr()) == 0 {
        return Err(last_error("giving the folder a drive letter"));
    }
    Ok(drive)
}

/// Open toolchain folders (e.g. one just installed) to every container, read and run only.
pub fn open_toolchains(fence: &Fence) {
    unsafe {
        if let Ok(tools) = capability(TOOLS) {
            for p in &fence.read_only {
                let _ = grant(p, tools.0, READ_RUN);
            }
        }
    }
}

/// When the session ends: remove the container's profile (its own storage). The temp folder goes with the session.
pub fn release(fence: &Fence) {
    unsafe {
        if let Some(drive) = &fence.drive {
            DefineDosDeviceW(DDD_REMOVE_DEFINITION, wide(drive).as_ptr(), null());
        }
        if let Some(name) = &fence.container {
            DeleteAppContainerProfile(wide(name).as_ptr());
        }
    }
}

/// Run `command` in the folder's container (the helper does this); returns its exit code.
pub fn run(fence: &Fence, command: &str) -> i32 {
    match unsafe { run_confined(fence, command) } {
        Ok(code) => code,
        Err(e) => {
            // Never run a command we couldn't confine.
            eprintln!("athena-connect: refusing to run the command, because it couldn't be confined to the folder: {e}");
            126
        }
    }
}

/// The shell's command line for a command. PowerShell runs it from a script file in the session's temp folder
/// (returned, to remove afterwards): that gives plain-text errors (an encoded command reports them as XML).
fn command_line(shell: &str, command: &str, folder: &Path, temp: Option<&Path>) -> Result<(String, Option<PathBuf>), String> {
    let system = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
    if shell == "cmd" {
        return Ok((format!("\"{system}\\System32\\cmd.exe\" /d /s /c \"{command}\""), None));
    }
    let temp = temp.ok_or("no temp folder for the script")?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let script = temp.join(format!("command-{}-{stamp}.ps1", std::process::id()));
    // Native programs' exit codes come back; UTF-8 with a BOM, which Windows PowerShell needs to read it as UTF-8.
    // Its core modules are loaded up front: loading them on first use doesn't happen in a container.
    // It starts in the folder's drive (see Fence::drive): anywhere else it checks the folders above, can't see them, and starts in C:\.
    // The exit code is a failure if anything in the command failed, not only the last part (a program by its exit
    // code; lines it wrote to its error output don't count).
    let folder = folder.display().to_string().replace('\'', "''");
    // `a && b` / `a || b`, which Windows PowerShell doesn't know, as conditions it does.
    let quiet = if crate::shell::quiets_errors(command) { "$true" } else { "$false" };
    let command = crate::shell::for_powershell(command);
    let prelude = crate::shell::POWERSHELL_PRELUDE;
    let body = format!(
        "$ProgressPreference='SilentlyContinue'\r\nImport-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility, Microsoft.PowerShell.Security -ErrorAction SilentlyContinue\r\ntry {{ [Console]::OutputEncoding=[Text.Encoding]::UTF8 }} catch {{}}\r\n{prelude}\r\n$script:__athenaQuiet = {quiet}\r\nSet-Location -LiteralPath '{folder}'\r\n$Error.Clear()\r\n$LASTEXITCODE = 0\r\n{command}\r\nif ($LASTEXITCODE) {{ exit $LASTEXITCODE }}\r\nif (-not (__AthenaOk 0)) {{ exit 1 }}\r\n"
    );
    let mut bytes = vec![0xEF, 0xBB, 0xBF];
    bytes.extend_from_slice(body.as_bytes());
    std::fs::write(&script, bytes).map_err(|e| format!("couldn't write the command's script: {e}"))?;
    let line = format!("\"{system}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"{}\"", script.display());
    Ok((line, Some(script)))
}

unsafe fn run_confined(fence: &Fence, command: &str) -> Result<i32, String> {
    let name = fence.container.as_deref().ok_or("no container")?;
    let folder = fence.read_write.first().ok_or("no folder")?;
    let container = derive_container(name)?;
    let mut caps = vec![capability(TOOLS)?, capability(NULL_DEVICE)?, capability(PATH_NAMES)?];
    for n in NETWORK {
        caps.push(capability(n)?);
    }
    let mut attrs: Vec<SID_AND_ATTRIBUTES> = caps.iter().map(|c| SID_AND_ATTRIBUTES { Sid: c.0, Attributes: SE_GROUP_ENABLED as u32 }).collect();
    let sc = SECURITY_CAPABILITIES { AppContainerSid: container.0, Capabilities: attrs.as_mut_ptr(), CapabilityCount: attrs.len() as u32, Reserved: 0 };

    // The command gets this helper's input and output (the connector's pipes) and nothing else it holds.
    let mut handles: Vec<HANDLE> = Vec::new();
    for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        let h = GetStdHandle(which);
        if !h.is_null() && h != INVALID_HANDLE_VALUE && !handles.contains(&h) {
            SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
            handles.push(h);
        }
    }

    let mut size = 0usize;
    InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut size);
    let mut buf = vec![0u8; size];
    let list = buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
    if InitializeProcThreadAttributeList(list, 2, 0, &mut size) == 0 {
        return Err(last_error("InitializeProcThreadAttributeList"));
    }
    let _cleanup = Guard(|| DeleteProcThreadAttributeList(list));
    if UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize, &sc as *const _ as *const c_void, std::mem::size_of::<SECURITY_CAPABILITIES>(), null_mut(), null()) == 0 {
        return Err(last_error("the container attribute"));
    }
    if !handles.is_empty() && UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize, handles.as_ptr() as *const c_void, handles.len() * std::mem::size_of::<HANDLE>(), null_mut(), null()) == 0 {
        return Err(last_error("the handle list"));
    }

    let mut si: STARTUPINFOEXW = std::mem::zeroed();
    si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    si.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    si.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    si.lpAttributeList = list;

    // Everything the command starts stays in this job, and goes when the job does.
    let job = CreateJobObjectW(null(), null());
    if job.is_null() {
        return Err(last_error("CreateJobObject"));
    }
    let _job = Guard(|| {
        CloseHandle(job);
    });
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits as *const _ as *const c_void, std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32) == 0 {
        return Err(last_error("the job's limits"));
    }

    // Start in the folder's drive letter when it has one (see Fence::drive).
    let start: PathBuf = fence.drive.as_ref().map(|d| PathBuf::from(format!("{d}\\"))).unwrap_or_else(|| folder.clone());
    let (line, script) = command_line(fence.shell.as_deref().unwrap_or("powershell"), command, &start, fence.read_write.get(1).map(|p| p.as_path()))?;
    let _script = Guard(|| {
        if let Some(s) = &script {
            let _ = std::fs::remove_file(s);
        }
    });
    let mut line = wide(line);
    let cwd = wide(&start);
    let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
    if CreateProcessW(null(), line.as_mut_ptr(), null(), null(), 1, EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED, null(), cwd.as_ptr(), &si.StartupInfo, &mut pi) == 0 {
        return Err(last_error("starting the shell in the sandbox"));
    }
    if AssignProcessToJobObject(job, pi.hProcess) == 0 {
        let e = last_error("AssignProcessToJobObject");
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return Err(e);
    }
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);
    WaitForSingleObject(pi.hProcess, INFINITE);
    let mut code = 1u32;
    GetExitCodeProcess(pi.hProcess, &mut code);
    CloseHandle(pi.hProcess);
    Ok(code as i32)
}

/// A Windows object setup opens to the sandbox: the null device, or one of the names Windows resolves drive
/// letters through.
enum Obj {
    /// A device, opened like a file.
    Device(&'static str),
    /// A directory in Windows' object namespace (\GLOBAL??, where drive letters are listed).
    Directory(&'static str),
    /// A name in that directory (the Mount Manager), which points at a device.
    Link(&'static str),
    /// A drive letter's name in that directory.
    Drive(char),
}

/// What resolving a path's drive letter needs (Rust's canonicalize, which cargo runs on every package it unpacks):
/// listing \GLOBAL??, reading each drive letter's link and the Mount Manager's, and asking the Mount Manager.
/// AppContainers may do none of it; read-only, to our capability, is enough (microsoft/mxc#694).
fn path_name_objects() -> Vec<(Obj, u32)> {
    const DIRECTORY_QUERY: u32 = 0x1;
    const DIRECTORY_TRAVERSE: u32 = 0x2;
    const SYMBOLIC_LINK_QUERY: u32 = 0x1;
    const FILE_GENERIC_READ: u32 = 0x0012_0089;
    let mut out = vec![
        (Obj::Directory(r"\GLOBAL??"), DIRECTORY_QUERY | DIRECTORY_TRAVERSE | READ_CONTROL),
        (Obj::Link(r"\GLOBAL??\MountPointManager"), SYMBOLIC_LINK_QUERY | READ_CONTROL),
        (Obj::Device(r"\\.\MountPointManager"), FILE_GENERIC_READ),
    ];
    let drives = unsafe { GetLogicalDrives() };
    for l in b'A'..=b'Z' {
        if drives & (1 << (l - b'A')) != 0 {
            out.push((Obj::Drive(l as char), SYMBOLIC_LINK_QUERY | READ_CONTROL));
        }
    }
    out
}

/// Open (or take back) a path you allowed to this folder's own container, read and run.
pub fn open_allowed(fence: &Fence, path: &Path, open: bool) -> Result<(), String> {
    let name = fence.container.as_deref().ok_or("no container")?;
    unsafe {
        let sid = derive_container(name)?;
        open_allowed_to(sid.0, path, open)
    }
}

unsafe fn open_allowed_to(sid: PSID, path: &Path, open: bool) -> Result<(), String> {
    let r = if open { grant(path, sid, READ_RUN) } else { revoke(path, sid) };
    r.map_err(|e| {
        if e.contains("Windows error 5") {
            format!("{e}. Only an administrator can change who may read {}: run `athena-connect allow \"{}\"` from a terminal opened as administrator, in the project folder", path.display(), path.display())
        } else {
            e
        }
    })
}

/// Take `sid` out of a folder's (or file's) permissions, everything inside included.
unsafe fn revoke(path: &Path, sid: PSID) -> Result<(), String> {
    let p = wide(path);
    let mut dacl: *mut ACL = null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    let e = GetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), &mut dacl, null_mut(), &mut sd);
    if e != ERROR_SUCCESS {
        return Err(format!("reading its permissions failed (Windows error {e})"));
    }
    let _sd = Guard(|| {
        LocalFree(sd);
    });
    let mut control = 0u16;
    let mut revision = 0u32;
    GetSecurityDescriptorControl(sd, &mut control, &mut revision);
    let ea = EXPLICIT_ACCESS_W {
        grfAccessPermissions: 0,
        grfAccessMode: REVOKE_ACCESS,
        grfInheritance: 0,
        Trustee: TRUSTEE_W { pMultipleTrustee: null_mut(), MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE, TrusteeForm: TRUSTEE_IS_SID, TrusteeType: TRUSTEE_IS_UNKNOWN, ptstrName: sid as *mut u16 },
    };
    let mut new: *mut ACL = null_mut();
    let e = SetEntriesInAclW(1, &ea, dacl, &mut new);
    if e != ERROR_SUCCESS {
        return Err(format!("building its permissions failed (Windows error {e})"));
    }
    let _new = Guard(|| {
        LocalFree(new as *mut c_void);
    });
    let mut info = DACL_SECURITY_INFORMATION;
    if control & SE_DACL_PROTECTED != 0 {
        info |= PROTECTED_DACL_SECURITY_INFORMATION;
    }
    let e = SetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, info, null_mut(), null_mut(), new, null());
    if e != ERROR_SUCCESS {
        return Err(format!("changing its permissions failed (Windows error {e})"));
    }
    Ok(())
}

/// Whether commands in the sandbox can open Windows' null device: Windows 11 24H2 and later let every container
/// open it; before that, only once setup has opened it to our capability (until the next restart, when Windows
/// resets it and the startup task setup made opens it again).
pub fn null_device_open() -> bool {
    unsafe {
        let null = Obj::Device(NULL_PATH);
        let mut all: PSID = null_mut();
        let every_container = ConvertStringSidToSidW(wide("S-1-15-2-1").as_ptr(), &mut all) != 0 && {
            let yes = object_allows(&null, all, NULL_ACCESS);
            LocalFree(all);
            yes
        };
        every_container || capability(NULL_DEVICE).map(|c| object_allows(&null, c.0, NULL_ACCESS)).unwrap_or(false)
    }
}

/// Whether commands in the sandbox can find a path's drive letter (see path_name_objects). Drive letters that
/// aren't in \GLOBAL?? (a network drive mapped for one sign-in) don't count.
pub fn path_names_open() -> bool {
    unsafe {
        let Ok(cap) = capability(PATH_NAMES) else { return false };
        path_name_objects().iter().all(|(o, access)| match o {
            Obj::Drive(_) if open_object(o, READ_CONTROL).is_err() => true,
            _ => object_allows(o, cap.0, *access),
        })
    }
}

/// Open the null device and the drive-letter names to the sandbox's capabilities. Needs administrator rights
/// (Windows owns these objects). Nothing else about them changes: their other permissions and labels stay.
pub fn open_devices() -> Result<(), String> {
    unsafe {
        let null_cap = capability(NULL_DEVICE)?;
        grant_object(&Obj::Device(NULL_PATH), null_cap.0, NULL_ACCESS).map_err(|e| format!("the null device: {e}"))?;
        // Toolchain folders on PATH that containers can't read and only an administrator can open (some installers,
        // Node's among them, leave containers out of a folder in Program Files): read and run, to every container.
        if let Ok(tools) = capability(TOOLS) {
            for p in super::toolchains(Path::new("\\")) {
                let _ = grant(&p, tools.0, READ_RUN);
            }
        }
        let paths = capability(PATH_NAMES)?;
        for (o, access) in path_name_objects() {
            match grant_object(&o, paths.0, access) {
                Ok(()) => {}
                // A drive letter only this sign-in has (not in \GLOBAL??): nothing to open.
                Err(_) if matches!(o, Obj::Drive(_)) && open_object(&o, READ_CONTROL).is_err() => {}
                Err(e) => return Err(format!("{}: {e}", o.name())),
            }
        }
        Ok(())
    }
}

impl Obj {
    fn name(&self) -> String {
        match self {
            Obj::Device(n) | Obj::Directory(n) | Obj::Link(n) => n.to_string(),
            Obj::Drive(l) => format!(r"\GLOBAL??\{l}:"),
        }
    }
}

/// Open an object with this access to its permissions; the kind of object, for reading and changing them.
unsafe fn open_object(o: &Obj, access: u32) -> Result<(HANDLE, SE_OBJECT_TYPE), String> {
    match o {
        Obj::Device(path) => {
            let h = CreateFileW(wide(path).as_ptr(), access, FILE_SHARE_READ | FILE_SHARE_WRITE, null(), OPEN_EXISTING, 0, null_mut());
            if h == INVALID_HANDLE_VALUE {
                let e = GetLastError();
                return Err(if e == ERROR_ACCESS_DENIED { "changing it needs administrator rights".into() } else { format!("couldn't open it (Windows error {e})") });
            }
            if *path == NULL_PATH && GetFileType(h) != FILE_TYPE_CHAR {
                CloseHandle(h);
                return Err("it isn't the null device".into());
            }
            Ok((h, SE_FILE_OBJECT))
        }
        Obj::Directory(name) => nt_open(name, access, true),
        Obj::Link(_) | Obj::Drive(_) => nt_open(&o.name(), access, false),
    }
}

/// Open a directory or link in Windows' object namespace.
unsafe fn nt_open(name: &str, access: u32, directory: bool) -> Result<(HANDLE, SE_OBJECT_TYPE), String> {
    const STATUS_ACCESS_DENIED: i32 = 0xC000_0022_u32 as i32;
    let mut text: Vec<u16> = OsStr::new(name).encode_wide().collect();
    let bytes = (text.len() * 2) as u16;
    text.push(0);
    let us = UNICODE_STRING { Length: bytes, MaximumLength: bytes + 2, Buffer: text.as_mut_ptr() };
    let oa = OBJECT_ATTRIBUTES { Length: std::mem::size_of::<OBJECT_ATTRIBUTES>() as u32, RootDirectory: null_mut(), ObjectName: &us, Attributes: OBJ_CASE_INSENSITIVE, SecurityDescriptor: null(), SecurityQualityOfService: null() };
    let mut h: HANDLE = null_mut();
    let status = if directory { NtOpenDirectoryObject(&mut h, access, &oa) } else { NtOpenSymbolicLinkObject(&mut h, access, &oa) };
    if status < 0 {
        return Err(if status == STATUS_ACCESS_DENIED { "changing it needs administrator rights".into() } else { format!("couldn't open it (status {status:#x})") });
    }
    Ok((h, SE_KERNEL_OBJECT))
}

/// Whether an object's permissions let `sid` have `access`.
unsafe fn object_allows(o: &Obj, sid: PSID, access: u32) -> bool {
    let Ok((h, kind)) = open_object(o, READ_CONTROL) else { return false };
    let _h = Guard(|| {
        CloseHandle(h);
    });
    let mut dacl: *mut ACL = null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    if GetSecurityInfo(h, kind, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), &mut dacl, null_mut(), &mut sd) != ERROR_SUCCESS {
        return false;
    }
    let _sd = Guard(|| {
        LocalFree(sd);
    });
    allows(dacl, sid, access)
}

/// Give `sid` this access to an object, adding one entry and changing nothing else (unless it has it already).
unsafe fn grant_object(o: &Obj, sid: PSID, access: u32) -> Result<(), String> {
    let (h, kind) = open_object(o, READ_CONTROL | WRITE_DAC)?;
    let _h = Guard(|| {
        CloseHandle(h);
    });
    let mut dacl: *mut ACL = null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    let e = GetSecurityInfo(h, kind, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), &mut dacl, null_mut(), &mut sd);
    if e != ERROR_SUCCESS {
        return Err(format!("reading its permissions failed (Windows error {e})"));
    }
    let _sd = Guard(|| {
        LocalFree(sd);
    });
    if allows(dacl, sid, access) {
        return Ok(());
    }
    let ea = EXPLICIT_ACCESS_W {
        grfAccessPermissions: access,
        grfAccessMode: GRANT_ACCESS,
        grfInheritance: 0,
        Trustee: TRUSTEE_W { pMultipleTrustee: null_mut(), MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE, TrusteeForm: TRUSTEE_IS_SID, TrusteeType: TRUSTEE_IS_UNKNOWN, ptstrName: sid as *mut u16 },
    };
    let mut new: *mut ACL = null_mut();
    let e = SetEntriesInAclW(1, &ea, dacl, &mut new);
    if e != ERROR_SUCCESS {
        return Err(format!("building its permissions failed (Windows error {e})"));
    }
    let _new = Guard(|| {
        LocalFree(new as *mut c_void);
    });
    let e = SetSecurityInfo(h, kind, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), new, null());
    if e != ERROR_SUCCESS {
        return Err(format!("changing its permissions failed (Windows error {e})"));
    }
    Ok(())
}

/// Whether an ACL lets `sid` (directly) have all of `access`.
unsafe fn allows(dacl: *mut ACL, sid: PSID, access: u32) -> bool {
    if dacl.is_null() {
        return false;
    }
    let mut info: ACL_SIZE_INFORMATION = std::mem::zeroed();
    if GetAclInformation(dacl, &mut info as *mut _ as *mut c_void, std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32, AclSizeInformation) == 0 {
        return false;
    }
    (0..info.AceCount).any(|i| {
        let mut ace: *mut c_void = null_mut();
        if GetAce(dacl, i, &mut ace) == 0 {
            return false;
        }
        let a = ace as *const ACCESS_ALLOWED_ACE;
        (*a).Header.AceType as u32 == ACCESS_ALLOWED_ACE_TYPE && (*a).Mask & access == access && EqualSid(&(*a).SidStart as *const u32 as PSID, sid) != 0
    })
}

// --- helpers ---------------------------------------------------------------

struct Guard<F: FnMut()>(F);
impl<F: FnMut()> Drop for Guard<F> {
    fn drop(&mut self) {
        (self.0)()
    }
}

/// A SID and how to free it.
struct Sid(PSID, bool);
impl Drop for Sid {
    fn drop(&mut self) {
        unsafe {
            if self.1 {
                FreeSid(self.0);
            } else {
                LocalFree(self.0);
            }
        }
    }
}

fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain(Some(0)).collect()
}

fn last_error(what: &str) -> String {
    format!("{what} failed (Windows error {})", unsafe { GetLastError() })
}

unsafe fn create_container(name: &str) -> Result<Sid, String> {
    let n = wide(name);
    let desc = wide("Commands Athena runs through athena-connect");
    let mut sid: PSID = null_mut();
    let hr = CreateAppContainerProfile(n.as_ptr(), n.as_ptr(), desc.as_ptr(), null(), 0, &mut sid);
    if hr == ALREADY_EXISTS {
        return derive_container(name);
    }
    if hr < 0 {
        return Err(format!("couldn't create the sandbox (error {hr:#x})"));
    }
    Ok(Sid(sid, true))
}

unsafe fn derive_container(name: &str) -> Result<Sid, String> {
    let mut sid: PSID = null_mut();
    let hr = DeriveAppContainerSidFromAppContainerName(wide(name).as_ptr(), &mut sid);
    if hr < 0 {
        return Err(format!("couldn't find the sandbox (error {hr:#x})"));
    }
    Ok(Sid(sid, true))
}

unsafe fn capability(name: &str) -> Result<Sid, String> {
    let (mut groups, mut group_count, mut caps, mut cap_count) = (null_mut::<PSID>(), 0u32, null_mut::<PSID>(), 0u32);
    if DeriveCapabilitySidsFromName(wide(name).as_ptr(), &mut groups, &mut group_count, &mut caps, &mut cap_count) == 0 {
        return Err(last_error("DeriveCapabilitySidsFromName"));
    }
    for i in 0..group_count as usize {
        LocalFree(*groups.add(i));
    }
    LocalFree(groups as *mut c_void);
    if cap_count == 0 {
        LocalFree(caps as *mut c_void);
        return Err(format!("no capability {name}"));
    }
    let sid = *caps;
    for i in 1..cap_count as usize {
        LocalFree(*caps.add(i));
    }
    LocalFree(caps as *mut c_void);
    Ok(Sid(sid, false))
}

/// A drive without permissions (FAT, exFAT) or on the network can't keep a sandboxed command in the folder.
unsafe fn check_volume(folder: &Path) -> Result<(), String> {
    let p = wide(folder);
    let mut root = [0u16; 512];
    if GetVolumePathNameW(p.as_ptr(), root.as_mut_ptr(), root.len() as u32) == 0 {
        return Err(last_error("finding the folder's drive"));
    }
    if GetDriveTypeW(root.as_ptr()) == DRIVE_REMOTE {
        return Err("the folder is on a network drive, where Windows can't keep a command inside it".into());
    }
    let mut flags = 0u32;
    let mut fs = [0u16; 64];
    if GetVolumeInformationW(root.as_ptr(), null_mut(), 0, null_mut(), null_mut(), &mut flags, fs.as_mut_ptr(), fs.len() as u32) == 0 {
        return Err(last_error("reading the folder's drive"));
    }
    if flags & FILE_PERSISTENT_ACLS == 0 {
        let name = String::from_utf16_lossy(&fs[..fs.iter().position(|c| *c == 0).unwrap_or(0)]);
        return Err(format!("the folder's drive is formatted {name}, which has no permissions for Windows to enforce; use a folder on an NTFS drive"));
    }
    Ok(())
}

/// Give `sid` this access to a folder and everything in it (unless it already has it).
unsafe fn grant(path: &Path, sid: PSID, access: u32) -> Result<(), String> {
    let p = wide(path);
    let mut dacl: *mut ACL = null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    let e = GetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), &mut dacl, null_mut(), &mut sd);
    if e != ERROR_SUCCESS {
        return Err(format!("reading its permissions failed (Windows error {e})"));
    }
    let _sd = Guard(|| {
        LocalFree(sd);
    });
    if has_grant(dacl, sid, access) {
        return Ok(());
    }
    let mut control = 0u16;
    let mut revision = 0u32;
    GetSecurityDescriptorControl(sd, &mut control, &mut revision);
    let ea = EXPLICIT_ACCESS_W {
        grfAccessPermissions: access,
        grfAccessMode: GRANT_ACCESS,
        grfInheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
        Trustee: TRUSTEE_W { pMultipleTrustee: null_mut(), MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE, TrusteeForm: TRUSTEE_IS_SID, TrusteeType: TRUSTEE_IS_UNKNOWN, ptstrName: sid as *mut u16 },
    };
    let mut new: *mut ACL = null_mut();
    let e = SetEntriesInAclW(1, &ea, dacl, &mut new);
    if e != ERROR_SUCCESS {
        return Err(format!("building its permissions failed (Windows error {e})"));
    }
    let _new = Guard(|| {
        LocalFree(new as *mut c_void);
    });
    // Keep the folder's own setting for inheriting from its parent exactly as it was.
    let mut info = DACL_SECURITY_INFORMATION;
    if control & SE_DACL_PROTECTED != 0 {
        info |= PROTECTED_DACL_SECURITY_INFORMATION;
    }
    let e = SetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, info, null_mut(), null_mut(), new, null());
    if e != ERROR_SUCCESS {
        return Err(format!("changing its permissions failed (Windows error {e})"));
    }
    Ok(())
}

/// Let this folder's container see that each folder above `path` exists (its attributes: not what's in it, not
/// even its name list). Tools that work out a path's real name (Git, through Windows' final-path lookup) then check
/// every folder above it on the way down, and stop when one can't be seen ("unable to create directory").
/// Best effort: a folder above that only an administrator may change (C:\, C:\Users) just stays as it is.
unsafe fn show_parents(path: &Path, sid: PSID) {
    const SEE_THAT_IT_EXISTS: u32 = 0x0080 | 0x0010_0000; // FILE_READ_ATTRIBUTES | SYNCHRONIZE
    for parent in path.ancestors().skip(1) {
        let _ = grant_here(parent, sid, SEE_THAT_IT_EXISTS);
    }
}

/// Give `sid` this access to one folder itself (not what's inside it). Set with SetFileSecurityW, which changes just
/// this folder: SetNamedSecurityInfoW would also walk everything below it to re-apply inheritance (all of C:\Users).
unsafe fn grant_here(path: &Path, sid: PSID, access: u32) -> Result<(), String> {
    let p = wide(path);
    let mut dacl: *mut ACL = null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    let e = GetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), &mut dacl, null_mut(), &mut sd);
    if e != ERROR_SUCCESS {
        return Err(format!("reading its permissions failed (Windows error {e})"));
    }
    let _sd = Guard(|| {
        LocalFree(sd);
    });
    if allows(dacl, sid, access) {
        return Ok(());
    }
    let mut control = 0u16;
    let mut revision = 0u32;
    GetSecurityDescriptorControl(sd, &mut control, &mut revision);
    let ea = EXPLICIT_ACCESS_W {
        grfAccessPermissions: access,
        grfAccessMode: GRANT_ACCESS,
        grfInheritance: 0,
        Trustee: TRUSTEE_W { pMultipleTrustee: null_mut(), MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE, TrusteeForm: TRUSTEE_IS_SID, TrusteeType: TRUSTEE_IS_UNKNOWN, ptstrName: sid as *mut u16 },
    };
    let mut new: *mut ACL = null_mut();
    if SetEntriesInAclW(1, &ea, dacl, &mut new) != ERROR_SUCCESS {
        return Err("building its permissions failed".into());
    }
    let _new = Guard(|| {
        LocalFree(new as *mut c_void);
    });
    let mut abs: SECURITY_DESCRIPTOR = std::mem::zeroed();
    let psd = &mut abs as *mut SECURITY_DESCRIPTOR as PSECURITY_DESCRIPTOR;
    if InitializeSecurityDescriptor(psd, SECURITY_DESCRIPTOR_REVISION) == 0 || SetSecurityDescriptorDacl(psd, 1, new, 0) == 0 {
        return Err(last_error("building its security descriptor"));
    }
    // Keep whether it inherits from its own parent exactly as it was.
    let keep = control & (SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED);
    if keep != 0 {
        SetSecurityDescriptorControl(psd, keep, keep);
    }
    if SetFileSecurityW(p.as_ptr(), DACL_SECURITY_INFORMATION, psd) == 0 {
        return Err(last_error("changing its permissions"));
    }
    Ok(())
}

/// Label a folder and everything in it low integrity, so a container may write there (unless it already is).
unsafe fn label_low(path: &Path) -> Result<(), String> {
    let p = wide(path);
    let mut sacl: *mut ACL = null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    if GetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, null_mut(), null_mut(), null_mut(), &mut sacl, &mut sd) == ERROR_SUCCESS {
        let low = has_low_label(sacl);
        LocalFree(sd);
        if low {
            return Ok(());
        }
    }
    // Low, inherited by everything inside, and only stopping writes from below low (nothing is below it).
    let mut label: PSECURITY_DESCRIPTOR = null_mut();
    if ConvertStringSecurityDescriptorToSecurityDescriptorW(wide("S:(ML;OICI;NW;;;LW)").as_ptr(), SDDL_REVISION_1, &mut label, null_mut()) == 0 {
        return Err(last_error("building the label"));
    }
    let _label = Guard(|| {
        LocalFree(label);
    });
    let (mut present, mut defaulted, mut new_sacl) = (0, 0, null_mut::<ACL>());
    if GetSecurityDescriptorSacl(label, &mut present, &mut new_sacl, &mut defaulted) == 0 || present == 0 {
        return Err(last_error("reading the label"));
    }
    let mut e = SetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, null_mut(), null_mut(), null(), new_sacl);
    if e == ERROR_ACCESS_DENIED {
        // Changing a label takes the "take ownership" right, which a folder's owner may not have yet but can always
        // give themselves (owners can change permissions). Give it to you, on this folder and what's inside, and retry.
        allow_relabel(path)?;
        e = SetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, null_mut(), null_mut(), null(), new_sacl);
    }
    if e != ERROR_SUCCESS {
        return Err(format!("setting its integrity label failed (Windows error {e})"));
    }
    Ok(())
}

/// Give the person running the connector the "take ownership" right on a folder and everything in it.
unsafe fn allow_relabel(path: &Path) -> Result<(), String> {
    const WRITE_OWNER: u32 = 0x0008_0000;
    let p = wide(path);
    let mut dacl: *mut ACL = null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    let e = GetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), &mut dacl, null_mut(), &mut sd);
    if e != ERROR_SUCCESS {
        return Err(format!("reading its permissions failed (Windows error {e})"));
    }
    let _sd = Guard(|| {
        LocalFree(sd);
    });
    let mut control = 0u16;
    let mut revision = 0u32;
    GetSecurityDescriptorControl(sd, &mut control, &mut revision);
    let mut me = wide("CURRENT_USER");
    let ea = EXPLICIT_ACCESS_W {
        grfAccessPermissions: WRITE_OWNER,
        grfAccessMode: GRANT_ACCESS,
        grfInheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
        Trustee: TRUSTEE_W { pMultipleTrustee: null_mut(), MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE, TrusteeForm: TRUSTEE_IS_NAME, TrusteeType: TRUSTEE_IS_UNKNOWN, ptstrName: me.as_mut_ptr() },
    };
    let mut new: *mut ACL = null_mut();
    let e = SetEntriesInAclW(1, &ea, dacl, &mut new);
    if e != ERROR_SUCCESS {
        return Err(format!("building its permissions failed (Windows error {e})"));
    }
    let _new = Guard(|| {
        LocalFree(new as *mut c_void);
    });
    let mut info = DACL_SECURITY_INFORMATION;
    if control & SE_DACL_PROTECTED != 0 {
        info |= PROTECTED_DACL_SECURITY_INFORMATION;
    }
    let e = SetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, info, null_mut(), null_mut(), new, null());
    if e != ERROR_SUCCESS {
        return Err(format!("you don't have permission to change this folder's permissions (Windows error {e}); if an administrator created it, run athena-connect once from an administrator terminal, or use a folder you created"));
    }
    Ok(())
}

unsafe fn has_low_label(sacl: *mut ACL) -> bool {
    if sacl.is_null() {
        return false;
    }
    let mut low: PSID = null_mut();
    if ConvertStringSidToSidW(wide("S-1-16-4096").as_ptr(), &mut low) == 0 {
        return false;
    }
    let _low = Guard(|| {
        LocalFree(low);
    });
    let mut info: ACL_SIZE_INFORMATION = std::mem::zeroed();
    if GetAclInformation(sacl, &mut info as *mut _ as *mut c_void, std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32, AclSizeInformation) == 0 {
        return false;
    }
    for i in 0..info.AceCount {
        let mut ace: *mut c_void = null_mut();
        if GetAce(sacl, i, &mut ace) == 0 {
            continue;
        }
        // A label ACE has the same layout as an allowed ACE: header, mask, SID.
        let a = ace as *const ACCESS_ALLOWED_ACE;
        let flags = (*a).Header.AceFlags as u32;
        if (*a).Header.AceType as u32 == SYSTEM_MANDATORY_LABEL_ACE_TYPE && flags & INHERITED_ACE == 0 && flags & SUB_CONTAINERS_AND_OBJECTS_INHERIT == SUB_CONTAINERS_AND_OBJECTS_INHERIT && EqualSid(&(*a).SidStart as *const u32 as PSID, low) != 0 {
            return true;
        }
    }
    false
}

unsafe fn has_grant(dacl: *mut ACL, sid: PSID, access: u32) -> bool {
    if dacl.is_null() {
        return false;
    }
    let mut info: ACL_SIZE_INFORMATION = std::mem::zeroed();
    if GetAclInformation(dacl, &mut info as *mut _ as *mut c_void, std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32, AclSizeInformation) == 0 {
        return false;
    }
    for i in 0..info.AceCount {
        let mut ace: *mut c_void = null_mut();
        if GetAce(dacl, i, &mut ace) == 0 {
            continue;
        }
        let a = ace as *const ACCESS_ALLOWED_ACE;
        let flags = (*a).Header.AceFlags as u32;
        if (*a).Header.AceType as u32 == ACCESS_ALLOWED_ACE_TYPE && flags & INHERITED_ACE == 0 && flags & SUB_CONTAINERS_AND_OBJECTS_INHERIT == SUB_CONTAINERS_AND_OBJECTS_INHERIT && (*a).Mask & access == access && EqualSid(&(*a).SidStart as *const u32 as PSID, sid) != 0 {
            return true;
        }
    }
    false
}
