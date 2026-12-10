#!/usr/bin/env python3
"""zc8 PC agent for Linux and macOS (Smart Buildings, apps/docs/src/content/docs/engineering/decisions.md D42).

Every run (cron/systemd timer every 5 minutes, as root) tells zc8 whether someone is using this PC
and, when the installed applications changed (or once a day), the list of them. It sends no user
names, files or anything else. Standard library only. Install: tools/pc-agent/README.md.

    zc8-pc-agent.py --api https://zc8.example.com        # token from /etc/zc8/pc-agent.token or --token
"""
import argparse
import glob
import hashlib
import json
import os
import platform
import plistlib
import socket
import subprocess
import sys
import time
import urllib.request


def run(*cmd: str) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=20).stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def in_use_linux() -> bool:
    # A graphical session on a seat that is active and not locked (systemd-logind).
    for line in run("loginctl", "list-sessions", "--no-legend").splitlines():
        sid = line.split()[0] if line.split() else ""
        if not sid:
            continue
        props = dict(p.split("=", 1) for p in run("loginctl", "show-session", sid, "-p", "Active", "-p", "LockedHint", "-p", "Type", "-p", "Class").splitlines() if "=" in p)
        if props.get("Class") == "user" and props.get("Type") in ("x11", "wayland", "mir") and props.get("Active") == "yes" and props.get("LockedHint") != "yes":
            return True
    return False


def in_use_macos() -> bool:
    # Someone owns the console (the login window shows root).
    try:
        import pwd

        return pwd.getpwuid(os.stat("/dev/console").st_uid).pw_name not in ("root", "_mbsetupuser")
    except (OSError, KeyError):
        return False


def software_linux() -> list:
    # Applications a person launches (desktop entries), not the thousands of library packages.
    seen = {}
    dirs = ["/usr/share/applications", "/usr/local/share/applications", "/var/lib/flatpak/exports/share/applications", "/var/lib/snapd/desktop/applications"]
    for path in sorted(p for d in dirs for p in glob.glob(os.path.join(d, "*.desktop"))):
        entry, name, hidden = False, None, False
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                for raw in f:
                    line = raw.strip()
                    if line.startswith("["):
                        entry = line == "[Desktop Entry]"
                    elif entry and line.startswith("Name=") and name is None:
                        name = line[5:].strip()
                    elif entry and (line in ("NoDisplay=true", "Hidden=true") or line == "Type=Link"):
                        hidden = True
        except OSError:
            continue
        if name and not hidden:
            seen.setdefault(name.lower(), {"name": name[:200]})
    return sorted(seen.values(), key=lambda s: s["name"].lower())


def software_macos() -> list:
    out = {}
    for app in glob.glob("/Applications/*.app") + glob.glob("/Applications/*/*.app"):
        try:
            with open(os.path.join(app, "Contents", "Info.plist"), "rb") as f:
                info = plistlib.load(f)
        except (OSError, plistlib.InvalidFileException, ValueError):
            continue
        name = str(info.get("CFBundleDisplayName") or info.get("CFBundleName") or os.path.basename(app)[:-4]).strip()
        if name:
            out.setdefault(name.lower(), {"name": name[:200], "version": str(info.get("CFBundleShortVersionString") or "")[:80] or None})
    return sorted(out.values(), key=lambda s: s["name"].lower())


def os_name() -> str:
    if sys.platform == "darwin":
        return f"macOS {platform.mac_ver()[0]}"
    try:
        with open("/etc/os-release") as f:
            for line in f:
                if line.startswith("PRETTY_NAME="):
                    return line.split("=", 1)[1].strip().strip('"')
    except OSError:
        pass
    return platform.platform()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", required=True)
    ap.add_argument("--token", default="")
    ap.add_argument("--state-dir", default="/etc/zc8")
    a = ap.parse_args()
    token = a.token or open(os.path.join(a.state_dir, "pc-agent.token")).read().strip()
    mac = sys.platform == "darwin"
    body = {"inUse": in_use_macos() if mac else in_use_linux(), "hostname": socket.gethostname()[:120], "os": os_name()[:120]}

    software = software_macos() if mac else software_linux()
    digest = hashlib.sha256(json.dumps(software, sort_keys=True).encode()).hexdigest()
    stamp = os.path.join(a.state_dir, "pc-agent.software")
    try:
        prev, age = open(stamp).read().strip(), time.time() - os.path.getmtime(stamp)
    except OSError:
        prev, age = "", 1e9
    if prev != digest or age > 86400:
        body["software"] = software

    req = urllib.request.Request(
        a.api.rstrip("/") + "/api/buildings/agent/report",
        data=json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as res:
        res.read()
    if "software" in body:
        with open(stamp, "w") as f:
            f.write(digest)


if __name__ == "__main__":
    main()
