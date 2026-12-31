# Upgrade: Encrypted Review Data

Release notes and operator steps for the version that encrypts transaction text
while it waits for review (#184). Read this **before** you deploy it on an
instance that already holds data. A new instance needs none of it.

---

## What changes

| Before | From this version |
|---|---|
| Bank-sync review rows stored the transaction name, merchant, AI reason and error text readable | Encrypted, for Plaid and Enable Banking |
| Import review rows stored the description, details, the whole original file row and the update diff readable | Encrypted |
| Rows of a finished import were kept forever | Rows that were committed, skipped or recognised as certain duplicates are deleted when the import finishes. Rows without a category or in error stay, read-only, for **30 days**, then they are deleted. The import record and its result stay |
| Backend and API logs contained transaction descriptions | Logs contain ids, counts and error codes |

Review, Quick Classify, merchant history, duplicate detection and commit work as
before. Rows written before the upgrade stay readable in the database until you
run the conversion script below. The app reads both forms, so it keeps working
while the conversion runs.

**The limit of this protection.** Whoever runs the server also holds
`ENCRYPTION_SECRET`. Encryption at rest protects against someone who gets the
database, a backup or the logs. It does not hide data from the host.

---

## Before you start

- [ ] **Back up the database** (`pg_dump`). Two things cannot be undone without
      it: the deletion of finished import rows, which starts as soon as the new
      backend runs, and a conversion under a key you later lose.
- [ ] **Automatic deploys.** If your host deploys on every push (Railway can),
      set the switch in the Railway steps below **before** the new version is
      merged or released.
- [ ] **No key rotation in progress.** Finish it first. The next rotation refuses
      to start until the conversion is complete.

---

## Upgrade on Docker Compose

Only one version runs at a time, so you do not need the switch.

```bash
# 1. Stop the services that use the review tables
docker compose stop api backend

# 2. Back up
docker compose exec -T postgres pg_dump -U bliss bliss > bliss-before-upgrade.sql

# 3. Start the API first. It applies the database migration.
docker compose up -d --build api
docker compose logs -f api        # wait until it is ready

# 4. Then the backend and the web app
docker compose up -d --build backend web

# 5. Preview the conversion, then run it
docker compose exec api node apps/api/scripts/encrypt-review-data.mjs --dry-run
docker compose exec api node apps/api/scripts/encrypt-review-data.mjs
```

If you start everything at once, imports can fail for a few seconds until the
API has added the new column. The cleanup job retries by itself.

## Upgrade on Railway, or anywhere versions can overlap

An old backend that picks up an encrypted row would save the encrypted text as
the description of a transaction, and that damage is permanent. The switch
`REVIEW_ENCRYPTION_WRITES=off` keeps new rows readable until every old instance
is gone.

1. Back up the database. Set `REVIEW_ENCRYPTION_WRITES=off` on the API and on
   **every** backend service (web and worker).
2. Deploy the API first, because it applies the migration. Then deploy the backend.
3. Check that no old instance is still running (`GET /api/runtime`, or the
   Deployments tab).
4. Remove the variable and restart the services. An overlap is safe now: every
   instance reads both forms.
5. Preview the conversion, then run it:

```bash
railway ssh --service api --environment <env> -- node apps/api/scripts/encrypt-review-data.mjs --dry-run
railway ssh --service api --environment <env> -- node apps/api/scripts/encrypt-review-data.mjs
```

Both services print a warning at startup while the switch is `off`.

---

## The conversion script

`apps/api/scripts/encrypt-review-data.mjs` prints readable and encrypted values
per field, converts 500 rows at a time and ends with `Readable values left: N`.
You are done when it says **0**.

- `--dry-run` only counts.
- It is safe next to a running app: a value that changed since it was read is
  left alone.
- It is safe to stop and run again. A second run changes nothing.
- A value that fails is reported by row id and field, never by its text, and
  stays as it was. The script then exits with an error code.

For scale: 41,600 values took under 2 seconds on a 4-core machine with a local
database.

---

## What the old copies still hold

- **Old backups** contain readable descriptions. Delete them when you no longer
  need them, or keep them as protected as the live database.
- **Old logs** contain readable descriptions, and Bliss cannot remove them:
  it only writes to the console, so your host decides how long they are kept.
  Check the retention of your logging service and of any copy (log drains,
  exported files). Delete the old logs or let them expire.
- **Postgres** keeps the old version of an updated row until a vacuum reuses the
  space. Autovacuum does this over time. To do it at once, run
  `VACUUM FULL "PlaidTransaction", "StagedImportRow";` in a quiet moment: it
  locks both tables while it runs. Write-ahead log archives keep old values for
  as long as you retain them.

## Not covered

- Amounts, dates, currencies, tickers and categories are not encrypted.
- A manually tracked investment without a ticker is named after its transaction
  description, and that name is stored readable (`PortfolioItem.symbol`). Logs
  show only its category.
- Imports still in review, or that ended in an error, do not expire. Their rows
  are encrypted.
- If you turn on Sentry, its events still carry raw error messages. Failed jobs
  keep their error message in Redis for a limited time (24 hours for imports).
- Merchant history and similar-transaction search send the description in the
  request address. A proxy or host that keeps request logs may store it.

---

## Reading the logs after the upgrade

An unknown error no longer prints its message, because database and provider
errors quote the data they were given. A line shows the error name, code, HTTP
status and the source file and line instead:

```
LLM classification failed (tenant cmx…): Error status=400 at …/geminiAdapter.js:122:20
```

Messages written by Bliss itself are still printed.

---

## Rolling back

The old version cannot read encrypted review text. Before you go back to it:

1. Set `REVIEW_ENCRYPTION_WRITES=off` on the API and every backend service and
   restart them. On Docker Compose, put it in `.env` and run
   `docker compose up -d api backend`.
2. Convert back: `node apps/api/scripts/encrypt-review-data.mjs --decrypt`, in
   the same place as the conversion. It must end with `Encrypted values left: 0`.
3. Deploy the old version. The new column can stay.

Or restore the backup from before the upgrade. Either way, rows of finished
imports that were already deleted come back only from the backup. Nothing in
Bliss needs them.
