// SPDX-License-Identifier: MIT
import type { RustSolidMesh } from "./wasm-bridge.js";

// Check the delivered binary, not a tolerance deduced from the scene scale.
// Per-part local origins avoid cancellation for remote placements.
export function binaryVolumeError(parts: RustSolidMesh[], bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(80, true);
  if (bytes.length !== 84 + 50 * count) return Infinity;
  let face = 0,
    source = 0,
    encoded = 0;
  type Vec = [number, number, number];
  const local = ([x, y, z]: Vec, [a, b, c]: Vec): Vec => [x - a, y - b, z - c];
  function measure([x, y, z]: Vec, [a, b, c]: Vec, [u, v, w]: Vec) {
    return (x * (b * w - c * v) + y * (c * u - a * w) + z * (a * v - b * u)) / 6;
  }
  function read(i: number): Vec {
    const offset = 84 + 50 * face + 12 + 12 * i;
    return [view.getFloat32(offset, true), view.getFloat32(offset + 4, true), view.getFloat32(offset + 8, true)];
  }
  for (const part of parts) {
    const ref = part.positions[part.indices[0]![0]]!,
      out = read(0);
    for (const [a, b, c] of part.indices) {
      source += measure(
        local(part.positions[a]!, ref),
        local(part.positions[b]!, ref),
        local(part.positions[c]!, ref),
      );
      encoded += measure(local(read(0), out), local(read(1), out), local(read(2), out));
      face++;
    }
  }
  return face === count ? Math.abs(encoded - source) : Infinity;
}
