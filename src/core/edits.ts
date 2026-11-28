import fs from "node:fs/promises";
import path from "node:path";
import type { LinkRule } from "../backend/types.js";

/**
 * Native `project.json` (`ecuc-project v1`) manifest format.
 */
export interface EcucProjectManifest {
  format: "ecuc-project";
  version: number;
  name: string;
  root?: string;
  exclude?: string[];
  scope?: string[];
  tags?: Record<string, string>;
  input: {
    schema: string;
    instances: string;
  };
  edits?: string[];
}

/**
 * Native `edits/*.json` (`ecuc-edits v1`, networkx node-link) format.
 */
export interface EcucEditMemberFlag {
  enabled?: boolean;
  external?: boolean;
  hint?: string;
}

export interface EcucEditNode {
  id: string;
  enabled?: boolean;
  agent?: boolean;
  prompt?: string;
  param_flags?: Record<string, EcucEditMemberFlag>;
  ref_flags?: Record<string, EcucEditMemberFlag>;
}

export interface EcucEditEdge {
  source: string;
  target: string;
  key?: string;
  type?: string;
  name?: string;
  note?: string;
  enabled?: boolean;
  mode?: "auto" | "confirm" | "agent";
  when?:
    | { kind: "active" }
    | { kind: "param"; param: string; value: string }
    | { kind: "has"; container: string };
  via?:
    | { kind: "ref"; path: string[] }
    | { kind: "single" }
    | { kind: "match"; sourceParam: string; targetParam: string };
  then?: Array<
    | { do: "set"; param: string; value: string }
    | { do: "require"; param: string }
    | { do: "exists"; container: string }
  >;
}

export interface EcucEditsGraphFile {
  directed?: boolean;
  multigraph?: boolean;
  graph?: { format?: string; version?: number; layer?: string };
  nodes?: EcucEditNode[];
  edges?: EcucEditEdge[];
}

export interface MemberPolicy {
  enabled: boolean;
  external: boolean;
  hint?: string;
}

export interface NodePolicy {
  enabled: boolean;
  agent: boolean;
  prompt?: string;
  paramFlags: Map<string, MemberPolicy>;
  refFlags: Map<string, MemberPolicy>;
}

/**
 * Merged governance policy layer from one or more `edits/*.json` files.
 * Later layers override earlier layers (e.g., platform -> project).
 */
export class EditsPolicy {
  readonly nodes = new Map<string, NodePolicy>();
  readonly edges: EcucEditEdge[] = [];

  static empty(): EditsPolicy {
    return new EditsPolicy();
  }

  static async loadFiles(filePaths: string[]): Promise<EditsPolicy> {
    const policy = new EditsPolicy();
    for (const fp of filePaths) {
      try {
        const raw = await fs.readFile(fp, "utf8");
        const parsed = JSON.parse(raw) as EcucEditsGraphFile;
        policy.merge(parsed);
      } catch {
        // Ignore missing optional edit layers
      }
    }
    return policy;
  }

  merge(file: EcucEditsGraphFile): void {
    for (const n of file.nodes ?? []) {
      const prev = this.nodes.get(n.id) ?? {
        enabled: true,
        agent: true,
        prompt: undefined,
        paramFlags: new Map<string, MemberPolicy>(),
        refFlags: new Map<string, MemberPolicy>(),
      };

      if (typeof n.enabled === "boolean") prev.enabled = n.enabled;
      if (typeof n.agent === "boolean") prev.agent = n.agent;
      if (typeof n.prompt === "string") prev.prompt = n.prompt;

      for (const [pid, f] of Object.entries(n.param_flags ?? {})) {
        const cur = prev.paramFlags.get(pid) ?? { enabled: true, external: false };
        if (typeof f.enabled === "boolean") cur.enabled = f.enabled;
        if (typeof f.external === "boolean") cur.external = f.external;
        if (typeof f.hint === "string") cur.hint = f.hint;
        prev.paramFlags.set(pid, cur);
      }

      for (const [rid, f] of Object.entries(n.ref_flags ?? {})) {
        const cur = prev.refFlags.get(rid) ?? { enabled: true, external: false };
        if (typeof f.enabled === "boolean") cur.enabled = f.enabled;
        if (typeof f.external === "boolean") cur.external = f.external;
        if (typeof f.hint === "string") cur.hint = f.hint;
        prev.refFlags.set(rid, cur);
      }

      this.nodes.set(n.id, prev);
    }

    for (const e of file.edges ?? []) {
      const idx = e.key ? this.edges.findIndex((x) => x.key === e.key) : -1;
      if (idx >= 0) this.edges[idx] = e;
      else this.edges.push(e);
    }
  }

  getNodePolicy(defId: string): NodePolicy | undefined {
    return this.nodes.get(defId);
  }

  isContainerEnabled(defId: string): boolean {
    const p = this.nodes.get(defId);
    return p ? p.enabled : true;
  }

  isAgentAllowed(defId: string): boolean {
    const p = this.nodes.get(defId);
    return p ? p.agent : true;
  }

  getParamPolicy(parentDefId: string, paramDefId: string): MemberPolicy | undefined {
    return this.nodes.get(parentDefId)?.paramFlags.get(paramDefId);
  }

  getRefPolicy(parentDefId: string, refDefId: string): MemberPolicy | undefined {
    return this.nodes.get(parentDefId)?.refFlags.get(refDefId);
  }

  /** Convert compatible `ecuc-edits` edges into validator `LinkRule[]`. */
  toLinkRules(): LinkRule[] {
    const out: LinkRule[] = [];
    for (const e of this.edges) {
      if (e.enabled === false) continue;
      if (!e.when || !e.via || !e.then || e.then.length === 0) continue;

      let when: LinkRule["when"];
      if (e.when.kind === "active") when = { kind: "exists" };
      else if (e.when.kind === "param") when = { kind: "param", param: e.when.param, value: e.when.value };
      else continue;

      let via: LinkRule["via"];
      if (e.via.kind === "ref" && e.via.path.length === 1) {
        via = { kind: "ref", refName: e.via.path[0] };
      } else if (e.via.kind === "single") {
        via = { kind: "self" };
      } else {
        continue;
      }

      const thenActions: LinkRule["then"] = [];
      for (const act of e.then) {
        if (act.do === "set") thenActions.push({ do: "paramEquals", param: act.param, value: act.value });
        else if (act.do === "require") thenActions.push({ do: "paramPresent", param: act.param });
        else if (act.do === "exists") thenActions.push({ do: "childExists", childDef: act.container });
      }
      if (thenActions.length === 0) continue;

      out.push({
        id: e.key ?? `edit:${e.source}->${e.target}`,
        name: e.name ?? `${e.source} -> ${e.target}`,
        enabled: true,
        severity: e.mode === "confirm" ? "warning" : "error",
        sourceDef: e.source,
        targetDef: e.target,
        when,
        via,
        then: thenActions,
        suggestion: e.note,
      });
    }
    return out;
  }
}

/**
 * Loads a `project.json` manifest and resolves all relative paths against its directory.
 */
export async function loadProjectManifest(manifestPath: string): Promise<{
  manifest: EcucProjectManifest;
  schemaPath: string;
  instancesPath: string;
  editPaths: string[];
}> {
  const abs = path.resolve(manifestPath);
  const baseDir = path.dirname(abs);
  const raw = await fs.readFile(abs, "utf8");
  const manifest = JSON.parse(raw) as EcucProjectManifest;

  if (manifest.format !== "ecuc-project" || !manifest.input?.schema || !manifest.input?.instances) {
    throw new Error(`Invalid ecuc-project manifest at ${abs}.`);
  }

  return {
    manifest,
    schemaPath: path.resolve(baseDir, manifest.input.schema),
    instancesPath: path.resolve(baseDir, manifest.input.instances),
    editPaths: (manifest.edits ?? []).map((p) => path.resolve(baseDir, p)),
  };
}
