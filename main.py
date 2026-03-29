import argparse
import os
import subprocess
import sys
import shutil
import tempfile
import time
import webbrowser
import threading
import socket

from config import Config
from server import Server


def find_chrome() -> str | None:
    """Find Chrome/Chromium executable on the system."""
    import platform

    if platform.system() == "Windows":
        import winreg
        # Check common Windows registry paths
        paths = []
        for root in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
            for subkey in (
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe",
            ):
                try:
                    key = winreg.OpenKey(root, subkey)
                    path, _ = winreg.QueryValueEx(key, "")
                    winreg.CloseKey(key)
                    paths.append(path)
                except OSError:
                    pass
        # Common install locations
        import os
        for base in (os.environ.get("PROGRAMFILES", ""), os.environ.get("PROGRAMFILES(X86)", ""), os.environ.get("LOCALAPPDATA", "")):
            if base:
                paths.append(os.path.join(base, "Google", "Chrome", "Application", "chrome.exe"))
        for p in paths:
            if os.path.isfile(p):
                return p
    else:
        for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"):
            path = shutil.which(name)
            if path:
                return path

    return shutil.which("chrome")


def is_port_open(port: int) -> bool:
    """Check if something is already listening on a port."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0


def launch_chrome(chrome_port: int) -> subprocess.Popen | None:
    """Launch Chrome with remote debugging in a separate profile so it works even if Chrome is already open."""
    chrome = find_chrome()
    if not chrome:
        return None

    # Use a dedicated user-data-dir so this instance is independent of any running Chrome
    user_data = os.path.join(tempfile.gettempdir(), "fastaf-chrome-profile")

    proc = subprocess.Popen(
        [
            chrome,
            f"--remote-debugging-port={chrome_port}",
            f"--remote-debugging-address=127.0.0.1",
            f"--user-data-dir={user_data}",
            "--no-first-run",
            "--no-default-browser-check",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    # Wait for CDP port to become available
    for _ in range(30):
        if is_port_open(chrome_port):
            return proc
        time.sleep(0.2)
    return proc


def main():
    parser = argparse.ArgumentParser(description="FastAF \u2014 10FastFingers typing bot")
    parser.add_argument("--wpm", type=int, default=80, help="Target words per minute (default: 80)")
    parser.add_argument("--port", type=int, default=8080, help="Dashboard server port (default: 8080)")
    parser.add_argument("--chrome-port", type=int, default=9222, help="Chrome CDP port (default: 9222)")
    parser.add_argument("--no-chrome", action="store_true", help="Don't launch Chrome (use if already running)")
    args = parser.parse_args()

    config = Config(
        target_wpm=args.wpm,
        server_port=args.port,
        chrome_port=args.chrome_port,
    )

    chrome_proc = None

    if not args.no_chrome:
        if is_port_open(config.chrome_port):
            print(f"Chrome already running on port {config.chrome_port}")
        else:
            print("Launching Chrome with remote debugging...")
            chrome_proc = launch_chrome(config.chrome_port)
            if chrome_proc is None:
                print("ERROR: Could not find Chrome. Install Chrome or launch it manually with:")
                print(f"  chrome --remote-debugging-port={config.chrome_port}")
                sys.exit(1)
            print("Chrome launched successfully")

    print(f"\nFastAF \u2014 dashboard at http://localhost:{config.server_port}")
    print(f"Target: {config.target_wpm} WPM | Chrome CDP: localhost:{config.chrome_port}")
    print("Press Ctrl+C to stop\n")

    # Open dashboard in default browser after a short delay
    threading.Timer(1.0, lambda: webbrowser.open(f"http://localhost:{config.server_port}")).start()

    try:
        server = Server(config)
        server.start()
    except KeyboardInterrupt:
        pass
    finally:
        if chrome_proc is not None:
            chrome_proc.terminate()


if __name__ == "__main__":
    main()
