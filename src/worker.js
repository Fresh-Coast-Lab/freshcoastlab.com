// freshcoastlab.com - static site plus one tiny API for "The Lab, right now". Plus the weather feed and the furniture vote.
//
// GET  /api/lab-status  -> latest aggregate numbers (or 204 if none yet)
// POST /api/lab-status  -> Home Assistant pushes numbers here (Bearer LAB_PUSH_TOKEN)
//
// Home Assistant is never reachable from the internet: it PUSHES out to this Worker.
// Only whitelisted, aggregate fields are accepted and stored - never devices,
// addresses or routines. If the KV binding or token isn't configured yet, the API
// answers 204 (or 503 for a bad push) and the page simply keeps the strip hidden.

import { DurableObject } from 'cloudflare:workers';

// ---- /furniture/ vote ------------------------------------------------------------------------------------------
// GET  /api/furniture/votes -> tallies
// POST /api/furniture/vote  -> { id, sofa, loveseat, chair } casts or replaces that browser's vote, answers tallies
// One Durable Object holds every vote, keyed by a random id the browser keeps, so voting again replaces the old
// vote instead of adding one. Nothing about the voter is stored: no name, no address, only the three colours.
const VOTE_PIECES = ['sofa', 'loveseat', 'chair'];
const VOTE_COLORS = ['pebble', 'avocado', 'teal', 'graphite', 'sunflower', 'frenchblue', 'smoke'];
const VOTE_MAX = 3000; // more than enough for friends and family; stops the store growing without limit

export class FurnitureVotes extends DurableObject {
  async load() {
    if (this.votes) return;
    this.votes = await this.ctx.storage.list({ prefix: 'v:' }); // Map of 'v:<id>' -> 'sofa|loveseat|chair'
  }
  tally() {
    const pieces = {}; for (const p of VOTE_PIECES) pieces[p] = {};
    const combos = {};
    for (const v of this.votes.values()) {
      const c = v.split('|');
      VOTE_PIECES.forEach((p, i) => { pieces[p][c[i]] = (pieces[p][c[i]] || 0) + 1; });
      combos[v] = (combos[v] || 0) + 1;
    }
    const top = Object.entries(combos).sort((a, b) => b[1] - a[1]).slice(0, 5)
      .map(([k, n]) => { const c = k.split('|'); return { sofa: c[0], loveseat: c[1], chair: c[2], n }; });
    return { total: this.votes.size, pieces, combos: top };
  }
  async results() { await this.load(); return this.tally(); }
  async vote(id, value) {
    await this.load();
    const key = 'v:' + id;
    if (!this.votes.has(key) && this.votes.size >= VOTE_MAX) return { full: true };
    await this.ctx.storage.put(key, value);
    this.votes.set(key, value);
    return this.tally();
  }
}

async function furnitureVote(request, env, url) {
  if (!env.VOTES) return json({ error: 'voting is not set up' }, 503);
  const stub = env.VOTES.get(env.VOTES.idFromName('furniture'));
  if (url.pathname === '/api/furniture/votes' && request.method === 'GET') return json(await stub.results());
  if (url.pathname === '/api/furniture/vote' && request.method === 'POST') {
    const text = await request.text();
    if (text.length > 400) return json({ error: 'too large' }, 413);
    let b; try { b = JSON.parse(text); } catch { return json({ error: 'bad json' }, 400); }
    if (!b || typeof b.id !== 'string' || !/^[a-f0-9-]{16,40}$/.test(b.id)) return json({ error: 'bad id' }, 400);
    if (!VOTE_PIECES.every((p) => VOTE_COLORS.includes(b[p]))) return json({ error: 'bad colour' }, 400);
    const out = await stub.vote(b.id, VOTE_PIECES.map((p) => b[p]).join('|'));
    return out.full ? json({ error: 'voting is closed' }, 409) : json(out);
  }
  return json({ error: 'not found' }, 404);
}

const FIELDS = {
  automations_running: (v) => Number.isInteger(v) && v >= 0 && v < 10000,
  days_since_self_repair: (v) => Number.isInteger(v) && v >= 0 && v < 10000,
  silent_failures_week: (v) => Number.isInteger(v) && v >= 0 && v < 10000,
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

async function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/lab-status') {
      if (!env.LAB) return new Response(null, { status: 204 }); // nothing to show yet: the strip stays hidden, no console noise

      if (request.method === 'GET') {
        const data = await env.LAB.get('status', 'json');
        return data ? json(data) : new Response(null, { status: 204 });
      }

      if (request.method === 'POST') {
        const auth = request.headers.get('authorization') || '';
        if (!env.LAB_PUSH_TOKEN || !(await timingSafeEqual(auth, `Bearer ${env.LAB_PUSH_TOKEN}`))) {
          return json({ error: 'unauthorized' }, 401);
        }
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
        const clean = {};
        for (const [k, ok] of Object.entries(FIELDS)) {
          if (!ok(body[k])) return json({ error: `bad or missing ${k}` }, 400);
          clean[k] = body[k];
        }
        clean.updated = new Date().toISOString();
        await env.LAB.put('status', JSON.stringify(clean));
        return json({ ok: true });
      }

      return json({ error: 'method not allowed' }, 405);
    }

    if (url.pathname === '/api/weather') return weather(request);
    if (url.pathname.startsWith('/api/furniture/')) return furnitureVote(request, env, url);

    return env.ASSETS.fetch(request);
  },
};

// GET /api/weather -> Traverse City conditions and Lake Michigan waves for the hero sky.
// Public data (Open-Meteo, no key), cached at the edge for 10 minutes. Any failure answers 204 and the
// page keeps its default sunset sky.
async function weather(request) {
  const cache = caches.default;
  const key = new Request('https://freshcoastlab.com/api/weather', { method: 'GET' });
  const hit = await cache.match(key);
  if (hit) return hit;
  try {
    const W = 'https://api.open-meteo.com/v1/forecast?latitude=44.76&longitude=-85.62&current=temperature_2m,wind_speed_10m,wind_direction_10m,cloud_cover,is_day,weather_code&daily=sunrise,sunset&timezone=America%2FDetroit&wind_speed_unit=mph&temperature_unit=fahrenheit&forecast_days=1';
    const M = 'https://marine-api.open-meteo.com/v1/marine?latitude=44.95&longitude=-85.95&current=wave_height&timezone=America%2FDetroit';
    const [w, m] = await Promise.all([fetch(W).then((r) => r.json()), fetch(M).then((r) => r.json()).catch(() => null)]);
    const c = w.current, d = w.daily;
    const body = {
      temp_f: Math.round(c.temperature_2m), wind_mph: Math.round(c.wind_speed_10m), wind_dir: c.wind_direction_10m,
      cloud: c.cloud_cover, code: c.weather_code, is_day: c.is_day,
      sunrise: d.sunrise[0], sunset: d.sunset[0], utc_offset_s: w.utc_offset_seconds,
      wave_ft: m && m.current && m.current.wave_height != null ? Math.round(m.current.wave_height * 3.281 * 10) / 10 : null,
      observed: c.time,
    };
    const res = new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=600' } });
    await cache.put(key, res.clone());
    return res;
  } catch {
    return new Response(null, { status: 204 });
  }
}
