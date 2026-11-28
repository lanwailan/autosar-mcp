import fs from "node:fs";
import path from "node:path";
import type { Diagnostic } from "../backend/types.js";
import type { EcucIndex } from "./index.js";
import { shortNameOf } from "./index.js";

export interface CSymbolLocation {
  symbol: string;
  file: string;
  line: number;
  kind: "definition" | "declaration" | "macro";
  signature: string;
}

export interface NodeCodeLink {
  param: string;
  paramType: "function-name" | "linker-symbol";
  symbol: string;
  found: boolean;
  locations: CSymbolLocation[];
  suggestedStub?: string;
}

const SKIP_DIRS = new Set([".git", "node_modules", "_log", "_out", "dist", ".venv"]);
const IGNORED_SYMBOLS = new Set(["", "NULL", "NULL_PTR", "NONE", "0"]);

// Linear-time single-line regexes (zero catastrophic backtracking, O(1) line numbers)
const AUTOSAR_FUNC_LINE_RE = /\bFUNC(?:_P2(?:VAR|CONST))?\s*\([^)]*\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
const DEFINE_LINE_RE = /^#[ \t]*define[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/;
const PLAIN_C_LINE_RE =
  /^(?:(?:extern|static|inline|LOCAL_INLINE|const|unsigned|signed|volatile)\s+){0,4}[A-Za-z_][A-Za-z0-9_]*\s*\*?\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;

const C_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "return",
  "sizeof",
  "typedef",
  "struct",
  "enum",
  "union",
  "else",
  "do",
  "case",
  "default",
  "FUNC",
  "FUNC_P2VAR",
  "FUNC_P2CONST",
  "P2VAR",
  "P2CONST",
  "CONST",
  "VAR",
]);

function walkCSources(dir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      walkCSources(full, out);
    } else if (e.isFile() && (e.name.endsWith(".c") || e.name.endsWith(".h"))) {
      out.push(full);
    }
  }
}

/**
 * Fast, linear-time C/H symbol indexer for bridging AUTOSAR ECUC `function-name` and `linker-symbol`
 * parameters to real ECU C source files (including AUTOSAR `FUNC(ret, memclass)` macros).
 */
export class CSourceSymbolIndex {
  readonly indexedFilesCount: number;
  private readonly symbols = new Map<string, CSymbolLocation[]>();
  readonly loaded: boolean;

  constructor(indexedFilesCount = 0, symbols?: Map<string, CSymbolLocation[]>) {
    this.indexedFilesCount = indexedFilesCount;
    this.loaded = indexedFilesCount > 0;
    if (symbols) this.symbols = symbols;
  }

  static empty(): CSourceSymbolIndex {
    return new CSourceSymbolIndex(0);
  }

  static buildFromRoot(projectRoot: string): CSourceSymbolIndex {
    const absRoot = path.resolve(projectRoot);
    const files: string[] = [];
    walkCSources(absRoot, files);
    const symbols = new Map<string, CSymbolLocation[]>();

    const addLoc = (sym: string, loc: CSymbolLocation) => {
      if (C_KEYWORDS.has(sym) || sym.length < 3) return;
      const list = symbols.get(sym);
      if (!list) {
        symbols.set(sym, [loc]);
      } else if (list.length < 6) {
        if (!list.some((x) => x.file === loc.file && x.line === loc.line)) {
          list.push(loc);
        }
      }
    };

    for (const absFile of files) {
      let text: string;
      try {
        text = fs.readFileSync(absFile, "utf8");
      } catch {
        continue;
      }
      const relFile = path.relative(absRoot, absFile).replace(/\\/g, "/");
      const isHeader = relFile.endsWith(".h");
      const lines = text.split("\n");

      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed.length < 6 || trimmed.length > 320) continue;
        const ch0 = trimmed.charCodeAt(0);
        // Fast skip comment lines ('/', '*') and braces ('{', '}')
        if (ch0 === 47 || ch0 === 42 || ch0 === 123 || ch0 === 125) continue;

        // 1. #define SymbolName
        if (ch0 === 35) {
          const dm = DEFINE_LINE_RE.exec(trimmed);
          if (dm) {
            addLoc(dm[1], {
              symbol: dm[1],
              file: relFile,
              line: i + 1,
              kind: "macro",
              signature: trimmed.slice(0, 140),
            });
          }
          continue;
        }

        // Only inspect lines containing '(' for functions
        if (!trimmed.includes("(")) continue;

        // 2. AUTOSAR FUNC(...) macros
        if (trimmed.includes("FUNC")) {
          const fm = AUTOSAR_FUNC_LINE_RE.exec(trimmed);
          if (fm) {
            const kind: CSymbolLocation["kind"] = isHeader || trimmed.endsWith(";") ? "declaration" : "definition";
            addLoc(fm[1], {
              symbol: fm[1],
              file: relFile,
              line: i + 1,
              kind,
              signature: trimmed.slice(0, 140),
            });
            continue;
          }
        }

        // 3. Standard C function declarations / definitions (must start unindented or with storage qualifier, no '=' before '(')
        const parenIdx = trimmed.indexOf("(");
        if (trimmed.slice(0, parenIdx).includes("=")) continue;
        const pm = PLAIN_C_LINE_RE.exec(trimmed);
        if (pm) {
          const kind: CSymbolLocation["kind"] = isHeader || trimmed.endsWith(";") ? "declaration" : "definition";
          addLoc(pm[1], {
            symbol: pm[1],
            file: relFile,
            line: i + 1,
            kind,
            signature: trimmed.slice(0, 140),
          });
        }
      }
    }

    return new CSourceSymbolIndex(files.length, symbols);
  }

  get symbolCount(): number {
    return this.symbols.size;
  }

  lookup(symbol: string): CSymbolLocation[] {
    const hits = this.symbols.get(symbol) ?? [];
    return [...hits].sort((a, b) => {
      const rank = (k: CSymbolLocation["kind"]) => (k === "definition" ? 0 : k === "declaration" ? 1 : 2);
      return rank(a.kind) - rank(b.kind);
    });
  }

  private suggestPrototype(paramName: string, symbol: string): string {
    if (paramName.includes("ReadFnc") || paramName.includes("ReadData")) {
      return `FUNC(Std_ReturnType, DCM_APPL_CODE) ${symbol}(P2VAR(uint8, AUTOMATIC, DCM_INTERN_DATA) Data);`;
    }
    if (paramName.includes("WriteFnc") || paramName.includes("WriteData")) {
      return `FUNC(Std_ReturnType, DCM_APPL_CODE) ${symbol}(P2CONST(uint8, AUTOMATIC, DCM_INTERN_DATA) Data, P2VAR(Dcm_NegativeResponseCodeType, AUTOMATIC, DCM_INTERN_DATA) ErrorCode);`;
    }
    if (paramName.includes("RoutineFnc")) {
      return `FUNC(Std_ReturnType, DCM_APPL_CODE) ${symbol}(Dcm_OpStatusType OpStatus, P2VAR(Dcm_NegativeResponseCodeType, AUTOMATIC, DCM_INTERN_DATA) ErrorCode);`;
    }
    return `FUNC(Std_ReturnType, APPL_CODE) ${symbol}(void);`;
  }

  getCodeLinksForNode(index: EcucIndex, arPath: string): NodeCodeLink[] {
    if (!this.loaded) return [];
    const params = index.paramsByOwner.get(arPath) ?? [];
    const out: NodeCodeLink[] = [];
    for (const pm of params) {
      const pDef = index.defById.get(pm.def);
      if (!pDef || (pDef.paramType !== "function-name" && pDef.paramType !== "linker-symbol")) continue;
      const sym = (pm.value ?? "").trim();
      if (IGNORED_SYMBOLS.has(sym)) continue;
      const locs = this.lookup(sym);
      const pName = pDef.name ?? shortNameOf(pm.def);
      out.push({
        param: pName,
        paramType: pDef.paramType,
        symbol: sym,
        found: locs.length > 0,
        locations: locs,
        ...(locs.length === 0 ? { suggestedStub: this.suggestPrototype(pName, sym) } : {}),
      });
    }
    return out;
  }

  validateCodeLinks(index: EcucIndex, paths: Iterable<string>): Diagnostic[] {
    if (!this.loaded) return [];
    const diags: Diagnostic[] = [];
    for (const p of paths) {
      const uid = index.getUid(p);
      for (const link of this.getCodeLinksForNode(index, p)) {
        if (!link.found) {
          diags.push({
            severity: "warning",
            code: "MISSING_C_SYMBOL",
            path: p,
            uid,
            member: link.param,
            message: `${link.paramType} '${link.symbol}' (in ${link.param}) was not found in ${this.indexedFilesCount} indexed .c/.h files. Suggested prototype: ${link.suggestedStub}`,
          });
        }
      }
    }
    return diags;
  }
}
