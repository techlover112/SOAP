# Replacement-server source cluster: wire formats of BroadOn SOAP (NUS / IAS / ECS / CAS)

Scope: what existing replacement servers emit and read, per method, with Wii U (WUP, type 5) vs 3DS (CTR, type 4) differences.
I read the code only. Nothing was executed. Ticket IDs, IVS data and cert blobs from the sources are **not** copied here: values are redacted, and cert blobs are cited by file path only.

Confidence labels:
- **observed**: a real traffic dump or client code that builds or parses the message.
- **server-impl**: a replacement server's format that is known or claimed to work on a console.
- **inferred**: by analogy, or deduced from what the server code requires.
- **unknown**.

---

## 0. Sources

| Id | Source | Local path | Commit / date | Platform | Notes |
|---|---|---|---|---|---|
| S1 | github.com/Aftendo/shopdeck | `/home/user/pretendonetwork/Aftendo__shopdeck` | a3b7aa9e (2025-10-30) | 3DS only | Flask SOAP (`ecs.py`, `ias.py`, `cas.py`) plus Jinja XML `templates/`. A working public 3DS eShop revival. README: "does not cover the Wii U eShop". |
| S2 | github.com/reviveshop-retendo/ReviveShop (= github.com/thecatlinkids2-ctrl/ReviveShop, same commit) | `/home/user/pretendonetwork/reviveshop-retendo__ReviveShop` (identical copy in `thecatlinkids2-ctrl__ReviveShop`) | 0866b52 (2026-10-23) | 3DS (SOAP); its Wii U side is an external Pretendo-SOAP fork | Shopdeck fork. `ias.py` and `cas.py` are byte-identical to S1. `ecs.py` has small changes. It adds `nus.py`. Its templates match S1 except for a null-ticket guard in the TIV loops. |
| S3 | github.com/bastiro03/3dserver ("Ghost eShop") | `/home/user/pretendonetwork/bastiro03__3dserver` | b2b6975 | 3DS only | Shopdeck fork, refactored (`soap_utils.py`). Templates are byte-identical to S1. `tests/test_soap_*.py` contain synthetic request XML written by the developer (not captures). |
| S4 | github.com/openpak/nn-soap | `/home/user/pretendonetwork/openpak__nn-soap` | 96bf41a (2026-12-10) | Wii U + 3DS | Fork of PretendoNetwork/SOAP (Node/Express, xmlbuilder). Adds `ecs:Country`/`ecs:Region` echo, a capture mode and externalised certs. |
| S5 | github.com/PretendoNetwork/SOAP (full history is in the user's working repo `.git`) | `git -C /home/user/SOAP show <commit>:<path>` | 2018: a909cc8, a6d5135, 338c5d1, 4d042de, 074a3bd, **b48cfd4** ("eShop goes online now! Still can't download titles", 2018-03-31). 2019: **d54ff3e** ("Complete rewrite. Now can serve titles"). Upstream tip used: **0e2615a** | **Wii U first** | The 2018 code is a Wii U-only SOAP library (`SOAP/services/*.js`, `routes/wup/...`) with comments from the author's Wii U traffic. Note: `/home/user/SOAP` HEAD has since moved (4750f7f, local rework), so cite 0e2615a. |
| S6 | github.com/ReShop-3ds/ECS, /IAS, /NUS (PHP, 2022) | `/home/user/pretendonetwork/ReShop-3ds__{ECS,IAS,NUS}` | f47ae0f / d520076 / 862880b | 3DS | Not in the original list. Found with a web search and cloned because it is a replacement server. Hard-coded responses whose TIV lists look copied from a real FR/EUR account. |
| S7 | github.com/ihaveamac/nusserver | `/home/user/pretendonetwork/ihaveamac__nusserver` | 11b50e3 (2018-01-15) | 3DS + Wii U + vWii | NUS plus a minimal ECS GetAccountStatus. "Most of this is made after poking around with Fiddler" (README). |
| -- | github.com/thecatlinkids2-ctrl/ReviveShop-3DS | -- | -- | -- | **Not accessible**: clone fails with an auth prompt (private or deleted). A web search shows only the description "A New 3DS eShop Revival". Variants under reviveshop-retendo/ also fail. |
| X1 | kinnay NintendoClients wiki (cross-check only) | `/home/user/pretendonetwork/kinnay-wiki/{SOAP-Services,NUS-Server,ECS-Server,IAS-Server,CAS-Server}.md` | -- | -- | Cited only where it contradicts or confirms a server. |
| X2 | Yifan Lu gist e0787ca48473cdf992f8 (real 3DS GetAccountStatus response, 2015) | `/home/user/pretendonetwork/yifanlu__gist-e0787ca48473cdf992f8/gistfile1.xml` | -- | 3DS | Cross-check only (**observed**). |

---

## 1. Common envelope and transport (all servers)

### 1.1 Response envelope (identical in S1/S2/S3/S4/S5/S6/S7)
```xml
<?xml version="1.0" encoding="utf-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"
                  xmlns:xsd="http://www.w3.org/2001/XMLSchema"
                  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <soapenv:Body>
    <{Method}Response xmlns="urn:{svc}.wsapi.broadon.com">
      <Version>2.0</Version>          <!-- 1.0 for nus -->
      <DeviceId>{request DeviceId}</DeviceId>
      <MessageId>{request MessageId}</MessageId>
      <TimeStamp>{unix ms}</TimeStamp>
      <ErrorCode>0</ErrorCode>
      [<ErrorMessage>...</ErrorMessage>]   <!-- only when ErrorCode != 0 (S1 error template) -->
      <ServiceStandbyMode>false</ServiceStandbyMode>   <!-- ECS and IAS only; absent in CAS (S1) and NUS (all) -->
      ...method body...
    </{Method}Response>
  </soapenv:Body>
</soapenv:Envelope>
```
Sources:
- S1 `templates/header.xml:1` (envelope) and each method template.
- S4 `src/wup/routes/ecs.js:37-46`.
- S5 b48cfd4 `SOAP/services/ECommerceSOAP.js:19-28`.
- S7 `nuscommon.py:278-285`, `nusserver.py:144-156`.

Details:
- **XML declaration is required on Wii U.** S5 a6d5135..b48cfd4 `SOAP/services/NetUpdateSOAP.js:39` says "The console doesnt accept the response unless the `?xml` tag is defined" (Wii U NUS GetSystemTitleHash). server-impl (Wii U).
- **Response namespace.** S7 `nusserver.py:145-151` warns that the namespace "looks like it needs to be exactly `urn:{namespace}.wsapi.broadon.com`". S7 echoes the console's own `xmlns:nus` value.
- **Version.**
  - S1/S3/S4/S6 hard-code `2.0` for ecs/ias/cas.
  - S2 `nus.py:124,159` and S6 NUS hard-code `1.0` for nus.
  - S5 2018 and S7 echo the request `Version`.
  - This agrees with X1 SOAP-Services.md (1.0 nus, 2.0 others).
- **MessageId.**
  - S1/S2/S3/S6/S7 echo the request `MessageId`.
  - S4/S5-2019+ invent `EC-${DeviceId}-3038380129` (S4 `src/wup/routes/ecs.js:49`) and still work on Wii U. So the console probably does not check MessageId. inferred.
  - The real format (X2, observed) is `EC-<DeviceId>-<random int>`, which is the echoed request value.
- **TimeStamp.**
  - S1/S4/S5/S7 use milliseconds (`Date.now()`, `time.time()*1000`).
  - S6 uses PHP `time()`, which is seconds (`ReShop-3ds__ECS/account.php:33`). Its 3DS behaviour is not recorded.
- **DeviceId** is echoed as a decimal string (S5 uses `Long` then `toString()`).
- **Content-Type.**
  - S1/S2/S3: `text/xml; charset=utf-8`.
  - S4: `text/xml`.
  - S5 2018: `text/xml;charset=utf-8`, plus `Server: Apache/2.2.19`, `Keep-Alive: timeout=45, max=300`, `Transfer-Encoding: chunked` (S5 b48cfd4 `routes/wup/ecs.wup.shop/ECommerceSOAP.js:13-17`). These headers mimic Nintendo's server. They were not shown to be required.
  - S7 sends chunked encoding by hand (`nusserver.py:137-140,228`).

### 1.2 Request parsing and dispatch
- Request envelope prefix is `SOAP-ENV:Envelope` / `SOAP-ENV:Body` / `{svc}:{Method}`, and every child is `{svc}:`-prefixed. All servers rely on this:
  - S1 `ecs.py:29` (`parsed['SOAP-ENV:Envelope']['SOAP-ENV:Body']['ecs:GetAccountStatus']`)
  - S4 `src/wup/routes/ecs.js:23`
  - S6 `simplexml children('SOAP-ENV')`
- **Dispatch.**
  - S4/S5 take the last `/` segment of the `SOAPAction` header (format `urn:ecs.wsapi.broadon.com/GetAccountStatus`; X1).
  - S1/S2/S3 test for the body element key.
  - S7 uses the local name of the first body child.
- **User-Agent gating (3DS only).**
  - S1/S2 `ecs.py:27` accept only `CTR EC 040600 Mar 14 2012 13:32:39` or `CTR NUP 040600 Mar 14 2012 13:32:39`.
  - S1 `ias.py:20` and `cas.py:21` accept only `CTR EC ...`.
  - These checks would reject the Wii U UAs (`EVL EC 040800 Sep 18 2012 20:20:02` / `EVL NUP ...` per X1).
- **Device type from DeviceId.** `(DeviceId >> 28) & 0xF8` gives 0x40 Old3DS, 0x48 New3DS, 0x50 Wii U, 0x10 Wii, 0x30 DSi (S5 b48cfd4 `SOAP/SOAP.js:22`, `SOAP/common/device_names.js`; S7 `nusserver.py:122`, `nuscommon.py:242-259`). This matches X1 (`device_id | (type << 32)`).
- **vWii.** Wii U NUS requests carry `nus:VirtualDeviceType`. A value of 7 means vWii (S7 `nusserver.py:123-127`; README: "vWii is updated in Wii U mode, but uses its own title list and titlehash (determined by an additional field `nus:VirtualDeviceType`)"). S5 2018 `SOAP.js:28-30` also reads it when device = 0x50. server-impl.
- **Non-SOAP probes.**
  - S1/S2/S3 answer bodies `OwO`, `UwU` and `IwI` with plain text.
  - S4 answers 400 when there is no SOAPAction or envelope, and 404 for an unhandled action (S4 `CHANGELOG.md` v0.2.2).
  - The shopdeck family returns the plain text `Error` with HTTP 200 for anything unhandled.

### 1.3 Ticket IDs and TIV values
- **TIV** = `<ticketId decimal>.<ticket version decimal>`:
  - S1 `templates/ecs/getAccountStatus.xml:1` (`{{ int(tik.ticketid, base=16) }}.0`)
  - S5 b48cfd4 `ECommerceSOAP.js:42-51` (10 Wii U TIVs of the form `16digits.0`)
  - S6 `ECS/account.php:33` (40 3DS TIVs with suffixes `.0`, `.1`, `.2`, i.e. non-zero versions occur)
- S5's comment ("seem to be the IV's of the tickets ... in float values", `ECommerceSOAP.js:173-177`) is a 2018 misreading. The integer part is the ticket ID: S5 2019 `src/wup/routes/ecs.js:104-107` matches `ecs:TicketId` values that have exactly that shape.
- **Ticket-ID high 16 bits.** I computed these from the hard-coded lists: every Wii U ticket ID in S5 (TIVs and the AccountGetETickets cases) has `id >> 48 == 0x0005`, and every 3DS ID in S6 has `0x0004`. S1 generates 3DS ticket IDs as `0x0004` plus 6 random bytes (`api/views.py:272,294,326`). inferred rule: Wii U ticket IDs = `0x0005xxxxxxxxxxxx`.
- S1 also allows arbitrary pre-formatted TIV strings (`customTitleID.tid`, e.g. `12345.0`; S3 test `tests/test_soap_ecs.py:115`).

---

## 2. NUS (NetUpdateSOAP, `urn:nus.wsapi.broadon.com`)

Hosts and paths used:
- Wii U: `nus.wup.shop.nintendo.net/nus/services/NetUpdateSOAP` (S4 ServiceURLs).
- S5 2018 served `pus.wup.shop` at `/pus/services/NetUpdateSOAP` (b48cfd4 `server.js:76-81`), a Pretendo-specific rename.
- 3DS: `nus.c.shop.nintendowifi.net`.

### 2.1 GetSystemTitleHash. Confidence: server-impl (3DS: S2, S6, S7; Wii U: S5 2018, S7)
**Request fields read:** `nus:Version`, `nus:DeviceId`, `nus:MessageId`, `nus:RegionId` (S7 `nusserver.py:115-119`; S5 b48cfd4 `SOAP.js:19-26`), and `nus:VirtualDeviceType` (Wii U only, optional).
The RegionId value format is unclear. S7 lowercases it and uses it in file names such as `ctr-usa.csv`, so it is something like `USA`/`EUR`/`JPN` (S7 `README.md`, `nusconfig.py.template`). inferred.

**Response** (S7 `nusserver.py:159-166`; S2 `nus.py:116-131`; S5 b48cfd4 `NetUpdateSOAP.js:10-43`; S6 `NUS/stupid.php:5`):
```xml
<GetSystemTitleHashResponse xmlns="urn:nus.wsapi.broadon.com">
  <Version>1.0</Version><DeviceId>..</DeviceId><MessageId>..</MessageId>
  <TimeStamp>..</TimeStamp><ErrorCode>0</ErrorCode>
  <TitleHash>32 UPPERCASE HEX</TitleHash>
</GetSystemTitleHashResponse>
```
- There is no `ServiceStandbyMode`.
- S5's first attempt (a909cc8 `TitleHash: '0'`) was replaced by a 32-hex-digit value. S7 generates 16 random bytes in uppercase hex.

**Behaviour** (S7 README "Note about titlehashes"):
- The console compares the hash with its saved one. If they are equal, the update check ends.
- 3DS (maybe others) asks for the hash again after downloading. If it has changed, the update fails. So a random hash must be kept stable per device type and region.
- S2 returns a fixed hash so that a mismatch causes GetSystemUpdate, which echoes the installed list and therefore yields "no update" (`nus.py:121-122,139-140`).

### 2.2 GetSystemUpdate. Confidence: server-impl (3DS: S2, S7; Wii U: S5 2018, S7)
**Request fields read:**
- Same header fields as 2.1 (S7).
- S2 also reads repeated `nus:TitleVersion` with children `nus:TitleId` and `nus:Version` (`nus.py:141-155`), i.e. the console's installed list.
- S2 runs `int(tid)` and reformats the ID as `%016X`, which assumes the request TitleId is decimal. **inferred and suspect**: a hex string made only of digits would be mangled.

**Response:** S7 `nusserver.py:178-201` and S5 b48cfd4 `NetUpdateSOAP.js:70-101` (Wii U) use the same order:
```xml
<GetSystemUpdateResponse xmlns="urn:nus.wsapi.broadon.com">
  <Version/><DeviceId/><MessageId/><TimeStamp/><ErrorCode>0</ErrorCode>
  <ContentPrefixURL>http://nus.cdn.wup.shop.nintendo.net/ccs/download</ContentPrefixURL>
  <UncachedContentPrefixURL>https://ccs.wup.shop.nintendo.net/ccs/download</UncachedContentPrefixURL>
  <TitleVersion>            <!-- repeated, one per system title -->
    <TitleId>0005001010000100</TitleId>   <!-- %016X -->
    <Version>8377</Version>               <!-- decimal -->
    <FsSize>0</FsSize>
    <TicketSize>848</TicketSize>
    <TMDSize>0</TMDSize>
  </TitleVersion>
  <UploadAuditData>1</UploadAuditData>
  <TitleHash>32 HEX (same as GetSystemTitleHash)</TitleHash>
</GetSystemUpdateResponse>
```
Variants:
- S5 a6d5135/338c5d1 first put `TitleHash` before the URLs and `UploadAuditData` before the TitleVersions. The later version moved them to the order above.
- S2 (3DS) emits TitleVersion with only `TitleId` and `Version` (`nus.py:154-155`) and points the prefix URLs at itself on port 8000.
- S5 2018 took its Wii U title list from a ninupdates CSV (`rip_tid_lists.js`, `title_id_lists/wup-E.json`) and used the newest version of each title.

Field notes:
- S7 comment (`nusserver.py:191-198`): "FsSize and TMDSize don't matter here ... the 3DS seems to download and install the contents just fine". TicketSize is always `848` (0x350) in S5 and S7.
- **Conflict for Wii U.** X1 NUS-Server.md says that for device type 5 the TitleVersion carries `TicketSize`, `TMDSize` and `RawSize`, and that `FsSize` is used only for types 1/3/4. The servers send `FsSize` and no `RawSize`. Prefer X1 for Wii U and treat the server layout as "tolerated", not authoritative.
- vWii: a separate list and hash keyed on VirtualDeviceType=7 (S7).

### 2.3 GetSystemCommonETicket. Confidence: server-impl (S7 only; 3DS and Wii U)
**Request fields read:** repeated `nus:TitleId` (S7 `nusserver.py:170`).

**Response** (S7 `nusserver.py:168-175`):
```xml
<GetSystemCommonETicketResponse xmlns="urn:nus.wsapi.broadon.com">
  <Version/><DeviceId/><MessageId/><TimeStamp/><ErrorCode>0</ErrorCode>
  <CommonETicket>base64(first 0x350 bytes of the title's cetk)</CommonETicket>   <!-- one per requested TitleId, same order -->
  <Certs>base64(XS0000000c cert, 0x300 bytes)</Certs>
  <Certs>base64(CA00000003 cert, 0x400 bytes)</Certs>
</GetSystemCommonETicketResponse>
```
- Certs order here is **XS then CA** (`ticket1` = cetk[0x350:0x650], `ticket2` = cetk[0x650:0xA50], `get-certs.py:8-40`). Compare ECS AccountGetETickets (4.3), where servers send **CA then XS**.
- S7 `get-certs.py:31` claims "WiiU uses the same certs" as 3DS and copies 3DS certs for `wup`. I decoded the public blobs and found this **contradicted**:
  - S5's Wii U ECS certs (CA00000003, XS0000000c) have different RSA moduli from S1's 3DS certs.
  - S1's 3DS certs hash to exactly S7's expected CTR hashes (`get-certs.py:12,23`).
  - So for Wii U use the Wii U CA/XS pair (see 4.3). inferred and verified by decoding.
- vWii certs come from Wii U NUS cetk `0000000700000002` at different offsets (`get-certs.py:42-60`).

---

## 3. IAS (IdentityAuthenticationSOAP, `urn:ias.wsapi.broadon.com`)

Request element prefix is `ias:` (S1 `ias.py:22-67`; S6 `IAS/account.php:10-13`).
Exception: S4/S5-2019 Wii U IAS reads `ecs:GetChallenge` and replies with `xmlns="urn:ecs.wsapi.broadon.com"` (S4 `src/wup/routes/ias.js:20,30`). This looks like a copy-paste bug that was never verified. If the Wii U sends `ias:GetChallenge`, that handler throws. Treat it as **unreliable**.

### 3.1 GetChallenge. Confidence: server-impl (3DS: S1, S6); Wii U: S4 (unreliable)
**Request fields read:**
- `ias:DeviceId`, `ias:MessageId` (S1 `ias.py:38-43`).
- S6 also reads `ias:DeviceToken` (`IAS/account.php:15-17`). It is used only as a DB lookup key and may be absent on first contact.

**Response** (S1 `templates/ias/getChallenge.xml:1`):
```xml
<GetChallengeResponse xmlns="urn:ias.wsapi.broadon.com">
  <Version>2.0</Version><DeviceId/><MessageId/><TimeStamp/><ErrorCode>0</ErrorCode>
  <ServiceStandbyMode>false</ServiceStandbyMode>
  <Challenge>526726942</Challenge>
</GetChallengeResponse>
```
The challenge is a decimal integer string: S1 uses the fixed `526726942`, S6 `1922587247`, S4 `123456789`.

### 3.2 Register. Confidence: server-impl (3DS, S1)
**Request fields read:** `ias:DeviceId`, `ias:MessageId`, `ias:Challenge`. S1 rejects the request unless Challenge equals the one it issued (`ias.py:46-53`). The console therefore echoes the GetChallenge value. Other request children (signature, cert, etc.) are not read by any server.

**Response** (S1 `templates/ias/register.xml:1`):
```xml
<RegisterResponse xmlns="urn:ias.wsapi.broadon.com">
  <Version>2.0</Version><DeviceId/><MessageId/><TimeStamp/><ErrorCode>0</ErrorCode>
  <ServiceStandbyMode>false</ServiceStandbyMode>
  <AccountId>{integer}</AccountId>
  <DeviceToken>{token}</DeviceToken>
  <Country>{2-letter, from GetAccountStatus ecs:Country}</Country>
  <ExtAccountId></ExtAccountId>
</RegisterResponse>
```
- DeviceToken: 21 random `[A-Za-z0-9]` characters (S1 `ecs.py:15-16`; S3 `soap_utils.py:29-31`). S1 creates the token on the first GetAccountStatus, not at Register.
- AccountId: the DB auto-increment integer.

### 3.3 GetRegistrationInfo. Confidence: server-impl (3DS: S1, S6)
**Request fields read:**
- S1: `ias:DeviceId`, `ias:MessageId`, `ias:Challenge`. S1 requires `Challenge == 526726942` (`ias.py:67-74`), so the 3DS sends a Challenge in this request too. inferred from a working server.
- S6: `ias:AccountId` (`IAS/account.php:22-25`).

**Response** (S1 `templates/ias/getRegistrationInfo.xml:1`; S6 `IAS/account.php:27` has the same element order):
```xml
<GetRegistrationInfoResponse xmlns="urn:ias.wsapi.broadon.com">
  <Version>2.0</Version><DeviceId/><MessageId/><TimeStamp/><ErrorCode>0</ErrorCode>
  <ServiceStandbyMode>false</ServiceStandbyMode>
  <AccountId>..</AccountId>
  <DeviceToken>..</DeviceToken>
  <DeviceTokenExpired>false</DeviceTokenExpired>
  <Country>US</Country>
  <ExtAccountId></ExtAccountId>
  <DeviceStatus>R</DeviceStatus>
  <Currency>CREDIT</Currency>      <!-- S6: EUR -->
</GetRegistrationInfoResponse>
```

### 3.4 Unregister. Confidence: server-impl (3DS, S1)
**Request fields read:** `ias:DeviceId`, `ias:MessageId`, `ias:AccountId`. S1 rejects the request if AccountId is not the device's account, then deletes the account (`ias.py:56-66`).

**Response:** only the common header plus `ServiceStandbyMode` (`templates/ias/unregister.xml:1`).

### 3.5 SetIVSData. Confidence: server-impl (3DS: S1, S6; **Wii U: S5 2018**)
**Request:**
- Fields read: `ias:DeviceId`, `ias:MessageId`; S6 also reads `ias:AccountId`.
- S5 4d042de/b48cfd4 `IdentityAuthenticationSOAP.js:9-14` (Wii U): "The value is base64, and is always the same". For the author it was a 24-character base64 value, i.e. 16 bytes; I have not reproduced it.
- The name of the element that carries the data is **unknown** from these sources.

**Response:** common header plus `ServiceStandbyMode` (S1 `templates/ias/setIVSData.xml`, which is generic and takes `iasname`; S5 b48cfd4 `IdentityAuthenticationSOAP.js:15-38`). S6 adds `<AccountId>` after ServiceStandbyMode (`IAS/account.php:34`).

**Trigger** (S5 0e2615a `src/ctr/routes/ecs.js:40`, 3DS): returning an `AccountId` in GetAccountStatus that differs from the console's own account "triggers IAS request with action SetIVSData".

### 3.6 SetCountry. Confidence: server-impl (3DS, S1)
**Request fields read:** `ias:DeviceId`, `ias:MessageId` (`ias.py:30-37`). The country element is not read.

**Response:** generic header only, `<SetCountryResponse>` (it reuses `setIVSData.xml`).

### 3.7 ReportIVSSync. Behaviour only (no implementation)
S5 0e2615a `src/ctr/routes/ecs.js:88` (3DS): "setting [GetAccountStatus IVSSyncFlag] to true will trigger an IAS request with action ReportIVSSync, but sends no data". inferred: the response would be header-only.

### 3.8 Not implemented by any server in this cluster
AccountTransfer, AgreeEULA, CheckECard, DeleteExternalAccount, GetAccountAttributesByProfile, GetIVSData, SetExternalAccount: **unknown**.

---

## 4. ECS (ECommerceSOAP, `urn:ecs.wsapi.broadon.com`)

### 4.1 GetAccountStatus. Confidence: server-impl (3DS: S1/S2/S3/S6; **Wii U: S5 2018 "eShop goes online now!", S4/S5-2019**); observed (3DS, system level: X2)

**Request fields read:**

| Field | Who reads it | Notes |
|---|---|---|
| `ecs:DeviceId` | all | Decimal. |
| `ecs:MessageId` | S1/S3/S6 | Echoed. |
| `ecs:AccountId` | S1 (optional), S4, S5 | Absent before registration. S1 returns error 902 if it does not match the stored account (`ecs.py:33-37`). |
| `ecs:DeviceToken` | S1 (presence check), S6 (lookup key) | Absent before registration. S1 returns error 903 when missing (`ecs.py:42-45`). |
| `ecs:Language`, `ecs:Region`, `ecs:Country` | S1 (required on first contact, `ecs.py:41`); S4 v0.2.2 echoes Country and Region (`src/wup/routes/ecs.js:60-61`, regex `^[A-Z]{2}$` / `^[A-Z]{3}$`) | S4 changelog quotes real Wii U values: Region `EUR`, Country `IE`. S3 test uses Language `en`. |
| `ecs:ServiceLevel` | S5 2018 (Wii U) `ECommerceSOAP.js:11-17` | "The eShop sends with `ServiceLevel` set to `SHOP`". The other value seen is `SYSTEM`. "Seems to return different values based on scope." |

**Response, full account (SHOP) variant.** Element order is identical in S1 `templates/ecs/getAccountStatus.xml:1`, S4 `src/wup/routes/ecs.js:44-103`, S5 b48cfd4 `ECommerceSOAP.js:22-86` and S6 `ECS/account.php:33`:
```xml
<GetAccountStatusResponse xmlns="urn:ecs.wsapi.broadon.com">
  <Version>2.0</Version><DeviceId/><MessageId/><TimeStamp/><ErrorCode>0</ErrorCode>
  <ServiceStandbyMode>false</ServiceStandbyMode>
  <AccountId>{account id}</AccountId>
  <AccountStatus>R</AccountStatus>
  <Balance><Amount>0</Amount><Currency>USD</Currency></Balance>
  <EulaVersion>0</EulaVersion>
  <Country>US</Country>
  <Region>USA</Region>
  <AccountAttributes><Name>LOYALTY_LOGIN_NAME</Name><Value/></AccountAttributes>
  <TIV>{ticketId}.{version}</TIV>          <!-- repeated, 0..n -->
  <ServiceURLs><Name>ContentPrefixURL</Name><URI>http://ccs.cdn.wup.shop.nintendo.net/ccs/download</URI></ServiceURLs>
  <ServiceURLs><Name>UncachedContentPrefixURL</Name><URI>https://ccs.wup.shop.nintendo.net/ccs/download</URI></ServiceURLs>
  <ServiceURLs><Name>SystemContentPrefixURL</Name><URI>http://nus.cdn.wup.shop.nintendo.net/ccs/download</URI></ServiceURLs>
  <ServiceURLs><Name>SystemUncachedContentPrefixURL</Name><URI>https://ccs.wup.shop.nintendo.net/ccs/download</URI></ServiceURLs>
  <ServiceURLs><Name>EcsURL</Name><URI>https://ecs.wup.shop.nintendo.net/ecs/services/ECommerceSOAP</URI></ServiceURLs>
  <ServiceURLs><Name>IasURL</Name><URI>https://ias.wup.shop.nintendo.net/ias/services/IdentityAuthenticationSOAP</URI></ServiceURLs>
  <ServiceURLs><Name>CasURL</Name><URI>https://cas.wup.shop.nintendo.net/cas/services/CatalogingSOAP</URI></ServiceURLs>
  <ServiceURLs><Name>NusURL</Name><URI>https://nus.wup.shop.nintendo.net/nus/services/NetUpdateSOAP</URI></ServiceURLs>
  <IVSSyncFlag>false</IVSSyncFlag>
  <CountryAttribits>12</CountryAttribits>   <!-- sic "Attribits"; Wii U 12, 3DS 15 -->
</GetAccountStatusResponse>
```
The ServiceURL hosts above are S4's Wii U set (`src/wup/routes/ecs.js:67-100`).

Value notes:
- `AccountStatus`: always `R` ("R = registered, U = unregistered (?)", S4 `:54`).
- `Balance/Currency`: `CREDIT` (S1, 3DS), `USD` (S4/S5, Wii U), `EUR` (S6). Amount is an integer string (`999` in S4, `0` in S5, the DB balance in S1).
- `EulaVersion`: always `0`. No server sends a non-zero value or handles AgreeEULA.
- `CountryAttribits`: `12` in every Wii U implementation (S4 `:102`, S5 b48cfd4 `:85,135`); `15` in every 3DS implementation (S1, S4 ctr `src/ctr/routes/ecs.js:95`, S6). Meaning unknown.
- `AccountAttributes`: one pair, `LOYALTY_LOGIN_NAME` with an empty value. S5 writes `<Value />` and S1 writes `<Value></Value>`.
- `TIV`: the complete list of the account's owned tickets (see 1.3). S4/S5-2019 send `TIV: []`, which xmlbuilder should serialise as no TIV elements (inferred), i.e. the Wii U "nothing owned" case. The Pretendo 2019 code that "can serve titles" shipped with it.
- ServiceURLs: always 8 entries in this order, each `<ServiceURLs><Name/><URI/></ServiceURLs>` (repeated element, not a wrapper).
  - S5 2018 used `http://` for all Wii U entries. S4/S5-2019 use `http` for the two CDN prefixes and `https` for the rest.
  - The 3DS set (S4 ctr `:61-93`, X2): `ccs.cdn.c.shop.nintendowifi.net` (http), `ccs.c.shop.nintendowifi.net` (https), `nus.cdn.c.shop.nintendowifi.net` (http), `{ecs,ias,cas,nus}.c.shop.nintendowifi.net` (https).
  - S1 points all of them except NusURL at its own `SOAP_URL` host (`templates/ecs/getAccountStatus.xml:1`). S6 points EcsURL and IasURL at its own hosts and leaves the others on Nintendo hosts. So the console follows EcsURL/IasURL from this response. inferred.

**Response, SYSTEM variant (Wii U, S5 b48cfd4 `ECommerceSOAP.js:90-139`):**
- Common header, then `ServiceStandbyMode`, `AccountStatus` R, the 8 `ServiceURLs`, `IVSSyncFlag` false, `CountryAttribits` 12.
- **No** AccountId, Balance, EulaVersion, Country, Region, AccountAttributes or TIV.
- Cross-check, the real 3DS system-level response (X2, observed): common header, `ServiceStandbyMode`, `AccountStatus` R, the 8 ServiceURLs, **no IVSSyncFlag or CountryAttribits**.
- S7 (`nusserver.py:204-222`) emits the same minimal form as X2.

**Error variant** (S1 `templates/ecs/getAccountStatusError.xml:1`; S3 `ecs.py:162-202`):
```xml
<GetAccountStatusResponse xmlns="urn:ecs.wsapi.broadon.com">
  <Version>2.0</Version><DeviceId/><MessageId/><TimeStamp/>
  <ErrorCode>903</ErrorCode><ErrorMessage>IAS - Invalid device token</ErrorMessage>
  <ServiceStandbyMode>false</ServiceStandbyMode>
  <AccountId/><AccountStatus>R</AccountStatus><EulaVersion>0</EulaVersion><Country/><Region/>
  <ServiceURLs>... same 8 ...</ServiceURLs>
  <IVSSyncFlag>false</IVSSyncFlag>
</GetAccountStatusResponse>
```
- Codes used: **902** "IAS - Account Id is not registered" (AccountId mismatch) and **903** "IAS - Invalid device token" (no DeviceToken in the request).
- S1 relies on 903 to push a fresh console into IAS GetChallenge, then Register (S3 test name `test_get_account_status_creates_new_client_and_requests_registration`). server-impl (3DS). The exact codes Nintendo used are not confirmed by this cluster.

**Behaviour notes:**
- 3DS: it deletes installed tickets that are **not** in the TIV list and downloads missing ones. Titles then disappear from HOME. "THIS DOES NOT AFFECT THE WIIU" (S4 `docs/provenance.md`, upstream README).
- 3DS: an AccountId different from the console's own triggers IAS SetIVSData. IVSSyncFlag=true triggers IAS ReportIVSSync (S5 0e2615a `src/ctr/routes/ecs.js:40,88`).

### 4.2 AccountListETicketIds. Confidence: server-impl (3DS: S1/S2/S3/S6; Wii U: S5 2018 b48cfd4)
**Request fields read:** `ecs:DeviceId`, `ecs:MessageId`; S6 also reads `ecs:AccountId` (`ECS/account.php:35-38`).

**Response** (S1 `templates/ecs/accountListETicketIds.xml:1`; S5 b48cfd4 `ECommerceSOAP.js:179-201`; S4 ctr `src/ctr/routes/ecs.js:102-126`):
```xml
<AccountListETicketIdsResponse xmlns="urn:ecs.wsapi.broadon.com">
  <Version>2.0</Version><DeviceId/><MessageId/><TimeStamp/><ErrorCode>0</ErrorCode>
  <ServiceStandbyMode>false</ServiceStandbyMode>
  <TIV>{ticketId}.{version}</TIV>   <!-- repeated; same list as GetAccountStatus -->
</AccountListETicketIdsResponse>
```
S4 dropped this method for Wii U (only GetAccountStatus and AccountGetETickets are handled; `src/wup/routes/ecs.js:33-153`), while S5 2018 answered it for Wii U.

### 4.3 AccountGetETickets. Confidence: server-impl (3DS: S1/S2/S3; **Wii U: S5 2019 / S4**, "Now can serve titles")
**Request fields read:**
- `ecs:DeviceId`, `ecs:MessageId`.
- `ecs:TicketId`: decimal ticket ID with no `.version`. S1 formats it with `'{:016x}'.format(int(...))` (`ecs.py:98-103`).
  - S1/S3 assume a single TicketId.
  - S5/S4 Wii U code does `data.get('ecs:TicketId')[0]` with the comment "THERE CAN BE MULTIPLE TICKET IDS. NEED TO SUPPORT LOOPING OVER THEM ALL" (S4 `src/wup/routes/ecs.js:111`). So TicketId can repeat in one request (Wii U). inferred.
- `ecs:DeviceCert`: base64 device certificate. S1 extracts the console ID as 8 ASCII hex characters at byte offset `0xC6..0xCE` of the decoded cert (`ecs.py:109-113`; S3 `_extract_device_cert_console_id`, `ecs.py:134-149`). That offset is the hex part of the cert name after a 2-character prefix in an ECC-signed (0x10005) cert. Applying it to Wii U `NG%08x` names is inferred.

**Response** (S1 `templates/ecs/getAccountETickets.xml:1`; S4 `src/wup/routes/ecs.js:126-147`; S5 0e2615a `src/wup/routes/ecs.js:114-140`):
```xml
<AccountGetETicketsResponse xmlns="urn:ecs.wsapi.broadon.com">
  <Version>2.0</Version><DeviceId/><MessageId/><TimeStamp/><ErrorCode>0</ErrorCode>
  <ServiceStandbyMode>false</ServiceStandbyMode>
  <ETickets>base64(ticket)</ETickets>       <!-- repeated, one per ticket -->
  <Certs>base64(CA00000003 cert, 1024 bytes, sig type 0x10003, issuer "Root")</Certs>
  <Certs>base64(XS0000000c cert, 768 bytes, sig type 0x10004, issuer "Root-CA00000003")</Certs>
</AccountGetETicketsResponse>
```
- Certs here are ordered **CA, then XS** (the reverse of S7's NUS order).
- **Certs are platform-specific.** I decoded both sets (public CA material):
  - Wii U pair: PretendoNetwork/SOAP `src/wup/routes/ecs.js` lines 131-135 at 0e2615a (also d54ff3e). S4 moved them out of the code: `Certs` is read from the JSON array file `$SOAP_ECS_CERTS_FILE` (default `/app/src/titles/ecs-certs.json`) and is `[]` if the file is missing (S4 `src/wup/routes/ecs.js:143`).
  - 3DS pair: S1 `templates/ecs/getAccountETickets.xml` (inline in the template).
  - Both pairs have the same names (CA00000003 / XS0000000c) but **different RSA moduli** (Wii U CA modulus starts `977242fa…`, 3DS `b279c9e2…`).
- Ticket bytes:
  - S4/S5 (Wii U) send the operator's `title.tik` file unchanged, base64.
  - S1/S3 (3DS) patch a template ticket (`basetik.bin`): ticket ID at 0x1D0 (8 bytes), console ID at 0x1D8 (4), title ID at 0x1DC (8), account ID at 0x21C (4; the decimal account ID string is parsed as hex).
  - S2 also writes the title version at 0x1E6 (2) taken from the TMD, and prefers a real `cdn/<tid>/title.tik` (`ecs.py:123-168`).
- DLC: S1 serves `ownedTicket` items from `basetik_licence.bin` and **deletes the owned record after delivery** ("one time licence", `ecs.py:170-172`).

### 4.4 AccountCheckBalance / CurrencyAccountsCheckBalance. Confidence: server-impl (3DS: S1/S2/S3)
**Request fields read:** `ecs:DeviceId`, `ecs:MessageId` (`ecs.py:176-191`).

**Response** (S1 `templates/ecs/accountCheckBalance.xml:1`; the element name is `AccountCheckBalanceResponse` or `CurrencyAccountsCheckBalanceResponse`):
```xml
<AccountCheckBalanceResponse xmlns="urn:ecs.wsapi.broadon.com">
  <Version>2.0</Version><DeviceId/><MessageId/><TimeStamp/><ErrorCode>0</ErrorCode>
  <ServiceStandbyMode>false</ServiceStandbyMode>
  <Balance><Amount>{int}</Amount><Currency>CREDIT</Currency></Balance>
</AccountCheckBalanceResponse>
```
For CurrencyAccountsCheckBalance, S1 returns the same single `Balance`. A real multi-currency list structure is **unknown**.

### 4.5 GetTaxes. Confidence: server-impl (3DS, S1/S2/S3; whether it works on console is not demonstrated)
**Request fields read:**
- `ecs:DeviceId`, `ecs:MessageId`.
- `ecs:Items`, used as a **scalar** item ID: `item.objects.get(id=...['ecs:Items'])` (S1 `ecs.py:192-201`); S3 uses `int(raw_item_id)` (`ecs.py:354-359`). A nested `<ecs:Items><ecs:ItemId>` would break both. So the 3DS presumably sends a single scalar `ecs:Items`. inferred, unverified.

**Response** (S1 `templates/ecs/getTaxes.xml:1`):
```xml
<GetTaxesResponse xmlns="urn:ecs.wsapi.broadon.com">
  <Version>2.0</Version><DeviceId/><MessageId/><TimeStamp/><ErrorCode>0</ErrorCode>
  <ServiceStandbyMode>false</ServiceStandbyMode>
  <LocationTaxes>
    <TaxLocationId>71662</TaxLocationId>
    <Description>{country}</Description>
    <ItemTaxes>
      <ItemId>{item id}</ItemId>
      <TaxCategory>DD</TaxCategory>
      <TotalTax>0.00</TotalTax>
      <PreTaxAmount>{price}.00</PreTaxAmount>
      <AfterTaxAmount>{price}.00</AfterTaxAmount>
      <Taxes><TaxType>VAT</TaxType><TaxAmount>0.00</TaxAmount><TaxRate>0.0</TaxRate></Taxes>
      <Discounts>0</Discounts>
    </ItemTaxes>
    <TaxGrandTotal>0.00</TaxGrandTotal>
    <PreTaxGrandTotal>{price}.00</PreTaxGrandTotal>
    <AfterTaxGrandTotal>{price}.00</AfterTaxGrandTotal>
    <DiscountsTotal>0.00</DiscountsTotal>
    <Currency>CREDIT</Currency>
    <TaxExcluded>true</TaxExcluded>
  </LocationTaxes>
</GetTaxesResponse>
```
`TaxLocationId` 71662 and `TaxCategory` DD look copied from a real response, but their origin is not documented.

### 4.6 DeleteSavedCard. Confidence: server-impl (3DS: S1/S2/S3, S6)
**Request fields read:** `ecs:DeviceId`, `ecs:MessageId`; S6 also reads `ecs:AccountId`. S1 logs "Synchronizing", meaning the 3DS calls it during its sync sequence.

**Response:**
- S1 `templates/ecs/deleteSavedCard.xml:1`: generic header plus `ServiceStandbyMode`.
- S6 `ECS/account.php:47` adds `<AccountId>` but declares `xmlns="urn:ias.wsapi.broadon.com"`, probably a bug.

### 4.7 GetStandbyMode. Confidence: server-impl (3DS: S1/S2/S3)
**Request fields read:** `ecs:DeviceId`, `ecs:MessageId`.

**Response:** generic header plus `<ServiceStandbyMode>false</ServiceStandbyMode>` only, as `GetStandbyModeResponse` (it reuses `deleteSavedCard.xml`; `ecs.py:82-90`). No extra fields.

### 4.8 Not implemented by any server in this cluster
AccountDeleteTitleETickets, **AccountGetETicketDetails**, **AccountListPurchaseHistory**, **AccountPurchaseTitle**, **AccountReplenishment**, **CheckECard**, DownloadExpressETicket, **GetCountryAttributes**, **GetPurchaseInfo**, **GetTaxLocation**, **GetWalletInfo**: **unknown** from this cluster.
On 3DS, purchases go through the Ninja JSON API (S1 `api/views.py:262-330`, `transaction_result` with `ticket_id` decimal) rather than SOAP AccountPurchaseTitle.

---

## 5. CAS (CatalogingSOAP, `urn:cas.wsapi.broadon.com`)

Only S1/S2/S3 implement CAS, and only for 3DS.
S5 2018 had empty Wii U stubs for `ListTitlesEx()` and `ListContentSetsEx()` (b48cfd4 `SOAP/services/CatalogingSOAP.js:8-12`). That weakly suggests the author saw those two calls from the Wii U, but nothing was emitted. Wii U: unknown.

### 5.1 ListTitlesEx. Confidence: server-impl (3DS)
**Request fields read:** `cas:DeviceId`, `cas:MessageId`, `cas:TitleId` (a single 16-hex-digit title ID, matched against DB `tid`; S1 `cas.py:23-30`).

**Response** (S1 `templates/cas/listTitlesEx.xml:1`):
```xml
<ListTitlesExResponse xmlns="urn:cas.wsapi.broadon.com">
  <Version>2.0</Version><DeviceId/><MessageId/><TimeStamp/><ErrorCode>0</ErrorCode>
  <ListResultTotalSize>1</ListResultTotalSize>
  <Titles>
    <TitleId>{tid}</TitleId>
    <Attributes><Name>MaxUserFileSize</Name><Value>{size}</Value></Attributes>
    <Attributes><Name>Version</Name><Value>{version}</Value></Attributes>
  </Titles>
</ListTitlesExResponse>
```
There is no `ServiceStandbyMode` in CAS responses.

### 5.2 ListItems. Confidence: server-impl (3DS)
**Request fields read:** `cas:DeviceId`, `cas:MessageId`, `cas:TitleId`, `cas:AttributeFilters`.
- AttributeFilters is a repeated element, each with `cas:Name` and `cas:Value`.
- If a 4th filter (index 3) exists it must be `cas:Name` = `sys.ItemCode`, and its `cas:Value` selects a single item (S1 `cas.py:31-47`; S3 `cas.py:54-64`).
- So the 3DS sends at least 3 fixed AttributeFilters, plus `sys.ItemCode` when it asks for one item. The first three names are not recorded.

**Response** (S1 `templates/cas/listItems.xml:1` plus `templates/components/item.xml:1`):
```xml
<ListItemsResponse xmlns="urn:cas.wsapi.broadon.com">
  <Version>2.0</Version><DeviceId/><MessageId/><TimeStamp/><ErrorCode>0</ErrorCode>
  <ListResultTotalSize>{n}</ListResultTotalSize>
  <Items>                                  <!-- repeated -->
    <TitleId>{tid}</TitleId>
    <Contents><TitleIncluded>true</TitleIncluded></Contents>
    <Attributes><Name>TitleVersion</Name><Value>{ver}</Value></Attributes>
    <Attributes><Name>InitialPurchaseOnly</Name><Value>false</Value></Attributes>
    <Attributes><Name>sys.ItemCode</Name><Value>{itemcode}</Value></Attributes>
    <Prices>
      <ItemId>{item id}</ItemId>
      <Price><Amount>{int}</Amount><Currency>CREDIT</Currency></Price>
      <Limits><Limits>{n}</Limits><LimitKind>CR</LimitKind></Limits>
      <LicenseKind>SERVICE</LicenseKind>
    </Prices>
  </Items>
</ListItemsResponse>
```
This is the in-game DLC item path, used together with ECS GetTaxes (4.5) and AccountGetETickets with `basetik_licence.bin` (4.3).

### 5.3 Not implemented by any server in this cluster
GetContentSizes, GetCountryMigrateAttributes, GetMessages, ListCashReplenishAmounts, ListContentSetGroups, ListContentSets, ListContentSetsEx (empty stub in S5 2018), ListECardItemPricings, ListECardItems, ListPointsPricings, ListTitles: **unknown**.

---

## 6. Wii U-specific findings (summary)

1. Hosts are `{ecs,ias,cas,nus,ccs}.wup.shop.nintendo.net` plus CDNs `ccs.cdn.wup.shop.nintendo.net` and `nus.cdn.wup.shop.nintendo.net` (S4 `src/wup/routes/ecs.js:67-100`; S7 `nuscommon.py:290-300`).
   - CCS GET paths: S4 serves `/ccs/download/<TID16HEX>/tmd[.<ver>]` on `ccs.wup.shop` (`src/wup/routes/ccs.js:5-39`). On `ccs.cdn.wup.shop` it serves `/ccs/download/<TID>/<contentid>` (mapped to `<contentid>.app`) and `/ccs/download/<TID>/<contentid>.h3` (`src/wup/routes/ccs-cdn.js:5-38`).
   - S4 maps TID high words `00050000` (title), `0005000E` (patch), `0005000C` (aoc).
2. Wii U GetAccountStatus has `ecs:ServiceLevel` = `SHOP` (eShop) or `SYSTEM` (system/NIM). The SYSTEM reply is the reduced form (S5 2018). `CountryAttribits` = 12 on Wii U vs 15 on 3DS.
3. The 3DS TIV-pruning side effect does not apply to Wii U (S4 provenance).
4. Wii U ticket IDs have high 16 bits `0x0005` (from S5's hard-coded IDs). 3DS IDs use `0x0004`.
5. Wii U AccountGetETickets needs the **Wii U** CA00000003/XS0000000c pair, which differs from the 3DS pair (decoded; see 4.3). S7's claim that the pairs are the same contradicts this.
6. The XML declaration is mandatory (S5 2018 comment, Wii U NUS).
7. Wii U NUS supports vWii via `nus:VirtualDeviceType=7`, with a separate title list and hash (S7).
8. Wii U IAS: SetIVSData is called with a constant 16-byte base64 blob (S5 2018). S4's GetChallenge handler uses the wrong prefix and namespace and should not be trusted.
9. The shopdeck-family User-Agent checks would reject the Wii U UAs (`EVL EC 040800 Sep 18 2012 20:20:02`, `EVL NUP ...`; X1).
10. NUS GetSystemUpdate TitleVersion children for Wii U: servers send FsSize/TicketSize(848)/TMDSize. X1 says type 5 uses TicketSize/TMDSize/**RawSize** and no FsSize.

## 7. Coverage table

| Method | Implemented by | Platform evidence | Confidence |
|---|---|---|---|
| NUS GetSystemTitleHash | S2, S5'18, S6, S7 | 3DS + Wii U | server-impl |
| NUS GetSystemUpdate | S2, S5'18, S7 | 3DS + Wii U | server-impl (Wii U child fields conflict with X1) |
| NUS GetSystemCommonETicket | S7 | 3DS (+ Wii U claimed) | server-impl (3DS); Wii U certs suspect |
| IAS GetChallenge | S1/S2/S3, S6, S4 | 3DS; Wii U unreliable | server-impl (3DS) |
| IAS Register | S1/S2/S3 | 3DS | server-impl |
| IAS GetRegistrationInfo | S1/S2/S3, S6 | 3DS | server-impl |
| IAS Unregister | S1/S2/S3 | 3DS | server-impl |
| IAS SetIVSData | S1/S2/S3, S6, S5'18 | 3DS + Wii U | server-impl |
| IAS SetCountry | S1/S2/S3 | 3DS | server-impl (header only) |
| IAS ReportIVSSync | none (trigger noted) | 3DS | inferred |
| IAS AccountTransfer, AgreeEULA, CheckECard, DeleteExternalAccount, GetAccountAttributesByProfile, GetIVSData, SetExternalAccount | none | -- | unknown |
| ECS GetAccountStatus | all | 3DS + Wii U | server-impl; X2 observed (3DS system level) |
| ECS AccountListETicketIds | S1/S2/S3, S5'18, S4-ctr, S6 | 3DS + Wii U | server-impl |
| ECS AccountGetETickets | S1/S2/S3, S4/S5'19 | 3DS + Wii U | server-impl |
| ECS AccountCheckBalance | S1/S2/S3 | 3DS | server-impl |
| ECS CurrencyAccountsCheckBalance | S1/S2/S3 | 3DS | server-impl (structure probably simplified) |
| ECS GetTaxes | S1/S2/S3 | 3DS | server-impl (unverified on console) |
| ECS DeleteSavedCard | S1/S2/S3, S6 | 3DS | server-impl (header only) |
| ECS GetStandbyMode | S1/S2/S3 | 3DS | server-impl (header only) |
| ECS AccountDeleteTitleETickets, AccountGetETicketDetails, AccountListPurchaseHistory, AccountPurchaseTitle, AccountReplenishment, CheckECard, DownloadExpressETicket, GetCountryAttributes, GetPurchaseInfo, GetTaxLocation, GetWalletInfo | none | -- | unknown |
| CAS ListTitlesEx | S1/S2/S3 (S5'18 empty stub) | 3DS | server-impl |
| CAS ListItems | S1/S2/S3 | 3DS | server-impl |
| CAS GetContentSizes, GetCountryMigrateAttributes, GetMessages, ListCashReplenishAmounts, ListContentSetGroups, ListContentSets, ListContentSetsEx, ListECardItemPricings, ListECardItems, ListPointsPricings, ListTitles | none | -- | unknown |
