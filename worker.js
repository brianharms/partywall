// Partywall — the event photo wall, made real.
// Guests scan a QR, photos pass an AI doorman (headless Claude on the host's
// machine), approved shots land on the projected wall, and the whole night
// bundles into a keepsake for the guest of honor.
//
// Storage (PW_KV):
//   event:<eventId>              JSON {id, name, host, rules, hostCode, status, createdAt, endedAt}
//   p:<eventId>:<ts13>-<photoId> JSON meta; KV metadata {i, u, c, s, r} for cheap list scans
//   img:<photoId>                image bytes; metadata {ct}
//   doorman:hb                   ms timestamp of the moderator's last queue poll
//
// API (all under /partywall/api/*):
//   POST /events                  create event -> {eventId, hostCode}
//   GET  /events/:id              public event info
//   POST /rules                   host edits rules
//   POST /wallcfg                 host edits wall display settings {show, dwell, dynamic}
//   POST /upload                  guest upload {eventId, uploader, dataUrl} -> {kvKey, photoId}
//   GET  /photos?event=&code?     approved list (public); all statuses with host code
//   GET  /status?k=<kvKey>        guest polls their photo's verdict
//   GET  /img/:photoId            image bytes
//   GET  /queue?key=<WORKER_KEY>  pending photos + rules, for the local AI moderator
//   POST /verdict                 moderator posts {key, kvKey, verdict, reason}
//   POST /override                host approve/reject {eventId, code, kvKey, status}
//   POST /end                     host ends the event
//   GET  /bundle?event=           keepsake data (approved only)

const MAX_IMG_BYTES = 8 * 1024 * 1024;

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

function rid(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function hostCode() {
  const A = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L
  const b = new Uint8Array(6);
  crypto.getRandomValues(b);
  return [...b].map((x) => A[x % A.length]).join("");
}
function eq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const clean = (s, n) => (typeof s === "string" ? s.trim().slice(0, n) : "");

async function getEvent(env, id) {
  if (!/^[0-9a-f]{8,16}$/.test(id || "")) return null;
  const raw = await env.PW_KV.get(`event:${id}`);
  return raw ? JSON.parse(raw) : null;
}
function checkCode(ev, code) {
  return ev && eq(ev.hostCode, clean(code, 12).toUpperCase());
}

// Wall display settings: how the projected wall paces its show.
//   show    "auto" (smart tiling) or a fixed 1|2|3 photos per slide
//   dwell   seconds each slide holds (3–60)
//   dynamic vary layouts (full-bleed / side-caption / mosaic) vs uniform tiles
function wallCfg(raw) {
  const w = raw && typeof raw === "object" ? raw : {};
  const show = ["1", "2", "3"].includes(String(w.show)) ? Number(w.show) : "auto";
  const dwell = Math.min(60, Math.max(3, parseInt(w.dwell, 10) || 7));
  const dynamic = w.dynamic !== false;
  return { show, dwell, dynamic };
}

// List every photo key for an event (or all events with prefix "p:").
async function listPhotos(env, prefix) {
  const out = [];
  let cursor;
  do {
    const r = await env.PW_KV.list({ prefix, cursor, limit: 1000 });
    out.push(...r.keys);
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor);
  return out;
}

const photoView = (k) => ({
  kvKey: k.name,
  id: k.metadata?.i,
  uploader: k.metadata?.u || "",
  caption: k.metadata?.c || "",
  status: k.metadata?.s || "pending",
  reason: k.metadata?.r || "",
  ts: parseInt(k.name.split(":")[2], 10) || 0,
});

// Doorman heartbeat: the moderator's queue polls stamp KV (throttled to spare
// the write quota), so pages can say honestly whether anyone is on duty.
async function doormanSeen(env) {
  return parseInt((await env.PW_KV.get("doorman:hb")) || "0", 10) || null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // Clean short links -> static pages
    if (/^\/partywall\/e\/[0-9a-f]+\/?$/.test(path))
      return env.ASSETS.fetch(new Request(new URL("/partywall/guest", url.origin), request));
    if (/^\/partywall\/wall\/[0-9a-f]+\/?$/.test(path))
      return env.ASSETS.fetch(new Request(new URL("/partywall/wall", url.origin), request));
    if (/^\/partywall\/k\/[0-9a-f]+\/?$/.test(path))
      return env.ASSETS.fetch(new Request(new URL("/partywall/keepsake", url.origin), request));

    if (!path.startsWith("/partywall/api/")) return env.ASSETS.fetch(request);
    const api = path.slice("/partywall/api/".length).replace(/\/$/, "");

    try {
      // ---- create event -------------------------------------------------
      if (api === "events" && request.method === "POST") {
        const b = await request.json();
        const name = clean(b.name, 80);
        if (!name) return json({ error: "event needs a name" }, 400);
        const ev = {
          id: rid(5),
          name,
          host: clean(b.host, 60),
          rules: clean(b.rules, 2000),
          hostCode: hostCode(),
          status: "live",
          createdAt: Date.now(),
        };
        await env.PW_KV.put(`event:${ev.id}`, JSON.stringify(ev));
        return json({ eventId: ev.id, hostCode: ev.hostCode });
      }

      // ---- public event info -------------------------------------------
      if (api.startsWith("events/") && request.method === "GET") {
        const ev = await getEvent(env, api.slice(7));
        if (!ev) return json({ error: "no such event" }, 404);
        return json({ id: ev.id, name: ev.name, host: ev.host, status: ev.status, createdAt: ev.createdAt, doormanSeen: await doormanSeen(env) });
      }

      // ---- host edits rules --------------------------------------------
      if (api === "rules" && request.method === "POST") {
        const b = await request.json();
        const ev = await getEvent(env, b.eventId);
        if (!checkCode(ev, b.code)) return json({ error: "bad event or code" }, 403);
        ev.rules = clean(b.rules, 2000);
        await env.PW_KV.put(`event:${ev.id}`, JSON.stringify(ev));
        return json({ ok: true });
      }

      // ---- host edits wall display settings ----------------------------
      if (api === "wallcfg" && request.method === "POST") {
        const b = await request.json();
        const ev = await getEvent(env, b.eventId);
        if (!checkCode(ev, b.code)) return json({ error: "bad event or code" }, 403);
        ev.wall = wallCfg(b.wall);
        await env.PW_KV.put(`event:${ev.id}`, JSON.stringify(ev));
        return json({ ok: true, wall: ev.wall });
      }

      // ---- guest upload -------------------------------------------------
      if (api === "upload" && request.method === "POST") {
        const b = await request.json();
        const ev = await getEvent(env, b.eventId);
        if (!ev) return json({ error: "no such event" }, 404);
        if (ev.status !== "live") return json({ error: "this event has wrapped — the wall is closed" }, 410);
        const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(b.dataUrl || "");
        if (!m) return json({ error: "send a jpeg/png/webp data URL" }, 400);
        const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
        if (bytes.length < 100 || bytes.length > MAX_IMG_BYTES) return json({ error: "image too large" }, 413);
        const photoId = rid(6);
        const ts = String(Date.now()).padStart(13, "0");
        const kvKey = `p:${ev.id}:${ts}-${photoId}`;
        const meta = { i: photoId, u: clean(b.uploader, 40), c: clean(b.caption, 140), s: "pending", r: "" };
        await env.PW_KV.put(`img:${photoId}`, bytes, { metadata: { ct: m[1] } });
        await env.PW_KV.put(kvKey, JSON.stringify({ ...meta, eventId: ev.id, ts: Number(ts) }), { metadata: meta });
        return json({ kvKey, photoId });
      }

      // ---- photo lists --------------------------------------------------
      if (api === "photos" && request.method === "GET") {
        const ev = await getEvent(env, url.searchParams.get("event"));
        if (!ev) return json({ error: "no such event" }, 404);
        const all = (await listPhotos(env, `p:${ev.id}:`)).map(photoView);
        const isHost = checkCode(ev, url.searchParams.get("code"));
        const photos = (isHost ? all : all.filter((p) => p.status === "approved")).reverse();
        const out = { event: { id: ev.id, name: ev.name, status: ev.status }, isHost, photos, wall: wallCfg(ev.wall) };
        if (isHost) {
          out.rules = ev.rules || "";
          out.doormanSeen = await doormanSeen(env);
        }
        return json(out);
      }

      // ---- guest polls their own photo ---------------------------------
      if (api === "status" && request.method === "GET") {
        const k = url.searchParams.get("k") || "";
        if (!/^p:[0-9a-f]+:\d{13}-[0-9a-f]+$/.test(k)) return json({ error: "bad key" }, 400);
        const raw = await env.PW_KV.get(k);
        if (!raw) return json({ error: "unknown photo" }, 404);
        const p = JSON.parse(raw);
        return json({ status: p.s, reason: p.r || "" });
      }

      // ---- image bytes --------------------------------------------------
      if (api.startsWith("img/") && request.method === "GET") {
        const id = api.slice(4);
        if (!/^[0-9a-f]{8,16}$/.test(id)) return json({ error: "bad id" }, 400);
        const { value, metadata } = await env.PW_KV.getWithMetadata(`img:${id}`, { type: "arrayBuffer" });
        if (!value) return new Response("not found", { status: 404 });
        return new Response(value, {
          headers: { "Content-Type": metadata?.ct || "image/jpeg", "Cache-Control": "public, max-age=31536000, immutable" },
        });
      }

      // ---- moderation queue (local AI worker) --------------------------
      if (api === "queue" && request.method === "GET") {
        if (!eq(url.searchParams.get("key") || "", env.WORKER_KEY)) return json({ error: "forbidden" }, 403);
        const hb = await doormanSeen(env);
        const now = Date.now();
        if (!hb || now - hb > 60_000) await env.PW_KV.put("doorman:hb", String(now));
        const pending = (await listPhotos(env, "p:")).filter((k) => k.metadata?.s === "pending").slice(0, 10);
        const events = {};
        const items = [];
        for (const k of pending) {
          const eventId = k.name.split(":")[1];
          if (!(eventId in events)) events[eventId] = await getEvent(env, eventId);
          const ev = events[eventId];
          if (!ev) continue;
          const v = photoView(k);
          items.push({ kvKey: v.kvKey, photoId: v.id, eventId, eventName: ev.name, rules: ev.rules || "", uploader: v.uploader, caption: v.caption, imgPath: `/partywall/api/img/${v.id}` });
        }
        return json({ items });
      }

      // ---- moderator verdict -------------------------------------------
      if (api === "verdict" && request.method === "POST") {
        const b = await request.json();
        if (!eq(b.key || "", env.WORKER_KEY)) return json({ error: "forbidden" }, 403);
        if (!["approved", "rejected"].includes(b.verdict)) return json({ error: "verdict must be approved|rejected" }, 400);
        const raw = await env.PW_KV.get(b.kvKey || "");
        if (!raw) return json({ error: "unknown photo" }, 404);
        const p = JSON.parse(raw);
        if (p.s !== "pending") return json({ ok: true, note: "already decided" }); // host may have overridden first
        p.s = b.verdict;
        p.r = clean(b.reason, 160);
        await env.PW_KV.put(b.kvKey, JSON.stringify(p), { metadata: { i: p.i, u: p.u, c: p.c || "", s: p.s, r: p.r } });
        return json({ ok: true });
      }

      // ---- host override ------------------------------------------------
      if (api === "override" && request.method === "POST") {
        const b = await request.json();
        const ev = await getEvent(env, b.eventId);
        if (!checkCode(ev, b.code)) return json({ error: "bad event or code" }, 403);
        if (!["approved", "rejected"].includes(b.status)) return json({ error: "status must be approved|rejected" }, 400);
        if (!(b.kvKey || "").startsWith(`p:${ev.id}:`)) return json({ error: "photo not in this event" }, 400);
        const raw = await env.PW_KV.get(b.kvKey);
        if (!raw) return json({ error: "unknown photo" }, 404);
        const p = JSON.parse(raw);
        p.s = b.status;
        p.r = b.status === "approved" ? "" : "removed by host";
        await env.PW_KV.put(b.kvKey, JSON.stringify(p), { metadata: { i: p.i, u: p.u, c: p.c || "", s: p.s, r: p.r } });
        return json({ ok: true });
      }

      // ---- end event ----------------------------------------------------
      if (api === "end" && request.method === "POST") {
        const b = await request.json();
        const ev = await getEvent(env, b.eventId);
        if (!checkCode(ev, b.code)) return json({ error: "bad event or code" }, 403);
        ev.status = "ended";
        ev.endedAt = Date.now();
        await env.PW_KV.put(`event:${ev.id}`, JSON.stringify(ev));
        return json({ ok: true });
      }

      // ---- keepsake bundle (approved only, public by unguessable id) ----
      if (api === "bundle" && request.method === "GET") {
        const ev = await getEvent(env, url.searchParams.get("event"));
        if (!ev) return json({ error: "no such event" }, 404);
        const photos = (await listPhotos(env, `p:${ev.id}:`))
          .map(photoView)
          .filter((p) => p.status === "approved");
        return json({
          event: { id: ev.id, name: ev.name, host: ev.host, status: ev.status, createdAt: ev.createdAt, endedAt: ev.endedAt },
          photos,
        });
      }

      return json({ error: "no such endpoint" }, 404);
    } catch (e) {
      return json({ error: `server error: ${e.message}` }, 500);
    }
  },
};
