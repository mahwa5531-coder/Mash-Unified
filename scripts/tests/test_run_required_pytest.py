"""Verify the required-test gate rejects incomplete results."""

import subprocess
import sys
from pathlib import Path

import pytest

RUNNER = Path(__file__).resolve().parents[1] / "run_required_pytest.py"


@pytest.mark.parametrize(
    ("source", "should_pass"),
    [
        ("def test_case():\n    assert True\n", True),
        ("import pytest\n@pytest.mark.skip(reason='fixture')\ndef test_case(): pass\n", False),
        ("import pytest\n@pytest.mark.xfail(reason='fixture')\ndef test_case(): assert False\n", False),
        ("import pytest\n@pytest.mark.xfail(reason='fixture')\ndef test_case(): pass\n", False),
        ("import pytest\n@pytest.mark.xfail(strict=False)\ndef test_case(): pass\n", False),
        ("def test_case():\n    assert False\n", False),
        ("value = 1\n", False),
    ],
)
def test_required_gate(tmp_path, source, should_pass):
    test_file = tmp_path / "test_fixture.py"
    test_file.write_text(source, encoding="utf-8")
    result = subprocess.run(
        [sys.executable, str(RUNNER), str(test_file)],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert (result.returncode == 0) is should_pass, result.stdout + result.stderr


def test_required_gate_rejects_an_empty_file_alongside_passing_tests(tmp_path):
    passing = tmp_path / "test_passing.py"
    empty = tmp_path / "test_empty.py"
    passing.write_text("def test_case(): assert True\n", encoding="utf-8")
    empty.write_text("value = 1\n", encoding="utf-8")
    result = subprocess.run(
        [sys.executable, str(RUNNER), str(passing), str(empty)],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert result.returncode != 0
    assert "No required tests ran in" in result.stderr
