#!/usr/bin/env node
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { JsonFileBackend } from "./backend/jsonFileBackend.js";
import type { RulesConfig } from "./backend/types.js";
import { ChkRuleIndex } from "./core/chkIndex.js";
import { CSourceSymbolIndex } from "./core/codeIndex.js";
import { EditsPolicy, loadProjectManifest } from "./core/edits.js";
import { EcucIndex } from "./core/index.js";
import { ProjectKnowledgeGraph } from "./core/kg.js";
import { loadRulePacks } from "./core/rulePacks.js";
import { EcucWorkspaceStore } from "./core/store.js";
import { extractSymbolicNameConstraintsFromConfrules } from "./core/uniqueness.js";
import { createAutosarMcpServer } from "./server.js";

interface CliConfigFile {
  projectName?: string;
  schemaPath: string;
  instancesPath: string;
  outputPath?: string;
  rulesPath?: string;
  editPaths?: string[];
  readOnly?: boolean;
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function printHelp(): void {
  console.error(`@company/autosar-mcp — AUTOSAR ECUC MCP Server (stdio)

Usage:
  autosar-mcp --project <project.json> [options]
  autosar-mcp --schema <schema.json> --instances <instances.json> [options]
  autosar-mcp --config <.autosar-mcp.json>

Options:
  --project <file>    Path to ecuc-project v1 manifest (project.json, auto-loads schema/instances/edits)
  --config <file>     Path to custom JSON config file
  --schema <file>     Path to ECUC schema JSON
  --instances <file>  Path to ECUC instances JSON
  --edits <file>      Path to ecuc-edits v1 JSON policy file (comma-separated for multiple layers)
  --project-root <dir>     AUTOSAR project root for confrules SYMBOLIC-NAME-VALUE, .chk/.ext & .c/.h symbol indexing
  --kg <kg.json>           Path to mined project knowledge graph (auto-loaded if adjacent to --project)
  --patch-arxml            Enable built-in format-preserving incremental ARXML patching on commit (targets --project-root)
  --arxml-out-root <dir>   Target directory for format-preserving ARXML patching (overrides --project-root)
  --ref-project <file>     Mount a read-only reference project.json for cross-variant diff & AQL slice migration
  --no-code-index          Skip indexing .c/.h C callback symbols under --project-root
  --rule-packs <f1,f2>     Comma-separated layered rule pack JSON files
  --parse-cmd <cmd>        Shell command to re-run ARXML -> JSON parser on 'reparse' / post-commit
  --writeback-cmd <cmd>    Shell command executed on 'commit' to write JSON/ops back to ARXML
  --reparse-after-commit   Automatically run --parse-cmd and reload tree after commit
  --watch                  Watch instances/schema JSON for external changes and auto-reload when clean
  --output <file>          Optional separate output path for commit (avoids overwriting input)
  --rules <file>      Path to cross-module rules JSON
  --name <string>     Project display name
  --slim              Expose only the 8 core tools (lower tool-schema token overhead)
  --readonly          Disallow commit writes
  --help              Show this help
`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    process.exit(0);
  }

  let cfg: Partial<CliConfigFile> = {};
  let editPaths: string[] = [];

  if (typeof args.project === "string") {
    const loaded = await loadProjectManifest(args.project);
    cfg.projectName = loaded.manifest.name;
    cfg.schemaPath = loaded.schemaPath;
    cfg.instancesPath = loaded.instancesPath;
    editPaths = loaded.editPaths;
  } else if (typeof args.config === "string") {
    const configPath = path.resolve(args.config);
    const raw = await fs.readFile(configPath, "utf8");
    cfg = JSON.parse(raw) as CliConfigFile;
    const baseDir = path.dirname(configPath);
    if (cfg.schemaPath) cfg.schemaPath = path.resolve(baseDir, cfg.schemaPath);
    if (cfg.instancesPath) cfg.instancesPath = path.resolve(baseDir, cfg.instancesPath);
    if (cfg.outputPath) cfg.outputPath = path.resolve(baseDir, cfg.outputPath);
    if (cfg.rulesPath) cfg.rulesPath = path.resolve(baseDir, cfg.rulesPath);
    if (cfg.editPaths) editPaths = cfg.editPaths.map((p) => path.resolve(baseDir, p));
  }

  if (typeof args.edits === "string") {
    editPaths = args.edits.split(",").map((p) => path.resolve(p.trim()));
  }

  const schemaPath = (args.schema as string | undefined) ?? cfg.schemaPath ?? process.env.AUTOSAR_SCHEMA_PATH;
  const instancesPath =
    (args.instances as string | undefined) ?? cfg.instancesPath ?? process.env.AUTOSAR_INSTANCES_PATH;

  if (!schemaPath || !instancesPath) {
    console.error("Error: --project, --config, or (--schema and --instances) are required.\n");
    printHelp();
    process.exit(1);
  }

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const defaultRulesPath = path.resolve(__dirname, "../rules/default-rules.json");
  const rulePackList: string[] = [];
  if (typeof args["rule-packs"] === "string") {
    rulePackList.push(...args["rule-packs"].split(",").map((p) => path.resolve(p.trim())));
  } else {
    const singleRules = (args.rules as string | undefined) ?? cfg.rulesPath ?? defaultRulesPath;
    rulePackList.push(singleRules);
  }

  let rulesConfig: RulesConfig = { version: 1, junctionDefs: ["Pdu", "EcucPdu"], hubThreshold: 12, rules: [] };
  try {
    rulesConfig = await loadRulePacks(rulePackList);
  } catch {
    console.error(`[autosar-mcp] Rule pack(s) not found (${rulePackList.join(", ")}), using empty rule set.`);
  }

  const editsPolicy = await EditsPolicy.loadFiles(editPaths);
  const projectSrcRoot =
    (args["confrules-root"] as string | undefined) ?? (args["project-root"] as string | undefined);
  const resolvedSrcRoot = projectSrcRoot ? path.resolve(projectSrcRoot) : undefined;
  const extractedUnique = resolvedSrcRoot ? extractSymbolicNameConstraintsFromConfrules(resolvedSrcRoot) : [];
  const chkIndex = resolvedSrcRoot ? ChkRuleIndex.buildFromRoot(resolvedSrcRoot) : ChkRuleIndex.empty();
  const codeIndex =
    resolvedSrcRoot && !args["no-code-index"]
      ? CSourceSymbolIndex.buildFromRoot(resolvedSrcRoot)
      : CSourceSymbolIndex.empty();

  // Load mined project knowledge graph (explicit --kg or adjacent kg.json next to --project)
  let kg = ProjectKnowledgeGraph.empty();
  if (typeof args.kg === "string") {
    kg = await ProjectKnowledgeGraph.loadFile(args.kg);
  } else if (typeof args.project === "string") {
    kg = await ProjectKnowledgeGraph.tryLoadAdjacent(args.project);
  }

  // Optional built-in format-preserving incremental ARXML patcher target
  const arxmlPatchRoot =
    typeof args["arxml-out-root"] === "string"
      ? path.resolve(args["arxml-out-root"])
      : args["patch-arxml"] && resolvedSrcRoot
        ? resolvedSrcRoot
        : undefined;

  // Optional mounted reference variant (--ref-project) for cross-variant diff & AQL migration
  let refIndex: EcucIndex | undefined;
  let refProjectName: string | undefined;
  if (typeof args["ref-project"] === "string") {
    const refLoaded = await loadProjectManifest(args["ref-project"]);
    const refBackend = new JsonFileBackend({
      projectName: refLoaded.manifest.name,
      schemaPath: refLoaded.schemaPath,
      instancesPath: refLoaded.instancesPath,
      readOnly: true,
    });
    const refData = await refBackend.load();
    refIndex = new EcucIndex(refData.schema, refData.instances);
    refProjectName = refLoaded.manifest.name;
  }

  const backend = new JsonFileBackend({
    projectName: (args.name as string | undefined) ?? cfg.projectName,
    schemaPath,
    instancesPath,
    outputPath: (args.output as string | undefined) ?? cfg.outputPath,
    writebackCmd: args["writeback-cmd"] as string | undefined,
    parseCmd: args["parse-cmd"] as string | undefined,
    reparseAfterSave: Boolean(args["reparse-after-commit"]),
    readOnly: Boolean(args.readonly ?? cfg.readOnly),
  });

  const store = new EcucWorkspaceStore(backend, rulesConfig, editsPolicy, extractedUnique, chkIndex, {
    kg,
    codeIndex,
    arxmlPatchRoot,
    refIndex,
    refProjectName,
  });
  await store.init();

  if (args.watch) {
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    for (const wp of backend.watchPaths) {
      try {
        fsSync.watch(wp, () => {
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(async () => {
            try {
              const status = await store.handleExternalDiskChange();
              if (status === "reloaded") {
                console.error(`[autosar-mcp] External change detected -> auto-reloaded tree (rev=${store.revision}, v${store.currentVersion})`);
              } else if (status === "marked_stale") {
                console.error(`[autosar-mcp] External change detected while draft has pending ops -> marked stale`);
              }
            } catch (err) {
              console.error("[autosar-mcp] Watch reload error:", err);
            }
          }, 300);
        });
      } catch {
        // Ignore non-watchable paths
      }
    }
  }

  const slim = Boolean(args.slim);
  console.error(
    `[autosar-mcp] Loaded '${backend.projectName}' (rev=${store.revision}, modules=${store.listModules().length}, uniqueKeys=${store.uniqueness.allConstraints.length}, aqlRules=${rulesConfig.aqlRules?.length ?? 0}, chkRules=${chkIndex.rules.length}, slim=${slim})`
  );

  const server = createAutosarMcpServer(store, { slim });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("[autosar-mcp] Fatal startup error:", err);
  process.exit(1);
});
