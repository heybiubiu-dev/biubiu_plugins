// SPDX-License-Identifier: MIT
// BiubiuDocument.children mirrors the active page, and becomes a distinct
// object after archive/IPC serialization. It is not an extra drawing.
export function authoredRoots(document: unknown): unknown[][] {
  if (!document || typeof document !== "object") return [];
  const root = document as { pages?: { children?: unknown[] }[]; children?: unknown[] };
  if (Array.isArray(root.pages) && root.pages.length > 0) {
    return root.pages.map(page => page?.children).filter(Array.isArray);
  }
  return Array.isArray(root.children) ? [root.children] : [];
}
