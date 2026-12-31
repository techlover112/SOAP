# Implementation brief: SOAP server web GUI + full NUS/IAS/ECS/CAS

Repository: `/home/user/SOAP` (Node.js 22+/24, Express 4, CommonJS on the server, ES modules in the browser).
This is a replacement for Nintendo's BroadOn SOAP services and CDN for the Wii U (`wup`) and 3DS (`ctr`), plus a
web admin UI. The foundation is already written and committed. **Read these files before writing code**
(they define every contract you must follow):

- `src/app.js`: builds `app = { config, logger, db, settings, titles, services, auth, express }`
- `src/database/index.js`: `db.all/get/run/exec/transaction(fn)` (named params are bare keys: `db.get('... WHERE id = :id', { id })`; positional `?` with arrays). `transaction(fn)` is synchronous.
- `src/database/migrations/001-core.js`: core tables (settings, admin_users, admin_sessions, soap_log, soap_overrides, titles, devices, tickets, purchases, unknown_ticket_requests, cdn_stats). Read the column comments.
- `src/database/settings.js`: `settingsModule.define(key, { group, default, description, type, options })` at module load; `app.settings.get(key)` / `set(key, value)` / `list()`.
- `src/lib/platforms.js`: platform definitions, title ID helpers, DeviceId helpers, host matching.
- `src/lib/binary.js`: `parseTicket`, `extractTicket`, `parseTmd`, `parseCertificates`, `ticketCertificates`.
- `src/lib/title-store.js`: `app.titles` (the raw CDN directory): `resolve(relPath)` (safe, refuses traversal/symlink escape; throws PathError with `.status`), `relative()`, `findTitleDir`, `ensureTitleDir`, `findTitleFile`, `resolveCdnFile`, `readTmd`, `verifyTitle`, `listTitleDirs`.
- `src/services/*.js`: auto-loaded into `app.services.<camelCaseFileName>`: `devices`, `tickets`, `purchases`, `countries` exist. Read them; reuse them, do not duplicate their logic.
- `src/soap/endpoint.js`, `src/soap/xml.js`, `src/soap/errors.js`, `src/soap/request.js`, `src/soap/index.js`: SOAP dispatch. Handler modules in `src/soap/handlers/<service>.js` are auto-loaded.
- `src/cdn/index.js`: CDN router.
- `src/webui/index.js`, `src/webui/http.js`, `src/webui/auth.js`: admin API framework. API modules in `src/webui/api/*.js` are auto-loaded.
- `src/webui/public/lib.js`, `app.js`, `styles.css`, `index.html`: front-end toolkit and shell. Page modules in `src/webui/public/pages/*.js` are auto-listed.
- `test/helpers.js`: `startTestApp()`, `t.soap(...)`, `t.cdn(...)`, `t.admin()`, `makeTicket`, `makeTmd`, `DEVICE_IDS`.
- `test/foundation.test.js`, `test/services.test.js`: example tests.

Protocol research (read the parts relevant to your area): `(not produced)/*.md`
(per-service method specs, once written) and `docs/handoff/research/*.md`
(raw notes: cleaninty = real 3DS client, cemu = real Wii U client, servers = replacement servers).
**Wii U methods may differ greatly from the Wii (Open Shop Channel / WiiSOAP) ones; never copy Wii-only formats as Wii U/3DS fact.**

## Contracts

### SOAP handler module (`src/soap/handlers/<service>.js`)
```js
module.exports = {
	service: 'ecs',                 // nus | ias | ecs | cas
	standbyField: true,             // emit <ServiceStandbyMode> (default true except nus)
	actions: {
		async GetAccountStatus(ctx) { return { AccountId: '1', TIV: ['1.0', '2.0'], Balance: { Amount: '0', Currency: 'USD' } }; }
	}
};
```
- The endpoint already emits the common header: Version, DeviceId, MessageId, TimeStamp, ErrorCode, [ErrorMessage], [ServiceStandbyMode]. Return only the method-specific elements, **in wire order** (object key order = element order; arrays repeat the element; nested objects nest; null/undefined omit; Buffers become base64; booleans become true/false).
- Errors: `ctx.fail(code, message, extraFields)` (HTTP 200, non-zero ErrorCode). Use documented codes (901 device not registered, 902/903 account/token problems, 954 stale challenge on Wii U, etc. — see notes/spec).
- `ctx`: `platform`, `service`, `action`, `get(name)`, `getAll(name)`, `getObjects(name)`, `getInt(name)`, `has(name)`, `deviceId`, `messageId`, `version`, `memo(key, fn)`, `db`, `settings`, `services`, `titles`, `config`, `logger`, `ip`, `userAgent`, `accountId` (set it so the request log shows the account).
- Account auth: `app.services.devices.authenticate(ctx)` → `{ device, status }` (`ok`/`unregistered`/`bad-account`/`bad-token`).
- Never forge, generate, re-sign or modify tickets. Only serve ticket bytes stored in the ticket library exactly as uploaded.

### Domain service (`src/services/<name>.js`)
`module.exports = { create(app) { return { ...methods } } }`. Becomes `app.services.<camelCaseName>`. Look up other services lazily inside methods (`app.services.x`), not at create time.

### Migration (`src/database/migrations/<NNN>-<area>.js`)
`module.exports = { up(db) { db.exec(`CREATE TABLE ...`); } }`. Never edit `001-core.js`; add columns with `ALTER TABLE` in your own migration. Use the reserved number for your area.

### Admin API module (`src/webui/api/<area>.js`)
```js
const { notFound, badRequest, requireString, optionalString, optionalInt, optionalBool, intParam, pagination, updateRow } = require('../http');
module.exports = function register(router, app) {
	router.get('/titles', (request, response) => { response.json({ items, total }); });
};
```
- Mounted at `<prefix>/api` (prefix default `/admin`) behind login + CSRF. Paths must start with your area name (`/titles`, `/cdn`, `/tickets`...).
- JSON bodies are pre-parsed (`express.json`, 20 MB). For binary uploads use `PUT`/`POST` with `Content-Type: application/octet-stream` and **stream** the request (`request.pipe(fs.createWriteStream(tmp))`) — never buffer multi-GB files in memory. Small binaries (tickets < 1 MB) may be buffered with a size cap.
- Async handlers may throw; throw `HttpError`/`badRequest`/`notFound` for 4xx. List endpoints return `{ items, total }`. Downloads set `Content-Disposition: attachment`.
- Validate every input. Never build SQL with user strings except via bound parameters (column names from a fixed allowlist only).
- Every filesystem path from a client must go through `app.titles.resolve()`.

### Page module (`src/webui/public/pages/<area>.js`)
```js
import { api, h, mount, pageHeader, section, table, button, badge, formDialog, confirmDialog, toast, act, fmt, mono, platformBadge, PLATFORM_OPTIONS, searchBox, tabs, pager, upload, download, apiHref, navigate, definitionList, showText, loading, errorBox, emptyState } from '../lib.js';
export default {
	id: 'titles', title: 'Titles', group: 'Content', order: 20,
	async render(root, route) { /* route = { id, path: [...], query: URLSearchParams } */ }
};
```
- Build DOM only with `h()` / text; **never** `innerHTML` with data. No inline `<script>`, no external URLs (CSP is `script-src 'self'`).
- Use the CSS classes in `styles.css` (`card`, `toolbar`, `grid`, `stats`/`stat`, `table`, `btn primary|danger|small`, `badge-*`, `notice`, `dropzone`, `crumbs`, `progress`). You may append a clearly commented block of page-specific CSS to `styles.css` **only if your brief says so**.
- Navigation groups/orders: Overview: dashboard 10. Content: titles 20, cdn 25. Tickets & accounts: purchases 30, tickets 32, devices 35. eShop services: ecs 40, cas 45, nus 50. Diagnostics: soap-log 90, overrides 92. System: settings 99.

### Tests (`test/<area>.test.js`)
`node:test` + `node:assert/strict`, using `test/helpers.js`. Do not modify `test/helpers.js`; add local helpers in your own test file. Run only your files: `node --test test/<area>.test.js`. Cover the SOAP wire format (element names, order, repetition) and the API (auth required, validation, happy paths).

### Style
Tabs for indentation, single quotes, semicolons, `const`/`let`, no `var` (see `.eslintrc.json`). Run `npx eslint <your files>` and fix everything. Comment the non-obvious (protocol facts with their source). No new npm dependencies.

## Ownership and isolation
- You are working in a **git worktree** (an isolated copy of the repo). First run: `ln -s /home/user/SOAP/node_modules node_modules` in the worktree root (do not run npm install).
- Create/edit **only the files listed for your area**. If a shared file needs a change (core services, endpoint, helpers, lib.js, styles.css not granted to you, another area's file), do not edit it: describe the exact change in your final report under "Shared changes needed".
- When done: `git add` your files and `git commit` in the worktree with a descriptive message ending with these two lines:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
  `Claude-Session: https://claude.ai/code/session_01SC8qyxoT4rCp6qqMKwgKkU`
  Do not push. Report the worktree path, branch name and commit hash.

## Additions (read carefully)

### Research status
The per-service spec files were NOT produced. Use the raw notes directly:
`docs/handoff/research/cleaninty.md` (3DS client, most complete: envelope rules §2/§4, IAS §5, ECS §6, CAS §7, NUS §8, TIV/tickets §9, regions §10, error codes §11),
`.../notes/cemu.md` (Wii U client: transport, GetChallenge/GetRegistrationInfo/GetAccountStatus/AccountListETicketIds/AccountGetETickets/GetSystemCommonETicket, CDN URL forms),
`.../notes/servers.md` (replacement servers: shopdeck/ReviveShop/ReShop/nn-soap response XML, and early Pretendo Wii U notes).
Reference clones (read-only, untrusted, never execute): `/home/user/pretendonetwork/*` (kinnay-wiki, Aftendo__shopdeck, ihaveamac__nusserver, OSC__WiiSOAP (Wii-only), cleaninty and Cemu clones referenced from the notes). You may clone more public repos there (e.g. github.com/yellows8/ninupdates) following the same rules.
Where the wire format is unknown, choose the most structurally consistent response, write a comment `// Format inferred: <reason>`, and keep it easy to change. Admins can also patch any response at runtime with SOAP overrides.

### Hard rule on tickets (applies to every area)
The server never generates, forges, personalizes, re-signs or modifies tickets, and never uses title keys or title-key databases. It only serves ticket files the operator uploaded (personal tickets dumped from their own consoles, and common tickets/cetk that Nintendo's CDN publishes). Purchases/downloads through ECS succeed only when such a ticket already exists in the ticket library for that console.

### Domains
`app.services.domains` (src/services/domains.js): `match(hostname)`, `publicHost(platform, kind)`, `url(platform, kind, path)`, `serviceUrls(platform)` (the 8 ECS ServiceURLs), `getHosts/setHosts/getSchemes/setSchemes/suggestForBaseDomain/describe()`. Host kinds: ecs, ias, cas, nus, ccs, ccsCdn, nusCdn, idbe. **Every URL sent to consoles must come from this service** (never hard-code Nintendo hostnames).

### Cross-area service contracts (implement exactly; call other areas' services lazily and tolerate their absence: `const cas = app.services.cas; if (cas && cas.getItem) ...`)
- `app.services.cas` (CAS area): `getItem(platform, itemId)` → `{ item_id, platform, title_id, item_code, name, license_kind, price_amount, currency, limits: [{ Limits, LimitKind }] } | null`; `findItemsForTitle(platform, titleId)` → array of the same.
- `app.services.ecs` (ECS area): `checkECard(platform, ecardId, device)` → `{ found, usable, attributes: [{ Name, Value }], ecard }`; `adjustBalance(device, delta, { type, note, itemId, titleId })` → new balance (records a transaction).
- `app.services.idbe` (IDBE area): `filePath(platform, titleId, version|null)` → absolute path under `<titles>/<platform>/idbe/`; `parse(buffer, platform)` → `{ titleId, version, names: [{ language, shortName, longName, publisher }], iconPng: Buffer }`; `mirror(platform, titleId, version|null)` → fetches from the configured upstream IDBE server and stores it, returns `{ path, size }`.
- `app.services.titleDb` (titles-cdn area): `upsertFromDisk(platform, titleId)`, `get`, `list`.
- Countries/regions/currency: `app.services.countries` (exists). Country attributes for ECS/CAS GetCountryAttributes come from `countries.get(code).attributes`.

### Nav orders for new pages
Content: downloads 27, idbe 28. Tickets & accounts: devices 35. System: domains 97, settings 99.

### Migration numbers (one per area, only if needed)
010-ecs, 020-cas, 030-nus, 040-ias, 050-downloads, 060-idbe. Admin areas should not need migrations.

### Page styles
Do not edit styles.css. If a page needs extra CSS, create `src/webui/public/pages/<area>.css` and call `loadStyles('static/pages/<area>.css')` (exported by lib.js) at the start of render().

### Outbound HTTP (downloader, IDBE mirror)
Use Node's global `fetch` and stream bodies to disk. Upstream base URLs must be settings. Tests must never touch the internet: start a local `http.createServer` mock upstream and point the settings at it.

### Money (added later, applies to every area)
Amounts are stored in the smallest currency unit (cents; yen have no decimals). Balances as small as 1 cent must work end to end. Consoles get decimal text by default (ecs.amountFormat = 'decimal': 0.01, 25.00). UI inputs take real money ('0.01') and convert with parseMoney/moneyInput/moneyDigits from lib.js; display with fmt.money. CAS prices must follow the same rules (use app.services.ecs.formatAmount/parseAmount for wire text).
