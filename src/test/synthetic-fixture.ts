import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { EcucInstances, EcucSchema } from "../backend/types.js";

export interface SyntheticWorkspace {
  rootDir: string;
  projectJsonPath: string;
  schemaPath: string;
  instancesPath: string;
  editsPath: string;
  kgPath: string;
  srcRoot: string;
  cleanup: () => Promise<void>;
}

/**
 * Builds a 100% self-contained, synthetic standard-AUTOSAR R4.2.2 workspace in a temporary directory
 * containing schema.json, instances.json, project.json, edits policy, kg.json, real split .arxml files,
 * sample *_confrules.arxml, sample .chk/.ext validation files, and sample AUTOSAR C callback sources.
 */
export async function createSyntheticWorkspace(): Promise<SyntheticWorkspace> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "autosar-mcp-synth-"));
  const inputDir = path.join(rootDir, "input");
  const editsDir = path.join(rootDir, "edits");
  const srcRoot = path.join(rootDir, "ecu_src");

  await fs.mkdir(inputDir, { recursive: true });
  await fs.mkdir(editsDir, { recursive: true });
  await fs.mkdir(path.join(srcRoot, "config"), { recursive: true });
  await fs.mkdir(path.join(srcRoot, "src"), { recursive: true });
  await fs.mkdir(path.join(srcRoot, "checks"), { recursive: true });
  await fs.mkdir(path.join(srcRoot, "confrules"), { recursive: true });

  const schema: EcucSchema = {
    format: "ecuc-schema",
    version: 1,
    definitions: {
      // --- Dcm ---
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm": { kind: "module", name: "Dcm", parent: null, lower: 0, upper: 1 },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet": { kind: "container", name: "DcmConfigSet", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm", lower: 1, upper: 1 },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp": { kind: "container", name: "DcmDsp", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet", lower: 1, upper: 1 },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspMaxDidToRead": { kind: "param", name: "DcmDspMaxDidToRead", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp", lower: 0, upper: 1, paramType: "integer", default: "255", min: "1", max: "255" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspRoe": { kind: "container", name: "DcmDspRoe", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp", lower: 0, upper: 1 },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDidInfo": { kind: "container", name: "DcmDspDidInfo", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp", lower: 0, upper: "*" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDidInfo/DcmDspDidDynamicallyDefined": { kind: "param", name: "DcmDspDidDynamicallyDefined", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDidInfo", lower: 1, upper: 1, paramType: "boolean", default: "false" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData": { kind: "container", name: "DcmDspData", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp", lower: 0, upper: "*" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataSize": { kind: "param", name: "DcmDspDataSize", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData", lower: 1, upper: 1, paramType: "integer", min: "1", max: "65535" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataType": { kind: "param", name: "DcmDspDataType", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData", lower: 1, upper: 1, paramType: "enumeration", default: "UINT8_N", literals: ["UINT8", "UINT8_N", "UINT8_DYN", "UINT16", "UINT32"] },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataUsePort": { kind: "param", name: "DcmDspDataUsePort", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData", lower: 1, upper: 1, paramType: "enumeration", default: "USE_DATA_SYNCH_FNC", literals: ["USE_DATA_SYNCH_FNC", "USE_DATA_ASYNCH_FNC", "USE_DATA_SYNCH_CLIENT_SERVER"] },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataReadFnc": { kind: "param", name: "DcmDspDataReadFnc", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData", lower: 0, upper: 1, paramType: "function-name" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataWriteFnc": { kind: "param", name: "DcmDspDataWriteFnc", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData", lower: 0, upper: 1, paramType: "function-name" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataReadDataLengthFnc": { kind: "param", name: "DcmDspDataReadDataLengthFnc", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData", lower: 0, upper: 1, paramType: "function-name" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataTags": { kind: "param", name: "DcmDspDataTags", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData", lower: 0, upper: "*", paramType: "string" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid": { kind: "container", name: "DcmDspDid", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp", lower: 0, upper: "*" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidIdentifier": { kind: "param", name: "DcmDspDidIdentifier", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid", lower: 1, upper: 1, paramType: "integer", min: "0", max: "65535" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidUsed": { kind: "param", name: "DcmDspDidUsed", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid", lower: 0, upper: 0, paramType: "boolean" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidInfoRef": { kind: "ref", name: "DcmDspDidInfoRef", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid", lower: 1, upper: 1, refType: "reference", dest: ["/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDidInfo"] },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidSignal": { kind: "container", name: "DcmDspDidSignal", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid", lower: 0, upper: "*" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidSignal/DcmDspDidDataPos": { kind: "param", name: "DcmDspDidDataPos", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidSignal", lower: 1, upper: 1, paramType: "integer", default: "0", min: "0", max: "65535" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidSignal/DcmDspDidDataRef": { kind: "ref", name: "DcmDspDidDataRef", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidSignal", lower: 1, upper: 1, refType: "reference", dest: ["/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData"] },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspSession": { kind: "container", name: "DcmDspSession", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp", lower: 0, upper: 1 },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspSession/DcmDspSessionRow": { kind: "container", name: "DcmDspSessionRow", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspSession", lower: 1, upper: "*" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspSession/DcmDspSessionRow/DcmDspSessionLevel": { kind: "param", name: "DcmDspSessionLevel", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspSession/DcmDspSessionRow", lower: 1, upper: 1, paramType: "integer", min: "1", max: "255" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspSecurity": { kind: "container", name: "DcmDspSecurity", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp", lower: 0, upper: 1 },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspSecurity/DcmDspSecurityRow": { kind: "container", name: "DcmDspSecurityRow", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspSecurity", lower: 0, upper: "*" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspSecurity/DcmDspSecurityRow/DcmDspSecurityLevel": { kind: "param", name: "DcmDspSecurityLevel", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspSecurity/DcmDspSecurityRow", lower: 1, upper: 1, paramType: "integer", min: "1", max: "127" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl": { kind: "container", name: "DcmDsl", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet", lower: 1, upper: 1 },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol": { kind: "container", name: "DcmDslProtocol", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl", lower: 1, upper: 1 },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/DcmDslProtocolRow": { kind: "container", name: "DcmDslProtocolRow", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol", lower: 1, upper: "*" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/DcmDslProtocolRow/DcmDslConnection": { kind: "choice", name: "DcmDslConnection", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/DcmDslProtocolRow", lower: 1, upper: "*" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/DcmDslProtocolRow/DcmDslConnection/DcmDslMainConnection": { kind: "container", name: "DcmDslMainConnection", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/DcmDslProtocolRow/DcmDslConnection", lower: 0, upper: 1 },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/DcmDslProtocolRow/DcmDslConnection/DcmDslMainConnection/DcmDslProtocolRx": { kind: "container", name: "DcmDslProtocolRx", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/DcmDslProtocolRow/DcmDslConnection/DcmDslMainConnection", lower: 1, upper: "*" },
      "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/DcmDslProtocolRow/DcmDslConnection/DcmDslMainConnection/DcmDslProtocolRx/DcmDslProtocolRxPduRef": { kind: "ref", name: "DcmDslProtocolRxPduRef", parent: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/DcmDslProtocolRow/DcmDslConnection/DcmDslMainConnection/DcmDslProtocolRx", lower: 1, upper: 1, refType: "reference", dest: ["/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet/EcucPduCollection/Pdu"] },
      // --- EcuC ---
      "/AUTOSAR_EcuC/EcucModuleDefs/EcuC": { kind: "module", name: "EcuC", parent: null, lower: 0, upper: 1 },
      "/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet": { kind: "container", name: "EcucConfigSet", parent: "/AUTOSAR_EcuC/EcucModuleDefs/EcuC", lower: 1, upper: 1 },
      "/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet/EcucPduCollection": { kind: "container", name: "EcucPduCollection", parent: "/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet", lower: 1, upper: 1 },
      "/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet/EcucPduCollection/Pdu": { kind: "container", name: "Pdu", parent: "/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet/EcucPduCollection", lower: 0, upper: "*" },
      "/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet/EcucPduCollection/Pdu/PduLength": { kind: "param", name: "PduLength", parent: "/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet/EcucPduCollection/Pdu", lower: 1, upper: 1, paramType: "integer", min: "0", max: "4095" },
      // --- PduR ---
      "/AUTOSAR_PduR/EcucModuleDefs/PduR": { kind: "module", name: "PduR", parent: null, lower: 0, upper: 1 },
      "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable": { kind: "container", name: "PduRRoutingTable", parent: "/AUTOSAR_PduR/EcucModuleDefs/PduR", lower: 1, upper: 1 },
      "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable/PduRRoutingPath": { kind: "container", name: "PduRRoutingPath", parent: "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable", lower: 0, upper: "*" },
      "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable/PduRRoutingPath/PduRSrcPdu": { kind: "container", name: "PduRSrcPdu", parent: "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable/PduRRoutingPath", lower: 1, upper: 1 },
      "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable/PduRRoutingPath/PduRSrcPdu/PduRSrcPduRef": { kind: "ref", name: "PduRSrcPduRef", parent: "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable/PduRRoutingPath/PduRSrcPdu", lower: 1, upper: 1, refType: "reference", dest: ["/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet/EcucPduCollection/Pdu"] },
      "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable/PduRRoutingPath/PduRDestPdu": { kind: "container", name: "PduRDestPdu", parent: "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable/PduRRoutingPath", lower: 1, upper: "*" },
      "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable/PduRRoutingPath/PduRDestPdu/PduRDestPduRef": { kind: "ref", name: "PduRDestPduRef", parent: "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable/PduRRoutingPath/PduRDestPdu", lower: 1, upper: 1, refType: "reference", dest: ["/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet/EcucPduCollection/Pdu"] },
      // --- ComM & CanNm ---
      "/AUTOSAR_ComM/EcucModuleDefs/ComM": { kind: "module", name: "ComM", parent: null, lower: 0, upper: 1 },
      "/AUTOSAR_ComM/EcucModuleDefs/ComM/ComMChannel": { kind: "container", name: "ComMChannel", parent: "/AUTOSAR_ComM/EcucModuleDefs/ComM", lower: 1, upper: "*" },
      "/AUTOSAR_ComM/EcucModuleDefs/ComM/ComMChannel/ComMNetworkManagement": { kind: "container", name: "ComMNetworkManagement", parent: "/AUTOSAR_ComM/EcucModuleDefs/ComM/ComMChannel", lower: 1, upper: 1 },
      "/AUTOSAR_ComM/EcucModuleDefs/ComM/ComMChannel/ComMNetworkManagement/ComMNmVariant": { kind: "param", name: "ComMNmVariant", parent: "/AUTOSAR_ComM/EcucModuleDefs/ComM/ComMChannel/ComMNetworkManagement", lower: 1, upper: 1, paramType: "enumeration", default: "NONE", literals: ["NONE", "LIGHT", "PASSIVE", "FULL"] },
      "/AUTOSAR_CanNm/EcucModuleDefs/CanNm": { kind: "module", name: "CanNm", parent: null, lower: 0, upper: 1 },
      "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig": { kind: "container", name: "CanNmGlobalConfig", parent: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm", lower: 1, upper: 1 },
      "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmDevErrorDetect": { kind: "param", name: "CanNmDevErrorDetect", parent: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig", lower: 1, upper: 1, paramType: "boolean", default: "false" },
      "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmPassiveModeEnabled": { kind: "param", name: "CanNmPassiveModeEnabled", parent: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig", lower: 1, upper: 1, paramType: "boolean", default: "false" },
      "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig": { kind: "container", name: "CanNmChannelConfig", parent: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig", lower: 1, upper: "*" },
      "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig/CanNmNodeId": { kind: "param", name: "CanNmNodeId", parent: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig", lower: 1, upper: 1, paramType: "integer", min: "0", max: "255" },
      "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig/CanNmMsgCycleTime": { kind: "param", name: "CanNmMsgCycleTime", parent: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig", lower: 1, upper: 1, paramType: "float", min: "0.001", max: "65.535" },
      "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig/CanNmTimeoutTime": { kind: "param", name: "CanNmTimeoutTime", parent: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig", lower: 1, upper: 1, paramType: "float", min: "0.002", max: "65.535" },
      "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig/CanNmComMNetworkHandleRef": { kind: "ref", name: "CanNmComMNetworkHandleRef", parent: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig", lower: 1, upper: 1, refType: "symbolic-name-reference", dest: ["/AUTOSAR_ComM/EcucModuleDefs/ComM/ComMChannel"] },
    },
  };

  const instances: EcucInstances = {
    format: "ecuc-instances",
    version: 1,
    containers: {
      "/DemoEcu/EcucValues/Dcm": { name: "Dcm", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm", parent: null, file: "config/dcm.arxml", occurrences: ["config/dcm.arxml", "config/dcm_gen_did.arxml", "config/dcm_dsl_only.arxml"] },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet": { name: "DcmConfigSet", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet", parent: "/DemoEcu/EcucValues/Dcm", file: "config/dcm.arxml", occurrences: ["config/dcm.arxml", "config/dcm_gen_did.arxml", "config/dcm_dsl_only.arxml"] },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp": { name: "DcmDsp", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet", file: "config/dcm.arxml", occurrences: ["config/dcm.arxml", "config/dcm_gen_did.arxml"] },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDidInfo_Shared": { name: "DcmDspDidInfo_Shared", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDidInfo", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp", file: "config/dcm.arxml" },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspData_F190": { name: "DcmDspData_F190", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp", file: "config/dcm.arxml" },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspData_F191": { name: "DcmDspData_F191", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp", file: "config/dcm.arxml" },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDid_F190": { name: "DcmDspDid_F190", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp", file: "config/dcm.arxml" },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDid_F190/DcmDspDidSignal_0": { name: "DcmDspDidSignal_0", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidSignal", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDid_F190", file: "config/dcm.arxml" },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDid_F191": { name: "DcmDspDid_F191", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp", file: "config/dcm_gen_did.arxml" },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspSession": { name: "DcmDspSession", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspSession", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp", file: "config/dcm.arxml" },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspSession/DEFAULT_SESSION": { name: "DEFAULT_SESSION", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspSession/DcmDspSessionRow", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspSession", file: "config/dcm.arxml" },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspSecurity": { name: "DcmDspSecurity", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspSecurity", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp", file: "config/dcm.arxml" },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsl": { name: "DcmDsl", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet", file: "config/dcm_dsl_only.arxml" },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol": { name: "DcmDslProtocol", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsl", file: "config/dcm_dsl_only.arxml" },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/UdsOnCan": { name: "UdsOnCan", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/DcmDslProtocolRow", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol", file: "config/dcm_dsl_only.arxml" },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/UdsOnCan/Conn_CanFd": { name: "Conn_CanFd", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/DcmDslProtocolRow/DcmDslConnection", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/UdsOnCan", file: "config/dcm_dsl_only.arxml" },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/UdsOnCan/Conn_CanFd/DcmDslMainConnection": { name: "DcmDslMainConnection", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/DcmDslProtocolRow/DcmDslConnection/DcmDslMainConnection", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/UdsOnCan/Conn_CanFd", file: "config/dcm_dsl_only.arxml" },
      "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/UdsOnCan/Conn_CanFd/DcmDslMainConnection/Rx_Phys": { name: "Rx_Phys", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/DcmDslProtocolRow/DcmDslConnection/DcmDslMainConnection/DcmDslProtocolRx", parent: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/UdsOnCan/Conn_CanFd/DcmDslMainConnection", file: "config/dcm_dsl_only.arxml" },

      "/DemoEcu/EcucValues/EcuC": { name: "EcuC", def: "/AUTOSAR_EcuC/EcucModuleDefs/EcuC", parent: null, file: "config/cantp_canfd.arxml" },
      "/DemoEcu/EcucValues/EcuC/EcucConfigSet": { name: "EcucConfigSet", def: "/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet", parent: "/DemoEcu/EcucValues/EcuC", file: "config/cantp_canfd.arxml" },
      "/DemoEcu/EcucValues/EcuC/EcucConfigSet/EcucPduCollection": { name: "EcucPduCollection", def: "/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet/EcucPduCollection", parent: "/DemoEcu/EcucValues/EcuC/EcucConfigSet", file: "config/cantp_canfd.arxml" },
      "/DemoEcu/EcucValues/EcuC/EcucConfigSet/EcucPduCollection/Pdu_PduR2Dcm_Rx": { name: "Pdu_PduR2Dcm_Rx", def: "/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet/EcucPduCollection/Pdu", parent: "/DemoEcu/EcucValues/EcuC/EcucConfigSet/EcucPduCollection", file: "config/cantp_canfd.arxml" },
      "/DemoEcu/EcucValues/EcuC/EcucConfigSet/EcucPduCollection/Pdu_CanTp2PduR_Rx": { name: "Pdu_CanTp2PduR_Rx", def: "/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet/EcucPduCollection/Pdu", parent: "/DemoEcu/EcucValues/EcuC/EcucConfigSet/EcucPduCollection", file: "config/cantp_canfd.arxml" },

      "/DemoEcu/EcucValues/PduR": { name: "PduR", def: "/AUTOSAR_PduR/EcucModuleDefs/PduR", parent: null, file: "config/cantp_canfd.arxml" },
      "/DemoEcu/EcucValues/PduR/PduRRoutingTable": { name: "PduRRoutingTable", def: "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable", parent: "/DemoEcu/EcucValues/PduR", file: "config/cantp_canfd.arxml" },
      "/DemoEcu/EcucValues/PduR/PduRRoutingTable/Route_DiagRx": { name: "Route_DiagRx", def: "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable/PduRRoutingPath", parent: "/DemoEcu/EcucValues/PduR/PduRRoutingTable", file: "config/cantp_canfd.arxml" },
      "/DemoEcu/EcucValues/PduR/PduRRoutingTable/Route_DiagRx/Src": { name: "Src", def: "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable/PduRRoutingPath/PduRSrcPdu", parent: "/DemoEcu/EcucValues/PduR/PduRRoutingTable/Route_DiagRx", file: "config/cantp_canfd.arxml" },
      "/DemoEcu/EcucValues/PduR/PduRRoutingTable/Route_DiagRx/Dest": { name: "Dest", def: "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable/PduRRoutingPath/PduRDestPdu", parent: "/DemoEcu/EcucValues/PduR/PduRRoutingTable/Route_DiagRx", file: "config/cantp_canfd.arxml" },

      "/DemoEcu/EcucValues/ComM": { name: "ComM", def: "/AUTOSAR_ComM/EcucModuleDefs/ComM", parent: null, file: "config/nm.arxml" },
      "/DemoEcu/EcucValues/ComM/ComMChannel_Can0": { name: "ComMChannel_Can0", def: "/AUTOSAR_ComM/EcucModuleDefs/ComM/ComMChannel", parent: "/DemoEcu/EcucValues/ComM", file: "config/nm.arxml" },
      "/DemoEcu/EcucValues/ComM/ComMChannel_Can0/ComMNetworkManagement": { name: "ComMNetworkManagement", def: "/AUTOSAR_ComM/EcucModuleDefs/ComM/ComMChannel/ComMNetworkManagement", parent: "/DemoEcu/EcucValues/ComM/ComMChannel_Can0", file: "config/nm.arxml" },
      "/DemoEcu/EcucValues/CanNm": { name: "CanNm", def: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm", parent: null, file: "config/nm.arxml" },
      "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig": { name: "CanNmGlobalConfig", def: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig", parent: "/DemoEcu/EcucValues/CanNm", file: "config/nm.arxml" },
      "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig/CanNmChannel_Can0": { name: "CanNmChannel_Can0", def: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig", parent: "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig", file: "config/nm.arxml" },
      "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig/CanNmChannel_Broken": { name: "CanNmChannel_Broken", def: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig", parent: "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig", file: "config/nm.arxml" },
    },
    params: [
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspMaxDidToRead", value: "255" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDidInfo_Shared", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDidInfo/DcmDspDidDynamicallyDefined", value: "false" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspData_F190", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataSize", value: "136" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspData_F190", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataType", value: "UINT8_N" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspData_F190", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataUsePort", value: "USE_DATA_SYNCH_FNC" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspData_F190", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataReadFnc", value: "Appl_Did_F190_Read" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspData_F190", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataTags", value: "VIN" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspData_F191", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataSize", value: "64" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspData_F191", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataType", value: "UINT8_N" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspData_F191", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataUsePort", value: "USE_DATA_SYNCH_FNC" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDid_F190", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidIdentifier", value: "61840" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDid_F190/DcmDspDidSignal_0", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidSignal/DcmDspDidDataPos", value: "0" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDid_F191", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidIdentifier", value: "61841" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspSession/DEFAULT_SESSION", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspSession/DcmDspSessionRow/DcmDspSessionLevel", value: "1" },
      { owner: "/DemoEcu/EcucValues/EcuC/EcucConfigSet/EcucPduCollection/Pdu_PduR2Dcm_Rx", def: "/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet/EcucPduCollection/Pdu/PduLength", value: "64" },
      { owner: "/DemoEcu/EcucValues/EcuC/EcucConfigSet/EcucPduCollection/Pdu_CanTp2PduR_Rx", def: "/AUTOSAR_EcuC/EcucModuleDefs/EcuC/EcucConfigSet/EcucPduCollection/Pdu/PduLength", value: "64" },
      { owner: "/DemoEcu/EcucValues/ComM/ComMChannel_Can0/ComMNetworkManagement", def: "/AUTOSAR_ComM/EcucModuleDefs/ComM/ComMChannel/ComMNetworkManagement/ComMNmVariant", value: "FULL" },
      { owner: "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig", def: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmDevErrorDetect", value: "false" },
      { owner: "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig", def: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmPassiveModeEnabled", value: "false" },
      { owner: "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig/CanNmChannel_Can0", def: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig/CanNmNodeId", value: "10" },
      { owner: "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig/CanNmChannel_Can0", def: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig/CanNmMsgCycleTime", value: "0.5" },
      { owner: "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig/CanNmChannel_Can0", def: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig/CanNmTimeoutTime", value: "2.0" },
      { owner: "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig/CanNmChannel_Broken", def: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig/CanNmNodeId", value: "11" },
      { owner: "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig/CanNmChannel_Broken", def: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig/CanNmMsgCycleTime", value: "0.5" },
      { owner: "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig/CanNmChannel_Broken", def: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig/CanNmTimeoutTime", value: "1.5" },
    ],
    refs: [
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDid_F190", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidInfoRef", target: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDidInfo_Shared" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDid_F191", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidInfoRef", target: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDidInfo_Shared" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDid_F190/DcmDspDidSignal_0", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspDid/DcmDspDidSignal/DcmDspDidDataRef", target: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspData_F190" },
      { owner: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/UdsOnCan/Conn_CanFd/DcmDslMainConnection/Rx_Phys", def: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsl/DcmDslProtocol/DcmDslProtocolRow/DcmDslConnection/DcmDslMainConnection/DcmDslProtocolRx/DcmDslProtocolRxPduRef", target: "/DemoEcu/EcucValues/EcuC/EcucConfigSet/EcucPduCollection/Pdu_PduR2Dcm_Rx" },
      { owner: "/DemoEcu/EcucValues/PduR/PduRRoutingTable/Route_DiagRx/Src", def: "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable/PduRRoutingPath/PduRSrcPdu/PduRSrcPduRef", target: "/DemoEcu/EcucValues/EcuC/EcucConfigSet/EcucPduCollection/Pdu_CanTp2PduR_Rx" },
      { owner: "/DemoEcu/EcucValues/PduR/PduRRoutingTable/Route_DiagRx/Dest", def: "/AUTOSAR_PduR/EcucModuleDefs/PduR/PduRRoutingTable/PduRRoutingPath/PduRDestPdu/PduRDestPduRef", target: "/DemoEcu/EcucValues/EcuC/EcucConfigSet/EcucPduCollection/Pdu_PduR2Dcm_Rx" },
      { owner: "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig/CanNmChannel_Can0", def: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig/CanNmComMNetworkHandleRef", target: "/DemoEcu/EcucValues/ComM/ComMChannel_Can0" },
      { owner: "/DemoEcu/EcucValues/CanNm/CanNmGlobalConfig/CanNmChannel_Broken", def: "/AUTOSAR_CanNm/EcucModuleDefs/CanNm/CanNmGlobalConfig/CanNmChannelConfig/CanNmComMNetworkHandleRef", target: "/DemoEcu/EcucValues/ComM/ComMChannel_Missing" },
    ],
  };

  const editsPolicy = {
    format: "ecuc-edits",
    version: 1,
    nodes: [
      {
        id: "/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspRoe",
        enabled: false,
        prompt: "ResponseOnEvent is disabled for this ECU profile.",
      },
    ],
    edges: [],
  };

  const kgJson = {
    junctionTypes: ["Pdu"],
    sharedTypes: ["DcmDspDidInfo", "DcmDspSessionRow"],
    multiplicity: [{ parent: "DcmDsp", child: "DcmDspDid", mode: 2 }],
    presence: [
      {
        type: "DcmDspData",
        param: "DcmDspDataType",
        member: "DcmDspDataReadDataLengthFnc",
        present: { UINT8_DYN: true, UINT8_N: false },
        support: 10,
      },
    ],
    naming: [
      {
        id: "DcmDspData|pattern",
        type: "DcmDspData",
        role: "did_data",
        support: 12,
        positions: [
          { kind: "const", value: "DcmDspData" },
          { kind: "src", from: "DidHex" },
        ],
      },
    ],
    linkedPresence: [],
    junction: [],
  };

  const dcmArxml = `<?xml version="1.0" encoding="UTF-8"?>
<AUTOSAR xsi:schemaLocation="http://autosar.org/schema/r4.0 AUTOSAR_4-2-2.xsd" xmlns="http://autosar.org/schema/r4.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <!-- Synthetic AUTOSAR 4.2.2 test ARXML (2-space indent) -->
  <AR-PACKAGES>
    <AR-PACKAGE>
      <SHORT-NAME>DemoEcu</SHORT-NAME>
      <AR-PACKAGES>
        <AR-PACKAGE>
          <SHORT-NAME>EcucValues</SHORT-NAME>
          <ELEMENTS>
            <ECUC-MODULE-CONFIGURATION-VALUES>
              <SHORT-NAME>Dcm</SHORT-NAME>
              <DEFINITION-REF DEST="ECUC-MODULE-DEF">/AUTOSAR_Dcm/EcucModuleDefs/Dcm</DEFINITION-REF>
              <CONTAINERS>
                <ECUC-CONTAINER-VALUE>
                  <SHORT-NAME>DcmConfigSet</SHORT-NAME>
                  <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet</DEFINITION-REF>
                  <SUB-CONTAINERS>
                    <ECUC-CONTAINER-VALUE>
                      <SHORT-NAME>DcmDsp</SHORT-NAME>
                      <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp</DEFINITION-REF>
                      <SUB-CONTAINERS>
                        <ECUC-CONTAINER-VALUE>
                          <SHORT-NAME>DcmDspData_F190</SHORT-NAME>
                          <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData</DEFINITION-REF>
                          <PARAMETER-VALUES>
                            <ECUC-NUMERICAL-PARAM-VALUE>
                              <DEFINITION-REF DEST="ECUC-INTEGER-PARAM-DEF">/AUTOSAR_Dcm/EcucModuleDefs/Dcm/DcmConfigSet/DcmDsp/DcmDspData/DcmDspDataSize</DEFINITION-REF>
                              <VALUE>136</VALUE>
                            </ECUC-NUMERICAL-PARAM-VALUE>
                          </PARAMETER-VALUES>
                        </ECUC-CONTAINER-VALUE>
                      </SUB-CONTAINERS>
                    </ECUC-CONTAINER-VALUE>
                  </SUB-CONTAINERS>
                </ECUC-CONTAINER-VALUE>
              </CONTAINERS>
            </ECUC-MODULE-CONFIGURATION-VALUES>
          </ELEMENTS>
        </AR-PACKAGE>
      </AR-PACKAGES>
    </AR-PACKAGE>
  </AR-PACKAGES>
</AUTOSAR>
`;

  const confrulesArxml = `<?xml version="1.0" encoding="UTF-8"?>
<AUTOSAR xmlns="http://autosar.org/schema/r4.0">
  <ECUC-PARAM-CONF-CONTAINER-DEF>
    <SHORT-NAME>DcmDspSessionRow</SHORT-NAME>
    <PARAMETERS>
      <ECUC-INTEGER-PARAM-DEF>
        <SHORT-NAME>DcmDspSessionLevel</SHORT-NAME>
        <SYMBOLIC-NAME-VALUE>true</SYMBOLIC-NAME-VALUE>
      </ECUC-INTEGER-PARAM-DEF>
    </PARAMETERS>
  </ECUC-PARAM-CONF-CONTAINER-DEF>
</AUTOSAR>
`;

  const sampleChk = `import checks::Dcm_Helper;
context DcmDspDid ERROR "DID identifier must be in valid UDS range: " + this.shortName:
  isValidDidRange(this.DcmDspDidIdentifier);
`;

  const sampleExt = `Boolean isValidDidRange(Integer id) :
  id >= 0 && id <= 65535;
`;

  const sampleC = `/* Synthetic AUTOSAR callback source */
#include "Std_Types.h"

FUNC(Std_ReturnType, DCM_APPL_CODE) Appl_Did_F190_Read(P2VAR(uint8, AUTOMATIC, DCM_INTERN_DATA) Data)
{
  (void)Data;
  return E_OK;
}
`;

  const schemaPath = path.join(inputDir, "schema.json");
  const instancesPath = path.join(inputDir, "instances.json");
  const editsPath = path.join(editsDir, "policy.json");
  const kgPath = path.join(rootDir, "kg.json");
  const projectJsonPath = path.join(rootDir, "project.json");

  await fs.writeFile(schemaPath, JSON.stringify(schema, null, 2), "utf8");
  await fs.writeFile(instancesPath, JSON.stringify(instances, null, 2), "utf8");
  await fs.writeFile(editsPath, JSON.stringify(editsPolicy, null, 2), "utf8");
  await fs.writeFile(kgPath, JSON.stringify(kgJson, null, 2), "utf8");
  await fs.writeFile(
    projectJsonPath,
    JSON.stringify(
      {
        format: "ecuc-project",
        version: 1,
        name: "DemoEcu",
        input: {
          schema: "input/schema.json",
          instances: "input/instances.json",
        },
        edits: ["edits/policy.json"],
      },
      null,
      2
    ),
    "utf8"
  );
  await fs.writeFile(path.join(srcRoot, "config/dcm.arxml"), dcmArxml, "utf8");
  await fs.writeFile(path.join(srcRoot, "confrules/Dcm_confrules.arxml"), confrulesArxml, "utf8");
  await fs.writeFile(path.join(srcRoot, "checks/Dcm_Sample.chk"), sampleChk, "utf8");
  await fs.writeFile(path.join(srcRoot, "checks/Dcm_Helper.ext"), sampleExt, "utf8");
  await fs.writeFile(path.join(srcRoot, "src/appl_did.c"), sampleC, "utf8");

  return {
    rootDir,
    projectJsonPath,
    schemaPath,
    instancesPath,
    editsPath,
    kgPath,
    srcRoot,
    cleanup: () => fs.rm(rootDir, { recursive: true, force: true }),
  };
}
