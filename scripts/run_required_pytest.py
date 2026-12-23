"""Run required pytest cases and reject skipped or expected-failure results."""

import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path


def run_pytest(args: list[str]) -> int:
    import pytest

    class RejectUnexpectedPasses:
        @pytest.hookimpl(hookwrapper=True)
        def pytest_runtest_makereport(self, item, call):
            outcome = yield
            report = outcome.get_result()
            if report.passed and hasattr(report, "wasxfail"):
                report.outcome = "failed"
                report.longrepr = f"Unexpected pass of an expected failure: {item.nodeid}"

    return int(pytest.main(args, plugins=[RejectUnexpectedPasses()]))


def main() -> int:
    if not sys.argv[1:]:
        print("Usage: python scripts/run_required_pytest.py <test files...>", file=sys.stderr)
        return 2

    requested = {Path(arg).resolve() for arg in sys.argv[1:]}
    if any(not path.is_file() for path in requested):
        print("Every required test path must be an existing file.", file=sys.stderr)
        return 2

    with tempfile.TemporaryDirectory(prefix="mash-pytest-") as directory:
        report = Path(directory) / "results.xml"
        result = subprocess.run(
            [sys.executable, str(Path(__file__).resolve()), "--pytest-internal", *sys.argv[1:], "-q", "--timeout=90", f"--rootdir={Path.cwd()}",
             "-o", "xfail_strict=true", "-o", "junit_family=xunit1", f"--junitxml={report}"],
            check=False,
        )
        if result.returncode:
            return result.returncode
        if not report.is_file():
            print("Required pytest report was not generated.", file=sys.stderr)
            return 1

        cases = list(ET.parse(report).getroot().iter("testcase"))
        incomplete = [case for case in cases if any(case.find(tag) is not None for tag in ("skipped", "failure", "error"))]
        collected = {(Path.cwd() / case.get("file")).resolve() for case in cases if case.get("file")}
        missing = requested - collected
        if not cases or incomplete or missing:
            for case in incomplete:
                print(f"Incomplete required test: {case.get('classname')}::{case.get('name')}", file=sys.stderr)
            for path in sorted(missing):
                print(f"No required tests ran in: {path}", file=sys.stderr)
            print("Required tests must all run and pass.", file=sys.stderr)
            return 1
        print(f"Verified {len(cases)} required tests with no skips or expected failures.")
        return 0


if __name__ == "__main__":
    if sys.argv[1:2] == ["--pytest-internal"]:
        raise SystemExit(run_pytest(sys.argv[2:]))
    raise SystemExit(main())
