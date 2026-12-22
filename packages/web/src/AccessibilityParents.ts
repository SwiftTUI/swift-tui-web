import type { HostWireAccessibilityNode } from "./HostWireTransport.ts";

/**
 * Wire IDs can repeat. Resolve to the nearest preceding visible occurrence,
 * or the first visible one for a forward reference. An absent parent mounts
 * at the root and cannot alias a generated presentation key.
 */
export function accessibilityParentIndices(
  nodes: readonly HostWireAccessibilityNode[],
): (number | undefined)[] {
  const positions = new Map<string, number>();
  for (const [index, node] of nodes.entries()) {
    if (!node.hidden && !positions.has(node.id)) positions.set(node.id, index);
  }
  return nodes.map((node, i) => {
    if (node.hidden) return undefined;
    const parent =
      node.parentId === undefined ? undefined : positions.get(node.parentId);
    positions.set(node.id, i);
    return parent;
  });
}

/** Each occurrence has at most one parent. Mark each path with its start
 * index so a deep tree takes linear time and no recursion. */
export function hasCyclicAccessibilityParents(
  nodes: readonly HostWireAccessibilityNode[],
): boolean {
  if (!nodes.some((node) => node.parentId !== undefined)) return false;
  const parents = accessibilityParentIndices(nodes);
  const visited = new Uint32Array(nodes.length);
  for (let start = 0; start < nodes.length; start++) {
    let current: number | undefined = start;
    while (current !== undefined && !visited[current]) {
      visited[current] = start + 1;
      current = parents[current];
    }
    if (current !== undefined && visited[current] === start + 1) return true;
  }
  return false;
}
