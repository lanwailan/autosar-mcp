import fs from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { EcucWorkspaceStore } from "./core/store.js";
import { AqlSyntaxError } from "./dsl/lexer.js";
import { executeAqlQuery } from "./dsl/query.js";
import { executeAqlScript } from "./dsl/script.js";
import { registerAutosarPrompts } from "./prompts.js";

export interface AutosarMcpServerOptions {
  /**
   * Slim mode (mirroring Chrome DevTools MCP `--slim`): exposes only the 8 orthogonal core tools
   * (get_tree_snapshot, get_node, get_schema, query_aql, update_node, exec_aql, validate, commit_or_rollback)
   * to minimize tool-schema token overhead.
   */
  slim?: boolean;
}

const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const MUTATE_IDEMPOTENT_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const MUTATE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const DESTRUCTIVE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

const AQL_SCRIPT_SYNTAX_HINT =
  "Syntax: $v = FIND [FIRST] Def [WHERE ...]; CREATE Def Name UNDER $p [WITH DEFAULTS] [IGNORE POLICY] [IN [FORCE|STRICT] FILE '...'] [SET p=v, r->$t]; CLONE $src AS Name [UNDER $p] [ALSO ($c)] [REPLACE NAME 'a'->'b'] [SET ...]; UPDATE $n|Def SET/ADD/REMOVE ... [WHERE ...]; RENAME $n TO NewName [UNDER $p]; DELETE $n|Def [WHERE ...] [SAFE|DETACH]; (Note: '=' on ref fields is also auto-tolerated via schema.)";

const AQL_QUERY_SYNTAX_HINT =
  "Syntax: SELECT [DISTINCT] alias.uid, alias.name, alias.Param, HEX(alias.Id) FROM Def alias [LEFT|INNER JOIN alias.RefName t | JOIN TargetDef t ON alias.RefName = t.path] [WHERE ...] [GROUP BY ... [HAVING ...]] [ORDER BY ...] [LIMIT n OFFSET m];";

function okText(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function okJson(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function errText(err: unknown, hint?: string) {
  const msg = err instanceof Error ? err.message : String(err);
  const full = hint && err instanceof AqlSyntaxError ? `${msg}\n${hint}` : msg;
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Error: ${full}` }],
  };
}

function formatMutationResult<T extends Record<string, unknown>>(result: T, includeSnapshot: boolean): T {
  if (includeSnapshot) return result;
  const copy = { ...result };
  delete copy.snapshot;
  return copy;
}

const paramUpdateSpecSchema = z.union([
  z.string(),
  z.array(z.string()),
  z.null(),
  z.object({
    mode: z.enum(["replace", "add", "remove"]),
    values: z.union([z.string(), z.array(z.string())]),
  }),
]);

const refUpdateSpecSchema = z.union([
  z.string(),
  z.array(z.string()),
  z.null(),
  z.object({
    mode: z.enum(["replace", "add", "remove"]),
    targets: z.union([z.string(), z.array(z.string())]),
  }),
]);

/**
 * Creates a streamlined, Chrome DevTools MCP-aligned AUTOSAR ECUC MCP server (Plan A: 12 orthogonal tools):
 * - Perception (Read): list_modules*, get_tree_snapshot, get_node, get_schema
 * - Graph, Layout & Native Rules (Read): trace_chain*, inspect_file_layout*, lookup_chk_rules*
 * - Unified Query & Transactional Write: query_aql, update_node (single-node structured edits), exec_aql (atomic DML scripts)
 * - Validation & Transaction: validate, commit_or_rollback
 *
 * (* omitted in `--slim` mode, leaving 8 ultra-lean core tools)
 */
export function createAutosarMcpServer(store: EcucWorkspaceStore, options: AutosarMcpServerOptions = {}): McpServer {
  const slim = Boolean(options.slim);
  const server = new McpServer({
    name: "autosar-mcp",
    version: "0.4.0",
  });

  // -------------------------------------------------------------------------
  // 1. Perception Tools (A11y-Tree Style)
  // -------------------------------------------------------------------------

  if (!slim) {
    server.registerTool(
      "list_modules",
      {
        title: "List ECUC Modules",
        description:
          "List all AUTOSAR ECUC root modules in the loaded project with uids, container/param/ref counts, and dirty counts.",
        inputSchema: {},
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async () => {
        try {
          const modules = store.listModules();
          const header = `Project: ${store.backend.projectName} | revision: ${store.revision} | snapshot: v${store.currentVersion} | pending ops: ${store.pendingOpCount}`;
          const rows = modules.map(
            (m) =>
              `uid=${m.uid.padEnd(6)} ${m.name.padEnd(28)} containers=${String(m.containers).padEnd(5)} params=${String(m.params).padEnd(5)} refs=${String(m.refs).padEnd(4)}${m.modifiedCount > 0 ? ` *modified:${m.modifiedCount}*` : ""}`
          );
          return okText([header, "", ...rows].join("\n"));
        } catch (e) {
          return errText(e);
        }
      }
    );
  }

  server.registerTool(
    "get_tree_snapshot",
    {
      title: "Take ECUC A11y-Tree Snapshot",
      description:
        "Render an A11y-tree-style semantic snapshot of the AUTOSAR ECUC hierarchy with short uid handles, signal-ranked parameters (hiding schema-default boilerplate unless verbose=true), hex hints, ref pointers, inline diagnostic alerts, and optional filePath export for large subtrees.",
      inputSchema: {
        root: z
          .string()
          .optional()
          .describe("Starting node uid (e.g. 'n10'), ARPath, or module short name (e.g. 'Dcm'). Omit for all root modules."),
        depth: z.number().int().min(0).max(8).default(2).describe("Tree expansion depth (default 2)."),
        maxNodes: z.number().int().min(5).max(300).default(80).describe("Maximum container nodes to render."),
        offset: z.number().int().min(0).default(0).describe("Pagination offset for direct children of root."),
        filter: z.string().optional().describe("Case-insensitive substring match against container name, def name, or param values."),
        defFilter: z
          .string()
          .optional()
          .describe("Exact-match-first container definition filter (supports comma-separated list, e.g. 'DcmDspDid,DcmDspData')."),
        includeParams: z.boolean().default(true).describe("Include parameter lines on expanded nodes."),
        includeRefs: z.boolean().default(true).describe("Include reference lines on expanded nodes."),
        onlyModified: z.boolean().default(false).describe("Show only modified subtrees."),
        onlyErrors: z.boolean().default(false).describe("Show only subtrees with validation errors."),
        verbose: z
          .boolean()
          .default(false)
          .describe("If true, expand all parameters (including schema-default boilerplate), full ARPaths, source ARXML files, and all diagnostics."),
        filePath: z
          .string()
          .optional()
          .describe("Optional file path to save the full snapshot instead of returning a huge block inline (ideal for large modules)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ filePath, ...snapArgs }) => {
      try {
        const snapshot = store.getTreeSnapshot(snapArgs);
        if (filePath) {
          const absPath = path.resolve(filePath);
          await fs.mkdir(path.dirname(absPath), { recursive: true });
          await fs.writeFile(absPath, snapshot, "utf8");
          const lines = snapshot.split("\n");
          const bytes = Buffer.byteLength(snapshot, "utf8");
          return okText(
            [
              `Saved snapshot to ${absPath} (${lines.length} lines, ${bytes} bytes).`,
              lines[0] ?? "",
              "Read or grep the saved file directly, or narrow with root/defFilter/filter for inline snapshots.",
            ].join("\n")
          );
        }
        return okText(snapshot);
      } catch (e) {
        return errText(e);
      }
    }
  );

  server.registerTool(
    "get_node",
    {
      title: "Inspect ECUC Node",
      description:
        "Inspect full details of a single container node: all parameters (with types/defaults/enums/hex hints), outgoing & incoming refs (check refsIn before deleting), direct children, missingRequired checklist, edits policy, and diagnostics.",
      inputSchema: {
        uid: z.string().describe("Node uid (e.g. 'n104'), full ARPath, or module short name."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ uid }) => {
      try {
        return okJson(store.getNodeDetail(uid));
      } catch (e) {
        return errText(e);
      }
    }
  );

  server.registerTool(
    "get_schema",
    {
      title: "Inspect ECUC Schema Definition",
      description:
        "Query the AUTOSAR EcucParamDef schema (plus uniqueConstraints, disabledBySchema 0..0 flags, and project edits policy) for a container/module definition: allowed child containers, required/optional params (types, min/max, enums, defaults), and allowed reference destinations.",
      inputSchema: {
        target: z
          .string()
          .describe("Schema def path, short name (e.g. 'DcmDspDid' or 'CanNmChannelConfig'), or an existing node uid."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ target }) => {
      try {
        return okJson(store.getSchemaDetail(target));
      } catch (e) {
        return errText(e);
      }
    }
  );

  // -------------------------------------------------------------------------
  // 2. Graph, Split-File Layout & Native Vendor Rules (Read)
  // -------------------------------------------------------------------------

  if (!slim) {
    server.registerTool(
      "trace_chain",
      {
        title: "Trace Cross-Module Dependency Chain",
        description:
          "Trace cross-module dependency chains from a starting container (crossing junction nodes like EcuC Pdu into peer modules while stopping at shared hubs like SessionRow to prevent explosion).",
        inputSchema: {
          uid: z.string().describe("Starting node uid or ARPath."),
          maxHops: z.number().int().min(1).max(8).default(4).describe("Maximum hops to trace (default 4)."),
          maxSteps: z.number().int().min(10).max(200).default(80).describe("Maximum chain edges to return."),
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async ({ uid, maxHops, maxSteps }) => {
        try {
          return okJson(store.traceChain(uid, maxHops, maxSteps));
        } catch (e) {
          return errText(e);
        }
      }
    );

    server.registerTool(
      "inspect_file_layout",
      {
        title: "Inspect Split-ARXML File Layout",
        description:
          "Inspect how split AUTOSAR containers are distributed across ARXML files (which definitions live in which files, which files are protected/generated) and optionally preview the exact FileRouter WritePlan (including any missing ancestor skeletons to materialize) for a planned creation.",
        inputSchema: {
          module: z.string().optional().describe("Optional module short name filter (e.g. 'Dcm', 'CanTp', 'EcuC')."),
          explainParentUid: z
            .string()
            .optional()
            .describe("Optional parent uid/path to preview WritePlan for creating a child container."),
          explainDefName: z.string().optional().describe("Child container def name when explainParentUid is set."),
          explainTargetFile: z.string().optional().describe("Optional explicit target file to check split materialization."),
          placementMode: z
            .enum(["auto", "allow_split", "strict_existing_parent"])
            .default("auto")
            .describe("Placement mode when previewing WritePlan."),
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async ({ module, explainParentUid, explainDefName, explainTargetFile, placementMode }) => {
        try {
          const layout = store.listFileLayout(module);
          let placementPlan = undefined;
          if (explainParentUid && explainDefName) {
            placementPlan = store.explainPlacement({
              parentUidOrPath: explainParentUid,
              defName: explainDefName,
              targetFile: explainTargetFile,
              placementMode,
            });
          }
          return okJson({ fileCount: layout.length, files: layout, placementPlan });
        } catch (e) {
          return errText(e);
        }
      }
    );

    server.registerTool(
      "lookup_chk_rules",
      {
        title: "Search Vendor .chk Rules",
        description:
          "Search native vendor .chk validation rules (and optional 1-hop .ext helper definitions) indexed from the AUTOSAR project root. Use this before configuring unfamiliar or complex containers (e.g. DcmDspRoutine, CanTpRxNSdu, CanIfHrhCfg) to read the exact vendor validation constraints.",
        inputSchema: {
          context: z
            .string()
            .optional()
            .describe("AUTOSAR container definition short name (e.g. 'DcmDspDid', 'DcmDspRoutine', 'CanNmChannelConfig')."),
          keyword: z
            .string()
            .optional()
            .describe("Case-insensitive keyword search across rule messages, guards, and expressions."),
          severity: z.enum(["ERROR", "WARNING"]).optional().describe("Filter by rule severity."),
          moduleFile: z.string().optional().describe("Substring filter on .chk file path (e.g. 'CanIf', 'Dcm')."),
          includeHelpers: z
            .boolean()
            .default(false)
            .describe("If true, attach 1-hop .ext helper function definitions called by each matched rule."),
          limit: z.number().int().min(1).max(100).default(15).describe("Maximum rules to return."),
          offset: z.number().int().min(0).default(0).describe("Pagination offset."),
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async (args) => {
        try {
          return okJson({
            indexedChkFiles: store.chkIndex.indexedChkFiles.length,
            indexedExtFiles: store.chkIndex.indexedExtFiles.length,
            totalIndexedRules: store.chkIndex.rules.length,
            ...store.chkIndex.lookup(args),
          });
        } catch (e) {
          return errText(e);
        }
      }
    );
  }

  // -------------------------------------------------------------------------
  // 3. Unified Query, Single-Node Structured Edit, & Atomic AQL DML Engine
  // -------------------------------------------------------------------------

  server.registerTool(
    "query_aql",
    {
      title: "Run Read-Only AQL Query",
      description:
        "Unified read-only SQL-like query engine over all AUTOSAR ECUC containers, parameters, references, and split files (replaces ad-hoc search/ref lookups). Supports SELECT [DISTINCT], FROM <DefName|Module.*|*>, [LEFT|INNER] JOIN <alias>.<RefName|children|parent|incoming> or JOIN TargetDef t ON ..., WHERE (hex<->dec comparisons like 0xF190, arithmetic + - * / %, IN, BETWEEN, LIKE, CONTAINS, IS [NOT] NULL, HAS_BROKEN_REF, IS_SPLIT, IN_FILE, HAS_CHILD, HEX, MOD), GROUP BY ... HAVING ..., COUNT/SUM/AVG/MIN/MAX, ORDER BY, LIMIT, OFFSET.",
      inputSchema: {
        query: z
          .string()
          .describe(
            "AQL SELECT statement, e.g. \"SELECT d.uid, d.name, HEX(d.DcmDspDidIdentifier) AS did, info.name AS infoName FROM DcmDspDid d JOIN d.DcmDspDidInfoRef info WHERE d.DcmDspDidIdentifier BETWEEN 0xF100 AND 0xF1FF LIMIT 20;\""
          ),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ query }) => {
      try {
        return okJson(executeAqlQuery(store, query));
      } catch (e) {
        return errText(e, AQL_QUERY_SYNTAX_HINT);
      }
    }
  );

  server.registerTool(
    "update_node",
    {
      title: "Update Single ECUC Container",
      description:
        "Structured, schema-constrained atomic batch update for parameters and references on a single container (supports hex->dec normalization, multi-valued param/ref mode='replace'|'add'|'remove', policy checks, uniqueness enforcement, and single undo point). Prefer this for quick single-node edits; use exec_aql for creating, cloning, renaming, deleting, or multi-container workflows.",
      inputSchema: {
        uid: z.string().describe("Target container uid or ARPath."),
        params: z
          .record(paramUpdateSpecSchema)
          .optional()
          .describe("Map of paramName -> string, string[], null (clear), or {mode: 'replace'|'add'|'remove', values}."),
        refs: z
          .record(refUpdateSpecSchema)
          .optional()
          .describe("Map of refName -> target uid/path, string[], null (clear), or {mode: 'replace'|'add'|'remove', targets}."),
        targetFile: z.string().optional().describe("Optional explicit target ARXML file path for split-container routing."),
        placementMode: z
          .enum(["auto", "allow_split", "strict_existing_parent"])
          .optional()
          .describe("Split-file placement policy."),
        allowProtectedFile: z.boolean().default(false).describe("Allow writing to protected/generated files (*_Prot_*/*_gen_*)."),
        ignorePolicy: z.boolean().default(false).describe("Override project edits policy restrictions."),
        includeSnapshot: z
          .boolean()
          .default(true)
          .describe("Include updated local A11y-tree snapshot in the response (set false during parallel/batch edits to save tokens)."),
      },
      annotations: MUTATE_IDEMPOTENT_ANNOTATIONS,
    },
    async ({ uid, params, refs, targetFile, placementMode, allowProtectedFile, ignorePolicy, includeSnapshot }) => {
      try {
        return okJson(
          formatMutationResult(
            store.updateNode(uid, { params, refs, targetFile, placementMode, allowProtectedFile, ignorePolicy }),
            includeSnapshot
          )
        );
      } catch (e) {
        return errText(e);
      }
    }
  );

  server.registerTool(
    "exec_aql",
    {
      title: "Execute Atomic AQL DML Script",
      description: `Unified atomic transactional DML engine for creating, cloning, renaming/moving, deleting, and multi-container updates with $var bindings, NEXT_FREE(Def, Field), split-file routing, and automatic rollback on any error. Set dryRun=true to preview writePlans, materialized split ancestors, diff, and diagnostics without mutating draft state. ${AQL_SCRIPT_SYNTAX_HINT}`,
      inputSchema: {
        script: z
          .string()
          .describe(
            "Semicolon-separated AQL DML statements, e.g. \"$dsp = FIND DcmDsp; $did = CREATE DcmDspDid DcmDspDid_F18D UNDER $dsp WITH DEFAULTS SET DcmDspDidIdentifier = NEXT_FREE(DcmDspDid, DcmDspDidIdentifier), DcmDspDidInfoRef -> n412;\""
          ),
        dryRun: z
          .boolean()
          .default(false)
          .describe("If true, execute, compute writePlans/diff/diagnostics, then roll back draft state cleanly."),
      },
      annotations: MUTATE_ANNOTATIONS,
    },
    async ({ script, dryRun }) => {
      try {
        return okJson(await executeAqlScript(store, script, dryRun));
      } catch (e) {
        return errText(e, AQL_SCRIPT_SYNTAX_HINT);
      }
    }
  );

  // -------------------------------------------------------------------------
  // 4. Validation & Transaction Control Tools
  // -------------------------------------------------------------------------

  server.registerTool(
    "validate",
    {
      title: "Validate ECUC Configuration",
      description:
        "Run schema multiplicity/type/ref checks, project edits policy checks, SQL-style uniqueness checks, AQL business rules, and cross-module consistency rules on modified nodes, a specific module/subtree, or the whole project.",
      inputSchema: {
        scope: z.enum(["changed", "module", "all"]).default("changed").describe("Validation scope."),
        moduleOrNode: z.string().optional().describe("Required when scope='module': module name, uid, or ARPath."),
        runExternal: z.boolean().default(false).describe("Also invoke company external validator if configured."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ scope, moduleOrNode, runExternal }) => {
      try {
        return okJson(await store.validate(scope, moduleOrNode, runExternal));
      } catch (e) {
        return errText(e);
      }
    }
  );

  server.registerTool(
    "commit_or_rollback",
    {
      title: "Manage Draft Transaction",
      description:
        "Inspect pending draft diff & blast-radius impact report ('diff'), preview format-preserving ARXML patches ('preview_arxml'), undo the last operation ('undo'), discard all draft changes ('rollback'), reload fresh JSON from disk ('reload'), re-run ARXML->JSON parser & reload tree ('reparse'), or validate & persist changes via backend ('commit').",
      inputSchema: {
        action: z.enum(["diff", "preview_arxml", "undo", "rollback", "commit", "reload", "reparse"]).describe("Transaction action."),
        allowErrors: z
          .boolean()
          .default(false)
          .describe("Only for action='commit': force commit even if validation reports errors."),
        discardDraft: z
          .boolean()
          .default(false)
          .describe("Only for action='reparse': discard pending uncommitted draft edits before reparsing."),
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    async ({ action, allowErrors, discardDraft }) => {
      try {
        if (action === "diff") return okJson(store.formatDiff());
        if (action === "preview_arxml") return okJson(await store.previewArxmlPatch());
        if (action === "undo") return okJson(store.undo());
        if (action === "rollback") return okJson(store.rollback());
        if (action === "reload") return okJson(await store.reload(true));
        if (action === "reparse") return okJson(await store.reparseAndReload(discardDraft));
        return okJson(await store.commit(allowErrors));
      } catch (e) {
        return errText(e);
      }
    }
  );

  // Optional Cross-Variant Diff & AQL Migration Tool (registered only when `--ref-project` is mounted)
  if (store.hasReferenceProject) {
    server.registerTool(
      "compare_or_migrate_variant",
      {
        title: "Compare Variant or Export Migration AQL",
        description: `Compare the active project against mounted reference variant '${store.referenceProjectName ?? "reference"}' (action='diff'), or export a functional slice from the reference variant as an executable exec_aql migration script (action='export_aql').`,
        inputSchema: {
          action: z.enum(["diff", "export_aql"]).describe("'diff' compares variants; 'export_aql' exports a slice as AQL."),
          module: z.string().optional().describe("Only for action='diff': optional module short name filter (e.g. 'Dcm')."),
          limit: z.number().int().min(1).max(200).default(50).describe("Only for action='diff': max items per diff bucket."),
          refNode: z
            .string()
            .optional()
            .describe("Only for action='export_aql': ARPath or uid of the container in the reference project to export."),
          includeCompanions: z
            .boolean()
            .default(true)
            .describe("Only for action='export_aql': also include 1-hop same-module companion targets missing in active project."),
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async ({ action, module, limit, refNode, includeCompanions }) => {
        try {
          if (action === "diff") {
            return okJson(store.diffWithReference(module, limit));
          }
          if (!refNode) {
            throw new Error("Parameter 'refNode' (ARPath or uid in reference project) is required when action='export_aql'.");
          }
          return okJson(store.exportMigrationAql(refNode, includeCompanions));
        } catch (e) {
          return errText(e);
        }
      }
    );
  }

  // Register standardized AUTOSAR engineering MCP Prompts
  registerAutosarPrompts(server);

  // -------------------------------------------------------------------------
  // MCP Resources (Project Summary & Governance)
  // -------------------------------------------------------------------------

  server.registerResource(
    "project-summary",
    "autosar://project/summary",
    {
      title: "AUTOSAR ECUC Project Summary",
      description: "Live revision, snapshot version, pending ops, and governance policy summary.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            {
              projectName: store.backend.projectName,
              revision: store.revision,
              readOnly: store.backend.readOnly,
              slimMode: slim,
              diskOutOfSync: store.diskOutOfSync,
              snapshotVersion: store.currentVersion,
              pendingOps: store.pendingOpCount,
              moduleCount: store.listModules().length,
              kgLoaded: store.kg.loaded,
              cFilesIndexed: store.codeIndex.indexedFilesCount,
              cSymbolsIndexed: store.codeIndex.symbolCount,
              arxmlPatchEnabled: Boolean(store.arxmlPatchRoot),
              referenceProject: store.referenceProjectName ?? null,
              editsPolicyNodes: store.editsPolicy.nodes.size,
              editsPolicyEdges: store.editsPolicy.edges.length,
              activeRules: (store.rulesConfig.rules ?? [])
                .filter((r) => r.enabled !== false)
                .map((r) => ({ id: r.id, name: r.name })),
            },
            null,
            2
          ),
        },
      ],
    })
  );

  return server;
}
