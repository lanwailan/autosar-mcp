/**
 * Canonical AUTOSAR ECUC domain types & ProjectBackend abstraction.
 *
 * Replace or wrap `ProjectBackend` to connect your company's existing
 * ARXML <-> JSON conversion pipeline without touching any core/MCP logic.
 */

export type UpperMultiplicity = number | "*";

export type DefKind = "module" | "container" | "choice" | "param" | "ref";

export type ParamType =
  | "integer"
  | "float"
  | "boolean"
  | "enumeration"
  | "string"
  | "function-name"
  | "linker-symbol"
  | "multiline-string"
  | "add-info";

export type RefType =
  | "reference"
  | "choice-reference"
  | "foreign-reference"
  | "symbolic-name-reference"
  | "instance-reference"
  | "uri-reference";

export interface SchemaDefinition {
  kind: DefKind;
  name: string;
  parent: string | null;
  lower: number;
  upper: UpperMultiplicity;
  desc?: string;
  file?: string;
  // param-specific
  paramType?: ParamType;
  default?: string;
  min?: string;
  max?: string;
  literals?: string[];
  // ref-specific
  refType?: RefType;
  destRaw?: string[];
  dest?: string[];
  destType?: string;
}

export interface EcucSchema {
  format: string;
  version: number;
  sources?: Array<{ file: string; sha1?: string; modules?: string[] }>;
  definitions: Record<string, SchemaDefinition>;
  issues?: Record<string, unknown>;
}

export interface ContainerRecord {
  def: string;
  defRaw?: string;
  name: string;
  parent: string | null;
  file?: string;
  occurrences?: string[];
}

export interface ParamRecord {
  owner: string;
  def: string;
  value: string | null;
}

export interface RefRecord {
  owner: string;
  def: string;
  target: string;
  disambiguated?: boolean;
}

export interface EcucInstances {
  format: string;
  version: number;
  sources?: Array<{ file: string; sha1?: string }>;
  containers: Record<string, ContainerRecord>;
  params: ParamRecord[];
  refs: RefRecord[];
  issues?: Record<string, unknown>;
}

/**
 * Declarative cross-module consistency rule (inspired by ecuc-edits).
 * Example: CanNmChannelConfig exists -> via CanNmComMNetworkHandleRef -> ComMNmVariant == FULL
 */
export interface LinkRule {
  id: string;
  name: string;
  enabled?: boolean;
  severity?: "error" | "warning";
  sourceDef: string; // Full def path or trailing short name (e.g. "CanNmChannelConfig")
  targetDef: string;
  when:
    | { kind: "exists" }
    | { kind: "param"; param: string; value: string };
  via:
    | { kind: "ref"; refName: string }
    | { kind: "self" };
  then: Array<
    | { do: "paramEquals"; param: string; value: string }
    | { do: "paramPresent"; param: string }
    | { do: "childExists"; childDef: string }
  >;
  suggestion?: string;
}

export interface UniqueConstraint {
  id: string;
  /** Container definition short name or full def path (e.g. "DcmDspDid") */
  def: string;
  /** One or more fields forming the unique/primary key. Prefix '@' for ref target (e.g. "@CanNmComMNetworkHandleRef"), or "shortName" for container name. */
  fields: string[];
  /** Scope where uniqueness holds: global, module, or parent container */
  scope: "global" | "module" | "parent";
  severity?: "error" | "warning";
  /** Provenance: e.g. "confrules:SYMBOLIC-NAME-VALUE", "autosar-spec", "manual" */
  source?: string;
  enabled?: boolean;
  description?: string;
}

export interface CrossDefUniqueNameGroup {
  id: string;
  /** Container defs whose SHORT-NAMEs must be mutually unique within the same module */
  defs: string[];
  scope: "module" | "global";
  severity?: "error" | "warning";
  source?: string;
  description?: string;
}

export interface AqlRule {
  id: string;
  name: string;
  enabled?: boolean;
  severity?: "error" | "warning" | "info";
  /** Optional container def filter so `validate(scope='changed')` only runs relevant AQL rules */
  targetDefs?: string[];
  /** Read-only AQL SELECT returning violating rows (each row should project `uid` or `path`) */
  violationQuery: string;
  message: string;
  source?: string;
  suggestion?: string;
  waiverReason?: string;
}

export interface RulesConfig {
  version: number;
  junctionDefs?: string[]; // e.g. ["Pdu"] — traversed across modules in trace_chain
  hubThreshold?: number;   // High in-degree shared objects (e.g. SessionRow) stop reverse expansion
  protectedFilePatterns?: string[]; // Regex patterns for generated/protected ARXML files (e.g. "_Prot_", "_gen_")
  uniqueKeys?: UniqueConstraint[];
  crossDefUniqueNames?: CrossDefUniqueNameGroup[];
  rules: LinkRule[];
  aqlRules?: AqlRule[];
}

export interface AncestorMaterialization {
  path: string;
  def: string;
  name: string;
  xmlMeta?: {
    elementTag: "ECUC-MODULE-CONFIGURATION-VALUES" | "ECUC-CONTAINER-VALUE";
    defDest: "ECUC-MODULE-DEF" | "ECUC-PARAM-CONF-CONTAINER-DEF" | "ECUC-CHOICE-CONTAINER-DEF";
    childrenWrapperTag: "CONTAINERS" | "SUB-CONTAINERS";
    arPackageSegments?: string[];
  };
}

export type FilePlacementMode = "auto" | "allow_split" | "strict_existing_parent";

export interface FileCandidateScore {
  file: string;
  siblingCount: number;
  refAffinityCount: number;
  hasParent: boolean;
  protected: boolean;
  score: number;
}

export interface WritePlan {
  targetFile: string;
  reason:
    | "explicit"
    | "ref_affinity"
    | "sibling_majority"
    | "clone_source"
    | "parent_occurrence"
    | "module_primary"
    | "fallback";
  confidence: "explicit" | "high" | "medium" | "ambiguous";
  isNewFile: boolean;
  isProtectedFile: boolean;
  ancestorsToMaterialize: AncestorMaterialization[];
  affectedFiles: string[];
  candidates?: FileCandidateScore[];
  warnings: string[];
}

export type SemanticOp =
  | {
      type: "set_param";
      owner: string;
      def: string;
      mode: "replace" | "add" | "remove";
      oldValues: Array<string | null>;
      newValues: Array<string | null>;
      xmlMeta?: { valueTag: string; defDest: string; valueKind: string };
      writePlan?: WritePlan;
      timestamp: string;
    }
  | {
      type: "set_ref";
      owner: string;
      def: string;
      mode: "replace" | "add" | "remove";
      oldTargets: string[];
      newTargets: string[];
      xmlMeta?: { valueTag: string; defDest: string; valueRefTag: string; valueRefDest: string };
      writePlan?: WritePlan;
      timestamp: string;
    }
  | {
      type: "update_node";
      owner: string;
      paramChanges: number;
      refChanges: number;
      summary: string[];
      xmlMeta?: {
        params: Array<{ def: string; valueTag: string; defDest: string }>;
        refs: Array<{ def: string; valueTag: string; defDest: string; valueRefTag: string; valueRefDest: string }>;
      };
      writePlan?: WritePlan;
      timestamp: string;
    }
  | {
      type: "create_container";
      path: string;
      record: ContainerRecord;
      createdPaths: string[];
      xmlMeta?: { elementTag: string; defDest: string; childrenWrapperTag: string };
      writePlan?: WritePlan;
      timestamp: string;
    }
  | {
      type: "rename_container";
      oldPath: string;
      newPath: string;
      renamedPaths: number;
      rewiredIncomingRefs: number;
      writePlan?: WritePlan;
      timestamp: string;
    }
  | {
      type: "delete_container";
      path: string;
      mode: "safe" | "detach";
      removedPaths: string[];
      detachedRefs: number;
      affectedFiles?: string[];
      timestamp: string;
    }
  | {
      type: "clone_subgraph";
      sourcePath: string;
      newRootPath: string;
      createdPaths: string[];
      writePlan?: WritePlan;
      timestamp: string;
    };

export interface Diagnostic {
  severity: "error" | "warning" | "info";
  code: string;
  path: string;
  uid?: string;
  member?: string;
  message: string;
  suggestion?: string;
}

export interface SaveResult {
  newRevision: string;
  affectedFiles: string[];
  opsFile?: string;
  writebackOutput?: string;
  reparsed?: boolean;
  message: string;
}

export interface ReparseResult {
  command: string;
  durationMs: number;
  output: string;
}

export interface ProjectBackend {
  readonly projectName: string;
  readonly readOnly: boolean;
  readonly watchPaths?: string[];
  load(): Promise<{
    schema: EcucSchema;
    instances: EcucInstances;
    revision: string;
  }>;
  save(payload: {
    updatedInstances: EcucInstances;
    ops: SemanticOp[];
    baseRevision: string;
  }): Promise<SaveResult>;
  reparse?(): Promise<ReparseResult>;
  getDiskRevision?(): Promise<string | undefined>;
  externalValidate?(scopePaths?: string[]): Promise<Diagnostic[]>;
}
