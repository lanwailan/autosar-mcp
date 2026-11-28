import type {
  ContainerRecord,
  EcucInstances,
  EcucSchema,
  ParamRecord,
  RefRecord,
  SchemaDefinition,
} from "../backend/types.js";

export interface RefEdge {
  owner: string;
  def: string;
  refName: string;
  target: string;
  targetExists: boolean;
  disambiguated?: boolean;
}

export interface CachedSchemaIndex {
  readonly defById: Map<string, SchemaDefinition>;
  readonly defChildren: Map<string, string[]>;
  readonly defsByShortName: Map<string, string[]>;
}

/**
 * In-memory schema + instance index with stable short `uid` handles (A11y Tree style).
 */
export class EcucIndex {
  // Schema indices (immutable across edits — cached and reused across rebuilds)
  readonly defById: Map<string, SchemaDefinition>;
  readonly defChildren: Map<string, string[]>;
  readonly defsByShortName: Map<string, string[]>;

  // Instance indices
  readonly containers = new Map<string, ContainerRecord>();
  readonly rootModules: string[] = [];
  readonly childrenByParent = new Map<string, string[]>();
  readonly containersByDef = new Map<string, string[]>();
  readonly paramsByOwner = new Map<string, ParamRecord[]>();
  readonly refsOut = new Map<string, RefEdge[]>();
  readonly refsIn = new Map<string, RefEdge[]>();

  // Stable session uid <-> ARPath mapping (never resets existing uids on minor edits)
  private readonly pathToUid = new Map<string, string>();
  private readonly uidToPath = new Map<string, string>();
  private nextUidNum = 1;

  constructor(
    public readonly schema: EcucSchema,
    instances: EcucInstances,
    previousUidMap?: Map<string, string>,
    cachedSchema?: CachedSchemaIndex
  ) {
    if (previousUidMap) {
      let maxId = 0;
      for (const [p, uid] of previousUidMap.entries()) {
        if (instances.containers[p]) {
          this.pathToUid.set(p, uid);
          this.uidToPath.set(uid, p);
          const n = Number(uid.slice(1));
          if (Number.isFinite(n) && n > maxId) maxId = n;
        }
      }
      this.nextUidNum = maxId + 1;
    }

    if (cachedSchema) {
      this.defById = cachedSchema.defById;
      this.defChildren = cachedSchema.defChildren;
      this.defsByShortName = cachedSchema.defsByShortName;
    } else {
      this.defById = new Map<string, SchemaDefinition>();
      this.defChildren = new Map<string, string[]>();
      this.defsByShortName = new Map<string, string[]>();
      this.buildSchemaIndex(schema);
    }
    this.buildInstanceIndex(instances);
  }

  exportSchemaCache(): CachedSchemaIndex {
    return {
      defById: this.defById,
      defChildren: this.defChildren,
      defsByShortName: this.defsByShortName,
    };
  }

  private buildSchemaIndex(schema: EcucSchema): void {
    for (const [id, def] of Object.entries(schema.definitions)) {
      this.defById.set(id, def);
      if (def.parent) {
        const list = this.defChildren.get(def.parent) ?? [];
        list.push(id);
        this.defChildren.set(def.parent, list);
      }
      const byName = this.defsByShortName.get(def.name) ?? [];
      byName.push(id);
      this.defsByShortName.set(def.name, byName);
    }
    for (const list of this.defChildren.values()) {
      list.sort();
    }
  }

  private buildInstanceIndex(instances: EcucInstances): void {
    const sortedPaths = Object.keys(instances.containers).sort();
    for (const p of sortedPaths) {
      const rec = instances.containers[p];
      this.containers.set(p, rec);
      this.ensureUid(p);

      if (rec.parent === null) {
        this.rootModules.push(p);
      } else {
        const kids = this.childrenByParent.get(rec.parent) ?? [];
        kids.push(p);
        this.childrenByParent.set(rec.parent, kids);
      }

      const byDef = this.containersByDef.get(rec.def) ?? [];
      byDef.push(p);
      this.containersByDef.set(rec.def, byDef);
    }

    for (const param of instances.params) {
      const list = this.paramsByOwner.get(param.owner) ?? [];
      list.push(param);
      this.paramsByOwner.set(param.owner, list);
    }

    for (const ref of instances.refs) {
      const defObj = this.defById.get(ref.def);
      const refName = defObj?.name ?? shortNameOf(ref.def);
      const edge: RefEdge = {
        owner: ref.owner,
        def: ref.def,
        refName,
        target: ref.target,
        targetExists: this.containers.has(ref.target),
        disambiguated: ref.disambiguated,
      };
      const outList = this.refsOut.get(ref.owner) ?? [];
      outList.push(edge);
      this.refsOut.set(ref.owner, outList);

      const inList = this.refsIn.get(ref.target) ?? [];
      inList.push(edge);
      this.refsIn.set(ref.target, inList);
    }
  }

  private ensureUid(arPath: string): string {
    const existing = this.pathToUid.get(arPath);
    if (existing) return existing;
    const uid = `n${this.nextUidNum++}`;
    this.pathToUid.set(arPath, uid);
    this.uidToPath.set(uid, arPath);
    return uid;
  }

  exportUidMap(): Map<string, string> {
    return new Map(this.pathToUid);
  }

  getUid(arPath: string): string | undefined {
    return this.pathToUid.get(arPath);
  }

  resolvePath(uidOrPath: string): string | undefined {
    if (this.containers.has(uidOrPath)) return uidOrPath;
    const mapped = this.uidToPath.get(uidOrPath);
    if (mapped && this.containers.has(mapped)) return mapped;
    // Allow shorthand module name like "Dcm" or "CanNm"
    const modMatch = this.rootModules.find(
      (p) => this.containers.get(p)?.name.toLowerCase() === uidOrPath.toLowerCase()
    );
    return modMatch;
  }

  getModulePath(arPath: string): string {
    let cur: string | null = arPath;
    while (cur) {
      const rec = this.containers.get(cur);
      if (!rec) break;
      if (rec.parent === null) return cur;
      cur = rec.parent;
    }
    return arPath;
  }

  getModuleName(arPath: string): string {
    const modPath = this.getModulePath(arPath);
    return this.containers.get(modPath)?.name ?? shortNameOf(modPath);
  }

  getSubtreePaths(rootPath: string): string[] {
    const out: string[] = [];
    const stack = [rootPath];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (!this.containers.has(cur)) continue;
      out.push(cur);
      const kids = this.childrenByParent.get(cur) ?? [];
      for (let i = kids.length - 1; i >= 0; i--) {
        stack.push(kids[i]);
      }
    }
    return out;
  }

  /**
   * Returns direct child schema definitions of a container/module/choice def,
   * optionally flattening choice container alternatives when `flattenChoices` is true.
   */
  getChildDefs(parentDefId: string, kind?: SchemaDefinition["kind"], flattenChoices = false): Array<{ id: string; def: SchemaDefinition }> {
    const childIds = this.defChildren.get(parentDefId) ?? [];
    const results: Array<{ id: string; def: SchemaDefinition }> = [];
    for (const cid of childIds) {
      const def = this.defById.get(cid);
      if (!def) continue;
      if (flattenChoices && def.kind === "choice") {
        const alts = this.defChildren.get(cid) ?? [];
        for (const aid of alts) {
          const adef = this.defById.get(aid);
          if (adef && (!kind || adef.kind === kind)) {
            results.push({ id: aid, def: adef });
          }
        }
      }
      if (!kind || def.kind === kind) {
        results.push({ id: cid, def });
      }
    }
    return results;
  }

  /**
   * Resolve a member (param, ref, or child container) by full def ID or short name under a parent container def.
   */
  resolveMemberDef(
    parentDefId: string,
    nameOrDefId: string,
    expectedKinds: Array<SchemaDefinition["kind"]>
  ): { id: string; def: SchemaDefinition } | undefined {
    const direct = this.defById.get(nameOrDefId);
    if (direct && expectedKinds.includes(direct.kind)) {
      return { id: nameOrDefId, def: direct };
    }
    const candidates = this.getChildDefs(parentDefId, undefined, true);
    return candidates.find(
      (c) => expectedKinds.includes(c.def.kind) && (c.def.name === nameOrDefId || c.id === nameOrDefId)
    );
  }

  /**
   * Resolve a schema definition from either a def path, a container uid/path, or a unique short name.
   */
  resolveDefId(input: string): string[] {
    if (this.defById.has(input)) return [input];
    const instPath = this.resolvePath(input);
    if (instPath) {
      const rec = this.containers.get(instPath);
      if (rec && this.defById.has(rec.def)) return [rec.def];
    }
    const byName = this.defsByShortName.get(input);
    if (byName && byName.length > 0) return byName;
    // Case-insensitive fallback
    const lower = input.toLowerCase();
    const matches: string[] = [];
    for (const [id, def] of this.defById.entries()) {
      if (def.name.toLowerCase() === lower) matches.push(id);
    }
    return matches;
  }
}

export function shortNameOf(arPath: string): string {
  const idx = arPath.lastIndexOf("/");
  return idx >= 0 ? arPath.slice(idx + 1) : arPath;
}
