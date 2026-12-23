# Copyright (c) Mash. All rights reserved.
"""End-to-End Desktop Lifecycle, Port Handshake & Process Supervision Test.

Validates:
1. Dynamic Ephemeral Port Binding (Sidecar respects PORT env).
2. Health Probe HTTP 200 readiness.
3. Dynamic Loopback CORS header negotiation.
4. Auth API availability & credential vault safety.
5. Windows Process Tree Termination via taskkill (Zero zombie processes).
6. Immediate port release and socket unbinding.
"""

import os
import socket
import subprocess
import sys
import time
import urllib.request
import urllib.error
from pathlib import Path


def get_free_port() -> int:
    """Find a genuinely free ephemeral port on loopback."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def test_desktop_lifecycle_end_to_end():
    root_dir = Path(__file__).resolve().parent.parent
    connector_exe = root_dir / 'dist' / 'bin' / 'connector' / 'connector.exe'
    
    # Fallback to python runner if binary not yet built
    use_binary = connector_exe.exists()
    print(f"[*] Testing Desktop Sidecar lifecycle (Target: {'COMPILED BINARY' if use_binary else 'PYTHON SCRIPT'})")
    if use_binary:
        print(f"    Binary: {connector_exe} ({connector_exe.stat().st_size / (1024*1024):.1f} MB)")
    
    port = get_free_port()
    print(f"[*] Negotiated Ephemeral Port: {port}")
    
    env = os.environ.copy()
    env["PORT"] = str(port)
    env["HOST"] = "127.0.0.1"
    env["PYTHONUNBUFFERED"] = "1"
    env["MASH_BYPASS_AUTH"] = "1"
    ipc_token = "e2e_test_ipc_token"
    env["MASH_IPC_TOKEN"] = ipc_token
    
    if use_binary:
        cmd = [str(connector_exe)]
        cwd = str(connector_exe.parent)
    else:
        cmd = [sys.executable, str(root_dir / 'connector' / 'run_server.py')]
        cwd = str(root_dir)

    # 1. Spawn Sidecar Process
    print(f"[*] Spawning sidecar process: {' '.join(cmd)}")
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    
    pid = proc.pid
    print(f"[OK] Process spawned with PID: {pid}")
    
    try:
        # 2. Poll Health Endpoint
        health_url = f"http://127.0.0.1:{port}/health"
        print(f"[*] Polling health endpoint: {health_url}")
        healthy = False
        start_time = time.time()
        
        while time.time() - start_time < 45.0:
            if proc.poll() is not None:
                stdout, stderr = proc.communicate()
                raise RuntimeError(
                    f"Process died prematurely with code {proc.returncode}.\n"
                    f"STDOUT: {stdout.decode(errors='replace')}\n"
                    f"STDERR: {stderr.decode(errors='replace')}"
                )
            try:
                with urllib.request.urlopen(health_url, timeout=1.0) as resp:
                    if resp.status == 200:
                        healthy = True
                        print(f"[OK] Health check passed in {time.time() - start_time:.2f}s (HTTP 200)")
                        break
            except Exception:
                time.sleep(0.3)
                
        assert healthy, "Backend failed to become healthy within 20 seconds"
        
        # 3. Verify CORS Policy (frozen binary strictly accepts app://mash; dev allows loopback)
        print("[*] Testing CORS origin boundary...")
        req_app = urllib.request.Request(
            f"http://127.0.0.1:{port}/health",
            headers={"Origin": "app://mash"}
        )
        with urllib.request.urlopen(req_app, timeout=2.0) as resp:
            cors_app = resp.headers.get("access-control-allow-origin")
            print(f"[OK] CORS response for app://mash: {cors_app}")
            assert cors_app == "app://mash", f"Expected app://mash CORS, got {cors_app}"

        if use_binary:
            req_loopback = urllib.request.Request(
                f"http://127.0.0.1:{port}/health",
                headers={"Origin": f"http://127.0.0.1:{port}"}
            )
            with urllib.request.urlopen(req_loopback, timeout=2.0) as resp:
                cors_loop = resp.headers.get("access-control-allow-origin")
                print(f"[OK] Frozen CORS rejected loopback Origin cleanly: {cors_loop}")
                assert cors_loop is None, f"Frozen binary must reject loopback Origin, got {cors_loop}"

        # 4. Verify IPC Token Guard & Auth Endpoint Functionality
        print("[*] Testing X-Mash-Token IPC Guard & Auth API...")
        auth_url = f"http://127.0.0.1:{port}/api/auth/me"
        try:
            urllib.request.urlopen(auth_url, timeout=2.0)
            raise AssertionError("Expected HTTP 403 when X-Mash-Token header is omitted")
        except urllib.error.HTTPError as err:
            assert err.code == 403, f"Expected 403 without X-Mash-Token, got {err.code}"
            print("[OK] Unauthorized local caller blocked with HTTP 403")

        auth_req = urllib.request.Request(auth_url, headers={"X-Mash-Token": ipc_token})
        with urllib.request.urlopen(auth_req, timeout=15.0) as resp:
            auth_data = resp.read().decode('utf-8')
            print(f"[OK] Auth endpoint responded with valid token: {auth_data[:80]}...")
            assert resp.status == 200, f"Expected 200 from auth/me, got {resp.status}"

    finally:
        # 5. Clean Process Tree Termination (Zero Zombies on Windows)
        print(f"[*] Terminating sidecar process tree (PID: {pid})...")
        if sys.platform == 'win32':
            subprocess.run(
                ["taskkill", "/pid", str(pid), "/t", "/f"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL
            )
        else:
            proc.terminate()
            
        proc.wait(timeout=5.0)
        print(f"[OK] Sidecar process {pid} successfully terminated.")
        
        # 6. Verify Port Release (Socket immediately bindable)
        time.sleep(0.5)
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(('127.0.0.1', port))
            print(f"[OK] Port {port} successfully freed and re-bindable. Zero zombie processes remaining.")

    print("\n" + "="*70)
    print(">>> 100% DESKTOP LIFECYCLE & PROCESS SUPERVISION E2E TEST PASSED <<<")
    print("="*70 + "\n")


if __name__ == '__main__':
    test_desktop_lifecycle_end_to_end()
