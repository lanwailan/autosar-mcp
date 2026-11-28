---
name: cannm-dev
description: Standard operating procedure for developing and modifying AUTOSAR CanNm channels, PDUs, timeout parameters, and ComM/CanIf/CanSM linkages using the AUTOSAR MCP server.
---

# CanNm Channel Development Playbook (via `autosar-mcp`)

Use this manual whenever configuring or modifying a CAN Network Management (`CanNm`) channel and its cross-module dependencies.

## 1. Inspect Existing CanNm Topology
1. Call `get_tree_snapshot(root="CanNm", depth=3)` to locate `CanNmGlobalConfig` and existing `CanNmChannelConfig` instances.
2. Pick an existing channel as reference and call `trace_chain(channelUid, maxHops=4)` to map the full dependency chain:
   - `CanNmChannelConfig` -> `ComMChannel` (via `CanNmComMNetworkHandleRef`)
   - `CanNmTxPdu` / `CanNmRxPdu` -> `EcuC Pdu` -> `CanIfTxPduCfg` / `CanIfRxPduCfg` -> `CanHardwareObject`
   - `CanSMManagerNetwork` -> `ComMChannel`

## 2. Parameter & Timing Constraints Checklist
When creating or tuning a `CanNmChannelConfig`, check `get_schema("CanNmChannelConfig")` and verify timing invariants:
- `CanNmTimeoutTime` > `CanNmMsgCycleTime` (typical ratio >= 2x~5x)
- `CanNmWaitBusSleepTime` > 0 and aligned with OEM NM spec
- `CanNmRepeatMessageTime` >= `CanNmMsgCycleTime`
- Node ID (`CanNmNodeId`) unique on the CAN bus and consistent with `CanNmPduNidPosition` / `CanNmPduCbvPosition`

## 3. Mandatory Cross-Module Linkages
1. **ComM**: Check the referenced `ComMChannel` via `get_node(commChannelUid)`. Ensure `ComMNmVariant = "FULL"` (or project-required variant) and `ComMBusType = "COMM_BUS_TYPE_CAN"`.
2. **EcuC & CanIf**: Ensure NM Tx/Rx `EcuC Pdu` exists and is linked on both `CanNm` and `CanIf` (`CanIfTxPduUserTxConfirmationUL = "CAN_NM"`, `CanIfRxPduUserRxIndicationUL = "CAN_NM"`), with matching CAN ID / range filter on `CanIf` / `Can`.
3. **CanSM**: Verify `CanSMManagerNetwork` references the same `ComMChannel`.

## 4. Validate & Commit
1. Run `validate(scope="changed")` (triggers `cannm-comm-full-nm` rule + schema checks).
2. Run `validate(scope="module", moduleOrNode="CanNm")` to verify full module integrity.
3. Inspect `commit_or_rollback(action="diff")` before committing.
