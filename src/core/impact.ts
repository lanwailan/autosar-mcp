import type { SemanticOp } from "../backend/types.js";
import type { CSourceSymbolIndex, NodeCodeLink } from "./codeIndex.js";
import type { EcucIndex } from "./index.js";
import { shortNameOf } from "./index.js";
import type { ProjectKnowledgeGraph } from "./kg.js";

export interface SharedNodeWarning {
  uid: string;
  path: string;
  defName: string;
  inDegree: number;
  isKgSharedType: boolean;
  sampleReferrers: Array<{ uid: string; path: string; refName: string }>;
}

export interface ImpactedReferrer {
  hop: 1 | 2;
  uid: string;
  path: string;
  module: string;
  defName: string;
  viaRef: string;
  targetPath: string;
}

export interface BlastRadiusReport {
  riskLevel: "low" | "medium" | "high";
  riskReasons: string[];
  modifiedCount: number;
  directlyModifiedModules: string[];
  affectedModules: string[];
  affectedFiles: string[];
  protectedFilesTouched: string[];
  sharedNodesTouched: SharedNodeWarning[];
  impactedReferrersCount: number;
  impactedReferrers: ImpactedReferrer[];
  impactedCodeLinks: Array<{ ownerUid: string; ownerPath: string; link: NodeCodeLink }>;
}

/**
 * Computes a pre-commit Blast Radius / Impact Analysis report for pending draft modifications:
 * - Direct & 2-hop upstream referrers across modules
 * - Shared node warnings (high in-degree or kg.json `sharedTypes`)
 * - Affected ARXML files & protected-file alerts
 * - Impacted C/H callback symbols on modified containers (including size/type edits touching sibling callbacks)
 */
export function computeBlastRadius(
  index: EcucIndex,
  modifiedPaths: Set<string>,
  opLog: SemanticOp[],
  kg?: ProjectKnowledgeGraph,
  codeIndex?: CSourceSymbolIndex
): BlastRadiusReport {
  const directlyModifiedModules = new Set<string>();
  const affectedModules = new Set<string>();
  const affectedFiles = new Set<string>();
  const protectedFilesTouched = new Set<string>();
  const sharedNodesTouched: SharedNodeWarning[] = [];
  const impactedReferrers: ImpactedReferrer[] = [];
  const seenReferrers = new Set<string>();
  const impactedCodeLinks: Array<{ ownerUid: string; ownerPath: string; link: NodeCodeLink }> = [];

  for (const op of opLog) {
    if ("writePlan" in op && op.writePlan?.targetFile) {
      affectedFiles.add(op.writePlan.targetFile);
      if (op.writePlan.isProtectedFile) protectedFilesTouched.add(op.writePlan.targetFile);
    }
  }

  for (const p of modifiedPaths) {
    const rec = index.containers.get(p);
    if (!rec) continue;
    const mod = index.getModuleName(p);
    const uid = index.getUid(p) ?? "";
    const defName = index.defById.get(rec.def)?.name ?? shortNameOf(rec.def);
    directlyModifiedModules.add(mod);
    affectedModules.add(mod);
    if (rec.file) affectedFiles.add(rec.file);

    const inEdges = index.refsIn.get(p) ?? [];
    const isKgShared = Boolean(kg?.sharedTypes.has(defName));
    if (inEdges.length >= 2 || isKgShared) {
      sharedNodesTouched.push({
        uid,
        path: p,
        defName,
        inDegree: inEdges.length,
        isKgSharedType: isKgShared,
        sampleReferrers: inEdges.slice(0, 8).map((e) => ({
          uid: index.getUid(e.owner) ?? "",
          path: e.owner,
          refName: e.refName,
        })),
      });
    }

    // 1-hop upstream referrers
    const hop1Owners: string[] = [];
    for (const e of inEdges) {
      if (modifiedPaths.has(e.owner)) continue;
      const oMod = index.getModuleName(e.owner);
      affectedModules.add(oMod);
      const key = `1|${e.owner}|${e.refName}|${p}`;
      if (!seenReferrers.has(key) && impactedReferrers.length < 50) {
        seenReferrers.add(key);
        const oRec = index.containers.get(e.owner);
        impactedReferrers.push({
          hop: 1,
          uid: index.getUid(e.owner) ?? "",
          path: e.owner,
          module: oMod,
          defName: oRec ? index.defById.get(oRec.def)?.name ?? shortNameOf(oRec.def) : "",
          viaRef: e.refName,
          targetPath: p,
        });
      }
      hop1Owners.push(e.owner);
    }

    // 2-hop upstream referrers (bounded to prevent hub explosion)
    for (const h1 of hop1Owners.slice(0, 15)) {
      const h1Parent = index.containers.get(h1)?.parent;
      const h2Sources = [h1, ...(h1Parent ? [h1Parent] : [])];
      for (const src of h2Sources) {
        const edges2 = index.refsIn.get(src) ?? [];
        if (edges2.length > 20) continue; // skip shared hubs
        for (const e2 of edges2) {
          if (modifiedPaths.has(e2.owner)) continue;
          const oMod = index.getModuleName(e2.owner);
          affectedModules.add(oMod);
          const key = `2|${e2.owner}|${e2.refName}|${src}`;
          if (!seenReferrers.has(key) && impactedReferrers.length < 50) {
            seenReferrers.add(key);
            const oRec = index.containers.get(e2.owner);
            impactedReferrers.push({
              hop: 2,
              uid: index.getUid(e2.owner) ?? "",
              path: e2.owner,
              module: oMod,
              defName: oRec ? index.defById.get(oRec.def)?.name ?? shortNameOf(oRec.def) : "",
              viaRef: e2.refName,
              targetPath: src,
            });
          }
        }
      }
    }

    // C/H callback symbols on modified containers
    if (codeIndex?.loaded) {
      for (const link of codeIndex.getCodeLinksForNode(index, p)) {
        impactedCodeLinks.push({ ownerUid: uid, ownerPath: p, link });
      }
    }
  }

  const riskReasons: string[] = [];
  const hasDeletes = opLog.some((o) => o.type === "delete_container");
  if (protectedFilesTouched.size > 0) {
    riskReasons.push(`Touches ${protectedFilesTouched.size} protected/generated ARXML file(s)`);
  }
  if (sharedNodesTouched.length > 0) {
    riskReasons.push(`Modifies ${sharedNodesTouched.length} shared/multi-referenced node(s)`);
  }
  if (hasDeletes) {
    riskReasons.push("Includes subtree deletion(s)");
  }
  if (affectedModules.size > directlyModifiedModules.size) {
    riskReasons.push(
      `Cross-module blast radius spans ${affectedModules.size} modules (${Array.from(affectedModules).join(", ")})`
    );
  }
  if (impactedCodeLinks.some((c) => !c.link.found)) {
    riskReasons.push("References C callback symbol(s) not found in indexed .c/.h sources");
  }

  let riskLevel: "low" | "medium" | "high" = "low";
  if (protectedFilesTouched.size > 0 || (hasDeletes && impactedReferrers.length > 0) || sharedNodesTouched.some((s) => s.inDegree >= 5)) {
    riskLevel = "high";
  } else if (riskReasons.length > 0) {
    riskLevel = "medium";
  }

  return {
    riskLevel,
    riskReasons,
    modifiedCount: modifiedPaths.size,
    directlyModifiedModules: Array.from(directlyModifiedModules).sort(),
    affectedModules: Array.from(affectedModules).sort(),
    affectedFiles: Array.from(affectedFiles).sort(),
    protectedFilesTouched: Array.from(protectedFilesTouched).sort(),
    sharedNodesTouched,
    impactedReferrersCount: impactedReferrers.length,
    impactedReferrers,
    impactedCodeLinks,
  };
}
