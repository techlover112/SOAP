# Handoff: SOAP server web GUI and full eShop services

This file lets another assistant (or person) continue the work without the original session. Read it top to bottom, then `docs/handoff/implementation-brief.md` (conventions and contracts) before writing code.

- Repository: `techlover112/SOAP` (fork of PretendoNetwork/SOAP)
- Working branch: **`claude/gifted-meitner-4i6axo`** (everything merged and tested lives here)
- Run: `npm ci`, then `npm test` (Node 22.13+ / 24; uses the built-in `node:sqlite`) and `npm run lint`
- State: 146 tests pass, lint clean, branch pushed.

---

## 1. What the user asked for (in order)

1. A **web GUI** for the SOAP server managing:
   - the title database and the raw CDN
   - **CAS data** (new feature)
   - **all** NUS, IAS and ECS features
   - known tickets (purchase records)

   Research first and list the changes before applying them (done; the list was approved).
2. Decisions from the user:
   - any database (SQLite via `node:sqlite` was chosen)
   - **port 80** for everything, since it runs in Docker and users map ports
   - **implement every method**
   - Wii U methods may differ greatly from the Open Shop Channel (Wii) ones
3. A **downloader from Nintendo's CDN** like NUSspli / WiiUDownloader, putting files on the server ready for consoles ("skip if it triggers safety flags"; see the hard rules in section 7).
4. A custom **IDBE** (icon data) server, using the kinnay wiki.
5. **Custom domains** for every `*.example.com` service hostname.
6. Push to GitHub (access was fixed by the user).
7. IDBE files must download from **Nintendo's original servers** (still up), plus a **graphical IDBE editor**.
8. **Pushmore** (Wii U automatic title delivery) from the user's spec, now `docs/handoff/pushmore-spec.md`. Make lists easy to create in the web UI and always show **list ID and revision**. Manage **many lists across many countries**.
9. Screenshots of the planned UI (done once; repeat when all pages exist).
10. Tickets must not be verified too closely: the server does **no signature verification**, it only parses structure and serves uploaded bytes as-is (see section 7).
11. eShop **remaining balance down to 1 cent** (done).
12. **Japan needs integers**: JPY/KRW/TWD amounts are always whole numbers on the wire (done, tested).
13. Push every bit of progress (WIP branches exist; see section 4).

## 2. Architecture (read the brief for the full contracts)

| Path | Role |
| --- | --- |
| `src/app.js` | Builds `app = { config, logger, db, settings, titles, services, auth, express }`, mounts the SOAP, CDN, IDBE and Pushmore routers and the web UI, plus `/healthz` |
| `src/config.js` | Defaults, then `src/config.json`, then env (`SOAP_PORT`, `SOAP_TITLES_DIR`, `SOAP_DATA_DIR`, `SOAP_ADMIN_*`, `SOAP_WEBUI_*`, `SOAP_TRUST_PROXY`) |
| `src/database/` | `node:sqlite` wrapper (`db.all/get/run/transaction`), migrations auto-run from `migrations/NNN-area.js`, `settings.js` (`define()` + `app.settings.get/set`) |
| `src/lib/platforms.js` | Wii U (`wup`) / 3DS (`ctr`) definitions, host kinds (ecs, ias, cas, nus, ccs, ccsCdn, nusCdn, idbe; Wii U also pushmore and pushmo), title ID and DeviceId helpers |
| `src/lib/binary.js` | Ticket / TMD / certificate-chain parsers |
| `src/lib/title-store.js` | `titles/<platform>/<title\|patch\|aoc\|demo\|system>/<TITLEID>/`; safe path resolution; CDN file mapping |
| `src/lib/upstream.js` | Outbound HTTP(S) to Nintendo: trusts Nintendo's public roots (`src/lib/nintendo-ca.js`), honours HTTPS_PROXY/NO_PROXY, optional operator client cert (`upstream.clientCertFile`, a file in the data dir, never in the repo) |
| `src/soap/` | Envelope parsing (namespace-stripped, 64-bit values kept as strings), dispatcher `endpoint.js` (common header, standby flag, request log with redaction, admin overrides), handlers in `soap/handlers/<svc>.js` (auto-loaded) |
| `src/cdn/` | `/ccs/download/<TID>/<file>` (tmd, tmd.<v>, cetk, `<id>`, `<id>`.app, `<id>`.h3) |
| `src/idbe/`, `src/pushmore/` | Console-facing IDBE and Pushmore routes |
| `src/services/*.js` | Domain services, auto-loaded as `app.services.<name>`: devices, tickets, purchases, countries, domains, ecs, cas, idbe, pushmore (todo: titleDb, nus, downloader) |
| `src/webui/` | Admin UI at `/admin/`. Login (scrypt), sessions, CSRF, CSP. API modules in `webui/api/*.js` (auto-loaded); front-end ES modules in `webui/public/` (`lib.js` toolkit, `pages/*.js` auto-listed) |
| `test/` | `node:test`; `test/helpers.js` (`startTestApp`, `t.soap`, `t.cdn`, `t.admin`, `makeTicket`, `makeTmd`) |
| `Dockerfile`, `docker-compose.example.yml` | Port 80, volumes `/home/node/app/titles` and `/home/node/app/data`, health check |

## 3. Status

Every requested area is implemented and merged on `claude/gifted-meitner-4i6axo` (also merged to `master` via PR #1, plus later fixes):
- **Core:** foundation, devices, the ticket library and known tickets (purchase records), and custom domains with their page.
- **Services:** ECS (19 methods), IAS (14 + MoveAccount), CAS (13 + GetCountryAttributes), NUS (3) and Pushmore.
- **Content:** IDBE with its editor and Nintendo mirror, titles and the raw CDN, and the CDN downloader.
- **Admin:** dashboard, request log, response overrides, settings and the admin CLI.

`npm test` passes (146 tests); lint is clean.

Verified on 17 Dec 2026 (independent read-only review of every area, plus browser checks of every page). Fixed after that review:
- The admin UI answers on every hostname again unless `SOAP_WEBUI_HOSTNAMES` is set. It had returned 404 on IP/localhost.
- Title folders symlinked to another disk are served, listed, scanned and downloadable again. They had returned 400.
- Domain matching order: exact configured hostname, then Nintendo prefixes, then the most specific wildcard. A broad Wii U wildcard had captured 3DS hosts.
- Test helpers send real `Host` headers. Node's fetch had silently dropped them, so hostname routing went untested.
- Combined ticket files (NUSspli / Wii U ticket store: many tickets back to back) import via `POST /tickets/import`, the Ticket library page (files or a whole folder) and the downloader's NUSspli section.
- A `.zip` full of ticket files imports through the same endpoint (detected by its signature): `src/lib/zip.js` is a small dependency-free reader (stored + deflate, size-capped, no ZIP64/encryption) and `importTicketArchive` in `src/services/tickets.js` imports every `.tik` / `.cetk` / `cetk` entry. Tests: `test/tickets-zip.test.js`.

Stale remote branches that can be deleted: every `claude/gifted-meitner-4i6axo-wip-*`.

## 4. Known minor issues (from the verification, not fixed yet)

- **NUS:**
  - Rows stored for "all variants" also reach other variants (New 3DS-only titles to Old 3DS, Wii U titles to vWii); the system-folder import guards against this, manual and CSV adds do not.
  - `nus.standbyMode` is shown but has no effect (NUS responses have no ServiceStandbyMode).
  - A large unauthenticated `GetSystemCommonETicket` request can block for seconds.
  - CSV import silently drops a first line whose title ID has a typo.
  - Thin tests (element order, Certs and error paths are not asserted).
- **Downloader:**
  - `deleteFiles` can remove another active job's `.part` file.
  - Cancelling during the icon or title-database step ends as "done".
  - A failed job leaves an empty title folder.
  - Non-integer `limit`/`offset` answers 500.
  - Tests do not exercise the Range resume path, restart recovery or `ccs-https`.
- **Settings:**
  - Multi-line string settings use a one-line input (PEM text loses its line breaks).
  - Number settings accept blank, fractional or non-numeric values.
  - The generic settings endpoint skips per-key validation done elsewhere.
- **Overrides:**
  - The XML check accepts undefined entities and unbound prefixes.
  - The append-mode preview copies the whole database (`VACUUM INTO`).
- **Request log:** redaction misses `ECardNumber` / `ECardCode`.
- **Domains:**
  - Ports over 65535 are accepted.
  - `PUT /domains/hosts` with an empty body clears every hostname.
  - "Copy" needs a secure context (HTTPS or localhost).
- **Titles/CDN:**
  - The skeleton-folder delete guard checks the typed path, not the real path, so an alias symlink defeats it.
  - Broken symlinks cannot be deleted from the file manager.
  - Aborted uploads can leave newly created parent folders behind.

## 5. Still to do

1. Fix the minor issues above, with a test for each.
2. Console trials for Pushmore (spec section 6) and real-console checks of the inferred SOAP formats (marked `// Format inferred:` in the code; admins can patch any response with SOAP overrides).
3. Tagaya (Wii U title version list) is not implemented and was not requested.

## 6. Verified facts (do not re-research)

- **Envelope** (cleaninty = real 3DS client; Cemu = real Wii U client):
  - SOAPAction `urn:<svc>.wsapi.broadon.com/<Method>`.
  - Response element `<MethodResponse xmlns="urn:<svc>.wsapi.broadon.com">` with unprefixed children and no whitespace inside containers.
  - Header order: Version, DeviceId, MessageId, TimeStamp (ms), ErrorCode, [ErrorMessage], ServiceStandbyMode. ServiceStandbyMode is required on ECS and absent on NUS.
  - NUS uses Version 1.0 and the header elements `RegionId` / `CountryCode`.
- **Tokens:** IAS returns a bare 21-char token. Consoles send `ST-<token>` or `WT-<md5 hex of token>` (Wii U ECS uses WT). Accept both.
- **Errors:**
  - 901 "IAS - Device Id is not registered", with AccountStatus U
  - 902 account / 903 invalid device token (the console re-runs registration)
  - 954 invalid challenge (Wii U)
  - 434 virtual (NNID) account link
  - AccountStatus values: U, R, T (transferred), P (pending transfer)
- **TIV:** `<ticketId>.<version>`, both decimal. Ticket ID = u64 at ticket+0x1D0 (RSA-2048 signature), console ID at 0x1D8, title ID at 0x1DC, account at 0x21C.
- **Personal tickets** are encrypted to the console (ECDH with its device key), so they only work on that console. The server serves them only to the console whose console ID matches, unless `ecs.serveOtherDevicesTickets` is on.
- **IDBE (live, 14 Dec 2026):**
  - `https://idbe-wup.cdn.nintendo.net/icondata/<id>/<TID>[-<ver>].idbe` and `idbe-ctr`.
  - Server certificate from **Nintendo Class 2 CA - G3** (not a public CA); **no client certificate needed**.
  - A missing title answers 403 S3 `AccessDenied`.
  - Wii U files are 2 + 0x12080 bytes, 3DS files 2 + 0x36D0.
  - AES-128-CBC with the wiki keys; the SHA-256 checks out; TGA 128x128 BGRA with a TGA 2.0 footer.
- **CDN (live):**
  - `https://ccs.wup.shop.nintendo.net` (Nintendo CA - G3) **requires the Wii U common client certificate** (mTLS). With it, real TMDs download.
  - `*.cdn.*` hosts are plain HTTP only.
- **Money:**
  - Stored in the smallest unit.
  - Wire format `ecs.amountFormat`: `decimal` (default; 0.01, 25.00) or `integer` (shopdeck-style).
  - Zero-decimal currencies (JPY, KRW, TWD, CLP) are always whole numbers.
- **Purchase records:** personal ticket = one record; common ticket = one record per device and title, using the ID inside the file. Ticket IDs are not unique across titles, so look files up with `ticketForRecord`, never by ID alone. Ticket files are never edited to match a record. `ecs.sequentialTicketIds` (on by default) gives every new record a unique incrementing TIV (the `numbered` column), serving its linked file unchanged whatever ID is inside it; `ticketForRecord`/`findForTicket`/`conflictFor` key numbered records on the file, not the ID. Requested by the owner.
- **Pushmore types and ECS trace:** `docs/handoff/pushmore-ecs-handoff.md`; the definitions live in `src/lib/pushmore-types.js`.
- **Pushmore:** see `docs/handoff/pushmore-spec.md`. The implementation follows it byte for byte (big-endian 24-byte record, 0xFFFFFFFF sentinel, decimal title IDs via BigInt, immutable published revisions).

## 7. Hard rules and decisions (keep them)

- **Tickets:**
  - The server never generates, forges, re-signs, personalizes or modifies tickets, and never uses title keys or title-key databases.
  - It only serves ticket files the operator uploaded, exactly as uploaded.
  - It does not verify ticket signatures (parsing only), so tickets the operator supplies are accepted as long as they are structurally tickets.
- **Downloader scope:** TMD, encrypted contents, `.h3` and the `cetk` Nintendo publishes. No title-key lookups and no ticket creation.
- **TLS verification always stays on.** Nintendo's public roots are bundled. There is no "insecure" option.
- **Never commit private keys or client certificates.** The user supplied Wii U client certificates; they must stay outside the repo (operator setting `upstream.clientCertFile` points at a file in the data folder).
- Every console-facing URL comes from the domains service. Everything is served on one port (80).

## 8. Process notes

- Commit trailer used on every commit:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01SC8qyxoT4rCp6qqMKwgKkU
  ```
- Work was split into areas, each in its own git worktree under `.claude/worktrees/` (excluded locally via `.git/info/exclude`), then squash-merged.
- Never `git add -A` inside a worktree: it contains a `node_modules` symlink that `.gitignore` does not exclude.
- Usage limits interrupted agents several times. Commit WIP often.
