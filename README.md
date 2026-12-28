# SOAP

<p align="center">
    <a href="https://discord.gg/DThgbba" target="_blank">
        <img src="https://discordapp.com/api/guilds/408718485913468928/widget.png?style=banner3">
    </a>
</p>

# Overview
The SOAP server replaces the Wii U and 3DS eShop backend services:

| Service | What it does |
| --- | --- |
| **NUS** (NetUpdateSOAP) | System updates: title lists, title hash, common tickets |
| **IAS** (IdentityAuthenticationSOAP) | Console registration, device tokens, IVS data, system transfers |
| **ECS** (ECommerceSOAP) | eShop accounts, owned tickets (TIVs), ticket downloads, balance, eCards, purchase history |
| **CAS** (CatalogingSOAP) | Catalog data: titles, items, prices, content sets, messages |
| **CCS / CDN** | Title content (`tmd`, `cetk`, `.app`, `.h3`) for both the eShop and system CDNs |
| **IDBE** | Title icon and name data |
| **Pushmore** (Wii U) | Automatic title delivery: a binary revision record and device/country delivery-task lists |

Everything is managed from a **web UI** at `/admin/`. It covers:
- the title database and the raw CDN files
- the ticket library and known tickets (purchase records)
- devices and their accounts
- ECS (eCards, balances down to one cent, taxes), the CAS catalog and NUS update lists
- Pushmore delivery lists (list ID, revision, countries, consoles)
- icons (IDBE, with a graphical editor) and a downloader for Nintendo's CDN
- custom domains, a SOAP request log with response overrides, and settings

All data lives in a SQLite database (Node's built-in `node:sqlite`, no native modules).

# Running

## Docker (recommended)
```bash
docker compose -f docker-compose.example.yml up -d
```
Everything is served on **port 80** inside the container: SOAP services, CDNs, IDBE and the web UI. Map it to whichever host port you like, for example `-p 8080:80`. Persist these two volumes:

| Path | Contents |
| --- | --- |
| `/home/node/app/titles` | Raw CDN content (see [Titles folder](#titles-folder)) |
| `/home/node/app/data` | `soap.db` (database: tickets, purchase records, devices, catalog, settings...) |

On first start an admin account is created. Set `SOAP_ADMIN_USERNAME` / `SOAP_ADMIN_PASSWORD`, or read the generated password from the container log. You can change it later in the web UI (Settings) or with `npm run admin -- set-password <user>`.

## Without Docker
Requires Node.js 24 (22.13+ also works).
```bash
npm ci
npm start
```
Optional configuration goes in `src/config.json` (see `src/example.config.json`). Environment variables override it:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SOAP_PORT` | `80` | HTTP port |
| `SOAP_TITLES_DIR` | `titles` | Raw CDN content folder |
| `SOAP_DATA_DIR` | `data` | Database folder |
| `SOAP_ADMIN_USERNAME` / `SOAP_ADMIN_PASSWORD` | `admin` / generated | Initial admin account |
| `SOAP_WEBUI_ENABLED` | `true` | Serve the web UI |
| `SOAP_WEBUI_PATH` | `/admin` | Web UI URL prefix |
| `SOAP_WEBUI_HOSTNAMES` | (any) | Comma-separated hostnames the web UI answers on |
| `SOAP_TRUST_PROXY` | `false` | Express `trust proxy` value when behind a reverse proxy |

Run the tests with `npm test` and the linter with `npm run lint`.

# Domains
Consoles reach each service by hostname. By default the server accepts Nintendo's names: `ecs.wup.shop.<anything>` and `ecs.c.shop.<anything>` route to the Wii U and 3DS ECS, and the same pattern works for `ias`, `cas`, `nus`, `ccs`, `ccs.cdn`, `nus.cdn` and `idbe-wup.cdn`/`idbe-ctr.cdn`. Short names work too, on any base domain: `ecs.wup.<anything>` (Wii U), `ecs.c.<anything>` (3DS), or just `ecs.<anything>`, and the same for the other services. The **Domains** page lets you give every service its own hostnames (for example `ecs.wup.shop.example.com`, or a wildcard like `*.wiiu.example.com`):
- The first hostname of each service is the one consoles are told to use, in the ECS `ServiceURLs` and the NUS content prefixes. A service without a configured hostname follows the name the console used: a request to `ecs.wup.shop.example.com` gets `ias.wup.shop.example.com`, and `ecs.example.com` gets `ias.example.com`. Every one of those names needs to point at this server (a wildcard DNS record does it).
- The page can fill every service from a base domain.
- It also generates DNS / hosts-file entries for your server's IP.

When a request's hostname doesn't identify the console, the platform comes from the request's DeviceId or User-Agent, or from the title ID for CDN requests.

# Titles folder
Title files can be uploaded from the web UI: the Titles page, the Raw CDN browser, or the CDN downloader. You can also place them yourself:

```
titles/
├── wup/                      Wii U
│   ├── title/  patch/  aoc/  demo/  system/
│   │   └── 0005000010101A00/
│   │       ├── title.tmd     latest TMD (tmd.<version> files are served for specific versions)
│   │       ├── title.tik     ticket (imported into the ticket library automatically)
│   │       ├── cetk          common ticket, if any
│   │       ├── 00000000.app
│   │       ├── 00000000.h3
│   │       └── ...
│   └── idbe/                 icon data: <TITLEID>.idbe, <TITLEID>-<version>.idbe (updates and DLC use the base title's)
└── ctr/                      3DS (same layout)
```

The folder is chosen from the title ID: `title` (`00050000`/`00040000`), `patch` (`0005000E`/`0004000E`), `aoc` (`0005000C`/`0004000C`), `demo` (`00050002`/`00040002`) and `system` for everything else. Title ID folder names are matched case-insensitively.

# Tickets and known purchases
Consoles ask ECS for tickets by **ticket ID** (sent as "TIVs": `<ticketId>.<version>`). The server keeps **purchase records** ("known tickets"). Each record ties a ticket ID to a title, an owning device and the ticket file that is served for it.

- A **personal ticket** has exactly one record, and is only served through it.
- A **common ticket** (console ID 0) is a template for any number of records, one per console. Create them with **Issue common tickets…**, with **Add record** (title ID and device are enough), or let a console buy the title (`AccountPurchaseTitle` / `DownloadExpressETicket`).
- **TIVs (ticket IDs), on by default** (`ecs.sequentialTicketIds`): every new record gets its own number — 1, 2, 3... — as its TIV, unique across the database, whatever the ID inside the ticket file is. This matters because many tickets (above all common tickets of different titles) carry the same ID, often 0, and ECS asks by ID only — with shared IDs a console could address just one of them. Numbering keeps every title distinct.
- The ticket file is always served **unchanged** (editing it would break its signature), so the advertised TIV and the ID inside the installed ticket deliberately differ. Whether the console minds depends on how it reconciles its ticket list; test on a console whose tickets you have backed up.
- Turn `ecs.sequentialTicketIds` **off** in **Settings** to advertise the real ID inside each file instead, so the TIV and the installed ticket always match. Off, common tickets of several titles that share an ID can only deliver one per console (the newest record); such records are marked **Shared ticket ID**.

- Upload tickets on the **Ticket library** page: personal tickets dumped from your own consoles, and `cetk` common tickets. Files in `titles/` are imported at startup.
- **Combined ticket files** work too: a file holding many tickets back to back, such as the Wii U ticket store (`/vol/slc/sys/rights/ticket/apps/<xxxx>/<xxxxxxxx>.tik`) that NUSspli reads and writes. Every ticket inside is imported (Wii U or 3DS detected per ticket). **Import a folder…** takes a whole dumped ticket store or NUSspli package folder at once.
- **A .zip of tickets** (up to 64 MiB) is unpacked on the server: every `.tik`, `.cetk` or `cetk` entry is imported, in any folder layout, and other entries are skipped. Each entry may itself be a combined ticket file. Stored and deflated zips are supported; encrypted entries, ZIP64 archives and entries that unpack to more than 32 MiB (or over 256 MiB in all) are refused.
- A personal ticket creates a purchase record automatically. That record goes to the device whose console ID matches the ticket's, now or as soon as that console registers.
- The **Known tickets** page lists, edits, revokes, assigns, imports and exports purchase records. It also shows the ticket IDs consoles asked for that the server doesn't know.
- Each console's TIV list (`GetAccountStatus`, `AccountListETicketIds`) comes from its records. That stops the 3DS from hiding installed titles, which used to happen when the server sent an empty list.

The server only ever serves ticket files exactly as they were uploaded. It never creates, modifies or personalizes tickets. A personal ticket only works on the console it was issued to.

## DLC packs (Wii U)
All DLC packs of a game share one title (`0005000C...`) and one ticket. The ticket's content rights say which packs a console owns, so NUS downloads always contain every pack.

To sell packs separately, put the title's TMD in `titles/`, open **CAS (catalog) > DLC packs**, and add each pack with its content indexes. From then on:
- A purchase needs an `ItemId`, and the console is given the ticket that grants **exactly** what it owns after the purchase. Buying another pack swaps the ticket and raises its TIV version, so the console fetches it again.
- The ticket library must hold a ticket for every combination (for two packs: pack 1, pack 2, and both). The page lists the ones that are missing. A purchase without a matching ticket is refused and not charged, rather than unlocking more than was bought.
- Content indexes that no pack sells are ignored when tickets are compared.
- The title's ticket is no longer handed out through the CDN `cetk`, Pushmore's automatic records or requests without a purchase record. Records made before the split keep their ticket.

# CDN downloader
The **CDN downloader** page mirrors titles from Nintendo's CDN into `titles/`, ready to serve to consoles. It fetches:
- the TMD
- the encrypted contents (`.app`) and, on Wii U, the `.h3` hash files
- the `cetk` when the CDN publishes one (system titles and some free titles)
- optionally, the title's icon data

By default it uses the plain-HTTP CDN hosts (`ccs.cdn.*`, `nus.cdn.*`), like NUSspli and WiiUDownloader. It can instead use Nintendo's HTTPS content host (`ccs.wup.shop.nintendo.net`), which requires a console client certificate: put the PEM file (certificate and private key) in the data folder and set `upstream.clientCertFile` to its name. Never commit that file. Nintendo's own root CAs are built in for these hosts, and TLS verification is always on.

It does not use title keys and does not create tickets. Titles that need a purchased ticket can only be installed by a console whose own ticket is in the ticket library.

# Pushmore (Wii U automatic delivery)
When a console polls Pushmore, it asks ECS for its tickets before it downloads the lists. So the server first gives it a purchase record for every title in the lists it was advertised, from the common tickets in the ticket library (setting `pushmore.autoCreateRecords`). A title without a common ticket is reported in the server log. The console's Pushmore token must be linked to its device; this happens automatically when only one unlinked console polled recently, and otherwise can be done on the page.

The **Pushmore** page manages delivery-task lists. Title and task types are chosen by meaning (e.g. update, push delivery), and pasted status files are decoded. Each list has a **list ID** and a **revision**. Publishing stores an immutable snapshot at a new revision, and consoles are told about it through a 24-byte revision record:

| Route | Host (firmware default) | Answer |
| --- | --- | --- |
| `GET /pushmore/r/<token>` | `http://pushmore.wup.shop.nintendo.net` | 24-byte revision record: device list ID/revision, country list ID/revision |
| `GET /pushmo/d/<token>/<revision>` | `https://pushmo.wup.shop.nintendo.net` | the console's device list at that revision |
| `GET /pushmo/c/<listId>/<revision>` | `https://pushmo.wup.shop.nintendo.net` | a country list at that revision |

Country lists are assigned to countries (or whole regions), device lists to console tokens. Retail acceptance beyond the transport has not been verified; see `docs/handoff/pushmore-spec.md`.

# Reverse proxies
If you put a reverse proxy (nginx, Caddy, Traefik, Cloudflare...) in front of the server, do **not** redirect plain HTTP to HTTPS for the hosts consoles use over HTTP:
- `pushmore.*` (the revision record)
- `ccs.cdn.*` and `nus.cdn.*` (content)
- any service whose scheme is set to `http` on the **Domains** page

Consoles do not follow such redirects, so delivery and downloads stop working. Set `SOAP_TRUST_PROXY` so the request log shows real client addresses.

# Money
Balances, prices and eCards are stored in the smallest currency unit, so a balance can be as small as one cent. Consoles receive decimal amounts by default (`0.01`, `25.00`); currencies without decimals (JPY, KRW, TWD) are always whole numbers. The integer style used by earlier replacement servers is available with the `ecs.amountFormat` setting.

# Web UI security
The web UI requires a login. It sets session cookies (`HttpOnly`, `SameSite=Strict`), requires a CSRF token on every change, rate-limits failed logins, and sends a strict Content Security Policy. Expose it to the internet only over HTTPS (behind a reverse proxy), or restrict it with `SOAP_WEBUI_HOSTNAMES`.

# :warning: WARNING FOR 3DS USERS
## A 3DS DELETES TICKETS THAT ARE NOT IN THE TIV LIST THE SERVER SENDS. YOUR TITLES ARE NOT DELETED: THEIR CONTENT STAYS ON THE SD CARD, BUT THEY ARE HIDDEN FROM THE HOME MENU.

When a 3DS syncs, it downloads tickets that are in the server's TIV list but missing on the console. It also deletes tickets that are installed but not in the list. Before connecting a 3DS:
1. Dump the console's tickets.
2. Upload them to the Ticket library.
3. Check on the Known tickets page that they are assigned to that console.

If titles were already hidden, upload the dumped tickets and sync again. `faketik` by `ihaveamac` (https://github.com/ihaveamac/faketik) can also restore them, but see the warning below.

# :warning: FAKETIK WARNING
## FAKETIK WORKS BY INSTALLING FAKE TICKETS TO YOUR CONSOLE TO MAKE HIDDEN TITLES REAPPEAR. HOWEVER IT DOES NOT CREATE _VALID_ TICKETS. THIS MEANS THAT TICKETS MADE BY FAKETIK CAN **NOT** BE USED TO DECRYPT CDN CONTENTS. IF YOU USE FAKETIK AND THEN DELETE A TITLE FROM YOUR CONSOLE/SD CARD, YOU WILL NEED TO ALSO USE HOMEBREW TO REMOVE THE FAKE TICKET AND CONNECT BACK TO NINTENDO'S SERVERS TO RE-DOWNLOAD THE LEGIT TICKET. OTHERWISE YOUR 3DS WILL THINK IT STILL HAS A TICKET FOR THE TITLE, AND TRYING TO RE-INSTALL A TITLE FROM THE ESHOP WILL FAIL AS IT CANNOT BE DECRYPTED WITH THE FAKE TICKET. PLEASE BE MINDFUL OF THIS

# Protocol notes
Request and response formats follow what is publicly documented by real clients and earlier replacement servers:
- [kinnay/NintendoClients wiki](https://github.com/kinnay/NintendoClients/wiki) (method lists, NUS, IDBE)
- cleaninty (a 3DS client of the real eShop SOAP servers)
- Cemu (a Wii U client of IAS/ECS/NUS and the CDN)
- shopdeck / ReviveShop, and nusserver

Where a method's format is not publicly documented, the server sends a structurally consistent response and marks it as inferred in the code. The **Response overrides** page can append XML to any action's response, replace it, or force an error, without code changes.
