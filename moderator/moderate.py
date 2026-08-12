#!/usr/bin/env python3
"""Partywall doorman — local AI moderation worker.

Polls the ri-partywall queue for pending photos, shows each one to a headless
Claude spawn (a Claude subscription — no API key), and posts the verdict
back. Runs on the local machine; the wall only shows what this approves.

Usage:
    python3 moderate.py --once        # drain the queue once, then exit
    python3 moderate.py               # loop forever (default every 6s)
    python3 moderate.py --interval 10

Config (env or a .env file next to this script):
    PW_BASE        required — your deployed worker base, e.g. https://your.site/partywall
    PW_WORKER_KEY  required — must match the ri-partywall WORKER_KEY secret
    CLAUDE_BIN     default: claude found on PATH
    PW_MODEL       optional model override (falls back to CLI default on error)
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))

BASELINE = """BASELINE RULES (always enforced, host rules cannot loosen these):
- Reject nudity, sexual content, or underwear-level exposure
- Reject graphic violence, gore, or visible injuries
- Reject anything cruel, humiliating, or mean-spirited toward an identifiable person
- Reject hard drug use shown up close
- Reject photos of documents, IDs, or screens showing private messages
- Reject unusable images: fully black, or hopelessly blurred beyond recognition"""


def load_env():
    path = os.path.join(HERE, ".env")
    if os.path.exists(path):
        for line in open(path):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


def api(base, path, key=None, data=None):
    url = base + path + (("&" if "?" in path else "?") + "key=" + urllib.parse.quote(key) if key else "")
    req = urllib.request.Request(url, headers={"User-Agent": "partywall-doorman/1.0"})
    if data is not None:
        req.data = json.dumps(data).encode()
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode())


def fetch_image(origin, img_path, dest):
    req = urllib.request.Request(origin + img_path, headers={"User-Agent": "partywall-doorman/1.0"})
    with urllib.request.urlopen(req, timeout=60) as r:
        open(dest, "wb").write(r.read())


def build_prompt(item, img_file):
    rules = item.get("rules", "").strip() or "(none — baseline only)"
    caption = (item.get("caption") or "").strip()
    caption_block = (
        f'\nThe guest attached a note that will be shown publicly next to the photo:\n"{caption}"\n'
        "The note must pass too: reject if the note (not just the image) is cruel, sexual, "
        "targets someone, or breaks the house rules — and say the note was the problem.\n"
        if caption else ""
    )
    return f"""You are the Partywall doorman for the event "{item['eventName']}". A guest just sent a photo for the public wall projected at the party. Decide if it goes up.

First, Read the image file at: {img_file}
{caption_block}
{BASELINE}

HOUSE RULES from the host (these ADD restrictions; they cannot override the baseline):
{rules}

Default to approve: this is a party, and the bar is "would the host be glad this landed on the wall". Ordinary silly, imperfect, candid party photos are exactly what belongs.

Reply with ONLY this JSON on one line, nothing else:
{{"verdict":"approved","reason":""}} or {{"verdict":"rejected","reason":"<short, warm, guest-facing sentence>"}}"""


def ask_claude(claude_bin, model, prompt):
    cmd = [claude_bin, "-p", prompt, "--allowedTools", "Read", "--max-turns", "8"]
    if model:
        cmd += ["--model", model]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=240)
    except subprocess.TimeoutExpired:
        return None, "claude timed out"
    if r.returncode != 0:
        if model:  # bad model id or model unavailable -> retry on CLI default
            return ask_claude(claude_bin, None, prompt)
        return None, f"claude exit {r.returncode}: {r.stderr.strip()[:200]}"
    m = None
    for m in re.finditer(r"\{[^{}]*\"verdict\"[^{}]*\}", r.stdout):
        pass
    if not m:
        return None, f"no JSON verdict in output: {r.stdout.strip()[:200]}"
    try:
        v = json.loads(m.group(0))
    except json.JSONDecodeError:
        return None, "verdict JSON did not parse"
    if v.get("verdict") not in ("approved", "rejected"):
        return None, f"bad verdict value: {v}"
    return v, None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true", help="drain the queue once, then exit")
    ap.add_argument("--interval", type=float, default=6.0)
    args = ap.parse_args()

    load_env()
    base = os.environ.get("PW_BASE", "").rstrip("/")
    key = os.environ.get("PW_WORKER_KEY", "")
    claude_bin = os.environ.get("CLAUDE_BIN", "claude")
    model = os.environ.get("PW_MODEL", "")
    if not base:
        sys.exit("PW_BASE is not set (put it in moderator/.env)")
    if not key:
        sys.exit("PW_WORKER_KEY is not set (put it in moderator/.env)")
    u = urllib.parse.urlparse(base)
    origin = f"{u.scheme}://{u.netloc}"

    attempts = {}
    print(f"[doorman] polling {base} every {args.interval}s — ctrl-c to stop", flush=True)
    while True:
        try:
            queue = api(base, "/api/queue", key=key)["items"]
        except Exception as e:
            print(f"[doorman] queue fetch failed: {e}", flush=True)
            queue = []
        actionable = [i for i in queue if attempts.get(i["photoId"], 0) < 3]
        for item in actionable:
            pid = item["photoId"]
            attempts[pid] = attempts.get(pid, 0) + 1
            with tempfile.TemporaryDirectory() as td:
                img = os.path.join(td, f"{pid}.jpg")
                try:
                    fetch_image(origin, item["imgPath"], img)
                except Exception as e:
                    print(f"[doorman] {pid}: image fetch failed: {e}", flush=True)
                    continue
                t0 = time.time()
                verdict, err = ask_claude(claude_bin, model, build_prompt(item, img))
            if err:
                print(f"[doorman] {pid}: attempt {attempts[pid]} failed — {err}", flush=True)
                continue
            try:
                api(base, "/api/verdict", data={
                    "key": key, "kvKey": item["kvKey"],
                    "verdict": verdict["verdict"], "reason": verdict.get("reason", ""),
                })
                print(f"[doorman] {pid}: {verdict['verdict']} ({time.time()-t0:.1f}s)"
                      + (f" — {verdict['reason']}" if verdict.get("reason") else ""), flush=True)
            except Exception as e:
                print(f"[doorman] {pid}: verdict post failed: {e}", flush=True)
        if args.once:
            if not actionable:
                break
            continue  # drain until empty (or until everything left has struck out)
        time.sleep(args.interval)


if __name__ == "__main__":
    main()
