# cleaninty: 3DS eShop SOAP client (wire-format notes)

## 0. Source and provenance

- Repo: https://github.com/luigoalma/cleaninty (cloned read-only to
  `/home/user/pretendonetwork/luigoalma__cleaninty`, commit `6171591ace81e3029faa32132fd2a5da09d11597`, 2026-02-03, setup.cfg version 0.1.3).
  Paths below are relative to `src/cleaninty/` unless they say otherwise.
- What it is: a Python PC tool that pretends to be a 3DS (CTR) and talks to the **real** Nintendo 3DS SOAP servers
  (ECS/IAS/CAS/NUS). It powers the community "SOAP transfer" / eShop region change workflow
  (README; https://wiki.hacks.guide/wiki/3DS:Cleaninty). It is 3DS-only. README: "can be expanded for WiiU in the future".
  The `cafe/` package (Wii U) only has OTP/NGCert/APCert helpers and no SOAP code.
- The request builders mirror the 3DS NIM sysmodule (EC library "EC 4.6.0"). Code comments mention "NIM reversal" and
  "executable binary" (e.g. `ctr/soap/ecs.py:163,187`), and some fields were added "from observation of a request response dump"
  (`ctr/soap/ecs.py:187`, `ctr/soap/nus.py:255`).
- Derived project: https://github.com/bluehaxreloaded/soap-cat (cloned to `/home/user/pretendonetwork/bluehaxreloaded__soap-cat`).
  It is a Discord bot that imports cleaninty. It adds **no new SOAP methods or formats**. It confirms that error 602 is
  the "sticky legacy titles block region change" case (`main.py:479-490`, `main.py:746-750`).
- GitHub issues for cleaninty: none exist (checked https://github.com/luigoalma/cleaninty/issues). There are no XML dumps in the repo.
  Every XML example below is **reconstructed from cleaninty's builder and parser code**, not from a capture.

### Confidence labels used here
- **observed (live)**: cleaninty builds or parses it, **and** a CLI command (`ctr/_main.py`) runs it against the real Nintendo
  3DS servers. These are known to work in practice: SysTransfer, EShopRegionChange, ETickets and similar commands
  are widely used.
- **observed (client-RE, not exercised)**: cleaninty has a builder or parser reverse-engineered from NIM, but no CLI command
  calls it. Element names are probably right, but it has never been proven against the live server. Some of these have bugs (see §12).
- **unknown**: cleaninty does not implement it.

All of this is **3DS (CTR, device type 4)** data. For Wii U (WUP, device type 5) treat it as **inferred by analogy**:
the kinnay wiki says both use the same `urn:*.wsapi.broadon.com` services with the EC library (`EVL EC 040800 ...` on Wii U).

---

## 1. Transport

| Item | Value | Source |
|---|---|---|
| ECS URL (3DS) | `https://ecs.c.shop.nintendowifi.net/ecs/services/ECommerceSOAP` | `ctr/soap/manager.py:40` |
| IAS URL (3DS) | `https://ias.c.shop.nintendowifi.net/ias/services/IdentityAuthenticationSOAP` | `ctr/soap/manager.py:41` |
| CAS URL (3DS) | `https://cas.c.shop.nintendowifi.net/cas/services/CatalogingSOAP` | `ctr/soap/manager.py:42` |
| NUS URL (3DS) | `https://nus.c.shop.nintendowifi.net/nus/services/NetUpdateSOAP` | `ctr/soap/manager.py:43`, `ctr/soap/nus.py:185` |
| URL override | After `ecs:GetAccountStatus`, the client replaces its URLs with the `ServiceURLs` it returns | `ctr/soap/ecs.py:661-666`, `ctr/soap/helpers.py:26` |
| HTTP method | POST, HTTP/1.1 (pycurl `CURL_HTTP_VERSION_1_1`) | `connection.py:54`, `nintendowifi/soapenvelopebase.py:365` |
| TLS | Custom CA (`_ca_id_path(3)`) plus the CTR common **client certificate** (key pair). Real servers require the client cert | `ctr/soap/manager.py:424-429`, `ctr/ssl/_ssl_certs.py:22-55` |

HTTP request headers, in this order (`nintendowifi/soapenvelopebase.py:127-132`):
```
User-Agent: CTR EC 040600 Mar 14 2012 13:32:39        (shop: ECS/IAS/CAS)
User-Agent: CTR NUP 040600 Mar 14 2012 13:32:39       (system/NUS level)
Connection: Keep-Alive                                 ("close" if keepalive disabled)
Accept-Charset: UTF-8
Content-type: text/xml; charset=utf-8
SOAPAction: urn:{svc}.wsapi.broadon.com/{Method}       (no quotes; svc = ecs|ias|cas|nus)
```
UA source: `ctr/soap/manager.py:28` (`f'CTR {"NUP" if nup_agent else "EC"} 040600 Mar 14 2012 13:32:39'`), `ctr/soap/nus.py:167`.
The UA type follows the "service level": `CtrSoapManager(device, nup_agent)`. With `nup_agent=True` the level is SYSTEM and the UA is NUP.
With `False` the level is SHOP and the UA is EC (`ctr/soap/manager.py:24-34`). Every CLI command uses the SHOP level (EC UA).

**Server-side implication:** route by URL path (`/ecs/services/ECommerceSOAP` etc.) and/or `SOAPAction`. The method name is in
both the SOAPAction and the first child of `SOAP-ENV:Body`.

---

## 2. Request envelope (exact text cleaninty emits)

Template (`nintendowifi/soapenvelopebase.py:48-63`):
```xml
<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"
                   xmlns:SOAP-ENC="http://schemas.xmlsoap.org/soap/encoding/"
                   xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
                   xmlns:xsd="http://www.w3.org/2001/XMLSchema"
                   xmlns:{svc}="urn:{svc}.wsapi.broadon.com">
<SOAP-ENV:Body>
<{svc}:{Method} xsi:type="{svc}:{Method}RequestType">
<{svc}:Version>{2.0|1.0}</{svc}:Version>
<{svc}:MessageId>EC-{DeviceId}-{step}</{svc}:MessageId>
...common header elements (one per line)...
...method-specific elements (concatenated, NO newlines between them)...
</{svc}:{Method}>
</SOAP-ENV:Body>
</SOAP-ENV:Envelope>
```
- `Version`: `2.0` for ECS, IAS and CAS; `1.0` for NUS (`version2=False` in every NUS class, `ctr/soap/nus.py:209,237,299`; `soapenvelopebase.py:120`).
- `MessageId`: `EC-{DeviceId}-{boot time in microseconds}`. On 3DS the last part is "current boot time in ticks converted to microseconds"
  (`nintendowifi/soapsessionmanager.py:49-54`, `ctr/boottimeemu.py`, `ctr/soap/manager.py:340-342`). The NUS stub uses `0` (`ctr/soap/nus.py:97-99`).
  A server should treat it as opaque and echo it.

### 2.1 Common header elements: order and which service gets them
(`nintendowifi/soapenvelopebase.py:153-241`; always in this order)

| # | Element | ECS | IAS | CAS | NUS | Format / notes |
|---|---|---|---|---|---|---|
| 1 | `DeviceId` | yes | yes | yes | yes | **decimal** `(deviceType<<32) \| consoleDeviceId`. 3DS: `device_id \| (4 << 32)` (`ctr/soap/manager.py:338`). Example: console id 0x12345678 gives `17485289080`. New 3DS consoles have bit 0x80000000 set in the 32-bit id (`ctr/simpledevice.py:490-491`) |
| 2 | `DeviceToken` | if registered | if registered | if registered | **never** | `ST-{token}` or `WT-{md5hex(token)}` (§3) |
| 3 | `AccountId` | if known | if known | if known | **never** | decimal integer |
| 4 | `ApplicationId` | if set | no | if set | no | **lowercase** 16-digit hex, `{:016x}` (`soapenvelopebase.py:173`) |
| 5 | `TIN` | if set | no | if set | no | decimal |
| 6 | `Region` / NUS: **`RegionId`** | yes | yes | yes | yes | `JPN`, `USA`, `EUR`, `CHN`, `KOR`, `TWN` (§10) |
| 7 | `Country` / NUS: **`CountryCode`** | yes | yes | yes | yes | ISO 3166-1 alpha-2 uppercase, e.g. `US` |
| 8 | `VirtualDeviceType` | if set | if set | if set | if set | never set on 3DS. Comment: "seen on the Wii U for vWii", value 7 (`soapenvelopebase.py:197-202`, `soapsessionmanager.py:137-142`). **Wii U hint** |
| 9 | `Language` | yes | yes | yes | yes | lowercase 2 letters, e.g. `en` |
| 10 | `SerialNo` | yes | no | no | yes | console serial (from SecureInfo) |
| 11 | `SessionHandle`, `ServiceTicket`, `ServiceId` | only if session handle and ticket exist | no | no | no | "they never happen in EC 4.6 on 3ds at least" (`soapenvelopebase.py:216-233`). Always None in CtrSoapManager (`manager.py:403-413`) |
| 12 | `Age` | no | no | if set | no | "still not sure what Age is". Session-only u8 (`soapenvelopebase.py:235-241`, `soapsessionmanager.py:107-114`). Always None in CtrSoapManager (`manager.py:379-381`) |

Note: IAS gets **no** `SerialNo` header. IAS Register/Unregister/AccountTransfer put the serial in a **body** element named `SerialNumber`.

### 2.2 ApplicationId / TIN values cleaninty uses (these work against the live servers)
`ctr/soap/helpers.py:191-224`:

| App | ApplicationId | TIN |
|---|---|---|
| NIM | `0004013000002c02` | `1234` |
| eShop app JPN/USA/EUR/KOR/TWN | `0004001000020900` / `...21900` / `...22900` / `...27900` / `...28900` | `56789` |
| System Transfer JPN/USA/EUR/KOR/TWN | `0004001000020a00` / `...21a00` / `...22a00` / `...27a00` / `...28a00` | `1111` |

CAS `GetContentSizes` requires ApplicationId and TIN ("its a must!", `ctr/soap/cas.py:51`). Compare kinnay CAS errors 1703/1710/1711.

---

## 3. Identity / token model and session flows

### 3.1 Tokens (`ctr/soap/manager.py:79-110`, `ctr/soap/manager.py:344-357`, `nintendowifi/soapsessionmanager.py:63-77`)
- IAS `GetRegistrationInfo`, `Register` and `AccountTransfer` return `<DeviceToken>`. cleaninty stores the **raw text** as the "ST token".
- In later requests the header is `<svc:DeviceToken>ST-{token}</svc:DeviceToken>` or `<svc:DeviceToken>WT-{md5(token).hexdigest()}</svc:DeviceToken>`.
  The WT token is the **lowercase hex MD5 of the ASCII ST token** (`manager.py:98`, docstring `soapsessionmanager.py:74-76`).
  So the server returns the token **without** the `ST-` prefix, and the client adds `ST-`/`WT-`.
- Which token each method uses (3rd constructor arg `use_st_token`; True means ST):
  - IAS: GetChallenge **WT**, GetRegistrationInfo ST, Register ST, Unregister ST, AccountTransfer ST, MoveAccount ST, SetIVSData ST,
    GetIVSData ST, ReportIVSSync ST, SetCountry ST, SetExternalAccount ST, DeleteExternalAccount ST, GetAccountAttributesByProfile **WT**.
  - ECS: AccountListETicketIds ST, AccountListPurchaseHistory ST, AccountGetETicketDetails ST, AccountGetETickets ST,
    AccountCheckBalance **WT**, CheckECard ST, CurrencyAccountsCheckBalance **WT**, AccountDeleteTitleETickets ST, DeleteSavedCard ST,
    DownloadExpressETicket ST, GetAccountStatus ST, GetStandbyMode **WT**, GetWalletInfo ST.
  - CAS: all **WT**. NUS: no token.
  - **Server implication:** accept both forms. Look up the device by `ST-` token, or by `WT-` = md5 of the stored token.
- The ninja REST server (not SOAP) gets the raw ST token as `device_token` plus `device_account` = AccountId (`ctr/ninja.py:93-117`).
- Before first registration the client has no token and no AccountId, so neither header element is sent (`soapenvelopebase.py:158-169`).

### 3.2 Account status letters (`ecs:GetAccountStatus` → `AccountStatus`)
`ctr/soap/manager.py:278-294`, `ctr/soap/helpers.py:94-109`:
- `U` = unregistered (no eShop account). Client then calls GetChallenge + `Register`.
- `R` = registered.
- `T` = registered via account transfer.
- `P` = pending transfer. Client then calls GetChallenge + `AccountTransfer` and the status becomes `T`.
- Any other value makes the client raise "Unknown account status indicator" (`helpers.py:108-109`).

### 3.3 Session init flow (`ctr/soap/helpers.py:52-119`, `CtrSoapSessionInit`). observed (live)
1. `ecs:GetAccountStatus`, then update URLs from `ServiceURLs`.
2. If `ErrorCode` is **902 or 903**: call `ias:GetChallenge`, then `ias:GetRegistrationInfo(challenge)`.
   - GetRegistrationInfo `ErrorCode 901` ("IAS - Device Id is not registered") means unregistered (status U).
   - `DeviceTokenExpired=true`: set the device country to the returned `Country`, then GetChallenge + `ias:Register`, and store the new token.
   - Otherwise store the token, AccountId and Country with status `R`.
   - Then call `ecs:GetAccountStatus` again.
3. Else, if `ErrorCode != 901`, any non-zero code is fatal. **901 must pair with AccountStatus `U`** or the client raises "Invalid combination"
   (`ctr/soap/ecs.py:642-644`).
4. Branch on AccountStatus: `P` → AccountTransfer; `U` → Register; `R`/`T` → keep.
5. `ecs:GetAccountStatus` again, and read `IVSSyncFlag`.

Inferred meaning for a server: an unregistered device gets `ErrorCode 901` + `AccountStatus U`. A request whose DeviceToken is
missing, unknown or stale for a registered device gets 902 or 903, which makes the client re-fetch the token through GetRegistrationInfo.
The code does not name 902 vs 903.

`CtrSoapCheckRegister` (`helpers.py:20-49`) runs the same first half without registering. It is used by CheckReg, EShopDelete and EShopRegionChange.

### 3.4 IVS (movable.sed backup) flow (`ctr/soap/helpers.py:122-183`, `CtrSoapSessionConnect`). observed (live)
- `GetAccountStatus.IVSSyncFlag == true` means the server holds IVS data the console should pull (for example after a system transfer):
  - `ias:GetIVSData`. If there is no data and the flag is set, call `ias:ReportIVSSync`.
  - If there is data, import it, then call `ias:ReportIVSSync` (clears the flag).
- Flag false, the movable.sed is signed, and status is R or T: if the local IVS differs from the last synced copy, call `ias:SetIVSData`.
- IVS blob = **0x130 bytes**: 0x10 AES-CMAC (also used as CBC IV) + 0x120 AES-CBC-encrypted movable.sed
  (`ctr/movablesed.py:164-252`). It is sent and received as base64. A server just stores it opaquely per account.

### 3.5 System transfer (account move) flow (`ctr/_main.py:80-118`). observed (live)
1. Both consoles run SessionConnect with the System Transfer ApplicationId and TIN.
2. Source calls `ias:MoveAccount(TargetDeviceId, TargetAccountId, TargetDeviceToken, CheckOnly=true)`, then the same call without CheckOnly.
3. Next session: the target's GetAccountStatus returns `P` → `AccountTransfer` → status `T`, and IVSSyncFlag makes it pull the source's IVS.
   This step is inferred from the helpers flow plus the "post transfer connect, import_remote_ivs" comment (`helpers.py:121`).

`LastTransfer` command (`ctr/_main.py:183-234`): `ias:GetAccountAttributesByProfile(Profile=MOVE_ACCT)` returns
`MoveAccountTimes` and `MoveAccountLastMovedDate` (ms since epoch). cleaninty assumes a **7-day cooldown** (`_main.py:210`).

### 3.6 eShop deletion / region change (`ctr/_main.py:310-440`). observed (live)
- `ias:Unregister` can fail with **434**. cleaninty calls this a "Virtual account link!" (eShop account linked through an NNID).
  It then opens a ninja session expecting ninja error 3136, reconnects, and retries Unregister (`_main.py:310-348`).
- After region change, the session connect (GetAccountStatus → `Register` for status U) can fail with **602**:
  "This console has titles attached to it on a different region … System transfer to another console is needed"
  (`_main.py:423-435`). The code does not say which call returns 602. Register is the likely one (inferred).

---

## 4. Response envelope and parser rules (what a server MUST emit for this client)

Parser: `nintendowifi/soapenvelopebase.py:387-407`, `xml_helper.py`.
- Namespaces are matched by URI, so prefixes are free: `http://schemas.xmlsoap.org/soap/envelope/` for Envelope/Body, and
  `urn:{svc}.wsapi.broadon.com` for the response element and **all** its children (default `xmlns` works).
- The response element must be a direct child of `Body`, named `{Method}Response`.
- Common fields, all direct children of the response element:
  - `TimeStamp`: optional integer, **milliseconds since Unix epoch** (`_main.py:207`).
  - `ErrorCode`: **required** decimal integer. 0 means OK.
  - `ErrorMessage`: optional string.
  - `ServiceStandbyMode`: boolean. **REQUIRED for every ECS response** (optional flag is `self._sub_name != 'ecs'`, `soapenvelopebase.py:400`),
    optional for IAS, CAS and NUS. ECS feeds it into the "service standby" state.
  - `Version`, `DeviceId`, `MessageId` are **not read** by cleaninty. Real servers echo them (kinnay wiki SOAP-Services.md, shopdeck templates).
- Booleans: only `true`/`false`/`1`/`0` are accepted (`soapenvelopebase.py:376-385`).
- Integers: `int(text, base)`. Empty text means 0. TitleIds in responses are parsed as **base 16** (`_xml_get_u64_base16_element`).
- Base64 is decoded with `'==='` appended, so missing padding is tolerated (`xml_helper.py:46-51`).
- **No whitespace inside container elements.** Containers (Balance, ServiceURLs, ETicketInfos, …) must have `element.text is None`,
  otherwise it raises "Element with unexpected text" (`xml_helper.py:23-26`). So emit compact XML with no pretty-printing.
  Leaf elements must have no children (`xml_helper.py:19-21`).
- Only **direct children** are searched (`./urn:Tag`). Repeated elements are found with `iterfind`, so order does not matter.
- On HTTP status other than 200 the client raises "Bad HTTP response". SOAP errors go in `ErrorCode` with HTTP 200.

Minimal ECS response that this parser accepts (reconstructed, not a capture):
```xml
<?xml version="1.0" encoding="utf-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><soapenv:Body><GetStandbyModeResponse xmlns="urn:ecs.wsapi.broadon.com"><Version>2.0</Version><DeviceId>17485289080</DeviceId><MessageId>EC-17485289080-123456789</MessageId><TimeStamp>1700000000000</TimeStamp><ErrorCode>0</ErrorCode><ServiceStandbyMode>false</ServiceStandbyMode></GetStandbyModeResponse></soapenv:Body></soapenv:Envelope>
```

---

## 5. IAS (IdentityAuthenticationSOAP). `ctr/soap/ias.py`

cleaninty comment: "no IAS commands left to add" (`ias.py:12`). Its IAS set from 3DS NIM is:
GetChallenge, GetRegistrationInfo, Register, Unregister, AccountTransfer, **MoveAccount**, SetIVSData, GetIVSData, ReportIVSSync,
SetCountry, SetExternalAccount, DeleteExternalAccount, GetAccountAttributesByProfile.
**MoveAccount is not in the kinnay list.** AgreeEULA and IAS CheckECard are **absent**. 3DS NIM apparently does not use them
(inferred from the "none left" comment). They may be Wii U-only or unused.

### Signed IAS requests (GetRegistrationInfo, Register, Unregister, AccountTransfer)
- `DeviceCert` = base64 of the 0x180-byte **CTCert**. Issuer `Nintendo CA - G3_NintendoCTR2prod` (or `...dev`). Name `CT{deviceId:08X}-{systemType:02X}`.
  ECC sect233r1, signature type ECC_SHA256 (0x10005) (`ctr/otp.py:160-190`).
- `CertChain` = base64 of an 0x180-byte **APCert** that cleaninty generates and signs with the CTCert key. Issuer = the CTCert's full issuer
  (`Nintendo CA - G3_NintendoCTR2prod-CT........-..`). Name `AP{titleId:016x}` with title **0x0004013000002c02 (NIM)**.
  Fresh ECC sect233r1 key, ECC_SHA256 (`ctr/apcert.py:16-55`, `ias.py:67,153,225,257`).
- `Signature` = base64 of the 60-byte raw `r||s` (30 bytes each, big-endian) ECDSA-SHA256 by the APCert key over a **signed message block**
  (UTF-8). The block is an XML-like string that is **not** in the envelope as-is (`ctr/simpledevice.py:303-308`):
  - GetRegistrationInfo: `<Challenge>{c}</Challenge>`
  - Register / AccountTransfer: `<Challenge>{c}</Challenge><SerialNumber>{serial}</SerialNumber><Country>{country}</Country><RegisterRegion>{region}</RegisterRegion><Language>{lang}</Language>`
  - Unregister: `<Challenge>{c}</Challenge><SerialNumber>{serial}</SerialNumber>`
  - Server implication: to verify, rebuild the block from the request's Challenge, SerialNumber, header Country, RegisterRegion and header Language,
    then check against the APCert pubkey and chain to the CTCert. A replacement server can also skip verification.

### GetChallenge. observed (live)
- Token: WT if present. Body: none.
- Request (reconstructed):
```xml
<ias:GetChallenge xsi:type="ias:GetChallengeRequestType">
<ias:Version>2.0</ias:Version>
<ias:MessageId>EC-17485289080-123456789</ias:MessageId>
<ias:DeviceId>17485289080</ias:DeviceId>
<ias:Region>USA</ias:Region>
<ias:Country>US</ias:Country>
<ias:Language>en</ias:Language>
</ias:GetChallenge>
```
- Response: `Challenge` (required, decimal integer, parsed with `int()`) (`ias.py:46`). It is single-use; cleaninty always fetches a fresh one per signed call.

### GetRegistrationInfo. observed (live)
- Request body, in order: `DeviceCert`, `Signature`, `CertChain`, `Challenge` (`ias.py:71-74`).
```xml
<ias:DeviceCert>BASE64(CTCert)</ias:DeviceCert><ias:Signature>BASE64(60 bytes)</ias:Signature><ias:CertChain>BASE64(APCert)</ias:CertChain><ias:Challenge>123456789</ias:Challenge>
```
- Response (`ias.py:96-104`):
  - `AccountId`: required, int
  - `DeviceToken`: required, string (raw token, no prefix)
  - `DeviceTokenExpired`: optional bool, default false
  - `Country`: required, string
  - `ExtAccountId`: optional string
  - `DeviceCode`: optional string
- Error **901** = "IAS - Device Id is not registered". This is **not** treated as an exception (`ias.py:82-90`).
- shopdeck's live-tested template also returns `DeviceStatus` (R) and `Currency`, which cleaninty does not read (`Aftendo__shopdeck/templates/ias/getRegistrationInfo.xml`).

### Register. observed (live)
- Request body: `DeviceCert`, `SerialNumber`, `RegisterRegion`, `Signature`, `CertChain`, `Challenge` (`ias.py:157-162`).
  Country and Language travel only in the header (`ias:Country`, `ias:Language`) and in the signed block.
- Response: same fields as GetRegistrationInfo (`ias.py:172-179`). Client stores status `R`.
- Possibly returns 602 when the device holds titles from another region (§3.6, inferred).

### AccountTransfer. observed (live)
- Request: identical to Register (same body elements and same signed block) (`ias.py:251-266`).
- Response: same as Register (`ias.py:276-283`). Client stores status `T`.
- Called when GetAccountStatus returns `P` (`helpers.py:94-100`).

### Unregister. observed (live)
- Request body: `DeviceCert`, `SerialNumber`, `Signature`, `CertChain`, `Challenge` (`ias.py:229-233`).
- Response: only common fields. Error **434** = virtual account link (§3.6).

### MoveAccount (not in kinnay list). observed (live)
- Request body: `TargetDeviceId` (decimal, includes type bits), `TargetAccountId` (decimal), `TargetDeviceToken` (raw ST token of the target, **no** `ST-` prefix),
  and optionally `CheckOnly` = `true` (sent only for the dry run) (`ias.py:328-332`).
- Response: common fields only. "on something like NIM, errorcode is parsed as type of reason of why we can or cannot transfer" (`ias.py:339-341`).

### SetIVSData. observed (live)
- Request body: `IVSData` = base64 of 0x130 bytes (`ias.py:351`). Response: common only.

### GetIVSData. observed (live)
- Request body: none. Response: `IVSData` base64, optional (absent means none stored) (`ias.py:377`).

### ReportIVSSync. observed (live)
- Request body: none. Response: common only (`ias.py:387-400`). Clears the IVSSyncFlag (inferred from flow).

### SetCountry. observed (client-RE, not exercised)
- The header `ias:Country` already carries the **new** country: the override is applied before the envelope is built (`ias.py:413-418`).
- Body: `CountryCode` = new 2-letter country (`ias.py:420`). Response: common only. "NIM accepts any string".

### SetExternalAccount. observed (client-RE, not exercised)
- Body: `ExtAccountId`, `NewPassword` (`ias.py:442-443`). Response: common only.

### DeleteExternalAccount. observed (client-RE, not exercised)
- Body: `ExtAccountId` (`ias.py:460`). Response: common only.

### GetAccountAttributesByProfile. observed (live)
- Token: WT. Body: `Profile` (e.g. `MOVE_ACCT`) (`ias.py:477`, `_main.py:194`).
- Response (`ias.py:487-492`):
  - `AccountAttribits`: optional u64 int, default 0
  - `AccountAttributes`: repeated, optional; each is `{AttributeName, AttributeValue}`. These names have an **Attribute prefix**, unlike ECS/CAS `{Name, Value}` (`_common_parsers.py:7-21`)
- Known attributes for MOVE_ACCT: `MoveAccountTimes` (int), `MoveAccountLastMovedDate` (ms epoch) (`_main.py:199-203`).
  The response below is reconstructed from the parser, not captured. Values are placeholders:
```xml
<GetAccountAttributesByProfileResponse xmlns="urn:ias.wsapi.broadon.com"><TimeStamp>1700000000000</TimeStamp><ErrorCode>0</ErrorCode><AccountAttributes><AttributeName>MoveAccountTimes</AttributeName><AttributeValue>1</AttributeValue></AccountAttributes><AccountAttributes><AttributeName>MoveAccountLastMovedDate</AttributeName><AttributeValue>1690000000000</AttributeValue></AccountAttributes></GetAccountAttributesByProfileResponse>
```

### AgreeEULA, CheckECard (IAS). unknown (not in cleaninty)

---

## 6. ECS (ECommerceSOAP). `ctr/soap/ecs.py`

Implemented: AccountListETicketIds, AccountListPurchaseHistory, AccountGetETicketDetails, AccountGetETickets, AccountCheckBalance, CheckECard,
CurrencyAccountsCheckBalance, AccountDeleteTitleETickets, DeleteSavedCard, DownloadExpressETicket, GetAccountStatus, GetStandbyMode, GetWalletInfo.
TODO list in the code (so these exist in 3DS NIM, format unknown): **GetTaxes, GetPurchaseInfo, GetTaxLocation, AccountPurchaseTitle,
AccountReplenishment** (`ecs.py:12-17`).
**GetCountryAttributes is implemented under CAS, not ECS** (`cas.py:116-149`). kinnay lists it under ECS. See §7.

Every ECS response must contain `ServiceStandbyMode` (§4).

### GetAccountStatus. observed (live)
- Token: ST. Body, in order (`ecs.py:599-601`):
  - `ECVersion` = `EC 4.6.0 Mar 14 2012 13:32:39` (`manager.py:316-318`)
  - `Locale` = `{language}_{country}`, e.g. `en_US`
  - `ServiceLevel` = `SHOP` or `SYSTEM` (enum name)
- Request (reconstructed):
```xml
<ecs:GetAccountStatus xsi:type="ecs:GetAccountStatusRequestType">
<ecs:Version>2.0</ecs:Version>
<ecs:MessageId>EC-17485289080-123456789</ecs:MessageId>
<ecs:DeviceId>17485289080</ecs:DeviceId>
<ecs:DeviceToken>ST-abcdef...</ecs:DeviceToken>
<ecs:AccountId>123456789</ecs:AccountId>
<ecs:ApplicationId>0004001000021900</ecs:ApplicationId>
<ecs:TIN>56789</ecs:TIN>
<ecs:Region>USA</ecs:Region>
<ecs:Country>US</ecs:Country>
<ecs:Language>en</ecs:Language>
<ecs:SerialNo>{serial}</ecs:SerialNo>
<ecs:ECVersion>EC 4.6.0 Mar 14 2012 13:32:39</ecs:ECVersion><ecs:Locale>en_US</ecs:Locale><ecs:ServiceLevel>SHOP</ecs:ServiceLevel>
</ecs:GetAccountStatus>
```
- Response elements (`ecs.py:614-630`). All are optional at parse level, with the extra checks below.
  - `AccountId` (int; read only at SHOP level)
  - `AccountStatus` (U/R/T/P). Required unless `ServiceStandbyMode=true`.
  - SHOP level only:
    - `Balance` {`Amount`, `Currency`}, each a string of ≤31 bytes
    - `EulaVersion` (int), `LatestEulaVersion` (int)
    - `Country` (str), `Region` (str; "Not originally parsed", i.e. NIM ignores it but live servers send it)
    - `AccountAttributes` repeated {`Name`, `Value`}. Only `LOYALTY_LOGIN_NAME` is kept.
    - `TIV` repeated, format `^[0-9]+\.[0-9]+$` (§9)
  - `ServiceURLs` repeated {`Name`, `URI`}. Names: `EcsURL`, `IasURL`, `CasURL`, `NusURL`, `ContentPrefixURL`, `UncachedContentPrefixURL`,
    `SystemContentPrefixURL`, `SystemUncachedContentPrefixURL` (`ecs.py:90-117`)
  - `IVSSyncFlag` (bool, default false)
  - `CountryAttribits` (int, "Not originally parsed")
- Readiness check (`ecs.py:646-659`):
  - SHOP needs EcsURL, CasURL, ContentPrefixURL, UncachedContentPrefixURL, and IasURL (unless standby). Otherwise the client raises.
  - SYSTEM needs NusURL, SystemContentPrefixURL, SystemUncachedContentPrefixURL.
- Error semantics: 901 with `U`; 902/903 trigger re-registration lookup (§3.3). The client parses before it validates the ErrorCode.
- Response example: shopdeck's template matches cleaninty's element set exactly (`Aftendo__shopdeck/templates/ecs/getAccountStatus.xml`):
  Version, DeviceId, MessageId, TimeStamp, ErrorCode, ServiceStandbyMode, AccountId, AccountStatus, Balance{Amount,Currency=CREDIT}, EulaVersion,
  Country, Region, AccountAttributes{Name=LOYALTY_LOGIN_NAME,Value}, TIV*, ServiceURLs*×8, IVSSyncFlag, CountryAttribits.

### AccountListETicketIds. observed (live)
- Token: ST. Body: none.
- Response: `TIV` repeated (optional; none means no tickets). Each is `"{ticketId}.{version}"`, both decimal (`ecs.py:37-46,237`).
  cleaninty uses only the first number (ticket id) for the follow-up calls (`_main.py:463-467`).

### AccountGetETicketDetails. observed (live)
- Token: ST. Body: `TicketIds` repeated, one decimal ticket id per element (note the **plural** element name) (`ecs.py:301-302`).
```xml
<ecs:TicketIds>123</ecs:TicketIds><ecs:TicketIds>456</ecs:TicketIds>
```
- Response: `ETicketInfos` repeated, optional (`ecs.py:48-62,312`). Each contains:
  - `TicketId` (s64 decimal, required)
  - `TitleId` (hex u64, required)
  - `Version` (s32, required)
  - `FormatVersion` (s32, optional, default 0)
  - `MigrateCount` (s32, required)
  - `MigrateLimit` (s32, required)
  - `EstimatedSize` (s32, optional, default 0)

### AccountGetETickets. observed (live)
- Token: ST. Body: `TicketId` repeated (singular, decimal), then `DeviceCert` (base64 CTCert) (`ecs.py:333-337`).
  "AccountGetETickets can actually take multiple ids. but 3ds does not do that". The 3DS sends one TicketId per call (`_main.py:571-573`).
- Response: `ETickets` repeated (each one base64 ticket), `Certs` repeated (each one base64 certificate) (`ecs.py:347-350`).
  Ticket count should equal the requested id count (`got_all`).
- The returned tickets are **personalized** (§9.2). DeviceCert is in the request because the server needs the console's ECC public key.

### AccountCheckBalance. observed (client-RE, not exercised)
- Token: WT. Body: none. Response: `Balance` {`Amount`, `Currency`}, both required (`ecs.py:386`).

### CurrencyAccountsCheckBalance. observed (client-RE, not exercised)
- Token: WT. Body: none. Response: `Balance` repeated {`Amount`, `Currency`} (`ecs.py:453`).

### CheckECard (ECS). observed (client-RE, not exercised)
- Token: ST. Body: `ECardId`, then `ECardAttributes` repeated (plain strings) (`ecs.py:409-411`).
- Response: `ECardAttributes` repeated {`Name`, `Value`}.
- Errors: only **14, 15, 903** raise. Other non-zero codes are tolerated and attributes are still parsed (`ecs.py:418-422`).

### AccountDeleteTitleETickets. observed (client-RE, not exercised)
- Token: ST. Body: `Titles` = title id `%016X` (uppercase). "plural makes me wonder if it supports multiple" (`ecs.py:472-473`). Response: common only.

### DeleteSavedCard. observed (client-RE, not exercised)
- Token: ST. Body: none. Response: common only.

### DownloadExpressETicket. observed (client-RE, not exercised; builder is buggy, §12)
- Token: ST. Body, in order (`ecs.py:525-540`):
  - `ItemId` (s32 decimal)
  - `TitleId` (`%016X`)
  - `Limits` repeated, each a **nested** `<ecs:Limits><ecs:Limits>{u32}</ecs:Limits><ecs:LimitKind>{kind}</ecs:LimitKind></ecs:Limits>`. Default is a single Limits=0, LimitKind=PR
  - `DeviceCert` (base64)
  - optional `Age`
  - optional `PurchaseNotes`
- Response (`ecs.py:552-561`):
  - `Transactions` repeated, optional {`TransactionId` s64, `Date` s64, `Type` ≤16 chars}
  - `ETickets` repeated, **required** (base64)
  - `Certs` repeated, optional
  - `TitleIdTicketId` optional {`TitleId` hex, `TicketId` s64}
- Errors: 14/15/903 raise. Others are tolerated.

### GetStandbyMode. observed (client-RE, not exercised)
- Token: WT. Body: none. Response: only `TimeStamp` + `ServiceStandbyMode` (+ ErrorCode) (`ecs.py:719-734`).

### GetWalletInfo. observed (client-RE, not exercised)
- Token: ST. Body: none.
- Response: `SavedCreditCardInfo` optional {`CardType` (≤1 char), `ExpirationMonthMM` (≤2), `ExpirationYearYY` (≤2), `MaskedCardNumber` (≥4)}
  (`ecs.py:78-87,753`; `types.py:179-194`).

### AccountListPurchaseHistory. observed (client-RE, not exercised)
- Token: ST. Body, in order (`ecs.py:263-267`):
  - `beginDate`, `endDate`: **lowercase first letter**, ms since epoch. "max milliseconds allowed reported by server: 4832585298182"
  - `ListResultOffset`, `ListResultLimit`
- Response (`ecs.py:142-197,277-279`): `ListResultTotalSize` (s64, required) and `Transactions` repeated. Each transaction has:
  - `TransactionId` s64 (required), `Date` s64 (required), `Type` ≤16 chars (required)
  - `TotalPaid` ≤32, `Currency` ≤32
  - `ItemPricing` repeated {`Limits` repeated {`Limits`, `LimitKind`}}
  - `TitleId` hex, `ItemCode` ≤20
  - `ReferenceId`: exactly 32 hex chars (16 bytes)
  - `ReferenceValue` s64
  - `Limits` repeated {`Limits`, `LimitKind`}
  - `CatalogRef` str, `ItemRef` int, `PriceRef` int, `TransactionRef` int. These four are "from observation of a request response dump", i.e. seen in a real response but not parsed by NIM.

### GetTaxes, GetPurchaseInfo, GetTaxLocation, AccountPurchaseTitle, AccountReplenishment. unknown (TODO in cleaninty)

---

## 7. CAS (CatalogingSOAP). `ctr/soap/cas.py`

cleaninty comment: "no CAS commands left to add" (`cas.py:12`). Its 3DS set: GetContentSizes, **GetCountryAttributes**, GetCountryMigrateAttributes,
ListCashReplenishAmounts, ListECardItems, ListTitlesEx, ListContentSetsEx, ListItems, ListContentSetGroups.
**Not present** (probably not used by 3DS NIM, inferred): GetMessages, ListContentSets, ListECardItemPricings, ListPointsPricings, ListTitles.
All CAS requests use the **WT** token and carry ApplicationId/TIN when set. Every CAS method below is **observed (client-RE, not exercised)**.

### GetContentSizes
- Body (`cas.py:55-70`):
  - `TitleId` `%016X`
  - `TitleVersion` decimal
  - `ContentIndex`: comma-joined decimal indexes, **max 100 per element**; more indexes go in more `ContentIndex` elements
- Response (`cas.py:26-34,82-89`):
  - `ContentSize` repeated, **required**; text is `"{contentId hex},{index dec},{size dec}"` (exactly 2 commas)
  - `TMDSize` (int, required)
  - `MaxContentIndex` (int, required)
  - Comment: if no indexes are given, the server "returns all of them".

### GetCountryAttributes (sent to **CAS** by cleaninty; kinnay lists it under ECS)
- Body: none. Response: `CountryAttribits` (optional u64, default 0), `CountryAttributes` repeated {`Name`, `Value`} (`cas.py:132-137`).

### GetCountryMigrateAttributes
- Body: none. Response: `EnableMigrateTitle` (bool, required), `EnableMigrateAccount` (bool, required) (`cas.py:167-168`).

### ListCashReplenishAmounts
- Body: none. Response: `Currency`, `MinCash`, `MaxCashBalance` (strings ≤31, required), `ListAmounts` repeated (strings ≤31) (`cas.py:199-203`).

### Shared listing builder (`cas.py:226-370`): ListECardItems, ListTitlesEx, ListContentSetsEx, ListItems
- Body, in order:
  1. `ListResultOffset`, `ListResultLimit`
  2. `Attributes` repeated (plain attribute names; builder bug, §12)
  3. extra `AttributeFilters` {`Name`, `Value`} (method-specific)
  4. non-Ex methods: `AttributeFilters` {`Name`, `Value`} repeated.
     Ex methods: `AttributeFiltersEx` {`FilterType`, `DataType`, `Name`, `Value`×N}, then optional `OrderByAttribute` {`OrderByType`, `DataType`, `Name`}
  5. method-specific extra leaf tags
  6. `TitleId` repeated (`%016X`)
- Response:
  - `ListResultTotalSize` (int, required)
  - result element repeated: `Items` (ListECardItems, ListItems), `Titles` (ListTitlesEx), `Contents` (ListContentSetsEx). Each contains:
    - `TitleId` (hex, required)
    - `Contents` repeated {`TitleIncluded` bool opt, `ContentIndex` u16 repeated}
    - `Attributes` repeated {`Name`, `Value`}
    - `Ratings` repeated {`Name`, `Rating`, `Age` s32, `Descriptors`} (all four required)
    - `Prices` repeated:
      - `ItemId` s32
      - `Price` {`Amount`, `Currency`}
      - `Limits` repeated {`Limits` u32, `LimitKind` ≤4 chars}
      - `LicenseKind`, one of `PERMANENT|DEMO|TRIAL|RENTAL|SUBSCRIPT|SERVICE` (`types.py:309-310`)
- LimitKind values seen: `PR, TR, DR, SR, LR, ET` (`types.py:277-278`, `_py_ver_fixes.py:17-21`: "don't know at this point").
- ListECardItems extra tags: `ECardIdentifier` (≤63 bytes), `ECardIdentifierKind` = `ECardTypeCode` (`cas.py:387-390`).
- ListItems prepends `AttributeFilters` `TitleType=CTR_TKT` and `TitleKind=SERVICE` (`cas.py:463-466`).

### ListContentSetGroups
- Body: `ListResultOffset`, `ListResultLimit`, `GroupFilter` {`Name`, `Len` (s64)}, `TitleId` repeated (`cas.py:500-508`).
- Response: `ListResultTotalSize` (int), `AttributeGroups` repeated {`Name`, `Size` (s64, truncated to u32)} (`cas.py:518-535`).

### GetMessages, ListContentSets, ListECardItemPricings, ListPointsPricings, ListTitles. unknown

---

## 8. NUS (NetUpdateSOAP). `ctr/soap/nus.py`

"no NUS commands left to add" (`nus.py:16`). Version `1.0`. Header uses **`RegionId`** and **`CountryCode`** instead of Region/Country.
It also has `SerialNo` and `Language`, but no DeviceToken or AccountId. The CLI has no NUS command ("NUS connect simulation" is TODO in the README),
so every NUS method is **observed (client-RE, not exercised)**. The response field lists for GetSystemUpdate come from observed real responses (`nus.py:255`).

### GetSystemTitleHash
- Body: none.
- Request (reconstructed, NUS stub; `nus.py:29-70,203-209`):
```xml
<nus:GetSystemTitleHash xsi:type="nus:GetSystemTitleHashRequestType">
<nus:Version>1.0</nus:Version>
<nus:MessageId>EC-17179869184-0</nus:MessageId>
<nus:DeviceId>17179869184</nus:DeviceId>
<nus:RegionId>JPN</nus:RegionId>
<nus:CountryCode>JP</nus:CountryCode>
<nus:Language>ja</nus:Language>
<nus:SerialNo>{serial}</nus:SerialNo>
</nus:GetSystemTitleHash>
```
- Response: `TitleHash`, required, exactly 32 chars (`nus.py:219-221`).

### GetSystemUpdate
- Body: `TitleVersion` repeated {`TitleId`, `Version`} for installed system titles (`nus.py:239-245`).
  **cleaninty writes `TitleId` as a decimal int** (`str(i.id)`). That is probably a bug; real NIM likely uses `%016X`. Treat it as unverified.
- Response (`nus.py:256-263`):
  - `ContentPrefixURL` (opt), `UncachedContentPrefixURL` (opt)
  - `TitleVersion` repeated {`TitleId` hex, `Version` int, `FsSize` opt, `TicketSize` opt, `TMDSize` opt}
  - `UploadAuditData` (opt)
  - `TitleHash`: required only if there are no TitleVersion entries; 32 chars when present
  - "normal parser only gets title versions and hash, but I get all that I observed appear in a response".

### GetSystemCommonETicket
- Body: `TitleId` repeated (`%016X`) (`nus.py:303-305`).
- Response: `CommonETicket` repeated (base64 ticket), `Certs` repeated (base64 cert). The count should equal the request count (`nus.py:316-321`).

### CDN URLs (not SOAP, but driven by the SOAP-provided prefixes) (`ctr/cdn.py:130-216`)
- Defaults:
  - content prefix `http://ccs.cdn.c.shop.nintendowifi.net/ccs/download`
  - uncached `https://ccs.c.shop.nintendowifi.net/ccs/download`
  - system `http://nus.cdn.c.shop.nintendowifi.net/ccs/download`
  - system uncached `https://ccs.c.shop.nintendowifi.net/ccs/download`
- `tmd`: `{uncachedPrefix}/{TID:016X}/tmd[?deviceId={dec}&accountId={dec}]`
- content: `{prefix}/{TID:016X}/{contentId:08X}`
- `cetk` (system titles only): `{systemPrefix}/{TID:016X}/cetk`

---

## 9. Ticket / TIV / certificate formats

### 9.1 TIV
- `"<ticketId>.<version>"`: two decimal integers joined by `.`. Regex `^([0-9]+)\.([0-9]+)$` (`ecs.py:37-46`). Used in `ecs:AccountListETicketIds` and `ecs:GetAccountStatus`.
  shopdeck emits `{int(ticketid,16)}.0` (`templates/ecs/getAccountStatus.xml`), i.e. version 0.

### 9.2 3DS ticket layout as parsed (`ctr/ticket.py:23-55`)
The offsets are relative to the start of the ticket body, after the signature block. The signature block is
4-byte type + signature + padding. For RSA-2048 that is 4 + 0x100 + 0x3C = 0x140 bytes (`common/digitalsignature.py:71-88`):

| Offset | Size | Field |
|---|---|---|
| 0x00 | 0x40 | issuer (NUL-padded ASCII) |
| 0x40 | 0x3C | ECC public key (server-side ephemeral, sect233r1 x‖y) |
| 0x7C | 1 | version (must be 1) |
| 0x7D | 1 | CA CRL version |
| 0x7E | 1 | signer CRL version |
| 0x7F | 0x10 | encrypted title key |
| 0x8F | 1 | reserved |
| 0x90 | 8 | ticket id (BE u64) |
| 0x98 | 4 | console/device id (0 for common tickets) |
| 0x9C | 8 | title id |
| 0xA4 | 2 | reserved |
| 0xA6 | 2 | ticket title version |
| 0xA8 | 8 | reserved |
| 0xB0 | 1 | license type |
| 0xB1 | 1 | common key index |
| 0xB2 | 0x2A | reserved |
| 0xDC | 4 | eShop account id |
| 0xE0 | 1 | reserved |
| 0xE1 | 1 | audit |
| 0xE2 | 0x42 | reserved |
| 0x124 | 0x40 | limits |
| 0x164 | … | content index: header `00 01 00 14`, total size u32, data-header offset u32, `00 01 00 14 00 00 00 00`, … |

- **Personal tickets** (`device_id != 0`), as returned by `AccountGetETickets` and `DownloadExpressETicket`, carry an **extra encryption layer on the title key**
  (`ticket.py:153-201,302-335`):
  - `aesKey = SHA1(ECDH(consoleCTCertPriv, ticket.ecPubKey@0x40))[:16]` on sect233r1
  - `IV = ticketId (u64 BE) ‖ 8 zero bytes`
  - AES-128-CBC over the 16-byte (already common-key-encrypted) title key
  - Server implication (inferred): to issue a personal ticket the server makes an ephemeral sect233r1 key pair, puts its public key at 0x40,
    and encrypts with ECDH against the public key from the request's `DeviceCert`. Otherwise it can return non-personal (device id 0) tickets.
    Whether consoles accept those over AccountGetETickets is **unknown**.
- Ticket file naming in cleaninty: `{TID:016X}.{ticketId}.{deviceId:08X}.{eshopId:08X}.tik` (`_main.py:581`).

### 9.3 Certificates
- CTCert, 0x180 bytes: sig type u32 + 60-byte sig + 64 pad + issuer[64] + key type u32 (2 = ECC) + name[64] + expiration u32 + pubkey 60 + 60 pad (`ctr/otp.py:178-188`).
- Signature types: 0x10000 RSA4096-SHA1, 0x10001 RSA2048-SHA1, 0x10002 ECC-SHA1, 0x10003 RSA4096-SHA256, 0x10004 RSA2048-SHA256, 0x10005 ECC-SHA256
  (`common/digitalsignature.py:57-63`). Key types: 0 RSA4096, 1 RSA2048, 2 ECC (`common/digitalsignature.py:100-103`).
- `Certs` elements in responses: one base64 certificate per element. cleaninty indexes them by `issuer-name` to build the chain (`_main.py:660-682`).

---

## 10. Region / country / language strings (`ctr/regionaldata.py`)
- Region: `JPN, USA, EUR, CHN, KOR, TWN`. `AUS` exists as enum 3 but "not properly usable" (`simpledevice.py:339-340`).
  The NUS stub maps AUS to EUR (`nus.py:42-43`).
- Country: ISO alpha-2 uppercase. The enum values are 3DS country codes, e.g. JP=1, US=49, GB=110, TW=128, KR=136, HK=144, CN=160 (`regionaldata.py:41-186`).
  Country→region mapping: `regionaldata.py:233-255`. USA region also includes e.g. MY, SA, SG, AE. EUR includes AU, NZ, IN, ZA. TWN = TW and HK.
- Language: lowercase 2 letters `ja en fr de it es zh ko nl pt ru`. Traditional Chinese is also sent as `zh` (`name[:2].lower()`, `regionaldata.py:279-281`).
  Locale for GetAccountStatus is `{lang}_{COUNTRY}`.
- A country change that crosses a region makes the device do a region change and drop its account (`manager.py:135-144`).
  "wrong country settings cause registers on wrong regions on real SOAP register" (`manager.py:220`).

---

## 11. Error codes seen in cleaninty

| Code | Service / method | Meaning (as handled) | Source |
|---|---|---|---|
| 0 | all | OK | `soapenvelopebase.py:410-414` |
| 901 | IAS GetRegistrationInfo | "IAS - Device Id is not registered". Not an exception | `ias.py:82` |
| 901 | ECS GetAccountStatus | device unregistered; must come with `AccountStatus=U` | `ecs.py:642-644`, `helpers.py:40` |
| 902, 903 | ECS GetAccountStatus | client re-runs GetChallenge + GetRegistrationInfo (token or registration mismatch, inferred) | `helpers.py:31,70` |
| 14, 15, 903 | ECS CheckECard, DownloadExpressETicket | fatal. Other non-zero codes are tolerated | `ecs.py:418,547` |
| 434 | IAS Unregister | "Virtual account link" (NNID-linked); needs a detach via ninja | `_main.py:310-318` |
| 602 | session init after region change (likely IAS Register) | device has titles tied to another region; needs system transfer | `_main.py:423-435` |
| (3136) | ninja REST, not SOAP | expected during the virtual-link detach | `_main.py:330-333` |

---

## 12. Bugs in cleaninty to NOT copy (only affect unexercised paths)
- `cas.py:252`: `self._write_tag_multi_values('Attributes', i)` uses `i` before assignment, so every shared CAS listing raises UnboundLocalError.
  The intended element is `Attributes` repeated with the `attributes` list.
- `ecs.py:519-521`: `isinstance(limits, ContentLimits)` checks the tuple, not each item, so DownloadExpressETicket always raises before sending.
- `cas.py:533-534`: `Size` is parsed with multi-parse (a list), then `& 0xFFFFFFFF` raises TypeError. Treat `Size` as a single element.
- `nus.py:243`: GetSystemUpdate `TitleId` is written in decimal (see §8).

---

## 13. Wii U relevance (weak, inferred)
- Same envelope code (`nintendowifi/`) is meant to be shared. The `VirtualDeviceType` header (value 7 = vWii) was "seen on the Wii U for vWii" (`soapenvelopebase.py:197`).
- `cafe/` builds a Wii U **NGCert**: issuer `Root-CA{ca:08x}-MS{ms:08x}` (lowercase hex), name `NG{deviceId:08x}`, ECC sect233r1,
  sig ECC_SHA256 or ECC_SHA1 depending on fuses (`cafe/otp.py:80-110`). It also builds a Wii U **APCert** `AP{titleId:016x}` for 0x0005xxxx titles
  (`cafe/apcert.py:16-57`). Wii U IAS signed calls presumably use NGCert as `DeviceCert` and APCert as `CertChain`, the same way as on 3DS.
  This is **inferred**; no Wii U SOAP code exists in cleaninty.
- Wii U DeviceId would be `(5<<32) | id` (kinnay SOAP-Services.md). Wii U UA per kinnay: `EVL EC 040800 Sep 18 2012 20:20:02`.

## 14. Method coverage summary

| Service | Method | cleaninty status |
|---|---|---|
| NUS | GetSystemCommonETicket, GetSystemTitleHash, GetSystemUpdate | observed (client-RE, not exercised) |
| IAS | GetChallenge, GetRegistrationInfo, Register, AccountTransfer, Unregister, SetIVSData, GetIVSData, ReportIVSSync, GetAccountAttributesByProfile, (+MoveAccount) | observed (live) |
| IAS | SetCountry, SetExternalAccount, DeleteExternalAccount | observed (client-RE, not exercised) |
| IAS | AgreeEULA, CheckECard | unknown |
| ECS | GetAccountStatus, AccountListETicketIds, AccountGetETicketDetails, AccountGetETickets | observed (live) |
| ECS | AccountCheckBalance, CurrencyAccountsCheckBalance, CheckECard, AccountDeleteTitleETickets, DeleteSavedCard, DownloadExpressETicket, GetStandbyMode, GetWalletInfo, AccountListPurchaseHistory | observed (client-RE, not exercised) |
| ECS | GetCountryAttributes | implemented under CAS in cleaninty (client-RE, not exercised) |
| ECS | GetTaxes, GetPurchaseInfo, GetTaxLocation, AccountPurchaseTitle, AccountReplenishment | unknown (TODO in cleaninty) |
| CAS | GetContentSizes, GetCountryMigrateAttributes, ListCashReplenishAmounts, ListECardItems, ListTitlesEx, ListContentSetsEx, ListItems, ListContentSetGroups | observed (client-RE, not exercised) |
| CAS | GetMessages, ListContentSets, ListECardItemPricings, ListPointsPricings, ListTitles | unknown |
