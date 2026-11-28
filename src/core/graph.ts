import type { RulesConfig } from "../backend/types.js";
import { EcucIndex, shortNameOf, type RefEdge } from "./index.js";
import type { ProjectKnowledgeGraph } from "./kg.js";

export interface ReferenceView {
  direction: "out" | "in";
  refName: string;
  refDef: string;
  peerPath: string;
  peerUid?: string;
  peerName: string;
  peerDefName?: string;
  peerModule?: string;
  targetExists: boolean;
}

export interface ChainStep {
  hop: number;
  fromUid: string;
  fromPath: string;
  fromModule: string;
  fromDefName: string;
  via: string;
  direction: "out" | "in";
  toUid?: string;
  toPath: string;
  toModule: string;
  toDefName: string;
  nodeRole: "normal" | "junction" | "hub" | "external";
}

export interface TraceChainResult {
  startUid: string;
  startPath: string;
  startDefName: string;
  maxHops: number;
  nodesVisited: number;
  stoppedAtHubs: Array<{ uid: string; path: string; defName: string; inDegree: number }>;
  steps: ChainStep[];
}

export function getReferences(
  index: EcucIndex,
  targetPath: string,
  direction: "out" | "in" | "both" = "both",
  depth = 1
): { rootUid: string; rootPath: string; outgoing: ReferenceView[]; incoming: ReferenceView[] } {
  const rootUid = index.getUid(targetPath) ?? "";
  const outgoing: ReferenceView[] = [];
  const incoming: ReferenceView[] = [];

  const collect = (
    startPath: string,
    dir: "out" | "in",
    maxD: number,
    bucket: ReferenceView[]
  ) => {
    const visited = new Set<string>([startPath]);
    let frontier = [startPath];

    for (let d = 0; d < maxD && frontier.length > 0; d++) {
      const next: string[] = [];
      for (const cur of frontier) {
        const edges: RefEdge[] =
          dir === "out" ? index.refsOut.get(cur) ?? [] : index.refsIn.get(cur) ?? [];
        for (const e of edges) {
          const peerPath = dir === "out" ? e.target : e.owner;
          const peerRec = index.containers.get(peerPath);
          const peerDef = peerRec ? index.defById.get(peerRec.def) : undefined;
          bucket.push({
            direction: dir,
            refName: e.refName,
            refDef: e.def,
            peerPath,
            peerUid: index.getUid(peerPath),
            peerName: peerRec?.name ?? shortNameOf(peerPath),
            peerDefName: peerDef?.name ?? (peerRec ? shortNameOf(peerRec.def) : undefined),
            peerModule: peerRec ? index.getModuleName(peerPath) : undefined,
            targetExists: dir === "out" ? e.targetExists : true,
          });
          if (peerRec && !visited.has(peerPath)) {
            visited.add(peerPath);
            next.push(peerPath);
          }
        }
      }
      frontier = next;
    }
  };

  if (direction === "out" || direction === "both") {
    collect(targetPath, "out", Math.max(1, Math.min(depth, 4)), outgoing);
  }
  if (direction === "in" || direction === "both") {
    collect(targetPath, "in", Math.max(1, Math.min(depth, 4)), incoming);
  }

  return { rootUid, rootPath: targetPath, outgoing, incoming };
}

/**
 * Junction-aware, hub-bounded cross-module chain tracer.
 *
 * - Traverses outgoing refs AND child-owned refs (e.g., DcmDspDid -> DcmDspDidSignal -> DcmDspData).
 * - At junction nodes (e.g., EcuC Pdu), traverses incoming refs to cross into peer modules
 *   (e.g., Dcm -> EcuC Pdu <- PduR -> CanTp -> CanIf -> Can).
 * - Stops reverse expansion at high in-degree shared hubs (e.g., DcmDspSessionRow) to prevent graph explosion.
 */
export function traceChain(
  index: EcucIndex,
  startPath: string,
  rulesConfig: RulesConfig,
  maxHops = 4,
  maxSteps = 80,
  kg?: ProjectKnowledgeGraph
): TraceChainResult {
  const junctionSet = new Set([
    ...(rulesConfig.junctionDefs ?? ["Pdu", "EcucPdu"]),
    ...(kg ? Array.from(kg.junctionTypes) : []),
  ]);
  const sharedTypeSet = kg ? kg.sharedTypes : new Set<string>();
  const hubThreshold = rulesConfig.hubThreshold ?? 12;

  const isJunction = (p: string): boolean => {
    const rec = index.containers.get(p);
    if (!rec) return false;
    const defName = index.defById.get(rec.def)?.name ?? shortNameOf(rec.def);
    if (junctionSet.has(defName)) return true;
    // Heuristic: referenced by >= 3 distinct modules and has no outgoing refs
    const inEdges = index.refsIn.get(p) ?? [];
    const outEdges = index.refsOut.get(p) ?? [];
    if (outEdges.length === 0 && inEdges.length >= 2) {
      const mods = new Set(inEdges.map((e) => index.getModuleName(e.owner)));
      if (mods.size >= 2) return true;
    }
    return false;
  };

  const classifyRole = (p: string): "normal" | "junction" | "hub" | "external" => {
    const rec = index.containers.get(p);
    if (!rec) return "external";
    if (isJunction(p)) return "junction";
    const defName = index.defById.get(rec.def)?.name ?? shortNameOf(rec.def);
    if (sharedTypeSet.has(defName)) return "hub";
    const inDeg = (index.refsIn.get(p) ?? []).length;
    if (inDeg >= hubThreshold) return "hub";
    return "normal";
  };

  const startRec = index.containers.get(startPath)!;
  const startDefName = index.defById.get(startRec.def)?.name ?? shortNameOf(startRec.def);
  const visited = new Set<string>([startPath]);
  const seenEdges = new Set<string>();
  const stoppedAtHubsMap = new Map<string, { uid: string; path: string; defName: string; inDegree: number }>();
  const steps: ChainStep[] = [];

  type FrontierItem = { path: string; hop: number };
  const queue: FrontierItem[] = [{ path: startPath, hop: 0 }];

  // Also seed direct child containers' refs at the same hop for object-level traversal
  const seedSubtree = (root: string, baseHop: number) => {
    const kids = index.childrenByParent.get(root) ?? [];
    for (const k of kids) {
      if (!visited.has(k) && (index.refsOut.get(k)?.length ?? 0) > 0) {
        visited.add(k);
        queue.push({ path: k, hop: baseHop });
      }
    }
  };
  seedSubtree(startPath, 0);

  while (queue.length > 0 && steps.length < maxSteps) {
    const { path: cur, hop } = queue.shift()!;
    if (hop >= maxHops) continue;

    const curRec = index.containers.get(cur);
    if (!curRec) continue;
    const curUid = index.getUid(cur) ?? "";
    const curModule = index.getModuleName(cur);
    const curDefName = index.defById.get(curRec.def)?.name ?? shortNameOf(curRec.def);
    const curRole = classifyRole(cur);

    // 1. Outgoing references
    for (const edge of index.refsOut.get(cur) ?? []) {
      if (steps.length >= maxSteps) break;
      const edgeKey = `${cur}|${edge.refName}|${edge.target}`;
      if (seenEdges.has(edgeKey)) continue;
      seenEdges.add(edgeKey);
      const toRole = classifyRole(edge.target);
      const toRec = index.containers.get(edge.target);
      const toDefName = toRec
        ? index.defById.get(toRec.def)?.name ?? shortNameOf(toRec.def)
        : "External";
      const toModule = toRec ? index.getModuleName(edge.target) : "External";
      const toUid = index.getUid(edge.target);

      steps.push({
        hop: hop + 1,
        fromUid: curUid,
        fromPath: cur,
        fromModule: curModule,
        fromDefName: curDefName,
        via: edge.refName,
        direction: "out",
        toUid,
        toPath: edge.target,
        toModule,
        toDefName,
        nodeRole: toRole,
      });

      if (toRole === "hub" && toUid) {
        stoppedAtHubsMap.set(edge.target, {
          uid: toUid,
          path: edge.target,
          defName: toDefName,
          inDegree: (index.refsIn.get(edge.target) ?? []).length,
        });
        continue;
      }

      if (toRec && !visited.has(edge.target)) {
        visited.add(edge.target);
        queue.push({ path: edge.target, hop: hop + 1 });
        if (toRole === "normal") {
          seedSubtree(edge.target, hop + 1);
        }
      }
    }

    // 2. Incoming references: traverse if start node OR junction node (or small in-degree normal node)
    const allowIncoming =
      cur === startPath ||
      curRole === "junction" ||
      (curRole === "normal" && (index.refsIn.get(cur)?.length ?? 0) <= 4);

    if (allowIncoming) {
      for (const edge of index.refsIn.get(cur) ?? []) {
        if (steps.length >= maxSteps) break;
        const edgeKey = `${edge.owner}|${edge.refName}|${cur}`;
        if (seenEdges.has(edgeKey)) continue;
        seenEdges.add(edgeKey);
        const ownerRec = index.containers.get(edge.owner);
        if (!ownerRec) continue;
        const toRole = classifyRole(edge.owner);
        const toDefName = index.defById.get(ownerRec.def)?.name ?? shortNameOf(ownerRec.def);
        const toModule = index.getModuleName(edge.owner);
        const toUid = index.getUid(edge.owner);

        steps.push({
          hop: hop + 1,
          fromUid: curUid,
          fromPath: cur,
          fromModule: curModule,
          fromDefName: curDefName,
          via: edge.refName,
          direction: "in",
          toUid,
          toPath: edge.owner,
          toModule,
          toDefName,
          nodeRole: toRole,
        });

        if (!visited.has(edge.owner) && toRole !== "hub") {
          visited.add(edge.owner);
          queue.push({ path: edge.owner, hop: hop + 1 });
          seedSubtree(edge.owner, hop + 1);
          // Also step up to parent wrapper container (e.g., PduRDestPdu -> PduRRoutingPath -> sibling PduRSrcPdu)
          if (ownerRec.parent && !visited.has(ownerRec.parent)) {
            const pRec = index.containers.get(ownerRec.parent);
            if (pRec && pRec.parent !== null) {
              visited.add(ownerRec.parent);
              queue.push({ path: ownerRec.parent, hop: hop + 1 });
              seedSubtree(ownerRec.parent, hop + 1);
            }
          }
        }
      }
    }
  }

  return {
    startUid: index.getUid(startPath) ?? "",
    startPath,
    startDefName,
    maxHops,
    nodesVisited: visited.size,
    stoppedAtHubs: Array.from(stoppedAtHubsMap.values()),
    steps,
  };
}
