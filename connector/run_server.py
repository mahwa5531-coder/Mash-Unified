import os
import sys
from pathlib import Path

# Configure paths: in development mode, ensure NexAU and connector are importable.
# In frozen mode, they are already packaged into the PYZ archive.
if not getattr(sys, "frozen", False):
    backend_dir = Path(__file__).parent.resolve()
    nexau_dir = (backend_dir.parent / "NexAU").resolve()
    if nexau_dir.is_dir() and str(nexau_dir) not in sys.path:
        sys.path.insert(0, str(nexau_dir))
    if str(backend_dir) not in sys.path:
        sys.path.insert(0, str(backend_dir))

# Honor PYTHONPATH in PyInstaller frozen mode and mount Mash user python environment
pythonpath = os.environ.get("PYTHONPATH", "")
if pythonpath:
    for p in reversed(pythonpath.split(os.pathsep)):
        if p and p not in sys.path:
            sys.path.insert(0, p)

mash_user_env = (
    Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / "LedgerVouch" / "python_env"
    if sys.platform == "win32"
    else Path.home() / ".local" / "share" / "ledgervouch" / "python_env"
)
if mash_user_env.is_dir() and str(mash_user_env) not in sys.path:
    sys.path.append(str(mash_user_env))


def _forward_pip_to_uv(pip_args: list[str]) -> None:
    """Forward `python -m pip ...` to bundled uv.exe so installs work on clean PCs.

    ponytail: pip module isn't bundled by PyInstaller. uv.exe is bundled in bin/.
    Only intercepts install subcommand to target %LOCALAPPDATA%\\Mash\\python_env.
    Non-install subcommands (list, show, freeze) are forwarded as-is.
    """
    import subprocess

    if getattr(sys, "frozen", False):
        # ponytail: frozen layout is connector\_internal\nexau\bin\uv.exe
        bin_dir = Path(sys.executable).parent / "_internal" / "nexau" / "bin"
    else:
        bin_dir = Path(__file__).parent.parent / "NexAU" / "bin"

    uv = bin_dir / ("uv.exe" if sys.platform == "win32" else "uv")
    if not uv.is_file():
        print(f"Error: uv not found at {uv}", file=sys.stderr)
        sys.exit(1)

    env = os.environ.copy()
    env["UV_PYTHON"] = str(Path(sys.executable))
    env["UV_PYTHON_DOWNLOADS"] = "never"

    cmd = [str(uv), "pip"] + list(pip_args)

    # For install, ensure --target points to user env
    if pip_args and pip_args[0] == "install" and "--target" not in pip_args:
        py_env = (
            Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / "LedgerVouch" / "python_env"
            if sys.platform == "win32"
            else Path.home() / ".local" / "share" / "ledgervouch" / "python_env"
        )
        py_env.mkdir(parents=True, exist_ok=True)
        cmd.extend(["--target", str(py_env)])

    result = subprocess.run(cmd, env=env)
    sys.exit(result.returncode)


def _run_cli(args: list[str]) -> None:
    """Execute code or scripts using CPython standard library runpy/exec without loading uvicorn."""
    if args and args[0] == "--python":
        args = args[1:]

    # Consume standard Python interpreter flags (e.g. -I, -s, -E, -u, -B, -v, -q, -O)
    while args and args[0].startswith("-") and args[0] not in ("-c", "-m", "-V", "--version", "-"):
        flag = args.pop(0)
        if flag in ("-W", "-X") and args:
            args.pop(0)

    if not args:
        if not sys.stdin.isatty():
            code = sys.stdin.read()
            sys.argv = ["-"]
            exec(code, {"__name__": "__main__", "__file__": None})
            sys.exit(0)
        sys.exit(0)

    if args[0] in ("-V", "--version"):
        print(f"Python {sys.version.split()[0]}")
        sys.exit(0)

    if args[0] == "-c":
        code = args[1] if len(args) > 1 else ""
        sys.argv = ["-c"] + args[2:]
        exec(code, {"__name__": "__main__", "__file__": None})
        sys.exit(0)

    if args[0] == "-m":
        mod = args[1] if len(args) > 1 else ""
        # ponytail: pip isn't bundled by PyInstaller — forward to uv.exe
        if mod == "pip":
            _forward_pip_to_uv(args[2:])
        sys.argv = [mod] + args[2:]
        import runpy

        runpy.run_module(mod, run_name="__main__", alter_sys=True)
        sys.exit(0)

    if args[0] == "-":
        code = sys.stdin.read()
        sys.argv = ["-"] + args[1:]
        exec(code, {"__name__": "__main__", "__file__": None})
        sys.exit(0)

    script_path = args[0]
    sys.argv = [script_path] + args[1:]
    import runpy

    runpy.run_path(script_path, run_name="__main__")
    sys.exit(0)


def _start_parent_watchdog() -> None:
    """Exit sidecar cleanly if parent Electron process dies unexpectedly (stdin pipe EOF)."""
    if os.getenv("MASH_WATCH_PARENT_STDIN") != "1":
        return
    import threading

    def _watch() -> None:
        try:
            reader = getattr(sys.stdin, "buffer", sys.stdin)
            while reader.read(1):
                pass
        except Exception:
            pass
        os._exit(0)

    threading.Thread(target=_watch, name="mash-parent-watchdog", daemon=True).start()


def _run_server() -> None:
    """Lazily load FastAPI and Uvicorn to run the backend server."""
    _start_parent_watchdog()
    import uvicorn
    from app.main import app

    host = os.getenv("HOST", "127.0.0.1")
    port = int(os.getenv("PORT", "8000"))
    log_level = os.getenv("LOG_LEVEL", "info")
    uvicorn.run(app, host=host, port=port, log_level=log_level)


if __name__ == "__main__":
    args = sys.argv[1:]
    is_cli = (
        os.path.basename(sys.argv[0]).lower().startswith("python")
        or (args and args[0] in ("-c", "-m", "--python", "-V", "--version", "-"))
        or (args and args[0].endswith(".py"))
    )
    if is_cli:
        try:
            _run_cli(args)
        except SystemExit as e:
            sys.exit(e.code)
    else:
        _run_server()
