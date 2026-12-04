# athena-connect

Gives your [Athena](https://github.com/OhPorty) access to **one folder** on this computer, for as long as the terminal stays open. Athena keeps running on its server; this small program is how it reaches the folder.

```
cd ~/projects/my-app
athena-connect
```

It prints a link and a QR code. Running it again in the same folder continues your latest conversation there (`athena-connect --new` starts a new one). Open it on your phone or any computer, and you're in a conversation where Athena works in `~/projects/my-app`. You can type here too. Close the terminal (or press Ctrl+C) and Athena's access ends.

## Install

**Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/OhPorty/athena-connect/main/install.sh | sh
```

**Windows** (PowerShell)

```powershell
irm https://raw.githubusercontent.com/OhPorty/athena-connect/main/install.ps1 | iex
```

Both download the latest release, check it against the release's `SHA256SUMS`, and install it for your user (no admin rights). You can also download a program from [Releases](https://github.com/OhPorty/athena-connect/releases) yourself, or build it with `cargo build --release`.

## Use

```
athena-connect login https://your-athena   # once per computer: your username, password and authenticator code
athena-connect [folder]                    # give Athena that folder (default: the one you're in), continuing your latest conversation there
athena-connect --new [folder]              # the same, in a new conversation
athena-connect logout                      # forget this computer's key
athena-connect update                      # install the latest release (checked against its SHA256SUMS) in place of this one
athena-connect setup                       # once per computer, so ordinary tools work in the sandbox (see below)
athena-connect allow <path>                # let commands in this folder also read <path>, read only (see below)
athena-connect disallow <path>             # take it back; `athena-connect allowed` lists them
```

Logging in gives this computer its own key, which is stored in your user's config folder and is readable only by you. Your password isn't stored. You can remove a computer at any time in Athena's settings under Account & security. Its key then stops working.

## Set up once per computer: `athena-connect setup`

Commands run in a sandbox (below), and on some computers the sandbox, as the system makes it, refuses things that ordinary tools need. `athena-connect` says so when it starts. Run `athena-connect setup` once to fix it. It changes only what athena-connect's own sandboxes may do, never what Athena can reach: commands still can't open anything outside the folder. `athena-connect setup --undo` removes it.

- **Linux (Ubuntu and others with AppArmor's restriction): needs `sudo`, once.** Landlock can only make a program's own process information (`/proc/self`) readable as it is when the sandbox is made, so a program a command starts can't read its own. .NET's compiler, for one, then can't start ("Failed to create CoreCLR, HRESULT: 0x8007000E"). Making all of `/proc` readable would show every process on the computer, so instead each command gets its own process list and its own `/proc`, in a user namespace, showing only that command's processes. Ubuntu lets only programs with an AppArmor profile make one. `setup` asks for `sudo` to copy athena-connect to `/usr/local/lib/athena-connect/`, where only root can change it, and to install a profile (`/etc/apparmor.d/athena-connect`) that lets that copy, and only that copy, make one. Where the system allows it already, `setup` has nothing to do and says so. Without it, commands still run, without `/proc`.
- **Windows: needs administrator approval, once.** Windows doesn't let sandboxed programs open its null device (`NUL`, before Windows 11 24H2), which cargo, git and Python use, or find a path's drive letter, which cargo does for every package it unpacks ("failed to open NUL device: Access is denied", "Access is denied. (os error 5) while canonicalizing"). Some installers also leave sandboxes out of their folder in Program Files (Node's does). `setup` opens the null device, (read only) the names Windows resolves drive letters through, and (read only) the toolchain folders on your PATH, each to athena-connect's sandboxes only, not to other sandboxed apps. Windows resets the first two at every restart, so it also adds a startup task that does it again; the task runs a copy of athena-connect in Program Files, where only administrators can change it. Run from a normal window, `setup` asks for approval (UAC) and does the work in a hidden window, whose errors it shows in yours.

In the terminal you'll see what Athena reads, edits and runs. When it asks permission (for example, to edit a file or run a command that changes things), answer `y` or `n` here or in the website.

## Only that folder

Athena can't reach anything outside the folder you started `athena-connect` in. This is enforced here, on your computer, by this program and your operating system. It doesn't rely on Athena (or the model behind it) behaving.

- **Files.** Every path is resolved on this computer, including `..`, absolute paths and symbolic links. Anything that leads outside the folder is refused.
- **Commands (Linux).** Commands run in a sandbox ([Landlock](https://docs.kernel.org/userspace-api/landlock.html), Linux 6.2 or newer). They can read and write the folder and a private temporary folder. They can read, but not change, the system's programs and libraries and your toolchains' program folders (Rust, Node, Python, Go...) on your PATH, wherever they are. Secrets kept next to them, like Cargo's crates.io token, are not readable. Nothing else is reachable: no home folder, no SSH keys, no other projects. After `setup` (or where the system allows it), each command also has its own process list: it can read its own `/proc`, which shows only its own processes, never the rest of the computer's.
- **Commands (Windows).** Commands run in PowerShell inside an [AppContainer](https://learn.microsoft.com/windows/win32/secauthz/appcontainer-isolation), the sandbox Windows uses for Store apps and browser tabs, with the same rules. A command in it can only open what has been opened to it: the folder, a private temporary folder, and (read only) the toolchain folders on your PATH and Rust's homes, on any drive. Windows' own folders are readable as usual. Your documents, SSH keys and other projects are not. Some notes:
  - The first time you use a folder, `athena-connect` adds itself to the permissions of that folder and of your toolchain folders. For big folders this can take a minute; after that it's instant. These entries only let that folder's own sandbox in, and they stay so the setup isn't repeated.
  - The folder has to be on an NTFS drive. On FAT or exFAT drives (many USB sticks) and network drives, Windows has no permissions to enforce, so commands stay off there. For the same reason, a command could read a FAT or exFAT USB stick plugged into the computer.
  - Commands can download from the internet (cargo, npm, pip) but can't reach other computers on your local network.
  - A dev server a command starts (Vite, `npm run dev`, a Python or Rust server) opens in your browser at a nearby address that `athena-connect` prints, like `http://localhost:55173` for port 5173, and Athena is told it too. Windows keeps the rest of the computer, your browser included, out of the sandbox, so `athena-connect` carries the connections itself: over named pipes only that folder's sandbox can open, on this computer's localhost only, with nothing to set up. Other computers can't reach it.
  - Athena can also open such a page in its own browser to test it (click, type, read what's on the page, see it): through `athena-connect`'s connection, for that folder's own servers only. Nothing else on this computer can be reached that way.
  - During a session the folder also gets a free drive letter (like `subst`, e.g. `Z:`), which you may see in File Explorer. Commands start there, because PowerShell otherwise looks at the folders above where it starts. The drive letter is removed when the session ends.
- **Toolchains work in it.** What toolchains would look for in your home folder or registry is given to them in folders of their own instead: downloads and build caches (Cargo, npm, pip, Go, NuGet) in the project folder's own dependency cache, kept between sessions so dependencies aren't downloaded again (`%LOCALAPPDATA%\athena-connect\cache` on Windows, `~/.local/share/athena-connect/cache` on Linux, one per project folder, writable only by that folder's commands, so one project can't change what another builds with; delete it any time to free the space), settings (Linux: `~/.config`, `~/.cache` and `~/.local/share` as private copies), and for Git just your name and e-mail (your `~/.gitconfig` stays unreadable, since it can hold credentials). On Windows, Visual Studio's developer environment (found outside the sandbox with `vswhere` and `vcvars`) is given to every command, so Rust, `cc` and CMake find the C/C++ compiler, linker and Windows SDK. A suite of real work per toolchain (Rust, C, Git, Python, Node, .NET, Go, CMake) runs in the sandbox on Windows and Linux on every change. Known gaps on Windows, which Athena explains to its model when they come up:
  - MSYS programs (Git for Windows' `sh` and `bash`, so Git hooks written as shell scripts) can't start in a sandbox until MSYS2's runtime fix ([#403](https://github.com/msys2/msys2-runtime/pull/403)) is released.
  - `python -m venv` with pip, in one step: make the venv with `--without-pip`, then run its `python -m ensurepip` (Python's private temporary folders leave sandboxes out, [cpython#134587](https://github.com/python/cpython/issues/134587); athena-connect works around it everywhere except inside venv's own setup).
- **Outside paths you allow.** Sometimes a program needs to read something outside the folder, like a tool's data in `C:\ProgramData\SomeTool`. You decide: Athena's model can ask (Athena then asks you, with the reason), or you run `athena-connect allow <path>` in the project folder. It's read only, for that folder's commands only, remembered, and listed each time `athena-connect` starts there; `athena-connect disallow <path>` takes it back. Whoever approves, `athena-connect` never opens a whole drive, your user folder or anything containing the project, another user's folder, or where credentials are kept (`~/.ssh`, `~/.aws`, `~/.gnupg` and the like). On Windows, a path whose permissions only an administrator can change (most of `C:\ProgramData`) needs `athena-connect allow` run from a terminal opened as administrator; `athena-connect` says so.
- **What it finds at start.** `athena-connect` checks which common programs (cargo, node, npm, python, git, go, dotnet, cmake, java, and Visual Studio's compiler) are installed but out of the sandbox's reach, says so (with what fixes it), and tells Athena, so a program the sandbox can't reach is never mistaken for one that isn't installed.
- **Proven before use.** Before turning commands on, `athena-connect` runs a test command in the sandbox that tries to read a file outside the folder. Commands are turned on only if that command runs and the read fails. If this computer can't confine commands, they stay off and Athena can still read, search and edit files.
- **When you close the terminal**, every command Athena started is stopped and the private temporary folder is removed.

## Releases

Pushing a tag like `v0.1.0` builds the Linux (x86_64 and ARM64) and Windows programs and publishes them, with checksums, as a GitHub release.
