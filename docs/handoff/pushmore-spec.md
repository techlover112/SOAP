# Wii U Pushmore automatic title delivery

**Implementation handoff for Claude · 14 December 2026**

Claude, add three GET routes to the existing Wii U service. Pushmore publishes a revision record and two delivery-task manifests. The existing ECS SOAP service participates between the revision GET and the list GETs. Route each request by host, method and path before choosing a response serializer.

**Evidence boundary.** The console accepted the binary revision response below, issued ECS `GetAccountStatus`, fetched the device list, and then requested the country list after an empty device response. The user found the two list files and the registration-status file at zero bytes. The XML contract comes from static analysis of the supplied IOS-NIM-BOSS firmware. The planned XML tests have **not been run**. No populated manifest, title registration, content transfer or installation has been demonstrated by this project.

## 1. Route contract

| Method and production URL template | Return on success | Lookup key |
|---|---|---|
| `GET http://pushmore.wup.shop.nintendo.net/pushmore/r/{token}` | HTTP 200, exactly 24 binary bytes | Device token → current device and country list pairs |
| `GET https://pushmo.wup.shop.nintendo.net/pushmo/d/{token}/{deviceRevision}` | HTTP 200, UTF-8 XML delivery-task list | Device token and decimal revision |
| `GET https://pushmo.wup.shop.nintendo.net/pushmo/c/{countryListId}/{countryRevision}` | HTTP 200, UTF-8 XML delivery-task list | Decimal country list ID and revision |

The spelling changes from **pushmore** to **pushmo** in both the hostname and the path. The revision GET has no request body. The console produces a 32-character lowercase hexadecimal token from its ID provider. Treat it as an opaque key and use the same token for the revision and device-list routes. The country route contains no device token. The captured country list ID of 1 was an input supplied by the test server. The USA title examples below do not establish any Nintendo mapping from ID 1 to the United States.

Suggested response headers are `application/octet-stream` for the binary and `application/xml; charset=utf-8` for XML. Set `Content-Length` to the serialized byte count if the framework needs it. The exact MIME types are implementation choices. Send the bytes directly. A SOAP envelope, base64 wrapper, JSON string or printable hex dump changes the body seen by NIM. The console test used a redirected setup. The URL templates above give the firmware defaults.

### Where the existing SOAP handler fits

1. NIM obtains the revision record and compares both advertised pairs against local registration state.
2. On the observed changed-list path, NIM makes the existing ECS SOAP `GetAccountStatus` call, namespace `urn:ecs.wsapi.broadon.com`, service level `SYSTEM`. A successful response from the user's own ECS implementation allowed the list GETs to proceed. Preserve that working handler and its normal account decisions.
3. NIM fetches whichever eligible lists need refreshing, in device-then-country order when both qualify. It saves each response body, opens the local files, decodes the manifests, and constructs local registration state.
4. The update-and-register operation can then evaluate title tasks. Registration, entitlement checks, scheduling, acquisition of metadata/content and installation are later stages. A manifest advertises a title ID. It contains no package bytes or per-title CDN URL.

## 2. Revision response and encoding

| Offset | Big-endian unsigned 32-bit word | Captured value |
|---|---|---:|
| 0x00 | Format marker. NIM checks equality to 1. | 1 |
| 0x04 | Unknown word. Preserve zero for compatibility with the capture. | 0 |
| 0x08 | Device list ID | 1 |
| 0x0C | Device revision, used in the device URL | 9999 |
| 0x10 | Country list ID, used in the country URL | 1 |
| 0x14 | Country revision, used in the country URL | 9999 |

Hex view of the captured response body:

```text
00 00 00 01  00 00 00 00  00 00 00 01
00 00 27 0F  00 00 00 01  00 00 27 0F
```

Reference serializer with an example call:

```python
import struct

def encode_pushmore_revision(device_id, device_rev, country_id, country_rev):
    return struct.pack(">6I", 1, 0, device_id, device_rev, country_id, country_rev)

body = encode_pushmore_revision(1, 9999, 1, 9999)
```

The worker skips a list whose **ID** is `0xFFFFFFFF`. For example, `(1, 9999, 0xFFFFFFFF, 0)` as serializer arguments advertises only the device list. This follows the worker branch and has not been tried on the console. For an active list containing zero tasks, advertise a real list ID and serve a complete XML document with an empty `taskList`.

## 3. Matched HTTP bodies for a multi-title USA test

These two XML documents match the binary record in section 2. The device response requests delivery of two USA titles for one console. The country response illustrates a second pair shared by clients that receive that country list ID. The task IDs are illustrative and distinct across both lists. `titleVersion="0"`, `titleType="0"` and `taskType="0"` are fixture choices. Validate versions against the intended catalog and verify policy values on hardware before treating this as a production delivery example.

### Device response · GET /pushmo/d/{token}/9999

```xml
<?xml version="1.0" encoding="UTF-8"?>
<autoTitleDelivery formatVersion="1" type="dtl">
  <taskList listId="1" revision="9999">
    <task taskId="1001" titleId="1407383743151361" titleVersion="0" titleType="0" taskType="0" isDummy="false"/>
    <task taskId="1002" titleId="1407375153272064" titleVersion="0" titleType="0" taskType="0" isDummy="false"/>
  </taskList>
</autoTitleDelivery>
```

### Country response · GET /pushmo/c/1/9999

```xml
<?xml version="1.0" encoding="UTF-8"?>
<autoTitleDelivery formatVersion="1" type="dtl">
  <taskList listId="1" revision="9999">
    <task taskId="1003" titleId="1407375153224704" titleVersion="0" titleType="0" taskType="0" isDummy="false"/>
    <task taskId="1004" titleId="1407375153223680" titleVersion="0" titleType="0" taskType="0" isDummy="false"/>
  </taskList>
</autoTitleDelivery>
```

| Fixture | Title | Hex ID | Decimal for XML |
|---|---|---|---:|
| device | Pikmin 3 demo | `000500021012BD01` | `1407383743151361` |
| device | Rayman Legends Challenges App | `0005000010139500` | `1407375153272064` |
| country | The Wonderful 101 | `000500001012DC00` | `1407375153224704` |
| country | Kung Fu Rabbit | `000500001012D800` | `1407375153223680` |

The hex column is for catalog lookup. The XML reader expects the **decimal representation** of that ID. For example, `int("000500021012BD01", 16)` gives `1407383743151361`. Preserve full 64-bit precision in storage and during serialization. In JavaScript, build general 64-bit fields from strings with `BigInt` and serialize them with `.toString(10)`. The Pikmin 3 demo ID comes from the project notes. The other USA title mappings come from the [WiiUBrew title database](https://www.wiiubrew.org/wiki/Title_database).

## 4. XML schema recovered from this firmware

XML names are case-sensitive. Use the unqualified elements shown here. A downloaded document has root type `dtl`. Device and country use the same descriptor. Each HTTP response should contain one `taskList`, since the update worker takes the first decoded slot from each input file. The shared root reader can hold two slots, which NIM uses for its local status document.

| Location | Attributes or content | Values and behavior |
|---|---|---|
| `autoTitleDelivery` | Required `formatVersion`, `type` | Version `1`. Root type table contains `dtl` (downloads) and `tsl` (local status). |
| `autoTitleDelivery/taskList` | Required `listId`, `revision` | Unsigned 32-bit decimal. Use the pair advertised for this endpoint. |
| `taskList/task` | Required `taskId`, `titleId`, `titleVersion`, `titleType`, `taskType` | 0–64 tasks per list. Each task becomes one in-memory entry. |
| `task/@isDummy` | Optional Boolean | `true` or `false`; absence defaults to false. |
| `task/account` | Optional `type`, `id` | Type table: `none` = 0, `network` = 1, `device` = 2. Defaults are `none` and 0. ID uses the 64-bit decimal handler. Matching depends on local settings. |
| `task/addOnContents` | Repeated `index` children | Up to 64 entries. Each `index` has a required unsigned 16-bit decimal `value` from 0 through 65535. Actual content indices are title-specific. |
| `task/titleTag` | CDATA text | Writer emits CDATA. Reader requires the measured length to be below its configured capacity of 1024. Keep tags short. |
| `task/dummyInfo` | Child elements below | Dummy task configuration. Omit for ordinary title delivery. |
| `task/status` | Required `condition`, `result`, `errorCode` when present | Conditions are `unregistered` = 0, `succeeded` = 1, `failed` = 2, `skipped` = 3. Result is unsigned 32-bit decimal; error code is signed 32-bit decimal. Omit status on fresh server tasks so a subsequent status observation has diagnostic value. |

**Numeric domains.** List IDs and revisions span 0–4294967295 with the binary sentinel behavior described above. Task ID, title ID and account ID read as unsigned 64-bit decimal, 0–18446744073709551615. The writer formats those bits using signed `%lld`, so ordinary positive title IDs round-trip unambiguously. Title version is signed 32-bit decimal, −2147483648 through 2147483647. Title type and task type occupy one byte each, 0–255. These are representation ranges. NIM applies additional checks during registration.

**Policy evidence.** In `FUN_e202e350`, title type 1 takes a patch/base-title check and expects a patch title ID. Title type 2 has distinct installed-version and add-on checks. Task type 3 is gated by a setting. A complete table mapping the remaining numeric values to retail behavior is open. The server should keep these fields explicit in its catalog.

### Dummy configuration

| Child under `dummyInfo` | Content |
|---|---|
| `execMode`, `initialState` | Decimal byte values. The XML descriptors supply no symbolic mode or state names. |
| `idbePath`, `installTitlePath` | Text with a configured capacity of 256 each. Measured length must be below capacity. |
| `totalDownloadSize`, `totalInstallSize` | Signed 64-bit decimal. Nonnegative sample sizes describe package sizes. |
| `downloadDuration`, `installDuration`, `intentionalErrorDuration` | Signed 64-bit decimal. The reader multiplies by 1,000,000 for its internal interval. The writer reverses that scaling. The wall-clock unit is unverified. |
| `intentionalResultError` | Contains `Result` (unsigned 32-bit decimal) and `ErrorCode` (signed 32-bit decimal) as child elements. Capitalization differs from the status attributes. |

This fragment illustrates all five optional task children. The dummy settings, tag, status and indices demonstrate syntax. Use the ordinary tasks in section 3 for the multi-title delivery trial.

```xml
<task taskId="2001" titleId="1407383743151361" titleVersion="0" titleType="0" taskType="0" isDummy="true">
  <account type="none" id="0"/>
  <addOnContents>
    <index value="0"/>
    <index value="1"/>
  </addOnContents>
  <titleTag><![CDATA[example-tag]]></titleTag>
  <dummyInfo>
    <execMode>0</execMode>
    <initialState>0</initialState>
    <idbePath/>
    <totalDownloadSize>0</totalDownloadSize>
    <totalInstallSize>0</totalInstallSize>
    <downloadDuration>0</downloadDuration>
    <installDuration>0</installDuration>
    <intentionalErrorDuration>0</intentionalErrorDuration>
    <intentionalResultError>
      <Result>0</Result>
      <ErrorCode>0</ErrorCode>
    </intentionalResultError>
    <installTitlePath/>
  </dummyInfo>
  <status condition="unregistered" result="0" errorCode="0"/>
</task>
```

## 5. Publishing and refresh behavior

**Recommended server model.** Store the device manifest by token and revision, and the country manifest by country list ID and revision. The project has no recovered country-assignment algorithm. The server chooses which country record to advertise for a given token using its own configured mapping. XML bytes and revision metadata should come from the same published snapshot.

- Publish both referenced XML bodies before exposing the corresponding revision record. Retain advertised versions long enough for in-flight polls and retries. The device URL omits the device list ID, so reusing the same token/revision for different bytes creates an ambiguity even if the internal ID changes.
- Keep revisions stable across identical polls. Increment the changed list's revision when its content changes. Keep task IDs stable for continuing entries; NIM matches previous per-task state using the list ID and task ID.
- At the outer comparison, an ID change or higher revision in either record opens the update path. After that gate, NIM considers each active list for download if the ID changed, its revision rose, or its local file is missing. A missing file alone does not open the outer gate.
- A zero-byte HTTP 200 can complete the transport step. To publish an empty set, send an actual root and a `taskList` with matching metadata. If a requested historical body is unavailable, record that lookup failure in the server logs. NIM's recovery from a missing server version has not been established.
- There is no task-result callback among these three routes. A successful list GET establishes that bytes were served. Inspect console state and subsequent activity to distinguish parsing, registration and transfer.

## 6. Console verification and failure diagnosis

The project's earlier transport run used revision 9999. The following two XML trials remain pending. All three routes need to agree on the revision for each run.

| Trial | Binary serializer arguments | Device XML | Country XML | Evidence to collect |
|---|---|---|---|---|
| 1 · zero tasks | `(1, 10000, 1, 10000)` | Example below | Same example | A newly committed two-list status document with revision 10000 in both slots supports successful parsing. |
| 2 · one task | `(1, 10001, 1, 10001)` | Use the first device task from section 3 and set the list revision to 10001. | Empty list at revision 10001 | A newly committed status entry for task 1001 and the Pikmin demo supports successful task decoding. Capture its condition, result and error code. |

```xml
<?xml version="1.0" encoding="UTF-8"?>
<autoTitleDelivery formatVersion="1" type="dtl">
  <taskList listId="1" revision="10000"></taskList>
</autoTitleDelivery>
```

After a successful single-task trial, publish the section 3 multi-title manifests at a fresh pair of revisions, for example 10002. Update both XML revisions, both lookup URLs and the advertised record. To establish a multi-title download, record registration and independent transfer evidence for at least two title IDs, such as matching Download Management entries with progress or title-specific content requests. An entry in the status file establishes less than a transfer or installation.

**Console files.** The firmware path prefix is `/vol/storage_mlc01/usr/save/system/nim/auto_title_delivery/`. The user's FTP view exposes it as `/storage_mlc/usr/save/system/nim/auto_title_delivery/`.

| File | Diagnostic use |
|---|---|
| `device_download_task_list.xml`, `country_download_task_list.xml` | Compare saved bytes with the HTTP bodies. Their presence alone establishes no parser result. |
| `task_register_status_list.tmp.xml` | The worker opens this file for writing before it completes the merge. A zero-byte temporary file is possible at that stage. |
| `task_register_status_list.xml` | NIM's persistent registration state. Its root type is `tsl`. The worker merges previous status for matching entries, writes the temporary document, then commits it. |

If the revision GET is the last request, check the advertised pairs against stored state. An existing empty or unreadable status file may also stop the stored-state read. If ECS is the last request, compare its response with the earlier successful SYSTEM account check. If both list GETs complete, compare the local bytes, inspect temporary and final status, and distinguish an empty file from a parsed zero-task document. A committed task followed by no transfer points to downstream account, version, entitlement, installed-state or scheduler checks. Preserve the request order, timestamps, result fields and file sizes for that run.

## 7. Client context and reverse-engineering anchors

The PPC client `nn_nim.rpl` sends IPC to `/dev/nim`. Automatic title delivery uses interface 0xF. Command 0 refreshes lists, 4 registers deliveries, and 5 combines both. Interface 9 handles automatic patch-update registration separately. Both the Wii U Menu (`men.rpx`) and `scope.rpx` import the combined operation. The Menu job runs once per posting after startup and storage-readiness gates. Project observations found polls at boot, including standby, and when returning to the Wii U Menu. A periodic idle interval and the precise standby trigger remain open.

The NIM configuration strings share the prefix `nn.nim.auto_title_delivery.` and include `push_delivery_enabled`, `update_list_enabled`, `account_matching_enabled`, `dummy_device_dtl_url`, `dummy_country_dtl_url` and `dummy_dtl_revision_url`. The NIM/BOSS process owns the list machinery. Historical BOSS database entries show patch TMD transfers, but no captured BOSS entry has yet been tied to a title from these Pushmore samples. The project has no evidence that an ECO notification payload is required.

Build fingerprint: `nimboss.elf`, SHA-256 `2cd8f18f627c4d6c25e06ae076c62c1dd3dc09460cb655035771def8825527b5`. Addresses below are virtual addresses in this image.

| Function or object | Finding |
|---|---|
| URL provider vtable `0xE22825F4`; revision fetcher `0xE22807C4` | URL builders and revision fetch. `0xE2042B30` checks the leading word; bytes 8–23 supply the list pairs. |
| `0xE2030718`, `0xE2042A50`, `0xE2042B08`, `0xE202ED50` | Update worker, revision comparison, device/country selection and pre-download account check. |
| List service vtable `0xE2282A94` | Slot +8 fetches the body, +0x0C opens it for reading. `0xE2039AE4` selects the device or country filename. |
| `0xE2063A9C` → `0xE2063900`; `0xE2223BEC` → `0xE2228300` | Both list streams reach the same decoder, configured for text XML. |
| `0xE2061D10`, `0xE2060B20`, `0xE2061EE0`, `0xE206319C` | Root fields, required version, list fields, task attributes and children. Decoded offsets +8/+0x0C hold list ID/revision, +0x10 the count, and +0x14 the first entry. The 0x6F0-byte stride is an internal task structure. |
| `0xE20620B4`, `0xE20623AC`, `0xE20626BC`, `0xE205E114`, `0xE206082C` | Account, add-on index, task status, dummy configuration and nested intentional result. |
| `0xE228714C`, `0xE2287114`, `0xE228716C`, `0xE228D15C` | Root type, account type, status condition and Boolean string tables. |
| Status object vtable `0xE2280AF8`; `0xE2063CEC` → `0xE2063B38` | Status file reader and temporary writer; shared serialization machinery. The manager's +4 field owns status-file access, while +0x20 owns downloaded-list access. |
| `0xE2062934` | Separate XML descriptor for a `revision` element with `type="device|country"` and `value`. It is absent from the DTL hierarchy. The revision GET uses the 24-byte binary record. |

**Handoff status.** The route implementation can proceed from this contract. Retail acceptance of the XML fixtures, successful registration of each selected USA title, exact downstream policy enums, the meaning of revision word 1 at offset 0x04, and the complete path from registration to downloaded content remain open. The next useful evidence is the status file and ordered server trace from the two pending trials.
