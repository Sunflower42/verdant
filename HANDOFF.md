# Verdant — Developer Handoff Guide

## What is Verdant?
A multi-user plant care companion app. Track your houseplants, get watering/fertilizing reminders, share plant care with your household. Live at **https://carryon.garden** (also https://verdant.fly.dev).

---

## Quick Start (Local Development)

```bash
git clone https://github.com/Sunflower42/verdant.git
cd verdant
npm install
npm run dev
```

Open http://localhost:3000. That's it — no database setup, no env vars needed for basic dev. SQLite creates itself automatically.

To enable **plant identification** locally, you need an Anthropic API key:
```bash
ANTHROPIC_API_KEY=sk-ant-... node server.js
```

---

## Project Structure

```
verdant/
  server.js          -- Express backend (all API routes)
  auth.js            -- Password hashing, sessions, middleware
  sync.js            -- Real-time sync (SSE push, sync log, delta sync)
  db.js              -- SQLite wrapper (sql.js, pure JS, no native deps)
  public/
    index.html       -- THE ENTIRE FRONTEND (CSS + HTML + JS, one file)
  fly.toml           -- Fly.io deployment config
  Dockerfile         -- Container build (Node 20 slim)
  package.json       -- Dependencies
```

### The frontend is one file
`public/index.html` contains all CSS, HTML, and JavaScript. No build step, no bundler, no framework. You edit it and refresh. The file is large (~3000+ lines) but well-organized with section comment headers like `// ===== ADD PLANT MODAL =====`.

### Key backend files
- **server.js** — All REST API routes: auth, households, plants, events, homes, caregivers, sync, plant identification
- **auth.js** — bcryptjs password hashing, 30-day server-side sessions, Bearer token auth middleware, household membership middleware
- **sync.js** — SSE (Server-Sent Events) for real-time push to other household members, sync_log with monotonic sequence numbers
- **db.js** — sql.js wrapper that persists SQLite to disk. Uses `DB_PATH` env var (defaults to `./verdant.db` locally, `/data/verdant.db` in production)

---

## Dependencies

All pure JavaScript — no native compilation, no build tools:
- **express** — web server
- **sql.js** — SQLite compiled to WebAssembly (no native bindings)
- **bcryptjs** — password hashing (pure JS)
- **cors** — CORS headers
- **express-rate-limit** — rate limiting on auth + plant ID endpoints

---

## How the App Works

### Multi-user model
- Users sign up with email/password
- A user creates a **household** and gets a 6-character invite code
- Other users join with the invite code — everyone in a household shares plants
- Each member has a **caregiver** profile (name + emoji)
- Plants can be assigned to a caregiver and a home/room

### Data flow
1. App boots instantly from **localStorage** (offline-first)
2. Background sync pulls latest from server
3. Any changes are saved locally AND pushed to server
4. Server broadcasts changes to other household members via **SSE**

### Plant Library
~80 built-in plants with full care data (water frequency, fertilizer, light, humidity, toxicity, etc.). Defined as `PLANT_LIBRARY` array at the top of the `<script>` section in index.html.

### Plant Identification (new!)
- User taps "Identify a Plant" in the Add Plant modal
- Takes a photo (mobile camera) or uploads an image
- Image is sent as base64 to `POST /api/v1/identify-plant`
- Server calls Claude Haiku 4.5 vision API to identify the plant
- Result is matched against the plant library by scientific/common name
- User selects a match to add to their garden
- Rate limited to 10 identifications per 15 minutes per user
- Requires `ANTHROPIC_API_KEY` environment variable

---

## Deployment (Fly.io)

### Account & access
- **Fly.io account:** 42erinlee@gmail.com
- **App name:** verdant
- **Region:** dfw (Dallas)
- **URL:** https://verdant.fly.dev

### How to deploy
```bash
cd verdant
flyctl deploy
```

That's it. Fly builds the Docker image, pushes it, and does a rolling update with health checks.

### Install flyctl (if you don't have it)
```bash
# macOS
brew install flyctl

# Windows
powershell -Command "iwr https://fly.io/install.ps1 -useb | iex"

# Linux
curl -L https://fly.io/install.sh | sh
```

Then authenticate:
```bash
flyctl auth login
```

### Infrastructure
- **1 shared-cpu machine**, 1GB RAM, auto-stops when idle, auto-starts on request (very cheap)
- **1GB encrypted volume** (`verdant_data`) mounted at `/data` for the SQLite database
- **No external database** — it's all SQLite on the volume

### Environment variables / secrets
Currently set on Fly:

| Secret | What it's for |
|--------|--------------|
| `ANTHROPIC_API_KEY` | Plant identification (Claude Vision API) |

To view secrets: `flyctl secrets list`
To set a secret: `flyctl secrets set KEY=value`

### Custom domain
- **Domain:** carryon.garden
- **Registrar:** Cloudflare Registrar (account: 42erinlee@gmail.com)
- **DNS:** Cloudflare DNS-only mode (not proxied)
- **SSL:** Fly.io auto-manages via Let's Encrypt
- CNAME record points `carryon.garden` to `verdant.fly.dev`

---

## Database

SQLite, managed by sql.js. Schema is auto-created on first boot (see `db.js` → `initDb()`).

### Tables
- **users** — email, password_hash, display_name, emoji
- **households** — name, invite_code
- **memberships** — links users to households (role: owner/member)
- **caregivers** — name, emoji, optionally linked to a user
- **plants** — library_id, nickname, location, home_id, caregiver_id, last_watered, last_fertilized
- **events** — plant_id, type (water/fertilize), date, performed_by
- **homes** — name, location info (country, region, hemisphere, etc.)
- **user_settings** — week_start, notifications, vacation dates
- **sync_log** — change tracking for delta sync
- **sessions** — server-side auth sessions

### Backup
The SQLite file lives at `/data/verdant.db` on the Fly volume. To download a backup:
```bash
flyctl ssh console -C "cat /data/verdant.db" > backup.db
```

---

## Common Tasks

### Add a new plant to the library
Edit `PLANT_LIBRARY` in `public/index.html`. Follow the existing object format — every field matters for the care schedule logic.

### Change care schedule logic
Look for `getNextDate()`, `getDaysUntil()`, `getDueStatus()` in index.html.

### Add a new API endpoint
Add it in `server.js`. Use `auth.authMiddleware` for auth, `auth.householdMiddleware` for household-scoped routes.

### Change styles
All CSS is in the `<style>` tag at the top of `public/index.html`.

### Debug production
```bash
flyctl logs              # live logs
flyctl ssh console       # SSH into the machine
flyctl status            # machine status
```

---

## Accounts Summary

| Service | Account | What |
|---------|---------|------|
| Fly.io | 42erinlee@gmail.com | Hosting |
| Cloudflare | 42erinlee@gmail.com | Domain (carryon.garden) |
| GitHub | Sunflower42 | Code repo |
| Anthropic | (API key set as Fly secret) | Plant ID feature |

---

## Tips
- The app is offline-first. If the server is down, users can still use it from localStorage.
- `npm run dev` uses `node --watch` for auto-restart on file changes.
- No build step. Edit files, refresh browser. Deploy when ready.
- The Fly machine auto-stops when idle to save money. First request after sleep takes ~3 seconds to wake up.
