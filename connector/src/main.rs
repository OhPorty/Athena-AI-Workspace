//! athena-connect: gives an Athena server access to one folder on this
//! computer, and nothing else.

use athena_connect::{client, sandbox};

const HELP: &str = "athena-connect: give your Athena access to one folder on this computer, and nothing else.

  athena-connect login <address>   pair this computer with your Athena (once), e.g. https://athena.example.com
  athena-connect [folder]          give Athena access to this folder (default: the current one) until you close the terminal;
                                   continues your latest conversation in that folder
  athena-connect --new [folder]    the same, in a new conversation
  athena-connect logout            forget this computer's key
  athena-connect update            install the latest release in place of this one
  athena-connect allow <path>      let commands in this folder also read <path> (read only; you decide)
  athena-connect disallow <path>   take it back; `athena-connect allowed` lists them
  athena-connect setup             let ordinary tools work in the sandbox, once per computer (--undo removes it):
                                   Windows: NUL and drive letters (asks for administrator approval);
                                   Linux: each command's own process list (asks for sudo, on Ubuntu)
";

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // The command helper: lock down, then become the shell. Never returns on success.
    if args.get(1).map(String::as_str) == Some("__run") {
        std::process::exit(run_helper(&args[2..]));
    }
    athena_connect::update::tidy();
    let result = match args.get(1).map(String::as_str) {
        Some("-h" | "--help" | "help") => {
            print!("{HELP}");
            Ok(())
        }
        Some("update") => athena_connect::update::update(),
        Some("-V" | "--version") => {
            println!("athena-connect {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        Some("login") => match args.get(2) {
            Some(server) => client::login(server),
            None => Err("Give your Athena's address: athena-connect login https://athena.example.com".into()),
        },
        Some("allow") => match args.get(2) {
            Some(path) => allow_here(path),
            None => Err("Name what commands here may read: athena-connect allow <path>".into()),
        },
        Some("disallow") => match args.get(2) {
            Some(path) => disallow_here(path),
            None => Err("Name what to take back: athena-connect disallow <path>".into()),
        },
        Some("allowed") => {
            let here = std::env::current_dir().unwrap_or_else(|_| ".".into());
            let all = athena_connect::allow::load(&here);
            if all.is_empty() {
                println!("Commands in {} may read nothing outside it beyond the system and your toolchains.", here.display());
            } else {
                println!("Commands in {} may also read:", here.display());
                for p in all {
                    println!("  {}", p.display());
                }
            }
            Ok(())
        }
        Some("setup" | "setup-null") => {
            let undo = args.iter().any(|a| a == "--undo");
            let report = args.iter().position(|a| a == "--report").and_then(|i| args.get(i + 1)).map(String::as_str);
            athena_connect::setup::setup(undo, report)
        }
        // The startup task setup adds (and 0.2.4's): open them again after a restart.
        // The sandbox helper's probe (Linux): can commands get their own process list and /proc here?
        Some("__probe-proc") => std::process::exit(sandbox::probe_proc()),
        // setup's part that runs as root (Linux, through sudo): see setup.rs.
        Some("__setup-root") => std::process::exit(match athena_connect::setup::linux_root(args.get(2).map(String::as_str) == Some("--undo")) {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("athena-connect: {e}");
                1
            }
        }),
        Some("__open-devices" | "__open-null") => std::process::exit(if sandbox::open_devices().is_ok() { 0 } else { 1 }),
        Some("logout") => std::fs::remove_file(client::config_file()).map(|_| println!("This computer's key is forgotten. (Remove it in Athena's settings too.)")).map_err(|_| "This computer wasn't paired.".into()),
        Some("--new" | "-n") => match args.get(2) {
            Some(folder) => client::run(std::path::Path::new(folder), true),
            None => client::run(&std::env::current_dir().unwrap_or_else(|_| ".".into()), true),
        },
        Some(folder) => client::run(std::path::Path::new(folder), args.get(2).map(String::as_str) == Some("--new")),
        None => client::run(&std::env::current_dir().unwrap_or_else(|_| ".".into()), false),
    };
    if let Err(e) = result {
        eprintln!("athena-connect: {e}");
        std::process::exit(1);
    }
}

/// `athena-connect allow <path>`, in the project folder: let its commands read that path, read only (allow.rs).
fn allow_here(path: &str) -> Result<(), String> {
    let here = std::env::current_dir().map_err(|e| e.to_string())?;
    let real = athena_connect::allow::check(&here, std::path::Path::new(path), dirs::home_dir().as_deref())?;
    let fence = sandbox::Fence::for_folder(&here, &std::env::temp_dir());
    sandbox::open_allowed(&fence, &real)?;
    athena_connect::allow::add(&here, &real)?;
    println!("Commands in {} may now read {} (read only). `athena-connect disallow \"{}\"` takes it back.", here.display(), real.display(), real.display());
    Ok(())
}

/// `athena-connect disallow <path>`, in the project folder: take one back.
fn disallow_here(path: &str) -> Result<(), String> {
    let here = std::env::current_dir().map_err(|e| e.to_string())?;
    let fence = sandbox::Fence::for_folder(&here, &std::env::temp_dir());
    match athena_connect::allow::remove(&here, std::path::Path::new(path))? {
        Some(real) => {
            sandbox::close_allowed(&fence, &real)?;
            println!("Commands in {} may no longer read {}.", here.display(), real.display());
        }
        None => println!("{path} wasn't allowed for {}.", here.display()),
    }
    Ok(())
}

/// `athena-connect __run <fence json> <command>`: run the command inside the sandbox.
fn run_helper(args: &[String]) -> i32 {
    let (Some(fence), Some(command)) = (args.first(), args.get(1)) else {
        eprintln!("athena-connect __run: missing arguments");
        return 2;
    };
    let fence: sandbox::Fence = match serde_json::from_str(fence) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("athena-connect __run: bad fence: {e}");
            return 2;
        }
    };
    sandbox::run(&fence, command)
}
