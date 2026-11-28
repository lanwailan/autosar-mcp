import fs from "node:fs/promises";
import path from "node:path";
import type { SemanticOp } from "../backend/types.js";
import {
  escapeXml,
  renderContainerSubtreeArxml,
  renderStandaloneSliceArxml,
  resolveContainerXmlMeta,
  resolveParamXmlMeta,
  resolveRefXmlMeta,
  verifyArxmlCompliance,
} from "./arxmlSpec.js";
import type { EcucIndex } from "./index.js";

export interface XmlElementSpan {
  tag: string;
  start: number; // index of '<tag'
  openEnd: number; // index right after '>' of open tag
  closeStart: number; // index of '</tag>' (same as openEnd if self-closing)
  end: number; // index right after '>' of close tag
  indent: string; // whitespace prefix on the line where '<tag' starts
  selfClosing: boolean;
  children: XmlElementSpan[];
}

export interface PatchedArxmlFile {
  file: string;
  absPath: string;
  isNewFile: boolean;
  changed: boolean;
  originalBytes: number;
  patchedBytes: number;
  linesChanged: number;
  complianceValid: boolean;
  complianceErrors: string[];
  patchedContent: string;
}

/**
 * Detects the dominant indentation step (`" "`, `"  "`, `"    "`, or `"\t"`) and EOL (`"\r\n"` vs `"\n"`)
 * of an existing ARXML document so incremental patches match the file's exact formatting style.
 */
export function detectArxmlStyle(xml: string): { indentStep: string; eol: string } {
  const eol = xml.includes("\r\n") ? "\r\n" : "\n";
  const lines = xml.split(/\r?\n/);
  const indents: string[] = [];
  for (let i = 0; i < Math.min(lines.length, 120); i++) {
    const m = /^([ \t]+)</.exec(lines[i]);
    if (m) indents.push(m[1]);
  }
  if (indents.some((s) => s.startsWith("\t"))) {
    return { indentStep: "\t", eol };
  }
  const lengths = Array.from(new Set(indents.map((s) => s.length))).sort((a, b) => a - b);
  let minDiff = 0;
  for (let i = 0; i < lengths.length; i++) {
    const diff = i === 0 ? lengths[0] : lengths[i] - lengths[i - 1];
    if (diff > 0 && (minDiff === 0 || diff < minDiff)) minDiff = diff;
  }
  const step = minDiff >= 1 && minDiff <= 8 ? " ".repeat(minDiff) : " ";
  return { indentStep: step, eol };
}

/**
 * Lightweight, offset-exact XML element tree scanner (skips XML comments, PIs, and CDATA).
 * Preserves exact byte offsets so edits touch ONLY targeted elements and leave the rest untouched.
 */
export function scanXmlSpans(xml: string): XmlElementSpan[] {
  const roots: XmlElementSpan[] = [];
  const stack: XmlElementSpan[] = [];
  const len = xml.length;
  let i = 0;

  const lineIndentAt = (pos: number): string => {
    let lineStart = pos;
    while (lineStart > 0 && xml[lineStart - 1] !== "\n" && xml[lineStart - 1] !== "\r") {
      lineStart--;
    }
    const slice = xml.slice(lineStart, pos);
    return /^[ \t]*$/.test(slice) ? slice : "";
  };

  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) break;

    // XML comment <!-- ... -->
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    // CDATA <![CDATA[ ... ]]>
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      i = end === -1 ? len : end + 3;
      continue;
    }
    // Processing instruction <?...?> or DOCTYPE <!...>
    if (xml[lt + 1] === "?" || xml[lt + 1] === "!") {
      const end = xml.indexOf(">", lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    // Find matching '>' respecting quoted attributes
    let gt = lt + 1;
    let inQuote: string | null = null;
    while (gt < len) {
      const ch = xml[gt];
      if (inQuote) {
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === ">") {
        break;
      }
      gt++;
    }
    if (gt >= len) break;

    const rawTag = xml.slice(lt + 1, gt).trim();
    if (rawTag.startsWith("/")) {
      const closeName = rawTag.slice(1).trim();
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].tag === closeName) {
          const el = stack[s];
          el.closeStart = lt;
          el.end = gt + 1;
          stack.length = s;
          break;
        }
      }
    } else {
      const selfClosing = rawTag.endsWith("/");
      const tagName = rawTag.replace(/\/$/, "").split(/[\s/>]/)[0];
      const el: XmlElementSpan = {
        tag: tagName,
        start: lt,
        openEnd: gt + 1,
        closeStart: selfClosing ? gt + 1 : gt + 1,
        end: gt + 1,
        indent: lineIndentAt(lt),
        selfClosing,
        children: [],
      };
      if (stack.length > 0) {
        stack[stack.length - 1].children.push(el);
      } else {
        roots.push(el);
      }
      if (!selfClosing) {
        stack.push(el);
      }
    }

    i = gt + 1;
  }

  return roots;
}

function innerText(xml: string, el: XmlElementSpan): string {
  return xml.slice(el.openEnd, el.closeStart).trim();
}

function findDirectChild(el: XmlElementSpan, tag: string): XmlElementSpan | undefined {
  return el.children.find((c) => c.tag === tag);
}

/**
 * Indexes every `<ECUC-MODULE-CONFIGURATION-VALUES>` and `<ECUC-CONTAINER-VALUE>` in an ARXML file
 * by its exact AUTOSAR ARPath (e.g. `/MyEcu/EcucValues/Dcm/DcmConfigSet/DcmDsp`).
 */
export function indexArxmlContainers(xml: string): Map<string, XmlElementSpan> {
  const roots = scanXmlSpans(xml);
  const byPath = new Map<string, XmlElementSpan>();

  const walk = (el: XmlElementSpan, prefix: string): void => {
    if (el.tag === "AR-PACKAGE") {
      const sn = findDirectChild(el, "SHORT-NAME");
      const nextPrefix = sn ? `${prefix}/${innerText(xml, sn)}` : prefix;
      for (const c of el.children) walk(c, nextPrefix);
      return;
    }
    if (el.tag === "ECUC-MODULE-CONFIGURATION-VALUES" || el.tag === "ECUC-CONTAINER-VALUE") {
      const sn = findDirectChild(el, "SHORT-NAME");
      if (sn) {
        const myPath = `${prefix}/${innerText(xml, sn)}`;
        byPath.set(myPath, el);
        for (const c of el.children) {
          if (c.tag === "CONTAINERS" || c.tag === "SUB-CONTAINERS") {
            for (const sub of c.children) walk(sub, myPath);
          }
        }
      }
      return;
    }
    for (const c of el.children) walk(c, prefix);
  };

  for (const r of roots) walk(r, "");
  return byPath;
}

function renderParamEntries(
  index: EcucIndex,
  defId: string,
  values: Array<string | null>,
  entryIndent: string,
  indentStep: string,
  eol: string
): string {
  const pDef = index.defById.get(defId);
  const pMeta = resolveParamXmlMeta(pDef);
  const indInner = entryIndent + indentStep;
  const blocks: string[] = [];
  for (const v of values) {
    const lines = [
      `${entryIndent}<${pMeta.valueTag}>`,
      `${indInner}<DEFINITION-REF DEST="${pMeta.defDest}">${escapeXml(defId)}</DEFINITION-REF>`,
    ];
    if (v !== null) {
      lines.push(`${indInner}<VALUE>${escapeXml(v)}</VALUE>`);
    }
    lines.push(`${entryIndent}</${pMeta.valueTag}>`);
    blocks.push(lines.join(eol));
  }
  return blocks.join(eol);
}

function renderRefEntries(
  index: EcucIndex,
  defId: string,
  targets: string[],
  entryIndent: string,
  indentStep: string,
  eol: string
): string {
  const rDef = index.defById.get(defId);
  const rMeta = resolveRefXmlMeta(rDef);
  const indInner = entryIndent + indentStep;
  const blocks: string[] = [];
  for (const t of targets) {
    const cleanTarget = t.split("#")[0];
    const lines = [
      `${entryIndent}<${rMeta.valueTag}>`,
      `${indInner}<DEFINITION-REF DEST="${rMeta.defDest}">${escapeXml(defId)}</DEFINITION-REF>`,
    ];
    if (rMeta.valueRefTag === "VALUE-REF") {
      lines.push(`${indInner}<VALUE-REF DEST="${escapeXml(rMeta.valueRefDest)}">${escapeXml(cleanTarget)}</VALUE-REF>`);
    }
    lines.push(`${entryIndent}</${rMeta.valueTag}>`);
    blocks.push(lines.join(eol));
  }
  return blocks.join(eol);
}

/** Removes an XML element span cleanly including its own leading line indentation and single trailing newline. */
function removeElementLineSpan(xml: string, el: XmlElementSpan): string {
  let start = el.start - el.indent.length;
  let end = el.end;
  if (xml[end] === "\r" && xml[end + 1] === "\n") end += 2;
  else if (xml[end] === "\n") end += 1;
  else if (start > 0 && xml[start - 1] === "\n") {
    start -= 1;
    if (start > 0 && xml[start - 1] === "\r") start -= 1;
  }
  return xml.slice(0, start) + xml.slice(end);
}

/**
 * Surgically updates or inserts parameter values for a single `(ownerPath, defId)` inside an ARXML string
 * while preserving every other line, comment, and indentation byte-for-byte.
 */
function patchParamInXml(
  xml: string,
  index: EcucIndex,
  ownerPath: string,
  defId: string,
  newValues: Array<string | null>,
  indentStep: string,
  eol: string
): string {
  const containers = indexArxmlContainers(xml);
  const ownerEl = containers.get(ownerPath);
  if (!ownerEl) return xml;

  const pvEl = findDirectChild(ownerEl, "PARAMETER-VALUES");
  if (pvEl) {
    const matching = pvEl.children.filter((c) => {
      const dr = findDirectChild(c, "DEFINITION-REF");
      return dr && innerText(xml, dr) === defId;
    });

    // Fast path: 1 existing entry -> 1 new non-null value -> replace ONLY `<VALUE>...</VALUE>` in place!
    if (matching.length === 1 && newValues.length === 1 && newValues[0] !== null) {
      const valEl = findDirectChild(matching[0], "VALUE");
      if (valEl) {
        return xml.slice(0, valEl.openEnd) + escapeXml(newValues[0]) + xml.slice(valEl.closeStart);
      }
    }

    // Remove all existing entries for this defId (reverse offset order)
    let updated = xml;
    for (let i = matching.length - 1; i >= 0; i--) {
      updated = removeElementLineSpan(updated, matching[i]);
    }

    if (newValues.length === 0) return updated;

    // Re-locate PARAMETER-VALUES and insert new entries right before `</PARAMETER-VALUES>`
    const pvFresh = findDirectChild(indexArxmlContainers(updated).get(ownerPath)!, "PARAMETER-VALUES")!;
    const entryIndent = pvFresh.indent + indentStep;
    const block = renderParamEntries(index, defId, newValues, entryIndent, indentStep, eol);
    const insertPos = pvFresh.closeStart - pvFresh.indent.length;
    return updated.slice(0, insertPos) + block + eol + updated.slice(insertPos);
  }

  // Container has no `<PARAMETER-VALUES>` yet -> insert in exact AUTOSAR `<xsd:sequence>` slot:
  // right after `<DEFINITION-REF>` (and before `<REFERENCE-VALUES>` / `<SUB-CONTAINERS>`)
  if (newValues.length === 0) return xml;
  const pvIndent = ownerEl.indent + indentStep;
  const entryIndent = pvIndent + indentStep;
  const block =
    `${pvIndent}<PARAMETER-VALUES>${eol}` +
    `${renderParamEntries(index, defId, newValues, entryIndent, indentStep, eol)}${eol}` +
    `${pvIndent}</PARAMETER-VALUES>${eol}`;

  const anchor = findDirectChild(ownerEl, "DEFINITION-REF") ?? findDirectChild(ownerEl, "SHORT-NAME");
  if (!anchor) return xml;
  let insertPos = anchor.end;
  if (xml[insertPos] === "\r" && xml[insertPos + 1] === "\n") insertPos += 2;
  else if (xml[insertPos] === "\n") insertPos += 1;
  return xml.slice(0, insertPos) + block + xml.slice(insertPos);
}

/**
 * Surgically updates or inserts reference values for `(ownerPath, defId)` in exact `<xsd:sequence>` order.
 */
function patchRefInXml(
  xml: string,
  index: EcucIndex,
  ownerPath: string,
  defId: string,
  newTargets: string[],
  indentStep: string,
  eol: string
): string {
  const containers = indexArxmlContainers(xml);
  const ownerEl = containers.get(ownerPath);
  if (!ownerEl) return xml;

  const rvEl = findDirectChild(ownerEl, "REFERENCE-VALUES");
  if (rvEl) {
    const matching = rvEl.children.filter((c) => {
      const dr = findDirectChild(c, "DEFINITION-REF");
      return dr && innerText(xml, dr) === defId;
    });

    // Fast path: 1 existing entry -> 1 new target -> replace ONLY `<VALUE-REF>...</VALUE-REF>` text!
    if (matching.length === 1 && newTargets.length === 1) {
      const vrEl = findDirectChild(matching[0], "VALUE-REF");
      if (vrEl) {
        return xml.slice(0, vrEl.openEnd) + escapeXml(newTargets[0].split("#")[0]) + xml.slice(vrEl.closeStart);
      }
    }

    let updated = xml;
    for (let i = matching.length - 1; i >= 0; i--) {
      updated = removeElementLineSpan(updated, matching[i]);
    }
    if (newTargets.length === 0) return updated;

    const rvFresh = findDirectChild(indexArxmlContainers(updated).get(ownerPath)!, "REFERENCE-VALUES")!;
    const entryIndent = rvFresh.indent + indentStep;
    const block = renderRefEntries(index, defId, newTargets, entryIndent, indentStep, eol);
    const insertPos = rvFresh.closeStart - rvFresh.indent.length;
    return updated.slice(0, insertPos) + block + eol + updated.slice(insertPos);
  }

  if (newTargets.length === 0) return xml;
  const rvIndent = ownerEl.indent + indentStep;
  const entryIndent = rvIndent + indentStep;
  const block =
    `${rvIndent}<REFERENCE-VALUES>${eol}` +
    `${renderRefEntries(index, defId, newTargets, entryIndent, indentStep, eol)}${eol}` +
    `${rvIndent}</REFERENCE-VALUES>${eol}`;

  const anchor =
    findDirectChild(ownerEl, "PARAMETER-VALUES") ??
    findDirectChild(ownerEl, "DEFINITION-REF") ??
    findDirectChild(ownerEl, "SHORT-NAME");
  if (!anchor) return xml;
  let insertPos = anchor.end;
  if (xml[insertPos] === "\r" && xml[insertPos + 1] === "\n") insertPos += 2;
  else if (xml[insertPos] === "\n") insertPos += 1;
  return xml.slice(0, insertPos) + block + xml.slice(insertPos);
}

/**
 * Inserts a newly created/cloned container (and any missing ancestor skeletons in this slice file)
 * into an existing ARXML file at the deepest existing ancestor.
 */
function insertContainerInXml(
  xml: string,
  index: EcucIndex,
  newPath: string,
  indentStep: string,
  eol: string
): string {
  const containers = indexArxmlContainers(xml);
  if (containers.has(newPath)) return xml; // Already present

  // Walk upward to find the deepest ancestor already present in this file
  const missingChain: string[] = [newPath];
  let curParent = index.containers.get(newPath)?.parent ?? null;
  while (curParent && !containers.has(curParent)) {
    missingChain.push(curParent);
    curParent = index.containers.get(curParent)?.parent ?? null;
  }
  missingChain.reverse(); // [highestMissing, ..., newPath]

  // Render the missing ancestor wrapper chain around the full subtree of `newPath`
  const renderMissingChain = (chainIdx: number, baseIndent: string): string => {
    const p = missingChain[chainIdx];
    if (chainIdx === missingChain.length - 1) {
      return renderContainerSubtreeArxml(index, p, baseIndent, indentStep).replace(/\n/g, eol);
    }
    const rec = index.containers.get(p)!;
    const def = index.defById.get(rec.def);
    const meta = resolveContainerXmlMeta(def, p);
    const ind1 = baseIndent + indentStep;
    const ind2 = ind1 + indentStep;
    return [
      `${baseIndent}<${meta.elementTag}>`,
      `${ind1}<SHORT-NAME>${escapeXml(rec.name.split("#")[0])}</SHORT-NAME>`,
      `${ind1}<DEFINITION-REF DEST="${meta.defDest}">${escapeXml(rec.defRaw ?? rec.def)}</DEFINITION-REF>`,
      `${ind1}<${meta.childrenWrapperTag}>`,
      renderMissingChain(chainIdx + 1, ind2),
      `${ind1}</${meta.childrenWrapperTag}>`,
      `${baseIndent}</${meta.elementTag}>`,
    ].join(eol);
  };

  if (!curParent) {
    // Even the root module is absent in this ARXML file -> insert inside `<ELEMENTS>` of deepest `<AR-PACKAGE>` if found
    const roots = scanXmlSpans(xml);
    const findElements = (els: XmlElementSpan[]): XmlElementSpan | undefined => {
      for (const el of els) {
        if (el.tag === "ELEMENTS") return el;
        const found = findElements(el.children);
        if (found) return found;
      }
      return undefined;
    };
    const elementsEl = findElements(roots);
    if (!elementsEl) return xml;
    const block = renderMissingChain(0, elementsEl.indent + indentStep);
    const insertPos = elementsEl.closeStart - elementsEl.indent.length;
    return xml.slice(0, insertPos) + block + eol + xml.slice(insertPos);
  }

  const parentEl = containers.get(curParent)!;
  const wrapperTag = parentEl.tag === "ECUC-MODULE-CONFIGURATION-VALUES" ? "CONTAINERS" : "SUB-CONTAINERS";
  const wrapperEl = findDirectChild(parentEl, wrapperTag);

  if (wrapperEl) {
    const block = renderMissingChain(0, wrapperEl.indent + indentStep);
    const insertPos = wrapperEl.closeStart - wrapperEl.indent.length;
    return xml.slice(0, insertPos) + block + eol + xml.slice(insertPos);
  }

  // Parent exists but has no `<CONTAINERS>` / `<SUB-CONTAINERS>` wrapper yet -> insert before closing tag
  const wrapIndent = parentEl.indent + indentStep;
  const block =
    `${wrapIndent}<${wrapperTag}>${eol}` +
    `${renderMissingChain(0, wrapIndent + indentStep)}${eol}` +
    `${wrapIndent}</${wrapperTag}>${eol}`;
  const insertPos = parentEl.closeStart - parentEl.indent.length;
  return xml.slice(0, insertPos) + block + xml.slice(insertPos);
}

/**
 * Surgically renames `<SHORT-NAME>` on `oldPath` and rewires all `<VALUE-REF>` occurrences pointing to `oldPath` (or descendants).
 */
function renamePathInXml(xml: string, oldPath: string, newPath: string): string {
  let updated = xml;
  const containers = indexArxmlContainers(updated);
  const el = containers.get(oldPath);
  if (el) {
    const sn = findDirectChild(el, "SHORT-NAME");
    const newShortName = newPath.split("/").filter(Boolean).pop() ?? newPath;
    if (sn) {
      updated = updated.slice(0, sn.openEnd) + escapeXml(newShortName.split("#")[0]) + updated.slice(sn.closeStart);
    }
  }
  // Rewire exact and descendant VALUE-REF targets
  const oldClean = oldPath.split("#")[0];
  const newClean = newPath.split("#")[0];
  const escapedOld = oldClean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  updated = updated.replace(
    new RegExp(`(<VALUE-REF\\b[^>]*>)(${escapedOld})((?:/[^<]*)?)(</VALUE-REF>)`, "g"),
    (_m, open, _base, suffix, close) => `${open}${escapeXml(newClean)}${suffix}${close}`
  );
  return updated;
}

function countLineDelta(before: string, after: string): number {
  if (before === after) return 0;
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const changedA = a.length - prefix - suffix;
  const changedB = b.length - prefix - suffix;
  return Math.max(changedA, changedB);
}

/**
 * Applies a single SemanticOp batch to an in-memory ARXML string, preserving original style & untouched lines.
 */
export function patchArxmlContent(
  originalXml: string,
  index: EcucIndex,
  ops: SemanticOp[],
  targetFileRel: string
): { content: string; complianceValid: boolean; complianceErrors: string[]; linesChanged: number } {
  const { indentStep, eol } = detectArxmlStyle(originalXml);
  let xml = originalXml;

  for (const op of ops) {
    if (op.type === "set_param") {
      if (op.writePlan && op.writePlan.targetFile !== targetFileRel) continue;
      xml = patchParamInXml(xml, index, op.owner, op.def, op.newValues, indentStep, eol);
    } else if (op.type === "set_ref") {
      if (op.writePlan && op.writePlan.targetFile !== targetFileRel) continue;
      xml = patchRefInXml(xml, index, op.owner, op.def, op.newTargets, indentStep, eol);
    } else if (op.type === "update_node") {
      if (op.writePlan && op.writePlan.targetFile !== targetFileRel) continue;
      // Sync all current params & refs for touched owner from live index
      const curParams = index.paramsByOwner.get(op.owner) ?? [];
      const curRefs = index.refsOut.get(op.owner) ?? [];
      const pByDef = new Map<string, Array<string | null>>();
      for (const pm of curParams) {
        const list = pByDef.get(pm.def) ?? [];
        list.push(pm.value);
        pByDef.set(pm.def, list);
      }
      for (const meta of op.xmlMeta?.params ?? []) {
        xml = patchParamInXml(xml, index, op.owner, meta.def, pByDef.get(meta.def) ?? [], indentStep, eol);
      }
      const rByDef = new Map<string, string[]>();
      for (const rf of curRefs) {
        const list = rByDef.get(rf.def) ?? [];
        list.push(rf.target);
        rByDef.set(rf.def, list);
      }
      for (const meta of op.xmlMeta?.refs ?? []) {
        xml = patchRefInXml(xml, index, op.owner, meta.def, rByDef.get(meta.def) ?? [], indentStep, eol);
      }
    } else if (op.type === "create_container" || op.type === "clone_subgraph") {
      if (op.writePlan && op.writePlan.targetFile !== targetFileRel) continue;
      const rootPath = op.type === "create_container" ? op.path : op.newRootPath;
      if (index.containers.has(rootPath)) {
        xml = insertContainerInXml(xml, index, rootPath, indentStep, eol);
      }
    } else if (op.type === "rename_container") {
      xml = renamePathInXml(xml, op.oldPath, op.newPath);
    } else if (op.type === "delete_container") {
      const el = indexArxmlContainers(xml).get(op.path);
      if (el) xml = removeElementLineSpan(xml, el);
    }
  }

  const check = verifyArxmlCompliance(xml);
  return {
    content: xml,
    complianceValid: check.valid,
    complianceErrors: check.errors,
    linesChanged: countLineDelta(originalXml, xml),
  };
}

/**
 * Applies all pending `SemanticOp`s directly to real `.arxml` files under `arxmlRoot` with format preservation
 * and XSD compliance verification. Set `dryRun=true` to preview diffs without writing to disk.
 */
export async function applyOpsToArxmlWorkspace(
  arxmlRoot: string,
  index: EcucIndex,
  ops: SemanticOp[],
  dryRun = false
): Promise<PatchedArxmlFile[]> {
  const touchedFiles = new Set<string>();
  for (const op of ops) {
    if ("writePlan" in op && op.writePlan?.targetFile) {
      touchedFiles.add(op.writePlan.targetFile);
    } else if (op.type === "rename_container") {
      const rec = index.containers.get(op.newPath);
      if (rec?.file) touchedFiles.add(rec.file);
      for (const occ of rec?.occurrences ?? []) touchedFiles.add(occ);
      // Also include any file containing incoming references to this node
      for (const edge of index.refsIn.get(op.newPath) ?? []) {
        const ownerRec = index.containers.get(edge.owner);
        if (ownerRec?.file) touchedFiles.add(ownerRec.file);
      }
    } else if (op.type === "delete_container") {
      // Find any known file from remaining ops or skip if no target file recorded
      for (const p of op.removedPaths) {
        const parent = p.split("/").slice(0, -1).join("/");
        const parentRec = index.containers.get(parent);
        if (parentRec?.file) touchedFiles.add(parentRec.file);
        for (const occ of parentRec?.occurrences ?? []) touchedFiles.add(occ);
      }
    }
  }

  const results: PatchedArxmlFile[] = [];

  for (const relFile of touchedFiles) {
    if (relFile === "<unassigned>.arxml") continue;
    const absPath = path.resolve(arxmlRoot, relFile);
    let existing: string | null = null;
    try {
      existing = await fs.readFile(absPath, "utf8");
    } catch {
      existing = null;
    }

    if (existing === null) {
      // New slice ARXML file -> render standalone compliant ARXML for first created/cloned root targeting this file
      const firstCreate = ops.find(
        (o): o is Extract<SemanticOp, { type: "create_container" | "clone_subgraph" }> =>
          (o.type === "create_container" || o.type === "clone_subgraph") &&
          o.writePlan?.targetFile === relFile
      );
      if (!firstCreate) continue;
      const rootPath = firstCreate.type === "create_container" ? firstCreate.path : firstCreate.newRootPath;
      if (!index.containers.has(rootPath)) continue;
      let xml = renderStandaloneSliceArxml(index, rootPath);
      // Apply any subsequent ops targeting the same new file
      const rest = ops.filter((o) => o !== firstCreate);
      if (rest.length > 0) {
        xml = patchArxmlContent(xml, index, rest, relFile).content;
      }
      const check = verifyArxmlCompliance(xml);
      if (!dryRun) {
        if (!check.valid) {
          throw new Error(`Refusing to write non-compliant ARXML '${relFile}': ${check.errors.join("; ")}`);
        }
        await fs.mkdir(path.dirname(absPath), { recursive: true });
        await fs.writeFile(absPath, xml, "utf8");
      }
      results.push({
        file: relFile,
        absPath,
        isNewFile: true,
        changed: true,
        originalBytes: 0,
        patchedBytes: Buffer.byteLength(xml, "utf8"),
        linesChanged: xml.split(/\r?\n/).length,
        complianceValid: check.valid,
        complianceErrors: check.errors,
        patchedContent: xml,
      });
    } else {
      const patched = patchArxmlContent(existing, index, ops, relFile);
      const changed = patched.content !== existing;
      if (!dryRun && changed) {
        if (!patched.complianceValid) {
          throw new Error(
            `Refusing to write non-compliant ARXML '${relFile}': ${patched.complianceErrors.join("; ")}`
          );
        }
        await fs.writeFile(absPath, patched.content, "utf8");
      }
      results.push({
        file: relFile,
        absPath,
        isNewFile: false,
        changed,
        originalBytes: Buffer.byteLength(existing, "utf8"),
        patchedBytes: Buffer.byteLength(patched.content, "utf8"),
        linesChanged: patched.linesChanged,
        complianceValid: patched.complianceValid,
        complianceErrors: patched.complianceErrors,
        patchedContent: patched.content,
      });
    }
  }

  return results;
}
