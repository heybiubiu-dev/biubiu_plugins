// SPDX-License-Identifier: MIT
// Assign a pass to each projected triangle in the original painter order.
// Overlapping bounding boxes share a grid cell, hence always get increasing
// passes. Only disjoint triangles may be combined into one same-fill path.
// A barrier bounds work for triangles covering most of a zoomed viewport.
export function triangleBatches(width: number, height: number) {
  const side = 256;
  const depth = new Uint32Array(side * side);
  const passes: Map<string, string[]>[] = [];
  let barrier = 0;
  function index(x: number, size: number) {
    return Math.min(side - 1, Math.max(0, Math.floor((x * side) / size)));
  }
  function add(
    fill: string,
    points: string,
    ax: number,
    ay: number,
    bx: number,
    by: number,
    cx: number,
    cy: number,
  ) {
    // Include rounding to tenths and the antialias fringe, even across cell boundaries.
    const x0 = index(Math.min(ax, bx, cx) - 1.1, width),
      x1 = index(Math.max(ax, bx, cx) + 1.1, width);
    const y0 = index(Math.min(ay, by, cy) - 1.1, height),
      y1 = index(Math.max(ay, by, cy) + 1.1, height);
    let pass = barrier;
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 512) {
      pass = passes.length;
      barrier = pass + 1;
    } else {
      for (let y = y0; y <= y1; y++) {
        const offset = y * side;
        for (let x = x0; x <= x1; x++) pass = Math.max(pass, depth[offset + x]!);
      }
      for (let y = y0; y <= y1; y++) depth.fill(pass + 1, y * side + x0, y * side + x1 + 1);
    }
    const layer = (passes[pass] ??= new Map<string, string[]>());
    const paths = layer.get(fill) ?? [];
    paths.push("M" + points + "Z");
    layer.set(fill, paths);
  }
  function emit(output: string[]) {
    for (const layer of passes) {
      for (const [fill, paths] of layer) {
        for (let i = 0; i < paths.length; i += 256)
          output.push('<path fill="' + fill + '" d="' + paths.slice(i, i + 256).join("") + '"/>');
      }
    }
  }
  return { add, emit };
}
