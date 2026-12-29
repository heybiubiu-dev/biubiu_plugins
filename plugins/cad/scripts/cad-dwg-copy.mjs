#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Explicitly creates a *new* test file. Do not treat this as a certified DWG save.
import fs from "node:fs/promises";
import { withInstalledCad } from "./cad-local-host.mjs";
import { createHash } from "node:crypto";
const [source, handle, dx, dy, dest, ...extra] = process.argv.slice(2);
const mm = (s) => typeof s === "string" && s.trim() !== "" && Number.isFinite(Number(s));
if (
  !source ||
  !dest ||
  extra.length ||
  !mm(dx) ||
  !mm(dy) ||
  !/[.]dwg$/i.test(source) ||
  !/[.]candidate[.]dwg$/i.test(dest) ||
  !/^[0-9A-Fa-f]{1,16}$/.test(handle)
)
  throw Error("Usage: node scripts/cad-dwg-copy.mjs input.dwg HEX_HANDLE DX_MM DY_MM new.candidate.dwg");
const stat = await fs.stat(source);
if (!stat.isFile() || stat.size > 1048576 || !stat.size) throw Error("DWG_EDIT_LIMIT");
const bytes = await fs.readFile(source);
const hash = (b) => createHash("sha256").update(b).digest("hex");
await withInstalledCad(undefined, async (host) => {
  const { result } = await host.invokePluginMcpTool(
    "heybiubiu.cad",
    "cad_patch_dwg",
    { dataBase64: bytes.toString("base64"), move: { handle, dxMm: Number(dx), dyMm: Number(dy) } },
    { document: { children: [] }, resolvedVariables: {} },
  );
  if (!result.ok || !result.candidateOnly || !result.requiresIndependentReview)
    throw Error(result.error ?? "DWG_EDIT_REFUSED");
  const copy = Buffer.from(result.dataBase64, "base64");
  if (copy.length !== bytes.length || bytes.equals(copy) || !(await fs.readFile(source)).equals(bytes))
    throw Error("DWG_EDIT_REVISION");
  const file = await fs.open(dest, "wx");
  try {
    await file.writeFile(copy);
    await file.sync();
  } finally {
    await file.close();
  }
  if (!(await fs.readFile(dest)).equals(copy)) throw Error("DWG_COPY_READBACK_FAILED");
  console.log(
    JSON.stringify({
      candidate: dest,
      requiresIndependentReview: true,
      sourceSha256: hash(bytes),
      candidateSha256: hash(copy),
      changedBytes: result.changedBytes,
    }),
  );
});
