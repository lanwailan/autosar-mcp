import fs from "node:fs";
import path from "node:path";
import type {
  CrossDefUniqueNameGroup,
  Diagnostic,
  RulesConfig,
  UniqueConstraint,
} from "../backend/types.js";
import { EcucIndex, shortNameOf } from "./index.js";
import { formatParamDisplay, parseNumeric } from "./validator.js";

export interface UniqueConflict {
  constraint: UniqueConstraint;
  keyDisplay: string;
  conflictingPath: string;
  conflictingUid?: string;
  conflictingName: string;
  nextFreeSuggestion?: string;
}

/**
 * Extracts all `<SYMBOLIC-NAME-VALUE>true</SYMBOLIC-NAME-VALUE>` parameters directly from
 * a project's `*_confrules.arxml` files and turns them into SQL-style UNIQUE constraints.
 */
export function extractSymbolicNameConstraintsFromConfrules(projectRoot: string): UniqueConstraint[] {
  const results: UniqueConstraint[] = [];
  const seen = new Set<string>();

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
      } else if (/confrules.*\.arxml$/i.test(e.name)) {
        const rel = path.relative(projectRoot, full);
        parseSingleConfrulesFile(full, rel, results, seen);
      }
    }
  };

  walk(projectRoot);
  return results;
}

function parseSingleConfrulesFile(
  absPath: string,
  relPath: string,
  out: UniqueConstraint[],
  seen: Set<string>
): void {
  let txt: string;
  try {
    txt = fs.readFileSync(absPath, "utf8");
  } catch {
    return;
  }
  if (!txt.includes("SYMBOLIC-NAME-VALUE")) return;

  const lines = txt.split(/\r?\n/);
  const stack: Array<{ name: string | null }> = [];
  let curParam: { name: string | null; sym: boolean; upperZero: boolean } | null = null;

  for (const line of lines) {
    if (/<ECUC-(?:PARAM-CONF-CONTAINER|CHOICE-CONTAINER|MODULE)-DEF\b/.test(line)) {
      stack.push({ name: null });
    } else if (/<\/ECUC-(?:PARAM-CONF-CONTAINER|CHOICE-CONTAINER|MODULE)-DEF>/.test(line)) {
      stack.pop();
    } else if (/<ECUC-(?:INTEGER|STRING|ENUMERATION|BOOLEAN|FLOAT|FUNCTION-NAME)-PARAM-DEF\b/.test(line)) {
      curParam = { name: null, sym: false, upperZero: false };
    } else if (/<\/ECUC-(?:INTEGER|STRING|ENUMERATION|BOOLEAN|FLOAT|FUNCTION-NAME)-PARAM-DEF>/.test(line)) {
      if (curParam && curParam.sym && !curParam.upperZero && curParam.name) {
        const parentName = stack[stack.length - 1]?.name;
        const modName = stack[0]?.name ?? path.basename(relPath);
        // Skip singleton *General / *ConfigSet containers where symbolic name is just a constant (e.g. CanMaxNodes)
        if (parentName && !/General$|RbDebug$/.test(parentName)) {
          const key = `${parentName}|${curParam.name}`;
          if (!seen.has(key)) {
            seen.add(key);
            out.push({
              id: `sym:${modName}.${parentName}.${curParam.name}`,
              def: parentName,
              fields: [curParam.name],
              scope: "module",
              severity: "error",
              source: `confrules:SYMBOLIC-NAME-VALUE (${relPath})`,
              description: `AUTOSAR SYMBOLIC-NAME-VALUE=true primary handle key on ${parentName}.${curParam.name}`,
            });
          }
        }
      }
      curParam = null;
    } else {
      const sn = line.match(/<SHORT-NAME>([^<]+)<\/SHORT-NAME>/)?.[1];
      if (sn) {
        if (curParam && !curParam.name) curParam.name = sn;
        else if (stack.length > 0 && !stack[stack.length - 1].name) stack[stack.length - 1].name = sn;
      }
      if (curParam) {
        if (/<SYMBOLIC-NAME-VALUE>\s*true\s*<\/SYMBOLIC-NAME-VALUE>/i.test(line)) {
          curParam.sym = true;
        }
        if (/<UPPER-MULTIPLICITY>\s*0\s*<\/UPPER-MULTIPLICITY>/i.test(line)) {
          curParam.upperZero = true;
        }
      }
    }
  }
}

/**
 * SQL-style PRIMARY KEY / UNIQUE constraint registry & real-time conflict detector.
 */
export class UniquenessEngine {
  readonly constraintsByDef = new Map<string, UniqueConstraint[]>();
  readonly allConstraints: UniqueConstraint[] = [];
  readonly crossDefGroups: CrossDefUniqueNameGroup[] = [];

  constructor(rulesConfig: RulesConfig, extraConstraints: UniqueConstraint[] = []) {
    const merged = new Map<string, UniqueConstraint>();
    // Extra extracted constraints (e.g. from confrules.arxml) go first; explicit rulesConfig.uniqueKeys override them
    for (const c of [...extraConstraints, ...(rulesConfig.uniqueKeys ?? [])]) {
      if (c.enabled === false) continue;
      const dedupKey = `${c.def}|${c.fields.join(",")}|${c.scope}`;
      merged.set(dedupKey, c);
    }

    for (const c of merged.values()) {
      this.allConstraints.push(c);
      const defKey = shortNameOf(c.def);
      const list = this.constraintsByDef.get(defKey) ?? [];
      list.push(c);
      this.constraintsByDef.set(defKey, list);
    }

    for (const g of rulesConfig.crossDefUniqueNames ?? []) {
      this.crossDefGroups.push(g);
    }
  }

  getConstraintsForDef(defIdOrName: string): UniqueConstraint[] {
    return this.constraintsByDef.get(shortNameOf(defIdOrName)) ?? [];
  }

  private normalizeKeyPart(val: string | null | undefined): string | null {
    if (val === null || val === undefined || val === "") return null;
    const num = parseNumeric(val);
    if (num !== null) return `num:${num}`;
    return `str:${val.trim()}`;
  }

  private readFieldForKey(index: EcucIndex, arPath: string, field: string): { norm: string | null; raw: string | null } {
    const rec = index.containers.get(arPath);
    if (!rec) return { norm: null, raw: null };

    if (field === "shortName" || field === "name") {
      return { norm: `str:${rec.name.toLowerCase()}`, raw: rec.name };
    }

    if (field.startsWith("@")) {
      const refName = field.slice(1);
      const refs = (index.refsOut.get(arPath) ?? []).filter((r) => r.refName === refName || r.def === refName);
      if (refs.length === 0) return { norm: null, raw: null };
      // Sort for deterministic composite key when multi-valued
      const targets = refs.map((r) => r.target).sort();
      return { norm: `ref:${targets.join("|")}`, raw: targets.map(shortNameOf).join(",") };
    }

    const params = (index.paramsByOwner.get(arPath) ?? []).filter(
      (p) => shortNameOf(p.def) === field || p.def === field
    );
    if (params.length === 0) return { norm: null, raw: null };
    const raw = params[0].value;
    return { norm: this.normalizeKeyPart(raw), raw };
  }

  private getScopePeers(index: EcucIndex, arPath: string, defShort: string, scope: UniqueConstraint["scope"]): string[] {
    const rec = index.containers.get(arPath);
    if (!rec) return [];
    const peers: string[] = [];

    if (scope === "parent" && rec.parent) {
      for (const sibling of index.childrenByParent.get(rec.parent) ?? []) {
        if (sibling === arPath) continue;
        const sRec = index.containers.get(sibling);
        if (sRec && shortNameOf(sRec.def) === defShort) peers.push(sibling);
      }
      return peers;
    }

    const modPath = scope === "module" ? index.getModulePath(arPath) : null;
    for (const [p, c] of index.containers.entries()) {
      if (p === arPath) continue;
      if (shortNameOf(c.def) !== defShort) continue;
      if (modPath && index.getModulePath(p) !== modPath) continue;
      peers.push(p);
    }
    return peers;
  }

  /**
   * Suggest next available integer value for a single-field numeric unique key within scope.
   */
  suggestNextFreeNumeric(index: EcucIndex, defName: string, fieldName: string, scopeRootPath?: string): string | undefined {
    const used = new Set<number>();
    let maxVal = -1;
    const modPath = scopeRootPath ? index.getModulePath(scopeRootPath) : null;

    for (const [p, c] of index.containers.entries()) {
      if (shortNameOf(c.def) !== shortNameOf(defName)) continue;
      if (modPath && index.getModulePath(p) !== modPath) continue;
      const pm = (index.paramsByOwner.get(p) ?? []).find(
        (x) => shortNameOf(x.def) === fieldName || x.def === fieldName
      );
      if (!pm || pm.value === null) continue;
      const n = parseNumeric(pm.value);
      if (n !== null && Number.isInteger(n)) {
        used.add(n);
        if (n > maxVal) maxVal = n;
      }
    }
    if (used.size === 0) return undefined;
    const candidate = maxVal + 1;
    return formatParamDisplay(fieldName, String(candidate));
  }

  /**
   * Checks a single container instance against all applicable UNIQUE / PRIMARY KEY constraints.
   */
  checkContainerUniqueness(index: EcucIndex, arPath: string): UniqueConflict[] {
    const rec = index.containers.get(arPath);
    if (!rec) return [];
    const defShort = shortNameOf(rec.def);
    const constraints = this.constraintsByDef.get(defShort) ?? [];
    if (constraints.length === 0) return [];

    const conflicts: UniqueConflict[] = [];
    for (const constraint of constraints) {
      const myParts = constraint.fields.map((f) => this.readFieldForKey(index, arPath, f));
      // If any field of the key is unset, SQL UNIQUE ignores NULLs (missing-required is caught separately by multiplicity)
      if (myParts.some((pt) => pt.norm === null)) continue;

      const myKey = myParts.map((pt) => pt.norm).join("&&");
      const peers = this.getScopePeers(index, arPath, defShort, constraint.scope);

      for (const peerPath of peers) {
        const peerParts = constraint.fields.map((f) => this.readFieldForKey(index, peerPath, f));
        if (peerParts.some((pt) => pt.norm === null)) continue;
        const peerKey = peerParts.map((pt) => pt.norm).join("&&");
        if (peerKey === myKey) {
          const peerRec = index.containers.get(peerPath)!;
          const keyDisplay = constraint.fields
            .map((f, i) => `${f}=${formatParamDisplay(f.replace(/^@/, ""), myParts[i].raw)}`)
            .join(", ");
          const nextFree =
            constraint.fields.length === 1 && !constraint.fields[0].startsWith("@") && constraint.fields[0] !== "shortName"
              ? this.suggestNextFreeNumeric(index, defShort, constraint.fields[0], arPath)
              : undefined;

          conflicts.push({
            constraint,
            keyDisplay,
            conflictingPath: peerPath,
            conflictingUid: index.getUid(peerPath),
            conflictingName: peerRec.name,
            nextFreeSuggestion: nextFree,
          });
          break; // Report first conflicting peer per constraint
        }
      }
    }

    return conflicts;
  }

  /**
   * Checks cross-container SHORT-NAME uniqueness (e.g. DcmDspSessionRow vs DcmDspSecurityRow).
   */
  checkCrossDefNameUniqueness(index: EcucIndex, arPath: string): Diagnostic[] {
    const rec = index.containers.get(arPath);
    if (!rec) return [];
    const defShort = shortNameOf(rec.def);
    const diags: Diagnostic[] = [];

    for (const grp of this.crossDefGroups) {
      if (!grp.defs.includes(defShort)) continue;
      const modPath = grp.scope === "module" ? index.getModulePath(arPath) : null;
      const myNameLower = rec.name.toLowerCase();

      for (const [peerPath, peerRec] of index.containers.entries()) {
        if (peerPath === arPath) continue;
        const peerDefShort = shortNameOf(peerRec.def);
        if (!grp.defs.includes(peerDefShort)) continue;
        if (modPath && index.getModulePath(peerPath) !== modPath) continue;
        if (peerRec.name.toLowerCase() === myNameLower) {
          diags.push({
            severity: grp.severity ?? "error",
            code: `UNIQUE_CROSS_NAME:${grp.id}`,
            path: arPath,
            uid: index.getUid(arPath),
            member: "shortName",
            message: `Cross-container SHORT-NAME conflict [${grp.id}]: '${rec.name}' (${defShort}) collides with '${peerRec.name}' (${peerDefShort}, uid=${index.getUid(peerPath)}).`,
            suggestion: grp.description,
          });
          break;
        }
      }
    }
    return diags;
  }

  /**
   * Runs all uniqueness checks across a set of container paths for `validate`.
   */
  validateUniqueness(index: EcucIndex, targetPaths: Iterable<string>): Diagnostic[] {
    const diags: Diagnostic[] = [];
    for (const p of targetPaths) {
      for (const c of this.checkContainerUniqueness(index, p)) {
        diags.push({
          severity: c.constraint.severity ?? "error",
          code: `UNIQUE_KEY_VIOLATION:${c.constraint.id}`,
          path: p,
          uid: index.getUid(p),
          member: c.constraint.fields.join(","),
          message: `Unique key violation [${c.constraint.id}] (${c.constraint.source ?? "rule"}): (${c.keyDisplay}) duplicates existing container '${c.conflictingName}' (uid=${c.conflictingUid}, ${c.conflictingPath}).`,
          suggestion: c.nextFreeSuggestion
            ? `Use a unique value (next free suggestion: ${c.nextFreeSuggestion}).`
            : c.constraint.description,
        });
      }
      diags.push(...this.checkCrossDefNameUniqueness(index, p));
    }
    return diags;
  }
}
