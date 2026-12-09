# RunnerMKT API

The server behind RunnerMKT, a multivendor marketplace for sports apparel and equipment.
It will be used by three apps: the **store** (customers), the **vendor** app (sellers) and the **admin** console (staff).

This is Part 1: the foundation. It includes accounts, sign-in, email confirmation, password reset, email sending, an audit log and system settings.

## What you need

- Node.js 20 or newer
- A PostgreSQL database (local, or hosted such as Neon, Supabase or Render)
- Optional: a [Resend](https://resend.com) account to send real emails. Without it, emails are skipped and a note is printed in the console.

## Set up (works in Windows PowerShell, macOS and Linux)

```powershell
cd server
npm install
copy .env.example .env        # macOS/Linux: cp .env.example .env
```

Open `.env` and fill in `DATABASE_URL` and `JWT_SECRET` (any long random text). Then:

```powershell
npm run migrate               # creates / updates the database tables
npm run create-owner -- you@company.com "Your Name"
npm run dev                   # starts the API on http://localhost:4100
```

`create-owner` asks for a password on screen (at least 10 characters, nothing is shown while you type).
Running it again for the same email resets that owner's password.

Check it works by opening http://localhost:4100/api/health. You should see `{"service":"runnermkt-api","status":"ok"}`.

## Running the tests

The tests wipe the database they use, so point them at an **empty throwaway database**, never your real one:

```powershell
$env:TEST_DATABASE_URL = "postgres://user:password@localhost:5432/runnermkt_test"
npm test
```

(macOS/Linux: `TEST_DATABASE_URL=postgres://... npm test`)

## Accounts

| Type | Used by | Signs in at | Session lasts |
| --- | --- | --- | --- |
| `customer` | shoppers | the store | 30 days |
| `vendor` | sellers | the vendor app | 7 days |
| `admin` | staff | the admin console | 8 hours |
| `owner` | super admin | the admin console | 4 hours |

Each app sends its own `audience` (`customer`, `vendor` or `staff`) when signing in, so a customer can never sign in to the admin console.

## API (Part 1)

| Method and path | What it does |
| --- | --- |
| `GET /api/health` | Is the API up? |
| `POST /api/auth/login` | `{ email, password, audience }` returns `{ token, user }`. Limited to 10 attempts per email per 15 minutes. |
| `GET /api/auth/me` | The signed-in account. |
| `POST /api/auth/password` | Change password. Signs out other devices. |
| `POST /api/auth/sign-out-everywhere` | Ends every session for this account. |
| `POST /api/auth/email/verify` | `{ token }` from the confirmation email. |
| `POST /api/auth/email/resend` | Sends a new confirmation email (once a minute). |
| `POST /api/auth/password/forgot` | `{ email, audience }`. Always answers the same, so it can't be used to find out who has an account. |
| `POST /api/auth/password/reset` | `{ token, newPassword }`. Also confirms the email. |

Send the token as `Authorization: Bearer <token>`.

## Environment variables

See `.env.example`. The important ones:

- `DATABASE_URL`, `JWT_SECRET` (required)
- `CORS_ORIGIN`: every app address that calls the API, separated by commas
- `STORE_URL`, `VENDOR_URL`, `ADMIN_URL`: used for the links in emails
- `RESEND_API_KEY`, `MAIL_FROM`: email sending
- `ADMIN_NOTIFY_EMAIL`: who receives admin notices (empty = every active admin)
- `DATABASE_SSL`: `true` or `false` to force SSL on or off. By default SSL is used when `NODE_ENV=production`.

## How it is organised

```
migrations/        numbered .sql files, applied in order by `npm run migrate`
scripts/           migrate.js, create-owner.js
src/app.js         the Express app
src/shared/        database access, auth middleware, mail, audit log, settings
src/modules/       one folder per feature (auth so far)
tests/             automated tests
```
