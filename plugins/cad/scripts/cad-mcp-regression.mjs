// SPDX-License-Identifier: MIT
// Real stdio child, installed archive, sandbox, host policy, external kernel and STEP reader.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { pathToFileURL, fileURLToPath } from "node:url";
import { resolveBiubiuHostRoot } from "../../../scripts/resolve-host-root.mjs";

const textContent = await readFile(process.argv[2], "utf8");
const sourceCode =
  "box stock width=60 depth=30 height=40 center=[0,0,0]\nfillet round target=stock radius=5 edges=vertical\nsheet sh views=[front,top]";
const child = spawn(process.execPath, [fileURLToPath(new URL("./cad-mcp.mjs", import.meta.url))], {
  stdio: ["pipe", "pipe", "inherit"],
  windowsHide: true,
  timeout: 60000,
});
const exit = once(child, "exit");
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
let seq = 0;
function send(packet) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
}
async function request(method, params) {
  const id = ++seq;
  send({ id, method, params });
  for (;;) {
    const line = await lines.next();
    assert.ok(!line.done, "MCP closed before reply");
    const message = JSON.parse(line.value);
    if (message.id === undefined && message.method?.startsWith("notifications/")) continue;
    assert.equal(message.id, id);
    assert.ok(!message.error, message.error?.message);
    assert.ok(!message.result.isError, message.result.content?.[0]?.text);
    return message.result;
  }
}
async function call(name, args) {
  const out = await request("tools/call", {
    name: "plugin_tool",
    arguments: { action: "call", pluginId: "heybiubiu.cad", name, arguments: args },
  });
  const data = JSON.parse(out.content[0].text);
  assert.ok(data.ok && data.result?.ok, out.content[0].text.slice(0, 400));
  return data.result;
}
async function verifyDisk(source) {
  const { unpackBiuArchive } = await import(
    pathToFileURL(
      path.join(
        resolveBiubiuHostRoot(path.dirname(fileURLToPath(import.meta.url))),
        "packages/biu-archive/dist/index.js",
      ),
    )
  );
  const dir = await mkdtemp(fileURLToPath(new URL("../.temp/cad/mcp-edit-", import.meta.url)));
  const target = path.join(dir, "linked.biu");
  const initial = await readFile(source);
  await writeFile(target, initial, { flag: "wx" });
  const before = unpackBiuArchive(initial).document;
  const edit = { nodeId: "drawing", featureId: "plate", field: "width", expectedMm: 60, valueMm: 72 };
  const apply = async () => {
    const out = await request("tools/call", {
      name: "plugin_tool",
      arguments: { action: "call", pluginId: "heybiubiu.cad", name: "cad_edit_part", arguments: edit, target },
    });
    return JSON.parse(out.content[0].text);
  };
  const committed = await apply();
  assert.ok(committed.result?.ok, JSON.stringify(committed).slice(0, 500));
  assert.equal(committed.appliedOps, 10);
  const bytes = await readFile(target);
  const after = unpackBiuArchive(bytes).document;
  assert.equal(after.pages.length, 10);
  for (const [i, page] of after.pages.entries()) {
    assert.equal(page.id, before.pages[i].id);
    assert.equal(page.children.length, 1);
    const node = page.children[0],
      old = before.pages[i].children[0];
    assert.equal(node.id, old.id);
    assert.equal(node.props.features[0].width, 72);
    assert.notEqual(node.fallback[0].vectorPayload, old.fallback[0].vectorPayload);
  }
  const stale = await apply();
  assert.equal(stale.result?.ok, false);
  assert.equal(stale.appliedOps, 0);
  assert.match(stale.result.error, /STALE_DIMENSION/);
  assert.ok(bytes.equals(await readFile(target)));
  assert.ok(initial.equals(await readFile(source)));
  return {
    appliedOps: committed.appliedOps,
    volume: committed.result.solidMetrics.volumeMm3,
    stale: stale.result.error,
    file: target,
  };
}
try {
  const init = await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "cad-test", version: "1" },
  });
  send({ method: "notifications/initialized" });
  const { solidMetrics } = await call("cad_eval", { sourceCode });
  const reopened = await call("cad_import_drawing", { format: "step", textContent });
  const expected = (60 * 30 - (4 - Math.PI) * 5 ** 2) * 40;
  assert.equal(solidMetrics.tier, "tier2-occt");
  assert.equal(reopened.tier, "tier2-occt");
  assert.equal(reopened.solid.isWatertight, true);
  for (const shape of [solidMetrics, reopened.solid]) {
    assert.ok(Math.abs(shape.volumeMm3 - expected) < 1e-6);
  }
  console.log(
    JSON.stringify({
      disk: await verifyDisk(process.argv[3]),
      protocol: init.protocolVersion,
      tier: solidMetrics.tier,
      expected,
      computed: solidMetrics.volumeMm3,
      imported: reopened.solid.volumeMm3,
      wasmSha256: reopened.metadata.wasmSha256,
    }),
  );
} finally {
  child.stdin.end();
  assert.equal((await exit)[0], 0);
}
