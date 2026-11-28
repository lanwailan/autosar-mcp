---
name: uds-service-config
description: Standard operating procedure for configuring UDS diagnostic services (0x22 ReadDataByIdentifier, 0x2E WriteDataByIdentifier, 0x31 RoutineControl, sessions, and security levels) using AUTOSAR MCP's A11y tree, AQL query/script DSL, and multi-file placement rules.
---

# UDS Diagnostic Service Configuration Playbook (via `autosar-mcp`)

Use this manual whenever adding, modifying, or auditing UDS DIDs, RIDs, sessions, or service permissions in `Dcm`.

## 1. Discovery & Multi-File Layout Check
1. Check existing DIDs and their file placement in one `query_aql` call:
   ```sql
   SELECT d.uid, d.name, HEX(d.DcmDspDidIdentifier) AS did, d.file, info.uid AS infoUid, info.name AS infoName
   FROM DcmDspDid d
   LEFT JOIN d.DcmDspDidInfoRef info
   WHERE d.DcmDspDidIdentifier BETWEEN 0xF100 AND 0xF1FF
   ORDER BY d.DcmDspDidIdentifier;
   ```
2. Check which ARXML files hold writable `DcmDsp` vs generated (`*_gen_*`) or RID-only (`*_rid_*`) slices:
   - Call `inspect_file_layout(module="Dcm")`.
   - Never write hand-configured DIDs into `*_gen_*` / `*_Prot_*` files; let `FileRouter` route to the writable majority file (e.g. `config/dcm_ecucvalues.arxml`), or pass `IN FILE '...'` explicitly when placing into a feature slice.
3. Call `get_schema("DcmDspDid")` / `get_schema("DcmDspData")` if unsure about required fields, vendor `0..0` disabled params (e.g. `DcmDspDidUsed`), or project `edits` policies.

## 2. Atomic Script Execution via `exec_aql` (Dry-Run First!)
Prefer running a single atomic `exec_aql` script with `dryRun=true` first to inspect `writePlans`, `ancestorsToMaterialize`, `diffLines`, and `diagnostics`, then run with `dryRun=false`:

```sql
-- Example: Add Read/Write DID 0xF18D modeled after existing DID 0xF190
$dsp  = FIND DcmDsp;
$tmpl = FIND DcmDspDid WHERE DcmDspDidIdentifier = 0xF190;
$info = CLONE DcmDspDidInfo_Write AS DcmDspDidInfo_F18D;
$data = CLONE DcmDspData_F190 AS DcmDspData_F18D
  SET DcmDspDataSize = 64,
      DcmDspDataReadFnc = 'Dcm_DidServices_F18D_ReadData',
      DcmDspDataWriteFnc = 'Dcm_DidServices_F18D_WriteData';

$did = CREATE DcmDspDid DcmDspDid_F18D UNDER $dsp WITH DEFAULTS
  SET DcmDspDidIdentifier = 0xF18D,
      DcmDspDidInfoRef -> $info;

CREATE DcmDspDidSignal DcmDspDidSignal_0 UNDER $did
  SET DcmDspDidDataPos = 0,
      DcmDspDidDataRef -> $data;

-- Ensure 0x22 service allows target session (check actual project sessions via query_aql first)
$targetSes = FIND FIRST DcmDspSessionRow WHERE DcmDspSessionLevel = 2;
UPDATE DcmDsdService
  ADD DcmDsdSidTabSessionLevelRef -> $targetSes
WHERE DcmDsdSidTabServiceId = 0x22;
```

## 3. Cross-Container Consistency Checklist
- Verify `0x22` / `0x2E` `DcmDsdService` session & security refs cover every session/security level assigned on `DcmDspDidInfo`.
- Never mutate a shared `DcmDspDidInfo` used by other DIDs (`get_node(infoUid)` -> check `refsIn`); clone a dedicated one instead.
- Review every warning in `writePlans` (especially `ancestorsToMaterialize` if creating a cross-slice split container).

## 4. Validate & Commit
1. Check `validate(scope="changed")` reports 0 errors.
2. Inspect `commit_or_rollback(action="diff")` and `commit`.
