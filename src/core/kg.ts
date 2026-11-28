import fs from "node:fs/promises";
import path from "node:path";

export interface KgMultiplicityEntry {
  parent: string;
  child: string;
  mode?: number;
  parents?: number;
  counts?: Record<string, number>;
}

export interface KgPresenceEntry {
  type: string;
  param: string;
  member: string;
  present: Record<string, boolean>;
  support?: number;
}

export interface KgLinkedPresenceEntry {
  type: string;
  member: string;
  ifType: string;
  ifHas: string;
  support?: number;
  strength?: string;
}

export interface KgNamingPosition {
  kind: string;
  value?: string;
  from?: string;
  index?: number;
}

export interface KgNamingEntry {
  id: string;
  type: string;
  role?: string;
  support?: number;
  positions?: KgNamingPosition[];
}

export interface KgJunctionEntry {
  from?: string;
  fromName?: string;
  to?: string;
  toName?: string;
  via?: string;
  support?: number;
}

export interface RawKgJson {
  objects?: string[];
  junctionTypes?: string[];
  sharedTypes?: string[];
  scope?: string[];
  multiplicity?: KgMultiplicityEntry[];
  presence?: KgPresenceEntry[];
  linkedPresence?: KgLinkedPresenceEntry[];
  naming?: KgNamingEntry[];
  junction?: KgJunctionEntry[];
}

export interface DefKgPatterns {
  isJunctionType: boolean;
  isSharedType: boolean;
  namingTemplates: Array<{ template: string; role?: string; support: number }>;
  typicalChildren: Array<{ child: string; mode: number }>;
  conditionalPresence: Array<{
    whenParam: string;
    member: string;
    presentByValue: Record<string, boolean>;
    support: number;
  }>;
  linkedPresence: Array<{
    member: string;
    ifType: string;
    ifHas: string;
    strength?: string;
    support: number;
  }>;
  crossModuleJunctions: Array<{ from: string; to: string; support?: number }>;
}

/**
 * Consumes a mined project knowledge graph (`kg.json`) to enrich:
 * 1. `trace_chain` with empirically discovered `junctionTypes` and `sharedTypes` (hub stopping)
 * 2. `get_schema` with project-specific naming templates, child multiplicity modes, and presence co-occurrence hints
 */
export class ProjectKnowledgeGraph {
  readonly junctionTypes: Set<string>;
  readonly sharedTypes: Set<string>;
  readonly scopeModules: string[];
  private readonly multiplicityByParent = new Map<string, KgMultiplicityEntry[]>();
  private readonly presenceByType = new Map<string, KgPresenceEntry[]>();
  private readonly linkedByType = new Map<string, KgLinkedPresenceEntry[]>();
  private readonly namingByType = new Map<string, KgNamingEntry[]>();
  private readonly junctions: KgJunctionEntry[];
  readonly loaded: boolean;

  constructor(raw?: RawKgJson) {
    this.loaded = Boolean(raw);
    this.junctionTypes = new Set(raw?.junctionTypes ?? []);
    this.sharedTypes = new Set(raw?.sharedTypes ?? []);
    this.scopeModules = raw?.scope ?? [];
    this.junctions = raw?.junction ?? [];

    for (const m of raw?.multiplicity ?? []) {
      const list = this.multiplicityByParent.get(m.parent) ?? [];
      list.push(m);
      this.multiplicityByParent.set(m.parent, list);
    }
    for (const p of raw?.presence ?? []) {
      const list = this.presenceByType.get(p.type) ?? [];
      list.push(p);
      this.presenceByType.set(p.type, list);
    }
    for (const lp of raw?.linkedPresence ?? []) {
      const list = this.linkedByType.get(lp.type) ?? [];
      list.push(lp);
      this.linkedByType.set(lp.type, list);
    }
    for (const nm of raw?.naming ?? []) {
      const list = this.namingByType.get(nm.type) ?? [];
      list.push(nm);
      this.namingByType.set(nm.type, list);
    }
  }

  static empty(): ProjectKnowledgeGraph {
    return new ProjectKnowledgeGraph(undefined);
  }

  static async loadFile(kgPath: string): Promise<ProjectKnowledgeGraph> {
    const rawText = await fs.readFile(path.resolve(kgPath), "utf8");
    return new ProjectKnowledgeGraph(JSON.parse(rawText) as RawKgJson);
  }

  /**
   * Attempts to auto-load `kg.json` sitting alongside `project.json` if no explicit `--kg` path was provided.
   */
  static async tryLoadAdjacent(projectManifestPath: string): Promise<ProjectKnowledgeGraph> {
    const candidate = path.resolve(path.dirname(projectManifestPath), "kg.json");
    try {
      return await ProjectKnowledgeGraph.loadFile(candidate);
    } catch {
      return ProjectKnowledgeGraph.empty();
    }
  }

  getPatternsForDef(defName: string): DefKgPatterns | undefined {
    if (!this.loaded) return undefined;
    const isJunctionType = this.junctionTypes.has(defName);
    const isSharedType = this.sharedTypes.has(defName);

    const namingTemplates = (this.namingByType.get(defName) ?? [])
      .sort((a, b) => (b.support ?? 0) - (a.support ?? 0))
      .slice(0, 4)
      .map((n) => {
        const template = (n.positions ?? [])
          .map((pos) => {
            if (pos.kind === "const" && pos.value) return pos.value;
            if (pos.from) return `<${pos.from}>`;
            return `<${pos.kind}>`;
          })
          .join("_");
        return {
          template: template || n.id,
          ...(n.role ? { role: n.role } : {}),
          support: n.support ?? 0,
        };
      });

    const typicalChildren = (this.multiplicityByParent.get(defName) ?? [])
      .filter((m) => m.mode !== undefined)
      .map((m) => ({ child: m.child, mode: m.mode! }));

    const conditionalPresence = (this.presenceByType.get(defName) ?? [])
      .sort((a, b) => (b.support ?? 0) - (a.support ?? 0))
      .slice(0, 8)
      .map((p) => ({
        whenParam: p.param,
        member: p.member,
        presentByValue: p.present,
        support: p.support ?? 0,
      }));

    const linkedPresence = (this.linkedByType.get(defName) ?? [])
      .sort((a, b) => (b.support ?? 0) - (a.support ?? 0))
      .slice(0, 6)
      .map((lp) => ({
        member: lp.member,
        ifType: lp.ifType,
        ifHas: lp.ifHas,
        strength: lp.strength,
        support: lp.support ?? 0,
      }));

    const crossModuleJunctions = this.junctions
      .filter((j) => {
        const fromStr = j.from ?? j.fromName ?? "";
        const toStr = j.to ?? j.toName ?? "";
        return fromStr.includes(`/${defName}/`) || toStr.includes(`/${defName}/`);
      })
      .slice(0, 6)
      .map((j) => ({
        from: j.fromName ?? j.from ?? "",
        to: j.toName ?? j.to ?? "",
        support: j.support,
      }));

    if (
      !isJunctionType &&
      !isSharedType &&
      namingTemplates.length === 0 &&
      typicalChildren.length === 0 &&
      conditionalPresence.length === 0 &&
      linkedPresence.length === 0 &&
      crossModuleJunctions.length === 0
    ) {
      return undefined;
    }

    return {
      isJunctionType,
      isSharedType,
      namingTemplates,
      typicalChildren,
      conditionalPresence,
      linkedPresence,
      crossModuleJunctions,
    };
  }
}
