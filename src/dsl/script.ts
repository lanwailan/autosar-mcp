import type { Diagnostic, FilePlacementMode, WritePlan } from "../backend/types.js";
import type { EcucWorkspaceStore, RefUpdateSpec } from "../core/store.js";
import { AqlSyntaxError, TokenCursor, tokenizeAql } from "./lexer.js";
import { evalBoolExpr, matchContainersByFrom, parseBoolExpr, type BoolExpr } from "./query.js";

// ---------------------------------------------------------------------------
// AST Types for AQL Transactional DML Scripts (`exec_aql`)
// ---------------------------------------------------------------------------

interface FileClause {
  targetFile: string;
  placementMode: FilePlacementMode;
  allowProtectedFile: boolean;
}

type NodeRef =
  | { kind: "var"; name: string }
  | { kind: "literal"; value: string }; // uid, ARPath, or unique container name

type ParamScalarOrVar = string | { kind: "var"; name: string };

type ParamExprValue =
  | string
  | { kind: "var"; name: string }
  | ParamScalarOrVar[]
  | null
  | { kind: "next_free"; defName: string; fieldName: string };

type Assignment =
  | { kind: "param"; op: "SET" | "ADD" | "REMOVE"; name: string; value: ParamExprValue }
  | { kind: "ref"; op: "SET" | "ADD" | "REMOVE"; name: string; targets: NodeRef[] | null };

type ScriptStmt =
  | {
      kind: "find";
      line: number;
      assignVar: string;
      defName: string;
      moduleName?: string;
      where?: BoolExpr;
      first: boolean;
    }
  | {
      kind: "create";
      line: number;
      assignVar?: string;
      defName: string;
      shortName: string;
      parent: NodeRef;
      fillDefaults: boolean;
      ignorePolicy: boolean;
      fileClause?: FileClause;
      assignments: Assignment[];
    }
  | {
      kind: "clone";
      line: number;
      assignVar?: string;
      source: NodeRef;
      newShortName: string;
      parent?: NodeRef;
      alsoClone: NodeRef[];
      nameReplacements: Record<string, string>;
      refReplacements: Array<{ from: NodeRef; to: NodeRef }>;
      fileClause?: FileClause;
      assignments: Assignment[];
    }
  | {
      kind: "update";
      line: number;
      target: { kind: "node"; ref: NodeRef } | { kind: "selector"; defName: string; moduleName?: string; where?: BoolExpr; all: boolean };
      assignments: Assignment[];
      fileClause?: FileClause;
      ignorePolicy: boolean;
    }
  | {
      kind: "rename";
      line: number;
      assignVar?: string;
      target: NodeRef;
      newShortName: string;
      newParent?: NodeRef;
    }
  | {
      kind: "delete";
      line: number;
      target: { kind: "node"; ref: NodeRef } | { kind: "selector"; defName: string; moduleName?: string; where: BoolExpr };
      mode: "safe" | "detach";
    };

// ---------------------------------------------------------------------------
// Recursive Descent Parser for AQL DML Scripts
// ---------------------------------------------------------------------------

function parseNodeRef(c: TokenCursor): NodeRef {
  const t = c.peek();
  if (t.type === "VAR") {
    c.next();
    return { kind: "var", name: t.value };
  }
  if (t.type === "IDENT" || t.type === "PATH" || t.type === "STRING") {
    c.next();
    return { kind: "literal", value: t.value };
  }
  throw new AqlSyntaxError(`Expected node uid, $var, ARPath, or name, got '${t.value || "EOF"}'`, t.line, t.col);
}

function parseScalarValue(c: TokenCursor): string | null {
  const t = c.peek();
  if (t.type === "STRING" || t.type === "PATH" || t.type === "NUMBER") {
    c.next();
    return t.value;
  }
  if (t.type === "OP" && t.value === "-" && c.peek(1).type === "NUMBER") {
    c.next();
    return `-${c.next().value}`;
  }
  if (t.type === "IDENT") {
    if (t.upper === "NULL") {
      c.next();
      return null;
    }
    if (t.upper === "TRUE") {
      c.next();
      return "true";
    }
    if (t.upper === "FALSE") {
      c.next();
      return "false";
    }
    c.next();
    return t.value;
  }
  throw new AqlSyntaxError(`Expected parameter value, got '${t.value || "EOF"}'`, t.line, t.col);
}

function parseParamValueOrArray(c: TokenCursor): ParamExprValue {
  if (c.isKw("NEXT_FREE") && c.isPunct("(", 1)) {
    c.next(); // NEXT_FREE
    c.expectPunct("(");
    const defName = c.expectIdent("container def name").value;
    c.expectPunct(",");
    const fieldName = c.expectIdent("param field name").value;
    c.expectPunct(")");
    return { kind: "next_free", defName, fieldName };
  }
  if (c.peek().type === "VAR") {
    return { kind: "var", name: c.next().value };
  }
  if (c.matchPunct("[")) {
    const arr: ParamScalarOrVar[] = [];
    if (!c.isPunct("]")) {
      do {
        if (c.peek().type === "VAR") {
          arr.push({ kind: "var", name: c.next().value });
        } else {
          const v = parseScalarValue(c);
          if (v !== null) arr.push(v);
        }
      } while (c.matchPunct(","));
    }
    c.expectPunct("]");
    return arr;
  }
  return parseScalarValue(c);
}

function resolveParamExpr(
  store: EcucWorkspaceStore,
  val: ParamExprValue,
  vars: Map<string, string>,
  scopeNode?: string
): string | string[] | null {
  if (val === null) return null;
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    return val.map((item) => {
      if (typeof item === "string") return item;
      const v = vars.get(item.name);
      if (!v) throw new Error(`Undefined AQL variable '${item.name}'.`);
      return v;
    });
  }
  if (val.kind === "next_free") {
    return store.suggestNextFreeId(val.defName, val.fieldName, scopeNode);
  }
  const v = vars.get(val.name);
  if (!v) throw new Error(`Undefined AQL variable '${val.name}'.`);
  return v;
}

/**
 * SQL-habit auto-tolerance: if an Agent writes `SET RefName = $target` (using `=` instead of `->`),
 * consult the container's schema definition — if `name` is actually an ECUC reference, automatically
 * normalize it into a `ref` assignment so SQL muscle memory works seamlessly!
 */
function normalizeAssignmentBySchema(
  store: EcucWorkspaceStore,
  containerDefId: string | undefined,
  a: Assignment
): Assignment {
  if (a.kind !== "param" || !containerDefId) return a;
  const resolved = store.currentIndex.resolveMemberDef(containerDefId, a.name, ["param", "ref"]);
  if (!resolved || resolved.def.kind !== "ref") return a;

  // Convert ParamExprValue -> NodeRef[] | null
  if (a.value === null) {
    return { kind: "ref", op: a.op, name: a.name, targets: null };
  }
  if (typeof a.value === "string") {
    return { kind: "ref", op: a.op, name: a.name, targets: [{ kind: "literal", value: a.value }] };
  }
  if (Array.isArray(a.value)) {
    const targets: NodeRef[] = a.value.map((item) =>
      typeof item === "string" ? { kind: "literal", value: item } : { kind: "var", name: item.name }
    );
    return { kind: "ref", op: a.op, name: a.name, targets };
  }
  if (a.value.kind === "var") {
    return { kind: "ref", op: a.op, name: a.name, targets: [{ kind: "var", name: a.value.name }] };
  }
  return a;
}

function parseRefTargetOrArray(c: TokenCursor): NodeRef[] | null {
  if (c.isKw("NULL")) {
    c.next();
    return null;
  }
  if (c.matchPunct("[")) {
    const arr: NodeRef[] = [];
    if (!c.isPunct("]")) {
      do {
        arr.push(parseNodeRef(c));
      } while (c.matchPunct(","));
    }
    c.expectPunct("]");
    return arr;
  }
  return [parseNodeRef(c)];
}

function parseFileClause(c: TokenCursor): FileClause | undefined {
  if (!c.matchKw("IN")) return undefined;
  let allowProtectedFile = false;
  let placementMode: FilePlacementMode = "auto";
  if (c.matchKw("FORCE")) allowProtectedFile = true;
  else if (c.matchKw("STRICT")) placementMode = "strict_existing_parent";
  else if (c.matchKw("SPLIT")) placementMode = "allow_split";
  c.expectKw("FILE");
  const fTok = c.peek();
  if (fTok.type !== "STRING") {
    throw new AqlSyntaxError("Expected quoted file path after FILE", fTok.line, fTok.col);
  }
  c.next();
  return { targetFile: fTok.value, placementMode, allowProtectedFile };
}

function parseAssignments(c: TokenCursor): Assignment[] {
  const out: Assignment[] = [];
  while (c.isKw("SET") || c.isKw("ADD") || c.isKw("REMOVE")) {
    const op = c.next().upper as "SET" | "ADD" | "REMOVE";
    do {
      const name = c.expectIdent("parameter or reference name").value;
      if (c.matchOp("->")) {
        const targets = parseRefTargetOrArray(c);
        out.push({ kind: "ref", op, name, targets });
      } else if (c.matchOp("=")) {
        const value = parseParamValueOrArray(c);
        out.push({ kind: "param", op, name, value });
      } else {
        const t = c.peek();
        throw new AqlSyntaxError(`Expected '=' (param) or '->' (ref) after '${name}'`, t.line, t.col);
      }
    } while (c.matchPunct(","));
  }
  return out;
}

function parseScript(source: string): ScriptStmt[] {
  const c = new TokenCursor(tokenizeAql(source));
  const stmts: ScriptStmt[] = [];

  while (!c.eof()) {
    while (c.matchPunct(";")) {
      // skip empty statements
    }
    if (c.eof()) break;

    const startTok = c.peek();
    let assignVar: string | undefined;
    if (startTok.type === "VAR") {
      assignVar = c.next().value;
      c.expectOp("=");
    }

    const kwTok = c.peek();
    if (kwTok.type !== "IDENT") {
      throw new AqlSyntaxError(
        `Expected statement keyword (FIND, CREATE, CLONE, UPDATE, RENAME, DELETE), got '${kwTok.value || "EOF"}'`,
        kwTok.line,
        kwTok.col
      );
    }

    switch (kwTok.upper) {
      case "FIND": {
        if (!assignVar) {
          throw new AqlSyntaxError("FIND statement must assign to a variable, e.g. `$x = FIND DcmDspDid WHERE ...;`", kwTok.line, kwTok.col);
        }
        c.next();
        const first = c.matchKw("FIRST");
        let moduleName: string | undefined;
        let defName = c.expectIdent("container definition or module").value;
        if (c.matchPunct(".")) {
          moduleName = defName;
          defName = c.matchOp("*") ? "*" : c.expectIdent("container definition").value;
        }
        let where: BoolExpr | undefined;
        if (c.matchKw("WHERE")) where = parseBoolExpr(c);
        let limitFirst = first;
        if (c.matchKw("LIMIT")) {
          const n = Number(c.next().value);
          if (n === 1) limitFirst = true;
        }
        stmts.push({ kind: "find", line: kwTok.line, assignVar, defName, moduleName, where, first: limitFirst });
        break;
      }

      case "CREATE": {
        c.next();
        const defName = c.expectIdent("container definition name").value;
        const shortName = c.expectIdent("new container SHORT-NAME").value;
        c.expectKw("UNDER");
        const parent = parseNodeRef(c);
        let fillDefaults = false;
        let ignorePolicy = false;
        let fileClause: FileClause | undefined;

        while (c.isKw("WITH") || c.isKw("IN") || c.isKw("IGNORE")) {
          if (c.matchKw("WITH")) {
            c.expectKw("DEFAULTS");
            fillDefaults = true;
          } else if (c.matchKw("IGNORE")) {
            c.expectKw("POLICY");
            ignorePolicy = true;
          } else {
            fileClause = parseFileClause(c);
          }
        }
        const assignments = parseAssignments(c);
        stmts.push({
          kind: "create",
          line: kwTok.line,
          assignVar,
          defName,
          shortName,
          parent,
          fillDefaults,
          ignorePolicy,
          fileClause,
          assignments,
        });
        break;
      }

      case "CLONE": {
        c.next();
        const sourceRef = parseNodeRef(c);
        c.expectKw("AS");
        const newShortName = c.expectIdent("cloned container SHORT-NAME").value;
        let parent: NodeRef | undefined;
        const alsoClone: NodeRef[] = [];
        const nameReplacements: Record<string, string> = {};
        const refReplacements: Array<{ from: NodeRef; to: NodeRef }> = [];
        let fileClause: FileClause | undefined;

        while (c.isKw("UNDER") || c.isKw("ALSO") || c.isKw("REPLACE") || c.isKw("IN")) {
          if (c.matchKw("UNDER")) {
            parent = parseNodeRef(c);
          } else if (c.matchKw("ALSO")) {
            c.expectPunct("(");
            if (!c.isPunct(")")) {
              do {
                alsoClone.push(parseNodeRef(c));
              } while (c.matchPunct(","));
            }
            c.expectPunct(")");
          } else if (c.matchKw("REPLACE")) {
            if (c.matchKw("NAME")) {
              do {
                const from = c.next();
                if (from.type !== "STRING") throw new AqlSyntaxError("Expected quoted string in REPLACE NAME", from.line, from.col);
                c.expectOp("->");
                const to = c.next();
                if (to.type !== "STRING") throw new AqlSyntaxError("Expected quoted string in REPLACE NAME", to.line, to.col);
                nameReplacements[from.value] = to.value;
              } while (c.matchPunct(","));
            } else if (c.matchKw("REF")) {
              do {
                const from = parseNodeRef(c);
                c.expectOp("->");
                const to = parseNodeRef(c);
                refReplacements.push({ from, to });
              } while (c.matchPunct(","));
            } else {
              const t = c.peek();
              throw new AqlSyntaxError("Expected NAME or REF after REPLACE", t.line, t.col);
            }
          } else {
            fileClause = parseFileClause(c);
          }
        }
        const assignments = parseAssignments(c);
        stmts.push({
          kind: "clone",
          line: kwTok.line,
          assignVar,
          source: sourceRef,
          newShortName,
          parent,
          alsoClone,
          nameReplacements,
          refReplacements,
          fileClause,
          assignments,
        });
        break;
      }

      case "UPDATE": {
        if (assignVar) throw new AqlSyntaxError("UPDATE does not return a single variable", kwTok.line, kwTok.col);
        c.next();
        const all = c.matchKw("ALL");
        let target:
          | { kind: "node"; ref: NodeRef }
          | { kind: "selector"; defName: string; moduleName?: string; where?: BoolExpr; all: boolean };

        const t = c.peek();
        if (t.type === "VAR" || t.type === "PATH" || (t.type === "IDENT" && /^n\d+$/.test(t.value))) {
          target = { kind: "node", ref: parseNodeRef(c) };
        } else {
          let moduleName: string | undefined;
          let defName = c.expectIdent("container definition or node uid").value;
          if (c.matchPunct(".")) {
            moduleName = defName;
            defName = c.matchOp("*") ? "*" : c.expectIdent("container definition").value;
          }
          target = { kind: "selector", defName, moduleName, all };
        }

        let fileClause: FileClause | undefined;
        let ignorePolicy = false;
        const assignments: Assignment[] = [];

        while (c.isKw("SET") || c.isKw("ADD") || c.isKw("REMOVE") || c.isKw("IN") || c.isKw("IGNORE")) {
          if (c.isKw("IN")) fileClause = parseFileClause(c);
          else if (c.matchKw("IGNORE")) {
            c.expectKw("POLICY");
            ignorePolicy = true;
          } else {
            assignments.push(...parseAssignments(c));
          }
        }

        if (c.matchKw("WHERE")) {
          if (target.kind !== "selector") {
            throw new AqlSyntaxError("WHERE clause is only valid when updating by container definition name", c.peek().line, c.peek().col);
          }
          target.where = parseBoolExpr(c);
        } else if (target.kind === "selector" && !target.all) {
          throw new AqlSyntaxError(
            `Safety guardrail: UPDATE ${target.defName} without WHERE is blocked. Add a WHERE clause, use a specific uid/$var, or write 'UPDATE ALL ${target.defName} ...'.`,
            kwTok.line,
            kwTok.col
          );
        }

        if (assignments.length === 0) {
          throw new AqlSyntaxError("UPDATE requires at least one SET, ADD, or REMOVE assignment", kwTok.line, kwTok.col);
        }

        stmts.push({ kind: "update", line: kwTok.line, target, assignments, fileClause, ignorePolicy });
        break;
      }

      case "RENAME": {
        c.next();
        const target = parseNodeRef(c);
        c.expectKw("TO");
        const newShortName = c.expectIdent("new SHORT-NAME").value;
        let newParent: NodeRef | undefined;
        if (c.matchKw("UNDER")) newParent = parseNodeRef(c);
        stmts.push({ kind: "rename", line: kwTok.line, assignVar, target, newShortName, newParent });
        break;
      }

      case "DELETE": {
        if (assignVar) throw new AqlSyntaxError("DELETE cannot be assigned to a variable", kwTok.line, kwTok.col);
        c.next();
        let target:
          | { kind: "node"; ref: NodeRef }
          | { kind: "selector"; defName: string; moduleName?: string; where: BoolExpr };

        const t = c.peek();
        if (t.type === "VAR" || t.type === "PATH" || (t.type === "IDENT" && /^n\d+$/.test(t.value))) {
          target = { kind: "node", ref: parseNodeRef(c) };
        } else {
          let moduleName: string | undefined;
          let defName = c.expectIdent("container definition or node uid").value;
          if (c.matchPunct(".")) {
            moduleName = defName;
            defName = c.expectIdent("container definition").value;
          }
          if (!c.matchKw("WHERE")) {
            throw new AqlSyntaxError(
              `Safety guardrail: DELETE ${defName} requires a WHERE clause (or pass a specific uid/$var).`,
              kwTok.line,
              kwTok.col
            );
          }
          target = { kind: "selector", defName, moduleName, where: parseBoolExpr(c) };
        }

        let mode: "safe" | "detach" = "safe";
        if (c.matchKw("MODE")) {
          if (c.matchKw("DETACH")) mode = "detach";
          else if (c.matchKw("SAFE")) mode = "safe";
          else {
            const mt = c.peek();
            throw new AqlSyntaxError(`Expected SAFE or DETACH after MODE, got '${mt.value}'`, mt.line, mt.col);
          }
        } else if (c.matchKw("DETACH")) {
          mode = "detach";
        } else if (c.matchKw("SAFE")) {
          mode = "safe";
        }
        stmts.push({ kind: "delete", line: kwTok.line, target, mode });
        break;
      }

      default:
        throw new AqlSyntaxError(`Unknown AQL statement '${kwTok.value}'`, kwTok.line, kwTok.col);
    }

    if (!c.eof() && !c.matchPunct(";")) {
      const next = c.peek();
      throw new AqlSyntaxError(`Expected ';' after statement, got '${next.value}'`, next.line, next.col);
    }
  }

  return stmts;
}

// ---------------------------------------------------------------------------
// Atomic Transactional Executor
// ---------------------------------------------------------------------------

export interface ScriptStepSummary {
  step: number;
  line: number;
  kind: string;
  boundVar?: string;
  affectedUids: string[];
  writePlans: WritePlan[];
  note: string;
}

export interface AqlScriptResult {
  success: boolean;
  dryRun: boolean;
  statementsExecuted: number;
  variables: Record<string, string>; // $var -> uid
  steps: ScriptStepSummary[];
  writePlans: WritePlan[];
  diffLines: string[];
  diagnostics: Diagnostic[];
  error?: { step: number; line: number; message: string; rolledBack: boolean };
}

function resolveNodeRefValue(store: EcucWorkspaceStore, vars: Map<string, string>, ref: NodeRef): string {
  if (ref.kind === "var") {
    const val = vars.get(ref.name);
    if (!val) throw new Error(`Undefined AQL variable '${ref.name}'.`);
    return val;
  }
  const direct = store.currentIndex.resolvePath(ref.value);
  if (direct) return direct;

  // Fallback: match unique container SHORT-NAME across the project
  const matches: string[] = [];
  for (const [p, rec] of store.currentIndex.containers.entries()) {
    if (rec.name === ref.value) matches.push(p);
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous container name '${ref.value}' (${matches.length} matches). Use uid, ARPath, or $var = FIND ...;`
    );
  }
  return ref.value;
}

export async function executeAqlScript(
  store: EcucWorkspaceStore,
  source: string,
  dryRun = false
): Promise<AqlScriptResult> {
  const stmts = parseScript(source);
  if (stmts.length === 0) {
    throw new Error("AQL script contains no statements.");
  }

  const checkpoint = store.beginCheckpoint();
  const baseOpCount = store.pendingOpCount;
  const vars = new Map<string, string>();
  const steps: ScriptStepSummary[] = [];
  const allWritePlans: WritePlan[] = [];

  try {
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      const stepNum = i + 1;

      if (stmt.kind === "find") {
        const candidates = matchContainersByFrom(store.currentIndex, stmt.defName, stmt.moduleName);
        const matched = stmt.where
          ? candidates.filter((p) => evalBoolExpr(store, { n: p }, "n", stmt.where!))
          : candidates;
        if (matched.length === 0) {
          throw new Error(`FIND ${stmt.defName} matched 0 containers.`);
        }
        if (matched.length > 1 && !stmt.first) {
          throw new Error(
            `FIND ${stmt.defName} matched ${matched.length} containers (ambiguous). Narrow WHERE or use 'FIND FIRST ${stmt.defName} ...'.`
          );
        }
        const uid = store.currentIndex.getUid(matched[0])!;
        vars.set(stmt.assignVar, uid);
        steps.push({
          step: stepNum,
          line: stmt.line,
          kind: "FIND",
          boundVar: stmt.assignVar,
          affectedUids: [uid],
          writePlans: [],
          note: `${stmt.assignVar} = ${uid} (${matched[0]})`,
        });
      } else if (stmt.kind === "create") {
        const parentResolved = resolveNodeRefValue(store, vars, stmt.parent);
        const parentPath = store.currentIndex.resolvePath(parentResolved);
        const parentRec = parentPath ? store.currentIndex.containers.get(parentPath) : undefined;
        const childDef = parentRec
          ? store.currentIndex.resolveMemberDef(parentRec.def, stmt.defName, ["container", "choice"])
          : undefined;
        const params: Record<string, string | string[]> = {};
        const refs: Record<string, string | string[]> = {};
        for (const rawA of stmt.assignments) {
          const a = normalizeAssignmentBySchema(store, childDef?.id, rawA);
          if (a.op !== "SET") throw new Error("CREATE only supports SET assignments.");
          if (a.kind === "param") {
            const rv = resolveParamExpr(store, a.value, vars, parentResolved);
            if (rv !== null) params[a.name] = rv;
          } else {
            if (a.targets !== null) {
              const resolvedTargets = a.targets.map((r) => resolveNodeRefValue(store, vars, r));
              refs[a.name] = resolvedTargets.length === 1 ? resolvedTargets[0] : resolvedTargets;
            }
          }
        }
        const res = store.createContainer({
          parentUidOrPath: parentResolved,
          defName: stmt.defName,
          shortName: stmt.shortName,
          params,
          refs,
          fillDefaults: stmt.fillDefaults,
          ignorePolicy: stmt.ignorePolicy,
          targetFile: stmt.fileClause?.targetFile,
          placementMode: stmt.fileClause?.placementMode,
          allowProtectedFile: stmt.fileClause?.allowProtectedFile,
        });
        if (stmt.assignVar) vars.set(stmt.assignVar, res.uid);
        allWritePlans.push(res.writePlan);
        steps.push({
          step: stepNum,
          line: stmt.line,
          kind: "CREATE",
          boundVar: stmt.assignVar,
          affectedUids: [res.uid],
          writePlans: [res.writePlan],
          note: `Created ${res.uid} (${res.path}) -> ${res.writePlan.targetFile}`,
        });
      } else if (stmt.kind === "clone") {
        const srcResolved = resolveNodeRefValue(store, vars, stmt.source);
        const parentResolved = stmt.parent ? resolveNodeRefValue(store, vars, stmt.parent) : undefined;
        const alsoUids = stmt.alsoClone.map((r) => resolveNodeRefValue(store, vars, r));
        const refRep: Record<string, string> = {};
        for (const rr of stmt.refReplacements) {
          refRep[resolveNodeRefValue(store, vars, rr.from)] = resolveNodeRefValue(store, vars, rr.to);
        }

        // Single-value param SETs (including NEXT_FREE) apply directly via paramOverrides before UNIQUE check
        const srcPath = store.currentIndex.resolvePath(srcResolved);
        const srcDefId = srcPath ? store.currentIndex.containers.get(srcPath)?.def : undefined;
        const paramOverrides: Record<string, string> = {};
        const postAssignments: Assignment[] = [];
        for (const rawA of stmt.assignments) {
          const a = normalizeAssignmentBySchema(store, srcDefId, rawA);
          if (a.kind === "param" && a.op === "SET") {
            const rv = resolveParamExpr(store, a.value, vars, srcResolved);
            if (typeof rv === "string") {
              paramOverrides[a.name] = rv;
              continue;
            }
          }
          postAssignments.push(a);
        }

        const res = store.cloneSubgraph(srcResolved, {
          newShortName: stmt.newShortName,
          targetParentUidOrPath: parentResolved,
          nameReplacements: stmt.nameReplacements,
          paramOverrides,
          refReplacements: refRep,
          alsoCloneUids: alsoUids,
          targetFile: stmt.fileClause?.targetFile,
          placementMode: stmt.fileClause?.placementMode,
          allowProtectedFile: stmt.fileClause?.allowProtectedFile,
        });

        for (const a of postAssignments) {
          if (a.kind === "param") {
            const mode = a.op === "SET" ? "replace" : a.op === "ADD" ? "add" : "remove";
            const rv = resolveParamExpr(store, a.value, vars, res.uid);
            store.setParam(res.uid, a.name, rv, mode);
          } else {
            const mode = a.op === "SET" ? "replace" : a.op === "ADD" ? "add" : "remove";
            const targets = a.targets ? a.targets.map((r) => resolveNodeRefValue(store, vars, r)) : null;
            store.setRef(res.uid, a.name, targets, mode);
          }
        }

        if (stmt.assignVar) vars.set(stmt.assignVar, res.uid);
        allWritePlans.push(res.writePlan);
        steps.push({
          step: stepNum,
          line: stmt.line,
          kind: "CLONE",
          boundVar: stmt.assignVar,
          affectedUids: res.created.map((c) => c.uid),
          writePlans: [res.writePlan],
          note: `Cloned ${res.created.length} container(s) -> ${res.uid} (${res.path}) in ${res.writePlan.targetFile}`,
        });
      } else if (stmt.kind === "update") {
        let targetPaths: string[];
        if (stmt.target.kind === "node") {
          const resolved = resolveNodeRefValue(store, vars, stmt.target.ref);
          const p = store.currentIndex.resolvePath(resolved);
          if (!p) throw new Error(`Target node '${resolved}' not found.`);
          targetPaths = [p];
        } else {
          const candidates = matchContainersByFrom(store.currentIndex, stmt.target.defName, stmt.target.moduleName);
          targetPaths = stmt.target.where
            ? candidates.filter((p) => evalBoolExpr(store, { n: p }, "n", stmt.target.kind === "selector" ? stmt.target.where! : undefined!))
            : candidates;
          if (targetPaths.length === 0) {
            throw new Error(`UPDATE ${stmt.target.defName} matched 0 containers.`);
          }
        }

        const stepWritePlans: WritePlan[] = [];
        const affectedUids: string[] = [];
        for (const tp of targetPaths) {
          const uid = store.currentIndex.getUid(tp)!;
          affectedUids.push(uid);

          // Split SET into batch updateNode, and ADD/REMOVE into setParam/setRef (with schema-aware '=' tolerance for refs)
          const tpDefId = store.currentIndex.containers.get(tp)?.def;
          const batchParams: Record<string, string | string[] | null> = {};
          const batchRefs: Record<string, RefUpdateSpec> = {};
          const extraOps: Assignment[] = [];

          for (const rawA of stmt.assignments) {
            const a = normalizeAssignmentBySchema(store, tpDefId, rawA);
            if (a.kind === "param") {
              if (a.op === "SET") batchParams[a.name] = resolveParamExpr(store, a.value, vars, tp);
              else extraOps.push(a);
            } else {
              const mode = a.op === "SET" ? "replace" : a.op === "ADD" ? "add" : "remove";
              const targets = a.targets ? a.targets.map((r) => resolveNodeRefValue(store, vars, r)) : null;
              if (targets === null) batchRefs[a.name] = null;
              else batchRefs[a.name] = { mode, targets };
            }
          }

          if (Object.keys(batchParams).length > 0 || Object.keys(batchRefs).length > 0) {
            const uRes = store.updateNode(tp, {
              params: batchParams,
              refs: batchRefs,
              targetFile: stmt.fileClause?.targetFile,
              placementMode: stmt.fileClause?.placementMode,
              allowProtectedFile: stmt.fileClause?.allowProtectedFile,
              ignorePolicy: stmt.ignorePolicy,
            });
            stepWritePlans.push(uRes.writePlan);
            allWritePlans.push(uRes.writePlan);
          }

          for (const a of extraOps) {
            if (a.kind === "param") {
              const mode = a.op === "ADD" ? "add" : "remove";
              const pRes = store.setParam(tp, a.name, resolveParamExpr(store, a.value, vars, tp), mode, stmt.ignorePolicy, {
                targetFile: stmt.fileClause?.targetFile,
                placementMode: stmt.fileClause?.placementMode,
                allowProtectedFile: stmt.fileClause?.allowProtectedFile,
              });
              stepWritePlans.push(pRes.writePlan);
              allWritePlans.push(pRes.writePlan);
            }
          }
        }

        steps.push({
          step: stepNum,
          line: stmt.line,
          kind: "UPDATE",
          affectedUids,
          writePlans: stepWritePlans,
          note: `Updated ${affectedUids.length} container(s)`,
        });
      } else if (stmt.kind === "rename") {
        const target = resolveNodeRefValue(store, vars, stmt.target);
        const newParent = stmt.newParent ? resolveNodeRefValue(store, vars, stmt.newParent) : undefined;
        const res = store.renameNode(target, stmt.newShortName, newParent);
        if (stmt.assignVar) vars.set(stmt.assignVar, res.uid);
        steps.push({
          step: stepNum,
          line: stmt.line,
          kind: "RENAME",
          boundVar: stmt.assignVar,
          affectedUids: [res.uid],
          writePlans: [],
          note: `Renamed ${res.uid} -> ${res.newPath ?? res.path} (${res.rewiredIncomingRefs ?? 0} incoming ref(s) rewired)`,
        });
      } else if (stmt.kind === "delete") {
        let targets: string[];
        if (stmt.target.kind === "node") {
          targets = [resolveNodeRefValue(store, vars, stmt.target.ref)];
        } else {
          const candidates = matchContainersByFrom(store.currentIndex, stmt.target.defName, stmt.target.moduleName);
          targets = candidates.filter((p) => evalBoolExpr(store, { n: p }, "n", stmt.target.kind === "selector" ? stmt.target.where : undefined!));
          if (targets.length === 0) throw new Error(`DELETE ${stmt.target.defName} matched 0 containers.`);
        }
        const affectedUids: string[] = [];
        for (const t of targets) {
          const del = store.deleteNode(t, stmt.mode);
          if (!del.deleted) {
            throw new Error(del.reason);
          }
          affectedUids.push(t);
        }
        steps.push({
          step: stepNum,
          line: stmt.line,
          kind: "DELETE",
          affectedUids,
          writePlans: [],
          note: `Deleted ${affectedUids.length} subtree(s) (mode=${stmt.mode})`,
        });
      }
    }

    const diff = store.formatDiff();
    const scriptDiffLines = diff.lines.slice(baseOpCount);
    const validation = await store.validate("changed");

    if (dryRun) {
      store.restoreCheckpoint(checkpoint);
    }

    return {
      success: true,
      dryRun,
      statementsExecuted: stmts.length,
      variables: Object.fromEntries(vars.entries()),
      steps,
      writePlans: allWritePlans,
      diffLines: scriptDiffLines,
      diagnostics: validation.diagnostics,
    };
  } catch (err) {
    // Atomic rollback: restore entire workspace to pre-script state!
    store.restoreCheckpoint(checkpoint);
    const failedStep = steps.length + 1;
    const failedLine = stmts[steps.length]?.line ?? 1;
    return {
      success: false,
      dryRun,
      statementsExecuted: steps.length,
      variables: Object.fromEntries(vars.entries()),
      steps,
      writePlans: allWritePlans,
      diffLines: [],
      diagnostics: [],
      error: {
        step: failedStep,
        line: failedLine,
        message: err instanceof Error ? err.message : String(err),
        rolledBack: true,
      },
    };
  }
}
