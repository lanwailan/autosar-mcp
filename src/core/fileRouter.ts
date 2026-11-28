import type {
  AncestorMaterialization,
  ContainerRecord,
  FileCandidateScore,
  FilePlacementMode,
  RulesConfig,
  WritePlan,
} from "../backend/types.js";
import { buildAncestorXmlMeta } from "./arxmlSpec.js";
import { EcucIndex, shortNameOf } from "./index.js";

const DEFAULT_PROTECTED_PATTERNS = ["_prot_", "_gen_"];

export interface CreatePlacementRequest {
  parentPath: string;
  childDefId: string;
  explicitFile?: string;
  placementMode?: FilePlacementMode;
  allowProtectedFile?: boolean;
  /** Referenced target paths for feature-slice affinity scoring (e.g. CanTp/PduR/EcuC sharing a feature ARXML). */
  referencedTargets?: string[];
  /** Optional template source file when cloning. */
  cloneSourceFile?: string;
}

export interface MemberWritePlacementRequest {
  ownerPath: string;
  explicitFile?: string;
  placementMode?: FilePlacementMode;
  allowProtectedFile?: boolean;
}

/**
 * Rigorous multi-file & split-container placement planner for AUTOSAR ECUC projects.
 *
 * Solves real-world multi-file challenges:
 * 1. Avoids silently writing into generated/protected files (`*_Prot_*`, `*_gen_*`).
 * 2. Routes new children using sibling-majority + reference-affinity (feature-sliced ARXMLs
 *    like `cantp_canfd_ecucvalues.arxml` that bundle CanTp+PduR+EcuC+CanIf+Can).
 * 3. Handles cross-slice explicit placement (e.g. file A has DcmDsp, file B only has DcmDsl,
 *    user requests creating a DcmDspDid in file B):
 *    - In `allow_split`/`auto` mode with explicit file: computes exact `ancestorsToMaterialize`
 *      skeleton containers (`Dcm -> DcmConfigSet -> DcmDsp`) needed in file B, records clear
 *      warnings, and syncs `occurrences` on materialized ancestors.
 *    - In `strict_existing_parent` mode: rejects placing a child into a file that doesn't already
 *      contain its parent container!
 */
export class FileRouter {
  private readonly protectedRegexes: RegExp[];

  constructor(rulesConfig: RulesConfig) {
    const patterns = rulesConfig.protectedFilePatterns ?? DEFAULT_PROTECTED_PATTERNS;
    this.protectedRegexes = patterns.map((p) => new RegExp(p, "i"));
  }

  isProtectedFile(filePath: string | undefined): boolean {
    if (!filePath) return false;
    return this.protectedRegexes.some((rx) => rx.test(filePath));
  }

  getContainerFiles(rec: ContainerRecord | undefined): string[] {
    if (!rec) return [];
    if (rec.occurrences && rec.occurrences.length > 0) return [...rec.occurrences];
    return rec.file ? [rec.file] : [];
  }

  hasFile(rec: ContainerRecord | undefined, file: string): boolean {
    return this.getContainerFiles(rec).includes(file);
  }

  /**
   * Walk from root module down to `parentPath` and find every ancestor container
   * that does NOT yet have an occurrence in `targetFile`.
   * The returned array is ordered top-down so an ARXML writer can materialize nested skeletons cleanly.
   */
  computeAncestorsToMaterialize(
    index: EcucIndex,
    parentPath: string,
    targetFile: string
  ): AncestorMaterialization[] {
    const chain: string[] = [];
    let cur: string | null = parentPath;
    while (cur) {
      chain.push(cur);
      cur = index.containers.get(cur)?.parent ?? null;
    }
    chain.reverse(); // top-down: Module -> ConfigSet -> DcmDsp

    const missing: AncestorMaterialization[] = [];
    for (const p of chain) {
      const rec = index.containers.get(p);
      if (!rec) continue;
      if (!this.hasFile(rec, targetFile)) {
        missing.push({
          path: p,
          def: rec.def,
          name: rec.name,
          xmlMeta: buildAncestorXmlMeta(index, p),
        });
      }
    }
    return missing;
  }

  /**
   * Collect all known files across the current project index.
   */
  getAllKnownFiles(index: EcucIndex): Set<string> {
    const files = new Set<string>();
    for (const rec of index.containers.values()) {
      for (const f of this.getContainerFiles(rec)) files.add(f);
    }
    return files;
  }

  /**
   * Summarize file layout for a module or whole project (which def types live in which files).
   */
  summarizeFileLayout(index: EcucIndex, moduleFilter?: string): Array<{
    file: string;
    protected: boolean;
    modules: string[];
    containerCount: number;
    defCounts: Record<string, number>;
  }> {
    const byFile = new Map<
      string,
      { modules: Set<string>; containerCount: number; defCounts: Record<string, number> }
    >();

    for (const [p, rec] of index.containers.entries()) {
      const mod = index.getModuleName(p);
      if (moduleFilter && mod.toLowerCase() !== moduleFilter.toLowerCase()) continue;
      const defName = index.defById.get(rec.def)?.name ?? shortNameOf(rec.def);
      for (const f of this.getContainerFiles(rec)) {
        let entry = byFile.get(f);
        if (!entry) {
          entry = { modules: new Set(), containerCount: 0, defCounts: {} };
          byFile.set(f, entry);
        }
        entry.modules.add(mod);
        entry.containerCount++;
        entry.defCounts[defName] = (entry.defCounts[defName] ?? 0) + 1;
      }
    }

    return Array.from(byFile.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([file, e]) => ({
        file,
        protected: this.isProtectedFile(file),
        modules: Array.from(e.modules).sort(),
        containerCount: e.containerCount,
        defCounts: e.defCounts,
      }));
  }

  /**
   * Plan exact file placement for creating a child container under `parentPath`.
   */
  planCreatePlacement(index: EcucIndex, req: CreatePlacementRequest): WritePlan {
    const mode: FilePlacementMode = req.placementMode ?? "auto";
    const knownFiles = this.getAllKnownFiles(index);
    const parentRec = index.containers.get(req.parentPath);
    if (!parentRec) {
      throw new Error(`Parent container '${req.parentPath}' not found.`);
    }

    // --- Case 1: Explicit target file provided ---
    if (req.explicitFile) {
      const targetFile = req.explicitFile;
      const isProtected = this.isProtectedFile(targetFile);
      if (isProtected && !req.allowProtectedFile) {
        throw new Error(
          `File placement blocked: '${targetFile}' matches a protected/generated file pattern (*_Prot_* / *_gen_*). Choose a writable configuration file or pass allowProtectedFile=true (FORCE FILE).`
        );
      }

      const missingAncestors = this.computeAncestorsToMaterialize(index, req.parentPath, targetFile);
      if (mode === "strict_existing_parent" && missingAncestors.length > 0) {
        const parentFiles = this.getContainerFiles(parentRec);
        throw new Error(
          `Strict file placement blocked: '${targetFile}' does not contain ancestor(s) [${missingAncestors
            .map((a) => a.name)
            .join(" -> ")}]. '${parentRec.name}' currently lives in [${parentFiles.join(", ")}]. Use allow_split (or omit STRICT) to materialize split-container skeletons in '${targetFile}'.`
        );
      }

      const warnings: string[] = [];
      const isNewFile = !knownFiles.has(targetFile);
      if (isNewFile) {
        warnings.push(`Target file '${targetFile}' is a new ARXML file not currently in project sources.`);
      }
      if (isProtected) {
        warnings.push(`Target file '${targetFile}' is a protected/generated file (override enabled).`);
      }
      if (missingAncestors.length > 0) {
        warnings.push(
          `Cross-slice split: '${targetFile}' lacks ancestor skeleton(s) [${missingAncestors
            .map((a) => a.name)
            .join(" -> ")}]; writeback must materialize those split-container wrappers in '${targetFile}'.`
        );
      }

      return {
        targetFile,
        reason: "explicit",
        confidence: "explicit",
        isNewFile,
        isProtectedFile: isProtected,
        ancestorsToMaterialize: missingAncestors,
        affectedFiles: [targetFile],
        warnings,
      };
    }

    // --- Case 2: Automatic routing ---
    // Gather sibling files for the same (parentPath, childDefId), reference-affinity files, and parent files
    const siblingCounts = new Map<string, number>();
    for (const kidPath of index.childrenByParent.get(req.parentPath) ?? []) {
      const kRec = index.containers.get(kidPath);
      if (!kRec || kRec.def !== req.childDefId) continue;
      for (const f of this.getContainerFiles(kRec)) {
        siblingCounts.set(f, (siblingCounts.get(f) ?? 0) + 1);
      }
    }

    // Reference affinity: count which files host referenced target containers (huge win for feature-sliced files like cantp_uds_*.arxml)
    const refAffinityCounts = new Map<string, number>();
    for (const tPath of req.referencedTargets ?? []) {
      const tRec = index.containers.get(tPath);
      if (!tRec) continue;
      for (const f of this.getContainerFiles(tRec)) {
        refAffinityCounts.set(f, (refAffinityCounts.get(f) ?? 0) + 1);
      }
    }

    const parentFiles = this.getContainerFiles(parentRec);
    const candidateFiles = new Set<string>([
      ...siblingCounts.keys(),
      ...parentFiles,
      ...(req.cloneSourceFile ? [req.cloneSourceFile] : []),
    ]);

    // Also allow ref-affinity files if they belong to the same module (e.g., module root already exists in that feature file)
    const modRec = index.containers.get(index.getModulePath(req.parentPath));
    for (const rf of refAffinityCounts.keys()) {
      if (this.hasFile(modRec, rf)) {
        candidateFiles.add(rf);
      }
    }

    const scored: FileCandidateScore[] = [];
    for (const file of candidateFiles) {
      const prot = this.isProtectedFile(file);
      const sibCnt = siblingCounts.get(file) ?? 0;
      const refCnt = refAffinityCounts.get(file) ?? 0;
      const hasParent = parentFiles.includes(file);
      const isCloneSrc = req.cloneSourceFile === file;

      // Scoring hierarchy:
      // - Heavy penalty for protected/generated files so writable files always win unless ONLY protected files exist
      // - Strong boost for clone source (if writable)
      // - Strong boost for reference affinity in same module (feature-slice alignment)
      // - Boost for sibling majority + parent presence
      let score = 0;
      if (!prot) score += 1000;
      if (isCloneSrc) score += 250;
      score += refCnt * 120;
      score += sibCnt * 20;
      if (hasParent) score += 15;

      scored.push({
        file,
        siblingCount: sibCnt,
        refAffinityCount: refCnt,
        hasParent,
        protected: prot,
        score,
      });
    }

    scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));

    if (scored.length === 0) {
      const fallbackFile = `${index.getModuleName(req.parentPath)}_EcucValues.arxml`;
      return {
        targetFile: fallbackFile,
        reason: "fallback",
        confidence: "ambiguous",
        isNewFile: true,
        isProtectedFile: false,
        ancestorsToMaterialize: this.computeAncestorsToMaterialize(index, req.parentPath, fallbackFile),
        affectedFiles: [fallbackFile],
        warnings: [`No existing source file found for '${parentRec.name}'; falling back to '${fallbackFile}'.`],
      };
    }

    const best = scored[0];
    const writableCandidates = scored.filter((c) => !c.protected);
    const warnings: string[] = [];

    let reason: WritePlan["reason"] = "parent_occurrence";
    if (req.cloneSourceFile && best.file === req.cloneSourceFile && !best.protected) {
      reason = "clone_source";
    } else if (best.refAffinityCount > 0) {
      reason = "ref_affinity";
    } else if (best.siblingCount > 0) {
      reason = "sibling_majority";
    } else if (!best.hasParent) {
      reason = "module_primary";
    }

    // Detect ambiguity when >=2 writable candidates have the exact same top score
    const topTied = writableCandidates.filter((c) => c.score === best.score);
    let confidence: WritePlan["confidence"] = "high";
    if (best.protected) {
      confidence = "ambiguous";
      warnings.push(
        `Only protected/generated file '${best.file}' was found for '${parentRec.name}'. Specify an explicit writable file via IN FILE '...' if you want to avoid modifying generated files.`
      );
    } else if (topTied.length > 1) {
      confidence = "ambiguous";
      warnings.push(
        `Multiple equally plausible feature files found: [${topTied.map((c) => c.file).join(", ")}]. Selected '${best.file}'; pass IN FILE '...' explicitly if another slice is intended.`
      );
    } else if (writableCandidates.length > 1 && best.siblingCount > 0 && writableCandidates[1].siblingCount > 0) {
      confidence = "medium";
    }

    if (req.cloneSourceFile && req.cloneSourceFile !== best.file && this.isProtectedFile(req.cloneSourceFile)) {
      warnings.push(
        `Template lives in protected/generated file '${req.cloneSourceFile}'; automatically routed cloned container to writable file '${best.file}'.`
      );
    }

    const missingAncestors = this.computeAncestorsToMaterialize(index, req.parentPath, best.file);
    if (missingAncestors.length > 0) {
      warnings.push(
        `Selected file '${best.file}' needs ancestor skeleton(s): [${missingAncestors.map((a) => a.name).join(" -> ")}].`
      );
    }

    return {
      targetFile: best.file,
      reason,
      confidence,
      isNewFile: !knownFiles.has(best.file),
      isProtectedFile: best.protected,
      ancestorsToMaterialize: missingAncestors,
      affectedFiles: [best.file],
      candidates: scored.slice(0, 6),
      warnings,
    };
  }

  /**
   * Plan file target for modifying params/refs on an existing (possibly split) container.
   */
  planMemberWrite(index: EcucIndex, req: MemberWritePlacementRequest): WritePlan {
    const ownerRec = index.containers.get(req.ownerPath);
    if (!ownerRec) {
      throw new Error(`Container '${req.ownerPath}' not found.`);
    }
    const mode: FilePlacementMode = req.placementMode ?? "auto";
    const ownerFiles = this.getContainerFiles(ownerRec);
    const knownFiles = this.getAllKnownFiles(index);

    if (req.explicitFile) {
      const targetFile = req.explicitFile;
      const isProtected = this.isProtectedFile(targetFile);
      if (isProtected && !req.allowProtectedFile) {
        throw new Error(
          `File placement blocked: '${targetFile}' is a protected/generated file. Pass allowProtectedFile=true (FORCE FILE) to override.`
        );
      }
      const missingAncestors = this.computeAncestorsToMaterialize(index, req.ownerPath, targetFile);
      if (mode === "strict_existing_parent" && missingAncestors.length > 0) {
        throw new Error(
          `Strict file placement blocked: container '${ownerRec.name}' does not exist in '${targetFile}' (lives in [${ownerFiles.join(", ")}]).`
        );
      }
      const warnings: string[] = [];
      if (missingAncestors.length > 0) {
        warnings.push(
          `Updating '${ownerRec.name}' into '${targetFile}' creates a split slice; writeback must materialize [${missingAncestors.map((a) => a.name).join(" -> ")}].`
        );
      }
      if (ownerFiles.length > 1) {
        warnings.push(
          `Container '${ownerRec.name}' is split across ${ownerFiles.length} files ([${ownerFiles.join(", ")}]); ensure writeback avoids duplicate parameter values across files.`
        );
      }
      return {
        targetFile,
        reason: "explicit",
        confidence: "explicit",
        isNewFile: !knownFiles.has(targetFile),
        isProtectedFile: isProtected,
        ancestorsToMaterialize: missingAncestors,
        affectedFiles: Array.from(new Set([targetFile, ...ownerFiles])),
        warnings,
      };
    }

    const writable = ownerFiles.filter((f) => !this.isProtectedFile(f));
    const targetFile = writable[0] ?? ownerFiles[0] ?? `${index.getModuleName(req.ownerPath)}_EcucValues.arxml`;
    const isProtected = this.isProtectedFile(targetFile);
    const warnings: string[] = [];

    if (ownerFiles.length > 1) {
      warnings.push(
        `Split container '${ownerRec.name}' spans [${ownerFiles.join(", ")}]; targeted primary writable file '${targetFile}'.`
      );
    }
    if (isProtected) {
      warnings.push(`Container '${ownerRec.name}' only exists in protected/generated file '${targetFile}'.`);
    }

    return {
      targetFile,
      reason: "parent_occurrence",
      confidence: writable.length > 1 ? "medium" : "high",
      isNewFile: !knownFiles.has(targetFile),
      isProtectedFile: isProtected,
      ancestorsToMaterialize: [],
      affectedFiles: ownerFiles.length > 0 ? ownerFiles : [targetFile],
      warnings,
    };
  }
}
