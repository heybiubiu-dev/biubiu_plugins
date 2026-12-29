// SPDX-License-Identifier: MIT
export const rect = (n) => ({
  ast: {
    schemaVersion: 1,
    id: "part",
    unit: "mm",
    variables: {},
    layers: [],
    sheets: [{ id: "sheet1", size: "A3", orientation: "landscape", scale: 0.05, views: [] }],
    features: [],
    sketches: [
      {
        id: "s",
        plane: "XY",
        constraints: [],
        entities: Array.from({ length: n }, (_, i) => ({
          kind: "rect",
          id: "r" + i,
          origin: { x: 20 + 8 * (i % 20), y: 20 + 8 * Math.floor(i / 20) },
          width: 5,
          height: 5,
        })),
      },
    ],
  },
});
