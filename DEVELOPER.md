# Moco — Developer Guide

Everything an engineer needs to run, change, and ship Moco. Product-side pitch and feature list live in the [README](./README.md).

---

## Table of contents

1. [Architecture overview](#architecture-overview)
2. [Local development](#local-development)
3. [Project layout](#project-layout)
4. [Configuration & environment](#configuration--environment)
5. [Storage backend](#storage-backend)
6. [Database & migrations](#database--migrations)
7. [PDF → EPUB conversion stack](#pdf--epub-conversion-stack)
8. [App routes](#app-routes)
9. [API surface](#api-surface)
10. [Testing](#testing)
11. [Deployment plan](#deployment-plan)

---

## Architecture overview

Moco is intentionally boring — a single Go binary, a single SQLite file, and a pluggable storage backend.

| Layer            | Tech                                                                              |
|------------------|-----------------------------------------------------------------------------------|
| HTTP             | `net/http` (no framework)                                                         |
| Templating       | `html/template` (server-rendered) + small JS for progressive enhancement          |
| Database         | SQLite via `modernc.org/sqlite` (pure-Go driver, no CGO required to build)        |
| File storage     | Pluggable: local filesystem **or** Cloudflare R2 / any S3-compatible bucket       |
| Auth             | argon2id passwords, server-side sessions, CSRF (cookie + `X-CSRF-Token` header)   |
| Markdown parser  | `goldmark` (CommonMark + GFM + footnotes)                                         |
| Reader frontends | `pdf.js` (PDF), `epub.js` + `jszip` (EPUB), goldmark-rendered HTML (Markdown)     |
| Search           | SQLite `LIKE` for now — fast enough for personal libraries                        |

The plumbing fits on the smallest VM. CGO is only needed at the Docker layer because Calibre / mupdf are pulled in as binaries (not Go-linked).

### Request flow

```
client ── HTTP ──▶ Server.Handler() ──┬─▶ static FS (embed.FS)
                                      ├─▶ html/template render
                                      └─▶ JSON API handlers
                                              │
                                              ▼
                                     store.Store (SQLite)
                                              │
                                              ▼
                                  storage.Backend (Local / R2)
```

Files (book originals, converted EPUBs, covers) live in **storage.Backend**. Everything else (users, sessions, progress, highlights, tags, wishlist, shares) lives in **SQLite**.

---

## Local development

Requirements:

- Go 1.26+
- Optional but recommended: `calibre`, `mupdf-tools`, `poppler-utils` (for PDF→EPUB; otherwise a pure-Go fallback runs with poor fidelity)

```sh
# 1. Clone + cd
# 2. Copy env template
cp .env.example .env

# 3. Run
go run ./cmd/moco
```

App is at <http://localhost:8080>. Hot reload is not built in — rerun on change. For UI iteration without full restart, the templates are embedded but you can edit and `go run` again in <2s.

### Optional dev tooling

```sh
# macOS — pick at least one for decent PDF conversion
brew install --cask calibre   # ⭐ best fidelity
brew install mupdf            # text + images
brew install poppler          # text only
```

---

## Project layout

```
.
├── cmd/moco/                # main entry point + .env loader + storage backend selection
├── db/                      # SQLite seed dumps for local repro (optional)
├── internal/
│   ├── auth/                # argon2id password hashing
│   ├── epub/                # MarkdownToEPUB, PDFToEPUB, metadata extraction
│   ├── reader/              # markdown parser + reading-time estimates
│   ├── server/              # HTTP handlers, middleware, templates, view models
│   │   └── web/             # embed.FS source
│   │       ├── static/      # og-default.svg, icons, vendor/ libs
│   │       │   ├── js/      # NN-*.js, concatenated in name order into /static/app.js
│   │       │   └── styles/  # NN-*.css, concatenated in name order into /static/styles.css
│   │       └── templates/   # *.html
│   ├── storage/             # Backend interface + Local + R2 + Prefixed wrapper
│   └── store/               # SQLite store + migrations
│       └── migrations/      # 000N_*.sql, run in order at startup
└── var/                     # local data (gitignored): SQLite DB + (when local backend) book files
```

---

## Configuration & environment

All config is via env vars. `.env` is loaded automatically at startup (gitignored). See `.env.example` for the documented template.

| Variable                       | Default | What it does                                                                          |
|--------------------------------|---------|---------------------------------------------------------------------------------------|
| `MOCO_ADDR`                    | `:8080` | Bind address                                                                          |
| `MOCO_DATA_DIR`                | `var`   | Where SQLite + (when local backend) book files live                                   |
| `MOCO_DB_PATH`                 | `${MOCO_DATA_DIR}/moco.sqlite` | Override DB path                                              |
| `MOCO_SECURE_COOKIES`          | `false` | Set behind HTTPS so cookies get the `Secure` flag                                     |
| `MOCO_PUBLIC_URL`              | (auto)  | Canonical https URL for OG / Twitter Card meta tags                                   |
| `MOCO_STORAGE`                 | `local` | `local` (filesystem) or `r2` (Cloudflare R2 / S3-compatible)                          |
| `MOCO_R2_ACCOUNT_ID`           |         | Cloudflare account ID — required when `MOCO_STORAGE=r2`                               |
| `MOCO_R2_ACCESS_KEY_ID`        |         | R2 API token access key                                                               |
| `MOCO_R2_SECRET_ACCESS_KEY`    |         | R2 API token secret                                                                   |
| `MOCO_R2_BUCKET`               |         | Bucket name (e.g. `moco`)                                                             |
| `MOCO_STORAGE_PREFIX`          | (empty) | Prepends to every storage key — use `prod` in production                              |
| `MOCO_PORT`                    | `8666`  | (compose only) host port mapped to container `:8080`. Always bound to `127.0.0.1`     |

Default is `local` so dev environments can have R2 credentials in `.env` for poking at the bucket without accidentally writing real uploads there. Set `MOCO_STORAGE=r2` explicitly in production.

---

## Storage backend

Defined in `internal/storage/`:

```go
type Backend interface {
    Put(ctx, key, body io.Reader, contentType string, size int64) error
    Get(ctx, key) (io.ReadCloser, error)
    Stat(ctx, key) (size int64, exists bool, err error)
    Delete(ctx, key) error
    DeletePrefix(ctx, prefix) error
    LocalPath(ctx, key) (path string, cleanup func(), err error)
}
```

Two implementations + one wrapper:

- **`Local`** — `BaseDir + key` filesystem path. `LocalPath` returns the real path with `cleanup=nil`.
- **`R2`** — AWS SDK v2 against `https://<account>.r2.cloudflarestorage.com` with `region=auto`. `LocalPath` downloads the object to a temp file and returns a cleanup func.
- **`Prefixed`** — wraps any backend; transparently prepends a fixed prefix to every key. Used for `MOCO_STORAGE_PREFIX` so a single bucket can host `dev/`, `prod/`, etc.

### Streaming optimisation

`server.serveBackendObject(...)` short-circuits to `http.ServeFile` when the backend resolves to `Local` (possibly through `Prefixed`). This gives **range-request support**, which `pdf.js` uses to fetch pages on demand instead of pulling the whole PDF.

R2 streams via `Get` + `io.Copy` — no range support yet. Acceptable for personal libraries (10-50MB books). Future work: implement `Range` header pass-through to R2.

### Migrating local → R2

```sh
# After filling MOCO_R2_* in .env
go run ./cmd/moco -migrate-storage
```

Implementation: `Server.MigrateLocalToBackend` walks every book in the DB, uploads each file to the configured backend, and rewrites DB paths to logical keys (e.g. `books/u_xyz/b_abc/original.pdf`). Idempotent — already-keyed rows are skipped via `filepath.IsAbs` check.

---

## Database & migrations

`internal/store/migrations/000N_*.sql` files are embedded and applied in order at startup. Add a new migration:

```sh
# Pick the next number, prefix-padded to 4 digits
touch internal/store/migrations/0007_<topic>.sql
# Write idempotent SQL: CREATE TABLE IF NOT EXISTS, ALTER TABLE...ADD COLUMN with care
```

Existing schema highlights:

- `users(id, email, password_hash, display_name, ...)`
- `sessions(token, user_id, expires_at)`
- `books(id, user_id, title, author, format, visibility, storage_path, derived_epub_path, cover_path, reading_minutes, ...)` — `storage_path` stores a logical key
- `reading_progress(user_id, book_id, locator, progress_percent, client_updated_at)`: a PUT only replaces the row when its `clientUpdatedAt` is later
- `reader_settings(user_id, settings, client_updated_at)`
- `highlights(id, user_id, book_id, locator, selected_text, color, note)`
- `bookmarks`, `book_tags`, `book_shares`, `wishlist`

---

## PDF → EPUB conversion stack

Defined in `internal/epub/pdf.go`. Walks tools in order, picks the first available:

| Tool                       | Quality                                | Why                                              |
|----------------------------|----------------------------------------|--------------------------------------------------|
| `ebook-convert` (Calibre)  | ★★★★★  | Real EPUB w/ TOC, vector + raster images, chapter detection |
| `mutool` (mupdf)           | ★★★★    | Text + raster images. Lightweight (~10MB)        |
| `pdftotext` (poppler)      | ★★★      | Text only. Lightweight (~20MB)                   |
| `ledongthuc/pdf` (pure-Go) | ★★        | Last resort. No images, sometimes jumbled text   |

The tier name isn't surfaced to users — the upload UI just promises "EPUB you can resize and theme."

Calibre runs **headless** in containers via `QT_QPA_PLATFORM=offscreen` (set in the `Dockerfile`). The Go invocation also explicitly sets it on `cmd.Env`, belt-and-suspenders.

### Tradeoffs

- Vector graphics (technical diagrams) only survive Calibre. mutool drops them silently.
- Some PDFs use custom font glyph mappings where bullets are encoded as `z` / `f`. There is no clean fix — it's a property of the source PDF.
- We post-process mutool output: extracted images that aren't referenced inline get appended as a "Figures" appendix chapter so they're at least recoverable.

---

## App routes

| Path                 | Purpose                                |
|----------------------|----------------------------------------|
| `/`                  | Marketing landing page                 |
| `/discover`          | Public shelf (guest-readable)          |
| `/signup` · `/login` | Auth                                   |
| `/settings`          | Account settings                       |
| `/app`               | User library dashboard                 |
| `/quotes`            | Every highlight you've made            |
| `/stats`             | Reading stats                          |
| `/books/{id}/read`   | The reader (PDF / EPUB / Markdown)     |
| `/manifest.webmanifest` · `/sw.js` | PWA assets                |

Top-nav navigation between dashboard / quotes / stats / discover is **SPA-style** (fetch + DOMParser + swap `<main>`, `pushState`). The reader and auth pages do full reloads — they have heavy per-page setup (epub.js / pdf.js).

---

## API surface

```
GET    /api/v1/health
POST   /api/v1/auth/signup | login | logout
GET    /api/v1/auth/me
PUT    /api/v1/auth/me              update display name
PUT    /api/v1/auth/password
DELETE /api/v1/auth/me

GET    /api/v1/books                        your library
GET    /api/v1/books/public                 public shelf
POST   /api/v1/books/upload
POST   /api/v1/books/inspect                metadata-only preview
GET    /api/v1/books/{id}/content
GET    /api/v1/books/{id}/cover
GET    /api/v1/books/{id}/download
GET    /api/v1/books/{id}/converted.epub
DELETE /api/v1/books/{id}
PUT    /api/v1/books/{id}/visibility
GET    /api/v1/books/{id}/progress      | PUT
GET    /api/v1/me/reader-settings       | PUT
GET    /api/v1/books/{id}/highlights    | POST
GET    /api/v1/books/{id}/bookmarks     | POST
DELETE /api/v1/books/{id}/bookmarks/{bookmarkID}
POST   /api/v1/books/{id}/tags
DELETE /api/v1/books/{id}/tags/{tag}
GET    /api/v1/books/{id}/shares        | POST
DELETE /api/v1/books/{id}/shares/{userID}

GET    /api/v1/wishlist
POST   /api/v1/wishlist/{id} | DELETE

PUT    /api/v1/highlights/{id} | DELETE
```

All non-GET endpoints require the `X-CSRF-Token` header (the value is stored in a cookie set on first response).

---

## Frontend / CSS architecture

The stylesheet (`internal/server/web/static/styles.css`) is **mobile-first**. Every default rule targets a phone-sized viewport; desktop adjustments are added inside `@media (min-width: 768px)` blocks.

### Conventions

1. **Mobile is the default.** When you author a new component, write its rules without a media query — those rules describe its phone appearance. Add a `@media (min-width: 768px)` block immediately after for any desktop deviation.
2. **Never use `max-width` media queries for new components.** They invert the cascade (desktop default → mobile override) and produced the long history of mobile bugs in this project. The `@media (max-width: 767px)` block at the bottom of the file is a temporary holding pen for components not yet migrated to mobile-first; it shrinks every time a component is moved up.
3. **Single breakpoint scale.** `768px` (tablet/desktop) and `1024px` (wide). The legacy 1100/880/640/560/420 breakpoints have been removed for migrated components and are being phased out for the rest.
4. **Tokens, not magic numbers.** Spacing, radii, font sizes, tap targets all live as `--*` custom properties at the top of the file. Mobile-specific tokens are prefixed `--m-` (e.g. `--m-tap`, `--m-fs-h1`).
5. **iOS zoom-on-focus.** Every text input must have `font-size ≥ 16px` on mobile (token: `--m-fs-input`). Below that, Safari auto-zooms when the user taps, breaking layout.
6. **Tap targets ≥ 48px** for primary controls on mobile (token: `--m-tap`).
7. **No nested rounded containers.** A pill containing pills creates the "double-rounded" visual artifact. Either round the outer, or round the inner — not both.
8. **Cache busting.** `AssetVersion` is baked from the short git SHA at Docker build time via `-ldflags` (see `Dockerfile` + `deploy.sh`) — every deploy gets a unique value automatically. It's appended as `?v=` to every static asset reference and reused as the service-worker cache key, so a new commit invalidates CDN + browser caches without any manual purge. Local `go run` builds use the default `"dev"`; pass `-ldflags "-X moco/internal/server.AssetVersion=local-$(date +%s)"` if you need a unique value while iterating.

### Why

The project lived through ~10 rounds of "fix it on mobile, that broke desktop" and vice versa. Root cause was a desktop-first stylesheet patched with `@media (max-width: 640px)` overrides — every override had to reason about *undoing* desktop properties (e.g., a horizontal toolbar's `flex-basis: 240px` becoming `240px of height` in a column layout on mobile). Mobile-first authoring eliminates that whole class of bug because the cascade direction matches the inheritance direction.

### Migration status — complete

Every component in the stylesheet has been migrated to mobile-first authoring. The legacy "holding pen" of mobile overrides is gone. Two `max-width` media queries remain and are intentional:

- `@media (max-width: 640px)` for `.guest-banner` — a tiny per-component tweak.
- `@media (max-width: 420px)` for narrow-phone grid/tap-target refinements — genuinely viewport-specific.

Plus `@media (hover: none)` for touch-device behavior on the code-block copy button (semantic, not viewport-based).

## Testing

```sh
go test ./...
```

Covered: auth, upload, visibility toggling, reading progress, highlight CRUD, reader format dispatch, fragment endpoints. Storage backends and conversion paths are not unit-tested today — they require external binaries / network calls.

---

## Deployment plan

### One-time setup

1. **Cloudflare R2**
   - Create bucket (e.g. `moco`)
   - Create an API token in *R2 → Manage R2 API Tokens*: permission **Object Read & Write**, scope to the bucket
   - Record the **Access Key ID**, **Secret Access Key**, and your **Account ID**
2. **Domain** (optional)
   - Point a record at your VM
   - Front with a TLS proxy (Caddy / Cloudflare / Nginx)
3. **Server**
   - Any Linux VM with Docker installed. The image is ~1GB (Calibre is the bulk).
   - 1 vCPU / 2GB RAM is plenty for personal use; conversion peaks at ~500MB transient.

### Two-environment setup (recommended)

Use **one R2 bucket** with key prefixes — simpler ops than two buckets, and you can adjust IAM later if needed.

| | Dev (your laptop) | Prod (VM) |
|-|-|-|
| `MOCO_STORAGE` | `local` (or unset) | `r2` |
| `MOCO_STORAGE_PREFIX` | (unset) | `prod` |
| `MOCO_PUBLIC_URL` | (unset) | `https://moco.example.com` |
| `MOCO_SECURE_COOKIES` | `false` | `true` |
| `MOCO_DATA_DIR` | `var` | `/app/var` |
| `MOCO_PORT` | `8666` | (whatever's free on the host) |

Dev keeps book files on local disk under `var/`. Prod writes to R2 with keys like `moco/prod/books/...`. R2 credentials can be in both `.env` files — they're only consumed when `MOCO_STORAGE=r2` is set, so dev safely ignores them.

### Deploy

First time only:

```sh
# 1. Clone the repo on the VM
git clone <repo-url>
cd moco

# 2. Set up .env (production values, including MOCO_STORAGE_PREFIX=prod
#    and MOCO_HOST_PORT to whatever's free on the host)
cp .env.example .env && vim .env

# 3. Build + start + health check
./deploy.sh
```

Subsequent deploys (after pushing changes to main):

```sh
./deploy.sh
```

`deploy.sh` does `git pull` → `docker compose up -d --build` → polls `/api/v1/health` for 30s → prints recent logs. Bails with the last 50 log lines if the health check fails.

#### Cloudflare cache purge (optional)

Once the health check passes, `deploy.sh` purges the Cloudflare zone cache (`purge_everything`) so HTML and unversioned assets (favicon, manifest, OG images) don't stay stale for the edge TTL. It runs only when both of these are set in the shell that runs the script:

| Var | Purpose |
|-|-|
| `CF_API_TOKEN` | API token scoped to the moco zone with **Zone → Cache Purge** permission |
| `CF_ZONE_ID` | The moco zone ID (zone *Overview* page in the dashboard) |

```sh
# ~/.moco-cf.env (chmod 600): CF_API_TOKEN=...  CF_ZONE_ID=...
set -a; . ~/.moco-cf.env; set +a
./deploy.sh
```

If either is missing the purge is skipped silently. A failed purge prints a warning with the API response but doesn't fail the deploy — the new container is already up by then.

Don't put these in `.env`: compose loads `.env` into the container via `env_file`, so the token would end up in the app's environment.

### First-time data migration (only if you ran with local storage previously)

```sh
docker compose run --rm moco moco -migrate-storage
```

### Resetting a reader's password

There is no mail server, so the operator prints a one-time link and sends it to the reader directly:

```sh
docker compose exec moco moco reset-password reader@example.com
```

The link is valid for 30 minutes and works once. Setting a new password through it signs the account out everywhere. Set `MOCO_PUBLIC_URL` so the printed link is absolute.

### Backups

The only **truly stateful** thing on the VM is `var/moco.sqlite` (when using R2 storage). Snapshot it with `cron`:

```sh
# /etc/cron.daily/moco-backup
sqlite3 /path/to/var/moco.sqlite ".backup '/backups/moco-$(date +%F).sqlite'"
# then: rclone copy /backups/ r2:moco-backups/
```

R2 itself doesn't need backups for our use case — uploads are idempotent and users still own the originals on their devices.

### Updates

```sh
git pull
docker compose up -d --build
```

The migration runner inside `Server.New` applies any new SQL migrations idempotently. No manual schema steps.

#### Bump the service-worker cache version when you change CSS/JS

The service worker (`handleServiceWorker` in `internal/server/server.go`) precaches `/static/styles.css` and `/static/app.js` under a fixed cache key (`const CACHE = 'moco-vN'`). It serves cached assets stale-while-revalidate, so a deploy that only changes static files will appear unchanged in users' browsers until the SW activates a new cache.

**Rule of thumb: any time you change `styles.css`, `app.js`, or the SW itself, bump the cache version.** Increment `moco-v2` → `moco-v3` in the `CACHE` constant. The SW's `activate` handler then purges old caches and the next page load shows fresh assets.

Symptom of forgetting: users report "my CSS/JS fix didn't ship" but `curl https://your-host/static/styles.css` returns the new file — the SW is intercepting the request before it hits the network. Workaround for testing without a deploy: DevTools → Application → Service Workers → **Unregister**, then reload.

#### Two-layer cache: SW + Cloudflare

If Cloudflare (or any CDN) sits in front of the origin, bumping the SW alone is not enough — the SW's revalidation `fetch()` goes through the CDN. If the CDN has stale CSS, the SW will cache the CDN's stale bytes into `moco-vN+1`, and users still see no change.

**Full purge sequence after a static-asset deploy:**

1. Bump `CACHE` constant in `handleServiceWorker` and ship the binary.
2. **Then** purge Cloudflare for the affected URLs (Dashboard → Caching → Configuration → Purge Cache → either "Purge everything" or specifically `/static/styles.css` and `/static/app.js`).
3. Verify by hitting `https://your-host/static/styles.css` directly in the browser — `grep` for a known new selector to confirm the CDN/origin is fresh.
4. End-user clears: DevTools → Application → Service Workers → Unregister, then reload twice (first reload installs the new SW, second reload renders against fresh assets).

A future hardening would be to derive the cache version from a build hash so it self-bumps and to set explicit `Cache-Control: public, max-age=…, must-revalidate` headers on `/static/*` so the CDN behaves predictably. For now, manual.

#### Self-healing for users with stale SW

The page registers `/sw.js` with `updateViaCache: "none"`, calls `registration.update()` on every load, and listens for `controllerchange`. Combined with the SW's existing `skipWaiting()` + `clients.claim()`, that means: deploy → user opens the page once → page detects the new SW, activates it, and auto-reloads exactly once with fresh assets. No need to ask users to unregister anything in DevTools.

The reload is gated by a per-page `reloaded` flag so it can never loop. If you ever ship a SW that's so broken it can't load `/sw.js` itself, the only fallback is the manual DevTools unregister — keep at least one un-cached path (the bare HTML routes are not cached by our SW) so users can recover.

### Health check

```sh
curl https://moco.example.com/api/v1/health
# {"status":"ok","app":"moco"}
```

Hook into your uptime monitor of choice (Uptime Kuma, Better Stack, etc.).

### Cleanup worker

A goroutine started in `Server.New` sweeps `os.TempDir()` hourly and removes Moco's PDF-conversion artefacts older than 24h. No cron needed.

### Scaling considerations

Moco is designed for one user / household / small group. If usage grows:

- **Reader requests** are cheap — they're just streaming static files from R2.
- **PDF conversion** is the only CPU-heavy path. Calibre needs ~30s for a 200-page PDF. Consider a worker queue (e.g. NATS) if you ever cross a few uploads/min.
- **SQLite** holds up to surprising scale for read-heavy workloads (libraries, highlights). If write contention shows up, switch to Postgres — the `store.Store` interface is small enough to swap.
