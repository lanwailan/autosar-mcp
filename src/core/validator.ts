import type { Diagnostic, LinkRule, RulesConfig, SchemaDefinition } from "../backend/types.js";
import type { EditsPolicy } from "./edits.js";
import { EcucIndex, shortNameOf } from "./index.js";
import type { UniquenessEngine } from "./uniqueness.js";

export function parseNumeric(val: string): number | null {
  const trimmed = val.trim();
  if (/^0x[0-9a-f]+$/i.test(trimmed)) {
    const n = Number.parseInt(trimmed, 16);
    return Number.isNaN(n) ? null : n;
  }
  if (/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isNaN(n) ? null : n;
  }
  return null;
}

/**
 * Normalize numeric input for integer params: converts hex literals like "0xF18D"
 * to canonical decimal string ("61837") matching AUTOSAR EcucValues JSON convention.
 */
export function normalizeParamValue(def: SchemaDefinition, value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (def.paramType === "integer" && /^0x[0-9a-f]+$/i.test(trimmed)) {
    const n = Number.parseInt(trimmed, 16);
    if (!Number.isNaN(n)) return String(n);
  }
  if (def.paramType === "boolean") {
    const lower = trimmed.toLowerCase();
    if (lower === "1") return "true";
    if (lower === "0") return "false";
    if (lower === "true" || lower === "false") return lower;
  }
  return value;
}

/**
 * Format an integer ID-like parameter with a hex hint for readability (e.g. "61840 (0xF190)").
 */
export function formatParamDisplay(paramName: string, value: string | null): string {
  if (value === null) return "<null>";
  if (
    /(Identifier|CanId|ServiceId|SubFunction|RoutineId|PduId|Address|Mask)$/i.test(paramName) &&
    /^\d+$/.test(value.trim())
  ) {
    const n = Number(value.trim());
    if (Number.isInteger(n) && n >= 16 && n <= 0xffffffff) {
      const hex = n.toString(16).toUpperCase().padStart(n > 0xffff ? 8 : 4, "0");
      return `${value} (0x${hex})`;
    }
  }
  return value;
}

/**
 * Validates a single parameter value against its SchemaDefinition.
 * Returns an error message string if invalid, or null if valid.
 */
export function validateParamValue(def: SchemaDefinition, value: string | null): string | null {
  if (value === null || value === "") {
    if (def.lower >= 1) {
      return `Required parameter '${def.name}' cannot be empty.`;
    }
    return null;
  }

  switch (def.paramType) {
    case "boolean": {
      const lower = value.trim().toLowerCase();
      if (!["true", "false", "1", "0"].includes(lower)) {
        return `Parameter '${def.name}' expects boolean (true/false/1/0), got '${value}'.`;
      }
      return null;
    }
    case "integer": {
      const num = parseNumeric(value);
      if (num === null || !Number.isInteger(num)) {
        return `Parameter '${def.name}' expects integer, got '${value}'.`;
      }
      if (def.min !== undefined) {
        const min = parseNumeric(def.min);
        if (min !== null && num < min) {
          return `Parameter '${def.name}' value ${num} is below min ${def.min}.`;
        }
      }
      if (def.max !== undefined) {
        const max = parseNumeric(def.max);
        if (max !== null && num > max) {
          return `Parameter '${def.name}' value ${num} exceeds max ${def.max}.`;
        }
      }
      return null;
    }
    case "float": {
      const num = parseNumeric(value);
      if (num === null) {
        return `Parameter '${def.name}' expects float, got '${value}'.`;
      }
      if (def.min !== undefined) {
        const min = parseNumeric(def.min);
        if (min !== null && num < min) {
          return `Parameter '${def.name}' value ${num} is below min ${def.min}.`;
        }
      }
      if (def.max !== undefined) {
        const max = parseNumeric(def.max);
        if (max !== null && num > max) {
          return `Parameter '${def.name}' value ${num} exceeds max ${def.max}.`;
        }
      }
      return null;
    }
    case "enumeration": {
      if (def.literals && def.literals.length > 0 && !def.literals.includes(value)) {
        return `Parameter '${def.name}' expects one of [${def.literals.join(", ")}], got '${value}'.`;
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * Checks if a target container's definition matches a ref definition's allowed DESTINATION-REF list.
 */
export function isValidRefDestination(
  index: EcucIndex,
  refDef: SchemaDefinition,
  targetPath: string
): { valid: boolean; reason?: string } {
  const targetRec = index.containers.get(targetPath);
  if (!targetRec) {
    if (refDef.refType === "foreign-reference") {
      // Foreign references often point outside EcucValues (e.g., BswModuleEntry, SystemTemplate)
      return { valid: true };
    }
    return { valid: false, reason: `Target container '${targetPath}' does not exist in project.` };
  }

  const allowed = refDef.dest ?? [];
  if (allowed.length === 0) return { valid: true };

  if (allowed.includes(targetRec.def)) return { valid: true };
  // Also accept matching trailing short name when vendor namespaces differ (/AUTOSAR/EcucDefs vs /AUTOSAR_X/EcucModuleDefs)
  const targetDefShort = shortNameOf(targetRec.def);
  if (allowed.some((d) => shortNameOf(d) === targetDefShort)) {
    return { valid: true };
  }

  return {
    valid: false,
    reason: `Ref '${refDef.name}' expects destination def in [${allowed.map(shortNameOf).join(", ")}], got '${targetDefShort}' (${targetRec.def}).`,
  };
}

/**
 * Runs schema-level semantic validation + edits policy checks + SQL-style UNIQUE/PK checks + declarative cross-module link rules.
 */
export function validateScope(
  index: EcucIndex,
  rulesConfig: RulesConfig,
  targetPaths: Iterable<string>,
  editsPolicy?: EditsPolicy,
  uniqueness?: UniquenessEngine
): Diagnostic[] {
  const diags: Diagnostic[] = [];
  const pathSet = new Set(targetPaths);

  for (const p of pathSet) {
    const rec = index.containers.get(p);
    if (!rec) continue;
    const uid = index.getUid(p);
    const def = index.defById.get(rec.def);

    if (!def) {
      diags.push({
        severity: "warning",
        code: "UNRESOLVED_DEF",
        path: p,
        uid,
        message: `Container definition '${rec.def}' not found in schema.`,
      });
      continue;
    }

    if (editsPolicy && !editsPolicy.isContainerEnabled(rec.def)) {
      diags.push({
        severity: "warning",
        code: "POLICY_DISABLED_CONTAINER",
        path: p,
        uid,
        message: `Container '${rec.name}' uses definition '${def.name}' which is disabled in project edits policy.`,
      });
    }

    const params = index.paramsByOwner.get(p) ?? [];
    const refs = index.refsOut.get(p) ?? [];
    const kids = index.childrenByParent.get(p) ?? [];

    // Count occurrences per child definition
    const paramCount = new Map<string, number>();
    for (const pm of params) {
      paramCount.set(pm.def, (paramCount.get(pm.def) ?? 0) + 1);
      const pDef = index.defById.get(pm.def);
      if (pDef) {
        const pPol = editsPolicy?.getParamPolicy(rec.def, pm.def);
        if (pPol && !pPol.enabled) {
          diags.push({
            severity: "warning",
            code: "POLICY_DISABLED_PARAM",
            path: p,
            uid,
            member: pDef.name,
            message: `Parameter '${pDef.name}' is disabled in project edits policy.`,
          });
        }
        const err = validateParamValue(pDef, pm.value);
        if (err) {
          diags.push({
            severity: "error",
            code: "INVALID_PARAM_VALUE",
            path: p,
            uid,
            member: pDef.name,
            message: err,
          });
        }
      }
    }

    const refCount = new Map<string, number>();
    for (const r of refs) {
      refCount.set(r.def, (refCount.get(r.def) ?? 0) + 1);
      const rDef = index.defById.get(r.def);
      if (rDef) {
        const rPol = editsPolicy?.getRefPolicy(rec.def, r.def);
        if (rPol && !rPol.enabled) {
          diags.push({
            severity: "warning",
            code: "POLICY_DISABLED_REF",
            path: p,
            uid,
            member: rDef.name,
            message: `Reference '${rDef.name}' is disabled in project edits policy.`,
          });
        }
        const check = isValidRefDestination(index, rDef, r.target);
        if (!check.valid) {
          diags.push({
            severity: "error",
            code: r.targetExists ? "INVALID_REF_DEST_TYPE" : "DANGLING_REF",
            path: p,
            uid,
            member: rDef.name,
            message: check.reason ?? `Invalid reference '${rDef.name}' -> '${r.target}'.`,
          });
        }
      }
    }

    const childDefCount = new Map<string, number>();
    for (const kp of kids) {
      const kRec = index.containers.get(kp);
      if (!kRec) continue;
      childDefCount.set(kRec.def, (childDefCount.get(kRec.def) ?? 0) + 1);
    }

    // Check multiplicity constraints from schema
    const childDefs = index.getChildDefs(rec.def);
    for (const { id: cDefId, def: cDef } of childDefs) {
      let count = 0;
      if (cDef.kind === "param") {
        count = paramCount.get(cDefId) ?? 0;
      } else if (cDef.kind === "ref") {
        count = refCount.get(cDefId) ?? 0;
      } else if (cDef.kind === "container") {
        count = childDefCount.get(cDefId) ?? 0;
      } else if (cDef.kind === "choice") {
        // Count both direct choice-container instances (e.g. DcmDslConnection) and direct alternative sub-container instances
        count = childDefCount.get(cDefId) ?? 0;
        const alts = index.defChildren.get(cDefId) ?? [];
        for (const a of alts) count += childDefCount.get(a) ?? 0;
      }

      // Skip missing-required diagnostics for members marked disabled or externally provided in edits policy
      if (cDef.lower >= 1 && count < cDef.lower) {
        const isDisabledOrExternal =
          (cDef.kind === "param" &&
            (() => {
              const pPol = editsPolicy?.getParamPolicy(rec.def, cDefId);
              return Boolean(pPol && (!pPol.enabled || pPol.external));
            })()) ||
          (cDef.kind === "ref" &&
            (() => {
              const rPol = editsPolicy?.getRefPolicy(rec.def, cDefId);
              return Boolean(rPol && (!rPol.enabled || rPol.external));
            })()) ||
          ((cDef.kind === "container" || cDef.kind === "choice") &&
            Boolean(editsPolicy && !editsPolicy.isContainerEnabled(cDefId)));

        if (!isDisabledOrExternal) {
          const hasDefault = cDef.kind === "param" && cDef.default !== undefined;
          diags.push({
            severity: hasDefault ? "warning" : "error",
            code: "MULTIPLICITY_UNDERFLOW",
            path: p,
            uid,
            member: cDef.name,
            message: `Missing required ${cDef.kind} '${cDef.name}' (found ${count}, min ${cDef.lower}${hasDefault ? `, default='${cDef.default}'` : ""}).`,
          });
        }
      }

      if (cDef.upper !== "*" && count > cDef.upper) {
        const isSplitContainer = Boolean(rec.occurrences && rec.occurrences.length > 1);
        if (isSplitContainer && cDef.kind === "param" && cDef.upper === 1) {
          const vals = params.filter((pm) => pm.def === cDefId).map((pm) => pm.value);
          const uniqueVals = new Set(vals);
          if (uniqueVals.size <= 1) {
            diags.push({
              severity: "warning",
              code: "SPLIT_DUPLICATE_PARAM",
              path: p,
              uid,
              member: cDef.name,
              message: `Split container '${rec.name}' repeats identical param '${cDef.name}'='${vals[0]}' across ${count} file occurrences.`,
            });
          } else {
            diags.push({
              severity: "error",
              code: "SPLIT_CONFLICT_PARAM",
              path: p,
              uid,
              member: cDef.name,
              message: `Split container '${rec.name}' has conflicting values [${Array.from(uniqueVals).join(", ")}] for '${cDef.name}' across files.`,
            });
          }
        } else if (isSplitContainer && cDef.kind === "ref" && cDef.upper === 1) {
          const targets = refs.filter((r) => r.def === cDefId).map((r) => r.target);
          const uniqueTargets = new Set(targets);
          if (uniqueTargets.size <= 1) {
            diags.push({
              severity: "warning",
              code: "SPLIT_DUPLICATE_REF",
              path: p,
              uid,
              member: cDef.name,
              message: `Split container '${rec.name}' repeats identical ref '${cDef.name}'->'${targets[0]}' across ${count} file occurrences.`,
            });
          } else {
            diags.push({
              severity: "error",
              code: "SPLIT_CONFLICT_REF",
              path: p,
              uid,
              member: cDef.name,
              message: `Split container '${rec.name}' has conflicting ref targets [${Array.from(uniqueTargets).join(", ")}] for '${cDef.name}' across files.`,
            });
          }
        } else {
          diags.push({
            severity: "error",
            code: "MULTIPLICITY_OVERFLOW",
            path: p,
            uid,
            member: cDef.name,
            message: `Too many '${cDef.name}' ${cDef.kind} entries (found ${count}, max ${cDef.upper}).`,
          });
        }
      }
    }
  }

  // Evaluate SQL-style PRIMARY KEY / UNIQUE constraints
  if (uniqueness) {
    diags.push(...uniqueness.validateUniqueness(index, pathSet));
  }

  // Evaluate declarative cross-module link rules (config rules + edits policy edges) and detect contradicting rules
  const allRules: LinkRule[] = [
    ...(rulesConfig.rules ?? []),
    ...(editsPolicy ? editsPolicy.toLinkRules() : []),
  ];
  const ruleDemands = new Map<string, Array<{ ruleId: string; value: string; path: string; param: string }>>();
  for (const rule of allRules) {
    if (rule.enabled === false) continue;
    evaluateLinkRule(index, rule, pathSet, diags, ruleDemands);
  }
  for (const [, demands] of ruleDemands.entries()) {
    const distinctVals = new Set(demands.map((d) => d.value));
    if (distinctVals.size > 1) {
      const sample = demands[0];
      diags.push({
        severity: "error",
        code: "RULE_CONFLICT",
        path: sample.path,
        uid: index.getUid(sample.path),
        member: sample.param,
        message: `Conflicting link rules on '${shortNameOf(sample.path)}.${sample.param}': ${demands
          .map((d) => `${d.ruleId} requires '${d.value}'`)
          .join(" vs ")}.`,
      });
    }
  }

  return diags;
}

function matchesDef(defId: string, matcher: string): boolean {
  return defId === matcher || shortNameOf(defId) === matcher;
}

function findParamOnTargetOrChild(
  index: EcucIndex,
  targetPath: string,
  paramSpec: string
): { ownerPath: string; value: string | null } | undefined {
  // Support dot notation like "ComMNetworkManagement.ComMNmVariant"
  if (paramSpec.includes(".")) {
    const [childDefName, paramName] = paramSpec.split(".", 2);
    const childPath = (index.childrenByParent.get(targetPath) ?? []).find((cp) => {
      const cRec = index.containers.get(cp);
      return cRec && matchesDef(cRec.def, childDefName);
    });
    if (!childPath) return undefined;
    const pm = (index.paramsByOwner.get(childPath) ?? []).find(
      (x) => shortNameOf(x.def) === paramName || x.def === paramName
    );
    return pm ? { ownerPath: childPath, value: pm.value } : undefined;
  }
  const pm = (index.paramsByOwner.get(targetPath) ?? []).find(
    (x) => shortNameOf(x.def) === paramSpec || x.def === paramSpec
  );
  return pm ? { ownerPath: targetPath, value: pm.value } : undefined;
}

function evaluateLinkRule(
  index: EcucIndex,
  rule: LinkRule,
  scopePaths: Set<string>,
  diags: Diagnostic[],
  ruleDemands?: Map<string, Array<{ ruleId: string; value: string; path: string; param: string }>>
): void {
  for (const p of scopePaths) {
    const rec = index.containers.get(p);
    if (!rec || !matchesDef(rec.def, rule.sourceDef)) continue;

    // Check `when`
    if (rule.when.kind === "param") {
      const whenCond = rule.when;
      const pm = findParamOnTargetOrChild(index, p, whenCond.param);
      if (!pm || pm.value !== whenCond.value) continue;
    }

    // Resolve target nodes via `via`
    const targets: string[] = [];
    if (rule.via.kind === "self") {
      targets.push(p);
    } else if (rule.via.kind === "ref") {
      const viaRef = rule.via;
      const refs = (index.refsOut.get(p) ?? []).filter(
        (r) => r.refName === viaRef.refName || r.def === viaRef.refName
      );
      for (const r of refs) {
        if (r.targetExists) targets.push(r.target);
      }
    }

    for (const targetPath of targets) {
      const tRec = index.containers.get(targetPath);
      if (!tRec || !matchesDef(tRec.def, rule.targetDef)) continue;

      for (const action of rule.then) {
        if (action.do === "paramEquals") {
          if (ruleDemands) {
            const k = `${targetPath}|${action.param}`;
            const list = ruleDemands.get(k) ?? [];
            list.push({ ruleId: rule.id, value: action.value, path: targetPath, param: action.param });
            ruleDemands.set(k, list);
          }
          const pm = findParamOnTargetOrChild(index, targetPath, action.param);
          if (!pm || pm.value !== action.value) {
            diags.push({
              severity: rule.severity ?? "warning",
              code: `RULE:${rule.id}`,
              path: pm?.ownerPath ?? targetPath,
              uid: index.getUid(pm?.ownerPath ?? targetPath),
              member: action.param,
              message: `[${rule.name}] Expected ${action.param}='${action.value}' on ${shortNameOf(targetPath)}, got '${pm?.value ?? "<unset>"}' (triggered by ${shortNameOf(p)}).`,
              suggestion: rule.suggestion,
            });
          }
        } else if (action.do === "paramPresent") {
          const pm = findParamOnTargetOrChild(index, targetPath, action.param);
          if (!pm || pm.value === null || pm.value === "") {
            diags.push({
              severity: rule.severity ?? "warning",
              code: `RULE:${rule.id}`,
              path: targetPath,
              uid: index.getUid(targetPath),
              member: action.param,
              message: `[${rule.name}] Expected parameter '${action.param}' to be set on ${shortNameOf(targetPath)}.`,
              suggestion: rule.suggestion,
            });
          }
        } else if (action.do === "childExists") {
          const hasChild = (index.childrenByParent.get(targetPath) ?? []).some((cp) => {
            const cRec = index.containers.get(cp);
            return cRec && matchesDef(cRec.def, action.childDef);
          });
          if (!hasChild) {
            diags.push({
              severity: rule.severity ?? "warning",
              code: `RULE:${rule.id}`,
              path: targetPath,
              uid: index.getUid(targetPath),
              member: action.childDef,
              message: `[${rule.name}] Expected child container '${action.childDef}' under ${shortNameOf(targetPath)}.`,
              suggestion: rule.suggestion,
            });
          }
        }
      }
    }
  }
}
