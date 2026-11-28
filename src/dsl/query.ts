import type { EcucIndex } from "../core/index.js";
import { shortNameOf } from "../core/index.js";
import type { EcucWorkspaceStore } from "../core/store.js";
import { formatParamDisplay, parseNumeric } from "../core/validator.js";
import { AqlSyntaxError, TokenCursor, tokenizeAql } from "./lexer.js";

// ---------------------------------------------------------------------------
// AST Types for AQL Queries (SELECT ... FROM ... JOIN ... WHERE ... GROUP BY ... HAVING ...)
// ---------------------------------------------------------------------------

export type Expr =
  | { kind: "literal"; value: string | number | boolean | null }
  | { kind: "prop"; alias: string; field: string }
  | { kind: "bareField"; field: string }
  | { kind: "func"; name: string; args: Expr[] }
  | { kind: "binop"; op: "+" | "-" | "*" | "/" | "%"; left: Expr; right: Expr }
  | { kind: "star" };

export type BoolExpr =
  | { kind: "and"; left: BoolExpr; right: BoolExpr }
  | { kind: "or"; left: BoolExpr; right: BoolExpr }
  | { kind: "not"; inner: BoolExpr }
  | { kind: "cmp"; op: "=" | "!=" | "<" | "<=" | ">" | ">=" | "LIKE" | "CONTAINS"; left: Expr; right: Expr }
  | { kind: "in"; left: Expr; values: Expr[]; negated: boolean }
  | { kind: "between"; left: Expr; low: Expr; high: Expr; negated: boolean }
  | { kind: "isNull"; left: Expr; negated: boolean }
  | { kind: "truthy"; expr: Expr };

type JoinClause =
  | {
      kind: "nav";
      left: boolean;
      sourceAlias: string;
      via: string; // refName | "children" | "parent" | "incoming"
      alias: string;
    }
  | {
      kind: "sql";
      left: boolean;
      targetDef: string; // "*" | DefName
      targetModule?: string;
      alias: string;
      on: BoolExpr;
    };

interface SelectItem {
  expr: Expr;
  alias?: string;
}

interface OrderItem {
  expr: Expr;
  dir: "ASC" | "DESC";
}

interface SelectStmt {
  distinct: boolean;
  select: SelectItem[];
  fromDef: string; // "*" | "Module.*" | "DefName"
  fromModule?: string;
  fromAlias: string;
  joins: JoinClause[];
  where?: BoolExpr;
  groupBy: Expr[];
  having?: BoolExpr;
  orderBy: OrderItem[];
  limit: number;
  offset: number;
}

// ---------------------------------------------------------------------------
// Expression & WHERE Parser (reused by both `query_aql` and `exec_aql`)
// ---------------------------------------------------------------------------

export function parseExpr(c: TokenCursor): Expr {
  return parseAddExpr(c);
}

function parseAddExpr(c: TokenCursor): Expr {
  let left = parseMulExpr(c);
  while (c.isOp("+") || c.isOp("-")) {
    const op = c.next().value as "+" | "-";
    const right = parseMulExpr(c);
    left = { kind: "binop", op, left, right };
  }
  return left;
}

function parseMulExpr(c: TokenCursor): Expr {
  let left = parseAtomExpr(c);
  while (c.isOp("*") || c.isOp("/") || c.isOp("%")) {
    const op = c.next().value as "*" | "/" | "%";
    const right = parseAtomExpr(c);
    left = { kind: "binop", op, left, right };
  }
  return left;
}

function parseAtomExpr(c: TokenCursor): Expr {
  const t = c.peek();

  if (c.matchPunct("(")) {
    const inner = parseExpr(c);
    c.expectPunct(")");
    return inner;
  }

  if (t.type === "OP" && t.value === "*") {
    c.next();
    return { kind: "star" };
  }

  if (t.type === "STRING") {
    c.next();
    return { kind: "literal", value: t.value };
  }

  if (t.type === "PATH") {
    c.next();
    return { kind: "literal", value: t.value };
  }

  if (t.type === "NUMBER") {
    c.next();
    const num = parseNumeric(t.value);
    return { kind: "literal", value: num ?? t.value };
  }

  if (t.type === "OP" && t.value === "-" && c.peek(1).type === "NUMBER") {
    c.next();
    const numTok = c.next();
    const num = parseNumeric(numTok.value);
    return { kind: "literal", value: num !== null ? -num : `-${numTok.value}` };
  }

  if (t.type === "IDENT") {
    if (t.upper === "TRUE") {
      c.next();
      return { kind: "literal", value: true };
    }
    if (t.upper === "FALSE") {
      c.next();
      return { kind: "literal", value: false };
    }
    if (t.upper === "NULL") {
      c.next();
      return { kind: "literal", value: null };
    }

    const name = c.next().value;
    // Function call: FUNC(arg1, arg2)
    if (c.matchPunct("(")) {
      const args: Expr[] = [];
      if (!c.isPunct(")")) {
        do {
          args.push(parseExpr(c));
        } while (c.matchPunct(","));
      }
      c.expectPunct(")");
      return { kind: "func", name: name.toUpperCase(), args };
    }

    // Qualified property: alias.field
    if (c.matchPunct(".")) {
      const field = c.expectIdent("property name").value;
      return { kind: "prop", alias: name, field };
    }

    return { kind: "bareField", field: name };
  }

  throw new AqlSyntaxError(`Unexpected token '${t.value || "EOF"}' in expression`, t.line, t.col);
}

export function parseBoolExpr(c: TokenCursor): BoolExpr {
  let left = parseAndExpr(c);
  while (c.matchKw("OR")) {
    const right = parseAndExpr(c);
    left = { kind: "or", left, right };
  }
  return left;
}

function parseAndExpr(c: TokenCursor): BoolExpr {
  let left = parseNotExpr(c);
  while (c.matchKw("AND")) {
    const right = parseNotExpr(c);
    left = { kind: "and", left, right };
  }
  return left;
}

function isNextPredicateStart(c: TokenCursor): boolean {
  const t = c.peek();
  if (t.type === "OP" && ["=", "!=", "<>", "<", "<=", ">", ">=", "+", "-", "*", "/", "%"].includes(t.value)) {
    return true;
  }
  if (t.type === "IDENT" && ["IS", "NOT", "IN", "BETWEEN", "LIKE", "CONTAINS"].includes(t.upper)) {
    return true;
  }
  return false;
}

function parseNotExpr(c: TokenCursor): BoolExpr {
  if (c.matchKw("NOT")) {
    return { kind: "not", inner: parseNotExpr(c) };
  }

  // Disambiguate parenthesized boolean `(a = 1 OR b = 2)` vs parenthesized arithmetic `(a + b) > 10`
  if (c.isPunct("(")) {
    const saved = c.save();
    try {
      c.next(); // consume '('
      const innerBool = parseBoolExpr(c);
      c.expectPunct(")");
      if (!isNextPredicateStart(c)) {
        return innerBool;
      }
      // Followed by a comparison/arithmetic operator -> reparse as arithmetic expression!
      c.restore(saved);
    } catch {
      c.restore(saved);
    }
  }

  const left = parseExpr(c);

  // IS [NOT] NULL
  if (c.matchKw("IS")) {
    const negated = c.matchKw("NOT");
    c.expectKw("NULL");
    return { kind: "isNull", left, negated };
  }

  // [NOT] IN (...) / [NOT] BETWEEN a AND b / [NOT] LIKE / [NOT] CONTAINS
  const negated = c.matchKw("NOT");
  if (c.matchKw("IN")) {
    c.expectPunct("(");
    const values: Expr[] = [];
    if (!c.isPunct(")")) {
      do {
        values.push(parseExpr(c));
      } while (c.matchPunct(","));
    }
    c.expectPunct(")");
    return { kind: "in", left, values, negated };
  }
  if (c.matchKw("BETWEEN")) {
    const low = parseExpr(c);
    c.expectKw("AND");
    const high = parseExpr(c);
    return { kind: "between", left, low, high, negated };
  }
  if (c.matchKw("LIKE")) {
    const right = parseExpr(c);
    const cmp: BoolExpr = { kind: "cmp", op: "LIKE", left, right };
    return negated ? { kind: "not", inner: cmp } : cmp;
  }
  if (c.matchKw("CONTAINS")) {
    const right = parseExpr(c);
    const cmp: BoolExpr = { kind: "cmp", op: "CONTAINS", left, right };
    return negated ? { kind: "not", inner: cmp } : cmp;
  }
  if (negated) {
    const t = c.peek();
    throw new AqlSyntaxError("Expected IN, BETWEEN, LIKE, or CONTAINS after NOT", t.line, t.col);
  }

  // Standard comparison operators
  const opTok = c.peek();
  if (opTok.type === "OP" && ["=", "!=", "<>", "<", "<=", ">", ">="].includes(opTok.value)) {
    c.next();
    const normOp = (opTok.value === "<>" ? "!=" : opTok.value) as "=" | "!=" | "<" | "<=" | ">" | ">=";
    const right = parseExpr(c);
    return { kind: "cmp", op: normOp, left, right };
  }

  return { kind: "truthy", expr: left };
}

const CLAUSE_KEYWORDS = new Set([
  "FROM",
  "WHERE",
  "JOIN",
  "INNER",
  "LEFT",
  "OUTER",
  "ON",
  "GROUP",
  "HAVING",
  "ORDER",
  "LIMIT",
  "OFFSET",
]);

function parseSelect(source: string): SelectStmt {
  const c = new TokenCursor(tokenizeAql(source));
  c.expectKw("SELECT");
  const distinct = c.matchKw("DISTINCT");

  const select: SelectItem[] = [];
  do {
    const expr = parseExpr(c);
    let alias: string | undefined;
    if (c.matchKw("AS")) {
      alias = c.expectIdent("column alias").value;
    } else if (c.peek().type === "IDENT" && !CLAUSE_KEYWORDS.has(c.peek().upper)) {
      alias = c.next().value;
    }
    select.push({ expr, alias });
  } while (c.matchPunct(","));

  c.expectKw("FROM");
  let fromDef = "*";
  let fromModule: string | undefined;
  if (c.matchOp("*")) {
    fromDef = "*";
  } else {
    const first = c.expectIdent("container definition or module").value;
    if (c.matchPunct(".")) {
      fromModule = first;
      fromDef = c.matchOp("*") ? "*" : c.expectIdent("container definition").value;
    } else {
      fromDef = first;
    }
  }

  let fromAlias = "n";
  if (c.matchKw("AS")) {
    fromAlias = c.expectIdent("table alias").value;
  } else if (c.peek().type === "IDENT" && !CLAUSE_KEYWORDS.has(c.peek().upper)) {
    fromAlias = c.next().value;
  }

  const boundAliases = new Set<string>([fromAlias]);
  const joins: JoinClause[] = [];

  while (c.isKw("JOIN") || c.isKw("LEFT") || c.isKw("INNER")) {
    let isLeft = false;
    if (c.matchKw("LEFT")) {
      isLeft = true;
      c.matchKw("OUTER");
    } else {
      c.matchKw("INNER");
    }
    c.expectKw("JOIN");

    // Detect AQL navigation join: `JOIN <boundAlias>.<RefName|children|parent|incoming> [AS] <alias>`
    // vs Standard SQL join:       `JOIN [Module.]<TargetDef> [AS] <alias> ON <BoolExpr>`
    const firstTok = c.peek();
    const isNavJoin = firstTok.type === "IDENT" && boundAliases.has(firstTok.value) && c.isPunct(".", 1);

    if (isNavJoin) {
      const saved = c.save();
      const srcAlias = c.next().value;
      c.expectPunct(".");
      const via = c.expectIdent("ref name, 'children', 'parent', or 'incoming'").value;
      c.matchKw("AS");
      const alias = c.expectIdent("join alias").value;
      if (!c.isKw("ON")) {
        boundAliases.add(alias);
        joins.push({ kind: "nav", left: isLeft, sourceAlias: srcAlias, via, alias });
        continue;
      }
      // If followed by ON, user actually wrote `JOIN Module.Def alias ON ...` where Module happened to equal an alias!
      c.restore(saved);
    }

    // Standard SQL JOIN: `JOIN [Module.]TargetDef [AS] alias ON <BoolExpr>`
    let targetDef = "*";
    let targetModule: string | undefined;
    if (c.matchOp("*")) {
      targetDef = "*";
    } else {
      const head = c.expectIdent("join target container definition or module").value;
      if (c.matchPunct(".")) {
        targetModule = head;
        targetDef = c.matchOp("*") ? "*" : c.expectIdent("container definition").value;
      } else {
        targetDef = head;
      }
    }
    let alias = targetDef;
    if (c.matchKw("AS")) {
      alias = c.expectIdent("join alias").value;
    } else if (c.peek().type === "IDENT" && !CLAUSE_KEYWORDS.has(c.peek().upper)) {
      alias = c.next().value;
    }
    c.expectKw("ON");
    const on = parseBoolExpr(c);
    boundAliases.add(alias);
    joins.push({ kind: "sql", left: isLeft, targetDef, targetModule, alias, on });
  }

  let where: BoolExpr | undefined;
  if (c.matchKw("WHERE")) {
    where = parseBoolExpr(c);
  }

  const groupBy: Expr[] = [];
  if (c.matchKw("GROUP")) {
    c.expectKw("BY");
    do {
      groupBy.push(parseExpr(c));
    } while (c.matchPunct(","));
  }

  let having: BoolExpr | undefined;
  if (c.matchKw("HAVING")) {
    having = parseBoolExpr(c);
  }

  const orderBy: OrderItem[] = [];
  if (c.matchKw("ORDER")) {
    c.expectKw("BY");
    do {
      const expr = parseExpr(c);
      let dir: "ASC" | "DESC" = "ASC";
      if (c.matchKw("DESC")) dir = "DESC";
      else c.matchKw("ASC");
      orderBy.push({ expr, dir });
    } while (c.matchPunct(","));
  }

  let limit = 100;
  let offset = 0;
  if (c.matchKw("LIMIT")) {
    const t = c.next();
    const n = Number(t.value);
    if (!Number.isInteger(n) || n < 0) throw new AqlSyntaxError("LIMIT must be a non-negative integer", t.line, t.col);
    limit = Math.min(n, 500);
  }
  if (c.matchKw("OFFSET")) {
    const t = c.next();
    const n = Number(t.value);
    if (!Number.isInteger(n) || n < 0) throw new AqlSyntaxError("OFFSET must be a non-negative integer", t.line, t.col);
    offset = n;
  }

  c.matchPunct(";");
  if (!c.eof()) {
    const t = c.peek();
    throw new AqlSyntaxError(`Unexpected trailing token '${t.value}'`, t.line, t.col);
  }

  return { distinct, select, fromDef, fromModule, fromAlias, joins, where, groupBy, having, orderBy, limit, offset };
}

// ---------------------------------------------------------------------------
// Evaluator (shared with `exec_aql` WHERE evaluation)
// ---------------------------------------------------------------------------

export type BindingEnv = Record<string, string | null>; // alias -> ARPath | null

function readNodeProperty(
  store: EcucWorkspaceStore,
  arPath: string | null,
  field: string
): unknown {
  if (!arPath) return null;
  const idx = store.currentIndex;
  const rec = idx.containers.get(arPath);
  if (!rec) return null;

  switch (field) {
    case "uid":
      return idx.getUid(arPath) ?? null;
    case "name":
      return rec.name;
    case "path":
      return arPath;
    case "def":
      return rec.def;
    case "defName":
      return idx.defById.get(rec.def)?.name ?? shortNameOf(rec.def);
    case "module":
      return idx.getModuleName(arPath);
    case "parent":
      return rec.parent;
    case "parentUid":
      return rec.parent ? idx.getUid(rec.parent) ?? null : null;
    case "file":
      return rec.file ?? null;
    case "occurrences":
      return rec.occurrences && rec.occurrences.length > 0 ? rec.occurrences : rec.file ? [rec.file] : [];
    case "splitCount":
      return rec.occurrences ? rec.occurrences.length : rec.file ? 1 : 0;
    case "modified":
      return store.dirtyPaths.has(arPath);
    case "childCount":
      return (idx.childrenByParent.get(arPath) ?? []).length;
    case "refOutCount":
      return (idx.refsOut.get(arPath) ?? []).length;
    case "refInCount":
      return (idx.refsIn.get(arPath) ?? []).length;
  }

  // Check parameter values
  const matchingParams = (idx.paramsByOwner.get(arPath) ?? []).filter(
    (p) => shortNameOf(p.def) === field || p.def === field
  );
  if (matchingParams.length === 1) return matchingParams[0].value;
  if (matchingParams.length > 1) return matchingParams.map((p) => p.value);

  // Check outgoing references
  const matchingRefs = (idx.refsOut.get(arPath) ?? []).filter(
    (r) => r.refName === field || r.def === field
  );
  if (matchingRefs.length === 1) return matchingRefs[0].target;
  if (matchingRefs.length > 1) return matchingRefs.map((r) => r.target);

  return null;
}

function evalBinop(op: "+" | "-" | "*" | "/" | "%", lv: unknown, rv: unknown): number | null {
  if (lv === null || lv === undefined || rv === null || rv === undefined) return null;
  const a = typeof lv === "number" ? lv : parseNumeric(String(lv));
  const b = typeof rv === "number" ? rv : parseNumeric(String(rv));
  if (a === null || b === null) return null;
  if (op === "+") return a + b;
  if (op === "-") return a - b;
  if (op === "*") return a * b;
  if (op === "/") return b === 0 ? null : a / b;
  return b === 0 ? null : a % b;
}

export function evalExpr(
  store: EcucWorkspaceStore,
  env: BindingEnv,
  defaultAlias: string,
  expr: Expr
): unknown {
  const idx = store.currentIndex;
  switch (expr.kind) {
    case "literal":
      return expr.value;
    case "prop":
      return readNodeProperty(store, env[expr.alias] ?? null, expr.field);
    case "bareField":
      if (Object.prototype.hasOwnProperty.call(env, expr.field)) {
        return env[expr.field];
      }
      return readNodeProperty(store, env[defaultAlias] ?? null, expr.field);
    case "star":
      return readNodeProperty(store, env[defaultAlias] ?? null, "uid");
    case "binop":
      return evalBinop(
        expr.op,
        evalExpr(store, env, defaultAlias, expr.left),
        evalExpr(store, env, defaultAlias, expr.right)
      );
    case "func": {
      const resolveAliasPath = (arg?: Expr): string | null => {
        if (!arg) return env[defaultAlias] ?? null;
        if (arg.kind === "bareField" && Object.prototype.hasOwnProperty.call(env, arg.field)) {
          return env[arg.field] ?? null;
        }
        const v = evalExpr(store, env, defaultAlias, arg);
        return typeof v === "string" ? idx.resolvePath(v) ?? v : null;
      };

      switch (expr.name) {
        case "HAS_BROKEN_REF": {
          const p = resolveAliasPath(expr.args[0]);
          return Boolean(p && (idx.refsOut.get(p) ?? []).some((r) => !r.targetExists));
        }
        case "IS_SPLIT": {
          const p = resolveAliasPath(expr.args[0]);
          const rec = p ? idx.containers.get(p) : undefined;
          return Boolean(rec?.occurrences && rec.occurrences.length > 1);
        }
        case "IS_MODIFIED": {
          const p = resolveAliasPath(expr.args[0]);
          return Boolean(p && store.dirtyPaths.has(p));
        }
        case "HAS_CHILD": {
          const p = resolveAliasPath(expr.args[0]);
          const defWanted = String(evalExpr(store, env, defaultAlias, expr.args[1]) ?? "");
          if (!p) return false;
          return (idx.childrenByParent.get(p) ?? []).some((kp) => {
            const kRec = idx.containers.get(kp);
            if (!kRec) return false;
            const dName = idx.defById.get(kRec.def)?.name ?? shortNameOf(kRec.def);
            return dName === defWanted || kRec.def === defWanted;
          });
        }
        case "HAS_PARAM": {
          const p = resolveAliasPath(expr.args[0]);
          const paramWanted = String(evalExpr(store, env, defaultAlias, expr.args[1]) ?? "");
          if (!p) return false;
          return (idx.paramsByOwner.get(p) ?? []).some(
            (pm) => shortNameOf(pm.def) === paramWanted || pm.def === paramWanted
          );
        }
        case "HAS_REF": {
          const p = resolveAliasPath(expr.args[0]);
          const refWanted = String(evalExpr(store, env, defaultAlias, expr.args[1]) ?? "");
          if (!p) return false;
          return (idx.refsOut.get(p) ?? []).some((r) => r.refName === refWanted || r.def === refWanted);
        }
        case "IN_FILE": {
          const p = resolveAliasPath(expr.args[0]);
          const needle = String(evalExpr(store, env, defaultAlias, expr.args[1]) ?? "").toLowerCase();
          if (!p) return false;
          const files = store.fileRouter.getContainerFiles(idx.containers.get(p));
          return files.some((f) => f.toLowerCase().includes(needle));
        }
        case "HEX": {
          const v = evalExpr(store, env, defaultAlias, expr.args[0]);
          if (v === null || v === undefined) return null;
          const n = typeof v === "number" ? v : parseNumeric(String(v));
          if (n === null || !Number.isInteger(n)) return String(v);
          return `0x${n.toString(16).toUpperCase().padStart(n > 0xffff ? 8 : 4, "0")}`;
        }
        case "DISPLAY": {
          const v = evalExpr(store, env, defaultAlias, expr.args[0]);
          const fieldName = expr.args[0]?.kind === "prop" ? expr.args[0].field : "Identifier";
          return formatParamDisplay(fieldName, v === null || v === undefined ? null : String(v));
        }
        case "LOWER": {
          const v = evalExpr(store, env, defaultAlias, expr.args[0]);
          return v === null || v === undefined ? null : String(v).toLowerCase();
        }
        case "UPPER": {
          const v = evalExpr(store, env, defaultAlias, expr.args[0]);
          return v === null || v === undefined ? null : String(v).toUpperCase();
        }
        case "MOD": {
          const a = parseNumeric(String(evalExpr(store, env, defaultAlias, expr.args[0]) ?? ""));
          const b = parseNumeric(String(evalExpr(store, env, defaultAlias, expr.args[1]) ?? ""));
          if (a === null || b === null || b === 0) return null;
          return a % b;
        }
        default:
          throw new Error(`Unknown AQL function '${expr.name}'.`);
      }
    }
  }
}

function compareValues(a: unknown, b: unknown): number | null {
  if (a === null || a === undefined || b === null || b === undefined) return null;
  if (typeof a === "boolean" || typeof b === "boolean") {
    const ba = typeof a === "boolean" ? a : String(a).toLowerCase() === "true";
    const bb = typeof b === "boolean" ? b : String(b).toLowerCase() === "true";
    return ba === bb ? 0 : ba ? 1 : -1;
  }
  const na = typeof a === "number" ? a : parseNumeric(String(a));
  const nb = typeof b === "number" ? b : parseNumeric(String(b));
  if (na !== null && nb !== null) {
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function likeMatch(haystack: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(haystack);
}

function evalBoolWithEvaluator(expr: BoolExpr, evalVal: (e: Expr) => unknown): boolean {
  switch (expr.kind) {
    case "and":
      return evalBoolWithEvaluator(expr.left, evalVal) && evalBoolWithEvaluator(expr.right, evalVal);
    case "or":
      return evalBoolWithEvaluator(expr.left, evalVal) || evalBoolWithEvaluator(expr.right, evalVal);
    case "not":
      return !evalBoolWithEvaluator(expr.inner, evalVal);
    case "isNull": {
      const v = evalVal(expr.left);
      const isNull = v === null || v === undefined || (Array.isArray(v) && v.length === 0);
      return expr.negated ? !isNull : isNull;
    }
    case "truthy": {
      const v = evalVal(expr.expr);
      if (typeof v === "boolean") return v;
      if (typeof v === "string") return v.toLowerCase() === "true" || (v !== "" && v !== "false" && v !== "0");
      return Boolean(v);
    }
    case "in": {
      const lv = evalVal(expr.left);
      const rVals = expr.values.map((e) => evalVal(e));
      const lvArr = Array.isArray(lv) ? lv : [lv];
      const hit = lvArr.some((item) => rVals.some((rv) => compareValues(item, rv) === 0));
      return expr.negated ? !hit : hit;
    }
    case "between": {
      const lv = evalVal(expr.left);
      const lo = evalVal(expr.low);
      const hi = evalVal(expr.high);
      const c1 = compareValues(lv, lo);
      const c2 = compareValues(lv, hi);
      const hit = c1 !== null && c2 !== null && c1 >= 0 && c2 <= 0;
      return expr.negated ? !hit : hit;
    }
    case "cmp": {
      const lv = evalVal(expr.left);
      const rv = evalVal(expr.right);
      const lvList = Array.isArray(lv) ? lv : [lv];

      if (expr.op === "LIKE") {
        const pat = String(rv ?? "");
        return lvList.some((x) => x !== null && x !== undefined && likeMatch(String(x), pat));
      }
      if (expr.op === "CONTAINS") {
        const needle = String(rv ?? "").toLowerCase();
        return lvList.some((x) => x !== null && x !== undefined && String(x).toLowerCase().includes(needle));
      }

      const matchOne = (x: unknown): boolean => {
        const cmp = compareValues(x, rv);
        if (cmp === null) return false;
        if (expr.op === "=") return cmp === 0;
        if (expr.op === "!=") return cmp !== 0;
        if (expr.op === "<") return cmp < 0;
        if (expr.op === "<=") return cmp <= 0;
        if (expr.op === ">") return cmp > 0;
        return cmp >= 0;
      };

      if (expr.op === "!=") {
        return lvList.every(matchOne);
      }
      return lvList.some(matchOne);
    }
  }
}

export function evalBoolExpr(
  store: EcucWorkspaceStore,
  env: BindingEnv,
  defaultAlias: string,
  expr: BoolExpr
): boolean {
  return evalBoolWithEvaluator(expr, (e) => evalExpr(store, env, defaultAlias, e));
}

export function matchContainersByFrom(
  index: EcucIndex,
  fromDef: string,
  fromModule?: string
): string[] {
  const out: string[] = [];
  const modLower = fromModule?.toLowerCase();
  const defLower = fromDef.toLowerCase();
  for (const [p, rec] of index.containers.entries()) {
    if (modLower && index.getModuleName(p).toLowerCase() !== modLower) continue;
    if (fromDef === "*") {
      out.push(p);
      continue;
    }
    const dName = index.defById.get(rec.def)?.name ?? shortNameOf(rec.def);
    if (dName.toLowerCase() === defLower || rec.def.toLowerCase() === defLower) {
      out.push(p);
    }
  }
  return out;
}

const AGG_FUNCS = new Set(["COUNT", "MIN", "MAX", "SUM", "AVG"]);

function containsAggFunc(expr: Expr): boolean {
  if (expr.kind === "func") {
    if (AGG_FUNCS.has(expr.name)) return true;
    return expr.args.some(containsAggFunc);
  }
  if (expr.kind === "binop") {
    return containsAggFunc(expr.left) || containsAggFunc(expr.right);
  }
  return false;
}

export interface AqlQueryResult {
  totalMatched: number;
  returned: number;
  columns: string[];
  rows: Array<Record<string, unknown>>;
}

export function executeAqlQuery(store: EcucWorkspaceStore, sql: string): AqlQueryResult {
  const stmt = parseSelect(sql);
  const idx = store.currentIndex;

  // 1. Seed FROM rows
  const basePaths = matchContainersByFrom(idx, stmt.fromDef, stmt.fromModule);
  let envs: BindingEnv[] = basePaths.map((p) => ({ [stmt.fromAlias]: p }));

  // 2. Apply JOIN clauses (supports both AQL nav `JOIN d.RefName t` and standard SQL `JOIN TargetDef t ON ...`)
  for (const j of stmt.joins) {
    const nextEnvs: BindingEnv[] = [];
    if (j.kind === "nav") {
      for (const env of envs) {
        const srcPath = env[j.sourceAlias];
        let targets: string[] = [];
        if (srcPath) {
          if (j.via.toLowerCase() === "children") {
            targets = idx.childrenByParent.get(srcPath) ?? [];
          } else if (j.via.toLowerCase() === "parent") {
            const p = idx.containers.get(srcPath)?.parent;
            targets = p ? [p] : [];
          } else if (j.via.toLowerCase() === "incoming") {
            targets = (idx.refsIn.get(srcPath) ?? []).map((e) => e.owner);
          } else {
            targets = (idx.refsOut.get(srcPath) ?? [])
              .filter((r) => r.refName === j.via || r.def === j.via)
              .filter((r) => r.targetExists)
              .map((r) => r.target);
          }
        }

        if (targets.length === 0) {
          if (j.left) nextEnvs.push({ ...env, [j.alias]: null });
        } else {
          for (const t of targets) {
            nextEnvs.push({ ...env, [j.alias]: t });
          }
        }
      }
    } else {
      // Standard SQL JOIN TargetDef alias ON <BoolExpr>
      const candidates = matchContainersByFrom(idx, j.targetDef, j.targetModule);
      const candidateSet = new Set(candidates);

      // Fast path: ON src.RefField = alias.path (or reversed) -> O(1) lookup via refsOut
      let fastRef: { srcAlias: string; field: string } | null = null;
      if (j.on.kind === "cmp" && j.on.op === "=" && j.on.left.kind === "prop" && j.on.right.kind === "prop") {
        const l = j.on.left;
        const r = j.on.right;
        if (r.alias === j.alias && r.field === "path" && l.alias !== j.alias) {
          fastRef = { srcAlias: l.alias, field: l.field };
        } else if (l.alias === j.alias && l.field === "path" && r.alias !== j.alias) {
          fastRef = { srcAlias: r.alias, field: r.field };
        }
      }

      for (const env of envs) {
        let matched: string[] = [];
        if (fastRef) {
          const srcPath = env[fastRef.srcAlias];
          if (srcPath) {
            const rawVal = readNodeProperty(store, srcPath, fastRef.field);
            const targetList = Array.isArray(rawVal) ? rawVal : rawVal ? [rawVal] : [];
            matched = targetList.filter((t): t is string => typeof t === "string" && candidateSet.has(t));
          }
        } else {
          for (const cand of candidates) {
            const probeEnv = { ...env, [j.alias]: cand };
            if (evalBoolExpr(store, probeEnv, stmt.fromAlias, j.on)) {
              matched.push(cand);
            }
          }
        }

        if (matched.length === 0) {
          if (j.left) nextEnvs.push({ ...env, [j.alias]: null });
        } else {
          for (const t of matched) {
            nextEnvs.push({ ...env, [j.alias]: t });
          }
        }
      }
    }
    envs = nextEnvs;
  }

  // 3. Apply WHERE filter
  if (stmt.where) {
    envs = envs.filter((env) => evalBoolExpr(store, env, stmt.fromAlias, stmt.where!));
  }

  const columnNames = stmt.select.map((item, i) => {
    if (item.alias) return item.alias;
    if (item.expr.kind === "prop") return item.expr.field;
    if (item.expr.kind === "bareField") return item.expr.field;
    if (item.expr.kind === "func") return `${item.expr.name.toLowerCase()}_${i}`;
    return `col_${i}`;
  });

  const hasAggregates =
    stmt.groupBy.length > 0 || Boolean(stmt.having) || stmt.select.some((item) => containsAggFunc(item.expr));

  // 4. Grouped / Aggregate execution (GROUP BY + HAVING + COUNT / MIN / MAX / SUM / AVG)
  if (hasAggregates) {
    const groups = new Map<string, BindingEnv[]>();
    if (stmt.groupBy.length === 0) {
      groups.set("__all__", envs);
    } else {
      for (const env of envs) {
        const keyVals = stmt.groupBy.map((ge) => evalExpr(store, env, stmt.fromAlias, ge));
        const key = JSON.stringify(keyVals);
        const bucket = groups.get(key) ?? [];
        bucket.push(env);
        groups.set(key, bucket);
      }
    }

    const evalAgg = (expr: Expr, bucket: BindingEnv[], rowAliases?: Record<string, unknown>): unknown => {
      if (expr.kind === "bareField" && rowAliases && Object.prototype.hasOwnProperty.call(rowAliases, expr.field)) {
        return rowAliases[expr.field];
      }
      if (expr.kind === "binop") {
        return evalBinop(
          expr.op,
          evalAgg(expr.left, bucket, rowAliases),
          evalAgg(expr.right, bucket, rowAliases)
        );
      }
      if (expr.kind === "func" && expr.name === "COUNT") {
        if (expr.args.length === 0 || expr.args[0].kind === "star") return bucket.length;
        return bucket.filter((e) => {
          const v = evalExpr(store, e, stmt.fromAlias, expr.args[0]);
          return v !== null && v !== undefined;
        }).length;
      }
      if (expr.kind === "func" && (expr.name === "SUM" || expr.name === "AVG")) {
        let sum = 0;
        let count = 0;
        for (const e of bucket) {
          const v = evalExpr(store, e, stmt.fromAlias, expr.args[0]);
          if (v === null || v === undefined) continue;
          const n = typeof v === "number" ? v : parseNumeric(String(v));
          if (n !== null) {
            sum += n;
            count++;
          }
        }
        if (count === 0) return null;
        return expr.name === "SUM" ? sum : sum / count;
      }
      if (expr.kind === "func" && (expr.name === "MIN" || expr.name === "MAX")) {
        let best: unknown = null;
        for (const e of bucket) {
          const v = evalExpr(store, e, stmt.fromAlias, expr.args[0]);
          if (v === null || v === undefined) continue;
          if (best === null) {
            best = v;
          } else {
            const cmp = compareValues(v, best);
            if (cmp !== null && ((expr.name === "MIN" && cmp < 0) || (expr.name === "MAX" && cmp > 0))) {
              best = v;
            }
          }
        }
        return best;
      }
      return bucket.length > 0 ? evalExpr(store, bucket[0], stmt.fromAlias, expr) : null;
    };

    const groupedEntries: Array<{ bucket: BindingEnv[]; row: Record<string, unknown> }> = [];
    for (const bucket of groups.values()) {
      const row: Record<string, unknown> = {};
      for (let i = 0; i < stmt.select.length; i++) {
        row[columnNames[i]] = evalAgg(stmt.select[i].expr, bucket);
      }
      if (stmt.having) {
        const pass = evalBoolWithEvaluator(stmt.having, (e) => evalAgg(e, bucket, row));
        if (!pass) continue;
      }
      groupedEntries.push({ bucket, row });
    }

    if (stmt.orderBy.length > 0) {
      groupedEntries.sort((ea, eb) => {
        for (const ord of stmt.orderBy) {
          const va = evalAgg(ord.expr, ea.bucket, ea.row);
          const vb = evalAgg(ord.expr, eb.bucket, eb.row);
          const cmp = compareValues(va, vb) ?? 0;
          if (cmp !== 0) return ord.dir === "DESC" ? -cmp : cmp;
        }
        return 0;
      });
    }

    const rows = groupedEntries.map((g) => g.row);
    const totalMatched = rows.length;
    const sliced = rows.slice(stmt.offset, stmt.offset + stmt.limit);
    return { totalMatched, returned: sliced.length, columns: columnNames, rows: sliced };
  }

  // 5. Project SELECT columns and apply ORDER BY (supporting both raw expressions & SELECT column aliases)
  let projected: Array<{ env: BindingEnv; row: Record<string, unknown> }> = envs.map((env) => {
    const row: Record<string, unknown> = {};
    for (let i = 0; i < stmt.select.length; i++) {
      row[columnNames[i]] = evalExpr(store, env, stmt.fromAlias, stmt.select[i].expr);
    }
    return { env, row };
  });

  if (stmt.orderBy.length > 0) {
    projected.sort((pa, pb) => {
      for (const ord of stmt.orderBy) {
        const evalOrd = (p: { env: BindingEnv; row: Record<string, unknown> }) => {
          if (ord.expr.kind === "bareField" && Object.prototype.hasOwnProperty.call(p.row, ord.expr.field)) {
            return p.row[ord.expr.field];
          }
          return evalExpr(store, p.env, stmt.fromAlias, ord.expr);
        };
        const cmp = compareValues(evalOrd(pa), evalOrd(pb)) ?? 0;
        if (cmp !== 0) return ord.dir === "DESC" ? -cmp : cmp;
      }
      return 0;
    });
  }

  let rows = projected.map((p) => p.row);
  if (stmt.distinct) {
    const seen = new Set<string>();
    rows = rows.filter((r) => {
      const k = JSON.stringify(r);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  const totalMatched = rows.length;
  const sliced = rows.slice(stmt.offset, stmt.offset + stmt.limit);

  return {
    totalMatched,
    returned: sliced.length,
    columns: columnNames,
    rows: sliced,
  };
}
