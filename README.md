# Partywall

A live event photo wall. Guests scan a QR code and send photos from their
phones — no app, no account. An **AI doorman** (a headless [Claude Code](https://claude.com/claude-code)
spawn running on your own machine, off a Claude subscription — no API credits)
checks every photo against the host's plain-English house rules plus a safety
baseline. Approved shots land on the projected wall live; afterward the whole
night bundles into a keepsake link for the guest of honor.

Built as a [ritual industries](https://ritual.industries) experiment — live at
[ritual.industries/partywall](https://ritual.industries/partywall/).

## How it works

```
guest phone ──upload──▶ Cloudflare Worker + KV ◀──poll── doorman (your machine)
                              │                              │
                              │◀──────── verdict ────────────┘
                              ▼
                    projected wall  ·  keepsake bundle
```

| Piece | Where | What |
|---|---|---|
| Web app + API | `worker.js` + `public/` | Cloudflare Worker + KV. Host console, guest upload, wall view, keepsake. |
| AI doorman | `moderator/moderate.py` | Polls the queue, spawns `claude -p` per photo (vision), posts verdicts. |
| Always-on doorman | `launchd/` + `scripts/` | Optional macOS launchd agent so moderation runs whenever the Mac is awake. |

## Deploy the worker

```bash
npx wrangler kv namespace create PW_KV     # paste the id into wrangler.toml
npx wrangler secret put WORKER_KEY         # any long random string
npx wrangler deploy
```

The pages are served under `/partywall/`:

- Host console: `/partywall/` (create a wall, or open with event id + host code)
- Guest upload (the QR target): `/partywall/e/<eventId>`
- The wall (project this): `/partywall/wall/<eventId>`
- Keepsake (the gift link): `/partywall/k/<eventId>`

## Run the doorman (required for photos to appear)

Photos stay "with the doorman" until this runs locally. It needs the
[Claude Code CLI](https://claude.com/claude-code) installed and signed in.

```bash
cd moderator
cp .env.example .env               # fill in PW_BASE + PW_WORKER_KEY
python3 moderate.py                # poll loop, every 6s
python3 moderate.py --once         # drain the queue once
```

Expect roughly 30–60s per photo — most of it is CLI spawn overhead. Failed
spawns leave the photo pending (fail-closed); the host console can always
approve/reject manually. Three strikes and a photo is left for the host.

To keep it running automatically on macOS: `scripts/doorman-install.sh`
(launchd agent, logs to `~/Library/Logs/partywall-doorman.log`); remove with
`scripts/doorman-uninstall.sh`.

## Wall display (the projected showcase)

The wall is a full-screen show, not a scrolling grid: it cycles through every
approved photo on a loop so nothing gets stranded off-screen. Smart tiling
picks layouts by aspect ratio — a landscape fills the screen alone, portraits
pair up or run as a triptych, and a captioned portrait sometimes gets the
featured treatment (photo shown whole, words beside it on a blurred backdrop).
Photos are never cropped: letterboxed space is filled with a blurred glow of
the photo itself.

Host-tunable in the console's **Wall display** card: photos per slide
(auto/1/2/3), seconds per slide, and a layout-variety toggle. URL overrides
for quick control at the projector: `?show=auto|1|2|3`, `?dwell=<sec>`,
`?dynamic=0|1`, and `?grid=1` for a masonry grid instead.

## Auth model (deliberately simple)

- **Guests:** nothing. Name field optional.
- **Hosts:** a 6-character host code issued at event creation (also cached in
  the browser's localStorage).
- **Doorman:** shared secret (`WORKER_KEY` worker secret ↔ `PW_WORKER_KEY` in
  `moderator/.env`).

## Baseline rules

Always enforced — the host's house rules can only ADD restrictions: no
nudity/sexual content, no gore, nothing cruel or humiliating toward an
identifiable person, no hard-drug closeups, no documents/IDs/private
messages, no unusable frames. Guest captions are judged too.

## Storage / cost

Everything (including image bytes) lives in Workers KV — no R2, no external
services. Images are compressed client-side to ≤1600px JPEG before upload.
AI moderation runs through local `claude` spawns on your subscription, so the
only cloud cost is KV storage/ops. Fine at party scale (hundreds of photos).
