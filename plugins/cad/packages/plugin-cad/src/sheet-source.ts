// SPDX-License-Identifier: MIT
import { parseCadDsl, verifyCadDocument, type CadDocumentAst, type SketchEntity2D } from "@heybiubiu/cad-dsl";
import {
  extractChunkStringsFromText,
  getChunkCacheEntry,
  setChunkCacheEntry,
  computeChunkBounds,
  type ChunkCacheContext,
} from "./drawing-chunks.js";
import { lowerDrawing, lowerSketchWithSolve } from "./lower-2d.js";
import {
  decodeTileSource,
  extractVariablesMap,
  isTileSourceText,
  unpackSourceBlocks,
} from "./source-code.js";
import type { CadEntity2D } from "./types.js";

// Only pure drawing sheets opt into source ownership. Legacy hand-authored
// entities and projected solid sheets do not constitute executable DSL.
export function drawingEntities(
  props: Record<string, unknown>,
  source?: string,
): readonly CadEntity2D[] | undefined {
  if (props.sourceSheet === undefined) return props.entities as CadEntity2D[] | undefined;
  const text = source ?? props.sourceCode;
  if (typeof text !== "string" || typeof props.sourceSheet !== "string") throw Error("CAD_SOURCE_MISSING");
  const { text: raw } = unpackSourceBlocks(text);
  if (isTileSourceText(raw)) {
    return decodeTileSource(raw).entities;
  }
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("{")) {
    const chunked = extractChunkStringsFromText(raw);
    if (chunked) {
      const shell = JSON.parse(chunked.shellJson) as Record<string, unknown>;
      const sketches = Array.isArray(shell.sketches) ? (shell.sketches as CadDocumentAst["sketches"]) : [];
      if (
        sketches.length === 1 &&
        sketches[0]!.constraints.length === 0 &&
        !(Array.isArray(shell.features) && shell.features.length) &&
        !(Array.isArray(shell.dimensions) && shell.dimensions.length) &&
        !(Array.isArray(shell.gdtFrames) && shell.gdtFrames.length) &&
        !(Array.isArray(shell.blocks) && shell.blocks.length) &&
        !(Array.isArray(shell.blockInserts) && shell.blockInserts.length) &&
        !(Array.isArray(shell.hatches) && shell.hatches.length) &&
        !props.solid &&
        !(Array.isArray(props.features) && props.features.length)
      ) {
        const sk = sketches[0]!;
        const unit = typeof shell.unit === "string" ? shell.unit : "mm";
        const shellVars = (shell.variables ?? {}) as Record<string, unknown>;
        const standard = typeof props.standard === "string" ? props.standard : (typeof shell.standard === "string" ? shell.standard : "ISO");
        const scaleRatio = typeof props.scaleRatio === "number" ? props.scaleRatio : 1;
        const showHiddenLines = props.showHiddenLines !== false;
        const showCenterlines = (props.showCenterlines ?? props.showCenterLines) !== false;
        const ctx: ChunkCacheContext = {
          sketchId: sk.id,
          unit,
          layer: sk.layer ?? "0",
          variablesJson: JSON.stringify(shellVars),
          scaleRatio,
          standard,
          showHiddenLines,
          showCenterlines,
        };
        const out: CadEntity2D[] = [];
        let shellVerifiedVars: Record<string, number> | undefined;
        let docShell: CadDocumentAst | undefined;
        let sheetsChecked = false;
        const ensureShellVerified = () => {
          if (docShell) return;
          const v = verifyCadDocument(shell, { autoHeal: true });
          if (!v.passed) throw Error("CAD_SOURCE_INVALID");
          docShell = v.healedDocument as unknown as CadDocumentAst;
          shellVerifiedVars = extractVariablesMap(v.evaluatedVariables);
          if (!sheetsChecked) {
            const sheet = docShell.sheets.find((s) => s.id === props.sourceSheet);
            if (!sheet && (docShell.sheets.length || props.sourceSheet)) throw Error("CAD_SOURCE_SHEET");
            sheetsChecked = true;
          }
        };
        for (let ci = 0; ci < chunked.chunkLines.length; ci += 1) {
          const blockString = `[${chunked.chunkLines[ci]!}]`;
          const hit = getChunkCacheEntry(blockString, ctx);
          if (hit) {
            for (const e of hit.entities2d) out.push(e);
            continue;
          }
          ensureShellVerified();
          const parsedEntities = JSON.parse(blockString) as SketchEntity2D[];
          const chunkDoc = { ...shell, sketches: [{ ...sk, entities: parsedEntities }] };
          const verification = verifyCadDocument(chunkDoc, { autoHeal: true });
          if (!verification.passed) throw Error("CAD_SOURCE_INVALID");
          const verifiedDoc = verification.healedDocument as unknown as CadDocumentAst;
          const verifiedSk = verifiedDoc.sketches[0]!;
          const vars = shellVerifiedVars ?? extractVariablesMap(verification.evaluatedVariables);
          const lowered = lowerSketchWithSolve(verifiedSk, vars).entities;
          for (const e of lowered) Object.freeze(e);
          const entityIds = new Set<string>(verifiedSk.entities.map((e) => e.id));
          setChunkCacheEntry(blockString, ctx, {
            astEntities: verifiedSk.entities,
            entityIds,
            entities2d: lowered,
            bounds: computeChunkBounds(lowered),
            dimBoxes: [],
            gdtBoxes: [],
            snapChunkKey: blockString,
            hasHatch: false,
          });
          for (const e of lowered) out.push(e);
        }
        if (!sheetsChecked) {
          const rawSheets = Array.isArray(shell.sheets) ? (shell.sheets as Array<{ id?: string }>) : [];
          if (!rawSheets.some((s) => s.id === props.sourceSheet) && (rawSheets.length || props.sourceSheet)) {
            throw Error("CAD_SOURCE_SHEET");
          }
        }
        return out;
      }
    }
  }
  const dsl = trimmed.startsWith("{") ? undefined : parseCadDsl(raw);
  if (dsl && !dsl.ok) throw Error("CAD_SOURCE_INVALID");
  const parsed = dsl ? dsl.document : JSON.parse(raw);
  if (!parsed) throw Error("CAD_SOURCE_INVALID");
  const verification = verifyCadDocument(parsed, { autoHeal: true });
  if (!verification.passed) throw Error("CAD_SOURCE_INVALID");
  const doc = verification.healedDocument as unknown as CadDocumentAst;
  if (doc.features.length || props.solid || (Array.isArray(props.features) && props.features.length)) {
    throw Error("CAD_SOURCE_REQUIRES_EVAL");
  }
  const sheet = doc.sheets.find((s) => s.id === props.sourceSheet);
  if (!sheet && (doc.sheets.length || props.sourceSheet)) throw Error("CAD_SOURCE_SHEET");
  const vars = extractVariablesMap(verification.evaluatedVariables);
  const solved = new Map(doc.sketches.map((sk) => [sk.id, lowerSketchWithSolve(sk, vars).entities]));
  return lowerDrawing(doc, vars, undefined, sheet?.id, solved);
}
