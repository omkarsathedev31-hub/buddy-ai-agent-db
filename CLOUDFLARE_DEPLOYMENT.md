# Buddy Elder AI — Cloudflare Workers + D1 Deployment Guide

This guide covers deploying the full **Buddy Elder AI** React SPA (`./dist`) and Cloudflare Workers backend (`worker/index.ts`) together on a single Cloudflare origin backed by the existing D1 database **`buddy-ai-agent-db`** (`82e419cd-236a-41cd-a27e-2a7e9feeaddb`).

## 1. Connect the GitHub Repository & Select Branch

- Repository: `https://github.com/omkarsathedev31-hub/Buddy_Ai_Agent`
- Branch: **`cloudflare/d1-migration`** (never commit or deploy directly from `main`)
- In Cloudflare Dashboard -> **Workers & Pages** -> **Create / Connect Git**:
  - Select repository `omkarsathedev31-hub/Buddy_Ai_Agent`
  - Set the production/deployment branch to `cloudflare/d1-migration`

## 2. Install Dependencies & Build Frontend

```bash
npm ci
npm run lint
npm test
npm run build
```

- `npm run build` outputs the Vite SPA into `./dist`.
- Leave `VITE_API_BASE_URL` **unset/empty** so the frontend sends same-origin `/api/...` requests directly to the Worker.

## 3. Connect Existing D1 Database (`DB` Binding)

`wrangler.jsonc` already binds the existing production D1 database:
- **Binding name**: `DB`
- **Database name**: `buddy-ai-agent-db`
- **Database ID**: `82e419cd-236a-41cd-a27e-2a7e9feeaddb`
- **Assets**: `./dist` (`ASSETS` binding) with `"run_worker_first": ["/api", "/api/*"]` and `"not_found_handling": "single-page-application"`

Confirm access with Wrangler:
```bash
npx wrangler login
npx wrangler d1 info buddy-ai-agent-db
```

## 4. Backup Existing Data & Apply Additive Migrations Safely

**Always export a backup first. Never drop or reset `buddy-ai-agent-db`.**

```bash
# 1. Backup existing remote database before touching schema
npx wrangler d1 export buddy-ai-agent-db --remote --output=./buddy-ai-agent-db-backup-$(date +%Y%m%d-%H%M%S).sql

# 2. Inspect existing tables
npx wrangler d1 execute buddy-ai-agent-db --remote --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"

# 3. Test migrations against local disposable D1 first
npm run cf:migrate:local

# 4. Apply additive migrations to remote D1
npx wrangler d1 migrations list buddy-ai-agent-db --remote
npm run cf:migrate:remote
```

Both `migrations/0001_initial.sql` and `migrations/0002_complete_schema_and_indexes.sql` create all 20 tables (`CREATE TABLE IF NOT EXISTS ...`) **before** any indexes (`CREATE INDEX IF NOT EXISTS ...`), preserving all existing users, `scrypt` password hashes, sessions, caregiver links, reminders, conversations, and messages.

## 5. Configure Required Cloudflare Worker Secrets & Variables

Set sensitive values as **Cloudflare Worker Secrets** (never commit secrets to GitHub or `wrangler.jsonc`):

```bash
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put ADMIN_PASSCODE
npx wrangler secret put BUDDY_MESSAGING_NUMBER
```

Optional non-secret environment variables (`wrangler.jsonc` -> `vars` or Worker Variables in Dashboard):
- `ENVIRONMENT="production"`
- `GEMINI_MODEL="gemini-4-hydrogen"`
- `APP_URL="https://<your-worker-or-custom-domain>"`
- `ALLOWED_ORIGINS="https://<your-worker-or-custom-domain>"`

## 6. Deploy the Worker + Frontend Assets

```bash
npm run cf:deploy
# Equivalent to: vite build && wrangler deploy
```

For Cloudflare Workers Git CI/CD:
- **Build command**: `npm run build`
- **Deploy command**: `npx wrangler deploy`
- **Root directory**: `/`

## 7. Verify the Deployed Application

1. **Health endpoint**:
   ```bash
   curl -i https://<your-worker-domain>/api/health
   ```
   Verify HTTP `200`, `Content-Type: application/json`, `"worker": true`, `"database": { "engine": "d1", "bound": true, "ok": true }`.
2. **Signup, Login, Session Restore & Logout**:
   ```bash
   # Register
   curl -i -c cookies.txt -X POST https://<your-worker-domain>/api/auth/register \
     -H "Content-Type: application/json" -H "X-Requested-With: BuddyElderAI" \
     -d '{"name":"Test Elder","email":"verify@example.com","password":"Password123!","role":"senior","language":"en"}'

   # Session restore via cookie
   curl -i -b cookies.txt https://<your-worker-domain>/api/auth/session

   # Logout
   curl -i -b cookies.txt -X POST https://<your-worker-domain>/api/auth/logout \
     -H "X-Requested-With: BuddyElderAI"

   # Login
   curl -i -c cookies.txt -X POST https://<your-worker-domain>/api/auth/login \
     -H "Content-Type: application/json" -H "X-Requested-With: BuddyElderAI" \
     -d '{"email":"verify@example.com","password":"Password123!"}'
   ```
