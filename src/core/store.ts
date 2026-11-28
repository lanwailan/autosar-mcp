import type {
  ContainerRecord,
  Diagnostic,
  EcucInstances,
  EcucSchema,
  FilePlacementMode,
  ProjectBackend,
  RulesConfig,
  SaveResult,
  SemanticOp,
  UniqueConstraint,
  WritePlan,
} from "../backend/types.js";
import {
  applyOpsToArxmlWorkspace,
  type PatchedArxmlFile,
} from "./arxmlPatcher.js";
import {
  resolveContainerXmlMeta,
  resolveParamXmlMeta,
  resolveRefXmlMeta,
} from "./arxmlSpec.js";
import { ChkRuleIndex } from "./chkIndex.js";
import { CSourceSymbolIndex } from "./codeIndex.js";
import { EditsPolicy } from "./edits.js";
import { FileRouter } from "./fileRouter.js";
import { getReferences, traceChain, type ReferenceView, type TraceChainResult } from "./graph.js";
import { computeBlastRadius, type BlastRadiusReport } from "./impact.js";
import { EcucIndex, shortNameOf } from "./index.js";
import { ProjectKnowledgeGraph } from "./kg.js";
import { diffVariants, exportSliceAsAqlMigration, type MigrationScriptResult, type VariantDiffResult } from "./migrate.js";
import { renderTreeSnapshot, type SnapshotOptions } from "./snapshot.js";
import { UniquenessEngine } from "./uniqueness.js";
import { executeAqlQuery } from "../dsl/query.js";
import {
  formatParamDisplay,
  isValidRefDestination,
  normalizeParamValue,
  parseNumeric,
  validateParamValue,
  validateScope,
} from "./validator.js";

function deepClone<T>(obj: T): T {
  return structuredClone(obj);
}

interface UndoEntry {
  instances: EcucInstances;
  modifiedPaths: Set<string>;
  op: SemanticOp;
}

export interface SearchQuery {
  query?: string;
  module?: string;
  defType?: string;
  paramName?: string;
  paramValue?: string;
  onlyModified?: boolean;
  hasBrokenRefs?: boolean;
  limit?: number;
}

export interface SearchHit {
  uid: string;
  path: string;
  name: string;
  defName: string;
  module: string;
  matchedOn: string[];
  modified: boolean;
}

export interface FilePlacementOptions {
  targetFile?: string;
  placementMode?: FilePlacementMode;
  allowProtectedFile?: boolean;
}

export interface CreateContainerChildInput {
  defName: string;
  shortName: string;
  params?: Record<string, string | string[]>;
  refs?: Record<string, string | string[]>;
  children?: CreateContainerChildInput[];
  fillDefaults?: boolean;
  targetFile?: string;
}

export interface CreateContainerInput extends CreateContainerChildInput {
  parentUidOrPath: string;
  placementMode?: FilePlacementMode;
  allowProtectedFile?: boolean;
  ignorePolicy?: boolean;
}

export type ParamUpdateSpec =
  | string
  | string[]
  | null
  | { mode: "replace" | "add" | "remove"; values: string | string[] };

export type RefUpdateSpec =
  | string
  | string[]
  | null
  | { mode: "replace" | "add" | "remove"; targets: string | string[] };

export interface UpdateNodeInput {
  params?: Record<string, ParamUpdateSpec>;
  refs?: Record<string, RefUpdateSpec>;
  targetFile?: string;
  placementMode?: FilePlacementMode;
  allowProtectedFile?: boolean;
  ignorePolicy?: boolean;
}

export interface CloneSubgraphOptions {
  newShortName: string;
  targetParentUidOrPath?: string;
  nameReplacements?: Record<string, string>;
  paramOverrides?: Record<string, string>;
  refReplacements?: Record<string, string>;
  alsoCloneUids?: string[];
  targetFile?: string;
  placementMode?: FilePlacementMode;
  allowProtectedFile?: boolean;
}

export interface TransactionCheckpoint {
  draftInstances: EcucInstances;
  modifiedPaths: Set<string>;
  opLog: SemanticOp[];
  undoStackLength: number;
  snapshotVersion: number;
}

export interface MissingRequiredItem {
  kind: "param" | "ref" | "container" | "choice";
  name: string;
  def: string;
  lower: number;
  current: number;
  default?: string;
  paramType?: string;
  literals?: string[];
  dest?: string[];
  hint?: string;
}

function valuesMatchWithHexEquiv(actual: string | null, expectedRaw: string): boolean {
  if (actual === null) return false;
  const actLower = actual.toLowerCase();
  const expLower = expectedRaw.trim().toLowerCase();
  if (actLower === expLower || actLower.includes(expLower)) return true;
  const actNum = parseNumeric(actual);
  const expNum = parseNumeric(expectedRaw);
  if (actNum !== null && expNum !== null && actNum === expNum) return true;
  return false;
}

/**
 * Central transactional workspace store holding base state, draft state,
 * live indices, edits governance policy, snapshot version, undo stack, and validation.
 */
export class EcucWorkspaceStore {
  private schema!: EcucSchema;
  private baseInstances!: EcucInstances;
  private draftInstances!: EcucInstances;
  private baseRevision = "";
  private index!: EcucIndex;

  private snapshotVersion = 1;
  private modifiedPaths = new Set<string>();
  private opLog: SemanticOp[] = [];
  private undoStack: UndoEntry[] = [];
  private _diskOutOfSync = false;
  public readonly fileRouter: FileRouter;
  public readonly uniqueness: UniquenessEngine;
  public readonly chkIndex: ChkRuleIndex;
  public readonly kg: ProjectKnowledgeGraph;
  public readonly codeIndex: CSourceSymbolIndex;
  public readonly arxmlPatchRoot?: string;
  private refIndex?: EcucIndex;
  private refProjectName?: string;

  constructor(
    public readonly backend: ProjectBackend,
    public readonly rulesConfig: RulesConfig,
    public readonly editsPolicy: EditsPolicy = EditsPolicy.empty(),
    extraUniqueConstraints: UniqueConstraint[] = [],
    chkIndex: ChkRuleIndex = ChkRuleIndex.empty(),
    extras: {
      kg?: ProjectKnowledgeGraph;
      codeIndex?: CSourceSymbolIndex;
      arxmlPatchRoot?: string;
      refIndex?: EcucIndex;
      refProjectName?: string;
    } = {}
  ) {
    this.fileRouter = new FileRouter(rulesConfig);
    this.uniqueness = new UniquenessEngine(rulesConfig, extraUniqueConstraints);
    this.chkIndex = chkIndex;
    this.kg = extras.kg ?? ProjectKnowledgeGraph.empty();
    this.codeIndex = extras.codeIndex ?? CSourceSymbolIndex.empty();
    this.arxmlPatchRoot = extras.arxmlPatchRoot;
    this.refIndex = extras.refIndex;
    this.refProjectName = extras.refProjectName;
  }

  get hasReferenceProject(): boolean {
    return Boolean(this.refIndex);
  }

  get referenceProjectName(): string | undefined {
    return this.refProjectName;
  }

  setReferenceProject(refIndex: EcucIndex, projectName: string): void {
    this.refIndex = refIndex;
    this.refProjectName = projectName;
  }

  diffWithReference(moduleFilter?: string, limit = 50): VariantDiffResult {
    if (!this.refIndex) {
      throw new Error("No reference project mounted. Start autosar-mcp with `--ref-project <other/project.json>`.");
    }
    return diffVariants(this.refIndex, this.index, moduleFilter, limit);
  }

  exportMigrationAql(refNodePathOrUid: string, includeCompanions = true): MigrationScriptResult {
    if (!this.refIndex) {
      throw new Error("No reference project mounted. Start autosar-mcp with `--ref-project <other/project.json>`.");
    }
    return exportSliceAsAqlMigration(this.refIndex, this.index, refNodePathOrUid, includeCompanions);
  }

  async previewArxmlPatch(): Promise<{
    arxmlPatchRoot: string;
    files: Array<Omit<PatchedArxmlFile, "patchedContent"> & { previewLines: number }>;
  }> {
    if (!this.arxmlPatchRoot) {
      throw new Error("ARXML format-preserving patcher not enabled. Start with `--patch-arxml --project-root <dir>` or `--arxml-out-root <dir>`.");
    }
    const patched = await applyOpsToArxmlWorkspace(this.arxmlPatchRoot, this.index, this.opLog, true);
    return {
      arxmlPatchRoot: this.arxmlPatchRoot,
      files: patched.map(({ patchedContent, ...meta }) => ({
        ...meta,
        previewLines: patchedContent.split(/\r?\n/).length,
      })),
    };
  }

  get diskOutOfSync(): boolean {
    return this._diskOutOfSync;
  }

  /**
   * Reload schema + instances from backend while optionally preserving stable session `uid`s
   * for unchanged ARPaths and reporting structural delta.
   */
  async reload(preserveUids = true): Promise<{
    reloaded: boolean;
    oldRevision: string;
    newRevision: string;
    snapshotVersion: number;
    delta: { containers: number; params: number; refs: number };
  }> {
    const oldRev = this.baseRevision;
    const prevContainers = this.index ? this.index.containers.size : 0;
    const prevParams = this.draftInstances ? this.draftInstances.params.length : 0;
    const prevRefs = this.draftInstances ? this.draftInstances.refs.length : 0;
    const prevUids = preserveUids && this.index ? this.index.exportUidMap() : undefined;

    const loaded = await this.backend.load();
    this.schema = loaded.schema;
    this.baseInstances = deepClone(loaded.instances);
    this.draftInstances = deepClone(loaded.instances);
    this.baseRevision = loaded.revision;
    this.modifiedPaths.clear();
    this.opLog = [];
    this.undoStack = [];
    this._diskOutOfSync = false;
    this.index = new EcucIndex(this.schema, this.draftInstances, prevUids);
    this.snapshotVersion++;

    return {
      reloaded: true,
      oldRevision: oldRev,
      newRevision: this.baseRevision,
      snapshotVersion: this.snapshotVersion,
      delta: {
        containers: this.index.containers.size - prevContainers,
        params: this.draftInstances.params.length - prevParams,
        refs: this.draftInstances.refs.length - prevRefs,
      },
    };
  }

  /**
   * Re-runs the configured ARXML -> JSON parser (`backend.reparse()`) and reloads the in-memory tree
   * while preserving existing `uid`s. Refuses if uncommitted draft ops exist unless `discardDraft=true`.
   */
  async reparseAndReload(discardDraft = false): Promise<{
    reparsed: boolean;
    command: string;
    durationMs: number;
    parseOutput: string;
    oldRevision: string;
    newRevision: string;
    snapshotVersion: number;
    delta: { containers: number; params: number; refs: number };
  }> {
    if (!this.backend.reparse) {
      throw new Error("Current backend does not implement reparse().");
    }
    if (this.opLog.length > 0 && !discardDraft) {
      throw new Error(
        `Refusing to reparse with ${this.opLog.length} uncommitted draft op(s). Commit, rollback, or pass discardDraft=true.`
      );
    }
    const parseRes = await this.backend.reparse();
    const reloadRes = await this.reload(true);
    return {
      reparsed: true,
      command: parseRes.command,
      durationMs: parseRes.durationMs,
      parseOutput: parseRes.output,
      oldRevision: reloadRes.oldRevision,
      newRevision: reloadRes.newRevision,
      snapshotVersion: reloadRes.snapshotVersion,
      delta: reloadRes.delta,
    };
  }

  /**
   * Called by file watcher (or manually) when an external change is detected on disk.
   * - If no pending draft edits exist: auto-reloads tree seamlessly.
   * - If pending draft edits exist: preserves draft untouched and marks `diskOutOfSync = true`.
   */
  async handleExternalDiskChange(): Promise<"reloaded" | "marked_stale" | "unchanged"> {
    if (!this.backend.getDiskRevision) return "unchanged";
    const diskRev = await this.backend.getDiskRevision();
    if (!diskRev || diskRev === this.baseRevision) return "unchanged";
    if (this.opLog.length === 0) {
      await this.reload(true);
      return "reloaded";
    }
    this._diskOutOfSync = true;
    return "marked_stale";
  }

  /**
   * Enforce L1 sibling SHORT-NAME uniqueness (case-insensitive & stripping `#Def` disambiguation suffixes).
   */
  private assertUniqueSiblingName(parentPath: string, shortName: string, excludePath?: string): void {
    const wantedLower = shortName.toLowerCase();
    for (const siblingPath of this.index.childrenByParent.get(parentPath) ?? []) {
      if (excludePath && siblingPath === excludePath) continue;
      const sibRec = this.index.containers.get(siblingPath);
      if (!sibRec) continue;
      const baseName = sibRec.name.split("#")[0];
      if (baseName.toLowerCase() === wantedLower) {
        throw new Error(
          `UNIQUE SHORT-NAME conflict: '${shortName}' collides (case-insensitive) with existing sibling '${sibRec.name}' (uid=${this.index.getUid(siblingPath)}, def=${shortNameOf(sibRec.def)}) under '${shortNameOf(parentPath)}'.`
        );
      }
    }
  }

  /**
   * Enforce L2 SQL-style PRIMARY KEY / UNIQUE & cross-container SHORT-NAME constraints immediately after a mutation.
   * When `touchedFields` is provided (e.g. during single-field updates), only checks constraints involving
   * modified fields so pre-existing baseline conflicts on unrelated fields don't block unrelated edits
   * (while `validate()` still reports every conflict in full).
   */
  private enforceUniqueOrRollback(pathsToCheck: string[], touchedFields?: Set<string>): void {
    for (const p of pathsToCheck) {
      const conflicts = this.uniqueness
        .checkContainerUniqueness(this.index, p)
        .filter((c) => {
          if ((c.constraint.severity ?? "error") !== "error") return false;
          if (!touchedFields) return true;
          return c.constraint.fields.some((f) => touchedFields.has(f));
        });
      if (conflicts.length > 0) {
        const c = conflicts[0];
        this.undo();
        throw new Error(
          `UNIQUE constraint failed [${c.constraint.id}] (${c.constraint.source ?? "rule"}): (${c.keyDisplay}) duplicates existing container '${c.conflictingName}' (uid=${c.conflictingUid}).${c.nextFreeSuggestion ? ` Suggested next free value: ${c.nextFreeSuggestion}.` : ""}`
        );
      }
      if (!touchedFields || touchedFields.has("shortName")) {
        const crossErrors = this.uniqueness
          .checkCrossDefNameUniqueness(this.index, p)
          .filter((d) => d.severity === "error");
        if (crossErrors.length > 0) {
          this.undo();
          throw new Error(crossErrors[0].message);
        }
      }
    }
  }

  suggestNextFreeId(defName: string, fieldName: string, scopeNodeUidOrPath?: string): string {
    const scopePath = scopeNodeUidOrPath ? this.index.resolvePath(scopeNodeUidOrPath) : undefined;
    const suggestion = this.uniqueness.suggestNextFreeNumeric(this.index, defName, fieldName, scopePath);
    if (!suggestion) return "0";
    // Strip display hex hint "61941 (0xF1F5)" -> "61941"
    return suggestion.split(" ")[0];
  }

  /** Capture full draft state so a multi-statement AQL script can run atomically (or dry-run). */
  beginCheckpoint(): TransactionCheckpoint {
    return {
      draftInstances: deepClone(this.draftInstances),
      modifiedPaths: new Set(this.modifiedPaths),
      opLog: deepClone(this.opLog),
      undoStackLength: this.undoStack.length,
      snapshotVersion: this.snapshotVersion,
    };
  }

  /** Restore a previous transaction checkpoint on script error or dry-run. */
  restoreCheckpoint(cp: TransactionCheckpoint): void {
    this.draftInstances = cp.draftInstances;
    this.modifiedPaths = cp.modifiedPaths;
    this.opLog = cp.opLog;
    this.undoStack.length = cp.undoStackLength;
    this.rebuildIndex();
    this.snapshotVersion = cp.snapshotVersion;
  }

  /** Ensure materialized ancestor containers record `targetFile` in `occurrences` for consistent split-container tracking. */
  private applyMaterializedAncestors(writePlan: WritePlan): void {
    for (const anc of writePlan.ancestorsToMaterialize) {
      const rec = this.draftInstances.containers[anc.path];
      if (!rec) continue;
      const files = this.fileRouter.getContainerFiles(rec);
      if (!files.includes(writePlan.targetFile)) {
        files.push(writePlan.targetFile);
        if (!rec.file) rec.file = writePlan.targetFile;
        rec.occurrences = files;
        this.modifiedPaths.add(anc.path);
      }
    }
  }

  listFileLayout(moduleFilter?: string) {
    return this.fileRouter.summarizeFileLayout(this.index, moduleFilter);
  }

  explainPlacement(args: {
    parentUidOrPath: string;
    defName: string;
    targetFile?: string;
    placementMode?: FilePlacementMode;
    allowProtectedFile?: boolean;
    referencedTargets?: string[];
  }): WritePlan {
    const parentPath = this.resolveOrThrow(args.parentUidOrPath);
    const parentRec = this.index.containers.get(parentPath)!;
    const resolved = this.index.resolveMemberDef(parentRec.def, args.defName, ["container", "choice"]);
    if (!resolved) {
      throw new Error(`Child container def '${args.defName}' not allowed under '${shortNameOf(parentRec.def)}'.`);
    }
    const refPaths = (args.referencedTargets ?? []).map((t) => this.index.resolvePath(t) ?? t);
    return this.fileRouter.planCreatePlacement(this.index, {
      parentPath,
      childDefId: resolved.id,
      explicitFile: args.targetFile,
      placementMode: args.placementMode,
      allowProtectedFile: args.allowProtectedFile,
      referencedTargets: refPaths,
    });
  }

  async init(): Promise<void> {
    const loaded = await this.backend.load();
    this.schema = loaded.schema;
    this.baseInstances = deepClone(loaded.instances);
    this.draftInstances = deepClone(loaded.instances);
    this.baseRevision = loaded.revision;
    this.modifiedPaths.clear();
    this.opLog = [];
    this.undoStack = [];
    this.snapshotVersion = 1;
    this.index = new EcucIndex(this.schema, this.draftInstances);
  }

  get currentIndex(): EcucIndex {
    return this.index;
  }

  get currentVersion(): number {
    return this.snapshotVersion;
  }

  get revision(): string {
    return this.baseRevision;
  }

  get pendingOpCount(): number {
    return this.opLog.length;
  }

  get dirtyPaths(): Set<string> {
    return new Set(this.modifiedPaths);
  }

  private rebuildIndex(pathRemap?: Map<string, string>): void {
    const prevUids = this.index.exportUidMap();
    const schemaCache = this.index.exportSchemaCache();
    if (pathRemap) {
      for (const [oldPath, newPath] of pathRemap.entries()) {
        const existingUid = prevUids.get(oldPath);
        if (existingUid) {
          prevUids.delete(oldPath);
          prevUids.set(newPath, existingUid);
        }
      }
    }
    this.index = new EcucIndex(this.schema, this.draftInstances, prevUids, schemaCache);
    this.snapshotVersion++;
  }

  private pushUndo(op: SemanticOp): void {
    this.undoStack.push({
      instances: deepClone(this.draftInstances),
      modifiedPaths: new Set(this.modifiedPaths),
      op,
    });
    if (this.undoStack.length > 50) {
      this.undoStack.shift();
    }
  }

  private resolveOrThrow(uidOrPath: string): string {
    const resolved = this.index.resolvePath(uidOrPath);
    if (!resolved) {
      throw new Error(
        `Node '${uidOrPath}' not found (current snapshot: v${this.snapshotVersion}). It may have been deleted, renamed, or reloaded; call get_tree_snapshot or query_aql to obtain fresh uids.`
      );
    }
    return resolved;
  }

  private computeMissingRequired(arPath: string): MissingRequiredItem[] {
    const rec = this.index.containers.get(arPath);
    if (!rec) return [];
    const childDefs = this.index.getChildDefs(rec.def);
    const params = this.index.paramsByOwner.get(arPath) ?? [];
    const refs = this.index.refsOut.get(arPath) ?? [];
    const kids = this.index.childrenByParent.get(arPath) ?? [];

    const missing: MissingRequiredItem[] = [];
    for (const { id: cDefId, def: cDef } of childDefs) {
      if (cDef.lower < 1) continue;

      let count = 0;
      let hint: string | undefined;
      if (cDef.kind === "param") {
        const pol = this.editsPolicy.getParamPolicy(rec.def, cDefId);
        if (pol && (!pol.enabled || pol.external)) continue;
        hint = pol?.hint;
        count = params.filter((p) => p.def === cDefId).length;
      } else if (cDef.kind === "ref") {
        const pol = this.editsPolicy.getRefPolicy(rec.def, cDefId);
        if (pol && (!pol.enabled || pol.external)) continue;
        hint = pol?.hint;
        count = refs.filter((r) => r.def === cDefId).length;
      } else if (cDef.kind === "container") {
        if (!this.editsPolicy.isContainerEnabled(cDefId)) continue;
        hint = this.editsPolicy.getNodePolicy(cDefId)?.prompt;
        count = kids.filter((kp) => this.index.containers.get(kp)?.def === cDefId).length;
      } else if (cDef.kind === "choice") {
        if (!this.editsPolicy.isContainerEnabled(cDefId)) continue;
        const alts = this.index.defChildren.get(cDefId) ?? [];
        count = kids.filter((kp) => {
          const d = this.index.containers.get(kp)?.def;
          return d ? d === cDefId || alts.includes(d) : false;
        }).length;
      }

      if (count < cDef.lower) {
        missing.push({
          kind: cDef.kind as MissingRequiredItem["kind"],
          name: cDef.name,
          def: cDefId,
          lower: cDef.lower,
          current: count,
          default: cDef.default,
          paramType: cDef.paramType,
          literals: cDef.literals,
          dest: cDef.dest,
          hint,
        });
      }
    }
    return missing;
  }

  // -------------------------------------------------------------------------
  // Read & Inspect
  // -------------------------------------------------------------------------

  listModules(): Array<{
    uid: string;
    name: string;
    path: string;
    def: string;
    containers: number;
    params: number;
    refs: number;
    modifiedCount: number;
  }> {
    return this.index.rootModules.map((modPath) => {
      const sub = this.index.getSubtreePaths(modPath);
      let params = 0;
      let refs = 0;
      let modifiedCount = 0;
      for (const p of sub) {
        params += (this.index.paramsByOwner.get(p) ?? []).length;
        refs += (this.index.refsOut.get(p) ?? []).length;
        if (this.modifiedPaths.has(p)) modifiedCount++;
      }
      const rec = this.index.containers.get(modPath)!;
      return {
        uid: this.index.getUid(modPath)!,
        name: rec.name,
        path: modPath,
        def: rec.def,
        containers: sub.length,
        params,
        refs,
        modifiedCount,
      };
    });
  }

  getTreeSnapshot(options: SnapshotOptions & { root?: string } = {}): string {
    const rootPath = options.root ? this.resolveOrThrow(options.root) : undefined;
    const diagTargets = options.onlyErrors
      ? rootPath
        ? this.index.getSubtreePaths(rootPath)
        : Array.from(this.index.containers.keys())
      : Array.from(this.modifiedPaths);

    const diags =
      diagTargets.length > 0
        ? validateScope(this.index, this.rulesConfig, diagTargets, this.editsPolicy, this.uniqueness)
        : [];
    const diagMap = new Map<string, Diagnostic[]>();
    for (const d of diags) {
      const list = diagMap.get(d.path) ?? [];
      list.push(d);
      diagMap.set(d.path, list);
    }

    const rendered = renderTreeSnapshot(this.index, this.snapshotVersion, this.modifiedPaths, diagMap, {
      ...options,
      rootPath,
    });
    if (this._diskOutOfSync) {
      return `[!DISK_CHANGED: workspace file changed externally while ${this.opLog.length} draft op(s) are pending; call commit_or_rollback(action='reload'|'rollback')]\n${rendered}`;
    }
    return rendered;
  }

  getNodeDetail(uidOrPath: string) {
    const arPath = this.resolveOrThrow(uidOrPath);
    const rec = this.index.containers.get(arPath)!;
    const def = this.index.defById.get(rec.def);
    const uid = this.index.getUid(arPath)!;
    const nodePol = this.editsPolicy.getNodePolicy(rec.def);

    const params = (this.index.paramsByOwner.get(arPath) ?? []).map((pm) => {
      const pDef = this.index.defById.get(pm.def);
      const pName = pDef?.name ?? shortNameOf(pm.def);
      const pPol = this.editsPolicy.getParamPolicy(rec.def, pm.def);
      return {
        name: pName,
        def: pm.def,
        value: pm.value,
        displayValue: formatParamDisplay(pName, pm.value),
        paramType: pDef?.paramType,
        required: (pDef?.lower ?? 0) >= 1,
        multiValued: pDef ? pDef.upper === "*" || pDef.upper > 1 : false,
        default: pDef?.default,
        literals: pDef?.literals,
        min: pDef?.min,
        max: pDef?.max,
        ...(pPol ? { policy: pPol } : {}),
      };
    });

    const refsOut = (this.index.refsOut.get(arPath) ?? []).map((r) => ({
      name: r.refName,
      def: r.def,
      target: r.target,
      targetUid: this.index.getUid(r.target),
      targetExists: r.targetExists,
    }));

    const refsIn = (this.index.refsIn.get(arPath) ?? []).map((r) => ({
      refName: r.refName,
      fromPath: r.owner,
      fromUid: this.index.getUid(r.owner),
      fromModule: this.index.getModuleName(r.owner),
    }));

    const children = (this.index.childrenByParent.get(arPath) ?? []).map((cp) => {
      const cRec = this.index.containers.get(cp)!;
      return {
        uid: this.index.getUid(cp)!,
        name: cRec.name,
        defName: this.index.defById.get(cRec.def)?.name ?? shortNameOf(cRec.def),
        path: cp,
      };
    });

    const missingRequired = this.computeMissingRequired(arPath);
    const diags = validateScope(this.index, this.rulesConfig, [arPath], this.editsPolicy, this.uniqueness);

    return {
      uid,
      path: arPath,
      name: rec.name,
      module: this.index.getModuleName(arPath),
      parentUid: rec.parent ? this.index.getUid(rec.parent) : null,
      parentPath: rec.parent,
      def: rec.def,
      defName: def?.name ?? shortNameOf(rec.def),
      desc: def?.desc,
      sourceFile: rec.file,
      occurrences: rec.occurrences,
      modified: this.modifiedPaths.has(arPath),
      ...(nodePol
        ? {
            policy: {
              enabled: nodePol.enabled,
              agent: nodePol.agent,
              prompt: nodePol.prompt,
            },
          }
        : {}),
      params,
      refsOut,
      refsIn,
      children,
      missingRequired,
      ...(this.codeIndex.loaded ? { codeLinks: this.codeIndex.getCodeLinksForNode(this.index, arPath) } : {}),
      diagnostics: diags,
    };
  }

  getSchemaDetail(defOrUidOrName: string) {
    const defIds = this.index.resolveDefId(defOrUidOrName);
    if (defIds.length === 0) {
      throw new Error(`Schema definition '${defOrUidOrName}' not found.`);
    }

    return defIds.slice(0, 5).map((id) => {
      const def = this.index.defById.get(id)!;
      const nodePol = this.editsPolicy.getNodePolicy(id);
      const uniqueConstraints = this.uniqueness.getConstraintsForDef(id);
      const uniqueFieldSet = new Set(uniqueConstraints.flatMap((u) => u.fields));
      const kgPatterns = this.kg.getPatternsForDef(def.name);
      const children = this.index.getChildDefs(id, undefined, false);
      return {
        id,
        ...def,
        ...(uniqueConstraints.length > 0 ? { uniqueConstraints } : {}),
        ...(kgPatterns ? { kgPatterns } : {}),
        ...(nodePol
          ? { policy: { enabled: nodePol.enabled, agent: nodePol.agent, prompt: nodePol.prompt } }
          : {}),
        childContainers: children
          .filter((c) => c.def.kind === "container" || c.def.kind === "choice")
          .map((c) => {
            const cPol = this.editsPolicy.getNodePolicy(c.id);
            return {
              id: c.id,
              name: c.def.name,
              kind: c.def.kind,
              lower: c.def.lower,
              upper: c.def.upper,
              desc: c.def.desc,
              ...(cPol ? { policy: { enabled: cPol.enabled, agent: cPol.agent, prompt: cPol.prompt } } : {}),
            };
          }),
        params: children
          .filter((c) => c.def.kind === "param")
          .map((c) => {
            const pPol = this.editsPolicy.getParamPolicy(id, c.id);
            return {
              id: c.id,
              name: c.def.name,
              paramType: c.def.paramType,
              lower: c.def.lower,
              upper: c.def.upper,
              ...(c.def.upper === 0 ? { disabledBySchema: true } : {}),
              ...(uniqueFieldSet.has(c.def.name) ? { isUniqueKey: true } : {}),
              default: c.def.default,
              min: c.def.min,
              max: c.def.max,
              literals: c.def.literals,
              desc: c.def.desc,
              ...(pPol ? { policy: pPol } : {}),
            };
          }),
        refs: children
          .filter((c) => c.def.kind === "ref")
          .map((c) => {
            const rPol = this.editsPolicy.getRefPolicy(id, c.id);
            return {
              id: c.id,
              name: c.def.name,
              refType: c.def.refType,
              lower: c.def.lower,
              upper: c.def.upper,
              ...(c.def.upper === 0 ? { disabledBySchema: true } : {}),
              ...(uniqueFieldSet.has(`@${c.def.name}`) ? { isUniqueKey: true } : {}),
              dest: c.def.dest,
              destType: c.def.destType,
              desc: c.def.desc,
              ...(rPol ? { policy: rPol } : {}),
            };
          }),
      };
    });
  }

  searchNodes(q: SearchQuery): { totalMatches: number; hits: SearchHit[] } {
    const limit = Math.max(1, Math.min(q.limit ?? 40, 200));
    const queryLower = q.query?.toLowerCase();
    const modLower = q.module?.toLowerCase();
    const defLower = q.defType?.toLowerCase();
    const paramNameLower = q.paramName?.toLowerCase();

    const hits: SearchHit[] = [];
    let totalMatches = 0;

    // Prefer exact defName match when `defType` matches a known definition short name
    const hasExactDefMatch = Boolean(
      defLower &&
        Array.from(this.index.defsByShortName.keys()).some((k) => k.toLowerCase() === defLower)
    );

    for (const [arPath, rec] of this.index.containers.entries()) {
      if (q.onlyModified && !this.modifiedPaths.has(arPath)) continue;

      const refsOut = this.index.refsOut.get(arPath) ?? [];
      if (q.hasBrokenRefs && !refsOut.some((r) => !r.targetExists)) continue;

      const modName = this.index.getModuleName(arPath);
      if (modLower && modName.toLowerCase() !== modLower) continue;

      const defName = this.index.defById.get(rec.def)?.name ?? shortNameOf(rec.def);
      if (defLower) {
        const defMatched = hasExactDefMatch
          ? defName.toLowerCase() === defLower || rec.def.toLowerCase() === defLower
          : defName.toLowerCase().includes(defLower) || rec.def.toLowerCase().includes(defLower);
        if (!defMatched) continue;
      }

      const matchedOn: string[] = [];
      const params = this.index.paramsByOwner.get(arPath) ?? [];

      if (paramNameLower || q.paramValue !== undefined) {
        const pmMatch = params.find((pm) => {
          const pn = shortNameOf(pm.def).toLowerCase();
          const nameOk = !paramNameLower || pn.includes(paramNameLower);
          const valOk = q.paramValue === undefined || valuesMatchWithHexEquiv(pm.value, q.paramValue);
          return nameOk && valOk;
        });
        if (!pmMatch) continue;
        const pName = shortNameOf(pmMatch.def);
        matchedOn.push(`${pName}=${formatParamDisplay(pName, pmMatch.value)}`);
      }

      if (queryLower && q.query !== undefined) {
        const nameMatch = rec.name.toLowerCase().includes(queryLower);
        const pathMatch = arPath.toLowerCase().includes(queryLower);
        const paramMatch = params.find(
          (pm) =>
            shortNameOf(pm.def).toLowerCase().includes(queryLower) ||
            valuesMatchWithHexEquiv(pm.value, q.query!)
        );
        if (!nameMatch && !pathMatch && !paramMatch) continue;
        if (nameMatch) matchedOn.push(`name:${rec.name}`);
        else if (paramMatch) {
          const pName = shortNameOf(paramMatch.def);
          matchedOn.push(`${pName}=${formatParamDisplay(pName, paramMatch.value)}`);
        } else matchedOn.push("path");
      }

      if (q.hasBrokenRefs) {
        const broken = refsOut.filter((r) => !r.targetExists).map((r) => r.refName);
        matchedOn.push(`brokenRefs:${broken.join(",")}`);
      }

      totalMatches++;
      if (hits.length < limit) {
        hits.push({
          uid: this.index.getUid(arPath)!,
          path: arPath,
          name: rec.name,
          defName,
          module: modName,
          matchedOn: matchedOn.length > 0 ? matchedOn : [defName],
          modified: this.modifiedPaths.has(arPath),
        });
      }
    }

    return { totalMatches, hits };
  }

  getReferences(
    uidOrPath: string,
    direction: "out" | "in" | "both" = "both",
    depth = 1
  ): { rootUid: string; rootPath: string; outgoing: ReferenceView[]; incoming: ReferenceView[] } {
    const arPath = this.resolveOrThrow(uidOrPath);
    return getReferences(this.index, arPath, direction, depth);
  }

  traceChain(uidOrPath: string, maxHops = 4, maxSteps = 80): TraceChainResult {
    const arPath = this.resolveOrThrow(uidOrPath);
    return traceChain(this.index, arPath, this.rulesConfig, maxHops, maxSteps, this.kg);
  }

  // -------------------------------------------------------------------------
  // Internal Pre-Validated Param / Ref Computation Helpers
  // -------------------------------------------------------------------------

  private planParamMutation(
    owner: string,
    ownerDefId: string,
    paramNameOrDef: string,
    rawValue: string | string[] | null,
    mode: "replace" | "add" | "remove",
    ignorePolicy: boolean
  ): {
    defId: string;
    defName: string;
    oldValues: Array<string | null>;
    newValues: Array<string | null>;
  } {
    const resolved = this.index.resolveMemberDef(ownerDefId, paramNameOrDef, ["param"]);
    if (!resolved) {
      const validParams = this.index
        .getChildDefs(ownerDefId, "param", true)
        .map((c) => c.def.name)
        .slice(0, 25);
      throw new Error(
        `Parameter '${paramNameOrDef}' is not defined under '${shortNameOf(ownerDefId)}'. Allowed params include: [${validParams.join(", ")}].`
      );
    }

    if (!ignorePolicy && mode !== "remove" && rawValue !== null) {
      const pol = this.editsPolicy.getParamPolicy(ownerDefId, resolved.id);
      if (pol && !pol.enabled) {
        throw new Error(
          `Policy blocked: parameter '${resolved.def.name}' is disabled in project edits policy${pol.hint ? ` (${pol.hint})` : ""}. Pass ignorePolicy=true to override.`
        );
      }
    }

    const oldValues = this.draftInstances.params
      .filter((p) => p.owner === owner && p.def === resolved.id)
      .map((p) => p.value);

    const incomingRaw =
      rawValue === null ? [] : Array.isArray(rawValue) ? rawValue : [rawValue];
    const incoming = incomingRaw.map((v) => normalizeParamValue(resolved.def, v));

    if (mode !== "remove") {
      for (const v of incoming) {
        const err = validateParamValue(resolved.def, v);
        if (err) throw new Error(err);
      }
    }

    let newValues: Array<string | null>;
    if (mode === "replace") {
      newValues = incoming;
    } else if (mode === "add") {
      newValues = [...oldValues, ...incoming];
    } else {
      if (incoming.length === 0) {
        newValues = [];
      } else {
        const toRemove = new Set(incoming);
        newValues = oldValues.filter((v) => !toRemove.has(v));
      }
    }

    if (resolved.def.upper !== "*" && newValues.length > resolved.def.upper) {
      throw new Error(
        `Cannot set '${resolved.def.name}': resulting count ${newValues.length} exceeds upper multiplicity ${resolved.def.upper}.`
      );
    }
    if (newValues.length === 0 && resolved.def.lower >= 1 && mode !== "remove") {
      throw new Error(
        `Cannot clear required parameter '${resolved.def.name}' (lower multiplicity is ${resolved.def.lower}).`
      );
    }

    return { defId: resolved.id, defName: resolved.def.name, oldValues, newValues };
  }

  private planRefMutation(
    owner: string,
    ownerDefId: string,
    refNameOrDef: string,
    rawTargets: string | string[] | null,
    mode: "replace" | "add" | "remove",
    ignorePolicy: boolean
  ): {
    defId: string;
    defName: string;
    oldTargets: string[];
    newTargets: string[];
  } {
    const resolved = this.index.resolveMemberDef(ownerDefId, refNameOrDef, ["ref"]);
    if (!resolved) {
      const validRefs = this.index
        .getChildDefs(ownerDefId, "ref", true)
        .map((c) => c.def.name)
        .slice(0, 25);
      throw new Error(
        `Reference '${refNameOrDef}' is not defined under '${shortNameOf(ownerDefId)}'. Allowed refs include: [${validRefs.join(", ")}].`
      );
    }

    if (!ignorePolicy && mode !== "remove" && rawTargets !== null) {
      const pol = this.editsPolicy.getRefPolicy(ownerDefId, resolved.id);
      if (pol && !pol.enabled) {
        throw new Error(
          `Policy blocked: reference '${resolved.def.name}' is disabled in project edits policy. Pass ignorePolicy=true to override.`
        );
      }
    }

    const oldTargets = this.draftInstances.refs
      .filter((r) => r.owner === owner && r.def === resolved.id)
      .map((r) => r.target);

    const targetList =
      rawTargets === null ? [] : (Array.isArray(rawTargets) ? rawTargets : [rawTargets]);
    const resolvedTargets = targetList.map((t) => this.index.resolvePath(t) ?? t);

    if (mode !== "remove") {
      for (const t of resolvedTargets) {
        const destCheck = isValidRefDestination(this.index, resolved.def, t);
        if (!destCheck.valid) throw new Error(destCheck.reason);
      }
    }

    let newTargets: string[];
    if (mode === "replace") {
      newTargets = Array.from(new Set(resolvedTargets));
    } else if (mode === "add") {
      newTargets = Array.from(new Set([...oldTargets, ...resolvedTargets]));
    } else {
      if (resolvedTargets.length === 0) {
        newTargets = [];
      } else {
        const removeSet = new Set(resolvedTargets);
        newTargets = oldTargets.filter((t) => !removeSet.has(t));
      }
    }

    if (resolved.def.upper !== "*" && newTargets.length > resolved.def.upper) {
      throw new Error(
        `Cannot set ref '${resolved.def.name}': resulting count ${newTargets.length} exceeds upper multiplicity ${resolved.def.upper}.`
      );
    }

    return { defId: resolved.id, defName: resolved.def.name, oldTargets, newTargets };
  }

  private applyParamValues(owner: string, defId: string, newValues: Array<string | null>): void {
    this.draftInstances.params = this.draftInstances.params.filter(
      (p) => !(p.owner === owner && p.def === defId)
    );
    for (const v of newValues) {
      this.draftInstances.params.push({ owner, def: defId, value: v });
    }
  }

  private applyRefTargets(owner: string, defId: string, newTargets: string[]): void {
    this.draftInstances.refs = this.draftInstances.refs.filter(
      (r) => !(r.owner === owner && r.def === defId)
    );
    for (const t of newTargets) {
      this.draftInstances.refs.push({ owner, def: defId, target: t });
    }
  }

  // -------------------------------------------------------------------------
  // Transactional CRUD Mutations
  // -------------------------------------------------------------------------

  setParam(
    uidOrPath: string,
    paramNameOrDef: string,
    value: string | string[] | null,
    mode: "replace" | "add" | "remove" = "replace",
    ignorePolicy = false,
    fileOpts: FilePlacementOptions = {}
  ) {
    const owner = this.resolveOrThrow(uidOrPath);
    const rec = this.index.containers.get(owner)!;
    const plan = this.planParamMutation(owner, rec.def, paramNameOrDef, value, mode, ignorePolicy);
    const writePlan = this.fileRouter.planMemberWrite(this.index, {
      ownerPath: owner,
      explicitFile: fileOpts.targetFile,
      placementMode: fileOpts.placementMode,
      allowProtectedFile: fileOpts.allowProtectedFile,
    });

    const op: SemanticOp = {
      type: "set_param",
      owner,
      def: plan.defId,
      mode,
      oldValues: plan.oldValues,
      newValues: plan.newValues,
      xmlMeta: resolveParamXmlMeta(this.index.defById.get(plan.defId)),
      writePlan,
      timestamp: new Date().toISOString(),
    };
    this.pushUndo(op);
    this.applyMaterializedAncestors(writePlan);
    this.applyParamValues(owner, plan.defId, plan.newValues);

    this.opLog.push(op);
    this.modifiedPaths.add(owner);
    this.rebuildIndex();
    this.enforceUniqueOrRollback([owner], new Set([plan.defName]));

    return {
      op,
      writePlan,
      snapshot: this.getTreeSnapshot({ root: owner, depth: 1 }),
      missingRequired: this.computeMissingRequired(owner),
      diagnostics: validateScope(this.index, this.rulesConfig, [owner], this.editsPolicy, this.uniqueness),
    };
  }

  setRef(
    uidOrPath: string,
    refNameOrDef: string,
    targetUidOrPath: string | string[] | null,
    mode: "replace" | "add" | "remove" = "replace",
    ignorePolicy = false,
    fileOpts: FilePlacementOptions = {}
  ) {
    const owner = this.resolveOrThrow(uidOrPath);
    const rec = this.index.containers.get(owner)!;
    const plan = this.planRefMutation(owner, rec.def, refNameOrDef, targetUidOrPath, mode, ignorePolicy);
    const writePlan = this.fileRouter.planMemberWrite(this.index, {
      ownerPath: owner,
      explicitFile: fileOpts.targetFile,
      placementMode: fileOpts.placementMode,
      allowProtectedFile: fileOpts.allowProtectedFile,
    });

    const op: SemanticOp = {
      type: "set_ref",
      owner,
      def: plan.defId,
      mode,
      oldTargets: plan.oldTargets,
      newTargets: plan.newTargets,
      xmlMeta: resolveRefXmlMeta(this.index.defById.get(plan.defId)),
      writePlan,
      timestamp: new Date().toISOString(),
    };
    this.pushUndo(op);
    this.applyMaterializedAncestors(writePlan);
    this.applyRefTargets(owner, plan.defId, plan.newTargets);

    this.opLog.push(op);
    this.modifiedPaths.add(owner);
    this.rebuildIndex();
    this.enforceUniqueOrRollback([owner], new Set([`@${plan.defName}`]));

    return {
      op,
      writePlan,
      snapshot: this.getTreeSnapshot({ root: owner, depth: 1 }),
      missingRequired: this.computeMissingRequired(owner),
      diagnostics: validateScope(this.index, this.rulesConfig, [owner], this.editsPolicy, this.uniqueness),
    };
  }

  /**
   * Atomic batch form update for a single container: pre-validates all param & ref changes
   * before mutating draft state, producing a single undo checkpoint.
   */
  updateNode(uidOrPath: string, input: UpdateNodeInput) {
    const owner = this.resolveOrThrow(uidOrPath);
    const rec = this.index.containers.get(owner)!;
    const ignorePolicy = Boolean(input.ignorePolicy);

    const writePlan = this.fileRouter.planMemberWrite(this.index, {
      ownerPath: owner,
      explicitFile: input.targetFile,
      placementMode: input.placementMode,
      allowProtectedFile: input.allowProtectedFile,
    });

    const paramPlans: ReturnType<EcucWorkspaceStore["planParamMutation"]>[] = [];
    for (const [k, spec] of Object.entries(input.params ?? {})) {
      if (spec !== null && typeof spec === "object" && !Array.isArray(spec)) {
        paramPlans.push(this.planParamMutation(owner, rec.def, k, spec.values, spec.mode, ignorePolicy));
      } else {
        const mode: "replace" | "remove" = spec === null ? "remove" : "replace";
        paramPlans.push(this.planParamMutation(owner, rec.def, k, spec, mode, ignorePolicy));
      }
    }

    const refPlans: ReturnType<EcucWorkspaceStore["planRefMutation"]>[] = [];
    for (const [k, spec] of Object.entries(input.refs ?? {})) {
      if (spec !== null && typeof spec === "object" && !Array.isArray(spec)) {
        refPlans.push(this.planRefMutation(owner, rec.def, k, spec.targets, spec.mode, ignorePolicy));
      } else {
        const mode: "replace" | "remove" = spec === null ? "remove" : "replace";
        refPlans.push(this.planRefMutation(owner, rec.def, k, spec, mode, ignorePolicy));
      }
    }

    if (paramPlans.length === 0 && refPlans.length === 0) {
      throw new Error("update_node requires at least one entry in 'params' or 'refs'.");
    }

    const summary = [
      ...paramPlans.map((p) => `${p.defName}=${p.newValues.join(",") || "<cleared>"}`),
      ...refPlans.map((r) => `${r.defName}->[${r.newTargets.map(shortNameOf).join(",")}]`),
    ];

    const op: SemanticOp = {
      type: "update_node",
      owner,
      paramChanges: paramPlans.length,
      refChanges: refPlans.length,
      summary,
      xmlMeta: {
        params: paramPlans.map((p) => {
          const m = resolveParamXmlMeta(this.index.defById.get(p.defId));
          return { def: p.defId, valueTag: m.valueTag, defDest: m.defDest };
        }),
        refs: refPlans.map((r) => {
          const m = resolveRefXmlMeta(this.index.defById.get(r.defId));
          return {
            def: r.defId,
            valueTag: m.valueTag,
            defDest: m.defDest,
            valueRefTag: m.valueRefTag,
            valueRefDest: m.valueRefDest,
          };
        }),
      },
      writePlan,
      timestamp: new Date().toISOString(),
    };
    this.pushUndo(op);
    this.applyMaterializedAncestors(writePlan);

    for (const p of paramPlans) this.applyParamValues(owner, p.defId, p.newValues);
    for (const r of refPlans) this.applyRefTargets(owner, r.defId, r.newTargets);

    this.opLog.push(op);
    this.modifiedPaths.add(owner);
    this.rebuildIndex();
    this.enforceUniqueOrRollback(
      [owner],
      new Set([...paramPlans.map((p) => p.defName), ...refPlans.map((r) => `@${r.defName}`)])
    );

    return {
      op,
      writePlan,
      snapshot: this.getTreeSnapshot({ root: owner, depth: 1 }),
      missingRequired: this.computeMissingRequired(owner),
      diagnostics: validateScope(this.index, this.rulesConfig, [owner], this.editsPolicy, this.uniqueness),
    };
  }

  /**
   * Create a container (with optional `fillDefaults` and recursive nested `children`) in ONE atomic transaction.
   */
  createContainer(args: CreateContainerInput) {
    const parentPath = this.resolveOrThrow(args.parentUidOrPath);
    const parentRec = this.index.containers.get(parentPath)!;
    const ignorePolicy = Boolean(args.ignorePolicy);

    const plannedContainers: Array<{ path: string; record: ContainerRecord }> = [];
    const plannedParams: Array<{ owner: string; def: string; value: string | null }> = [];
    const plannedRefs: Array<{ owner: string; def: string; target: string }> = [];
    const reservedPaths = new Set<string>();

    // Collect all referenced targets across root & nested children for feature-slice affinity routing
    const collectRefs = (spec: CreateContainerChildInput, acc: string[]) => {
      for (const rawVal of Object.values(spec.refs ?? {})) {
        const list = Array.isArray(rawVal) ? rawVal : [rawVal];
        for (const t of list) acc.push(this.index.resolvePath(t) ?? t);
      }
      for (const ch of spec.children ?? []) collectRefs(ch, acc);
    };
    const rootResolvedDef = this.index.resolveMemberDef(parentRec.def, args.defName, ["container", "choice"]);
    if (!rootResolvedDef) {
      const validChildren = this.index
        .getChildDefs(parentRec.def, undefined, true)
        .filter((c) => c.def.kind === "container" || c.def.kind === "choice")
        .map((c) => c.def.name);
      throw new Error(
        `Child container definition '${args.defName}' is not allowed under '${shortNameOf(parentRec.def)}'. Allowed: [${validChildren.join(", ")}].`
      );
    }
    const referencedTargets: string[] = [];
    collectRefs(args, referencedTargets);

    const writePlan = this.fileRouter.planCreatePlacement(this.index, {
      parentPath,
      childDefId: rootResolvedDef.id,
      explicitFile: args.targetFile,
      placementMode: args.placementMode,
      allowProtectedFile: args.allowProtectedFile,
      referencedTargets,
    });

    const planRecursive = (
      pPath: string,
      pDefId: string,
      resolvedFile: string,
      spec: CreateContainerChildInput
    ): { path: string; record: ContainerRecord } => {
      const resolved = this.index.resolveMemberDef(pDefId, spec.defName, ["container", "choice"]);
      if (!resolved) {
        const validChildren = this.index
          .getChildDefs(pDefId, undefined, true)
          .filter((c) => c.def.kind === "container" || c.def.kind === "choice")
          .map((c) => c.def.name);
        throw new Error(
          `Child container definition '${spec.defName}' is not allowed under '${shortNameOf(pDefId)}'. Allowed: [${validChildren.join(", ")}].`
        );
      }

      if (!ignorePolicy && !this.editsPolicy.isContainerEnabled(resolved.id)) {
        const prompt = this.editsPolicy.getNodePolicy(resolved.id)?.prompt;
        throw new Error(
          `Policy blocked: container definition '${resolved.def.name}' is disabled in project edits policy${prompt ? ` (${prompt})` : ""}. Pass ignorePolicy=true to override.`
        );
      }

      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(spec.shortName)) {
        throw new Error(`Invalid AUTOSAR SHORT-NAME '${spec.shortName}'. Must match /^[A-Za-z_][A-Za-z0-9_]*$/.`);
      }

      const newPath = `${pPath}/${spec.shortName}`;
      if (this.draftInstances.containers[newPath] || reservedPaths.has(newPath)) {
        throw new Error(`Container '${newPath}' already exists.`);
      }
      this.assertUniqueSiblingName(pPath, spec.shortName);

      // Check upper multiplicity including previously planned siblings in this batch
      const existingSameDef =
        (this.index.childrenByParent.get(pPath) ?? []).filter(
          (cp) => this.index.containers.get(cp)?.def === resolved.id
        ).length +
        plannedContainers.filter((c) => c.record.parent === pPath && c.record.def === resolved.id).length;

      if (resolved.def.upper !== "*" && existingSameDef + 1 > resolved.def.upper) {
        throw new Error(
          `Cannot create '${resolved.def.name}' under '${shortNameOf(pPath)}': upper multiplicity is ${resolved.def.upper}.`
        );
      }

      const file = spec.targetFile ?? resolvedFile;

      const record: ContainerRecord = {
        def: resolved.id,
        name: spec.shortName,
        parent: pPath,
        file,
      };
      reservedPaths.add(newPath);
      plannedContainers.push({ path: newPath, record });

      const providedParamDefs = new Set<string>();
      for (const [k, rawV] of Object.entries(spec.params ?? {})) {
        const pDef = this.index.resolveMemberDef(resolved.id, k, ["param"]);
        if (!pDef) {
          throw new Error(`Unknown parameter '${k}' for container '${resolved.def.name}'.`);
        }
        if (!ignorePolicy) {
          const pPol = this.editsPolicy.getParamPolicy(resolved.id, pDef.id);
          if (pPol && !pPol.enabled) {
            throw new Error(`Policy blocked: parameter '${pDef.def.name}' is disabled in project edits policy.`);
          }
        }
        const vals = (Array.isArray(rawV) ? rawV : [rawV]).map((v) => normalizeParamValue(pDef.def, v));
        if (pDef.def.upper !== "*" && vals.length > pDef.def.upper) {
          throw new Error(`Too many values for '${pDef.def.name}' (max ${pDef.def.upper}).`);
        }
        for (const v of vals) {
          const err = validateParamValue(pDef.def, v);
          if (err) throw new Error(err);
          plannedParams.push({ owner: newPath, def: pDef.id, value: v });
        }
        providedParamDefs.add(pDef.id);
      }

      // Optionally auto-fill required params with schema defaults
      if (spec.fillDefaults) {
        for (const { id: pDefId, def: pDef } of this.index.getChildDefs(resolved.id, "param", true)) {
          if (providedParamDefs.has(pDefId)) continue;
          if (pDef.lower < 1 || pDef.default === undefined) continue;
          const pPol = this.editsPolicy.getParamPolicy(resolved.id, pDefId);
          if (pPol && (!pPol.enabled || pPol.external)) continue;
          plannedParams.push({
            owner: newPath,
            def: pDefId,
            value: normalizeParamValue(pDef, pDef.default),
          });
        }
      }

      for (const [k, rawVal] of Object.entries(spec.refs ?? {})) {
        const rDef = this.index.resolveMemberDef(resolved.id, k, ["ref"]);
        if (!rDef) {
          throw new Error(`Unknown reference '${k}' for container '${resolved.def.name}'.`);
        }
        if (!ignorePolicy) {
          const rPol = this.editsPolicy.getRefPolicy(resolved.id, rDef.id);
          if (rPol && !rPol.enabled) {
            throw new Error(`Policy blocked: reference '${rDef.def.name}' is disabled in project edits policy.`);
          }
        }
        const targets = Array.isArray(rawVal) ? rawVal : [rawVal];
        if (rDef.def.upper !== "*" && targets.length > rDef.def.upper) {
          throw new Error(`Too many targets for ref '${rDef.def.name}' (max ${rDef.def.upper}).`);
        }
        for (const t of targets) {
          const tPath = this.index.resolvePath(t) ?? t;
          const check = isValidRefDestination(this.index, rDef.def, tPath);
          if (!check.valid) throw new Error(check.reason);
          plannedRefs.push({ owner: newPath, def: rDef.id, target: tPath });
        }
      }

      for (const childSpec of spec.children ?? []) {
        planRecursive(newPath, resolved.id, file, childSpec);
      }

      return { path: newPath, record };
    };

    const rootCreated = planRecursive(parentPath, parentRec.def, writePlan.targetFile, args);
    const createdPaths = plannedContainers.map((c) => c.path);

    const op: SemanticOp = {
      type: "create_container",
      path: rootCreated.path,
      record: rootCreated.record,
      createdPaths,
      xmlMeta: resolveContainerXmlMeta(this.index.defById.get(rootCreated.record.def), rootCreated.path),
      writePlan,
      timestamp: new Date().toISOString(),
    };
    this.pushUndo(op);
    this.applyMaterializedAncestors(writePlan);

    for (const c of plannedContainers) {
      this.draftInstances.containers[c.path] = c.record;
      this.modifiedPaths.add(c.path);
    }
    for (const pm of plannedParams) this.draftInstances.params.push(pm);
    for (const rf of plannedRefs) this.draftInstances.refs.push(rf);

    this.opLog.push(op);
    this.modifiedPaths.add(parentPath);
    this.rebuildIndex();
    this.enforceUniqueOrRollback(createdPaths);

    return {
      uid: this.index.getUid(rootCreated.path)!,
      path: rootCreated.path,
      created: createdPaths.map((p) => ({ uid: this.index.getUid(p)!, path: p })),
      writePlan,
      snapshot: this.getTreeSnapshot({ root: rootCreated.path, depth: 2 }),
      missingRequired: this.computeMissingRequired(rootCreated.path),
      diagnostics: validateScope(this.index, this.rulesConfig, createdPaths, this.editsPolicy, this.uniqueness),
    };
  }

  /**
   * Reference-safe rename (and optional reparent/move) of a container subtree.
   * Atomically rewrites all descendant paths, param/ref owners, and EVERY incoming ref target across the project.
   * Preserves existing session uids so Agent handles remain valid after rename.
   */
  renameNode(uidOrPath: string, newShortName: string, newParentUidOrPath?: string) {
    const oldRootPath = this.resolveOrThrow(uidOrPath);
    const oldRec = this.index.containers.get(oldRootPath)!;
    if (oldRec.parent === null) {
      throw new Error("Cannot rename or move a root AUTOSAR module.");
    }

    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(newShortName)) {
      throw new Error(`Invalid AUTOSAR SHORT-NAME '${newShortName}'. Must match /^[A-Za-z_][A-Za-z0-9_]*$/.`);
    }

    const targetParent = newParentUidOrPath ? this.resolveOrThrow(newParentUidOrPath) : oldRec.parent;
    const targetParentRec = this.index.containers.get(targetParent)!;

    const subtree = this.index.getSubtreePaths(oldRootPath);
    const subtreeSet = new Set(subtree);
    if (subtreeSet.has(targetParent)) {
      throw new Error("Cannot move a container inside its own subtree.");
    }

    if (targetParent !== oldRec.parent) {
      const allowed = this.index.resolveMemberDef(targetParentRec.def, oldRec.def, ["container", "choice"]);
      if (!allowed) {
        throw new Error(
          `Container definition '${shortNameOf(oldRec.def)}' is not allowed under target parent '${targetParentRec.name}' (${shortNameOf(targetParentRec.def)}).`
        );
      }
      const existingSameDef = (this.index.childrenByParent.get(targetParent) ?? []).filter(
        (cp) => this.index.containers.get(cp)?.def === oldRec.def
      ).length;
      if (allowed.def.upper !== "*" && existingSameDef + 1 > allowed.def.upper) {
        throw new Error(
          `Cannot move '${oldRec.name}' under '${targetParentRec.name}': upper multiplicity is ${allowed.def.upper}.`
        );
      }
    }

    const newRootPath = `${targetParent}/${newShortName}`;
    if (newRootPath === oldRootPath) {
      return {
        renamed: false,
        uid: this.index.getUid(oldRootPath)!,
        path: oldRootPath,
        message: "New path is identical to current path.",
      };
    }
    if (this.draftInstances.containers[newRootPath]) {
      throw new Error(`Target container path '${newRootPath}' already exists.`);
    }
    this.assertUniqueSiblingName(targetParent, newShortName, oldRootPath);

    // Build oldPath -> newPath remap for entire subtree
    const remap = new Map<string, string>();
    for (const oldP of subtree) {
      const suffix = oldP.slice(oldRootPath.length);
      remap.set(oldP, `${newRootPath}${suffix}`);
    }

    // Count external incoming refs that will be rewired
    let rewiredIncomingRefs = 0;
    const affectedReferrers = new Set<string>();
    for (const r of this.draftInstances.refs) {
      if (remap.has(r.target) && !subtreeSet.has(r.owner)) {
        rewiredIncomingRefs++;
        affectedReferrers.add(r.owner);
      }
    }

    const op: SemanticOp = {
      type: "rename_container",
      oldPath: oldRootPath,
      newPath: newRootPath,
      renamedPaths: subtree.length,
      rewiredIncomingRefs,
      timestamp: new Date().toISOString(),
    };
    this.pushUndo(op);

    // 1. Move containers
    for (const oldP of subtree) {
      const newP = remap.get(oldP)!;
      const curRec = deepClone(this.draftInstances.containers[oldP]);
      delete this.draftInstances.containers[oldP];
      if (oldP === oldRootPath) {
        curRec.name = newShortName;
        curRec.parent = targetParent;
      } else if (curRec.parent && remap.has(curRec.parent)) {
        curRec.parent = remap.get(curRec.parent)!;
      }
      this.draftInstances.containers[newP] = curRec;
      if (this.modifiedPaths.has(oldP)) {
        this.modifiedPaths.delete(oldP);
      }
      this.modifiedPaths.add(newP);
    }

    // 2. Rewrite param owners
    for (const pm of this.draftInstances.params) {
      const mapped = remap.get(pm.owner);
      if (mapped) pm.owner = mapped;
    }

    // 3. Rewrite ref owners AND targets across the entire project
    for (const rf of this.draftInstances.refs) {
      const mappedOwner = remap.get(rf.owner);
      if (mappedOwner) rf.owner = mappedOwner;
      const mappedTarget = remap.get(rf.target);
      if (mappedTarget) rf.target = mappedTarget;
    }

    this.modifiedPaths.add(oldRec.parent);
    this.modifiedPaths.add(targetParent);
    for (const refOwner of affectedReferrers) this.modifiedPaths.add(refOwner);

    this.opLog.push(op);
    this.rebuildIndex(remap);
    this.enforceUniqueOrRollback([newRootPath], new Set(["shortName"]));

    return {
      renamed: true,
      uid: this.index.getUid(newRootPath)!,
      oldPath: oldRootPath,
      newPath: newRootPath,
      renamedPaths: subtree.length,
      rewiredIncomingRefs,
      snapshot: this.getTreeSnapshot({ root: newRootPath, depth: 2 }),
      diagnostics: validateScope(
        this.index,
        this.rulesConfig,
        [newRootPath, ...affectedReferrers],
        this.editsPolicy,
        this.uniqueness
      ),
    };
  }

  cloneSubgraph(sourceUidOrPath: string, opts: CloneSubgraphOptions) {
    const sourceRoot = this.resolveOrThrow(sourceUidOrPath);
    const sourceRec = this.index.containers.get(sourceRoot)!;
    const targetParent = opts.targetParentUidOrPath
      ? this.resolveOrThrow(opts.targetParentUidOrPath)
      : sourceRec.parent;

    if (!targetParent) {
      throw new Error("Cannot clone a root module without specifying a valid targetParent.");
    }

    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(opts.newShortName)) {
      throw new Error(`Invalid AUTOSAR SHORT-NAME '${opts.newShortName}'.`);
    }

    const newRootPath = `${targetParent}/${opts.newShortName}`;
    if (this.draftInstances.containers[newRootPath]) {
      throw new Error(`Target container '${newRootPath}' already exists.`);
    }
    this.assertUniqueSiblingName(targetParent, opts.newShortName);

    const applyNameReplacements = (name: string): string => {
      let out = name;
      for (const [from, to] of Object.entries(opts.nameReplacements ?? {})) {
        out = out.split(from).join(to);
      }
      return out;
    };

    const pathMap = new Map<string, string>();
    const rootsToClone: Array<{ oldRoot: string; newRoot: string; newName: string; newParent: string }> = [
      {
        oldRoot: sourceRoot,
        newRoot: newRootPath,
        newName: opts.newShortName,
        newParent: targetParent,
      },
    ];

    for (const extraUid of opts.alsoCloneUids ?? []) {
      const extraPath = this.resolveOrThrow(extraUid);
      const extraRec = this.index.containers.get(extraPath)!;
      if (!extraRec.parent) continue;
      const clonedName = applyNameReplacements(extraRec.name);
      if (clonedName === extraRec.name) {
        throw new Error(
          `nameReplacements did not change name for alsoClone node '${extraRec.name}'. Provide nameReplacements so cloned names are unique.`
        );
      }
      const clonedPath = `${extraRec.parent}/${clonedName}`;
      if (this.draftInstances.containers[clonedPath]) {
        throw new Error(`Cloned companion container '${clonedPath}' already exists.`);
      }
      rootsToClone.push({
        oldRoot: extraPath,
        newRoot: clonedPath,
        newName: clonedName,
        newParent: extraRec.parent,
      });
    }

    const writePlan = this.fileRouter.planCreatePlacement(this.index, {
      parentPath: targetParent,
      childDefId: sourceRec.def,
      explicitFile: opts.targetFile,
      placementMode: opts.placementMode,
      allowProtectedFile: opts.allowProtectedFile,
      cloneSourceFile: sourceRec.file,
    });

    const createdPaths: string[] = [];
    const newContainers: Array<{ path: string; record: ContainerRecord }> = [];

    for (const item of rootsToClone) {
      const subtree = this.index.getSubtreePaths(item.oldRoot);
      const itemFile =
        item.oldRoot === sourceRoot
          ? writePlan.targetFile
          : opts.targetFile ?? this.fileRouter.planCreatePlacement(this.index, {
              parentPath: item.newParent,
              childDefId: this.index.containers.get(item.oldRoot)!.def,
              cloneSourceFile: this.index.containers.get(item.oldRoot)!.file,
            }).targetFile;

      for (const oldPath of subtree) {
        const oldRec = this.index.containers.get(oldPath)!;
        if (oldPath === item.oldRoot) {
          pathMap.set(oldPath, item.newRoot);
          newContainers.push({
            path: item.newRoot,
            record: {
              ...deepClone(oldRec),
              name: item.newName,
              parent: item.newParent,
              file: itemFile,
              occurrences: undefined,
            },
          });
          createdPaths.push(item.newRoot);
        } else {
          const mappedParent = pathMap.get(oldRec.parent!)!;
          const mappedName = applyNameReplacements(oldRec.name);
          const mappedPath = `${mappedParent}/${mappedName}`;
          pathMap.set(oldPath, mappedPath);
          newContainers.push({
            path: mappedPath,
            record: {
              ...deepClone(oldRec),
              name: mappedName,
              parent: mappedParent,
              file: itemFile,
              occurrences: undefined,
            },
          });
          createdPaths.push(mappedPath);
        }
      }
    }

    const refReplaceMap = new Map<string, string>();
    for (const [fromRaw, toRaw] of Object.entries(opts.refReplacements ?? {})) {
      const fromResolved = this.index.resolvePath(fromRaw) ?? fromRaw;
      const toResolved = this.index.resolvePath(toRaw) ?? toRaw;
      refReplaceMap.set(fromResolved, toResolved);
    }

    // Pre-validate all cloned params before mutating draft
    const clonedParams: Array<{ owner: string; def: string; value: string | null }> = [];
    const clonedRefs: Array<{ owner: string; def: string; target: string; disambiguated?: boolean }> = [];

    for (const [oldPath, newPath] of pathMap.entries()) {
      const oldParams = this.index.paramsByOwner.get(oldPath) ?? [];
      for (const pm of oldParams) {
        const pName = shortNameOf(pm.def);
        const pDef = this.index.defById.get(pm.def);
        let val = pm.value;
        if (opts.paramOverrides && Object.prototype.hasOwnProperty.call(opts.paramOverrides, pName)) {
          val = pDef ? normalizeParamValue(pDef, opts.paramOverrides[pName]) : opts.paramOverrides[pName];
        } else if (opts.paramOverrides && Object.prototype.hasOwnProperty.call(opts.paramOverrides, pm.def)) {
          val = pDef ? normalizeParamValue(pDef, opts.paramOverrides[pm.def]) : opts.paramOverrides[pm.def];
        }
        if (pDef) {
          const err = validateParamValue(pDef, val);
          if (err) throw new Error(err);
        }
        clonedParams.push({ owner: newPath, def: pm.def, value: val });
      }

      const oldRefs = this.index.refsOut.get(oldPath) ?? [];
      for (const rf of oldRefs) {
        const rewired = refReplaceMap.get(rf.target) ?? pathMap.get(rf.target) ?? rf.target;
        clonedRefs.push({
          owner: newPath,
          def: rf.def,
          target: rewired,
          disambiguated: rf.disambiguated,
        });
      }
    }

    const op: SemanticOp = {
      type: "clone_subgraph",
      sourcePath: sourceRoot,
      newRootPath,
      createdPaths,
      writePlan,
      timestamp: new Date().toISOString(),
    };
    this.pushUndo(op);
    this.applyMaterializedAncestors(writePlan);

    for (const c of newContainers) {
      this.draftInstances.containers[c.path] = c.record;
      this.modifiedPaths.add(c.path);
    }
    for (const pm of clonedParams) this.draftInstances.params.push(pm);
    for (const rf of clonedRefs) this.draftInstances.refs.push(rf);

    this.opLog.push(op);
    this.modifiedPaths.add(targetParent);
    this.rebuildIndex();
    this.enforceUniqueOrRollback(createdPaths);

    return {
      uid: this.index.getUid(newRootPath)!,
      path: newRootPath,
      created: createdPaths.map((p) => ({ uid: this.index.getUid(p)!, path: p })),
      writePlan,
      snapshot: this.getTreeSnapshot({ root: newRootPath, depth: 2 }),
      missingRequired: this.computeMissingRequired(newRootPath),
      diagnostics: validateScope(this.index, this.rulesConfig, createdPaths, this.editsPolicy, this.uniqueness),
    };
  }

  deleteNode(uidOrPath: string, mode: "safe" | "detach" = "safe") {
    const targetPath = this.resolveOrThrow(uidOrPath);
    const rec = this.index.containers.get(targetPath)!;
    if (rec.parent === null) {
      throw new Error("Refusing to delete a root AUTOSAR module.");
    }

    const subtree = this.index.getSubtreePaths(targetPath);
    const subtreeSet = new Set(subtree);

    const externalRefs: Array<{ fromUid: string; fromPath: string; refName: string; targetPath: string }> = [];
    const affectedReferrers = new Set<string>();
    for (const p of subtree) {
      for (const edge of this.index.refsIn.get(p) ?? []) {
        if (!subtreeSet.has(edge.owner)) {
          externalRefs.push({
            fromUid: this.index.getUid(edge.owner) ?? "?",
            fromPath: edge.owner,
            refName: edge.refName,
            targetPath: p,
          });
          affectedReferrers.add(edge.owner);
        }
      }
    }

    if (externalRefs.length > 0 && mode === "safe") {
      return {
        deleted: false,
        reason: `Deletion blocked (mode='safe'): ${externalRefs.length} external reference(s) point to '${rec.name}' (or its descendants). Remove/repoint those references first, or call delete_node with mode='detach'.`,
        blockingReferences: externalRefs,
      };
    }

    const op: SemanticOp = {
      type: "delete_container",
      path: targetPath,
      mode,
      removedPaths: subtree,
      detachedRefs: externalRefs.length,
      timestamp: new Date().toISOString(),
    };
    this.pushUndo(op);

    for (const p of subtree) {
      delete this.draftInstances.containers[p];
      this.modifiedPaths.delete(p);
    }
    this.draftInstances.params = this.draftInstances.params.filter((pm) => !subtreeSet.has(pm.owner));
    this.draftInstances.refs = this.draftInstances.refs.filter(
      (r) => !subtreeSet.has(r.owner) && !(mode === "detach" && subtreeSet.has(r.target))
    );

    this.opLog.push(op);
    this.modifiedPaths.add(rec.parent);
    for (const refOwner of affectedReferrers) this.modifiedPaths.add(refOwner);
    this.rebuildIndex();

    return {
      deleted: true,
      mode,
      removedCount: subtree.length,
      removedPaths: subtree,
      detachedRefs: externalRefs.length,
      parentSnapshot: this.getTreeSnapshot({ root: rec.parent, depth: 1 }),
      affectedReferrerDiagnostics:
        affectedReferrers.size > 0
          ? validateScope(this.index, this.rulesConfig, affectedReferrers, this.editsPolicy)
          : [],
    };
  }

  // -------------------------------------------------------------------------
  // Validation & Transaction Commit / Rollback / Undo
  // -------------------------------------------------------------------------

  async validate(scope: "changed" | "module" | "all" = "changed", moduleOrNode?: string, runExternal = false) {
    let targetPaths: string[];
    if (scope === "changed") {
      targetPaths = Array.from(this.modifiedPaths);
    } else if (scope === "module") {
      if (!moduleOrNode) {
        throw new Error("Parameter 'moduleOrNode' is required when scope='module'.");
      }
      const root = this.resolveOrThrow(moduleOrNode);
      targetPaths = this.index.getSubtreePaths(root);
    } else {
      targetPaths = Array.from(this.index.containers.keys());
    }

    const diagnostics = validateScope(this.index, this.rulesConfig, targetPaths, this.editsPolicy, this.uniqueness);

    // Evaluate declarative SQL-like AQL assertion rules (`aqlRules[].violationQuery`)
    const targetPathSet = new Set(targetPaths);
    const targetDefNames = new Set(
      targetPaths
        .map((p) => this.index.containers.get(p))
        .filter((r): r is ContainerRecord => Boolean(r))
        .map((r) => shortNameOf(r.def))
    );

    for (const aqlRule of this.rulesConfig.aqlRules ?? []) {
      if (aqlRule.enabled === false) continue;
      if (scope !== "all" && aqlRule.targetDefs && aqlRule.targetDefs.length > 0) {
        const relevant = aqlRule.targetDefs.some((d) => targetDefNames.has(d));
        if (!relevant) continue;
      }
      try {
        const res = executeAqlQuery(this, aqlRule.violationQuery);
        for (const row of res.rows) {
          const rawPath =
            typeof row.path === "string"
              ? row.path
              : typeof row.uid === "string"
                ? this.index.resolvePath(row.uid)
                : undefined;
          if (scope !== "all" && rawPath && !targetPathSet.has(rawPath)) continue;
          diagnostics.push({
            severity: aqlRule.severity ?? "error",
            code: `AQL_RULE:${aqlRule.id}`,
            path: rawPath ?? "<aql-rule>",
            uid: rawPath ? this.index.getUid(rawPath) : typeof row.uid === "string" ? row.uid : undefined,
            message: `[${aqlRule.name}] ${aqlRule.message} (row=${JSON.stringify(row)})`,
            suggestion: aqlRule.suggestion,
          });
        }
      } catch (err) {
        diagnostics.push({
          severity: "warning",
          code: `AQL_RULE_ERROR:${aqlRule.id}`,
          path: "<aql-rule>",
          message: `Failed to evaluate AQL rule '${aqlRule.id}': ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    if (this.codeIndex.loaded) {
      diagnostics.push(...this.codeIndex.validateCodeLinks(this.index, targetPaths));
    }

    if (runExternal && this.backend.externalValidate) {
      const ext = await this.backend.externalValidate(targetPaths);
      diagnostics.push(...ext);
    }

    const errors = diagnostics.filter((d) => d.severity === "error").length;
    const warnings = diagnostics.filter((d) => d.severity === "warning").length;

    return {
      scope,
      checkedContainers: targetPaths.length,
      summary: { errors, warnings, total: diagnostics.length },
      diagnostics: diagnostics.slice(0, 100),
      truncated: diagnostics.length > 100,
    };
  }

  formatDiff(): {
    pendingOps: number;
    modifiedContainers: number;
    lines: string[];
    blastRadius: BlastRadiusReport;
  } {
    const lines: string[] = [];
    for (let i = 0; i < this.opLog.length; i++) {
      const op = this.opLog[i];
      const idx = `#${i + 1}`;
      const matNote = (wp?: WritePlan) =>
        wp && wp.ancestorsToMaterialize.length > 0
          ? ` [materialize ancestors: ${wp.ancestorsToMaterialize.map((a) => a.name).join("->")} in ${wp.targetFile}]`
          : wp
            ? ` [file: ${wp.targetFile}]`
            : "";

      switch (op.type) {
        case "set_param":
          lines.push(
            `${idx} [PARAM:${op.mode}] ${op.owner} :: ${shortNameOf(op.def)}: [${op.oldValues.join(", ")}] -> [${op.newValues.join(", ")}]${matNote(op.writePlan)}`
          );
          break;
        case "set_ref":
          lines.push(
            `${idx} [REF:${op.mode}] ${op.owner} :: ${shortNameOf(op.def)}: [${op.oldTargets.map(shortNameOf).join(", ")}] -> [${op.newTargets.map(shortNameOf).join(", ")}]${matNote(op.writePlan)}`
          );
          break;
        case "update_node":
          lines.push(`${idx} [UPDATE] ${op.owner} :: ${op.summary.join("; ")}${matNote(op.writePlan)}`);
          break;
        case "create_container":
          lines.push(
            `${idx} [CREATE] ${op.path} (${shortNameOf(op.record.def)}, ${op.createdPaths.length} node(s))${matNote(op.writePlan)}`
          );
          break;
        case "rename_container":
          lines.push(
            `${idx} [RENAME] ${op.oldPath} -> ${op.newPath} (${op.renamedPaths} node(s), ${op.rewiredIncomingRefs} incoming ref(s) rewired)`
          );
          break;
        case "delete_container":
          lines.push(
            `${idx} [DELETE:${op.mode}] ${op.path} (${op.removedPaths.length} node(s), ${op.detachedRefs} ref(s) detached)`
          );
          break;
        case "clone_subgraph":
          lines.push(
            `${idx} [CLONE] ${op.sourcePath} -> ${op.newRootPath} (${op.createdPaths.length} node(s) created)${matNote(op.writePlan)}`
          );
          break;
      }
    }
    return {
      pendingOps: this.opLog.length,
      modifiedContainers: this.modifiedPaths.size,
      lines,
      blastRadius: computeBlastRadius(this.index, this.modifiedPaths, this.opLog, this.kg, this.codeIndex),
    };
  }

  undo(): { undone: boolean; undoneOp?: SemanticOp; remainingOps: number } {
    const entry = this.undoStack.pop();
    if (!entry) {
      return { undone: false, remainingOps: this.opLog.length };
    }
    this.draftInstances = entry.instances;
    this.modifiedPaths = entry.modifiedPaths;
    this.opLog.pop();
    this.rebuildIndex();
    return { undone: true, undoneOp: entry.op, remainingOps: this.opLog.length };
  }

  rollback(): { rolledBackOps: number } {
    const count = this.opLog.length;
    this.draftInstances = deepClone(this.baseInstances);
    this.modifiedPaths.clear();
    this.opLog = [];
    this.undoStack = [];
    this.rebuildIndex();
    return { rolledBackOps: count };
  }

  async commit(allowErrors = false): Promise<{
    committed: boolean;
    saveResult?: SaveResult;
    patchedArxmlFiles?: Array<{ file: string; isNewFile: boolean; changed: boolean; linesChanged: number; complianceValid: boolean }>;
    blockingErrors?: Diagnostic[];
  }> {
    if (this.opLog.length === 0) {
      return {
        committed: false,
        saveResult: {
          newRevision: this.baseRevision,
          affectedFiles: [],
          message: "No pending changes to commit.",
        },
      };
    }

    if (!allowErrors) {
      const check = await this.validate("changed");
      const errs = check.diagnostics.filter((d) => d.severity === "error");
      if (errs.length > 0) {
        return {
          committed: false,
          blockingErrors: errs,
        };
      }
    }

    let patchedArxmlFiles:
      | Array<{ file: string; isNewFile: boolean; changed: boolean; linesChanged: number; complianceValid: boolean }>
      | undefined;
    if (this.arxmlPatchRoot && !this.backend.readOnly) {
      const patched = await applyOpsToArxmlWorkspace(this.arxmlPatchRoot, this.index, this.opLog, false);
      patchedArxmlFiles = patched.map((p) => ({
        file: p.file,
        isNewFile: p.isNewFile,
        changed: p.changed,
        linesChanged: p.linesChanged,
        complianceValid: p.complianceValid,
      }));
    }

    const saveResult = await this.backend.save({
      updatedInstances: deepClone(this.draftInstances),
      ops: [...this.opLog],
      baseRevision: this.baseRevision,
    });

    if (saveResult.reparsed) {
      // Reload fresh parsed JSON from disk while keeping existing uids stable
      await this.reload(true);
    } else {
      this.baseInstances = deepClone(this.draftInstances);
      this.baseRevision = saveResult.newRevision;
      this.modifiedPaths.clear();
      this.opLog = [];
      this.undoStack = [];
      this._diskOutOfSync = false;
      this.rebuildIndex();
    }

    return { committed: true, saveResult, ...(patchedArxmlFiles ? { patchedArxmlFiles } : {}) };
  }
}
