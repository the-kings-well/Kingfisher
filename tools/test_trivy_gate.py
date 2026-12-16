import json

from trivy_gate import blocks, findings, main


def vuln(sev, fixed=""):
    return {"VulnerabilityID": "CVE-1", "PkgName": "p", "InstalledVersion": "1", "FixedVersion": fixed, "Severity": sev}


def test_only_high_and_critical_with_a_fix_block():
    report = {
        "Results": [
            {
                "Target": "lock",
                "Vulnerabilities": [vuln("CRITICAL", "2"), vuln("HIGH", ""), vuln("MEDIUM", "2"), vuln("HIGH", "3")],
            }
        ]
    }
    got = [blocks(f) for f in findings(report)]
    assert got == [True, False, False, True]


def test_failed_high_misconfiguration_blocks_and_passed_ones_are_ignored():
    report = {
        "Results": [
            {
                "Target": "Containerfile",
                "Misconfigurations": [
                    {"ID": "DS002", "Severity": "HIGH", "Status": "FAIL"},
                    {"ID": "DS001", "Severity": "HIGH", "Status": "PASS"},
                    {"ID": "DS026", "Severity": "LOW", "Status": "FAIL"},
                ],
            }
        ]
    }
    got = [(f["id"], blocks(f)) for f in findings(report)]
    assert got == [("DS002", True), ("DS026", False)]


def test_main_exit_code(tmp_path, capsys):
    clean = tmp_path / "clean.json"
    clean.write_text(json.dumps({"Results": [{"Target": "x", "Vulnerabilities": [vuln("LOW", "2")]}]}))
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({"Results": [{"Target": "x", "Vulnerabilities": [vuln("HIGH", "2")]}]}))
    assert main([str(clean)]) == 0
    assert main([str(clean), str(bad)]) == 1
    assert "BLOCKS HIGH CVE-1" in capsys.readouterr().out


def test_empty_report():
    assert findings({}) == [] and findings({"Results": None}) == []
