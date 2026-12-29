import type {
  BrepManifoldInteropMesh,
  BrepMeshResult,
  Vec3,
} from "./types.js";

export interface MeshGeometryMetrics {
  volumeMm3: number;
  surfaceAreaMm2: number;
  centroidMm: Vec3;
  bboxMinMm: Vec3;
  bboxMaxMm: Vec3;
  isWatertight: boolean;
}

/**
 * Checks topological watertightness by welding vertices at a geometric tolerance
 * (necessary because CAD face tessellators emit split vertices along sharp seams)
 * and verifying every undirected edge is shared by exactly 2 oppositely oriented triangles.
 */
export function checkMeshWatertight(mesh: Pick<BrepMeshResult, "positions" | "indices">, weldScale = 1e4): boolean {
  const { positions, indices } = mesh;
  if (indices.length === 0 || indices.length % 3 !== 0) {
    return false;
  }

  const keyToWelded = new Map<string, number>();
  const vertCount = Math.floor(positions.length / 3);
  const welded = new Int32Array(vertCount);
  let nextId = 0;

  for (let i = 0; i < vertCount; i += 1) {
    const x = positions[i * 3] as number;
    const y = positions[i * 3 + 1] as number;
    const z = positions[i * 3 + 2] as number;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return false;
    }
    const kx = Math.round(x * weldScale);
    const ky = Math.round(y * weldScale);
    const kz = Math.round(z * weldScale);
    const key = `${kx},${ky},${kz}`;
    let id = keyToWelded.get(key);
    if (id === undefined) {
      id = nextId;
      nextId += 1;
      keyToWelded.set(key, id);
    }
    welded[i] = id;
  }

  const directedCounts = new Map<string, number>();
  let nonDegenerateTris = 0;

  for (let i = 0; i < indices.length; i += 3) {
    const rawA = indices[i] as number;
    const rawB = indices[i + 1] as number;
    const rawC = indices[i + 2] as number;
    const a = welded[rawA];
    const b = welded[rawB];
    const c = welded[rawC];
    if (a === undefined || b === undefined || c === undefined) {
      return false;
    }
    if (a === b || b === c || c === a) {
      continue;
    }
    nonDegenerateTris += 1;
    const edges: [number, number][] = [
      [a, b],
      [b, c],
      [c, a],
    ];
    for (const [u, v] of edges) {
      const k = `${u}:${v}`;
      directedCounts.set(k, (directedCounts.get(k) ?? 0) + 1);
    }
  }

  if (nonDegenerateTris === 0) {
    return false;
  }

  for (const [k, count] of directedCounts.entries()) {
    if (count !== 1) {
      return false;
    }
    const sep = k.indexOf(":");
    const u = k.slice(0, sep);
    const v = k.slice(sep + 1);
    if (directedCounts.get(`${v}:${u}`) !== 1) {
      return false;
    }
  }

  return true;
}

/**
 * Computes exact signed volume, surface area, centroid, and axis-aligned bounding box
 * directly from a closed triangle mesh using divergence-theorem tetrahedra.
 */
export function computeTriangleMeshMetrics(mesh: Pick<BrepMeshResult, "positions" | "indices">): MeshGeometryMetrics {
  const { positions, indices } = mesh;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  const vertCount = Math.floor(positions.length / 3);
  for (let i = 0; i < vertCount; i += 1) {
    const x = positions[i * 3] as number;
    const y = positions[i * 3 + 1] as number;
    const z = positions[i * 3 + 2] as number;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  if (vertCount === 0 || indices.length < 3) {
    return {
      volumeMm3: 0,
      surfaceAreaMm2: 0,
      centroidMm: [0, 0, 0],
      bboxMinMm: [0, 0, 0],
      bboxMaxMm: [0, 0, 0],
      isWatertight: false,
    };
  }

  let signedVol6 = 0;
  let area2 = 0;
  let cxSum = 0;
  let cySum = 0;
  let czSum = 0;

  for (let i = 0; i < indices.length; i += 3) {
    const ia = (indices[i] as number) * 3;
    const ib = (indices[i + 1] as number) * 3;
    const ic = (indices[i + 2] as number) * 3;

    const ax = positions[ia] as number;
    const ay = positions[ia + 1] as number;
    const az = positions[ia + 2] as number;
    const bx = positions[ib] as number;
    const by = positions[ib + 1] as number;
    const bz = positions[ib + 2] as number;
    const cx = positions[ic] as number;
    const cy = positions[ic + 1] as number;
    const cz = positions[ic + 2] as number;

    const crossX = by * cz - bz * cy;
    const crossY = bz * cx - bx * cz;
    const crossZ = bx * cy - by * cx;
    const tetVol6 = ax * crossX + ay * crossY + az * crossZ;
    signedVol6 += tetVol6;

    cxSum += tetVol6 * (ax + bx + cx);
    cySum += tetVol6 * (ay + by + cy);
    czSum += tetVol6 * (az + bz + cz);

    const e1x = bx - ax;
    const e1y = by - ay;
    const e1z = bz - az;
    const e2x = cx - ax;
    const e2y = cy - ay;
    const e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    area2 += Math.hypot(nx, ny, nz);
  }

  const volumeMm3 = Math.abs(signedVol6 / 6);
  const surfaceAreaMm2 = area2 * 0.5;
  const centroidMm: Vec3 =
    Math.abs(signedVol6) > 1e-12
      ? [cxSum / (4 * signedVol6), cySum / (4 * signedVol6), czSum / (4 * signedVol6)]
      : [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5];

  return {
    volumeMm3,
    surfaceAreaMm2,
    centroidMm,
    bboxMinMm: [minX, minY, minZ],
    bboxMaxMm: [maxX, maxY, maxZ],
    isWatertight: checkMeshWatertight(mesh),
  };
}

/**
 * Converts a BrepMeshResult to manifold-3d's interleaved Mesh layout (`{ numProp: 3, vertProperties, triVerts }`),
 * welding split seam vertices so manifold-3d receives a closed topological manifold.
 */
export function toManifoldMesh(mesh: Pick<BrepMeshResult, "positions" | "indices">, weldScale = 1e4): BrepManifoldInteropMesh {
  const { positions, indices } = mesh;
  const keyToNew = new Map<string, number>();
  const vertCount = Math.floor(positions.length / 3);
  const remap = new Uint32Array(vertCount);
  const uniqueCoords: number[] = [];

  for (let i = 0; i < vertCount; i += 1) {
    const x = positions[i * 3] as number;
    const y = positions[i * 3 + 1] as number;
    const z = positions[i * 3 + 2] as number;
    const key = `${Math.round(x * weldScale)},${Math.round(y * weldScale)},${Math.round(z * weldScale)}`;
    let next = keyToNew.get(key);
    if (next === undefined) {
      next = uniqueCoords.length / 3;
      keyToNew.set(key, next);
      uniqueCoords.push(x, y, z);
    }
    remap[i] = next;
  }

  const triVertsList: number[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const a = remap[indices[i] as number] as number;
    const b = remap[indices[i + 1] as number] as number;
    const c = remap[indices[i + 2] as number] as number;
    if (a !== b && b !== c && c !== a) {
      triVertsList.push(a, b, c);
    }
  }

  return {
    numProp: 3,
    vertProperties: new Float32Array(uniqueCoords),
    triVerts: new Uint32Array(triVertsList),
  };
}

/** Converts a manifold-3d mesh back to a BrepMeshResult with computed flat face normals. */
export function fromManifoldMesh(manifoldMesh: {
  numProp: number;
  vertProperties: Float32Array;
  triVerts: Uint32Array;
}): BrepMeshResult {
  const stride = manifoldMesh.numProp;
  if (stride < 3) {
    throw new Error(`manifold mesh numProp must be >= 3, got ${stride}`);
  }
  const triCount = Math.floor(manifoldMesh.triVerts.length / 3);
  const positions = new Float32Array(triCount * 9);
  const normals = new Float32Array(triCount * 9);
  const indices = new Uint32Array(triCount * 3);

  for (let t = 0; t < triCount; t += 1) {
    const ia = (manifoldMesh.triVerts[t * 3] as number) * stride;
    const ib = (manifoldMesh.triVerts[t * 3 + 1] as number) * stride;
    const ic = (manifoldMesh.triVerts[t * 3 + 2] as number) * stride;

    const ax = manifoldMesh.vertProperties[ia] as number;
    const ay = manifoldMesh.vertProperties[ia + 1] as number;
    const az = manifoldMesh.vertProperties[ia + 2] as number;
    const bx = manifoldMesh.vertProperties[ib] as number;
    const by = manifoldMesh.vertProperties[ib + 1] as number;
    const bz = manifoldMesh.vertProperties[ib + 2] as number;
    const cx = manifoldMesh.vertProperties[ic] as number;
    const cy = manifoldMesh.vertProperties[ic + 1] as number;
    const cz = manifoldMesh.vertProperties[ic + 2] as number;

    const e1x = bx - ax;
    const e1y = by - ay;
    const e1z = bz - az;
    const e2x = cx - ax;
    const e2y = cy - ay;
    const e2z = cz - az;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;

    const base = t * 9;
    positions[base] = ax;
    positions[base + 1] = ay;
    positions[base + 2] = az;
    positions[base + 3] = bx;
    positions[base + 4] = by;
    positions[base + 5] = bz;
    positions[base + 6] = cx;
    positions[base + 7] = cy;
    positions[base + 8] = cz;

    normals[base] = nx;
    normals[base + 1] = ny;
    normals[base + 2] = nz;
    normals[base + 3] = nx;
    normals[base + 4] = ny;
    normals[base + 5] = nz;
    normals[base + 6] = nx;
    normals[base + 7] = ny;
    normals[base + 8] = nz;

    const idxBase = t * 3;
    indices[idxBase] = idxBase;
    indices[idxBase + 1] = idxBase + 1;
    indices[idxBase + 2] = idxBase + 2;
  }

  return {
    positions,
    normals,
    indices,
    vertexCount: triCount * 3,
    triangleCount: triCount,
    faceGroups: triCount > 0 ? [{ faceId: 0, startIndex: 0, indexCount: triCount * 3 }] : [],
  };
}
