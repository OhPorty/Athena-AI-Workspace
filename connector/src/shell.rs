//! Command lines written for bash, made to work in Windows PowerShell (5.1, the one every Windows has).

/// Defined before every command: whether what ran since error number `since` succeeded. A program's exit code is
/// what counts for programs, and a PowerShell command's own error for those; lines a program wrote to its error
/// output (Windows PowerShell turns them into errors under `2>&1`) aren't failures. In a command that asks for
/// errors to be ignored (`-ErrorAction SilentlyContinue`; Windows PowerShell still records them), only exit codes
/// count: see `quiets_errors`.
pub const POWERSHELL_PRELUDE: &str = "function __AthenaOk($since) { if ($script:__athenaQuiet) { return ($global:LASTEXITCODE -eq 0) }; $n = $Error.Count - $since; $bad = 0; if ($n -gt 0) { $bad = @($Error | Select-Object -First $n | Where-Object { $_.FullyQualifiedErrorId -notlike 'NativeCommandError*' }).Count }; return (($global:LASTEXITCODE -eq 0) -and ($bad -eq 0)) }";

/// Whether a command asks PowerShell to ignore its errors (`-ErrorAction SilentlyContinue`, `-ea 0`, or the
/// preference variable): then a command's own errors are what it chose not to treat as failures.
pub fn quiets_errors(command: &str) -> bool {
    let c = command.to_lowercase();
    let words: Vec<&str> = c.split_whitespace().collect();
    words.windows(2).any(|w| matches!(w[0], "-erroraction" | "-ea") && matches!(w[1].trim_matches(|ch| ch == '\'' || ch == '"' || ch == ';'), "silentlycontinue" | "0"))
        || c.split_whitespace().collect::<String>().contains("$erroractionpreference='silentlycontinue'")
        || c.split_whitespace().collect::<String>().contains("$erroractionpreference=\"silentlycontinue\"")
}

/// A command as Windows PowerShell can run it:
/// - `a && b` runs b only if a succeeded, `a || b` only if it failed (Windows PowerShell has neither);
/// - `2>&1` is dropped: the connector collects a command's error output with its output already, and under it
///   Windows PowerShell turns every line a program writes there (like cargo's "Compiling …") into an error;
/// - `where x y` at the start of a command finds programs, as PowerShell's Get-Command (every match on PATH, like
///   where.exe; nothing found is an error): in PowerShell `where` is Where-Object (a filter), so it found nothing and
///   said nothing, and where.exe itself can't search PATH from inside the sandbox; `| where { ... }` stays the filter;
/// - `curl` at the start of a command (or of a pipeline stage) is curl.exe, the real one Windows ships: in Windows
///   PowerShell `curl` is Invoke-WebRequest, which takes none of curl's options;
/// - `| head -n 5` and `| tail -n 5` become `Select-Object -First 5` / `-Last 5` (Windows has no head or tail);
/// - before `Select-Object -First`, what feeds it runs to the end first (`(cargo search x) | Select-Object -First 5`):
///   otherwise PowerShell stops the program once it has enough lines, and its exit code becomes -1, a failure,
///   though the output was right.
///
/// Only text outside quotes is changed (and chains only outside brackets and braces); a command with none of
/// this is left exactly as it is.
pub fn for_powershell(command: &str) -> String {
    let mut parts: Vec<(Option<&'static str>, String)> = vec![(None, String::new())];
    let mut quote: Option<char> = None;
    let mut depth = 0i32;
    let chars: Vec<char> = command.chars().collect();
    let mut i = 0;
    let mut changed = false;
    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        let current = &mut parts.last_mut().unwrap().1;
        match quote {
            Some(q) => {
                current.push(c);
                if c == '`' && q == '"' {
                    if let Some(n) = next {
                        current.push(n);
                        i += 1;
                    }
                } else if c == q {
                    quote = None;
                }
            }
            None => match c {
                '\'' | '"' => {
                    quote = Some(c);
                    current.push(c);
                }
                '`' => {
                    current.push(c);
                    if let Some(n) = next {
                        current.push(n);
                        i += 1;
                    }
                }
                '(' | '{' | '[' => {
                    depth += 1;
                    current.push(c);
                }
                ')' | '}' | ']' => {
                    depth -= 1;
                    current.push(c);
                }
                '2' if chars[i..].starts_with(&['2', '>', '&', '1']) && (i == 0 || chars[i - 1].is_whitespace()) => {
                    changed = true;
                    i += 3;
                }
                '&' | '|' if depth == 0 && next == Some(c) => {
                    parts.push((Some(if c == '&' { "&&" } else { "||" }), String::new()));
                    changed = true;
                    i += 1;
                }
                _ => current.push(c),
            },
        }
        i += 1;
    }
    for part in parts.iter_mut() {
        let statements = split_top(&part.1, ';');
        let mut any = false;
        let fixed: Vec<String> = statements
            .iter()
            .map(|s| {
                let s1 = real_curl(s).unwrap_or_else(|| s.clone());
                let s2 = program_finder(&s1).unwrap_or(s1);
                let s3 = pipeline(&s2).unwrap_or_else(|| s2.clone());
                any |= &s3 != s;
                s3
            })
            .collect();
        if any {
            part.1 = fixed.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect::<Vec<_>>().join("; ");
            changed = true;
        }
    }
    if !changed {
        return command.to_string();
    }
    if parts.len() == 1 {
        return parts[0].1.trim_end().to_string();
    }
    let start = "$__athenaSince = $Error.Count; $global:LASTEXITCODE = 0";
    let mut out = format!("{start}\n{}", parts[0].1.trim());
    for (op, part) in &parts[1..] {
        let test = if *op == Some("&&") { "(__AthenaOk $__athenaSince)" } else { "(-not (__AthenaOk $__athenaSince))" };
        out.push_str(&format!("\nif {test} {{\n{start}\n{}", part.trim()));
    }
    out.push_str(&"\n}".repeat(parts.len() - 1));
    out
}

/// `curl ...` as `curl.exe ...` in every pipeline stage that starts with it, or None if none does.
fn real_curl(statement: &str) -> Option<String> {
    let stages = split_top(statement, '|');
    let mut any = false;
    let fixed: Vec<String> = stages
        .iter()
        .map(|s| {
            let t = s.trim_start();
            let lead = &s[..s.len() - t.len()];
            match t.get(..4) {
                Some(w) if w.eq_ignore_ascii_case("curl") && t[4..].chars().next().map_or(true, char::is_whitespace) => {
                    any = true;
                    format!("{lead}curl.exe{}", &t[4..])
                }
                _ => s.clone(),
            }
        })
        .collect();
    any.then(|| fixed.join("|"))
}

/// `where x y` (the program finder) as Get-Command, when it starts a statement; whatever is piped on stays.
fn program_finder(statement: &str) -> Option<String> {
    let stages = split_top(statement, '|');
    let t = stages[0].trim();
    let lower = t.to_lowercase();
    let rest = lower.strip_prefix("where ")?;
    let first = rest.trim_start().chars().next()?;
    // A filter (`where { ... }`, `where Name -eq x`), or where.exe's own switches (/r, /q): left alone.
    if matches!(first, '{' | '-' | '(' | '$' | '/') || rest.split_whitespace().any(|w| w.starts_with('-') || w.starts_with('/')) {
        return None;
    }
    let names: Vec<&str> = t[6..].split_whitespace().collect();
    let found = format!("Get-Command -CommandType Application -All {} | ForEach-Object Source", names.join(", "));
    Some(std::iter::once(found).chain(stages[1..].iter().map(|s| s.trim().to_string())).collect::<Vec<_>>().join(" | "))
}

/// A pipeline with head/tail translated and whatever feeds `Select-Object -First` run to the end first, or None
/// when there's nothing to change.
fn pipeline(part: &str) -> Option<String> {
    let mut stages = split_top(part, '|');
    if stages.len() < 2 {
        return None;
    }
    let mut changed = false;
    for stage in stages.iter_mut().skip(1) {
        if let Some(select) = head_or_tail(stage.trim()) {
            *stage = select;
            changed = true;
        }
    }
    let join = |s: &[String]| s.iter().map(|x| x.trim()).collect::<Vec<_>>().join(" | ");
    let first = stages.iter().skip(1).position(|s| is_select_first(s.trim())).map(|i| i + 1);
    if let Some(k) = first {
        let feed = join(&stages[..k]);
        if !(feed.starts_with('(') && feed.ends_with(')')) {
            return Some(format!("({feed}) | {}", join(&stages[k..])));
        }
    }
    changed.then(|| join(&stages))
}

/// `head`, `head -5`, `head -n 5`, `head -n5`, `head --lines=5` (and tail) as Select-Object.
fn head_or_tail(stage: &str) -> Option<String> {
    let mut words = stage.split_whitespace();
    let side = match words.next()? {
        "head" => "-First",
        "tail" => "-Last",
        _ => return None,
    };
    let rest: Vec<&str> = words.collect();
    let n = match rest.as_slice() {
        [] => "10".to_string(),
        ["-n", n] if n.parse::<u32>().is_ok() => n.to_string(),
        [one] => {
            let n = one.strip_prefix("--lines=").or_else(|| one.strip_prefix("-n")).or_else(|| one.strip_prefix('-'))?;
            n.parse::<u32>().ok()?.to_string()
        }
        _ => return None,
    };
    Some(format!("Select-Object {side} {n}"))
}

fn is_select_first(stage: &str) -> bool {
    let lower = stage.to_lowercase();
    let mut words = lower.split_whitespace();
    matches!(words.next(), Some("select-object" | "select")) && words.any(|w| w.starts_with("-f"))
}

/// A command split at `sep` (`|` or `;`) outside quotes, brackets and braces.
fn split_top(command: &str, sep: char) -> Vec<String> {
    let mut stages = vec![String::new()];
    let mut quote: Option<char> = None;
    let mut depth = 0i32;
    let mut chars = command.chars().peekable();
    while let Some(c) = chars.next() {
        let current = stages.last_mut().unwrap();
        match quote {
            Some(q) => {
                current.push(c);
                if c == '`' && q == '"' {
                    if let Some(n) = chars.next() {
                        current.push(n);
                    }
                } else if c == q {
                    quote = None;
                }
            }
            None => match c {
                '\'' | '"' => {
                    quote = Some(c);
                    current.push(c);
                }
                '`' => {
                    current.push(c);
                    if let Some(n) = chars.next() {
                        current.push(n);
                    }
                }
                '(' | '{' | '[' => {
                    depth += 1;
                    current.push(c);
                }
                ')' | '}' | ']' => {
                    depth -= 1;
                    current.push(c);
                }
                c if c == sep && depth == 0 => stages.push(String::new()),
                _ => current.push(c),
            },
        }
    }
    stages
}

#[cfg(test)]
mod tests {
    use super::for_powershell;

    #[test]
    fn where_finds_programs_unless_it_filters() {
        let find = |names: &str| format!("Get-Command -CommandType Application -All {names} | ForEach-Object Source");
        assert_eq!(for_powershell("where gcc 2>&1; where g++ 2>&1"), format!("{}; {}", find("gcc"), find("g++")));
        assert_eq!(for_powershell("where link.exe cl.exe"), find("link.exe, cl.exe"));
        assert_eq!(for_powershell("where cargo | head -1"), format!("({}) | Select-Object -First 1", find("cargo")));
        assert_eq!(for_powershell("where /r C:\\x link.exe"), "where /r C:\\x link.exe");
        assert_eq!(for_powershell("Get-Process | where { $_.CPU -gt 10 }"), "Get-Process | where { $_.CPU -gt 10 }");
        assert_eq!(for_powershell("Get-ChildItem | where Name -like 'a*'"), "Get-ChildItem | where Name -like 'a*'");
        assert_eq!(for_powershell("echo 'where x'; ls"), "echo 'where x'; ls");
    }

    #[test]
    fn ignored_errors_are_recognised() {
        use super::quiets_errors;
        assert!(quiets_errors("Get-ChildItem 'C:\\nope' -ErrorAction SilentlyContinue | Select-Object Name"));
        assert!(quiets_errors("gci x -ea 0"));
        assert!(quiets_errors("$ErrorActionPreference = 'SilentlyContinue'; gci x"));
        assert!(!quiets_errors("Get-ChildItem x -ErrorAction Stop"));
        assert!(!quiets_errors("cargo build"));
    }

    #[test]
    fn head_and_tail_become_select_object_and_first_lets_the_program_finish() {
        assert_eq!(for_powershell("curl -s http://localhost:5173/"), "curl.exe -s http://localhost:5173/");
        assert_eq!(for_powershell("npm run build && curl -I http://127.0.0.1:8080"), for_powershell("npm run build && curl.exe -I http://127.0.0.1:8080"));
        assert_eq!(for_powershell("curl.exe -s x"), "curl.exe -s x");
        assert_eq!(for_powershell("echo 'curl x'"), "echo 'curl x'");
        assert_eq!(for_powershell("Get-Content a | curlify"), "Get-Content a | curlify");
        assert_eq!(for_powershell("curl -s x | head -3"), "(curl.exe -s x) | Select-Object -First 3");
        assert_eq!(for_powershell("cargo search winit | head -5"), "(cargo search winit) | Select-Object -First 5");
        assert_eq!(for_powershell("cargo search winit 2>&1 | head -n 5"), "(cargo search winit) | Select-Object -First 5");
        assert_eq!(for_powershell("cargo search egui 2>&1 | Select-Object -First 5"), "(cargo search egui) | Select-Object -First 5");
        assert_eq!(for_powershell("git log --oneline | tail -n 3"), "git log --oneline | Select-Object -Last 3");
        assert_eq!(for_powershell("Get-ChildItem | head"), "(Get-ChildItem) | Select-Object -First 10");
        let out = for_powershell("cargo build 2>&1 | tail -20 && cargo test | head -n 40");
        assert!(out.contains("cargo build | Select-Object -Last 20") && out.contains("(cargo test) | Select-Object -First 40"), "{out}");
        // Not a pipe, or not head/tail: left alone.
        assert_eq!(for_powershell("echo 'a | head -5'"), "echo 'a | head -5'");
        assert_eq!(for_powershell("Get-Content x.txt | header -5"), "Get-Content x.txt | header -5");
        assert_eq!(for_powershell("(cargo search x) | Select-Object -First 5"), "(cargo search x) | Select-Object -First 5");
    }

    #[test]
    fn chains_become_conditions() {
        let out = for_powershell("cargo build && cargo test");
        assert!(out.contains("cargo build\nif (__AthenaOk $__athenaSince) {"), "{out}");
        assert!(out.trim_end().ends_with("cargo test\n}"), "{out}");
        let out = for_powershell("a && b || c");
        assert!(out.contains("if (-not (__AthenaOk $__athenaSince)) {"), "{out}");
        assert_eq!(out.matches('{').count(), out.matches('}').count(), "{out}");
    }

    #[test]
    fn drops_error_redirection_outside_quotes() {
        assert_eq!(for_powershell("cargo build 2>&1"), "cargo build");
        assert!(!for_powershell("cargo build 2>&1 && cargo test 2>&1").contains("2>&1"));
        assert_eq!(for_powershell("echo '2>&1'"), "echo '2>&1'");
        assert_eq!(for_powershell("Write-Output x12>&1y"), "Write-Output x12>&1y");
    }

    #[test]
    fn leaves_everything_else_alone() {
        for cmd in ["cargo build; cargo test", "Get-ChildItem | Select-Object Name", "echo 'a && b'", "echo \"x || y\"", "if ($x -and $y) { a }", "& cargo build", "Write-Output (1 -band 3)", "Invoke-Command { a && b }"] {
            assert_eq!(for_powershell(cmd), cmd, "{cmd}");
        }
    }
}
