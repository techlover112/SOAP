# Cemu (Wii U client) and other Wii U clients/servers: SOAP + CDN wire formats

Scope: Wii U (WUP, device type 5) clients and servers that speak NUS / IAS / ECS / CAS SOAP and the
CCS/NUS CDN. The main source is Cemu's NAPI layer, a working Wii U client for Nintendo's real servers.
Cemu's Download Manager is hard-wired to Nintendo's servers, so whatever it sends was accepted by the
real BroadOn servers, and whatever it parses is the real servers' format.

Confidence labels:
- **observed**: a real traffic dump, or client code that builds/parses the message and runs against the real servers.
- **server-impl**: a replacement server's guess.
- **inferred**: by analogy.
- **unknown**: not covered.

Downloaded code was read only, never executed.

---

## 0. Sources (all read-only clones)

| Short name | Location | Revision |
| --- | --- | --- |
| Cemu | `/home/user/pretendonetwork/cemu-project__Cemu` (github.com/cemu-project/Cemu, sparse, blobless) | `fa7a265e` |
| Cemu napi | `src/Cemu/napi/napi_ec.cpp`, `napi_helper.cpp`, `napi_helper.h`, `napi.h`, `napi_version.cpp`, `napi_idbe.cpp` | same |
| Cemu DLMgr | `src/Cemu/Tools/DownloadManager/DownloadManager.cpp` | same |
| Cemu nim | `src/Cafe/IOSU/legacy/iosu_nim.cpp` (only uses tagaya + IDBE, no SOAP) | same |
| Cemu URLs | `src/config/NetworkSettings.h` | same |
| Cemu crypto | `src/Cemu/ncrypto/ncrypto.cpp/.h`, `src/Cafe/IOSU/legacy/iosu_crypto.cpp` | same |
| yifanlu gist | `/home/user/pretendonetwork/yifanlu__gist-e0787ca48473cdf992f8/gistfile1.xml` (gist.github.com/yifanlu/e0787ca48473cdf992f8, 2015-03-23). A **real 3DS** GetAccountStatus response | `d898fb7` |
| Pretendo SOAP upstream | `/home/user/SOAP` git commit `0e2615a`, files `src/wup/routes/*.js`, `src/ctr/routes/ecs.js` (github.com/PretendoNetwork/SOAP; the base of the current project) | `0e2615a` |
| nn-soap | `/home/user/pretendonetwork/openpak__nn-soap` (github.com/openpak/nn-soap, a Pretendo SOAP fork) | `96bf41a` |
| nn-inkay | `/home/user/pretendonetwork/openpak__nn-inkay` (github.com/openpak/nn-inkay): `docs/update-path.md`, `src/iosu_url_patches.h` | `3876c2f` |
| Inkay | `/home/user/pretendonetwork/PretendoNetwork__Inkay` (github.com/PretendoNetwork/Inkay): `src/iosu_url_patches.h`, `src/patches/eshop_applet.cpp` | `f3a18d7` |
| WiiUDownloader | `/home/user/pretendonetwork/Xpl0itU__WiiUDownloader` (github.com/Xpl0itU/WiiUDownloader) | `89f7494` |
| NUSspli | `/home/user/pretendonetwork/V10lator__NUSspli` (github.com/V10lator/NUSspli), Wii U homebrew | `80be5b8` |
| FunKiiU | `/home/user/pretendonetwork/llakssz__FunKiiU/FunKiiU.py` | `86200c6` |
| decaf-emu | `/home/user/pretendonetwork/decaf-emu__decaf-emu` (sparse: `src/libdecaf/src/ios/nim`, `src/libdecaf/src/cafe/libraries/nn_ec`) | `e6c528a` |
| NUS-Downloader-WiiU | `/home/user/pretendonetwork/zhuowei__NUS-Downloader-WiiU` (Wii/DSi NUS only; weak hint) | `072167e` |
| OatmealDome gist | `/home/user/pretendonetwork/OatmealDome__gist-c21c28672fab8804b263a359cc2d72e1/NetUpdateSOAP.md` (**Wii**/Dolphin NUS; weak hint) | `49021bc` |
| kinnay wiki | `/home/user/pretendonetwork/kinnay-wiki/{SOAP-Services,NUS-Server,ECS-Server,IAS-Server,CAS-Server,Tagaya-Server,Server-List}.md` (cross-reference only) | local |

Unreachable from this session: gbatemp.net (DNS blocked), web.archive.org (blocked), wiiubrew.org, and the GitHub REST API (no token).

---

## 1. Transport layer (all SOAP services). Source: Cemu `napi_helper.cpp`

### 1.1 Endpoints (Nintendo production, Wii U). Source: Cemu `src/config/NetworkSettings.h` L48-59
- ECS: `https://ecs.wup.shop.nintendo.net/ecs/services/ECommerceSOAP`
- NUS: `https://nus.wup.shop.nintendo.net/nus/services/NetUpdateSOAP`
- IAS: `https://ias.wup.shop.nintendo.net/ias/services/IdentityAuthenticationSOAP`
- CCS uncached (TMD, cetk): `https://ccs.wup.shop.nintendo.net/ccs/download`
- CCS cached CDN (contents): `http://ccs.cdn.wup.shop.nintendo.net/ccs/download` (**plain HTTP**)
- Tagaya: `https://tagaya.wup.shop.nintendo.net/tagaya/versionlist`
- IDBE: `https://idbe-wup.cdn.nintendo.net/icondata`
- CAS: not hard-coded in Cemu. It comes from the ECS `GetAccountStatus` ServiceURLs (`CasURL`).
- Pretendo equivalents are in the same file, L61-72 (`ecs.wup.shop.pretendo.cc`, `nus.c.shop.pretendo.cc`, `ias.c.shop.pretendo.cc`, `ccs.c.shop.pretendo.cc`, `ccs.cdn.c.shop.pretendo.cc`, `tagaya.wup.shop.pretendo.cc`). In Cemu, SSL verification is **disabled** for the Pretendo service (L78-87).
- URL path rule: Cemu POSTs to the URL exactly as given, with no trailing slash and nothing after the path. All methods of a service go to the same path; the method is selected by `SOAPAction` and the body element.

### 1.2 HTTP request. Source: Cemu `napi_helper.cpp` L298-320 and L416-435
- `POST`, HTTP/1.1 (`CURL_HTTP_VERSION_1_1`, L303; added in commit 026d547 "Use HTTP 1.1 in Nintendo API requests").
- Headers, in this order:
  - `Content-Type: text/xml; charset=utf-8`
  - `Accept-Charset: UTF-8`
  - `SOAPAction: urn:<svc>.wsapi.broadon.com/<Method>`. There are **no quotes** around the value (L427).
  - `Accept: */*`
  - `User-Agent: EVL NUP 040800 Sep 18 2012 20:20:02` (L430). Cemu uses this NUP agent for **every** service, including IAS and ECS.
- The kinnay wiki gives the real console agents (cross-reference): `EVL EC 040800 Sep 18 2012 20:20:02` for ECS, IAS and CAS, and `EVL NUP 040800 Sep 18 2012 20:20:02` for NUS (kinnay-wiki `ECS-Server.md` L11, `IAS-Server.md` L11, `CAS-Server.md` L11, `NUS-Server.md` L11).
  - **Server implication:** do not reject on User-Agent. Cemu sends the NUP agent to IAS and ECS.
  - For comparison, ReviveShop (3DS) rejects any agent other than `CTR EC 040600 Mar 14 2012 13:32:39` / `CTR NUP 040600 Mar 14 2012 13:32:39` (`/home/user/pretendonetwork/thecatlinkids2-ctrl__ReviveShop/ecs.py` L27, `ias.py` L20, `cas.py` L21).
- No retry on the SOAP helper. For the CDN helper, `CurlRequestHelper` retries once after 1 s (L262-271).

### 1.3 TLS / client certificates. Source: Cemu `napi_helper.cpp` L20-68 and L148-199; cert IDs from `iosu_crypto.cpp` L472-486
| Context | CA certs trusted | Client cert presented |
| --- | --- | --- |
| SOAP (IAS, ECS, NUS) via `_sslctx_function_SOAP` | id 102 `scerts/CACERT_NINTENDO_CA_G3.der` | id 1 `ccerts/WIIU_COMMON_1_CERT.der` (Wii U common client cert) |
| CCS (TMD, cetk, content, h3) | same as SOAP (L180-184) | WIIU_COMMON_1 |
| ACT and TAGAYA via `_sslctx_function_NUS` | 102 and 105 (`CACERT_NINTENDO_CLASS2_CA_G3`) | id 3 `ccerts/WIIU_ACCOUNT_1_CERT.der` |
| IDBE | 105 | none |

- Verify depth is 2, with `SSL_VERIFY_PEER`.
- **Server implication:** the real servers require mutual TLS with the Wii U common cert. A replacement behind a TLS terminator can ignore the client cert. Cemu only verifies the server cert when the service is "Nintendo" or a custom service with `disablesslver=false`.
- Public CA blobs are referenced by path only: they come from the console's `scerts/` dump, which is not in this repo.

### 1.4 Request envelope (observed: client code). Source: Cemu `napi_helper.cpp` L338-412
Each field is added as `<svc:Field>value</svc:Field>`, with no whitespace between fields (L340). The exact byte layout:

```
<?xml version="1.0" encoding="UTF-8"?>\n
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"\n
 xmlns:SOAP-ENC="http://schemas.xmlsoap.org/soap/encoding/"\n
 xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"\n
 xmlns:xsd="http://www.w3.org/2001/XMLSchema"\n
 xmlns:ecs="urn:ecs.wsapi.broadon.com">\n
<SOAP-ENV:Body>\n
<ecs:GetAccountStatus xsi:type="ecs:GetAccountStatusRequestType">\n
<ecs:Version>2.0</ecs:Version>\n
<ecs:MessageId>EC-<n>-<n></ecs:MessageId><ecs:DeviceId>...</ecs:DeviceId>...</ecs:GetAccountStatus>\n
</SOAP-ENV:Body>\n
</SOAP-ENV:Envelope>\n
```

Details:
- The body element is `<svc:Method>` with no `Request` suffix. It carries `xsi:type="svc:MethodRequestType"`. The Wii's NUS uses `<GetSystemUpdateRequest xmlns=...>` instead (OatmealDome gist L29, Wii only), so a parser must handle both styles.
- **Version:** `1.0` for NUS and `2.0` for IAS and ECS (L135, L188, L213, L314, L400, L459 of `napi_ec.cpp`). Sending the wrong version to NUS `GetSystemCommonETicket` gives `ErrorCode` **1301** (`napi.h` L65).
- **MessageId:** `EC-<high>-<low>` (L359-363). Cemu uses `<high>` = a per-process random-ish tick value and `<low>` = an uptime tick. The source comment says "usually this is set to the deviceId". The server echoes it (L359 comment). In the real 3DS dump it is `EC-<deviceId-decimal>-<number>` (yifanlu gist).
- **DeviceId** (`napi.h` L31-35) is the decimal `(5 << 32) | deviceId32`, where `deviceId32` is the OTP device id. Example: device id 0x11223344 (Cemu's dummy fallback, `ncrypto.cpp` L766-772) gives `21762290500`.
- **Region** comes from `NCrypto::GetRegionAsString` (`ncrypto.cpp` L807-823). Values: `EUR`, `USA`, `JPN`, `CHN`, `KOR`, `TWN` (and `UKN` on error).
- **Country** is a two-letter code from the account's country index (`ncrypto.cpp` L825-970). The fallback is `NN`.
- **Field names per service**, taken from the comments in `napi_helper.cpp` L367-404 (Cemu's notes on the real EC library; these are **observed** names only, not all are sent by Cemu):
  - Shared: `Region`, `Country`, `Language`.
  - NUS uses `RegionId` and `CountryCode` instead of `Region` and `Country`.
  - CAS and ECS: `ApplicationId`, `TIN`, `SerialNo`.
  - CAS: `Age`.
  - ECS: `SessionHandle`, `ServiceTicket`, `ServiceId`.
  - `DeviceToken` on everything except BGS and NUS.
  - `VirtualDeviceType` is shared and optional. The kinnay wiki `SOAP-Services.md` table matches this, and adds that `VirtualDeviceType` = 7 is used for vWii (cf. ihaveamac/nusserver README).
  - The comment "ECS doesnt seem to like RegionId and CountryCode" means the server rejects the NUS-style names on ECS.
  - The comment "device cert not needed for ECS:GetAccountStatus ? (it complains if present)" means the real ECS returns an error if `DeviceCert` is sent to GetAccountStatus.
- **DeviceToken in ECS requests** is `WT-` followed by the lowercase hex MD5 of the plain IAS device token (`napi_ec.cpp` L291-307; also the comment at `napi_helper.cpp` L391-392). Example: plain token `EXAMPLETOKEN` is sent as `WT-aecb3f50394c27713788beaaa2245633`. IAS returns the plain token; ECS receives only the WT hash. **Server implication:** store the plain token, or its MD5, at registration so the WT form can be checked.

### 1.5 Response parsing rules (observed: client parser). Source: Cemu `napi_helper.cpp` L441-492
- The XML is parsed with pugixml. `_findXmlNode` does a depth-first search for the **first element whose full name** (prefix included) case-insensitively equals `<Method>Response`.
  - **Server implication:** emit the response element **unprefixed**, as `<GetAccountStatusResponse xmlns="urn:ecs.wsapi.broadon.com">`. A prefixed `<ecs:GetAccountStatusResponse>` would not be found.
- Child fields are read with `node.child_value("Name")`. This is an exact, case-sensitive, **unprefixed** name, so children must be unprefixed too (default namespace).
- `ErrorCode` is mandatory. If it is missing or not an integer, Cemu reports `XML_ERROR`. If it is not 0, Cemu stores it as `serviceError` and stops processing the response.
- The HTTP status is not checked for SOAP calls (`submitRequest` only checks for a curl error, L433-434). Error details travel in `ErrorCode` inside a normal response.
- The real response envelope, from the yifanlu 3DS dump (identical framing in Pretendo upstream):
  ```xml
  <?xml version="1.0" encoding="utf-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><soapenv:Body><XxxResponse xmlns="urn:ecs.wsapi.broadon.com"><Version>2.0</Version><DeviceId>{same decimal as request}</DeviceId><MessageId>{echo}</MessageId><TimeStamp>{ms since epoch}</TimeStamp><ErrorCode>0</ErrorCode><ServiceStandbyMode>false</ServiceStandbyMode>...</XxxResponse></soapenv:Body></soapenv:Envelope>
  ```
  The response has no whitespace between elements and is all on one line.

### 1.6 Error codes seen by Cemu. Source: `napi.h` L54-66
| Code | Meaning (Cemu's name / comment) |
| --- | --- |
| 701 | `ECS_NO_PERMISSION` (seen on AccountGetETickets) |
| 903 | `ECS_INVALID_DEVICE_TOKEN` |
| 928 | `IAS_DEVICE_CERT_ERROR`: "Device cert does not verify" (invalid signature or mismatching cert chain) |
| 954 | `IAS_INVALID_CHALLENGE` |
| 1301 | `NUS_SOAP_INVALID_VERSION` (wrong `Version` sent to NUS GetSystemCommonETicket) |

---

## 2. NUS: NetUpdateSOAP (`urn:nus.wsapi.broadon.com`, Version `1.0`)

### 2.1 GetSystemCommonETicket (observed: client code). Source: Cemu `napi_ec.cpp` L130-179
Request fields, in this order, after Version and MessageId:
| Element | Value |
| --- | --- |
| `nus:DeviceId` | decimal `(5<<32)\|deviceId` |
| `nus:RegionId` | `EUR`/`USA`/`JPN`/... |
| `nus:CountryCode` | 2-letter country |
| `nus:SerialNo` | console serial string. Cemu builds it as the SEEPROM 0xAC (8 bytes) + 0xB0 (16 bytes) strings concatenated; the dummy is `FEH000000000` (`iosu_crypto.cpp` L63-77) |
| `nus:TitleId` | **16 uppercase hex digits**, `{:016X}`, e.g. `000500301001420A`. Only **one** TitleId per request in Cemu |

```xml
<nus:GetSystemCommonETicket xsi:type="nus:GetSystemCommonETicketRequestType">
<nus:Version>1.0</nus:Version>
<nus:MessageId>EC-..-..</nus:MessageId><nus:DeviceId>21762290500</nus:DeviceId><nus:RegionId>EUR</nus:RegionId><nus:CountryCode>DE</nus:CountryCode><nus:SerialNo>FEH000000000</nus:SerialNo><nus:TitleId>000500301001420A</nus:TitleId></nus:GetSystemCommonETicket>
```

Response, element `GetSystemCommonETicketResponse`:
- `CommonETicket`: a single base64 Wii U ticket. Cemu decodes only the **first** element, using `child_value`.
- `Certs`: **repeated**, base64 each. Cemu reads all of them.
- Example values are not known from this cluster. The Cemu code implies this shape:
  `<CommonETicket>BASE64</CommonETicket><Certs>BASE64</Certs><Certs>BASE64</Certs>`
- If there are several TitleIds, whether `CommonETicket` repeats is **unknown** (inferred: yes).

How Cemu uses it (`DownloadManager.cpp` L385-432):
- It requests the system titles eShop, Friend List and Internet Browser (`0005003010014[0/1/2]0A`, `00050030100150..`, `00050030100120..` per region) so that it can download IDBE/metadata.
- It requires the ticket to parse as a Wii U ticket (title id high `0x0005xxxx`), to have the same title id as requested, and to be **non-personalized** (`deviceId` field at ticket offset 0x1D8 == 0). Otherwise the ticket is dropped.

### 2.2 GetSystemTitleHash: **unknown** in Cemu
- `napi.h` L314-315 declares `void NAPI_NUS_GetSystemUpdate(); void NAPI_NUS_GetSystemTitleHash();` but there is no implementation anywhere in Cemu.
- Behaviour hint (**observed**, third-party capture summary; the raw capture is not public): during a Wii U title update on EU 5.5.5E, the console calls `nus.wup.shop` **GetSystemTitleHash** for system titles (`openpak__nn-inkay/docs/update-path.md` L4, L9).

### 2.3 GetSystemUpdate: **unknown** for Wii U in this cluster
- Wii-only hint (OatmealDome gist L23-74; Wii, `wii libnup/1.0`, weak):
  - Request: `GetSystemUpdateRequest` with `Version 1.0`, `MessageId`, `DeviceId`, `RegionId`.
  - Response: `ContentPrefixURL`, `UncachedContentPrefixURL`, repeated `TitleVersion{TitleId,Version,FsSize}`, `UploadAuditData`.
- The gist also lists the Wii U system CDN as `http://nus.cdn.wup.shop.nintendo.net/ccs/download` (L100). Kinnay `NUS-Server.md` L32-33 agrees (device type 5).

---

## 3. IAS: IdentityAuthenticationSOAP (`urn:ias.wsapi.broadon.com`, Version `2.0`)

### 3.1 GetChallenge (observed: client code). Source: Cemu `napi_ec.cpp` L183-207
Request fields: `ias:DeviceId`, `ias:Region`, `ias:Country`. There is no DeviceToken, AccountId or cert.

```xml
<ias:GetChallenge xsi:type="ias:GetChallengeRequestType">
<ias:Version>2.0</ias:Version>
<ias:MessageId>EC-..-..</ias:MessageId><ias:DeviceId>21762290500</ias:DeviceId><ias:Region>EUR</ias:Region><ias:Country>DE</ias:Country></ias:GetChallenge>
```

Response `GetChallengeResponse`: `Challenge` (string).
- Cemu's comment says the DeviceId is "not validated but the generated Challenge is bound to this DeviceId" (L190).
- A later GetRegistrationInfo with a different DeviceId or a stale challenge gets error **954**.
- Pretendo upstream returns `Challenge` `123456789` with `xmlns="urn:ecs.wsapi.broadon.com"`. The namespace is wrong (copy-paste), but Cemu ignores namespaces (`/home/user/SOAP` git `0e2615a:src/wup/routes/ias.js` L21-44). That upstream code also reads `body.get('ecs:GetChallenge')`, so it would never match a real `ias:`-prefixed request. This is a bug to avoid (server-impl).

### 3.2 GetRegistrationInfo (observed: client code). Source: Cemu `napi_ec.cpp` L209-287
Request fields, in this order:
| Element | Value |
| --- | --- |
| `ias:DeviceId` | must match the DeviceId used for GetChallenge (L215) |
| `ias:Region` | |
| `ias:Country` | |
| `ias:Challenge` | the string from GetChallenge |
| `ias:Signature` | base64 of 60 bytes: raw ECDSA `r` (30 bytes) followed by `s` (30 bytes) on curve sect233r1, signed over **SHA-256 of the exact ASCII string `<Challenge>{challenge}</Challenge>`** (L219-241; `ncrypto.h` ECCSig L51-67; `ncrypto.cpp` L688-726) |
| `ias:CertChain` | base64 of one 0x180-byte ECC "AP" certificate (details below) |
| `ias:DeviceCert` | base64 of the 0x180-byte console device certificate (ECC, issuer `Root-CA%08x-MS%08x`, name `NG%08X`; layout in `ncrypto.h` L80-108) |

The `CertChain` "AP" certificate (`ncrypto.cpp` L661-686):
- Issuer: the device cert issuer + `-` + the device cert name.
- Subject: `AP%08x%08x` with signer title id `00050010` / `10040300`, giving `AP0005001010040300`.
- Date: 0.
- Public key: a freshly generated key.
- Signed with the console's device private key.

Cemu's comment says the "string to sign ... differs depending on the call mode" (L220). Cemu only implements this query mode.

Response `GetRegistrationInfoResponse`:
- Parsed: `AccountId`, `DeviceToken`, `DeviceTokenExpired` (`true` makes Cemu log a warning).
- Full field list, from Cemu's comment at L267-283 (**observed** field names, placeholder values):
  ```xml
  <Version>2.0</Version>
  <DeviceId>1234567</DeviceId>
  <MessageId>EC-1234-1234</MessageId>
  <TimeStamp>123456789</TimeStamp>
  <ErrorCode>0</ErrorCode>
  <ServiceStandbyMode>false/true</ServiceStandbyMode>
  <AccountId>123456</AccountId>
  <DeviceToken>DEVICE_TOKEN_STR</DeviceToken>
  <DeviceTokenExpired>false/true</DeviceTokenExpired>
  <Country>COUNTRYCODE</Country>
  <ExtAccountId></ExtAccountId>
  <DeviceStatus>R</DeviceStatus>
  <Currency>EUR</Currency>
  ```
- Behaviour: Cemu caches `AccountId` + `DeviceToken` per NNID name. On the next connect it skips IAS and goes straight to ECS GetAccountStatus (`DownloadManager.cpp` L595-628).
- Errors: 928 (cert/signature does not verify) and 954 (bad challenge).

### 3.3 Other IAS methods: **unknown** in this cluster
AccountTransfer, AgreeEULA, CheckECard, DeleteExternalAccount, GetAccountAttributesByProfile, GetIVSData, Register, ReportIVSSync, SetCountry, SetExternalAccount, SetIVSData, Unregister: none of these are in Cemu, decaf, or the Pretendo/nn-soap Wii U code.
- Hints (server-impl, **3DS**): comments in Pretendo upstream `0e2615a:src/ctr/routes/ecs.js` say:
  - L40: returning `AccountId` `437151119` from GetAccountStatus "triggers IAS request with action SetIVSData".
  - L88: `IVSSyncFlag` `true` "will trigger an IAS request with action ReportIVSSync, but sends no data".
- nn-inkay `docs/update-path.md` L14: IAS is **not** called during a title update; it is used for shop sign-in only (observed summary).

---

## 4. ECS: ECommerceSOAP (`urn:ecs.wsapi.broadon.com`, Version `2.0`)

### 4.1 GetAccountStatus (observed: client code + real 3DS dump + server-impl field set). Source: Cemu `napi_ec.cpp` L309-393
Request fields:
- `ecs:DeviceId`, `ecs:Region`, `ecs:Country`.
- Then `ecs:AccountId` (the IAS AccountId) and `ecs:DeviceToken` (`WT-`+md5hex), but only if they are known.
- **No `DeviceCert`**: the real server "complains if present" (`napi_helper.cpp` L398).

```xml
<ecs:GetAccountStatus xsi:type="ecs:GetAccountStatusRequestType">
<ecs:Version>2.0</ecs:Version>
<ecs:MessageId>EC-..-..</ecs:MessageId><ecs:DeviceId>21762290500</ecs:DeviceId><ecs:Region>EUR</ecs:Region><ecs:Country>DE</ecs:Country><ecs:AccountId>123456</ecs:AccountId><ecs:DeviceToken>WT-aecb3f50394c27713788beaaa2245633</ecs:DeviceToken></ecs:GetAccountStatus>
```

A real Wii U console also sends `ecs:Region` and `ecs:Country` here, e.g. `EUR`/`IE` (observed by the nn-soap operator: `openpak__nn-soap/src/wup/routes/ecs.js` L9-10; `CHANGELOG.md` L9).

Response `GetAccountStatusResponse`, as parsed by Cemu:
- `AccountId`.
- `AccountStatus`: the first character is `R` (registered), `T` (transferred) or `U` (unregistered). With `U`, Cemu aborts: "Account is not registered" (`DownloadManager.cpp` L219-223).
- `ServiceURLs`, **repeated**, each `<ServiceURLs><Name>..</Name><URI>..</URI></ServiceURLs>`. Names, matched case-insensitively:
  `ContentPrefixURL`, `UncachedContentPrefixURL`, `SystemContentPrefixURL`, `SystemUncachedContentPrefixURL`, `EcsURL`, `IasURL`, `CasURL`, `NusURL`. Unknown names are logged.
- Cemu **overrides its own endpoints** with the returned `ContentPrefixURL`, `UncachedContentPrefixURL`, `IasURL`, `CasURL`, `NusURL` and **`EcsURL`** (L378-391). All later ECS calls go to the returned `EcsURL`. A replacement server must therefore return **its own** URLs here, or leave them out.
- `SystemContentPrefixURL` and `SystemUncachedContentPrefixURL` are parsed but never used by Cemu.

**Real response (observed, 3DS device type 4, 2015).** From the yifanlu gist `gistfile1.xml`, with the device id redacted:
```xml
<?xml version="1.0" encoding="utf-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><soapenv:Body><GetAccountStatusResponse xmlns="urn:ecs.wsapi.broadon.com"><Version>2.0</Version><DeviceId>{4<<32|id}</DeviceId><MessageId>EC-{4<<32|id}-121712521</MessageId><TimeStamp>1427134562983</TimeStamp><ErrorCode>0</ErrorCode><ServiceStandbyMode>false</ServiceStandbyMode><AccountStatus>R</AccountStatus><ServiceURLs><Name>ContentPrefixURL</Name><URI>http://ccs.cdn.c.shop.nintendowifi.net/ccs/download</URI></ServiceURLs><ServiceURLs><Name>UncachedContentPrefixURL</Name><URI>https://ccs.c.shop.nintendowifi.net/ccs/download</URI></ServiceURLs><ServiceURLs><Name>SystemContentPrefixURL</Name><URI>http://nus.cdn.c.shop.nintendowifi.net/ccs/download</URI></ServiceURLs><ServiceURLs><Name>SystemUncachedContentPrefixURL</Name><URI>https://ccs.c.shop.nintendowifi.net/ccs/download</URI></ServiceURLs><ServiceURLs><Name>EcsURL</Name><URI>https://ecs.c.shop.nintendowifi.net/ecs/services/ECommerceSOAP</URI></ServiceURLs><ServiceURLs><Name>IasURL</Name><URI>https://ias.c.shop.nintendowifi.net/ias/services/IdentityAuthenticationSOAP</URI></ServiceURLs><ServiceURLs><Name>CasURL</Name><URI>https://cas.c.shop.nintendowifi.net/cas/services/CatalogingSOAP</URI></ServiceURLs><ServiceURLs><Name>NusURL</Name><URI>https://nus.c.shop.nintendowifi.net/nus/services/NetUpdateSOAP</URI></ServiceURLs></GetAccountStatusResponse></soapenv:Body></soapenv:Envelope>
```
In this dump `AccountId` is **absent** (an unregistered-token or pre-registration call?). `ServiceURLs` come last, in the order shown.

**Wii U field set (server-impl).** Pretendo upstream `0e2615a:src/wup/routes/ecs.js` L22-95, which looks capture-derived:
`Version 2.0, DeviceId, MessageId, TimeStamp, ErrorCode 0, ServiceStandbyMode false, AccountId, AccountStatus R, Balance{Amount 999, Currency USD}, EulaVersion 0, Country US, Region USA, AccountAttributes{Name LOYALTY_LOGIN_NAME, Value ''}, TIV[] (none), ServiceURLs x8, IVSSyncFlag false, CountryAttribits 12`.
- `CountryAttribits` is spelled that way in the source. It may be a typo for `CountryAttributes`; unknown.
- The Wii U ServiceURLs values there are:
  - ContentPrefixURL `http://ccs.cdn.wup.shop.nintendo.net/ccs/download`
  - UncachedContentPrefixURL `https://ccs.wup.shop.nintendo.net/ccs/download`
  - SystemContentPrefixURL `http://nus.cdn.wup.shop.nintendo.net/ccs/download`
  - SystemUncachedContentPrefixURL `https://ccs.wup.shop.nintendo.net/ccs/download`
  - EcsURL `https://ecs.wup.shop.nintendo.net/ecs/services/ECommerceSOAP`
  - IasURL `https://ias.wup.shop.nintendo.net/ias/services/IdentityAuthenticationSOAP`
  - CasURL `https://cas.wup.shop.nintendo.net/cas/services/CatalogingSOAP`
  - NusURL `https://nus.wup.shop.nintendo.net/nus/services/NetUpdateSOAP`
- Kinnay `NUS-Server.md` L32-33 confirms the content prefix pattern for device type 5.

Behaviour (observed summary, nn-inkay `docs/update-path.md` L13):
- During a Wii U title update, ECS **GetAccountStatus is the only ECS action called**.
- The console then downloads TMD/contents using the returned `ccs`/`nus` ServiceURLs. With stock Nintendo URLs in the answer, a third-party ECS was enough for updates to work.
- IOSU nim-boss `.rodata` holds the Wii U ECS URL twice and the NUS URL, but **no** Wii U IAS or CAS URL (Inkay `src/iosu_url_patches.h` L18-20). This suggests (inferred) that IOSU learns IAS and CAS from `ServiceURLs`, or that the eShop applet has its own copies.

### 4.2 AccountListETicketIds (observed: client code). Source: Cemu `napi_ec.cpp` L395-452
Request fields: `ecs:DeviceId`, `ecs:Region`, `ecs:Country`, `ecs:AccountId`, `ecs:DeviceToken` (WT-).

Response `AccountListETicketIdsResponse`: **repeated `TIV`** elements, as direct children of the response element.
- **TIV format:** `<ticketId>.<ticketVersion>`, both **decimal**.
  - `ticketId` is parsed as a **signed 64-bit** integer.
  - `ticketVersion` is an unsigned 32-bit integer.
  - The `.` is **mandatory**. Without it the version parse fails and the whole response is rejected as `XML_ERROR` (L425-449).
- Cemu's comment: "ticketVersion starts at 0 and increments every time the ticket is updated (e.g. for AOC content, when purchasing additional DLC packages)" (L426).
- Consistency rules a server should follow (Cemu `DownloadManager.cpp` L358-359; debug asserts):
  - `ticketId` = the big-endian u64 at **ticket offset 0x1D0**.
  - `ticketVersion` = the big-endian u16 at **ticket offset 0x1E6** (Cemu reads it as "titleVersion"/ticket version; `ncrypto.cpp` struct L169-204, `ncrypto.h` L129-132).
- Example (constructed from the parser, not a dump):
  `<AccountListETicketIdsResponse xmlns="urn:ecs.wsapi.broadon.com"><Version>2.0</Version>...<ErrorCode>0</ErrorCode><ServiceStandbyMode>false</ServiceStandbyMode><TIV>1234567890123456.0</TIV><TIV>1234567890123457.2</TIV></AccountListETicketIdsResponse>`
- Pretendo upstream's 3DS handler returns `TIV: []` with the same element name (`0e2615a:src/ctr/routes/ecs.js` L96-115). Its GetAccountStatus also carries a `TIV` list (comment: "List of ticket IDs here").

How the results are used (`DownloadManager.cpp` L320-383):
- For each TIV, Cemu skips the ticket if it already has the same ticketId **and** version cached.
- If the version differs, it deletes the cached ticket and re-fetches it.
- Otherwise it calls AccountGetETickets with that single TicketId.

### 4.3 AccountGetETickets (observed: client code). Source: Cemu `napi_ec.cpp` L454-516
Request fields, in this order:
| Element | Value |
| --- | --- |
| `ecs:DeviceId` | |
| `ecs:Region` | |
| `ecs:Country` | |
| `ecs:AccountId` | |
| `ecs:DeviceToken` | `WT-`+md5hex |
| `ecs:DeviceCert` | base64 0x180-byte device cert. **Sent here**, unlike GetAccountStatus |
| `ecs:TicketId` | **decimal** signed int64, one per request in Cemu |

Pretendo upstream notes "THERE CAN BE MULTIPLE TICKET IDS" and parses `ecs:TicketId` as a list (`0e2615a:src/wup/routes/ecs.js` L97-99). Multiple TicketIds are therefore inferred possible.

```xml
<ecs:AccountGetETickets xsi:type="ecs:AccountGetETicketsRequestType">
<ecs:Version>2.0</ecs:Version>
<ecs:MessageId>EC-..-..</ecs:MessageId><ecs:DeviceId>21762290500</ecs:DeviceId><ecs:Region>EUR</ecs:Region><ecs:Country>DE</ecs:Country><ecs:AccountId>123456</ecs:AccountId><ecs:DeviceToken>WT-...</ecs:DeviceToken><ecs:DeviceCert>BASE64(0x180)</ecs:DeviceCert><ecs:TicketId>1234567890123456</ecs:TicketId></ecs:AccountGetETickets>
```

Response `AccountGetETicketsResponse`:
- `ETickets`: base64 ticket. Cemu reads only the first element.
- `Certs`: repeated base64. Cemu keeps all of them.
- Cemu comment, L508-513: `<ETickets>BASE64_TIK?</ETickets><Certs>BASE64_CERT</Certs><Certs>BASE64_CERT</Certs>`.
- Pretendo upstream sends `ETickets` as an array plus two `Certs`. Those are the public CA00000003 and XS0000000c certs, embedded at `0e2615a:src/wup/routes/ecs.js` L131-135 (path reference only).
- Error **701** `ECS_NO_PERMISSION` is seen on this call.

**Personalisation (important).** Source: `DownloadManager.cpp` L353-381; `ncrypto.cpp` L348-388.
- Cemu **requires** the ticket from AccountGetETickets to be personalised: `deviceId` at ticket offset 0x1D8 must be non-zero and equal to the console's 32-bit device id. A non-personalised ECS ticket is **discarded**, with the log "Unexpected result. ECS ticket not personalized".
- To recover the title key, Cemu does the following:
  1. ECDH between the ECC public key in the ticket at **offset 0x180** and the device private key (sect233r1).
  2. SHA-1 of the shared secret; the first 16 bytes are the AES key.
  3. AES-128-CBC decrypt of the encrypted title key at **0x1BF**, with IV = ticketId (8 bytes BE) followed by 8 zero bytes.
- The result is still the common-key-encrypted title key. Cemu then zeroes `deviceId` (0x1D8) and `accountId` (0x21C).
- **Server implication:** a server that wants Cemu's Download Manager to accept its tickets must personalise them with the `DeviceCert` public key sent in this request. The behaviour of a real console with non-personalised tickets is unknown from this cluster. Pretendo upstream serves raw `title.tik` files unchanged, and nn-soap `CHANGELOG.md` L36 quotes the upstream commit "eShop goes online now! Still can't download titles".
- Wii U ticket validity check in Cemu: title id high `>>16 == 0x5` (`ncrypto.cpp` L276-278).

### 4.4 Other ECS methods: **unknown** in this cluster
AccountCheckBalance, AccountDeleteTitleETickets, AccountGetETicketDetails, AccountListPurchaseHistory, AccountPurchaseTitle, AccountReplenishment, CheckECard, CurrencyAccountsCheckBalance, DeleteSavedCard, DownloadExpressETicket, GetCountryAttributes, GetPurchaseInfo, GetStandbyMode, GetTaxLocation, GetTaxes, GetWalletInfo: none of these are implemented by Cemu, decaf, Pretendo upstream or nn-soap for Wii U. Only the names are known (kinnay `ECS-Server.md`).

---

## 5. CAS: CatalogingSOAP
**Unknown** in this cluster. No Wii U client or server here calls CAS.
- The endpoint `https://cas.wup.shop.nintendo.net/cas/services/CatalogingSOAP` is known from ServiceURLs (Pretendo upstream) and kinnay `CAS-Server.md` L6, with UA `EVL EC 040800 ...` (kinnay L11).
- On Wii U the in-game catalogue (nn::ec, decaf `src/libdecaf/src/cafe/libraries/nn_ec/*`) is only HLE object stubs: `ShoppingCatalog`, `Catalog`, `ItemList`, `Query`, `Money`. There are no URLs or network code. Cemu's `nn_ec.cpp` only stubs the `Money` constructor.

---

## 6. CCS / NUS CDN (not SOAP)

### 6.1 Cemu (observed: client code). Source: `napi_ec.cpp` L518-595
`<Uncached>` = `UncachedContentPrefixURL` from ServiceURLs, defaulting to `https://ccs.wup.shop.nintendo.net/ccs/download`. `<Cached>` = `ContentPrefixURL`, defaulting to `http://ccs.cdn.wup.shop.nintendo.net/ccs/download`.

| What | Method + URL (all hex is **lowercase**) | TLS | Timeout |
| --- | --- | --- | --- |
| TMD of a given version | `GET <Uncached>/{tid:016x}/tmd.{version decimal}?deviceId={(5<<32)\|id decimal}&accountId={IAS AccountId}` | client cert WIIU_COMMON_1 | 180 s |
| Latest TMD | `GET <Uncached>/{tid:016x}/tmd?deviceId=..&accountId=..` | same | 180 s |
| Common ticket (cetk) | `GET <Uncached>/{tid:016x}/cetk` (no query) | same | 180 s |
| Content | `GET <Cached>/{tid:016x}/{contentId:08x}`. **No `.app` suffix**. Streamed, so the body can be large | `http://` | none |
| H3 hash table | `GET <Cached>/{tid:016x}/{contentId:08x}.h3` | | default 60 s |

- Example: `https://ccs.wup.shop.nintendo.net/ccs/download/0005000e10101e00/tmd.80?deviceId=21762290500&accountId=123456`.
- The `.h3` download is currently commented out in the Download Manager (`DownloadManager.cpp` L1081-1090). Cemu verifies hashed content from the TMD instead.
- TMD choice (`DownloadManager.cpp` L983-1010):
  - **AOC (DLC)**: always the latest `tmd`.
  - Other titles: `tmd.<version>` first, then fall back to the latest `tmd` on failure.
- cetk use (L435-493): only for **updates** (`0005000E...`). The ticket's title id must match, and the version at 0x1E6 must equal the available version from the tagaya list.
- HTTP status handling (`napi_helper.cpp` L273-290):
  - 4xx/5xx other than 400 means failure.
  - Any other non-200 status, **including 400**, counts as success if the body is non-empty.
  - **Server implication:** return a plain 404 (with no misleading 400 + body) for missing files.
- Redirects are followed, up to 2 (L133-134).
- After download, Cemu writes `title.tmd` and `title.tik` (the ECS/cetk ticket) into the package folder. For AOC it also copies `title.tik` to `usr/title/0005000c/xxxxxxxx/code/title.tik` (L1316-1357).

### 6.2 Other Wii U CDN clients (observed: client code)
- **NUSspli** (Wii U homebrew):
  - Base `http://ccs.cdn.wup.shop.nintendo.net/ccs/download/` (`include/downloader.h` L49), lowercase hex (`src/utils.c` L87-92).
  - Files: `/{tid}/tmd` or `/{tid}/tmd.{ver}` (`src/menu/predownloadMenu.c` L449-458), `/{tid}/cetk` (`src/downloader.c` L1983), `/{tid}/{cid}` and `/{tid}/{cid}.h3` (L2075-2090).
  - UA `NUSspli/<version>` (L66, L608).
  - It uses **parallel HTTP Range requests and expects `206` with `Content-Range`**, falling back to a single stream if the server ignores Range (L712, L811, L881, L916-934, L1125, L1325).
  - It treats a 404 on the TMD as "title not found" (L1784).
  - It fetches the OSv10 cetk `000500101000400a/cetk` to extract the XS0000000c cert at **offset 0x350** (`src/ticket.c` L75-77, L170).
- **WiiUDownloader** (Go):
  - Base `http://ccs.cdn.c.shop.nintendowifi.net/ccs/download/<tid>`. This is the **3DS** CDN host used for Wii U titles, which suggests a shared backend.
  - Files: `/tmd` or `/tmd.{ver}` (`titlefiles.go` L85-91; `downloader.go` L549-558), `/cetk` (`downloader.go` L483-490), and content as `/{%08X}` with **uppercase** CID plus `/{CID}.h3` (`titlefiles.go` L115, L169-190).
  - UA `WiiUDownloader`, and a `Range: bytes=N-` header for resume (`downloader.go` L202-207).
  - The cetk cert chain is read at 0x350, length 0x300 (`certificate.go` L17-19, L29).
  - **Server implication:** the CDN must accept **both cases** of title-id and content-id hex.
- **FunKiiU** (Python): `http://ccs.cdn.c.shop.nintendowifi.net/ccs/download/{tid}`, with `/tmd`, `/cetk`, `/{cid}` and `/{cid}.h3`; a 404 on `.h3` is ignored (`FunKiiU.py` L262-321).
- **Cetk layout** as implied by these clients: Wii U ticket of 0x350 bytes (0x2A4 header + 0xAC v1 section), then the XS0000000c cert (0x300), then the CA00000003 cert (0x400) (NUSspli `include/ticket.h` L104-180, `src/ticket.c` L75-77).

### 6.3 Pretendo upstream CDN (server-impl). Source: `/home/user/SOAP` `0e2615a:src/wup/routes/ccs.js`, `ccs-cdn.js`
- `ccs.wup.shop` `/ccs/download/:titleId/:file` serves `titles/wup/{aoc|patch|title}/<tid>/title.tmd` for any file starting with `tmd`, **ignoring the version**.
- `ccs.cdn.wup.shop` serves `<file>.app`, or `<file>` when it ends in `.h3`.
- Title-type routing is by uppercase prefix: `0005000C` (aoc), `0005000E` (patch), `00050000` (title). This is a case bug for lowercase requests (Cemu/NUSspli).
- It does not serve cetk.

---

## 7. Adjacent non-SOAP Wii U services used by the update path

- **Tagaya version list** (observed: client code). Source: Cemu `napi_version.cpp`:
  - `GET https://tagaya.wup.shop.nintendo.net/tagaya/versionlist/{Region}/{Country or NN}/latest_version` (L34). Response:
    `<version_list_info><version>N</version><fqdn>HOST</fqdn></version_list_info>` (L51-57).
  - Then `GET https://{fqdn}/tagaya/versionlist/{Region}/{Country}/list/{N}.versionlist` (L66). Response (comment L80-87):
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><version_list format_version="1.0"><version>1615</version><titles><title><id>0005000E10100600</id><version>16</version></title>...`
  - TLS uses the ACCOUNT client cert (id 3) and CAs 102/105.
  - IOSU format strings: `.../tagaya/versionlist/%s/%s/%s` and `.../%s/%s/latest_version` (Inkay `iosu_url_patches.h` L14-15).
- **IDBE icons:** `GET https://idbe-wup.cdn.nintendo.net/icondata/{(tid>>8)&0xFF:02X}/{tid:016X}.idbe` (Cemu `napi_idbe.cpp` L74). IOSU also has a `%016llX-%d.idbe` variant (Inkay L27-30).
- **eShop applet:** the entry page is `https://ninja.wup.shop.nintendo.net/ninja/wood_index.html?`, and the allowlist domain is `samurai.wup.shop.nintendo.net` (Inkay `src/patches/eshop_applet.cpp` L34-53). This is not SOAP. nn-soap's `src/wup/routes/ninja.js` is only a probe page.

---

## 8. Cemu connect flow (observed: client code). Source: `DownloadManager.cpp` L595-652
1. Load the cached IAS `AccountId` + `DeviceToken`. If there are none: **IAS GetChallenge**, then **IAS GetRegistrationInfo** (L187-208).
2. **ECS GetAccountStatus**: abort if the status is `U`, then adopt the ServiceURLs (L210-226).
3. **ECS AccountListETicketIds**, then **ECS AccountGetETickets** for each new or changed TIV, then depersonalise (L320-383).
4. **NUS GetSystemCommonETicket** for 3 system titles (L385-432).
5. Tagaya version list, then **CCS cetk** for available updates (L435-493).
6. IDBE icons for every ticket (L504-515).
7. On download: **CCS TMD**, then **CDN content** (L983-1160).

Cemu never calls Register, AccountPurchaseTitle, CAS, or any balance or tax method.

---

## 9. Other projects surveyed

| Project | Wii U SOAP? | Notes |
| --- | --- | --- |
| decaf-emu | No | `ios/nim` handles only nim/boss IPC servers with no network. `nn_ec` is HLE stubs. |
| Cemu `iosu_nim.cpp` | No SOAP | Tagaya list + IDBE only. Update packages are built from the tagaya list (L57-152). |
| Pretendo SOAP (upstream of `/home/user/SOAP`) | ECS GetAccountStatus, AccountGetETickets; IAS GetChallenge; CCS/CDN | Field sets above. Hard-coded ticket lookup by TicketId. The IAS handler reads `ecs:GetChallenge` (bug). Responses use `xmlbuilder`, unprefixed `XxxResponse` + `xmlns`. |
| openpak/nn-soap | Same as Pretendo | Adds: echo of the request `ecs:Region`/`ecs:Country`; 400 for non-SOAP posts; `samurai`/`ninja` probe routes; capture tooling. Its `docs/protocol.md` is empty. |
| ReviveShop (thecatlinkids2-ctrl) | Wii U side = Pretendo SOAP + "Grove" + "ReviveNUSspli" catalog (`control-panel/backends.py` L6, L34-53) | Its own `ecs.py`/`ias.py`/`cas.py` are 3DS-only (shopdeck fork) with 3DS UA checks. |
| PretendoNetwork/Inkay, openpak/nn-inkay | Client patches | IOSU URL table (above). nn-inkay `docs/update-path.md` holds a capture summary of a real Wii U update. |
| WiiUDownloader, NUSspli, FunKiiU | CDN only | URL formats, Range, case, cetk layout (above). |
| NUS-Downloader-WiiU (zhuowei) | Wii/DSi NUS only | `wii libnup/1.0`; `GetSystemUpdateRequest` to `nus.shop.wii.com` (`NUS Downloader/Form1.cs` L1904-2036). Weak hint. |

---

## 10. Method coverage summary (from this cluster)

| Service.Method | Confidence | Where |
| --- | --- | --- |
| NUS.GetSystemCommonETicket | observed (client code) | Cemu `napi_ec.cpp` L130-179 |
| NUS.GetSystemTitleHash | unknown (only "is called during updates", observed summary) | nn-inkay `docs/update-path.md` L9 |
| NUS.GetSystemUpdate | unknown for Wii U (Wii hint only) | OatmealDome gist |
| IAS.GetChallenge | observed (client code) | Cemu L183-207 |
| IAS.GetRegistrationInfo | observed (client code + field-list comment) | Cemu L209-287 |
| IAS.* (other 11) | unknown (3DS-only behaviour hints for SetIVSData/ReportIVSSync) | Pretendo upstream ctr comments |
| ECS.GetAccountStatus | observed (client code; real 3DS dump; Wii U server-impl field set) | Cemu L309-393; yifanlu gist; Pretendo upstream |
| ECS.AccountListETicketIds | observed (client code) | Cemu L395-452 |
| ECS.AccountGetETickets | observed (client code) | Cemu L454-516 |
| ECS.* (other 16) | unknown | n/a |
| CAS.* (all 13) | unknown | n/a |
| CCS tmd / tmd.N / cetk / content / .h3 | observed (client code, several clients) | section 6 |
