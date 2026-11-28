import fs from "node:fs/promises";
import path from "node:path";
import type {
  AqlRule,
  CrossDefUniqueNameGroup,
  LinkRule,
  RulesConfig,
  UniqueConstraint,
} from "../backend/types.js";

/**
 * Loads and merges multiple layered rule pack JSON files in order (base -> domain -> platform -> project overrides).
 * Later layers override earlier rules by `id` (supporting severity changes or `enabled: false` waivers).
 */
export async function loadRulePacks(filePaths: string[]): Promise<RulesConfig> {
  const merged: RulesConfig = {
    version: 1,
    junctionDefs: ["Pdu", "EcucPdu"],
    hubThreshold: 12,
    protectedFilePatterns: ["_prot_", "_gen_"],
    uniqueKeys: [],
    crossDefUniqueNames: [],
    rules: [],
    aqlRules: [],
  };

  const uniqueById = new Map<string, UniqueConstraint>();
  const crossById = new Map<string, CrossDefUniqueNameGroup>();
  const linkById = new Map<string, LinkRule>();
  const aqlById = new Map<string, AqlRule>();
  const junctionSet = new Set<string>(merged.junctionDefs);
  const protectedSet = new Set<string>(merged.protectedFilePatterns);

  for (const fp of filePaths) {
    const abs = path.resolve(fp);
    const raw = await fs.readFile(abs, "utf8");
    const pack = JSON.parse(raw) as Partial<RulesConfig>;

    if (typeof pack.hubThreshold === "number") merged.hubThreshold = pack.hubThreshold;
    for (const j of pack.junctionDefs ?? []) junctionSet.add(j);
    for (const p of pack.protectedFilePatterns ?? []) protectedSet.add(p);

    for (const u of pack.uniqueKeys ?? []) {
      const prev = uniqueById.get(u.id);
      uniqueById.set(u.id, prev ? { ...prev, ...u } : u);
    }
    for (const c of pack.crossDefUniqueNames ?? []) {
      const prev = crossById.get(c.id);
      crossById.set(c.id, prev ? { ...prev, ...c } : c);
    }
    for (const r of pack.rules ?? []) {
      const prev = linkById.get(r.id);
      linkById.set(r.id, prev ? { ...prev, ...r } : r);
    }
    for (const a of pack.aqlRules ?? []) {
      const prev = aqlById.get(a.id);
      aqlById.set(a.id, prev ? { ...prev, ...a } : a);
    }
  }

  merged.junctionDefs = Array.from(junctionSet);
  merged.protectedFilePatterns = Array.from(protectedSet);
  merged.uniqueKeys = Array.from(uniqueById.values());
  merged.crossDefUniqueNames = Array.from(crossById.values());
  merged.rules = Array.from(linkById.values());
  merged.aqlRules = Array.from(aqlById.values());

  return merged;
}
