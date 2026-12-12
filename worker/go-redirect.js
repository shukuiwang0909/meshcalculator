/**
 * MeshCalculator /go/ click-tracking redirect — Cloudflare Worker.
 *
 * Why this exists (ISSUE #8):
 *   Every outbound factory link goes through /go/<key> so clicks are
 *   counted centrally before the 302. This is the billing basis for the
 *   factory directory (ISSUE #10): Listed factories get tracked links,
 *   Verified factories keep full contact display.
 *
 * Usage from the site:
 *   <a href="https://meshcalculator.com/go/anping-example/"> ...
 *   or on a custom subdomain: https://go.meshcalculator.com/?to=anping-example
 *
 * Security: only keys present in ALLOWLIST redirect. Anything else 404s.
 *   Never pass raw user-supplied URLs through this worker.
 */

/** key -> factory website. Keys must match factories.json slugs (issue #10). */
const ALLOWLIST = {
  "zhongtai-expanded-metal": "https://www.zxwiremesh.com/",
  "yize-metal": "http://www.yizegongsi.com/",
  "zhonghao-noise-barriers": "http://www.zhshengpingzhang.com/",
  "jialu-traffic-tech": "http://www.jialukeji.com.cn/",
  "ofolan-metal-mesh": "http://www.ofolan.com/",
};

/** UTM appended to every outbound jump so factories see where buyers came from. */
const UTM = {
  utm_source: "meshcalculator.com",
  utm_medium: "factory_click",
  utm_campaign: "directory",
};

/**
 * Optional server-side GA4 event (factory_click, issue #13 companion).
 * GA4 Measurement Protocol requires an API secret:
 *   GA4 → Admin → Data Streams → your stream → Measurement Protocol → create secret.
 * Then set secrets via: wrangler secret put GA4_API_SECRET / GA4_MEASUREMENT_ID
 * Leave unset to run without analytics (redirects still work).
 */
async function trackClick(env, key, request) {
  if (!env.GA4_API_SECRET || !env.GA4_MEASUREMENT_ID) return;
  const payload = {
    client_id: "go-redirect",
    events: [
      {
        name: "factory_click",
        params: {
          factory_key: key,
          page_location: request.headers.get("referer") || "direct",
        },
      },
    ],
  };
  await fetch(
    `https://www.google-analytics.com/mp/collect?measurement_id=${env.GA4_MEASUREMENT_ID}&api_secret=${env.GA4_API_SECRET}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
}

/* ------------------------------------------------------------------------- *
 * Site measurement — POST /api/_site/events
 *
 * The site's measurement kit posts {name, path, props, sid} here at the moment
 * each event happens (never on page load). Every accepted event is one row in
 * the D1 table shipsite_events (see migrations/0001_shipsite_events.sql):
 *   id           "evt_" + 16 lowercase hex characters
 *   name         ^[a-z][a-z0-9_]{1,39}$
 *   path         the page the event happened on
 *   props        JSON object of a few short scalars, "{}" when absent
 *   occurred_at  the Worker's ISO-8601 time
 *   sid          the visit id, only in the site's "session" measurement mode
 *
 * The payment funnel's events (purchase, refund, checkout_started,
 * checkout_completed) belong to the Worker's own checkout/webhook code, which
 * writes them with an "evs_" id; a browser cannot report a payment, so those
 * names are refused here and nothing is stored.
 *
 * The database is whichever D1 this Worker already binds (env.DB, or the one
 * binding that looks like a D1 database) — no second database is created.
 * ------------------------------------------------------------------------- */

const EVENTS_PATH = /^\/api\/_site\/events\/?$/;
const EVENT_NAME_RE = /^[a-z][a-z0-9_]{1,39}$/;
const VISIT_ID_RE = /^[0-9a-f]{16}$/;
const RESERVED_EVENT_NAMES = new Set([
  "purchase",
  "refund",
  "checkout_started",
  "checkout_completed",
]);
const MAX_EVENT_BODY_BYTES = 8 * 1024;
const MAX_EVENT_PATH_CHARS = 512;
const MAX_PROPS_CHARS = 2000;
const MAX_PROP_KEYS = 20;
const MAX_PROP_STRING_CHARS = 200;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_EVENTS = 60;
const RETENTION_DAYS = 90;
const PRUNE_CHANCE = 0.02;

/** Per-visitor rate limit, in this isolate's memory only: never stored. */
const rateBuckets = new Map();

function rateLimited(visitor, now) {
  const bucket = rateBuckets.get(visitor);
  if (!bucket || now - bucket.start >= RATE_WINDOW_MS) {
    if (rateBuckets.size >= 5000) {
      for (const [key, value] of rateBuckets) {
        if (now - value.start >= RATE_WINDOW_MS) rateBuckets.delete(key);
      }
      if (rateBuckets.size >= 5000) rateBuckets.clear();
    }
    rateBuckets.set(visitor, { start: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_MAX_EVENTS;
}

/** QA marks its own visits with x-shipsite-qa-visit; others are the address. */
function visitorKey(request) {
  return (
    request.headers.get("x-shipsite-qa-visit") ||
    request.headers.get("cf-connecting-ip") ||
    "anonymous"
  );
}

/** The D1 this Worker already binds, whatever its binding is called. */
function eventsDb(env) {
  if (!env) return null;
  if (env.DB && typeof env.DB.prepare === "function") return env.DB;
  for (const value of Object.values(env)) {
    if (
      value &&
      typeof value.prepare === "function" &&
      typeof value.batch === "function"
    ) {
      return value;
    }
  }
  return null;
}

function newEventId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return "evt_" + hex;
}

/** Keep a few short scalars; drop anything nested, long or oddly named. */
function sanitizeProps(props) {
  if (props === undefined || props === null) return "{}";
  if (typeof props !== "object" || Array.isArray(props)) return null;
  const clean = {};
  let kept = 0;
  for (const [key, value] of Object.entries(props)) {
    if (kept >= MAX_PROP_KEYS) break;
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) continue;
    if (typeof value === "string") {
      if (value.length > MAX_PROP_STRING_CHARS) continue;
      clean[key] = value;
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) continue;
      clean[key] = value;
    } else if (typeof value === "boolean") {
      clean[key] = value;
    } else {
      continue;
    }
    kept += 1;
  }
  const json = JSON.stringify(clean);
  return json.length > MAX_PROPS_CHARS ? "{}" : json;
}

/** 200 with the stored row's id; a success is always this small JSON object. */
function eventStored(id) {
  return new Response(JSON.stringify({ ok: true, id }), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function eventsResponse(status, reason) {
  return new Response(JSON.stringify({ error: reason }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/*
 * The migration under migrations/ (0001_shipsite_events.sql) is what creates
 * the table, for preview and production alike. This is only a safety net for a
 * database whose migration has not been applied yet: after an insert fails the
 * next attempt creates the table (and, for a table made before it, the sid
 * column) once per isolate and retries the row. With the migration in place it
 * never runs.
 */
const CREATE_TABLE_SQL =
  "CREATE TABLE IF NOT EXISTS shipsite_events (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, props TEXT NOT NULL DEFAULT '{}', occurred_at TEXT NOT NULL, sid TEXT NOT NULL DEFAULT '')";
const CREATE_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_shipsite_events_occurred_at ON shipsite_events (occurred_at)";

let tableChecked = false;

async function ensureEventsTable(db) {
  if (tableChecked) return;
  tableChecked = true;
  await db.prepare(CREATE_TABLE_SQL).run();
  await db.prepare(CREATE_INDEX_SQL).run();
  try {
    await db.prepare("ALTER TABLE shipsite_events ADD COLUMN sid TEXT").run();
  } catch {
    // The column is already there (the migration added it).
  }
}

/** Drop rows older than the retention window; cheap and occasional. */
async function pruneOldEvents(db) {
  if (Math.random() > PRUNE_CHANCE) return;
  const cutoff = new Date(
    Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();
  await db
    .prepare("DELETE FROM shipsite_events WHERE occurred_at < ?")
    .bind(cutoff)
    .run();
}

async function handleSiteEvent(request, env, ctx) {
  if (request.method !== "POST") {
    return eventsResponse(405, "method_not_allowed");
  }

  if (rateLimited(visitorKey(request), Date.now())) {
    return eventsResponse(429, "rate_limited");
  }

  const announced = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(announced) && announced > MAX_EVENT_BODY_BYTES) {
    return eventsResponse(413, "body_too_large");
  }

  let body;
  try {
    const raw = await request.text();
    if (raw.length > MAX_EVENT_BODY_BYTES) {
      return eventsResponse(413, "body_too_large");
    }
    body = JSON.parse(raw);
  } catch {
    return eventsResponse(400, "invalid_json");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return eventsResponse(400, "invalid_body");
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!EVENT_NAME_RE.test(name)) return eventsResponse(400, "invalid_name");
  if (RESERVED_EVENT_NAMES.has(name)) {
    return eventsResponse(400, "reserved_name");
  }

  const path = typeof body.path === "string" ? body.path.trim() : "";
  if (!path || path.length > MAX_EVENT_PATH_CHARS || !path.startsWith("/")) {
    return eventsResponse(400, "invalid_path");
  }

  const props = sanitizeProps(body.props);
  if (props === null) return eventsResponse(400, "invalid_props");

  const sid =
    typeof body.sid === "string" && VISIT_ID_RE.test(body.sid) ? body.sid : "";

  const db = eventsDb(env);
  if (!db) {
    console.error("shipsite_events: no D1 binding on this Worker");
    return eventsResponse(503, "storage_unavailable");
  }

  const id = newEventId();
  const insertRow = () =>
    db
      .prepare(
        "INSERT INTO shipsite_events (id, name, path, props, occurred_at, sid) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .bind(id, name, path, props, new Date().toISOString(), sid)
      .run();

  try {
    await insertRow();
  } catch (error) {
    // Log for the owner, never hand the database message to the page.
    console.error("shipsite_events insert failed:", error && error.message);
    // The table comes from migrations/; create it once if nobody applied that
    // migration yet, then try the very same row again.
    try {
      await ensureEventsTable(db);
      await insertRow();
    } catch (retryError) {
      console.error(
        "shipsite_events insert failed after creating the table:",
        retryError && retryError.message
      );
      return eventsResponse(503, "storage_unavailable");
    }
  }

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(pruneOldEvents(db).catch(() => {}));
  }

  return eventStored(id);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Site measurement endpoint: POST /api/_site/events -> shipsite_events
    if (EVENTS_PATH.test(url.pathname)) {
      return handleSiteEvent(request, env, ctx);
    }

    // Support both /go/<key> and /go/?to=<key>
    let key = url.searchParams.get("to");
    if (!key) {
      const m = url.pathname.match(/^\/go\/([a-z0-9-]+)\/?$/i);
      if (m) key = m[1];
    }
    if (!key) return new Response("Not found", { status: 404 });

    const target = ALLOWLIST[key];
    if (!target) return new Response("Not found", { status: 404 });

    const dest = new URL(target);
    for (const [k, v] of Object.entries(UTM)) {
      if (!dest.searchParams.has(k)) dest.searchParams.set(k, v);
    }

    ctx.waitUntil(trackClick(env, key, request).catch(() => {}));

    return new Response(null, {
      status: 302,
      headers: {
        Location: dest.toString(),
        // Keep referer for the factory's own analytics, don't index redirect pages
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "X-Robots-Tag": "noindex",
        "Cache-Control": "no-store",
      },
    });
  },
};
