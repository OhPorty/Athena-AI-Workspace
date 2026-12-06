"""Every access refused during the toolchain suite, from a Process Monitor log: program, operation, path, how often.

Usage: procmon_denied.py <log.pml> <out.tsv>   (needs procmon-parser)
Writes tab-separated lines: count, program, operation, path, most frequent first. Never fails the job.
"""

import collections
import sys

ACCESS_DENIED = 0xC0000022


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    try:
        from procmon_parser import ProcmonLogsReader
    except ImportError as e:
        print(f"procmon-parser isn't available: {e}")
        return
    seen = collections.Counter()
    everyone = collections.Counter()
    total = 0
    try:
        with open(sys.argv[1], "rb") as f:
            for e in ProcmonLogsReader(f, should_get_stacktrace=False, should_get_details=False):
                total += 1
                if e.result != ACCESS_DENIED:
                    continue
                op = getattr(e.operation, "name", e.operation)
                key = (e.process.process_name, str(op), str(e.path))
                everyone[key] += 1
                # What the sandbox refused: its programs run as AppContainers (the rest is Windows' own noise).
                if getattr(e.process, "integrity", "") == "AppContainer":
                    seen[key] += 1
    except Exception as e:  # a log cut short still says what it has so far
        print(f"stopped reading the log: {type(e).__name__}: {e}")
    # If no program was marked as an AppContainer (a different label), everything refused rather than nothing.
    chosen = seen if seen else everyone
    with open(sys.argv[2], "w", encoding="utf-8") as out:
        for (proc, op, path), n in chosen.most_common():
            out.write(f"{n}\t{proc}\t{op}\t{path}\n")
    print(f"events read: {total}; refused: {len(everyone)} distinct, {len(seen)} of them in the sandbox"
          + ("" if seen else " (none marked as sandboxed: listing all)"))


if __name__ == "__main__":
    main()
