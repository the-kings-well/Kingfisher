"""The gate for addons-linter: errors in the manifest, and unsafe code.

The linter checks for Firefox. ACCEPTED has the findings that Thunderbird add-ons get for this reason. Each other
error or warning fails the check. An accepted finding that no longer occurs also fails: remove it from the list.

Usage: python3 -I tools/addons_lint.py ADDON.xpi   exit 1 when a finding blocks
"""

import json
import subprocess
import sys

# (code, start of the message, file) -> reason
ACCEPTED = {
    (
        "MANIFEST_FIELD_PRIVILEGED",
        "/experiment_apis:",
        "manifest.json",
    ): "Firefox allows Experiments only in privileged extensions. Thunderbird allows them.",
    (
        "MISSING_DATA_COLLECTION_PERMISSIONS",
        'The "data_collection_permissions" property',
        "manifest.json",
    ): "A Firefox rule. Thunderbird has the permission sensitiveDataUpload.",
    (
        "MANIFEST_OPTIONAL_PERMISSIONS",
        '/optional_permissions: Invalid optional_permissions "sensitiveDataUpload"',
        "manifest.json",
    ): "A Thunderbird permission that Firefox does not have.",
    (
        "UNSUPPORTED_API",
        "windows.openDefaultBrowser ",
        "background/background.mjs",
    ): "A Thunderbird API that Firefox does not have.",
    (
        "UNSUPPORTED_API",
        "kingfisherMedia.enable ",
        "call/call.mjs",
    ): "The Experiment of the add-on (experiments/media/).",
    (
        "UNSUPPORTED_API",
        "kingfisherMedia.screenSources ",
        "call/call.mjs",
    ): "The Experiment of the add-on (experiments/media/).",
    (
        "UNSUPPORTED_API",
        "kingfisherMedia.chooseSource ",
        "call/call.mjs",
    ): "The Experiment of the add-on (experiments/media/).",
    (
        "UNSUPPORTED_API",
        "kingfisherMedia.untilQuit ",
        "call/call.mjs",
    ): "The Experiment of the add-on (experiments/media/).",
    (
        "UNSUPPORTED_API",
        "kingfisherMedia.quitReady ",
        "call/call.mjs",
    ): "The Experiment of the add-on (experiments/media/).",
}


def split(report):
    """(blocking findings, accepted keys that occur) of a JSON report of the linter."""
    blocking, seen = [], set()
    for f in report["errors"] + report["warnings"]:
        for code, message, file in ACCEPTED:
            if f["code"] == code and f["message"].startswith(message) and f.get("file") == file:
                seen.add((code, message, file))
                break
        else:
            blocking.append(f)
    return blocking, seen


def main(xpi):
    run = subprocess.run(
        ["npx", "--no-install", "addons-linter", "--output", "json", xpi], capture_output=True, text=True, check=False
    )
    try:
        report = json.loads(run.stdout)
    except ValueError:
        print(f"addons-linter gave no report: {run.stderr[-2000:]}")
        return 1
    blocking, seen = split(report)
    for f in blocking:
        print(f"BLOCKS {f['_type']} {f['code']}: {f['message']} ({f.get('file', '-')}:{f.get('line', '-')})")
    unused = [key for key in ACCEPTED if key not in seen]
    for code, message, file in unused:
        print(f"NOT FOUND {code} {message} ({file}): remove it from ACCEPTED in tools/addons_lint.py")
    print(f"addons-linter: {len(blocking)} blocking, {len(seen)} accepted (Firefox only)")
    return 1 if blocking or unused else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
