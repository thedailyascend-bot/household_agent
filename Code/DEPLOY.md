# Putting the demo online (Supabase + Vercel, free plans)

The live demo runs the same app as `npm run dev`, with three differences:

| Locally                                    | Live demo                                                  |
| ------------------------------------------ | ---------------------------------------------------------- |
| Database in `data/pgdata` (PGlite)         | Supabase Postgres (free plan)                              |
| Two localhost ports (3000 admin, 3001 web) | One Vercel address: website, webhooks and sign-in together |
| Timers run in the process                  | Supabase calls `/cron/tick` every minute                   |

Everything except the public website (`/`, `/privacy`, `/terms` and the other policy pages), the token pages (`/h/...`, `/p/...`) and the signed webhooks needs an admin sign-in, as it does locally.

It takes about 20 minutes. You need a GitHub account (the code is in `thedailyascend-bot/household_agent`), a Supabase account and a Vercel account. Sign in to Vercel with GitHub so it can see the repo.

---

## 1. Create the Supabase project

1. Go to <https://supabase.com/dashboard>, then **New project**.
2. Name: `household-agent`. Region: **South Asia (Mumbai)**. Set a **database password** and save it in your password manager.
3. When the project is ready, click **Connect** (top of the page) and copy two connection strings:
   - **Session pooler** (port **5432**): used from your computer in step 2.
   - **Transaction pooler** (port **6543**): used by Vercel in step 3.

   Put your database password in place of `[YOUR-PASSWORD]` in both. If the password has symbols such as `@ # / ?`, URL-encode them (for example `@` becomes `%40`), or pick a password made of letters and numbers only.
   Do not add `?sslmode=...` to the end. The app already connects with SSL.

## 2. Create the tables and your admin login (from this computer)

In PowerShell, in the `Code` folder. The database URL is set for this window only and is not saved in `.env`:

```powershell
$env:DATABASE_URL = "postgresql://postgres.xxxx:PASSWORD@aws-0-ap-south-1.pooler.supabase.com:5432/postgres"
```

```powershell
npm run migrate
```

```powershell
npm run admin -- add yourname
```

```powershell
Remove-Item Env:DATABASE_URL
```

`migrate` creates every table and turns on row level security for them, which closes Supabase's public Data API. The app connects as the database owner, so RLS does not limit it.
`admin add` asks for the password twice (hidden). Add more admins the same way; `npm run admin -- list` shows them.

## 3. Deploy on Vercel

1. Go to <https://vercel.com/new> and import **thedailyascend-bot/household_agent**.
2. **Root Directory**: click Edit and choose **`Code`**. Leave Framework Preset as **Other**. `vercel.json` sets the build.
3. **Environment Variables**, at minimum:

   | Name           | Value                                                              |
   | -------------- | ------------------------------------------------------------------ |
   | `DATABASE_URL` | the **Transaction pooler** string (port 6543)                      |
   | `CRON_SECRET`  | a long random string (make one with the command below this table)  |

   ```powershell
   $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b | ForEach-Object { $_.ToString('x2') })
   ```

   Optional, the same as in `.env`: `AGENT_NAME`, `LAUNCH_AREA`, `GRIEVANCE_OFFICER_NAME`, `GRIEVANCE_OFFICER_EMAIL`, `COMPANY_LEGAL_NAME`, `CONTACT_EMAIL`, `ANTHROPIC_API_KEY`, `AZURE_SPEECH_KEY` and `AZURE_SPEECH_REGION` (voice notes), `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` (test mode), the `META_*` keys, and `PUBLIC_SITE_URL` if you add your own domain. Without `PUBLIC_SITE_URL` the site uses its `*.vercel.app` address.
4. Click **Deploy**. Open `https://YOUR-APP.vercel.app/health`. It should show `{"ok":true}`.
5. Sign in at `https://YOUR-APP.vercel.app/login` with the admin from step 2. The simulator is at `/sim`.

Every push to `main` deploys again on its own. After changing an environment variable, redeploy: **Deployments**, then **⋯**, then **Redeploy**.

## 4. Turn on the timers (Supabase)

1. Open `supabase/cron.sql` from this folder.
2. Replace `YOUR-APP.vercel.app` and `YOUR_CRON_SECRET` with your values.
3. Paste it into Supabase **SQL Editor** and click **Run**.

After a minute or two, check that it works:

```sql
select status_code, content, created from net._http_response order by created desc limit 5;
```

Each row should show `200` and `{"ok":true,"jobsRun":...}`.
Timers also run right after every page or API call, so the demo stays snappy while someone is using it. **Skip time** in the simulator works as it does locally.

## 5. WhatsApp webhook (only when the Meta keys are set)

In Meta's webhook settings use `https://YOUR-APP.vercel.app/webhook` with your `META_VERIFY_TOKEN`. Razorpay's test webhook goes to `https://YOUR-APP.vercel.app/razorpay/webhook`.

---

## 6. Load your demo data (and reset it before a demo)

Your demo data (members, listings with photos, requests, leads) is in the local demo database `Code/demo-data`, the one `npm run demo -- start` uses. It is never on GitHub. To copy it into the live database, in the `Code` folder, with `DATABASE_URL` pointing at Supabase (in `.env` or in the terminal):

```powershell
npm run demo:to-live
```

```powershell
npm run demo:to-live -- --yes
```

The first command only shows what would be copied. The second replaces the live data with the demo data, all in one go (if anything fails, the live data stays as it was). Your live admin logins are kept, and the demo's admins are added with their own passwords. Stop the local demo server first. Run it again any time to put the live demo back to this state, for example after a rehearsal.

## What works differently on the live demo

- **Photos and PDFs are kept in the database** (table `stored_files`) as well as on disk, because Vercel's disk is wiped between runs. Each server instance restores them when it starts and saves new ones after each request, so nothing extra is needed.
- **PDF property sheets** are printed with Microsoft Edge, which Vercel does not have. Making a sheet shows an error on the live demo. Use the local app for sheets.
- **Settings page**: saving is turned off. Change values in Vercel → Settings → Environment Variables, then redeploy.
- **Timers** run within about a minute of being due, not to the second.
- **Region**: the function runs in Tokyo (`hnd1`), next to the Supabase project. If your Supabase project is elsewhere, set `FUNCTION_REGION` in Vercel (e.g. `bom1` for Mumbai) and redeploy; the dashboard's Function Region setting does not apply to this build.
- **Free limits.** Each open simulator or dashboard tab keeps a live connection, which uses Vercel's free function hours. Close the tabs when you are not demoing. Supabase pauses a free project after 7 days with no activity: open the dashboard and click **Restore** to wake it.
- Vercel's free (Hobby) plan is for non-commercial use: fine for a demo, not for the real launch.

## Checking the live build on this computer

```powershell
npm run build:vercel
```

This writes `.vercel/output/` (ignored by git), which is exactly what Vercel deploys: `src/vercel.ts` bundled into one file, plus `public/` and `migrations/`.
