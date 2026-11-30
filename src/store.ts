import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  applyPatch,
  diffJson,
  type JsonPatchOperation,
} from "./json-patch.ts";

const VALID_DOC_NAME = /^[a-z0-9_-]+$/i;

export interface DocumentInfo {
  name: string;
  kind: "document" | "view";
  readOnly: boolean;
  deps?: string[];
}

export interface ViewDefinition {
  name: string;
  deps: string[];
  compute: (docs: Record<string, unknown>) => unknown;
}

export type ChangeListener = (
  doc: string,
  patch: JsonPatchOperation[],
  value: unknown,
  rev: number,
) => void;

export class JsonDocumentStore {
  private readonly dataDir: string;
  private readonly cache = new Map<string, unknown>();
  private readonly viewCache = new Map<string, unknown>();
  private readonly revisions = new Map<string, number>();
  private readonly views = new Map<string, ViewDefinition>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<ChangeListener>();

  constructor(dataDir: string, views: ViewDefinition[] = []) {
    this.dataDir = dataDir;
    for (const view of views) {
      this.defineView(view);
    }
  }

  private assertValidName(name: string): void {
    if (!VALID_DOC_NAME.test(name)) {
      throw new Error(`Invalid document name "${name}"`);
    }
  }

  private getFilePath(name: string): string {
    this.assertValidName(name);
    return join(this.dataDir, `${name}.json`);
  }

  private ensureRevision(name: string): number {
    const existing = this.revisions.get(name);
    if (existing !== undefined) return existing;
    this.revisions.set(name, 1);
    return 1;
  }

  private bumpRevision(name: string): number {
    const next = (this.revisions.get(name) ?? 1) + 1;
    this.revisions.set(name, next);
    return next;
  }

  getRevision(name: string): number {
    return this.revisions.get(name) ?? 0;
  }

  subscribe(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(
    doc: string,
    patch: JsonPatchOperation[],
    value: unknown,
    rev: number,
  ): void {
    for (const listener of this.listeners) {
      listener(doc, patch, value, rev);
    }
  }

  defineView(view: ViewDefinition): void {
    this.assertValidName(view.name);
    if (this.views.has(view.name)) {
      throw new Error(`View "${view.name}" is already defined`);
    }
    for (const dep of view.deps) {
      this.assertValidName(dep);
      if (dep === view.name) {
        throw new Error(`Circular view dependency on "${view.name}"`);
      }
    }

    const visitsTarget = (current: string, seen: Set<string>): boolean => {
      if (current === view.name) return true;
      if (seen.has(current)) return false;
      seen.add(current);
      const def = this.views.get(current);
      if (!def) return false;
      return def.deps.some((next) => visitsTarget(next, seen));
    };

    for (const dep of view.deps) {
      if (visitsTarget(dep, new Set())) {
        throw new Error(`Circular view dependency involving "${view.name}"`);
      }
    }

    this.views.set(view.name, {
      name: view.name,
      deps: [...view.deps],
      compute: view.compute,
    });
  }

  isView(name: string): boolean {
    return this.views.has(name);
  }

  private async listFiles(): Promise<string[]> {
    const entries = await readdir(this.dataDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name.slice(0, -5))
      .filter((name) => VALID_DOC_NAME.test(name))
      .sort();
  }

  async list(): Promise<string[]> {
    const files = await this.listFiles();
    return [...new Set([...files, ...this.views.keys()])].sort();
  }

  async listInfo(): Promise<DocumentInfo[]> {
    const files = new Set(await this.listFiles());
    const all = [...new Set([...files, ...this.views.keys()])].sort();
    return all.map((name) => {
      const view = this.views.get(name);
      if (view) {
        return {
          name,
          kind: "view",
          readOnly: true,
          deps: [...view.deps],
        };
      }
      return { name, kind: "document", readOnly: false };
    });
  }

  async getAll(): Promise<Record<string, unknown>> {
    const names = await this.list();
    const entries = await Promise.all(
      names.map(async (name) => {
        try {
          return [name, await this.get(name)] as const;
        } catch {
          return null;
        }
      }),
    );
    return Object.fromEntries(
      entries.filter((entry): entry is readonly [string, unknown] => entry !== null),
    );
  }

  private async computeView(name: string): Promise<unknown> {
    const view = this.views.get(name)!;
    const depEntries = await Promise.all(
      view.deps.map(async (dep) => [dep, await this.get(dep)] as const),
    );
    const computed = structuredClone(view.compute(Object.fromEntries(depEntries)));
    this.viewCache.set(name, structuredClone(computed));
    this.ensureRevision(name);
    return computed;
  }

  async get<T = unknown>(name: string): Promise<T> {
    this.assertValidName(name);
    if (this.views.has(name)) {
      if (this.viewCache.has(name)) {
        return structuredClone(this.viewCache.get(name)) as T;
      }
      return (await this.computeView(name)) as T;
    }

    if (this.cache.has(name)) {
      return structuredClone(this.cache.get(name)) as T;
    }

    const filePath = this.getFilePath(name);
    const file = Bun.file(filePath);
    if (!(await file.exists())) {
      throw new Error(`Document "${name}" not found`);
    }

    const data = (await file.json()) as T;
    this.cache.set(name, structuredClone(data));
    this.ensureRevision(name);
    return data;
  }

  private dependentViewsInOrder(changedDoc: string): string[] {
    const affected = new Set<string>();
    const collect = (source: string) => {
      for (const view of this.views.values()) {
        if (view.deps.includes(source) && !affected.has(view.name)) {
          affected.add(view.name);
          collect(view.name);
        }
      }
    };
    collect(changedDoc);

    const ordered: string[] = [];
    const visited = new Set<string>();
    const visit = (name: string) => {
      if (visited.has(name) || !affected.has(name)) return;
      visited.add(name);
      const def = this.views.get(name);
      if (def) {
        for (const dep of def.deps) {
          visit(dep);
        }
      }
      ordered.push(name);
    };
    for (const name of affected) {
      visit(name);
    }
    return ordered;
  }

  private async recomputeDependents(changedDoc: string): Promise<void> {
    const ordered = this.dependentViewsInOrder(changedDoc);
    for (const viewName of ordered) {
      const hadPrev = this.viewCache.has(viewName);
      const prev = this.viewCache.get(viewName);
      let next: unknown;
      try {
        next = await this.computeView(viewName);
      } catch {
        continue;
      }
      const patch: JsonPatchOperation[] = hadPrev
        ? diffJson(prev, next)
        : [{ op: "replace", path: "", value: structuredClone(next) }];
      if (patch.length > 0) {
        const rev = this.bumpRevision(viewName);
        this.emit(viewName, patch, next, rev);
      }
    }
  }

  async create<T = unknown>(name: string, data: T): Promise<T> {
    this.assertValidName(name);
    if (this.views.has(name)) {
      throw new Error(`Document "${name}" is a read-only derived view`);
    }
    const filePath = this.getFilePath(name);
    if (await Bun.file(filePath).exists()) {
      throw new Error(`Document "${name}" already exists`);
    }
    const copy = structuredClone(data);
    await Bun.write(filePath, `${JSON.stringify(copy, null, 2)}\n`);
    this.cache.set(name, structuredClone(copy));
    this.ensureRevision(name);
    await this.recomputeDependents(name);
    return copy;
  }

  async patch<T = unknown>(
    name: string,
    operations: JsonPatchOperation[],
  ): Promise<T> {
    this.assertValidName(name);
    if (this.views.has(name)) {
      throw new Error(`Document "${name}" is a read-only derived view`);
    }

    const previous = this.queues.get(name) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        for (const viewName of this.dependentViewsInOrder(name)) {
          if (!this.viewCache.has(viewName)) {
            try {
              await this.computeView(viewName);
            } catch {
              // Ignore if another dependency does not exist yet
            }
          }
        }

        const current = await this.get<T>(name);
        const updated = applyPatch(current, operations);
        const filePath = this.getFilePath(name);
        await Bun.write(filePath, `${JSON.stringify(updated, null, 2)}\n`);
        this.cache.set(name, structuredClone(updated));
        const rev = this.bumpRevision(name);
        this.emit(name, operations, updated, rev);
        await this.recomputeDependents(name);
        return updated;
      });

    this.queues.set(name, next);
    return next;
  }
}
