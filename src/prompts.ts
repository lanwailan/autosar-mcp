import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

/**
 * Registers standardized AUTOSAR engineering workflows as MCP Prompts
 * (discoverable in MCP clients as slash-commands / workflow templates).
 */
export function registerAutosarPrompts(server: McpServer): void {
  server.registerPrompt(
    "add-uds-did",
    {
      title: "Add UDS DID (0x22 / 0x2E)",
      description:
        "Standard SOP for adding a new UDS DID (DcmDspDid + DcmDspDidInfo + DcmDspData + DcmDspDidSignal) with multi-file routing, .chk rule lookup, C callback verification, dryRun preview, and blast-radius review.",
      argsSchema: {
        didHex: z.string().describe("DID identifier in hex, e.g. '0xF18D'"),
        shortNameSuffix: z.string().describe("Suffix for naming containers, e.g. 'F18D' or 'VIN'"),
        dataSizeBits: z.string().default("64").describe("Data size in bits, e.g. '64' for 8 bytes"),
        accessMode: z.enum(["read", "write", "read_write"]).default("read").describe("DID access mode"),
      },
    },
    ({ didHex, shortNameSuffix, dataSizeBits, accessMode }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Configure a new UDS DID ${didHex} (suffix '${shortNameSuffix}', size=${dataSizeBits} bits, mode=${accessMode}) in Dcm following strict AUTOSAR safety workflow:`,
              `1. Run \`query_aql\` to inspect existing DIDs near ${didHex} and pick a matching template DID, DidInfo, and Data container.`,
              `2. Call \`get_schema("DcmDspDid")\` and \`get_schema("DcmDspData")\` to review project kg.json naming templates, unique keys, and vendor 0..0 disabled params.`,
              `3. Call \`inspect_file_layout(module="Dcm")\` and \`lookup_chk_rules(context="DcmDspDid")\` to confirm writable ARXML slice and vendor .chk constraints.`,
              `4. Draft a single atomic \`exec_aql\` script (CLONE template DidInfo/Data + CREATE DcmDspDid + CREATE DcmDspDidSignal) and run with \`dryRun=true\` first.`,
              `5. Apply with \`dryRun=false\`, run \`validate(scope="changed")\` (check for 0 errors and verify C callback symbols), inspect \`commit_or_rollback(action="diff")\` blast radius, and report before committing.`,
            ].join("\n"),
          },
        },
      ],
    })
  );

  server.registerPrompt(
    "add-uds-routine",
    {
      title: "Add UDS Routine (0x31)",
      description:
        "Standard SOP for adding a UDS 0x31 RoutineControl (DcmDspRoutine + DcmDspRoutineInfo + Start/Stop/Result signals) while respecting RID file slices and .chk rules.",
      argsSchema: {
        ridHex: z.string().describe("RID identifier in hex, e.g. '0x0205'"),
        shortNameSuffix: z.string().describe("Suffix for naming containers, e.g. '0205_CheckMem'"),
      },
    },
    ({ ridHex, shortNameSuffix }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Add a new UDS RoutineControl RID ${ridHex} ('${shortNameSuffix}') in Dcm:`,
              `1. Call \`query_aql\` on \`DcmDspRoutine\` and \`inspect_file_layout(module="Dcm")\` to verify existing RIDs and their dedicated RID ARXML slice.`,
              `2. Call \`lookup_chk_rules(context="DcmDspRoutine", includeHelpers=true)\` and \`get_schema("DcmDspRoutine")\` to verify async/UsePort and signal constraints.`,
              `3. Compose an atomic \`exec_aql\` script (dryRun=true first), apply, run \`validate(scope="changed")\`, and summarize diff + blast radius + required C callbacks.`,
            ].join("\n"),
          },
        },
      ],
    })
  );

  server.registerPrompt(
    "add-cannm-channel",
    {
      title: "Add or Tune CanNm Channel",
      description:
        "Standard SOP for configuring a CanNm channel and validating ComM / EcuC Pdu / CanIf / CanSM cross-module linkages and timing invariants.",
      argsSchema: {
        channelName: z.string().describe("Channel suffix, e.g. 'CAN_BODY'"),
        nodeId: z.string().describe("NM Node ID (decimal or hex)"),
        cycleTimeSec: z.string().default("0.64").describe("CanNmMsgCycleTime in seconds"),
        timeoutTimeSec: z.string().default("2.0").describe("CanNmTimeoutTime in seconds (must be >= 2 * cycleTimeSec)"),
      },
    },
    ({ channelName, nodeId, cycleTimeSec, timeoutTimeSec }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Configure CanNm channel '${channelName}' (NodeId=${nodeId}, MsgCycleTime=${cycleTimeSec}s, TimeoutTime=${timeoutTimeSec}s):`,
              `1. Call \`get_tree_snapshot(root="CanNm", depth=3)\` and pick an existing \`CanNmChannelConfig\` template.`,
              `2. Call \`trace_chain\` on the template channel to map its ComMChannel, EcuC Pdus, CanIf, and CanSM dependencies.`,
              `3. Call \`lookup_chk_rules(context="CanNmChannelConfig")\` and verify timing invariants via \`query_aql\`.`,
              `4. Use \`exec_aql\` with \`dryRun=true\` to clone/create the channel, wire \`CanNmComMNetworkHandleRef\` (ensuring ComMNmVariant='FULL'), apply, run \`validate(scope="module", moduleOrNode="CanNm")\`, and present the blast-radius diff.`,
            ].join("\n"),
          },
        },
      ],
    })
  );

  server.registerPrompt(
    "add-can-pdu-chain",
    {
      title: "Configure CAN Tx/Rx PDU Chain",
      description:
        "End-to-end playbook for wiring a CAN message across Can -> CanIf -> PduR -> Com/CanTp via EcuC Pdu with feature-slice file routing.",
      argsSchema: {
        pduName: z.string().describe("Base PDU short name, e.g. 'BodyCtrl_0x310'"),
        direction: z.enum(["tx", "rx"]).describe("Message direction (tx or rx)"),
        canIdHex: z.string().describe("CAN ID in hex, e.g. '0x310'"),
        dlcBytes: z.string().default("8").describe("PDU length in bytes"),
      },
    },
    ({ pduName, direction, canIdHex, dlcBytes }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Wire a new CAN ${direction.toUpperCase()} PDU chain '${pduName}' (CAN ID=${canIdHex}, length=${dlcBytes} bytes):`,
              `1. Find an existing ${direction.toUpperCase()} \`CanIf${direction === "tx" ? "Tx" : "Rx"}PduCfg\` via \`query_aql\` and call \`trace_chain\` to inspect the complete Can -> CanIf -> EcuC Pdu -> PduR -> upper-layer pattern.`,
              `2. Call \`inspect_file_layout\` on EcuC, CanIf, and PduR to identify the right feature-slice ARXML files.`,
              `3. Build a single atomic \`exec_aql\` script creating the EcuC Pdu, CanIf PDU config, and PduR routing path using \`NEXT_FREE()\` for handle IDs; run with \`dryRun=true\` first.`,
              `4. Apply, run \`validate(scope="changed")\`, and summarize the cross-module blast-radius diff.`,
            ].join("\n"),
          },
        },
      ],
    })
  );

  server.registerPrompt(
    "audit-broken-refs",
    {
      title: "Audit & Repair Broken References",
      description:
        "Scan the workspace (or a specific module) for dangling references, missing C callbacks, and validation errors, then propose a safe repair plan.",
      argsSchema: {
        module: z.string().optional().describe("Optional module filter (e.g. 'CanNm', 'Dcm', 'CanIf'). Omit for whole project."),
      },
    },
    ({ module }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Audit ${module ? `module '${module}'` : "the entire AUTOSAR project"} for broken references and integrity issues:`,
              `1. Run \`query_aql\`: \`SELECT n.uid, n.module, n.defName, n.name FROM ${module ? `${module}.*` : "*"} n WHERE HAS_BROKEN_REF(n) LIMIT 50;\`.`,
              `2. Run \`validate(scope="${module ? "module" : "all"}"${module ? `, moduleOrNode="${module}"` : ""})\` to collect schema, uniqueness, AQL rule, and missing C symbol diagnostics.`,
              `3. Group findings by root cause and present concrete \`exec_aql\` / \`update_node\` repair options (run \`dryRun=true\` before making any changes).`,
            ].join("\n"),
          },
        },
      ],
    })
  );
}
