"""Turn the toolchain suite's output into the run's summary page and annotations.

Usage: toolchains_report.py <suite output> <machine name> [<refused accesses, tab-separated>]

Annotations (readable through GitHub's API without owner access): one warning per failed step, one notice with every
step's result in short, and on Windows one notice per chunk of what the sandbox refused (from Windows' audit log).
Never fails the job: it reports.
"""

import os
import sys


def esc(text: str) -> str:
    """For a workflow command: %, CR and LF must be escaped."""
    return text.replace("%", "%25").replace("\r", "").replace("\n", "%0A")


def main() -> None:
    # Windows' console isn't UTF-8 (cp1252), and what tools print isn't all in it: annotations are written as UTF-8.
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    out_path, machine = sys.argv[1], sys.argv[2]
    refused_path = sys.argv[3] if len(sys.argv) > 3 else None
    try:
        text = open(out_path, encoding="utf-8", errors="replace").read()
    except OSError:
        print(f"::notice title=Toolchains in the sandbox ({machine})::the suite left no output")
        return
    rows, summary = [], ""
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("toolchain-result: "):
            parts = [p.strip() for p in line[len("toolchain-result: "):].split(" | ", 3)]
            rows.append((parts + ["", "", "", ""])[:4])
        elif line.startswith("toolchain-summary: "):
            summary = line[len("toolchain-summary: "):]

    refused = []
    if refused_path and os.path.exists(refused_path):
        for line in open(refused_path, encoding="utf-8", errors="replace"):
            cols = line.rstrip("\n").split("\t")
            if len(cols) >= 4:
                refused.append(cols[:4])

    md = [f"## Real work in the sandbox: {machine}", "", summary or "(the suite didn't finish)", "",
          "| Toolchain | Step | Result | What it printed (end) |", "|---|---|---|---|"]
    for case, step, result, why in rows:
        icon = {"pass": "✅", "fail": "❌", "skip": "➖", "known-gap": "🔶"}.get(result, result)
        md.append(f"| {case} | {step} | {icon} {result} | {why.replace('|', '¦')[:600]} |")
    if refused:
        md += ["", "### What the sandbox refused (Windows audit log, during the suite)", "",
               "| Times | Program | Kind | Object |", "|---|---|---|---|"]
        md += [f"| {n} | {proc} | {kind} | `{obj}` |" for n, proc, kind, obj in refused[:150]]
    summary_file = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_file:
        with open(summary_file, "a", encoding="utf-8") as f:
            f.write("\n".join(md) + "\n")
    else:
        print("\n".join(md))

    for case, step, result, why in rows:
        if result == "fail":
            print(f"::warning title=Sandbox refused ordinary work ({machine})::{esc(f'{case} | {step} | {why}'[:3000])}")
    for case, step, result, why in rows:
        if case.startswith("diagnose"):
            print(f"::notice title=Diagnostic ({machine}) {case}::{esc(f'{step}: {why}'[:4000])}")
    short = "; ".join(f"{case}/{step}: {result}" for case, step, result, _ in rows)
    print(f"::notice title=Toolchains in the sandbox ({machine})::{esc((summary + ' — ' + short)[:4000])}")
    for i in range(0, min(len(refused), 120), 30):
        chunk = "\n".join(f"{n}x {proc} {kind} {obj}" for n, proc, kind, obj in refused[i:i + 30])
        print(f"::notice title=Refused by the sandbox ({machine}) {i // 30 + 1}::{esc(chunk[:4000])}")


if __name__ == "__main__":
    main()
