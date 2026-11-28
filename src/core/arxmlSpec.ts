import type {
  ParamType,
  RefType,
  SchemaDefinition,
} from "../backend/types.js";
import type { EcucIndex } from "./index.js";
import { shortNameOf } from "./index.js";

export interface ContainerXmlMeta {
  elementTag: "ECUC-MODULE-CONFIGURATION-VALUES" | "ECUC-CONTAINER-VALUE";
  defDest: "ECUC-MODULE-DEF" | "ECUC-PARAM-CONF-CONTAINER-DEF" | "ECUC-CHOICE-CONTAINER-DEF";
  childrenWrapperTag: "CONTAINERS" | "SUB-CONTAINERS";
  /** Only populated for root module containers: nested AR-PACKAGE names above the module */
  arPackageSegments?: string[];
}

export interface ParamXmlMeta {
  valueTag:
    | "ECUC-NUMERICAL-PARAM-VALUE"
    | "ECUC-TEXTUAL-PARAM-VALUE"
    | "ECUC-ADD-INFO-PARAM-VALUE";
  defDest: string;
  valueKind: "numerical" | "textual" | "add-info";
}

export interface RefXmlMeta {
  valueTag: "ECUC-REFERENCE-VALUE" | "ECUC-INSTANCE-REFERENCE-VALUE";
  defDest: string;
  valueRefTag: "VALUE-REF" | "VALUE-IREF";
  valueRefDest: string;
}

const PARAM_XML_MAP: Record<ParamType, ParamXmlMeta> = {
  boolean: {
    valueTag: "ECUC-NUMERICAL-PARAM-VALUE",
    defDest: "ECUC-BOOLEAN-PARAM-DEF",
    valueKind: "numerical",
  },
  integer: {
    valueTag: "ECUC-NUMERICAL-PARAM-VALUE",
    defDest: "ECUC-INTEGER-PARAM-DEF",
    valueKind: "numerical",
  },
  float: {
    valueTag: "ECUC-NUMERICAL-PARAM-VALUE",
    defDest: "ECUC-FLOAT-PARAM-DEF",
    valueKind: "numerical",
  },
  enumeration: {
    valueTag: "ECUC-TEXTUAL-PARAM-VALUE",
    defDest: "ECUC-ENUMERATION-PARAM-DEF",
    valueKind: "textual",
  },
  string: {
    valueTag: "ECUC-TEXTUAL-PARAM-VALUE",
    defDest: "ECUC-STRING-PARAM-DEF",
    valueKind: "textual",
  },
  "function-name": {
    valueTag: "ECUC-TEXTUAL-PARAM-VALUE",
    defDest: "ECUC-FUNCTION-NAME-DEF",
    valueKind: "textual",
  },
  "linker-symbol": {
    valueTag: "ECUC-TEXTUAL-PARAM-VALUE",
    defDest: "ECUC-LINKER-SYMBOL-DEF",
    valueKind: "textual",
  },
  "multiline-string": {
    valueTag: "ECUC-TEXTUAL-PARAM-VALUE",
    defDest: "ECUC-MULTILINE-STRING-PARAM-DEF",
    valueKind: "textual",
  },
  "add-info": {
    valueTag: "ECUC-ADD-INFO-PARAM-VALUE",
    defDest: "ECUC-ADD-INFO-PARAM-DEF",
    valueKind: "add-info",
  },
};

const REF_DEST_MAP: Record<RefType, { valueTag: RefXmlMeta["valueTag"]; defDest: string; valueRefTag: RefXmlMeta["valueRefTag"] }> = {
  reference: {
    valueTag: "ECUC-REFERENCE-VALUE",
    defDest: "ECUC-REFERENCE-DEF",
    valueRefTag: "VALUE-REF",
  },
  "choice-reference": {
    valueTag: "ECUC-REFERENCE-VALUE",
    defDest: "ECUC-CHOICE-REFERENCE-DEF",
    valueRefTag: "VALUE-REF",
  },
  "symbolic-name-reference": {
    valueTag: "ECUC-REFERENCE-VALUE",
    defDest: "ECUC-SYMBOLIC-NAME-REFERENCE-DEF",
    valueRefTag: "VALUE-REF",
  },
  "uri-reference": {
    valueTag: "ECUC-REFERENCE-VALUE",
    defDest: "ECUC-URI-REFERENCE-DEF",
    valueRefTag: "VALUE-REF",
  },
  "foreign-reference": {
    valueTag: "ECUC-REFERENCE-VALUE",
    defDest: "ECUC-FOREIGN-REFERENCE-DEF",
    valueRefTag: "VALUE-REF",
  },
  "instance-reference": {
    valueTag: "ECUC-INSTANCE-REFERENCE-VALUE",
    defDest: "ECUC-INSTANCE-REFERENCE-DEF",
    valueRefTag: "VALUE-IREF",
  },
};

export function extractArPackageSegments(moduleArPath: string): string[] {
  const parts = moduleArPath.split("/").filter(Boolean);
  return parts.length > 1 ? parts.slice(0, -1) : [];
}

export function resolveContainerXmlMeta(def: SchemaDefinition | undefined, arPath?: string): ContainerXmlMeta {
  if (def?.kind === "module") {
    return {
      elementTag: "ECUC-MODULE-CONFIGURATION-VALUES",
      defDest: "ECUC-MODULE-DEF",
      childrenWrapperTag: "CONTAINERS",
      ...(arPath ? { arPackageSegments: extractArPackageSegments(arPath) } : {}),
    };
  }
  if (def?.kind === "choice") {
    return {
      elementTag: "ECUC-CONTAINER-VALUE",
      defDest: "ECUC-CHOICE-CONTAINER-DEF",
      childrenWrapperTag: "SUB-CONTAINERS",
    };
  }
  return {
    elementTag: "ECUC-CONTAINER-VALUE",
    defDest: "ECUC-PARAM-CONF-CONTAINER-DEF",
    childrenWrapperTag: "SUB-CONTAINERS",
  };
}

export function resolveParamXmlMeta(def: SchemaDefinition | undefined): ParamXmlMeta {
  const pt = def?.paramType;
  if (pt && PARAM_XML_MAP[pt]) {
    return { ...PARAM_XML_MAP[pt] };
  }
  return { ...PARAM_XML_MAP.string };
}

export function resolveRefXmlMeta(def: SchemaDefinition | undefined): RefXmlMeta {
  const rt = def?.refType ?? "reference";
  const base = REF_DEST_MAP[rt] ?? REF_DEST_MAP.reference;
  const valueRefDest =
    rt === "foreign-reference" || rt === "instance-reference"
      ? def?.destType ?? "IDENTIFIABLE"
      : "ECUC-CONTAINER-VALUE";
  return {
    ...base,
    valueRefDest,
  };
}

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Renders a container subtree into strict AUTOSAR 4.x XSD-compliant XML
 * following the exact `<xsd:sequence>` order:
 *   SHORT-NAME -> DEFINITION-REF -> PARAMETER-VALUES -> REFERENCE-VALUES -> CONTAINERS / SUB-CONTAINERS.
 */
export function renderContainerSubtreeArxml(
  index: EcucIndex,
  arPath: string,
  baseIndent = "",
  indentStep = " "
): string {
  const rec = index.containers.get(arPath);
  if (!rec) throw new Error(`Container '${arPath}' not found.`);
  const def = index.defById.get(rec.def);
  const meta = resolveContainerXmlMeta(def, arPath);
  const ind1 = baseIndent + indentStep;
  const ind2 = ind1 + indentStep;
  const ind3 = ind2 + indentStep;

  const lines: string[] = [];
  lines.push(`${baseIndent}<${meta.elementTag}>`);
  lines.push(`${ind1}<SHORT-NAME>${escapeXml(rec.name.split("#")[0])}</SHORT-NAME>`);
  lines.push(`${ind1}<DEFINITION-REF DEST="${meta.defDest}">${escapeXml(rec.defRaw ?? rec.def)}</DEFINITION-REF>`);

  const params = index.paramsByOwner.get(arPath) ?? [];
  if (params.length > 0 && meta.elementTag === "ECUC-CONTAINER-VALUE") {
    lines.push(`${ind1}<PARAMETER-VALUES>`);
    for (const pm of params) {
      const pDef = index.defById.get(pm.def);
      const pMeta = resolveParamXmlMeta(pDef);
      lines.push(`${ind2}<${pMeta.valueTag}>`);
      lines.push(`${ind3}<DEFINITION-REF DEST="${pMeta.defDest}">${escapeXml(pm.def)}</DEFINITION-REF>`);
      if (pm.value !== null) {
        lines.push(`${ind3}<VALUE>${escapeXml(pm.value)}</VALUE>`);
      }
      lines.push(`${ind2}</${pMeta.valueTag}>`);
    }
    lines.push(`${ind1}</PARAMETER-VALUES>`);
  }

  const refs = index.refsOut.get(arPath) ?? [];
  if (refs.length > 0 && meta.elementTag === "ECUC-CONTAINER-VALUE") {
    lines.push(`${ind1}<REFERENCE-VALUES>`);
    for (const rf of refs) {
      const rDef = index.defById.get(rf.def);
      const rMeta = resolveRefXmlMeta(rDef);
      lines.push(`${ind2}<${rMeta.valueTag}>`);
      lines.push(`${ind3}<DEFINITION-REF DEST="${rMeta.defDest}">${escapeXml(rf.def)}</DEFINITION-REF>`);
      if (rMeta.valueRefTag === "VALUE-REF") {
        lines.push(
          `${ind3}<VALUE-REF DEST="${escapeXml(rMeta.valueRefDest)}">${escapeXml(rf.target.split("#")[0])}</VALUE-REF>`
        );
      }
      lines.push(`${ind2}</${rMeta.valueTag}>`);
    }
    lines.push(`${ind1}</REFERENCE-VALUES>`);
  }

  const kids = index.childrenByParent.get(arPath) ?? [];
  if (kids.length > 0) {
    lines.push(`${ind1}<${meta.childrenWrapperTag}>`);
    for (const kp of kids) {
      lines.push(renderContainerSubtreeArxml(index, kp, ind2, indentStep));
    }
    lines.push(`${ind1}</${meta.childrenWrapperTag}>`);
  }

  lines.push(`${baseIndent}</${meta.elementTag}>`);
  return lines.join("\n");
}

/**
 * Renders a complete standalone AUTOSAR 4.x `.arxml` document for a newly created container
 * (automatically wrapping it in `<AUTOSAR>`, nested `<AR-PACKAGE>`s, and any missing ancestor skeletons).
 */
export function renderStandaloneSliceArxml(
  index: EcucIndex,
  targetPath: string,
  schemaLocation = "http://autosar.org/schema/r4.0 AUTOSAR_4-2-2.xsd",
  indentStep = " "
): string {
  // Build chain from root module down to targetPath
  const chain: string[] = [];
  let cur: string | null = targetPath;
  while (cur) {
    chain.push(cur);
    cur = index.containers.get(cur)?.parent ?? null;
  }
  chain.reverse(); // [modulePath, ..., parentPath, targetPath]

  const modPath = chain[0];
  const pkgSegments = extractArPackageSegments(modPath);

  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<AUTOSAR xsi:schemaLocation="${escapeXml(schemaLocation)}" xmlns="http://autosar.org/schema/r4.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`,
  ];

  let depth = 1;
  const ind = (d: number) => indentStep.repeat(d);

  for (const seg of pkgSegments) {
    lines.push(`${ind(depth)}<AR-PACKAGES>`);
    depth++;
    lines.push(`${ind(depth)}<AR-PACKAGE>`);
    depth++;
    lines.push(`${ind(depth)}<SHORT-NAME>${escapeXml(seg)}</SHORT-NAME>`);
  }
  lines.push(`${ind(depth)}<ELEMENTS>`);
  depth++;

  // Open ancestor skeleton wrappers down to parent of targetPath
  const closeTags: Array<{ depth: number; tag: string }> = [];
  for (let i = 0; i < chain.length - 1; i++) {
    const p = chain[i];
    const rec = index.containers.get(p)!;
    const def = index.defById.get(rec.def);
    const meta = resolveContainerXmlMeta(def, p);
    lines.push(`${ind(depth)}<${meta.elementTag}>`);
    closeTags.push({ depth, tag: meta.elementTag });
    depth++;
    lines.push(`${ind(depth)}<SHORT-NAME>${escapeXml(rec.name.split("#")[0])}</SHORT-NAME>`);
    lines.push(`${ind(depth)}<DEFINITION-REF DEST="${meta.defDest}">${escapeXml(rec.defRaw ?? rec.def)}</DEFINITION-REF>`);
    lines.push(`${ind(depth)}<${meta.childrenWrapperTag}>`);
    closeTags.push({ depth, tag: meta.childrenWrapperTag });
    depth++;
  }

  // Render the target container subtree itself
  lines.push(renderContainerSubtreeArxml(index, targetPath, ind(depth), indentStep));

  // Close ancestor skeletons
  for (let i = closeTags.length - 1; i >= 0; i--) {
    lines.push(`${ind(closeTags[i].depth)}</${closeTags[i].tag}>`);
  }

  // Close ELEMENTS & AR-PACKAGES
  depth = 1 + pkgSegments.length * 2;
  lines.push(`${ind(depth)}</ELEMENTS>`);
  for (let i = pkgSegments.length - 1; i >= 0; i--) {
    depth--;
    lines.push(`${ind(depth)}</AR-PACKAGE>`);
    depth--;
    lines.push(`${ind(depth)}</AR-PACKAGES>`);
  }
  lines.push(`</AUTOSAR>`);
  return lines.join("\n") + "\n";
}

/**
 * Verifies AUTOSAR 4.x XML structural validity:
 * 1. Well-formed balanced tags
 * 2. Strict `<ECUC-*-PARAM-VALUE>` <-> `DEFINITION-REF DEST` pairing (e.g. catches boolean inside TEXTUAL!)
 * 3. Strict `<xsd:sequence>` child order inside `<ECUC-CONTAINER-VALUE>`:
 *    SHORT-NAME -> DEFINITION-REF -> PARAMETER-VALUES -> REFERENCE-VALUES -> SUB-CONTAINERS.
 */
export function verifyArxmlCompliance(xml: string): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  // 1. Tag balance check + container sequence check
  const SEQ_ORDER: Record<string, number> = {
    "SHORT-NAME": 1,
    "DEFINITION-REF": 2,
    "PARAMETER-VALUES": 3,
    "REFERENCE-VALUES": 4,
    "SUB-CONTAINERS": 5,
    CONTAINERS: 5,
  };

  const stack: Array<{ tag: string; lastSeq: number }> = [];
  const tagRe = /<\/?([A-Za-z0-9_:-]+)(\s[^>]*)?\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(xml)) !== null) {
    const full = m[0];
    const tagName = m[1];
    if (full.startsWith("<?") || full.startsWith("<!")) continue;
    const isClose = full.startsWith("</");
    const isSelfClose = full.endsWith("/>");

    if (!isClose) {
      const parent = stack[stack.length - 1];
      if (parent && (parent.tag === "ECUC-CONTAINER-VALUE" || parent.tag === "ECUC-MODULE-CONFIGURATION-VALUES")) {
        const rank = SEQ_ORDER[tagName];
        if (rank !== undefined) {
          if (rank < parent.lastSeq) {
            errors.push(`XSD sequence violation inside <${parent.tag}>: <${tagName}> appeared out of order.`);
          }
          parent.lastSeq = rank;
        }
      }
      if (!isSelfClose) {
        stack.push({ tag: tagName, lastSeq: 0 });
      }
    } else {
      const top = stack.pop();
      if (!top || top.tag !== tagName) {
        errors.push(`Mismatched closing tag </${tagName}> (expected </${top?.tag ?? "EOF"}>).`);
      }
    }
  }
  if (stack.length > 0) {
    errors.push(`Unclosed XML tags: ${stack.map((s) => `<${s.tag}>`).join(", ")}`);
  }

  // 2. Verify ECUC-*-PARAM-VALUE <-> DEST pairing
  const NUMERICAL_DESTS = new Set(["ECUC-BOOLEAN-PARAM-DEF", "ECUC-INTEGER-PARAM-DEF", "ECUC-FLOAT-PARAM-DEF"]);
  const TEXTUAL_DESTS = new Set([
    "ECUC-ENUMERATION-PARAM-DEF",
    "ECUC-STRING-PARAM-DEF",
    "ECUC-FUNCTION-NAME-DEF",
    "ECUC-LINKER-SYMBOL-DEF",
    "ECUC-MULTILINE-STRING-PARAM-DEF",
  ]);

  for (const pm of xml.matchAll(
    /<(ECUC-(?:NUMERICAL|TEXTUAL|ADD-INFO)-PARAM-VALUE)>[\s\S]*?<DEFINITION-REF\s+DEST="([^"]+)"[\s\S]*?<\/\1>/g
  )) {
    const valTag = pm[1];
    const dest = pm[2];
    if (valTag === "ECUC-NUMERICAL-PARAM-VALUE" && !NUMERICAL_DESTS.has(dest)) {
      errors.push(`Invalid pairing: <${valTag}> cannot hold DEST="${dest}".`);
    }
    if (valTag === "ECUC-TEXTUAL-PARAM-VALUE" && !TEXTUAL_DESTS.has(dest)) {
      errors.push(`Invalid pairing: <${valTag}> cannot hold DEST="${dest}" (booleans/numbers must use ECUC-NUMERICAL-PARAM-VALUE).`);
    }
    if (valTag === "ECUC-ADD-INFO-PARAM-VALUE" && dest !== "ECUC-ADD-INFO-PARAM-DEF") {
      errors.push(`Invalid pairing: <${valTag}> cannot hold DEST="${dest}".`);
    }
  }

  return { valid: errors.length === 0, errors };
}

export function buildAncestorXmlMeta(index: EcucIndex, ancestorPath: string): ContainerXmlMeta {
  const rec = index.containers.get(ancestorPath);
  const def = rec ? index.defById.get(rec.def) : undefined;
  return resolveContainerXmlMeta(def, ancestorPath);
}

export function defShortName(defPath: string): string {
  return shortNameOf(defPath);
}
