from addons_lint import ACCEPTED, split


def finding(code, message, file, kind="warning"):
    return {"_type": kind, "code": code, "message": message, "file": file}


def test_only_the_accepted_findings_pass():
    known = [finding(code, message + " …", file) for code, message, file in ACCEPTED]
    other_api = finding("UNSUPPORTED_API", "windows.other is not supported", "background/background.mjs")
    other_file = finding("UNSUPPORTED_API", "windows.openDefaultBrowser is not supported", "app/app.mjs")
    error = finding("JS_SYNTAX_ERROR", "bad", "app/app.mjs", "error")
    blocking, seen = split({"errors": [error], "warnings": [*known, other_api, other_file]})
    assert blocking == [error, other_api, other_file]
    assert seen == set(ACCEPTED)
