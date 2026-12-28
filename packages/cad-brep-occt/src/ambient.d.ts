declare module "occt-import-js" {
  export interface OcctImportParams {
    linearUnit?: "millimeter" | "centimeter" | "meter" | "inch" | "foot";
    linearDeflectionType?: "bounding_box_ratio" | "absolute_value";
    linearDeflection?: number;
    angularDeflection?: number;
  }

  export interface OcctImportMesh {
    name?: string;
    color?: [number, number, number];
    attributes: {
      position: { array: number[] | Float32Array };
      normal?: { array: number[] | Float32Array };
    };
    index?: { array: number[] | Uint32Array };
  }

  export interface OcctImportResult {
    success: boolean;
    meshes: OcctImportMesh[];
  }

  export interface OcctImportInstance {
    ReadStepFile(buffer: Uint8Array, params: OcctImportParams | null): OcctImportResult;
    ReadIgesFile(buffer: Uint8Array, params: OcctImportParams | null): OcctImportResult;
    ReadBrepFile(buffer: Uint8Array, params: OcctImportParams | null): OcctImportResult;
  }

  export default function initOcctImportJs(
    options?: Record<string, unknown>,
  ): Promise<OcctImportInstance>;
}
