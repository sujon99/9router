# Deploying 9Router on Vercel (Hobby/free) + Neon Postgres

## 1. Database (Neon, free tier)
- Create a Neon project in region **AWS Asia Pacific (Singapore) `ap-southeast-1`**
  (same area as the Vercel function region `sin1` in `vercel.json`).
- Copy the **pooled** connection string (host contains `-pooler`), e.g.
  `postgresql://USER:PASS@ep-xxx-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`

Tables are created automatically on first request.

## 2. Vercel project
- Import the repo, set **Production Branch = `vercel`** (Settings → Git).
- Framework is detected from `vercel.json` (Next.js, region `sin1`, API max duration 300s).

## 3. Environment variables (Settings → Environment Variables)

| Name | Value |
|---|---|
| `DATABASE_PROVIDER` | `postgres` |
| `DATABASE_URL` | Neon **pooled** connection string |
| `JWT_SECRET` | long random string (`openssl rand -hex 32`) |
| `INITIAL_PASSWORD` | your admin password (never keep `123456`) |
| `API_KEY_SECRET` | long random string |
| `MACHINE_ID_SALT` | long random string |
| `AUTH_COOKIE_SECURE` | `true` |
| `NEXT_PUBLIC_BASE_URL` | `https://<your-domain>` |

Optional: `PG_POOL_MAX` (default 3 per instance on Vercel).

Do **not** set `DATA_DIR` — on Vercel it defaults to `/tmp/9router` (the only writable path).

## Limits to know (Hobby)
- Personal / non-commercial use only (Vercel terms).
- Requests longer than 300s (very long LLM streams) are cut off.
- Filesystem is ephemeral: file-based features (usage `log.txt`, MITM, tunnels,
  CLI-tool config writers, local auto-import) do not work on Vercel.
