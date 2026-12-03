export type JsonPatchOperation =
  | { op: "add"; path: string; value: unknown }
  | { op: "remove"; path: string }
  | { op: "replace"; path: string; value: unknown }
  | { op: "move"; from: string; path: string }
  | { op: "copy"; from: string; path: string }
  | { op: "test"; path: string; value: unknown };

export const VALID_DOC_NAME = /^[a-z0-9_-]+$/;

export function isForbiddenKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertNoForbiddenKeys(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenKeys(item);
    return;
  }
  if (!isRecord(value)) return;
  for (const key of Object.keys(value)) {
    if (isForbiddenKey(key)) {
      throw new Error(`Forbidden property key "${key}"`);
    }
    assertNoForbiddenKeys(value[key]);
  }
}

export function encodePointerSegment(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

export function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

export function parsePointer(path: string): string[] {
  if (path === "") return [];
  if (!path.startsWith("/")) {
    throw new Error(`Invalid JSON Pointer "${path}": must start with "/"`);
  }
  const segments = path.slice(1).split("/").map(decodePointerSegment);
  for (const segment of segments) {
    if (isForbiddenKey(segment)) {
      throw new Error(`Forbidden pointer segment "${segment}" in "${path}"`);
    }
  }
  return segments;
}

export function parseArrayIndex(
  segment: string,
  length: number,
  allowEnd: boolean,
): number {
  if (segment === "-" && allowEnd) return length;
  if (!/^(0|[1-9]\d*)$/.test(segment)) {
    throw new Error(`Invalid array index "${segment}"`);
  }
  const index = Number(segment);
  const max = allowEnd ? length : length - 1;
  if (index < 0 || index > max) {
    throw new Error(`Array index ${index} out of bounds`);
  }
  return index;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
    );
  }
  return false;
}

function resolveParent(
  root: unknown,
  segments: string[],
): { parent: Record<string, unknown> | unknown[]; key: string } {
  if (segments.length === 0) {
    throw new Error("Cannot resolve parent of root pointer");
  }

  let current: unknown = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]!;
    if (Array.isArray(current)) {
      const idx = parseArrayIndex(segment, current.length, false);
      current = current[idx];
    } else if (isRecord(current) && Object.hasOwn(current, segment)) {
      current = current[segment];
    } else {
      throw new Error(`Path segment "${segment}" does not exist`);
    }
  }

  if (!Array.isArray(current) && !isRecord(current)) {
    throw new Error("Target parent is not an object or array");
  }

  return { parent: current, key: segments[segments.length - 1]! };
}

function getAtPointer(root: unknown, path: string): unknown {
  const segments = parsePointer(path);
  let current: unknown = root;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const idx = parseArrayIndex(segment, current.length, false);
      current = current[idx];
    } else if (isRecord(current) && Object.hasOwn(current, segment)) {
      current = current[segment];
    } else {
      throw new Error(`Path "${path}" does not exist`);
    }
  }
  return current;
}

function applyOperation(doc: unknown, operation: JsonPatchOperation): unknown {
  const segments = parsePointer(operation.path);

  switch (operation.op) {
    case "add": {
      assertNoForbiddenKeys(operation.value);
      const value = structuredClone(operation.value);
      if (segments.length === 0) return value;
      const { parent, key } = resolveParent(doc, segments);
      if (Array.isArray(parent)) {
        const idx = parseArrayIndex(key, parent.length, true);
        parent.splice(idx, 0, value);
      } else {
        parent[key] = value;
      }
      return doc;
    }

    case "remove": {
      if (segments.length === 0) {
        throw new Error("Cannot remove root document");
      }
      const { parent, key } = resolveParent(doc, segments);
      if (Array.isArray(parent)) {
        const idx = parseArrayIndex(key, parent.length, false);
        parent.splice(idx, 1);
      } else {
        if (!Object.hasOwn(parent, key)) {
          throw new Error(`Path "${operation.path}" does not exist`);
        }
        delete parent[key];
      }
      return doc;
    }

    case "replace": {
      assertNoForbiddenKeys(operation.value);
      const value = structuredClone(operation.value);
      if (segments.length === 0) return value;
      const { parent, key } = resolveParent(doc, segments);
      if (Array.isArray(parent)) {
        const idx = parseArrayIndex(key, parent.length, false);
        parent[idx] = value;
      } else {
        if (!Object.hasOwn(parent, key)) {
          throw new Error(`Path "${operation.path}" does not exist`);
        }
        parent[key] = value;
      }
      return doc;
    }

    case "move": {
      const value = getAtPointer(doc, operation.from);
      const afterRemove = applyOperation(doc, {
        op: "remove",
        path: operation.from,
      });
      return applyOperation(afterRemove, {
        op: "add",
        path: operation.path,
        value,
      });
    }

    case "copy": {
      const value = getAtPointer(doc, operation.from);
      return applyOperation(doc, {
        op: "add",
        path: operation.path,
        value,
      });
    }

    case "test": {
      const actual = getAtPointer(doc, operation.path);
      if (!deepEqual(actual, operation.value)) {
        throw new Error(`Test operation failed at path "${operation.path}"`);
      }
      return doc;
    }
  }
}

export function isJsonPatch(value: unknown): value is JsonPatchOperation[] {
  if (!Array.isArray(value)) return false;
  return value.every((item) => {
    if (
      !isRecord(item) ||
      typeof item.op !== "string" ||
      typeof item.path !== "string"
    ) {
      return false;
    }
    switch (item.op) {
      case "add":
      case "replace":
      case "test":
        return Object.hasOwn(item, "value");
      case "remove":
        return true;
      case "move":
      case "copy":
        return typeof item.from === "string";
      default:
        return false;
    }
  });
}

export function applyPatch<T>(document: T, patch: JsonPatchOperation[]): T {
  let result: unknown = structuredClone(document);
  for (const operation of patch) {
    result = applyOperation(result, operation);
  }
  return result as T;
}

export function diffJson(
  prev: unknown,
  next: unknown,
  basePath = "",
): JsonPatchOperation[] {
  if (deepEqual(prev, next)) return [];

  if (isRecord(prev) && isRecord(next)) {
    const ops: JsonPatchOperation[] = [];
    for (const key of Object.keys(prev)) {
      if (!Object.hasOwn(next, key)) {
        ops.push({
          op: "remove",
          path: `${basePath}/${encodePointerSegment(key)}`,
        });
      }
    }
    for (const key of Object.keys(next)) {
      const path = `${basePath}/${encodePointerSegment(key)}`;
      if (!Object.hasOwn(prev, key)) {
        ops.push({ op: "add", path, value: structuredClone(next[key]) });
      } else {
        ops.push(...diffJson(prev[key], next[key], path));
      }
    }
    return ops;
  }

  if (Array.isArray(prev) && Array.isArray(next)) {
    const ops: JsonPatchOperation[] = [];
    const common = Math.min(prev.length, next.length);
    for (let i = 0; i < common; i++) {
      ops.push(...diffJson(prev[i], next[i], `${basePath}/${i}`));
    }
    for (let i = common; i < next.length; i++) {
      ops.push({
        op: "add",
        path: `${basePath}/-`,
        value: structuredClone(next[i]),
      });
    }
    for (let i = prev.length - 1; i >= next.length; i--) {
      ops.push({ op: "remove", path: `${basePath}/${i}` });
    }
    return ops;
  }

  return [{ op: "replace", path: basePath, value: structuredClone(next) }];
}

export interface ParsedDocTarget { name: string; params: URLSearchParams; canonical: string; hasQuery: boolean; }

export function parseDocTarget(target: string): ParsedDocTarget {
  const qIdx = target.indexOf("?");
  if (qIdx === -1) return { name: target, params: new URLSearchParams(), canonical: target, hasQuery: false };
  const name = target.slice(0, qIdx);
  const rawParams = new URLSearchParams(target.slice(qIdx + 1));
  const sorted = new URLSearchParams([...rawParams.entries()].sort(([a], [b]) => a.localeCompare(b)));
  const qs = sorted.toString();
  return { name, params: sorted, canonical: qs ? `${name}?${qs}` : name, hasQuery: qs.length > 0 };
}
