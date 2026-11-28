import type { EcucIndex } from "./index.js";
import { shortNameOf } from "./index.js";

export interface VariantDiffResult {
  moduleFilter?: string;
  onlyInReferenceCount: number;
  onlyInTargetCount: number;
  paramDiffCount: number;
  refDiffCount: number;
  onlyInReference: Array<{ path: string; defName: string; file?: string }>;
  onlyInTarget: Array<{ path: string; defName: string; file?: string }>;
  paramDiffs: Array<{ path: string; param: string; refValues: Array<string | null>; targetValues: Array<string | null> }>;
  refDiffs: Array<{ path: string; ref: string; refTargets: string[]; targetTargets: string[] }>;
}

export interface MigrationScriptResult {
  sourceRootPath: string;
  exportedContainers: string[];
  unresolvedExternalRefs: Array<{ fromPath: string; refName: string; targetPath: string }>;
  aqlScript: string;
}

/**
 * Compares a reference variant (`refIndex`) against the active target workspace (`targetIndex`)
 * at container, parameter, and reference granularity.
 */
export function diffVariants(
  refIndex: EcucIndex,
  targetIndex: EcucIndex,
  moduleFilter?: string,
  limit = 50
): VariantDiffResult {
  const modLower = moduleFilter?.toLowerCase();
  const inScope = (idx: EcucIndex, p: string) =>
    !modLower || idx.getModuleName(p).toLowerCase() === modLower;

  const onlyInReference: VariantDiffResult["onlyInReference"] = [];
  const onlyInTarget: VariantDiffResult["onlyInTarget"] = [];
  const paramDiffs: VariantDiffResult["paramDiffs"] = [];
  const refDiffs: VariantDiffResult["refDiffs"] = [];

  let onlyInReferenceCount = 0;
  let onlyInTargetCount = 0;
  let paramDiffCount = 0;
  let refDiffCount = 0;

  for (const [p, rec] of refIndex.containers.entries()) {
    if (!inScope(refIndex, p)) continue;
    if (!targetIndex.containers.has(p)) {
      onlyInReferenceCount++;
      if (onlyInReference.length < limit) {
        onlyInReference.push({
          path: p,
          defName: refIndex.defById.get(rec.def)?.name ?? shortNameOf(rec.def),
          file: rec.file,
        });
      }
      continue;
    }

    // Compare params on shared container
    const refParams = new Map<string, Array<string | null>>();
    for (const pm of refIndex.paramsByOwner.get(p) ?? []) {
      const name = shortNameOf(pm.def);
      const list = refParams.get(name) ?? [];
      list.push(pm.value);
      refParams.set(name, list);
    }
    const tgtParams = new Map<string, Array<string | null>>();
    for (const pm of targetIndex.paramsByOwner.get(p) ?? []) {
      const name = shortNameOf(pm.def);
      const list = tgtParams.get(name) ?? [];
      list.push(pm.value);
      tgtParams.set(name, list);
    }
    const allParamNames = new Set([...refParams.keys(), ...tgtParams.keys()]);
    for (const name of allParamNames) {
      const rv = [...(refParams.get(name) ?? [])].sort();
      const tv = [...(tgtParams.get(name) ?? [])].sort();
      if (JSON.stringify(rv) !== JSON.stringify(tv)) {
        paramDiffCount++;
        if (paramDiffs.length < limit) {
          paramDiffs.push({ path: p, param: name, refValues: rv, targetValues: tv });
        }
      }
    }

    // Compare refs on shared container
    const refRefs = new Map<string, string[]>();
    for (const r of refIndex.refsOut.get(p) ?? []) {
      const list = refRefs.get(r.refName) ?? [];
      list.push(r.target);
      refRefs.set(r.refName, list);
    }
    const tgtRefs = new Map<string, string[]>();
    for (const r of targetIndex.refsOut.get(p) ?? []) {
      const list = tgtRefs.get(r.refName) ?? [];
      list.push(r.target);
      tgtRefs.set(r.refName, list);
    }
    const allRefNames = new Set([...refRefs.keys(), ...tgtRefs.keys()]);
    for (const name of allRefNames) {
      const rv = [...(refRefs.get(name) ?? [])].sort();
      const tv = [...(tgtRefs.get(name) ?? [])].sort();
      if (JSON.stringify(rv) !== JSON.stringify(tv)) {
        refDiffCount++;
        if (refDiffs.length < limit) {
          refDiffs.push({ path: p, ref: name, refTargets: rv, targetTargets: tv });
        }
      }
    }
  }

  for (const [p, rec] of targetIndex.containers.entries()) {
    if (!inScope(targetIndex, p)) continue;
    if (!refIndex.containers.has(p)) {
      onlyInTargetCount++;
      if (onlyInTarget.length < limit) {
        onlyInTarget.push({
          path: p,
          defName: targetIndex.defById.get(rec.def)?.name ?? shortNameOf(rec.def),
          file: rec.file,
        });
      }
    }
  }

  return {
    moduleFilter,
    onlyInReferenceCount,
    onlyInTargetCount,
    paramDiffCount,
    refDiffCount,
    onlyInReference,
    onlyInTarget,
    paramDiffs,
    refDiffs,
  };
}

function quoteAqlLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

/**
 * Exports a functional configuration slice (container subtree + optional 1-hop same-module companion targets
 * like DcmDspDid -> DcmDspDidInfo & DcmDspData) from `refIndex` as an executable, auditable `exec_aql` script
 * ready for `dryRun=true` preview on `targetIndex` (Cross-Variant Cherry-Pick).
 */
export function exportSliceAsAqlMigration(
  refIndex: EcucIndex,
  targetIndex: EcucIndex,
  rootPathOrUid: string,
  includeCompanions = true
): MigrationScriptResult {
  const rootPath = refIndex.resolvePath(rootPathOrUid);
  if (!rootPath) {
    throw new Error(`Reference node '${rootPathOrUid}' not found in reference project.`);
  }
  const rootModule = refIndex.getModuleName(rootPath);

  // 1. Collect subtree paths (top-down)
  const subtreePaths = refIndex.getSubtreePaths(rootPath);
  const includedSet = new Set<string>(subtreePaths);

  // 2. Optionally collect 1-hop same-module companion targets missing in targetIndex
  const companionPaths: string[] = [];
  if (includeCompanions) {
    for (const p of subtreePaths) {
      for (const edge of refIndex.refsOut.get(p) ?? []) {
        if (!edge.targetExists) continue;
        if (includedSet.has(edge.target)) continue;
        if (refIndex.getModuleName(edge.target) !== rootModule) continue;
        // Skip shared hubs (inDegree >= 8) if already present in target
        if (targetIndex.containers.has(edge.target)) continue;
        for (const sub of refIndex.getSubtreePaths(edge.target)) {
          if (!includedSet.has(sub)) {
            includedSet.add(sub);
            companionPaths.push(sub);
          }
        }
      }
    }
  }

  // Emit companions first (so main subtree references can bind to their `$var` handles!)
  const orderedPaths = [...companionPaths, ...subtreePaths];
  const varByPath = new Map<string, string>();
  const lines: string[] = [
    `-- Auto-generated AQL cross-variant migration script for ${rootPath}`,
    `-- Run with exec_aql(dryRun=true) first to preview writePlans, diffs, and validation diagnostics.`,
    "",
  ];
  const unresolvedExternalRefs: MigrationScriptResult["unresolvedExternalRefs"] = [];

  for (let i = 0; i < orderedPaths.length; i++) {
    const p = orderedPaths[i];
    const rec = refIndex.containers.get(p)!;
    const defName = refIndex.defById.get(rec.def)?.name ?? shortNameOf(rec.def);
    const shortName = rec.name.split("#")[0];
    const varName = `$n${i + 1}`;
    varByPath.set(p, varName);

    const parentRef = rec.parent
      ? varByPath.get(rec.parent) ?? rec.parent
      : "/";

    // Group params & refs on this container
    const pMap = new Map<string, string[]>();
    for (const pm of refIndex.paramsByOwner.get(p) ?? []) {
      if (pm.value === null) continue;
      const pName = refIndex.defById.get(pm.def)?.name ?? shortNameOf(pm.def);
      const list = pMap.get(pName) ?? [];
      list.push(pm.value);
      pMap.set(pName, list);
    }

    const rMap = new Map<string, string[]>();
    for (const rf of refIndex.refsOut.get(p) ?? []) {
      const list = rMap.get(rf.refName) ?? [];
      list.push(rf.target);
      rMap.set(rf.refName, list);
    }

    const assignments: string[] = [];
    for (const [pName, vals] of pMap.entries()) {
      if (vals.length === 1) {
        assignments.push(`${pName} = ${quoteAqlLiteral(vals[0])}`);
      } else {
        assignments.push(`${pName} = [${vals.map(quoteAqlLiteral).join(", ")}]`);
      }
    }

    for (const [rName, targets] of rMap.entries()) {
      const formattedTargets: string[] = [];
      for (const t of targets) {
        const bound = varByPath.get(t);
        if (bound) {
          formattedTargets.push(bound);
        } else {
          if (!targetIndex.containers.has(t)) {
            unresolvedExternalRefs.push({ fromPath: p, refName: rName, targetPath: t });
          }
          formattedTargets.push(t);
        }
      }
      if (formattedTargets.length === 1) {
        assignments.push(`${rName} -> ${formattedTargets[0]}`);
      } else {
        assignments.push(`${rName} -> [${formattedTargets.join(", ")}]`);
      }
    }

    if (unresolvedExternalRefs.some((u) => u.fromPath === p)) {
      lines.push(`-- WARNING: Some external ref target(s) below do not exist in target project yet; adjust before applying.`);
    }

    const setPart = assignments.length > 0 ? `\n  SET ${assignments.join(",\n      ")}` : "";
    lines.push(`${varName} = CREATE ${defName} ${shortName} UNDER ${parentRef}${setPart};`);
  }

  return {
    sourceRootPath: rootPath,
    exportedContainers: orderedPaths,
    unresolvedExternalRefs,
    aqlScript: lines.join("\n"),
  };
}
