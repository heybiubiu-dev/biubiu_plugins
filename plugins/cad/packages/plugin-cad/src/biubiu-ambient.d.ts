declare class TextEncoder {
  encode(input?: string): Uint8Array;
}

declare class TextDecoder {
  constructor(label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean });
  decode(input?: ArrayBufferView | ArrayBuffer): string;
}

declare function atob(data: string): string;

declare namespace WebAssembly {
  interface Memory {
    readonly buffer: ArrayBuffer;
  }
  interface Exports {
    [name: string]: unknown;
  }
  class Module {
    constructor(bytes: ArrayBufferView | ArrayBuffer);
  }
  class Instance {
    constructor(module: Module, importObject?: Record<string, Record<string, unknown>>);
    readonly exports: Exports;
  }
}

declare module "*.wasm" {
  const wasmModule: WebAssembly.Module;
  export const bytes: Uint8Array;
  export { wasmModule };
  export default wasmModule;
}

declare module "@biubiu/i18n" {
  export function getLocale(): string;
}

declare module "@biubiu/plugin-sdk" {
  export interface UnitConfig {
    readonly unit: "px" | "mm" | "cm" | "m" | "pt" | "in";
    readonly scaleRatio?: number;
    readonly pixelsPerUnit?: number;
  }

  export interface UnitSystem {
    readonly unit: "px" | "mm" | "cm" | "m" | "pt" | "in";
    readonly scaleRatio: number;
    toWorldPx(valueInUnit: number): number;
    fromWorldPx(worldPx: number): number;
    formatLength(valueInUnit: number, precision?: number): string;
    formatArea(areaInSquareUnit: number): string;
  }

  export interface IslandColorMappingSpec {
    readonly colorSpace?: string;
    readonly cmyk?: readonly [number, number, number, number];
    readonly spotName?: string;
    readonly tint?: number;
    readonly overprint?: boolean;
  }

  export interface PluginVectorIslandPayload {
    readonly kind: "vector_island";
    readonly engine: string;
    readonly sourceCode: string;
    readonly vectorPayload: string;
    readonly pageIndex?: number;
    readonly colorMappings?: Record<string, IslandColorMappingSpec>;
  }

  export interface PluginRasterIslandPayload {
    readonly kind: "raster_island";
    readonly engine: string;
    readonly sourceIR: string | Record<string, unknown>;
    readonly paramHash: string;
    readonly bakedDataUrl?: string;
    readonly bakeScale?: number;
  }

  export interface ParametricNodeCompileResult {
    readonly nodes: Array<Record<string, unknown>>;
    readonly computedBounds?: { readonly width: number; readonly height: number };
    readonly island?: PluginVectorIslandPayload | PluginRasterIslandPayload;
  }

  export interface PluginJsxProjection {
    readonly tag?: string;
    readonly summaryProps?: Record<string, unknown>;
  }

  export interface BiubiuHostApi {
    invokeCompanion?(input: {request:string}): Promise<string>;
    measureText?(text: string, font?: Record<string, unknown>): Promise<{ width: number; height: number }>;
    normalizeSvgToNodes?(svg: string): Promise<{
      nodes: Array<Record<string, unknown>>;
      normalizedSvg: string;
      width?: number;
      height?: number;
    }>;
  }

  export interface ParametricNodeCompiler<
    TProps extends Record<string, unknown> = Record<string, unknown>,
    TReturn = ParametricNodeCompileResult | Promise<ParametricNodeCompileResult>,
  > {
    readonly nodeType: string;
    readonly currentPropsVersion: number;
    validateProps(raw: unknown): { ok: true; value: TProps } | { ok: false; error: string };
    migrateProps?(oldProps: Record<string, unknown>, fromVersion: number): TProps;
    compileGeometry(ctx: {
      props: TProps;
      sourceCode?: string;
      bounds: { x: number; y: number; width: number; height: number; rotation: number };
      unitSystem: UnitSystem;
      resolveVariable(ref: string): string | number | boolean | undefined;
      host?: BiubiuHostApi;
      config?: Record<string, unknown>;
    }): TReturn;
    foldToJsx?(ctx: {
      readonly id: string;
      readonly nodeType: string;
      readonly props: TProps;
      readonly sourceCode?: string;
      readonly bounds?: { readonly width: number; readonly height: number };
    }): PluginJsxProjection | null | undefined | Promise<PluginJsxProjection | null | undefined>;
  }

  export interface SnapGuide {
    readonly kind: "point" | "axis-line" | "orthogonal" | "parallel";
    readonly x: number;
    readonly y: number;
    readonly x2?: number;
    readonly y2?: number;
    readonly label?: string;
  }

  export interface SnapProvider {
    readonly id: string;
    computeSnaps(input: {
      pointerWorld: { x: number; y: number };
      activeNodeId?: string;
      nearbyNodes: ReadonlyArray<{ id: string; x: number; y: number; width: number; height: number; pluginMeta?: unknown }>;
      modifiers: { shift: boolean; alt: boolean };
    }): SnapGuide[];
  }

  export interface ToolStepResult {
    readonly overlayPrimitives?: Array<Record<string, unknown>>;
    readonly commitOps?: Array<Record<string, unknown>>;
    readonly done?: boolean;
  }

  export interface CanvasToolContribution {
    readonly id: string;
    readonly label: string;
    readonly icon?: string;
    readonly shortcut?: string;
    readonly cursor: "crosshair" | "pointer" | "move";
    onPointerDown(ev: { x: number; y: number; snapped: { x: number; y: number }; shiftKey: boolean }): ToolStepResult;
    onPointerMove(ev: { x: number; y: number; snapped: { x: number; y: number }; shiftKey: boolean }): ToolStepResult;
    onPointerUp(ev: { x: number; y: number; snapped: { x: number; y: number } }): ToolStepResult;
    onKeyDown?(key: string): ToolStepResult;
    onCancel?(info: { interactionId: string; reason: string }): void | Promise<void>;
  }

  export interface DomainLintFinding {
    rule: string;
    severity: "error" | "warn" | "info";
    nodeId: string;
    message: string;
    scopeId?: string;
    unit?: string;
    scaleRatio?: number;
    autoFix?: {
      nodeId: string;
      property: string;
      currentValue: unknown;
      suggestedValue: unknown;
      reason: string;
    };
  }

  export interface DomainLintContribution {
    runLint(doc: unknown, unitSystem: UnitSystem, config?: Record<string, unknown>): Promise<{
      findings: DomainLintFinding[];
    }>;
  }

  export interface ExporterContribution {
    readonly id: string;
    readonly label: string;
    readonly ext: string;
    exportDocument(input: {
      document: unknown;
      resolvedVariables: Record<string, unknown>;
      unitSystem: UnitSystem;
      selectedNodeIds: string[];
      host?: BiubiuHostApi;
      config?: Record<string, unknown>;
      assets?: Record<string, string>;
    }): Promise<{ mimeType: string; content: string | Uint8Array; suggestedFileName: string }>;
  }

  export interface PluginMcpToolHandler {
    readonly name: string;
    execute(
      input: Record<string, unknown>,
      context: {
        locale?: string;
        document: unknown;
        resolvedVariables: Record<string, unknown>;
        unitSystem: UnitSystem;
        host?: BiubiuHostApi;
        config?: Record<string, unknown>;
      },
    ): Promise<{
      result: unknown;
      ops?: Array<Record<string, unknown>>;
      changes?: string[];
    }>;
  }

  export interface ViewportOrbitCameraDto {
    readonly yawDeg: number;
    readonly pitchDeg: number;
    readonly distance: number;
    readonly target: readonly [number, number, number];
    readonly fovDeg?: number;
    readonly projection?: "perspective" | "orthographic";
  }

  export interface ViewportCameraDto {
    readonly cx: number;
    readonly cy: number;
    readonly zoom: number;
    readonly rotationDeg?: number;
    readonly mode?: "2d" | "3d";
    readonly orbit?: ViewportOrbitCameraDto;
  }

  export interface PluginViewportFrameDto {
    readonly instanceId: string;
    readonly viewId: string;
    readonly generation: number;
    readonly sourceRevision: number;
    readonly viewEpoch: number;
    readonly frameSeq: number;
    readonly bounds: { readonly width: number; readonly height: number };
    readonly colorSpace: "srgb" | "display-p3";
    readonly format: "display-list-svg" | "rgba8-unpremul";
    readonly byteLength: number;
    readonly svgPayload?: string;
    readonly rgbaPixels?: Uint8Array;
  }

  export interface PluginViewportHitResult {
    readonly hit: boolean;
    readonly subObjectId?: string;
    readonly distancePx?: number;
    readonly cursor?: "default" | "crosshair" | "pointer" | "grab" | "move";
    readonly intent?: string;
    readonly domainIntent?: {
      readonly intent: string;
      readonly args?: Readonly<Record<string, unknown>>;
    };
  }

  export interface DomainViewportContribution {
    attach(
      view: {
        instanceId: string;
        viewId: string;
        bounds: { width: number; height: number };
        camera: ViewportCameraDto;
        unitConfig: UnitConfig;
        source?: {
          readonly nodeType: string;
          readonly props: Readonly<Record<string, unknown>>;
          readonly domainStateInline?: Readonly<Record<string, unknown>> | string;
          readonly sourceRevision?: number;
        };
      },
      ctx?: { host: BiubiuHostApi; unitSystem: UnitSystem },
    ): { ok: true; camera?: ViewportCameraDto } | Promise<{ ok: true; camera?: ViewportCameraDto }>;
    hitTest(
      req: {
        instanceId: string;
        viewId: string;
        localPoint: { x: number; y: number };
        camera: ViewportCameraDto;
        tolerancePx?: number;
      },
      ctx?: { host: BiubiuHostApi; unitSystem: UnitSystem },
    ): PluginViewportHitResult | Promise<PluginViewportHitResult>;
    present(
      req: {
        instanceId: string;
        viewId: string;
        readonly generation: number;
        viewEpoch: number;
        frameSeq: number;
        sourceRevision: number;
        bounds: { width: number; height: number };
        camera: ViewportCameraDto;
        visible: boolean;
      },
      ctx?: { host: BiubiuHostApi; unitSystem: UnitSystem },
    ): PluginViewportFrameDto | null | Promise<PluginViewportFrameDto | null>;
    detach(view: { instanceId: string; viewId: string }): void | Promise<void>;
  }

  export interface PluginRuntimeModule {
    readonly compilers?: ReadonlyArray<ParametricNodeCompiler<any, any>>;
    readonly snapProviders?: ReadonlyArray<SnapProvider>;
    readonly tools?: ReadonlyArray<CanvasToolContribution>;
    readonly lint?: DomainLintContribution;
    readonly mcpTools?: ReadonlyArray<PluginMcpToolHandler>;
    readonly exporters?: ReadonlyArray<ExporterContribution>;
    readonly viewport?: DomainViewportContribution;
  }

  export function defineBiubiuPlugin(mod: PluginRuntimeModule): PluginRuntimeModule;
  export function createUnitSystem(config?: Partial<UnitConfig>): UnitSystem;
  export function pluginNamespaceFromId(pluginId: string): string;
  export function pluginMcpToolName(pluginId: string, toolName: string): string;
}

declare module "@heybiubiu/cad-dsl" {
  export type CadDimensionTolerance = import("../../cad-dsl/dist/ast.js").CadDimensionTolerance;
  export type CadDocumentAst = import("../../cad-dsl/dist/ast.js").CadDocumentAst;
  export type SketchEntity2D = import("../../cad-dsl/dist/ast.js").SketchEntity2D;
  export type Point2DExpr = import("../../cad-dsl/dist/ast.js").Point2DExpr;
  export const stitchLineLoop: typeof import("../../cad-dsl/dist/geometry2d.js").stitchLineLoop;
  export const dimensionAxis: typeof import("../../cad-dsl/dist/geometry2d.js").dimensionAxis;
  export function tessellatePolyline(vertices: readonly {x: number; y: number; bulge?: number}[], closed: boolean): {x: number; y: number}[];
  export function resolveNumericParam(value: string | number, env: Readonly<Record<string, number>>): number;
  export function parseScaleRatio(value: string | number): number;
  export function parseCadDsl(source: string, docId?: string): {
    ok: boolean;
    document: Record<string, unknown>;
    errors: Array<{ line: number; message: string }>;
  };
  export function verifyCadDocument(
    rawDoc: unknown,
    options?: Record<string, unknown>,
  ): {
    passed: boolean;
    dagDiagnostics?: readonly import("../../cad-dsl/dist/dag.js").FeatureDagDiagnostic[];
    tier2Promotion: {
      required: boolean;
      tier: "tier1" | "tier2";
      operations: string[];
      featureIds: string[];
      reasons: Array<{ featureId: string; operation: string; message: string }>;
    };
    layer1: { passed: boolean; errors: number; warnings: number; issues: Array<{ code: string; severity: string; message: string; entityId?: string; featureId?: string; i18nKey?: string }> };
    layer2: { passed: boolean; errors: number; warnings: number; issues: Array<{ code: string; severity: string; message: string; entityId?: string; featureId?: string; i18nKey?: string }> };
    layer3: { passed: boolean; errors: number; warnings: number; issues: Array<{ code: string; severity: string; message: string; entityId?: string; featureId?: string; i18nKey?: string }> };
    issues: Array<{ code: string; layer: 1 | 2 | 3; severity: string; message: string; entityId?: string; featureId?: string; sheetId?: string; i18nKey?: string }>;
    healingActions: Array<Record<string, unknown>>;
    hotspotCrops: Array<{ id: string; reason: string; bboxMm: { x1: number; y1: number; x2: number; y2: number }; priority: number; itemCount: number }>;
    healedDocument: Record<string, unknown>;
    evaluatedVariables: Record<string, number | boolean | string>;
    featureOrder: string[];
  };
  export function detectTier2Promotion(input: unknown): {
    required: boolean;
    tier: "tier1" | "tier2";
    operations: string[];
    featureIds: string[];
    reasons: Array<{ featureId: string; operation: string; message: string }>;
  };
  export const sortFeatureTimeline: typeof import("../../cad-dsl/dist/dag.js").sortFeatureTimeline;
  export const createCadDocument: typeof import("../../cad-dsl/dist/ast.js").createCadDocument;
  export const evaluateVariables: typeof import("../../cad-dsl/dist/expression.js").evaluateVariables;
  export const isCadLengthUnit: typeof import("../../cad-dsl/dist/units.js").isCadLengthUnit;
  export const assertConstraintValues: typeof import("../../cad-dsl/dist/dsl-validation.js").assertConstraintValues;
  export const isValidDslIdent: typeof import("../../cad-dsl/dist/dsl-validation.js").isValidDslIdent;
  export const isValidVariableName: typeof import("../../cad-dsl/dist/dsl-validation.js").isValidVariableName;
  export const validDrawingSectionPlane: typeof import("../../cad-dsl/dist/ast.js").validDrawingSectionPlane;
  export const isValidViewIdent: typeof import("../../cad-dsl/dist/dsl-validation.js").isValidViewIdent;
  export const sameJsonValue: typeof import("../../cad-dsl/dist/dsl-validation.js").sameJsonValue;
  export const validFeatureIdentifiers: typeof import("../../cad-dsl/dist/dsl-validation.js").validFeatureIdentifiers;
  export const assertFeatureFlags: typeof import("../../cad-dsl/dist/verify-gate.js").assertFeatureFlags;
  export const normalizeDocumentToMm: typeof import("../../cad-dsl/dist/verify-gate.js").normalizeDocumentToMm;
  export const normalizeAndEvaluateDocument: typeof import("../../cad-dsl/dist/verify-gate.js").normalizeAndEvaluateDocument;
}

