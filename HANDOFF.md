# Handoff: SOAP server web GUI and full eShop services

This file lets another assistant (or person) continue the work without the original session. Read it top to bottom, then `docs/handoff/implementation-brief.md` (conventions and contracts) before writing code.

- Repository: `techlover112/SOAP` (fork of PretendoNetwork/SOAP)
- Working branch: **`claude/gifted-meitner-4i6axo`** (everything merged and tested lives here)
- Run: `npm ci`, then `npm test` (Node 22.13+ / 24; uses the built-in `node:sqlite`) and `npm run lint`
- State at handoff: 123 tests pass, lint clean, branch pushed.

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

## 3. Status per area

| Area | State | Where |
| --- | --- | --- |
| Foundation (DB, SOAP core, CDN, web UI shell, auth) | Merged | main |
| Devices, ticket library, purchase-record services | Merged | main |
| Custom domains (service and routing) | Merged | main; the **Domains page** is not built yet |
| Upstream helper + Nintendo CAs | Merged, verified live | main |
| ECS (19 methods), eCards, balances, taxes, ECS page | Merged | main |
| IAS (14 methods + MoveAccount), devices API and page | Merged | main |
| Ticket library + Known tickets (purchase records) admin | Merged | main |
| IDBE server, Nintendo mirror, graphical editor | Merged, verified live | main |
| Pushmore (routes, lists, revisions, countries, consoles, trials, page) | Merged | main |
| CAS (13 methods + GetCountryAttributes) and CAS page | Merged | main |
| One-cent balances, JPY integers | Merged, tested | main |
| **NUS** (3 methods, update lists, title hash, page) | In progress | WIP branch `claude/gifted-meitner-4i6axo-wip-wf_41b414ca-fb8-3` (migration + service + handler + admin API) |
| **Titles + Raw CDN** admin (title DB service, file manager, pages) | In progress (API done, pages unreviewed) | WIP branch `claude/gifted-meitner-4i6axo-wip-wf_6e520a2e-388-1` (based on an older main: rebase onto main, then squash) |
| **CDN downloader** | In progress (service + migration) | WIP branch `claude/gifted-meitner-4i6axo-wip-wf_28cf2bad-219-4` |
| **Dashboard, request log, response overrides, settings + admin CLI** (`src/cli/admin.js`; `npm run admin` already points at it) | Not started | spec in `docs/handoff/remaining-area-specs.md` (admin-misc) |
| **Domains page** | Not started | spec in `docs/handoff/remaining-area-specs.md` (domains) |
| **Reviews** | Not done for any area | see section 5 |

Stale WIP branches (already merged, can be deleted; this session was not allowed to delete remote branches): `…-wip-wf_ff09f3a8-c4b-1` (Pushmore), `…-wip-wf_7e853caf-441-3` (CAS).

## 4. How to finish

1. For each in-progress area:
   - check out its WIP branch
   - `git rebase claude/gifted-meitner-4i6axo` (the areas add their own files, so conflicts are unlikely)
   - complete it against `docs/handoff/remaining-area-specs.md`
   - run `node --test test/<area>.test.js` and `npx eslint <files>`
   - squash-merge into the working branch and run `npm test`
2. Build the two areas that were not started (admin-misc, domains) from the same specs.
3. The downloader spec has an UPDATE paragraph: use `src/lib/upstream.js`. Add `downloader.source`:
   - `cdn` (default): plain-HTTP `ccs.cdn.*` / `nus.cdn.*`, no certificate
   - `ccs-https`: `https://ccs.wup.shop.nintendo.net/ccs/download` with the operator's console client certificate
   For icons, call `app.services.idbe.mirror()`.
4. Rules for every area:
   - Every money amount uses the ECS helpers (`app.services.ecs.formatAmount/parseAmount`) on the wire, and `parseMoney`/`moneyInput`/`fmt.money` from `src/webui/public/lib.js` in the UI.
   - JPY/KRW/TWD never have decimals.
   - Every console-facing URL comes from `app.services.domains`.
5. Then do section 5 (reviews), refresh the README (`README.md` already describes most features; add NUS, Pushmore, CAS, downloader and domain pages as they land), take new screenshots (see 5.3), and push.

## 5. Review and verification still to do

1. **Adversarial review per area**, focused on:
   - protocol fidelity against `docs/handoff/research/*.md`
   - security: path traversal, SQL injection, XSS (no `innerHTML` with data), CSRF, upload memory limits, secrets in logs
   - front-end imports that exist in `lib.js`
   - tests for every fix

   Suggested batches: ECS + CAS; IAS/devices + NUS; Pushmore + domains (byte-level spec check: 24-byte record, XML attribute order, decimal 64-bit title IDs via BigInt); IDBE + downloader + upstream; tickets/purchases + titles/CDN + admin-misc.
2. Known follow-ups:
   - `src/webui/public/pages/devices.js` `loadPurchases()` should use `row.ticket_present` instead of `row.ticket_ref` for the "Ticket file" column.
   - Many SOAP formats are inferred and marked `// Format inferred:` in the code. Admins can patch any response at runtime with SOAP overrides once the overrides page exists (the table and dispatcher support already exist).
   - Tagaya (Wii U title version list) is not implemented and was not requested.
3. Screenshots: seed demo data (synthetic tickets/TMDs only) and capture every page with Playwright at deviceScaleFactor 2. The script used last time seeded devices, tickets, purchases, eCards and SOAP traffic, then logged in as admin and visited each `#/<page>`.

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
