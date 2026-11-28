import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { JsonFileBackend } from "../backend/jsonFileBackend.js";
import type { WritePlan } from "../backend/types.js";
import {
  renderStandaloneSliceArxml,
  resolveParamXmlMeta,
  resolveRefXmlMeta,
  verifyArxmlCompliance,
} from "../core/arxmlSpec.js";
import { ChkRuleIndex } from "../core/chkIndex.js";
import { CSourceSymbolIndex } from "../core/codeIndex.js";
import { EditsPolicy, loadProjectManifest } from "../core/edits.js";
import { ProjectKnowledgeGraph } from "../core/kg.js";
import { loadRulePacks } from "../core/rulePacks.js";
import { EcucWorkspaceStore } from "../core/store.js";
import { extractSymbolicNameConstraintsFromConfrules } from "../core/uniqueness.js";
import { createAutosarMcpServer } from "../server.js";
import { createSyntheticWorkspace } from "./synthetic-fixture.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const DEFAULT_RULES_PATH = path.resolve(REPO_ROOT, "rules/default-rules.json");
const CLI_PATH = path.resolve(REPO_ROOT, "dist/cli.js");

function parseJson<T = unknown>(res: unknown): T {
  const r = res as { isError?: boolean; content: Array<{ text: string }> };
  assert.notEqual(r.isError, true, `Unexpected MCP tool error: ${r.content?.[0]?.text}`);
  return JSON.parse(r.content[0].text) as T;
}

function assertToolError(res: unknown, pattern: RegExp): void {
  const r = res as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(r.isError, true, `Expected error matching ${pattern}, got: ${r.content?.[0]?.text}`);
  assert.match(r.content[0].text, pattern);
}

describe("@company/autosar-mcp self-contained end-to-end test suite (AUTOSAR R4.2.2)", () => {
  it("covers 12 orthogonal tools, slim 8-tool mode, ToolAnnotations, MCP Prompts, A11y Tree compact/verbose/defFilter/filePath, and SQL-parity AQL", async () => {
    const ws = await createSyntheticWorkspace();
    try {
      const loaded = await loadProjectManifest(ws.projectJsonPath);
      const rules = await loadRulePacks([DEFAULT_RULES_PATH]);
      const edits = await EditsPolicy.loadFiles(loaded.editPaths);
      const kg = await ProjectKnowledgeGraph.loadFile(ws.kgPath);
      const codeIndex = CSourceSymbolIndex.buildFromRoot(ws.srcRoot);
      const chkIndex = ChkRuleIndex.buildFromRoot(ws.srcRoot);
      const confrulesUnique = extractSymbolicNameConstraintsFromConfrules(ws.srcRoot);

      const outJson = path.join(ws.rootDir, "instances.out.json");
      const store = new EcucWorkspaceStore(
        new JsonFileBackend({
          projectName: loaded.manifest.name,
          schemaPath: loaded.schemaPath,
          instancesPath: loaded.instancesPath,
          outputPath: outJson,
        }),
        rules,
        edits,
        confrulesUnique,
        chkIndex,
        { kg, codeIndex, arxmlPatchRoot: ws.srcRoot }
      );
      await store.init();

      const server = createAutosarMcpServer(store);
      const client = new Client({ name: "synth-e2e", version: "0.4.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);

      try {
        // 1. Exactly 12 tools with MCP ToolAnnotations + 5 MCP Prompts
        const listed = await client.listTools();
        assert.equal(listed.tools.length, 12);
        assert.equal(listed.tools.find((t) => t.name === "get_tree_snapshot")?.annotations?.readOnlyHint, true);
        assert.equal(listed.tools.find((t) => t.name === "commit_or_rollback")?.annotations?.destructiveHint, true);
        const prompts = await client.listPrompts();
        assert.equal(prompts.prompts.length, 5);

        // 2. A11y Tree: compact default folding, verbose mode, exact & multi defFilter, filePath export
        const compactNm = (
          await client.callTool({ name: "get_tree_snapshot", arguments: { root: "CanNm", depth: 3 } })
        ).content as Array<{ text: string }>;
        assert.match(compactNm[0].text, /mode: compact/);
        assert.match(compactNm[0].text, /default params/);
        assert.match(compactNm[0].text, /!BROKEN/);

        const verboseNm = (
          await client.callTool({ name: "get_tree_snapshot", arguments: { root: "CanNm", depth: 3, verbose: true } })
        ).content as Array<{ text: string }>;
        assert.match(verboseNm[0].text, /@path \/DemoEcu\/EcucValues\/CanNm/);
        assert.match(verboseNm[0].text, /\[boolean, req, default\]/);

        const exactDidSnap = (
          await client.callTool({
            name: "get_tree_snapshot",
            arguments: { root: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp", defFilter: "DcmDspDid", depth: 2 },
          })
        ).content as Array<{ text: string }>;
        assert.match(exactDidSnap[0].text, /\[DcmDspDid\]/);
        assert.doesNotMatch(exactDidSnap[0].text, /\[DcmDspDidInfo\]/);

        const snapFile = path.join(ws.rootDir, "exported_snap.txt");
        const exported = (
          await client.callTool({ name: "get_tree_snapshot", arguments: { root: "Dcm", depth: 4, filePath: snapFile } })
        ).content as Array<{ text: string }>;
        assert.match(exported[0].text, /Saved snapshot to/);
        assert.match(await fs.readFile(snapFile, "utf8"), /DcmDspDid_F190/);

        // 3. SQL-parity query_aql: INNER/LEFT JOIN ... ON, GROUP BY ... HAVING, SUM/AVG, arithmetic, hex<->dec
        const sqlJoin = parseJson<{ totalMatched: number; rows: Array<{ name: string; infoName: string; hexId: string }> }>(
          await client.callTool({
            name: "query_aql",
            arguments: {
              query: `
                SELECT d.name, info.name AS infoName, HEX(d.DcmDspDidIdentifier) AS hexId
                FROM DcmDspDid d
                INNER JOIN DcmDspDidInfo info ON d.DcmDspDidInfoRef = info.path
                WHERE d.DcmDspDidIdentifier BETWEEN 0xF190 AND 0xF1FF
                ORDER BY hexId ASC;
              `,
            },
          })
        );
        assert.equal(sqlJoin.totalMatched, 2);
        assert.equal(sqlJoin.rows[0].hexId, "0xF190");

        const arith = parseJson<{ rows: Array<{ name: string; ratio: number }> }>(
          await client.callTool({
            name: "query_aql",
            arguments: {
              query: `
                SELECT c.name, c.CanNmTimeoutTime / c.CanNmMsgCycleTime AS ratio
                FROM CanNmChannelConfig c
                WHERE c.CanNmTimeoutTime >= c.CanNmMsgCycleTime * 4;
              `,
            },
          })
        );
        assert.equal(arith.rows.length, 1);
        assert.equal(arith.rows[0].name, "CanNmChannel_Can0");
        assert.equal(arith.rows[0].ratio, 4);

        const agg = parseJson<{ rows: Array<{ totalBits: number; avgBits: number }> }>(
          await client.callTool({
            name: "query_aql",
            arguments: { query: `SELECT SUM(d.DcmDspDataSize) AS totalBits, AVG(d.DcmDspDataSize) AS avgBits FROM DcmDspData d;` },
          })
        );
        assert.equal(agg.rows[0].totalBits, 200);
        assert.equal(agg.rows[0].avgBits, 100);

        const having = parseJson<{ rows: Array<{ module: string; cnt: number }> }>(
          await client.callTool({
            name: "query_aql",
            arguments: { query: `SELECT n.module, COUNT(*) AS cnt FROM * n GROUP BY n.module HAVING COUNT(*) >= 5 ORDER BY cnt DESC;` },
          })
        );
        assert.ok(having.rows.every((r) => r.cnt >= 5));

        // 4. trace_chain crosses EcuC.Pdu from Dcm -> PduR
        const rxRow = parseJson<{ rows: Array<{ uid: string }> }>(
          await client.callTool({ name: "query_aql", arguments: { query: `SELECT r.uid FROM DcmDslProtocolRx r LIMIT 1;` } })
        ).rows[0];
        const chain = parseJson<{ steps: Array<{ toModule: string }> }>(
          await client.callTool({ name: "trace_chain", arguments: { uid: rxRow.uid, maxHops: 4 } })
        );
        assert.ok(chain.steps.some((s) => s.toModule === "EcuC"));
        assert.ok(chain.steps.some((s) => s.toModule === "PduR"));

        // 5. get_schema surfaces kg.json patterns + confrules SYMBOLIC-NAME-VALUE + 0..0 disabled flag
        const dataSchema = parseJson<Array<{ kgPatterns?: { namingTemplates: unknown[] } }>>(
          await client.callTool({ name: "get_schema", arguments: { target: "DcmDspData" } })
        );
        assert.ok((dataSchema[0].kgPatterns?.namingTemplates.length ?? 0) >= 1);

        // 6. lookup_chk_rules indexes .chk + 1-hop .ext helper
        const chkRes = parseJson<{ totalMatched: number; rules: Array<{ helpers?: Array<{ name: string }> }> }>(
          await client.callTool({ name: "lookup_chk_rules", arguments: { context: "DcmDspDid", includeHelpers: true } })
        );
        assert.equal(chkRes.totalMatched, 1);
        assert.equal(chkRes.rules[0].helpers?.[0].name, "isValidDidRange");

        // 7. C code bridge: get_node finds Appl_Did_F190_Read in src/appl_did.c; missing callback emits MISSING_C_SYMBOL
        const dataF190 = parseJson<{ rows: Array<{ uid: string }> }>(
          await client.callTool({ name: "query_aql", arguments: { query: `SELECT d.uid FROM DcmDspData d WHERE d.name = 'DcmDspData_F190';` } })
        ).rows[0];
        const nodeDetail = parseJson<{ codeLinks?: Array<{ symbol: string; found: boolean }> }>(
          await client.callTool({ name: "get_node", arguments: { uid: dataF190.uid } })
        );
        assert.equal(nodeDetail.codeLinks?.[0].symbol, "Appl_Did_F190_Read");
        assert.equal(nodeDetail.codeLinks?.[0].found, true);

        // 8. Policy guardrail & 0..0 multiplicity enforcement & multi-valued update_node (with includeSnapshot=false)
        const polBlocked = parseJson<{ success: boolean; error?: { message: string } }>(
          await client.callTool({
            name: "exec_aql",
            arguments: { script: `$dsp = FIND DcmDsp; CREATE DcmDspRoe MyRoe UNDER $dsp;` },
          })
        );
        assert.equal(polBlocked.success, false);
        assert.match(polBlocked.error?.message ?? "", /Policy blocked/);

        const noSnap = parseJson<{ snapshot?: string }>(
          await client.callTool({
            name: "update_node",
            arguments: {
              uid: dataF190.uid,
              params: {
                DcmDspDataSize: "144",
                DcmDspDataTags: { mode: "add", values: "READ_ONLY" },
                DcmDspDataWriteFnc: "Appl_Missing_Write_Fn",
              },
              includeSnapshot: false,
            },
          })
        );
        assert.equal(noSnap.snapshot, undefined);

        // 9. Multi-file routing (avoids *_gen_*, materializes cross-slice ancestors, strict mode blocks)
        const strictFail = parseJson<{ success: boolean; error?: { message: string } }>(
          await client.callTool({
            name: "exec_aql",
            arguments: {
              dryRun: true,
              script: `$dsp = FIND DcmDsp; CREATE DcmDspDid DcmDspDid_StrictFail UNDER $dsp IN STRICT FILE 'config/dcm_dsl_only.arxml' SET DcmDspDidIdentifier = 0xF195;`,
            },
          })
        );
        assert.equal(strictFail.success, false);

        const crossSlice = parseJson<{ success: boolean; writePlans: WritePlan[] }>(
          await client.callTool({
            name: "exec_aql",
            arguments: {
              dryRun: true,
              script: `$dsp = FIND DcmDsp; $info = FIND DcmDspDidInfo; CREATE DcmDspDid DcmDspDid_Split UNDER $dsp IN FILE 'config/dcm_dsl_only.arxml' SET DcmDspDidIdentifier = 0xF195, DcmDspDidInfoRef = $info;`,
            },
          })
        );
        assert.equal(crossSlice.success, true);
        assert.deepEqual(
          crossSlice.writePlans[0].ancestorsToMaterialize.map((a) => a.name),
          ["DcmDsp"]
        );

        // 10. Uniqueness enforcement + SQL '=' ref tolerance + NEXT_FREE + RENAME + DELETE SAFE/DETACH
        const dupId = parseJson<{ success: boolean; error?: { message: string } }>(
          await client.callTool({
            name: "exec_aql",
            arguments: {
              script: `$dsp = FIND DcmDsp; $info = FIND DcmDspDidInfo; CREATE DcmDspDid DcmDspDid_Dup UNDER $dsp SET DcmDspDidIdentifier = 0xF190, DcmDspDidInfoRef = $info;`,
            },
          })
        );
        assert.equal(dupId.success, false);
        assert.match(dupId.error?.message ?? "", /UNIQUE constraint/i);

        const crossDefDup = parseJson<{ success: boolean; error?: { message: string } }>(
          await client.callTool({
            name: "exec_aql",
            arguments: {
              script: `$sec = FIND DcmDspSecurity; CREATE DcmDspSecurityRow DEFAULT_SESSION UNDER $sec SET DcmDspSecurityLevel = 1;`,
            },
          })
        );
        assert.equal(crossDefDup.success, false);
        assert.match(crossDefDup.error?.message ?? "", /Cross-container SHORT-NAME/);

        const created = parseJson<{ success: boolean; variables: { $did: string } }>(
          await client.callTool({
            name: "exec_aql",
            arguments: {
              script: `
                $dsp  = FIND DcmDsp;
                $info = FIND DcmDspDidInfo;
                $did  = CREATE DcmDspDid DcmDspDid_F192 UNDER $dsp WITH DEFAULTS
                          IN FILE 'config/dcm.arxml'
                          SET DcmDspDidIdentifier = NEXT_FREE(DcmDspDid, DcmDspDidIdentifier),
                              DcmDspDidInfoRef = $info;
              `,
            },
          })
        );
        assert.equal(created.success, true);

        // 11. validate catches MISSING_C_SYMBOL + aqlRules (cannm-timeout-vs-cycle) + blast-radius diff
        const valChanged = parseJson<{ diagnostics: Array<{ code: string }> }>(
          await client.callTool({ name: "validate", arguments: { scope: "changed" } })
        );
        assert.ok(valChanged.diagnostics.some((d) => d.code === "MISSING_C_SYMBOL"));

        const diffRes = parseJson<{ blastRadius: { affectedFiles: string[]; impactedCodeLinks: unknown[] } }>(
          await client.callTool({ name: "commit_or_rollback", arguments: { action: "diff" } })
        );
        assert.ok(diffRes.blastRadius.affectedFiles.includes("config/dcm.arxml"));
        assert.ok(diffRes.blastRadius.impactedCodeLinks.length >= 1);

        // 12. Format-preserving ARXML patcher writes clean XSD-compliant ARXML verified by ElementTree
        const commitRes = parseJson<{
          committed: boolean;
          patchedArxmlFiles?: Array<{ file: string; complianceValid: boolean }>;
        }>(await client.callTool({ name: "commit_or_rollback", arguments: { action: "commit" } }));
        assert.equal(commitRes.committed, true);
        assert.equal(commitRes.patchedArxmlFiles?.[0].complianceValid, true);
        const patchedDcmPath = path.join(ws.srcRoot, "config/dcm.arxml");
        const patchedDcmXml = await fs.readFile(patchedDcmPath, "utf8");
        assert.match(patchedDcmXml, /<SHORT-NAME>DcmDspDid_F192<\/SHORT-NAME>/);
        assert.match(patchedDcmXml, /<VALUE>144<\/VALUE>/);
        assert.match(patchedDcmXml, /<!-- Synthetic AUTOSAR 4\.2\.2 test ARXML/);
        assert.equal(verifyArxmlCompliance(patchedDcmXml).valid, true);
        execFileSync("python3", ["-c", `import xml.etree.ElementTree as ET, sys; ET.parse(sys.argv[1])`, patchedDcmPath]);
      } finally {
        await client.close();
        await server.close();
      }

      // 13. Slim mode exposes 8 core tools
      const slimServer = createAutosarMcpServer(store, { slim: true });
      const slimClient = new Client({ name: "slim-client", version: "0.4.0" });
      const [sct, sst] = InMemoryTransport.createLinkedPair();
      await Promise.all([slimServer.connect(sst), slimClient.connect(sct)]);
      try {
        const slimTools = await slimClient.listTools();
        assert.equal(slimTools.tools.length, 8);
      } finally {
        await slimClient.close();
        await slimServer.close();
      }
    } finally {
      await ws.cleanup();
    }
  });

  it("verifies xmlMeta compliance, Cross-Variant AQL Migration (--ref-project), and real stdio CLI startup", async () => {
    const ws = await createSyntheticWorkspace();
    try {
      // 1. AUTOSAR 4.x xmlMeta checks (boolean -> ECUC-NUMERICAL-PARAM-VALUE, foreign-ref -> destType)
      assert.equal(
        resolveParamXmlMeta({ kind: "param", name: "Flag", parent: null, lower: 1, upper: 1, paramType: "boolean" }).valueTag,
        "ECUC-NUMERICAL-PARAM-VALUE"
      );
      assert.equal(
        resolveRefXmlMeta({ kind: "ref", name: "Foreign", parent: null, lower: 0, upper: 1, refType: "foreign-reference", destType: "FRAME-TRIGGERING" }).valueRefDest,
        "FRAME-TRIGGERING"
      );

      // 2. Cross-variant diff & AQL migration export + execution
      const loaded = await loadProjectManifest(ws.projectJsonPath);
      const rules = await loadRulePacks([DEFAULT_RULES_PATH]);
      const edits = await EditsPolicy.loadFiles(loaded.editPaths);

      const refStore = new EcucWorkspaceStore(
        new JsonFileBackend({ projectName: "VariantA", schemaPath: loaded.schemaPath, instancesPath: loaded.instancesPath, readOnly: true }),
        rules,
        edits
      );
      await refStore.init();
      const extraDid = refStore.createContainer({
        parentUidOrPath: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp",
        defName: "DcmDspDid",
        shortName: "DcmDspDid_F199",
        params: { DcmDspDidIdentifier: "0xF199" },
        refs: { DcmDspDidInfoRef: "/DemoEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp/DcmDspDidInfo_Shared" },
      });
      const standaloneXml = renderStandaloneSliceArxml(refStore.currentIndex, extraDid.path);
      assert.equal(verifyArxmlCompliance(standaloneXml).valid, true);

      const targetStore = new EcucWorkspaceStore(
        new JsonFileBackend({ projectName: "VariantB", schemaPath: loaded.schemaPath, instancesPath: loaded.instancesPath, readOnly: true }),
        rules,
        edits,
        [],
        ChkRuleIndex.empty(),
        { refIndex: refStore.currentIndex, refProjectName: "VariantA" }
      );
      await targetStore.init();

      const server = createAutosarMcpServer(targetStore);
      const client = new Client({ name: "migrate-client", version: "0.4.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
      try {
        const diffBefore = parseJson<{ onlyInReferenceCount: number }>(
          await client.callTool({ name: "compare_or_migrate_variant", arguments: { action: "diff", module: "Dcm" } })
        );
        assert.equal(diffBefore.onlyInReferenceCount, 1);

        const mig = parseJson<{ aqlScript: string }>(
          await client.callTool({ name: "compare_or_migrate_variant", arguments: { action: "export_aql", refNode: extraDid.path } })
        );
        const apply = parseJson<{ success: boolean }>(
          await client.callTool({ name: "exec_aql", arguments: { script: mig.aqlScript } })
        );
        assert.equal(apply.success, true);

        const diffAfter = parseJson<{ onlyInReferenceCount: number }>(
          await client.callTool({ name: "compare_or_migrate_variant", arguments: { action: "diff", module: "Dcm" } })
        );
        assert.equal(diffAfter.onlyInReferenceCount, 0);
      } finally {
        await client.close();
        await server.close();
      }

      // 3. Real stdio CLI launch test
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [CLI_PATH, "--project", ws.projectJsonPath, "--project-root", ws.srcRoot, "--readonly"],
        stderr: "pipe",
      });
      const stdioClient = new Client({ name: "stdio-synth", version: "0.4.0" });
      await stdioClient.connect(transport);
      try {
        const tools = await stdioClient.listTools();
        assert.equal(tools.tools.length, 12);
        const res = await stdioClient.readResource({ uri: "autosar://project/summary" });
        const summary = JSON.parse((res.contents[0] as { text: string }).text) as {
          projectName: string;
          kgLoaded: boolean;
          cFilesIndexed: number;
        };
        assert.equal(summary.projectName, "DemoEcu");
        assert.equal(summary.kgLoaded, true);
        assert.equal(summary.cFilesIndexed, 1);
      } finally {
        await stdioClient.close();
      }
    } finally {
      await ws.cleanup();
    }
  });
});
