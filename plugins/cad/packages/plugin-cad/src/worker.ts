import { getLocale } from "@biubiu/i18n";
import { bindCadLocaleProvider } from "./i18n.js";
import { defineBiubiuPlugin } from "@biubiu/plugin-sdk";
import cadCoreWasm from "./cad_core_wasm.wasm";
import { CAD_COMPILERS } from "./compilers.js";
import { CAD_EXPORTERS } from "./exporters.js";
import { cadLint } from "./lint.js";
import { CAD_MCP_TOOLS } from "./mcp-tools.js";
import { CAD_TOOLS, cadOsnapProvider } from "./tools-and-snaps.js";
import { cadViewport3d } from "./viewport-3d.js";
import { registerBundledWasmExport } from "./wasm-bridge.js";

bindCadLocaleProvider(getLocale);
registerBundledWasmExport(cadCoreWasm);

const plugin = defineBiubiuPlugin({
  compilers: CAD_COMPILERS,
  snapProviders: [cadOsnapProvider],
  tools: CAD_TOOLS,
  lint: cadLint,
  mcpTools: CAD_MCP_TOOLS,
  exporters: CAD_EXPORTERS,
  viewport: cadViewport3d,
});

export default plugin;
