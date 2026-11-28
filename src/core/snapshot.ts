import type { Diagnostic, ParamRecord, SchemaDefinition } from "../backend/types.js";
import { EcucIndex, shortNameOf } from "./index.js";
import { formatParamDisplay } from "./validator.js";

export interface SnapshotOptions {
  rootPath?: string;
  depth?: number;
  maxNodes?: number;
  offset?: number;
  filter?: string;
  /** Exact-match-first container/module definition filter (supports comma-separated list, e.g. "DcmDspDid,DcmDspData"). */
  defFilter?: string;
  includeParams?: boolean;
  includeRefs?: boolean;
  onlyModified?: boolean;
  onlyErrors?: boolean;
  /**
   * Chrome DevTools MCP-aligned verbosity toggle:
   * - false (default, compact): sorts params by signal priority, collapses schema-default boilerplate params,
   *   and shows up to 2 inline diagnostics per error/warning node.
   * - true (verbose): expands all params (tagging `[default]`), shows full ARPath & source ARXML file(s),
   *   and prints all diagnostics.
   */
  verbose?: boolean;
}

const KEY_PARAM_HINTS = [
  "Identifier",
  "ServiceId",
  "CanId",
  "ChannelId",
  "NodeId",
  "PduId",
  "HandleId",
  "CycleTime",
  "TimeoutTime",
  "BaudRate",
  "UsePort",
  "DataType",
  "Used",
  "TaType",
  "NmVariant",
  "Level",
  "Length",
  "Size",
  "Fnc",
];

function isKeyParam(name: string): boolean {
  return KEY_PARAM_HINTS.some((hint) => name.includes(hint));
}

function truncate(val: string | null | undefined, max = 48): string {
  if (val === null || val === undefined) return "<null>";
  const s = String(val);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Checks whether a parameter's current value matches its schema default value
 * (handling boolean true/1, false/0 and numeric equivalence like 0.01 vs 0.010).
 */
export function isSchemaDefaultValue(value: string | null | undefined, pDef?: SchemaDefinition): boolean {
  if (!pDef || pDef.default === undefined || pDef.default === null) return false;
  if (value === null || value === undefined) return false;
  const v = String(value).trim();
  const d = String(pDef.default).trim();
  if (v === d) return true;
  if (pDef.paramType === "boolean") {
    const normBool = (s: string) => {
      const l = s.toLowerCase();
      if (l === "true" || l === "1") return "true";
      if (l === "false" || l === "0") return "false";
      return l;
    };
    return normBool(v) === normBool(d);
  }
  if (pDef.paramType === "integer" || pDef.paramType === "float") {
    const nv = Number(v);
    const nd = Number(d);
    if (!Number.isNaN(nv) && !Number.isNaN(nd)) return nv === nd;
  }
  return false;
}

/**
 * Builds an exact-match-first matcher for `defFilter` (supports comma-separated lists like "DcmDspDid,DcmDspData").
 * If a token exactly matches a known container/module/choice short name in the schema (case-insensitive),
 * it matches ONLY that exact definition; otherwise falls back to substring matching.
 */
function buildDefMatcher(index: EcucIndex, defFilter?: string): ((defName: string) => boolean) | null {
  if (!defFilter || !defFilter.trim()) return null;
  const tokens = defFilter
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return null;

  // Build lowercase set of known container/module/choice short names for exact-match priority
  const knownContainerDefsLower = new Set<string>();
  for (const [shortName, ids] of index.defsByShortName.entries()) {
    for (const id of ids) {
      const d = index.defById.get(id);
      if (d && (d.kind === "container" || d.kind === "module" || d.kind === "choice")) {
        knownContainerDefsLower.add(shortName.toLowerCase());
        break;
      }
    }
  }

  const rules = tokens.map((tok) => {
    const lower = tok.toLowerCase();
    const isExact = knownContainerDefsLower.has(lower);
    return { lower, isExact };
  });

  return (defName: string): boolean => {
    const lower = defName.toLowerCase();
    return rules.some((r) => (r.isExact ? lower === r.lower : lower.includes(r.lower)));
  };
}

/**
 * Renders an AUTOSAR ECUC subtree into a compact, Chrome DevTools A11y-Tree-style
 * semantic snapshot with short `uid` handles, signal-ranked parameters, schema-default
 * folding (compact mode), ref pointers, dirty markers, and inline diagnostic alerts.
 */
export function renderTreeSnapshot(
  index: EcucIndex,
  snapshotVersion: number,
  modifiedPaths: Set<string>,
  diagnosticsByPath: Map<string, Diagnostic[]>,
  options: SnapshotOptions = {}
): string {
  const depth = Math.max(0, Math.min(options.depth ?? 2, 8));
  const maxNodes = Math.max(5, Math.min(options.maxNodes ?? 80, 300));
  const offset = Math.max(0, options.offset ?? 0);
  const includeParams = options.includeParams ?? true;
  const includeRefs = options.includeRefs ?? true;
  const verbose = Boolean(options.verbose);
  const filterLower = options.filter?.toLowerCase();
  const defMatcher = buildDefMatcher(index, options.defFilter);

  const roots = options.rootPath ? [options.rootPath] : index.rootModules;
  const lines: string[] = [];

  // Precompute subtree flags if filtering by modified/errors/filter/defFilter
  const needsSubtreeMatch =
    Boolean(filterLower) || Boolean(defMatcher) || Boolean(options.onlyModified) || Boolean(options.onlyErrors);
  const matchingSubtree = new Set<string>();

  if (needsSubtreeMatch) {
    const matchesSelf = (p: string): boolean => {
      const rec = index.containers.get(p);
      if (!rec) return false;
      const defName = index.defById.get(rec.def)?.name ?? shortNameOf(rec.def);
      if (options.onlyModified && !modifiedPaths.has(p)) return false;
      if (options.onlyErrors && !(diagnosticsByPath.get(p)?.some((d) => d.severity === "error"))) return false;
      if (defMatcher && !defMatcher(defName)) return false;
      if (filterLower) {
        const nameHit = rec.name.toLowerCase().includes(filterLower) || defName.toLowerCase().includes(filterLower);
        const paramHit = (index.paramsByOwner.get(p) ?? []).some(
          (pm) => shortNameOf(pm.def).toLowerCase().includes(filterLower) || (pm.value ?? "").toLowerCase().includes(filterLower)
        );
        if (!nameHit && !paramHit) return false;
      }
      return true;
    };

    const mark = (p: string): boolean => {
      let hit = matchesSelf(p);
      for (const c of index.childrenByParent.get(p) ?? []) {
        if (mark(c)) hit = true;
      }
      if (hit) matchingSubtree.add(p);
      return hit;
    };
    for (const r of roots) mark(r);
  }

  let renderedCount = 0;
  let skippedCount = 0;
  let truncatedByBudget = false;

  const formatInlineSummary = (p: string, diags: Diagnostic[]): string => {
    const params = index.paramsByOwner.get(p) ?? [];
    const keyParams = params
      .filter((pm) => isKeyParam(shortNameOf(pm.def)))
      .slice(0, 3)
      .map((pm) => {
        const pName = shortNameOf(pm.def);
        return `${pName}=${truncate(formatParamDisplay(pName, pm.value), 28)}`;
      });

    const refs = index.refsOut.get(p) ?? [];
    const refBadges = refs.slice(0, 2).map((r) => {
      const targetUid = index.getUid(r.target);
      const badge = targetUid ? targetUid : r.targetExists ? shortNameOf(r.target) : `!broken:${shortNameOf(r.target)}`;
      return `->${r.refName}:${badge}`;
    });

    const parts: string[] = [];
    if (keyParams.length > 0) parts.push(`{${keyParams.join(", ")}}`);
    if (refBadges.length > 0) parts.push(refBadges.join(" "));
    const firstErr = diags.find((d) => d.severity === "error");
    if (firstErr) {
      parts.push(`invalid="${truncate(firstErr.code + (firstErr.member ? `:${firstErr.member}` : ""), 36)}"`);
    }
    return parts.length > 0 ? " " + parts.join(" ") : "";
  };

  const rankParam = (pm: ParamRecord, diagMembers: Set<string>): number => {
    const pDef = index.defById.get(pm.def);
    const pName = pDef?.name ?? shortNameOf(pm.def);
    if (diagMembers.has(pName)) return 0;
    if (isKeyParam(pName)) return 1;
    if (!isSchemaDefaultValue(pm.value, pDef)) return 2;
    if (pDef && pDef.lower >= 1) return 3;
    return 4;
  };

  const walk = (p: string, curDepth: number, indent: string): void => {
    if (renderedCount >= maxNodes) {
      truncatedByBudget = true;
      return;
    }
    if (needsSubtreeMatch && !matchingSubtree.has(p)) return;

    const rec = index.containers.get(p);
    if (!rec) return;
    const uid = index.getUid(p) ?? "?";
    const defName = index.defById.get(rec.def)?.name ?? shortNameOf(rec.def);
    const kids = (index.childrenByParent.get(p) ?? []).filter((c) => !needsSubtreeMatch || matchingSubtree.has(c));
    const params = index.paramsByOwner.get(p) ?? [];
    const refs = index.refsOut.get(p) ?? [];
    const diags = diagnosticsByPath.get(p) ?? [];
    const errCount = diags.filter((d) => d.severity === "error").length;
    const warnCount = diags.filter((d) => d.severity === "warning").length;

    const flags: string[] = [];
    if (modifiedPaths.has(p)) flags.push("*modified*");
    if (errCount > 0) flags.push(`[${errCount} err]`);
    if (warnCount > 0) flags.push(`[${warnCount} warn]`);
    if (rec.occurrences && rec.occurrences.length > 1) flags.push(`[split:${rec.occurrences.length}]`);

    const atLeafDepth = curDepth >= depth;
    const collapsedHint =
      atLeafDepth && kids.length > 0
        ? ` [collapsed: ${kids.length} children]`
        : kids.length > 0
          ? ` (${kids.length} children)`
          : "";

    const summary = atLeafDepth || !includeParams ? formatInlineSummary(p, diags) : "";
    const kindLabel = rec.parent === null ? "module" : "container";
    const flagStr = flags.length > 0 ? " " + flags.join(" ") : "";

    lines.push(`${indent}uid=${uid} ${kindLabel} ${rec.name} [${defName}]${summary}${collapsedHint}${flagStr}`);
    renderedCount++;

    if (!atLeafDepth) {
      if (verbose) {
        lines.push(`${indent}  @path ${p}`);
        const files = rec.occurrences && rec.occurrences.length > 0 ? rec.occurrences : rec.file ? [rec.file] : [];
        if (files.length > 0) {
          lines.push(`${indent}  @file ${files.join(", ")}`);
        }
      }

      // Render inline diagnostics directly under errored/warned nodes (Chrome DevTools A11y invalid hint)
      if (diags.length > 0) {
        const sortedDiags = [...diags].sort((a, b) => (a.severity === "error" ? 0 : 1) - (b.severity === "error" ? 0 : 1));
        const shownDiags = verbose ? sortedDiags : sortedDiags.slice(0, 2);
        for (const d of shownDiags) {
          lines.push(`${indent}  ! ${d.severity} [${d.code}]: ${truncate(d.message, verbose ? 160 : 96)}`);
        }
        if (sortedDiags.length > shownDiags.length) {
          lines.push(`${indent}  ... (+${sortedDiags.length - shownDiags.length} more diagnostics; pass verbose=true or call validate)`);
        }
      }

      if (includeParams && params.length > 0) {
        const diagMembers = new Set(diags.map((d) => d.member).filter((m): m is string => Boolean(m)));
        const ranked = [...params].sort((a, b) => {
          const ra = rankParam(a, diagMembers);
          const rb = rankParam(b, diagMembers);
          if (ra !== rb) return ra - rb;
          return shortNameOf(a.def).localeCompare(shortNameOf(b.def));
        });

        let toRender: ParamRecord[];
        let hiddenDefaultCount = 0;
        let hiddenExtraCount = 0;

        if (verbose) {
          const limit = 60;
          toRender = ranked.slice(0, limit);
          hiddenExtraCount = Math.max(0, ranked.length - limit);
        } else {
          // Compact mode: hide pure boilerplate params that match schema default (unless key param or errored)
          const highSignal: ParamRecord[] = [];
          const defaultBoilerplate: ParamRecord[] = [];
          for (const pm of ranked) {
            const pDef = index.defById.get(pm.def);
            const pName = pDef?.name ?? shortNameOf(pm.def);
            const isBoilerplate =
              !diagMembers.has(pName) && !isKeyParam(pName) && isSchemaDefaultValue(pm.value, pDef);
            if (isBoilerplate) {
              defaultBoilerplate.push(pm);
            } else {
              highSignal.push(pm);
            }
          }
          const limit = 12;
          toRender = highSignal.slice(0, limit);
          hiddenExtraCount = Math.max(0, highSignal.length - limit);
          hiddenDefaultCount = defaultBoilerplate.length;
        }

        for (const pm of toRender) {
          const pDef = index.defById.get(pm.def);
          const pName = pDef?.name ?? shortNameOf(pm.def);
          const meta: string[] = [pDef?.paramType ?? "val"];
          if (pDef && pDef.lower >= 1) meta.push("req");
          if (verbose && isSchemaDefaultValue(pm.value, pDef)) meta.push("default");
          lines.push(`${indent}  param ${pName} = ${truncate(formatParamDisplay(pName, pm.value))} [${meta.join(", ")}]`);
        }

        if (hiddenExtraCount > 0 || hiddenDefaultCount > 0) {
          const hints: string[] = [];
          if (hiddenExtraCount > 0) hints.push(`+${hiddenExtraCount} more params`);
          if (hiddenDefaultCount > 0) hints.push(`+${hiddenDefaultCount} default params`);
          lines.push(`${indent}  ... (${hints.join(", ")}; pass verbose=true or call get_node(${uid}))`);
        }
      }

      if (includeRefs && refs.length > 0) {
        const refLimit = verbose ? 60 : 12;
        const shownRefs = refs.slice(0, refLimit);
        for (const r of shownRefs) {
          const tUid = index.getUid(r.target);
          const status = r.targetExists ? `-> ${tUid} (${shortNameOf(r.target)})` : `-> !BROKEN (${r.target})`;
          lines.push(`${indent}  ref   ${r.refName} ${status}`);
        }
        if (refs.length > shownRefs.length) {
          lines.push(`${indent}  ... (+${refs.length - shownRefs.length} more refs; call get_node(${uid}))`);
        }
      }

      // Apply pagination offset only at the root level's direct children when rootPath is provided
      const isOffsetLevel = options.rootPath ? p === options.rootPath : false;
      const startIdx = isOffsetLevel ? offset : 0;
      const slice = kids.slice(startIdx);

      for (let i = 0; i < slice.length; i++) {
        if (renderedCount >= maxNodes) {
          skippedCount += slice.length - i;
          truncatedByBudget = true;
          break;
        }
        walk(slice[i], curDepth + 1, indent + "  ");
      }
      if (isOffsetLevel && startIdx > 0) {
        lines.push(`${indent}  (skipped first ${startIdx} children via offset=${startIdx})`);
      }
    }
  };

  const rootLabel = options.rootPath ?? "<workspace:all-modules>";
  const startRoots = !options.rootPath ? roots.slice(offset) : roots;
  for (const r of startRoots) {
    if (renderedCount >= maxNodes) {
      truncatedByBudget = true;
      break;
    }
    walk(r, 0, "");
  }

  const header = [
    `[snapshot v${snapshotVersion}`,
    `mode: ${verbose ? "verbose" : "compact"}`,
    `root: ${rootLabel}`,
    `depth: ${depth}`,
    `rendered: ${renderedCount}`,
    `modified: ${modifiedPaths.size}]`,
  ].join(" | ");

  const footer: string[] = [];
  if (truncatedByBudget) {
    footer.push(
      `... (truncated at maxNodes=${maxNodes}${skippedCount > 0 ? `, +${skippedCount} sibling(s) omitted` : ""}; narrow with root/filter/defFilter/offset or pass filePath to export full snapshot)`
    );
  }
  if (lines.length === 0) {
    lines.push("(no matching nodes)");
  }

  return [header, ...lines, ...footer].join("\n");
}
