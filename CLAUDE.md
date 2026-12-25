# StitchFlow backend: project knowledge

Claude Code loads this file at the start of every session, on any account or
machine. It holds what the code and git history do not say: decisions, how the
user wants work done, traps, and what is open. The domain and the contract are
in the documents under "Where to look".

**Last checked against the code: 25 December 2026, commit `4241ad6`.**

## Keeping this file true

**First session on a new account or machine** (local memory is empty, or says
something different from this file):

1. Run `git log --oneline <last checked commit>..HEAD`. If anything is listed,
   read those changes and correct this file first.
2. Read `docs/HANDOVER.md`.
3. Bring local memory in line: save "How the user works" below as feedback
   memories, plus one project memory pointing here. Fix or delete memories that
   disagree with this file. Do not copy the rest: this file is the one source.
4. Check that the files git does not carry exist (next section). Say which are
   missing. Never print their contents.
5. Tell the user in a few lines what was updated and what is missing.

**In every session:** when a decision, the contract version, a migration, the
hosting, an open item or a user preference changes, update this file in the same
turn, along with the "last checked" line. Also update `docs/HANDOVER.md` for
domain or status changes, `docs/API.md` for the contract, and
`RUNBOOK.local.md` for setup values. Remove what is no longer true instead of
adding to it, and keep this file under 200 lines. No passwords, keys,
connection strings or customer data here: it is committed.

## Files git does not carry

A new clone lacks these. Copy them by hand from the old machine.

| File | Holds |
| --- | --- |
| `.env` | Development settings and secrets. `.env.example` lists the names. |
| `.env.mumbai` | The old Mumbai database's settings, kept as a way back |
| `certs/supabase-ca.crt` | Supabase's CA certificate. The API refuses to start without it when `DATABASE_SSL=verify`. |
| `RUNBOOK.local.md` | Day-to-day commands with this setup's real values. **Read it before any server work.** |
| `~/.ssh/stitchflow-ec2.pem` | SSH key for the server |
| `~/keys/stitchflow-release.jks` | Signs the Android app. Losing it means no updates to installed apps. |

## How the user works

- **The user commits and pushes, in every repo.** Never run `git commit` or
  `git push`, and do not offer to. Leave changes in the working tree and say
  which files are ready. A deploy needs the code on GitHub `main`: ask them to
  push, then continue.
- **Agents run on Sonnet** unless told otherwise (larger models used up the
  usage limit in October 2026). Finish from recorded results rather than
  re-running a workflow.
- **Few dependencies.** Ask before adding one; TOTP was built without any.
- **Secrets go into `.env` by the user's hand**, never into chat.
- The user changes AWS and Supabase console settings. Give exact click paths.
- Production is touched only after a clear go-ahead: take a backup, do a dry
  run, then check the result.

## The three repos

Siblings in `/Users/jalpa/Kaushik/`:

| Repo | Is | Gets the contract by |
| --- | --- | --- |
| `FT-Backend` (this) | API, schema, contract. **Source of truth** for all three. | |
| `Flutter` | Manager app (`apps/stitchflow`) and `packages/sf_core` | Hand-written mirror in `packages/sf_core/lib/src/api/` |
| `StitchFlow-Web` | Admin panel for our own staff | Tarball in `vendor/` |

`docs/HANDOVER.md` §2 has the steps for a change that reaches the clients.
`Flutter/docs/handover/` is an old archive: do not update it. `Android`,
`pbx-*` and `the-project` in the same folder are unrelated.

## Decisions that override defaults

- **Node.js + TypeScript + Fastify in a container**, not the Lambda + Python
  that the `project-dev-standards` skill names. The owner chose this.
- **Vue 3 for the panel**, not React. Also the owner's choice.
- **No build step:** Node 24 runs the TypeScript directly.
- **Tests use in-process PGlite**, called directly. Not `pglite-socket`: it loses
  sync after a database error.
- **Online-only.** The server issues ids; there is no offline sync.
- **Record ids are lower-case UUID v7** since contract 2.0.0 (19 November 2026).
  Made by our own `fn_uuid_v7()`, because production runs Postgres 17, which has
  no built-in one. Numeric or upper-case ids get a 400. File, session and batch
  ids are random v4, and file ids are accepted in either case.
- **Pay follows attendance (hajari), not stitches.** Stitches earn a bonus only.
- **Supervisors and workers never see pay**, the bonus included: since `d01612f`
  the API sends it as null without `payroll.view`, and the app hides it. This file
  used to say the bonus stays visible to them for now: ask the user which they want.
- **Five fixed roles.** No custom roles until real users ask.
- **A unit cannot add another unit's login** (25 December 2026; HANDOVER §3).
- **Rejected, do not propose again:** Fastify `response` schemas (they fail on
  money's `multipleOf`), ETag/304.

## Traps

- **A major contract bump must also change `api/package.json`'s
  `@stitchflow/contract` range.** Otherwise `npm ci` looks for it on the public
  registry and both the Docker build and CI fail, while a linked local
  `node_modules` hides it (November 2026, fixed in `ba7bd5d`). Try a clean
  `npm ci` after a bump.
- **`deploy.sh` migrates while the old API is still serving.** For a migration
  the old code cannot live with, build first, then stop the API, migrate and start.
- **Development and production share one Supabase database.** `npm run dev`,
  `npm run migrate` and `create-platform-admin` on the Mac act on live data. Use
  `npm run serve:test -w api` for experiments.
- **SSH timing out means the user's IP changed.** They update the SSH rule in
  security group `launch-wizard-2`.
- **The API address is compiled into the app.** If the server moves, move the
  DNS record and keep the name.
- **The server has its own `JWT_SECRET`.** Copying the Mac's `.env` over it makes
  running apps and panels fail with 401 until they are restarted. It does not end
  sessions: for that, revoke them in `auth_sessions`.
- **An applied migration is never edited.** Add a new numbered file. Files in
  `db/views/` are re-applied on every deploy.
- Pay rules exist twice, in `api/src/domain/` and in `sf_core`. Change both, with
  their tests.

## Checking work

`npm test` runs every test, but not the typecheck, in about two minutes. The parts are
independent, so run them side by side: `npm run check -w db/check`,
`npm test -w contract`, `npm test -w api`, `npm run typecheck`. None needs a
database or network.

On 25 December 2026 all passed: 107 schema rules, 63 UUID conversion checks, 19
contract tests, 360 API tests. Contract 2.0.0 has 105 routes; migrations go up
to `0010`.

## Where things stand

- **API: live** at `https://stitchflowapi.bytewrench.tools` on contract 2.0.0. One
  EC2 server in Sydney; the database and photos are in Supabase, also Sydney
  since 10 October 2026. The server answers in about 20 ms, but the trip from
  India adds about 0.4 s to each request.
- **Panel: live** on Cloudflare Workers, passing `/v1` on to the API. Its handling of
  required two-factor is committed (`fa4db7b`, on `dev`, not yet on `main`).
- **App:** build 1.0.0+3 is the first that works with UUID ids. Older builds stopped
  working on 19 November 2026.
- **Performance and security audit** (`docs/PERF-SECURITY-AUDIT-2026-10-08.md`):
  Phase 1 (§2) and the security fixes (§6.1, §6.2, §6.4) are in `d01612f` and live.
  The speed part of §6.2 and the retry part of §6.4 are not done.

## Open

**Before real customers**

- **Security fixes of 25 December 2026** (login takeovers, uploads, guess limits) are
  written and tested, not deployed. All: `../Flutter/RELEASE-READINESS.md` §2.
- A separate production database with point-in-time recovery and a tested restore.
- **App: build 1.0.0+3 can add a new user to the wrong unit.** Its password check
  signs in again, which moves someone with several units to the first one. Fixed in
  build 1.0.0+4 (25 December 2026), so far only on the user's phone: share its APKs.
- Temporary passwords stay readable in `idempotency_keys.response` for up to two
  days (`router.ts` stores the whole answer).
- Panel requests probably reach the API with Cloudflare's address: the Caddyfile has
  no `trusted_proxies`. That skews per-IP sign-in limits and audit IPs. Not checked live.
- The app cannot switch off or remove a login; only the panel can.
- Two-factor for console staff is required by default in production
  (`REQUIRE_PLATFORM_TOTP`). Confirm the server's `.env` does not turn it off: any
  value but `true`, even an empty one, does.
- The AWS Free plan ends about six months after the October 2026 sign-up, so
  around April 2027, or when the credits run out. Upgrade first or the account closes.
- Delete `/Users/jalpa/Kaushik/stitchflow-backups/2026-11-19-before-uuid-ids` once
  the user agrees. It holds password hashes and personal data.

**Next in the audit** (check the code first)

- Move the server and database to Mumbai: the biggest remaining speed gain. Needs a
  paid AWS plan.
- Phase 2 (§3): slip save in two statements, no re-reads after writes, the four
  indexes, and in the app a photo cache and the server's payroll preview.
- Photos (§6.3): thumbnails, background upload, clean-up of orphaned files, smaller
  decoding of machine and staff photos.
- Sign-in in fewer round trips (§6.2); request retries and "Try again" in the app (§6.4).
- Live updates (§3): a cap per member, and closing streams on logout, password
  change and console actions. Panel (§3): fewer reloads, a delay on audit filters.
- Raw Postgres error text still reaches clients (§5, `api/src/http/errors.ts`).
- The additive contract batch: photo URLs in lists, `actorName` and `propertyName`
  on audit entries, `machineId` on `/v1/production/entries`, `year` on
  `/v1/advances`, `me` in `LoginResult`. The report calls it "1.5.0", but 1.5.0
  shipped as something else, so it needs a new number.

**Features not built:** HANDOVER §7, plus switching unit after sign-in (`/v1/me`
does not list a login's units) and a screen for editing one member's modules.

## Where to look

| For | Read |
| --- | --- |
| Domain, roles, status, open decisions | `docs/HANDOVER.md` |
| Setup and code layout | `README.md` |
| Endpoints and permissions | `docs/API.md`, `contract/spec/`, `db/migrations/0003_access_catalog.sql` |
| Server setup and repair | `docs/DEPLOY-EC2.md`, `RUNBOOK.local.md` |
| Go-live gaps in the app and panel | `../Flutter/RELEASE-READINESS.md`, `../StitchFlow-Web/HANDOVER.md` |
