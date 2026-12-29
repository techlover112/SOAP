# DLC administration

In CAS → DLC packs, load a Wii U DLC title with its original TMD. Use **Add multiple packs** to submit a JSON array. The example below uses invented indexes for a test catalog.

```json
[
  {"name":"A","content_indexes":[18,19],"price_amount":"0"},
  {"name":"B","content_indexes":[22,23],"price_amount":"0"}
]
```

Use verified pack mappings. The TMD distinguishes required and optional files but cannot supply commercial pack names. The existing transactional endpoint validates every index and creates linked items and content sets. The UI highlights unassigned optional contents and stale mappings. The ticket matcher ignores indexes outside the sold set. Review the complete map before sale.

The Ticket library, ticket details and DLC report display the Nintendo signature check. Verified means the signed ticket body verifies with the bundled platform XS key, whose certificate is checked against the bundled CA. Custom delivery chains do not alter this trust decision. Unsigned means a zero signature, invalid means a failed check with a known signer, and unverified covers unknown signers, unsupported formats and parsing failures. No status filters imports, purchases or delivery. Console acceptance, device eligibility and ownership are separate checks.
