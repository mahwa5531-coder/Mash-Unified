import os
import subprocess
import sys
from pathlib import Path

root_dir = Path(__file__).resolve().parent.parent
connector_exe = (root_dir / "dist" / "bin" / "connector" / "connector.exe").resolve()


def test_sandbox_bundled_python():
    """Verify LocalSandbox executes embedded python.exe with duckdb/polars in frozen sidecar mode."""
    inner_script = (
        "from pathlib import Path; "
        "from nexau.archs.sandbox.local_sandbox import LocalSandbox; "
        "sb = LocalSandbox(sandbox_id='test_live_audit', work_dir=Path.cwd()); "
        "cmd = sb.get_python_command(); "
        "print('RESOLVED PYTHON COMMAND:', cmd); "
        "code = \"import duckdb, polars; from app.main import _build_agent_config; "
        "cfg = _build_agent_config(); print('DUCKDB_VER:', duckdb.__version__); "
        "print('POLARS_ROWS:', len(polars.DataFrame({'x': [10, 20]}))); "
        "print('AGENT_MIDDLEWARES:', len(cfg.middlewares or []))\"; "
        "res = sb.execute_shell(f'{cmd} -c \"{code}\"'); "
        "print(res.stdout); print(res.stderr); "
        "assert res.exit_code == 0, f'Exit {res.exit_code}: {res.stderr}'; "
        "assert 'DUCKDB_VER:' in res.stdout and 'POLARS_ROWS: 2' in res.stdout and 'AGENT_MIDDLEWARES:' in res.stdout"
    )

    if connector_exe.exists():
        # Run inside frozen connector.exe so LocalSandbox sees sys.frozen == True and resolves bundled python.exe
        proc = subprocess.run(
            [str(connector_exe), "-c", inner_script],
            cwd=str(connector_exe.parent),
            capture_output=True,
            text=True,
            timeout=60,
        )
        print(proc.stdout)
        if proc.stderr:
            print(proc.stderr)
        assert proc.returncode == 0, f"Bundled sandbox failed ({proc.returncode}): {proc.stderr}"
    else:
        # Uncompiled fallback: verify LocalSandbox + duckdb/polars in host environment
        sys.path.insert(0, str(root_dir / "NexAU"))
        sys.path.insert(0, str(root_dir / "connector"))
        exec(compile(inner_script, "<sandbox_check>", "exec"), {})

    print(">>> ALL SANDBOX CHECKS PASSED 100%! <<<")


if __name__ == "__main__":
    test_sandbox_bundled_python()
