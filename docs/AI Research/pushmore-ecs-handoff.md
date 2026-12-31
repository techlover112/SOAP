# Wii U Pushmore and ECS ticket synchronization

**Handoff for Claude · SOAP server investigation · Device list 10, revision 5**

Claude, start with the ECS response for the single requested ticket. The server log confirms that the console requested `AccountListETicketIds` and then `AccountGetETickets`, alongside routine account checks. **The missing `AccountGetETicketDetails` request is expected when one ticket needs importing.** The firmware explicitly takes that shortcut. Make sure the download handler can resolve the requested ticket without any state created by the details handler.

The console parsed the Pikmin 3 demo task, then recorded `AUTO_TITLE_DELIVERY_RIGHTS_NOT_FOUND`. The immediate question is whether the server selected and transmitted the correct ticket, whether MCP installed it, and whether MCP could subsequently find it by title ID. The current evidence leaves all three open.

This updates the earlier `Wii_U_Pushmore_SOAP_Server_Spec.md`. Populated manifests have now been tested on hardware. The evidence comes from the owner's XML and server-log observations and a static trace of the supplied `nimboss.elf`. I could not inspect the current GitHub implementation or the complete revision 5 SOAP exchange. Treat the server checks below as investigation tasks.

## 1. What happened on the console

All three runs used device list `10`, the USA Pikmin 3 demo from the project notes, `titleVersion="0"` and `titleType="0"`. The title ID is `000500021012BD01` in hex and `1407383743151361` in decimal. The correct catalog version remains unverified.

| Device revision | Task ID | taskType | ECS observation | Local registration result |
|---|---|---|---|---|
| 3 | 3 | 0 | Before purchase record | Failed, 105-1706 |
| 4 | 3 | 3 | Before purchase record | Failed, 105-1706 |
| 5 | 4 | 3 | Purchase record added. Inventory gained `0.0`. One ticket requested. | Failed, 105-1706 |

Revision 4 reused task ID 3. NIM can retain prior status while merging lists, so revision 5 with a fresh task ID is the better evidence for type 3. No successful task registration, title content transfer or installation has been observed for these runs.

The owner supplied this **revision 5 local status**, reformatted for readability.

```xml
<autoTitleDelivery formatVersion="1" type="tsl">
  <taskList listId="10" revision="5">
    <task taskId="4" titleId="1407383743151361"
          titleVersion="0" titleType="0" taskType="3">
      <status condition="failed" result="2689815808" errorCode="1051706"/>
    </task>
  </taskList>
  <taskList listId="100" revision="4"/>
</autoTitleDelivery>
```

`2689815808` converts to `0xA0535500`. NIM emits this result when the local rights provider returns false. The empty second slot records country list 100 at revision 4. It cannot establish when that list was fetched.

## 2. Request order and routing

The following sequence describes the **combined refresh and register** path on a changed revision. The client also exposes separate refresh-only and register-only operations. Session reuse, cached lists and the number of missing tickets affect which requests appear on the wire.

| Order | Operation | What to look for |
|---|---|---|
| 1 | `GET http://pushmore.wup.shop.nintendo.net/pushmore/r/{token}` | HTTP 200 with 24 raw bytes. Six big-endian unsigned 32-bit words give format 1, reserved/unknown 0, device ID, device revision, country ID, country revision. Here both IDs identify lists. |
| 2 | Compare advertised pairs and check infrastructure | Unchanged or disabled lists can be skipped. The worker checks for list ID `0xFFFFFFFF`. |
| 3 | ECS connection and routine account checks | `GetAccountStatus` when needed. Observed service level `SYSTEM`. SOAP namespace `urn:ecs.wsapi.broadon.com`. |
| 4 | `AccountListETicketIds` | ECS supplies the account ticket inventory. NIM compares it with local MCP ticket information. |
| 5 | `AccountGetETicketDetails` when needed | For multiple tickets pending import, fetch metadata in groups of up to 128. A single pending ticket skips this call. |
| 6 | `AccountGetETickets` when needed | Fetch the requested tickets and certificates. NIM attempts local import. Steps 5 and 6 can repeat for large inventories. |
| 7 | `GET https://pushmo.wup.shop.nintendo.net/pushmo/d/{token}/{deviceRevision}` | Device-scoped XML when due. The URL uses the token and revision. The list ID is inside the XML. |
| 8 | `GET https://pushmo.wup.shop.nintendo.net/pushmo/c/{countryListId}/{countryRevision}` | Country XML when due. Device precedes country when both qualify. |
| 9 | Local parsing and registration | NIM merges status, evaluates tasks and queries MCP for rights. Metadata and content requests depend on successful eligibility, registration and scheduling. |

The route templates are firmware defaults. The project redirects them to its own services. Revision 5's recorded state corresponds to the six words `[1, 0, 10, 5, 100, 4]`. These words were reconstructed from status. The original binary response was unavailable.

The owner previously saw a country GET after a zero-byte device HTTP 200. This establishes that the download worker could advance after saving an empty body. It does not establish an empty-device prerequisite. For an active list with no tasks, serve a complete XML document with an empty `taskList`. Preserve the correct list ID and revision on each route.

## 3. Why the details request was absent

The deciding count is **tickets selected for import in the current batch**. An account may own many tickets and still have just one missing locally.

| Pending import count | Expected actions after inventory comparison |
|---|---|
| 0 | No ticket download for that batch. Local reconciliation can still occur. |
| 1 | `AccountGetETickets` directly, without a size array. This matches the reported server log. |
| 2 or more | `AccountGetETicketDetails`, check returned count, collect size estimates, then `AccountGetETickets`. |

In the sync routine at `0xE21EA3F0`, NIM collects pending IDs in batches of up to 1,024. The zero-count check at `0xE21EA54C` avoids a download. At the end of a nonempty batch the relevant instructions are:

```asm
E21EA58C  cmp   r8, #1
E21EA590  movls r2, #0
E21EA594  bls   0xE21EA640
; The multi-ticket path calls the details routine at E21EA5E4.
E21EA63C  mov   r2, r9
E21EA640  mov   r0, r10
E21EA644  mov   r1, r8
E21EA648  bl    0xE21D6DF8
```

Here `r8` counts pending tickets. The branch at `0xE21EA594` passes a null size-array pointer to the download call at `0xE21EA648`. At `0xE21D6F38`, the downloader accepts that case. A supplied array with a zero size for an entry takes a separate diagnostic path at `0xE21D6F54`. A zero in `TIV` is a different field from a zero size estimate.

### SOAP fields to check in the existing handlers

| Action | Request or response markers | Server check |
|---|---|---|
| `AccountListETicketIds` | Repeated `TIV` response elements, each containing decimal `ticketId.version` | Preserve the full ticket ID across the database and serializer. Compare the advertised version with the actual ticket version. |
| `AccountGetETicketDetails` | Request `TicketIds` (plural), response `ETicketInfos` | The parser reads metadata including `TicketId`, `Version` and `EstimatedSize`. Match count and ordering to the requested IDs. |
| `AccountGetETickets` | Request `TicketId` (singular), response `ETickets` and repeated `Certs` | Match the requested count. NIM expects at least two certificates when tickets are present. Inspect actual serialized XML, including spelling, case, namespace and repeated elements. |

The earlier account response reported `ErrorCode=0`, `AccountStatus=R`, `ServiceStandbyMode=true`, and `IVSSyncFlag=false`. NIM handles standby specially in connection code. The later ticket request shows that ECS communication progressed. There is no evidence here that changing either flag fixes the local rights failure.

## 4. Interpreting the two type fields

Both device and country lists use decimal byte attributes on each `task`. The byte representation accommodates 0–255. Only the values below have meaningful evidence. These labels describe observed behavior. Official enum names remain unknown.

| taskType | Evidence and interpretation |
|---|---|
| 0 | Default in the shared package initializer. The console parsed it and recorded a rights failure. The meaning “manual” remains unverified. |
| 1 | NIM's automatic title-update builder explicitly writes 1 at `0xE2032D50` and `0xE2032D98` after a version check. Setting this field alone does not establish that Pushmore runs the full update workflow. |
| 2 | Meaning unresolved. In the eligibility function it follows the same push-setting branch as 0 and 1. The update builder's literal 2 at configuration offset `+0x16` belongs to a different field. |
| 3 | Gated by `nn.nim.auto_title_delivery.push_delivery_enabled`. If disabled, the check returns `0xA0535700`, `AUTO_TITLE_DELIVERY_PUSH_DELIVERY_DISABLED`. Revision 5 reached the local rights check. |
| 4–255 | No verified delivery semantics. |

| titleType | Evidence and interpretation |
|---|---|
| 0 | Ordinary title path, used for this standalone demo. The demo category comes from the `00050002` title ID prefix. |
| 1 | Update path. For a normal update, NIM checks the update category and derives a corresponding base application ID for the parent rights check. Use the update's own title ID in the manifest. |
| 2 | Likely add-on content. Distinct installed-version handling can leave an equal-version title eligible. The DLC label is inferred. |
| 3–255 | No verified delivery semantics. |

**Avoid confusing adjacent fields.** In a decoded list entry, `+0x14` is title type, `+0x15` is task type and `+0x16` is status condition. NIM copies the task type to `TitlePackageTaskConfig +0x14` at `0xE2010264–0xE2010270`. The registration switch at `0xE2018F38` reads configuration offset `+0x0E` and cannot label the task types.

For fresh server tasks, omit `status`. NIM's local conditions are `unregistered` (0), `succeeded` (1), `failed` (2) and `skipped` (3). A successful registration still needs independent transfer and installation evidence.

## 5. What to investigate in the SOAP server

**Start offline with the revision 5 request and response.** The owner reports that adding a purchase record introduced `<TIV>0.0</TIV>`, followed by a specific ticket request. The server returned one ticket field and two certificate fields. The raw final exchange and MCP installation result are still unavailable. Those counts are consistent with a one-ticket reply. They cannot establish which bytes reached MCP.

1. **Trace the requested ID end to end.** The reader at `0xE21DED40` parses a decimal 64-bit ID, a period and a decimal version. `0.0` is syntactically parseable. Check the actual outgoing `TicketId` in the console's request against the purchase record, the selected ticket's embedded ID and its version. Inspect defaults, null handling, zero-as-false logic, and any “first ticket” fallback. The observed request proves that the exchange progressed. It leaves the correctness of ID zero for this record unresolved.
2. **Keep the identifiers distinct.** The Pushmore task ID is 4. The title ID is `000500021012BD01`. The ECS ticket ID identifies the individual ticket. The inventory version, title version and manifest revision have different purposes. Use decimal strings or `BigInt` for 64-bit IDs in JavaScript and check database driver conversion. Compare the ticket's embedded title ID with the demo's full 16 hex digits, preserving the demo category and region.
3. **Exercise the single-ticket handler directly.** Replay the captured request against the server in a local test with no previous details call. Check that `TicketId` selects the right record and that the code handles one XML element as well as arrays. Inspect the actual `AccountGetETicketsResponse` body, including SOAP error status, counts of `ETickets` and `Certs`, and any wrapper elements introduced by the XML serializer.
4. **Compare the bytes after serialization.** For a known valid, legitimately issued ticket and its certificate chain, parse the finished SOAP XML, base64-decode each payload once and compare each byte-for-byte with its source. Look for UTF-8 conversion of binary data, double encoding, truncation, swapped certificate records or accidental concatenation. Compare the ticket's identity and intended device/account scope with the current console. Preserve signed bytes. A purchase database row by itself cannot demonstrate that MCP accepted the ticket.
5. **Locate the first failing stage.** If available, correlate the ECS action, message ID, requested ticket ID, response counts, decoded lengths, MCP return value and subsequent NIM status. Keep the raw ticket, certificate bodies and account credentials out of shared logs. Search existing console logs for `MCP_InstallTicket returned`, `MCP_Open for install ticket returned`, `expected at least 2 ticket certs`, and `ticket sync imported`. A status result alone cannot distinguish a failed import from a later lookup failure.

### Protect the existing ticket inventory

The reconciliation routine enumerates local owned ticket records via `MCP_ListTicketSyncInfosByBucket`. At `0xE21E6058` it compares each returned record with the advertised inventory. An absent entry can lead to `MCP_DeleteTicket` at `0xE21E6140`. The zero-count branch at `0xE21E6084` is relevant even when the server sends an empty inventory.

**Do not use an empty or partial successful inventory as a live test fixture on a console with existing entitlements.** Verify inventory completeness offline first. Check whether a database or account lookup failure silently becomes an empty successful response. There is no evidence that this console actually lost any tickets.

## 6. Firmware trace for follow-up in Ghidra

All addresses are virtual addresses in the supplied ARM big-endian `nimboss.elf`. SHA-256 is `2cd8f18f627c4d6c25e06ae076c62c1dd3dc09460cb655035771def8825527b5`. Function descriptions below are working labels.

| Location | What to inspect |
|---|---|
| `0xE20316B0` | Combined operation invokes list refresh at `0xE2030718`, followed on success by registration at `0xE2030348`. |
| `0xE2030948`, `0xE2030960`, `0xE203098C`, `0xE2030ADC` | Revision comparison, infrastructure check, provider synchronization call, then selected-list download. |
| `0xE2280490` | Provider vtable. Slot `+8` resolves to `0xE20001A4` for sync and slot `+0x0C` to `0xE2003298` for local rights. |
| `0xE2000C3C` → `0xE202B750` → `0xE203E450` → `0xE21EA6FC` | Connection preparation and synchronous ticket inventory work. At `0xE21EA784` NIM calls the list routine. At `0xE21EA7A8` it calls reconciliation. |
| `0xE21D8974`, `0xE21D8688`, `0xE21D6DF8` | Inventory, details and ticket download SOAP implementations respectively. The separate caller at `0xE21D7134` also invokes the downloader. The single-ticket branch inside synchronization already explains the reported sequence. |
| `0xE21D6B88` → `0xE21E68A8` | Response processing and ticket installation. MCP installation call at `0xE21E6914`. Installation error diagnostic at `0xE21E6948`. |
| `0xE202E350`, `0xE202E46C`, `0xE202E4EC`, `0xE202E50C` | Task eligibility, type 3 push gate, local rights query, and the observed failure result. |
| `0xE2003298` → `0xE20442CC` → `0xE22508F0` | Query MCP ticket views by title ID. The provider requires a positive count. The wrapper maps some query errors to zero at `0xE204434C`. Command `0xD6` is documented as [MCP_GetTicketViews](https://www.wiiubrew.org/wiki//dev/mcp). |

## 7. Retest and acceptance criteria

Once the inventory is complete and the response round-trip passes, keep the same demo and `titleType="0" taskType="3"` for the comparison. If revision 5 remains current, use device list 10 revision 6 and fresh task ID 5. Keep country list 100 revision 4 if its contents are unchanged. Verify the intended title version separately before treating zero as a general default.

Collect the ordered ECS actions and the matching local files under `/storage_mlc/usr/save/system/nim/auto_title_delivery/` in the FTP view. Compare `device_download_task_list.xml`, `country_download_task_list.xml` and `task_register_status_list.xml`. Inspect `task_register_status_list.tmp.xml` if the final file remains stale.

| Observation | Interpretation |
|---|---|
| Ticket request appears and the server sends HTTP 200 | Delivery was attempted. Check the SOAP result and MCP import evidence. |
| Matching ticket is visible through MCP but the task still reports `0xA0535500` | Check the exact title ID queried, timing, lookup result and whether the status belongs to the new task. |
| A different eligibility result appears | Decode that result before changing more inputs. |
| The fresh task records `succeeded` | Registration succeeded. Verify Download Management or title-specific metadata/content requests separately. |

Please report the first discrepancy you can reproduce, the affected handler and the observed values. If the server's selected record and serialized bytes match, the next evidence needed is the MCP installation and lookup result. The two-call ECS sequence itself is accounted for.
