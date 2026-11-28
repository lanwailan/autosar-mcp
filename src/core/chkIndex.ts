import fs from "node:fs";
import path from "node:path";

export interface ChkRuleEntry {
  context: string;
  severity: "ERROR" | "WARNING";
  file: string;
  line: number;
  guard?: string;
  messageExpr: string;
  checkExpr: string;
  calledHelpers: string[];
}

export interface ExtHelperEntry {
  name: string;
  file: string;
  line: number;
  body: string;
}

export interface ChkLookupResult {
  query: {
    context?: string;
    keyword?: string;
    severity?: "ERROR" | "WARNING";
    moduleFile?: string;
  };
  totalMatched: number;
  returned: number;
  rules: Array<ChkRuleEntry & { helpers?: ExtHelperEntry[] }>;
}

/**
 * Strips C-style block and line comments while preserving newlines so line numbers stay exact.
 */
function stripCommentsPreserveLines(src: string): string {
  let out = "";
  let i = 0;
  let inStr: string | null = null;
  while (i < src.length) {
    const ch = src[i];
    if (inStr) {
      out += ch;
      if (ch === "\\" && i + 1 < src.length) {
        out += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === inStr) inStr = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function findTopLevelChar(str: string, target: string, start = 0): number {
  let depthParen = 0;
  let depthBrace = 0;
  let inStr: string | null = null;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (inStr) {
      if (ch === "\\" && i + 1 < str.length) {
        i++;
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === "(") depthParen++;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    else if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1);
    else if (depthParen === 0 && depthBrace === 0 && ch === target) {
      return i;
    }
  }
  return -1;
}

const SKIP_CALL_NAMES = new Set([
  "if",
  "switch",
  "select",
  "selectFirst",
  "exists",
  "forAll",
  "toSet",
  "toList",
  "toString",
  "contains",
  "startsWith",
  "endsWith",
  "matches",
  "compareTo",
  "size",
  "first",
  "last",
  "sortBy",
  "reject",
  "collect",
  "typeSelect",
  "getProperty",
  "getChildByName",
  "intersect",
  "add",
  "addAll",
]);

function extractHelperCallNames(expr: string): string[] {
  const names = new Set<string>();
  for (const m of expr.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
    const fn = m[1];
    if (!SKIP_CALL_NAMES.has(fn) && fn.length >= 4) {
      names.add(fn);
    }
  }
  return Array.from(names);
}

/**
 * Static read-only indexer over oAW/Xtend `.chk` validation files and `.ext` helper libraries.
 * Gives Agents instant access to all thousands of vendor validation rules (zero runtime interpreter needed).
 */
export class ChkRuleIndex {
  readonly rules: ChkRuleEntry[] = [];
  readonly rulesByContext = new Map<string, ChkRuleEntry[]>();
  readonly helpersByName = new Map<string, ExtHelperEntry[]>();
  readonly indexedChkFiles: string[] = [];
  readonly indexedExtFiles: string[] = [];

  static empty(): ChkRuleIndex {
    return new ChkRuleIndex();
  }

  static buildFromRoot(projectRoot: string): ChkRuleIndex {
    const idx = new ChkRuleIndex();
    const walk = (dir: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".") || e.name === "_out" || e.name === "_gen" || e.name === "_bin") continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(full);
        } else if (/\.chk$/i.test(e.name)) {
          idx.indexChkFile(full, path.relative(projectRoot, full));
        } else if (/\.ext$/i.test(e.name)) {
          idx.indexExtFile(full, path.relative(projectRoot, full));
        }
      }
    };
    walk(projectRoot);
    return idx;
  }

  private indexChkFile(absPath: string, relPath: string): void {
    let raw: string;
    try {
      raw = fs.readFileSync(absPath, "utf8");
    } catch {
      return;
    }
    this.indexedChkFiles.push(relPath);
    const cleaned = stripCommentsPreserveLines(raw);

    // Locate every `context <Ident>` rule statement
    const ctxRegex = /\bcontext\s+([A-Za-z_][A-Za-z0-9_]*)\b/g;
    let m: RegExpExecArray | null;
    while ((m = ctxRegex.exec(cleaned)) !== null) {
      const ctxName = m[1];
      const startIdx = m.index;
      const lineNum = cleaned.slice(0, startIdx).split("\n").length;
      const semiIdx = findTopLevelChar(cleaned, ";", startIdx + m[0].length);
      if (semiIdx < 0) continue;

      const body = cleaned.slice(startIdx + m[0].length, semiIdx);
      const sevMatch = /\b(ERROR|WARNING)\b/.exec(body);
      if (!sevMatch) continue;

      const severity = sevMatch[1] as "ERROR" | "WARNING";
      const beforeSev = body.slice(0, sevMatch.index).trim();
      const afterSev = body.slice(sevMatch.index + sevMatch[0].length);
      const colonIdx = findTopLevelChar(afterSev, ":", 0);
      if (colonIdx < 0) continue;

      const guard = beforeSev.length > 0 ? beforeSev.replace(/\s+/g, " ") : undefined;
      const messageExpr = afterSev.slice(0, colonIdx).replace(/\s+/g, " ").trim();
      const checkExpr = afterSev.slice(colonIdx + 1).replace(/\s+/g, " ").trim();
      const calledHelpers = extractHelperCallNames(`${messageExpr} ${checkExpr}`);

      const entry: ChkRuleEntry = {
        context: ctxName,
        severity,
        file: relPath,
        line: lineNum,
        ...(guard ? { guard: guard.slice(0, 300) } : {}),
        messageExpr: messageExpr.slice(0, 300),
        checkExpr: checkExpr.slice(0, 500),
        calledHelpers: calledHelpers.slice(0, 8),
      };

      this.rules.push(entry);
      const key = ctxName.toLowerCase();
      const bucket = this.rulesByContext.get(key) ?? [];
      bucket.push(entry);
      this.rulesByContext.set(key, bucket);
    }
  }

  private indexExtFile(absPath: string, relPath: string): void {
    let raw: string;
    try {
      raw = fs.readFileSync(absPath, "utf8");
    } catch {
      return;
    }
    this.indexedExtFiles.push(relPath);
    const cleaned = stripCommentsPreserveLines(raw);

    // Match top-level Xtend function headers: [cached] [private] [ReturnType] FuncName(...) : ... ;
    const fnRegex = /(?:^|\n)[ \t]*(?:cached\s+)?(?:private\s+)?(?:[A-Za-z_][A-Za-z0-9_<>,\s\[\]]*\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\([^;\n]*\)\s*:/g;
    let m: RegExpExecArray | null;
    while ((m = fnRegex.exec(cleaned)) !== null) {
      const fnName = m[1];
      if (SKIP_CALL_NAMES.has(fnName)) continue;
      const startIdx = m.index;
      const colonIdx = startIdx + m[0].length - 1;
      const semiIdx = findTopLevelChar(cleaned, ";", colonIdx + 1);
      if (semiIdx < 0) continue;
      const lineNum = cleaned.slice(0, startIdx).split("\n").length;
      const body = cleaned
        .slice(startIdx, semiIdx + 1)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 600);

      const list = this.helpersByName.get(fnName) ?? [];
      if (list.length < 3) {
        list.push({ name: fnName, file: relPath, line: lineNum, body });
        this.helpersByName.set(fnName, list);
      }
    }
  }

  lookup(opts: {
    context?: string;
    keyword?: string;
    severity?: "ERROR" | "WARNING";
    moduleFile?: string;
    includeHelpers?: boolean;
    limit?: number;
    offset?: number;
  }): ChkLookupResult {
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
    const offset = Math.max(0, opts.offset ?? 0);
    const kwLower = opts.keyword?.toLowerCase();
    const fileLower = opts.moduleFile?.toLowerCase();

    let pool: ChkRuleEntry[];
    if (opts.context) {
      const exact = this.rulesByContext.get(opts.context.toLowerCase());
      if (exact && exact.length > 0) {
        pool = exact;
      } else {
        const ctxLower = opts.context.toLowerCase();
        pool = this.rules.filter((r) => r.context.toLowerCase().includes(ctxLower));
      }
    } else {
      pool = this.rules;
    }

    const filtered = pool.filter((r) => {
      if (opts.severity && r.severity !== opts.severity) return false;
      if (fileLower && !r.file.toLowerCase().includes(fileLower)) return false;
      if (kwLower) {
        const hay = `${r.context} ${r.guard ?? ""} ${r.messageExpr} ${r.checkExpr}`.toLowerCase();
        if (!hay.includes(kwLower)) return false;
      }
      return true;
    });

    const sliced = filtered.slice(offset, offset + limit).map((r) => {
      if (!opts.includeHelpers || r.calledHelpers.length === 0) return r;
      const helpers: ExtHelperEntry[] = [];
      for (const hName of r.calledHelpers) {
        const matches = this.helpersByName.get(hName);
        if (matches && matches.length > 0) {
          // Prefer helper from same directory as the .chk file
          const chkDir = path.dirname(r.file);
          const sameDir = matches.find((h) => path.dirname(h.file) === chkDir);
          helpers.push(sameDir ?? matches[0]);
        }
      }
      return helpers.length > 0 ? { ...r, helpers } : r;
    });

    return {
      query: {
        context: opts.context,
        keyword: opts.keyword,
        severity: opts.severity,
        moduleFile: opts.moduleFile,
      },
      totalMatched: filtered.length,
      returned: sliced.length,
      rules: sliced,
    };
  }
}
