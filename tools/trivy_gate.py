"""The gate for Trivy JSON reports (tools/security.sh).

Blocks: HIGH and CRITICAL vulnerabilities that have a fixed version, and HIGH and CRITICAL misconfigurations.
Other findings are counted and listed in the full report only. Trivy has already left out the exceptions of
.trivyignore.yaml (each with a reason and an expiry date).

Usage: python3 -I tools/trivy_gate.py REPORT.json...   exit 1 when a finding blocks
"""

import json
import sys

BLOCK = ("HIGH", "CRITICAL")


def findings(report):
    """All findings of one Trivy JSON report, as flat dicts."""
    out = []
    for res in report.get("Results") or []:
        target = res.get("Target", "")
        for v in res.get("Vulnerabilities") or []:
            out.append(
                {
                    "kind": "vuln",
                    "id": v.get("VulnerabilityID", ""),
                    "severity": v.get("Severity", "UNKNOWN"),
                    "what": f"{v.get('PkgName', '')} {v.get('InstalledVersion', '')}",
                    "fixed": v.get("FixedVersion", ""),
                    "target": target,
                    "title": v.get("Title", ""),
                }
            )
        for m in res.get("Misconfigurations") or []:
            if m.get("Status", "FAIL") != "FAIL":
                continue
            out.append(
                {
                    "kind": "config",
                    "id": m.get("ID") or m.get("AVDID", ""),
                    "severity": m.get("Severity", "UNKNOWN"),
                    "what": m.get("Title", ""),
                    "fixed": "",
                    "target": target,
                    "title": m.get("Message", ""),
                }
            )
    return out


def blocks(f):
    """A finding that fails the check: HIGH or CRITICAL, and for a vulnerability a fixed version exists."""
    return f["severity"] in BLOCK and (f["kind"] == "config" or bool(f["fixed"]))


def main(paths):
    failed = []
    for path in paths:
        with open(path, encoding="utf-8") as fh:
            all_ = findings(json.load(fh))
        counts = {}
        for f in all_:
            counts[f["severity"]] = counts.get(f["severity"], 0) + 1
        summary = ", ".join(f"{n} {s.lower()}" for s, n in sorted(counts.items())) or "nothing found"
        print(f"{path}: {summary}")
        failed += [f for f in all_ if blocks(f)]
    for f in failed:
        fix = f" (fixed in {f['fixed']})" if f["fixed"] else ""
        print(f"BLOCKS {f['severity']} {f['id']}: {f['what']}{fix} in {f['target']}. {f['title'][:100]}")
    if failed:
        print(f"{len(failed)} finding(s) block. Update the package, or add an exception with a reason and an expiry")
        print("date to .trivyignore.yaml (docs/security.md, Exceptions).")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
