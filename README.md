# Household Agent

A WhatsApp agent for household help in one area (workers, shops, property and jobs), with an admin dashboard and a WhatsApp simulator for demos.

The app is in [`Code/`](Code). It is Node 22+ with TypeScript and Express, on Postgres with PostGIS.

## Run it locally

```powershell
cd Code
npm install
npm run admin -- add yourname
npm run dev
```

Then open <http://localhost:3000/login>. The simulator is at `/sim`. Locally the database is PGlite, stored in `Code/data/`, so there is nothing to install. Copy `Code/.env.example` to `Code/.env` for the optional settings.

## Put the demo online

Free plans of Supabase (database) and Vercel (hosting). Step by step: [`Code/DEPLOY.md`](Code/DEPLOY.md).

## Tests

```powershell
cd Code
npm test
```
