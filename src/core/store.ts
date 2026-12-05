import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { AccessRule } from "./access.ts";
import type { Actor } from "./auth.ts";
import { assertLowercaseJsonFiles, sweepOrphanTmpFiles, writeBatchAtomic, writeFileAtomic } from "./fs-atomic.ts";
import { applyPatch, assertNoForbiddenKeys, diffJson, parseDocTarget, VALID_DOC_NAME, type JsonPatchOperation, type ParsedDocTarget } from "./json-patch.ts";
export { parseDocTarget, type ParsedDocTarget };

export interface DocumentInfo {
  name: string;
  kind: "document" | "view";
  readOnly: boolean;
  parameterized?: boolean;
  queryParams?: string[];
  viewerScoped?: boolean;
  deps?: string[];
}

export interface ViewContext {
  actor?: Actor | null;
  roles?: ReadonlySet<string>;
  authEnabled?: boolean;
  /** Optional per-viewer dependency projector used when `ViewDefinition.projectInputs` is true. */
  projectDep?: (depName: string, raw: unknown) => Promise<unknown> | unknown;
}

export interface ViewDefinition {
  name: string;
  deps: string[];
  parameterized?: boolean;
  queryParams?: string[];
  viewerScoped?: boolean;
  /** When true (implies `viewerScoped: true`), each doc in `deps` is passed through `projectDocumentForActor` before `compute()` runs. */
  projectInputs?: boolean;
  read?: AccessRule;
  capability?: boolean;
  compute: (docs: Record<string, unknown>, params: URLSearchParams, ctx?: ViewContext) => unknown;
}

export interface TransactionContext {
  get<T = unknown>(name: string): Promise<T>;
  set(name: string, value: unknown): void;
}

export type DocumentValidator = (data: unknown) => void;
export type ChangeListener = (doc: string, patch: JsonPatchOperation[], value: unknown, rev: number) => void;

export class JsonDocumentStore {
  private readonly dataDir: string;
  private readonly cache = new Map<string, unknown>();
  private readonly viewCache = new Map<string, unknown>();
  private readonly revisions = new Map<string, number>();
  private readonly views = new Map<string, ViewDefinition>();
  private readonly validators = new Map<string, DocumentValidator>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<ChangeListener>();

  constructor(dataDir: string, views: ViewDefinition[] = [], validators: Record<string, DocumentValidator> = {}) {
    this.dataDir = dataDir;
    assertLowercaseJsonFiles(dataDir);
    sweepOrphanTmpFiles(dataDir);
    for (const view of views) this.defineView(view);
    for (const [name, validator] of Object.entries(validators)) this.defineValidator(name, validator);
  }

  private assertValidName(name: string): void {
    if (!VALID_DOC_NAME.test(name)) throw new Error(`Invalid document name "${name}"`);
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

  getRevision(target: string): number { return this.revisions.get(parseDocTarget(target).name) ?? 0; }
  getViewDefinition(target: string): ViewDefinition | undefined { return this.views.get(parseDocTarget(target).name); }
  isView(target: string): boolean { return this.views.has(parseDocTarget(target).name); }
  isParameterizedView(target: string): boolean { return Boolean(this.getViewDefinition(target)?.parameterized); }
  isViewerScopedView(target: string, seen = new Set<string>()): boolean {
    const name = parseDocTarget(target).name;
    if (seen.has(name)) return false;
    seen.add(name);
    const def = this.views.get(name);
    return Boolean(def && (def.viewerScoped || def.projectInputs || def.deps.some((d) => this.isViewerScopedView(d, seen))));
  }

  subscribe(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(doc: string, patch: JsonPatchOperation[], value: unknown, rev: number): void {
    for (const listener of this.listeners) listener(doc, patch, value, rev);
  }

  defineValidator(name: string, validator: DocumentValidator): void {
    this.assertValidName(name);
    this.validators.set(name, validator);
  }

  defineView(view: ViewDefinition): void {
    this.assertValidName(view.name);
    if (this.views.has(view.name)) throw new Error(`View "${view.name}" is already defined`);
    for (const dep of view.deps) {
      this.assertValidName(dep);
      if (dep === view.name) throw new Error(`Circular view dependency on "${view.name}"`);
    }
    const visitsTarget = (current: string, seen: Set<string>): boolean => {
      if (current === view.name) return true;
      if (seen.has(current)) return false;
      seen.add(current);
      const def = this.views.get(current);
      return def ? def.deps.some((next) => visitsTarget(next, seen)) : false;
    };
    for (const dep of view.deps) {
      if (visitsTarget(dep, new Set())) throw new Error(`Circular view dependency involving "${view.name}"`);
    }
    this.views.set(view.name, { ...view, deps: [...view.deps] });
  }

  async refreshView(name: string): Promise<void> {
    const def = this.views.get(name);
    if (!def) return;
    if (def.parameterized || this.isViewerScopedView(def.name)) {
      this.emit(name, [], null, this.bumpRevision(name));
      return;
    }
    const hadPrev = this.viewCache.has(name);
    const prev = this.viewCache.get(name);
    const next = await this.computeView(name, new URLSearchParams(), true);
    const patch: JsonPatchOperation[] = hadPrev
      ? diffJson(prev, next)
      : [{ op: "replace", path: "", value: structuredClone(next) }];
    if (patch.length > 0) this.emit(name, patch, next, this.bumpRevision(name));
  }

  private async listFiles(): Promise<string[]> {
    const entries = await readdir(this.dataDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && e.name.endsWith(".json"))
      .map((e) => e.name.slice(0, -5))
      .filter((name) => VALID_DOC_NAME.test(name))
      .sort();
  }

  async list(): Promise<string[]> {
    return [...new Set([...(await this.listFiles()), ...this.views.keys()])].sort();
  }

  async listInfo(): Promise<DocumentInfo[]> {
    return (await this.list()).map((name) => {
      const view = this.views.get(name);
      return view
        ? {
            name, kind: "view", readOnly: true,
            ...(view.parameterized ? { parameterized: true } : {}),
            ...(this.isViewerScopedView(name) ? { viewerScoped: true } : {}),
            ...(view.queryParams?.length ? { queryParams: [...view.queryParams] } : {}),
            deps: [...view.deps],
          }
        : { name, kind: "document", readOnly: false };
    });
  }

  async getAll(ctx?: ViewContext): Promise<Record<string, unknown>> {
    const entries = await Promise.all(
      (await this.list()).map(async (name) => {
        try { return [name, await this.get(name, ctx)] as const; } catch { return null; }
      }),
    );
    return Object.fromEntries(entries.filter((e): e is readonly [string, unknown] => e !== null));
  }

  private async computeView(name: string, params: URLSearchParams, cacheResult: boolean, ctx?: ViewContext): Promise<unknown> {
    const view = this.views.get(name)!;
    const depEntries = await Promise.all(
      view.deps.map(async (dep) => {
        const raw = await this.get(dep, ctx);
        const val = view.projectInputs && ctx?.projectDep ? await ctx.projectDep(dep, raw) : raw;
        return [dep, val] as const;
      }),
    );
    const computed = structuredClone(view.compute(Object.fromEntries(depEntries), params, ctx));
    if (cacheResult) this.viewCache.set(name, structuredClone(computed));
    this.ensureRevision(name);
    return computed;
  }

  async get<T = unknown>(target: string, ctx?: ViewContext): Promise<T> {
    const { name, params, hasQuery } = parseDocTarget(target);
    this.assertValidName(name);
    const view = this.views.get(name);
    if (view) {
      if (hasQuery && !view.parameterized) throw new Error(`View "${name}" does not accept query parameters`);
      if (view.parameterized || this.isViewerScopedView(name)) return (await this.computeView(name, params, false, ctx)) as T;
      if (this.viewCache.has(name)) return structuredClone(this.viewCache.get(name)) as T;
      return (await this.computeView(name, params, true, ctx)) as T;
    }

    if (hasQuery) throw new Error(`Document "${name}" does not accept query parameters`);
    if (this.cache.has(name)) return structuredClone(this.cache.get(name)) as T;
    const file = Bun.file(this.getFilePath(name));
    if (!(await file.exists())) throw new Error(`Document "${name}" not found`);
    const data = (await file.json()) as T;
    if (this.cache.has(name)) return structuredClone(this.cache.get(name)) as T;
    this.cache.set(name, structuredClone(data));
    this.ensureRevision(name);
    return data;
  }

  dependentViewsInOrder(changedDocs: string | string[]): string[] {
    const sources = Array.isArray(changedDocs) ? changedDocs : [changedDocs];
    const affected = new Set<string>();
    const collect = (source: string) => {
      for (const view of this.views.values()) {
        if (view.deps.includes(source) && !affected.has(view.name)) {
          affected.add(view.name);
          collect(view.name);
        }
      }
    };
    for (const src of sources) collect(src);

    const ordered: string[] = [];
    const visited = new Set<string>();
    const visit = (name: string) => {
      if (visited.has(name) || !affected.has(name)) return;
      visited.add(name);
      const def = this.views.get(name);
      if (def) for (const dep of def.deps) visit(dep);
      ordered.push(name);
    };
    for (const name of affected) visit(name);
    return ordered;
  }

  private async warmDependentViews(changedDocs: string | string[]): Promise<void> {
    for (const viewName of this.dependentViewsInOrder(changedDocs)) {
      const def = this.views.get(viewName);
      if (def && !def.parameterized && !this.isViewerScopedView(def.name) && !this.viewCache.has(viewName)) {
        try { await this.computeView(viewName, new URLSearchParams(), true); } catch { /* ignore */ }
      }
    }
  }

  private async recomputeDependents(changedDocs: string | string[]): Promise<void> {
    for (const viewName of this.dependentViewsInOrder(changedDocs)) {
      const def = this.views.get(viewName);
      if (!def) continue;
      if (def.parameterized || this.isViewerScopedView(def.name)) {
        this.emit(viewName, [], null, this.bumpRevision(viewName));
        continue;
      }
      const hadPrev = this.viewCache.has(viewName);
      const prev = this.viewCache.get(viewName);
      let next: unknown;
      try { next = await this.computeView(viewName, new URLSearchParams(), true); } catch { continue; }
      const patch: JsonPatchOperation[] = hadPrev
        ? diffJson(prev, next)
        : [{ op: "replace", path: "", value: structuredClone(next) }];
      if (patch.length > 0) this.emit(viewName, patch, next, this.bumpRevision(viewName));
    }
  }

  async create<T = unknown>(name: string, data: T): Promise<T> {
    this.assertValidName(name);
    if (this.views.has(name)) throw new Error(`Document "${name}" is a read-only derived view`);
    const previous = this.queues.get(name) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      const filePath = this.getFilePath(name);
      if (await Bun.file(filePath).exists()) throw new Error(`Document "${name}" already exists`);
      assertNoForbiddenKeys(data);
      const copy = structuredClone(data);
      this.validators.get(name)?.(copy);
      await writeFileAtomic(filePath, `${JSON.stringify(copy, null, 2)}\n`);
      this.cache.set(name, structuredClone(copy));
      this.ensureRevision(name);
      await this.recomputeDependents(name);
      return copy;
    });
    this.queues.set(name, next);
    return next;
  }

  /**
   * Deadlock-free atomic multi-document update. Acquires per-document locks in sorted
   * order, validates all staged docs, writes all `.tmp` files before renaming, then broadcasts.
   */
  async transaction<T>(docNames: string[], fn: (tx: TransactionContext) => Promise<T> | T): Promise<T> {
    const sorted = [...new Set(docNames)].sort();
    for (const name of sorted) {
      this.assertValidName(name);
      if (this.views.has(name)) throw new Error(`Document "${name}" is a read-only derived view`);
    }

    const prevQueues = sorted.map((name) => this.queues.get(name) ?? Promise.resolve());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    for (const name of sorted) this.queues.set(name, gate);

    try {
      await Promise.all(prevQueues.map((p) => p.catch(() => undefined)));
      const lockedSet = new Set(sorted);
      const originals = new Map<string, unknown>();
      const staged = new Map<string, unknown>();

      const tx: TransactionContext = {
        get: async <U = unknown>(name: string): Promise<U> => {
          if (!lockedSet.has(name)) throw new Error(`Document "${name}" is not part of this transaction`);
          if (staged.has(name)) return structuredClone(staged.get(name)) as U;
          const data = await this.get<U>(name);
          if (!originals.has(name)) originals.set(name, structuredClone(data));
          return data;
        },
        set: (name: string, value: unknown): void => {
          if (!lockedSet.has(name)) throw new Error(`Document "${name}" is not part of this transaction`);
          staged.set(name, structuredClone(value));
        },
      };

      const result = await fn(tx);
      if (staged.size === 0) return result;

      const changedNames = [...staged.keys()];
      for (const name of changedNames) {
        if (!originals.has(name)) originals.set(name, await this.get(name));
        this.validators.get(name)?.(staged.get(name));
      }
      await this.warmDependentViews(changedNames);

      const pending: Array<{ name: string; filePath: string; content: string; nextVal: unknown; patch: JsonPatchOperation[] }> = [];
      for (const name of changedNames) {
        const nextVal = staged.get(name);
        const patch = diffJson(originals.get(name), nextVal);
        if (patch.length === 0) continue;
        pending.push({ name, filePath: this.getFilePath(name), content: `${JSON.stringify(nextVal, null, 2)}\n`, nextVal, patch });
      }

      const emitted: Array<{ name: string; patch: JsonPatchOperation[]; next: unknown; rev: number }> = [];
      await writeBatchAtomic(pending, (i) => {
        const p = pending[i]!;
        this.cache.set(p.name, structuredClone(p.nextVal));
        emitted.push({ name: p.name, patch: p.patch, next: p.nextVal, rev: this.bumpRevision(p.name) });
      });

      for (const e of emitted) this.emit(e.name, e.patch, e.next, e.rev);
      if (emitted.length > 0) await this.recomputeDependents(emitted.map((e) => e.name));
      return result;
    } finally {
      release();
    }
  }

  async patch<T = unknown>(name: string, operations: JsonPatchOperation[]): Promise<T> {
    this.assertValidName(name);
    if (this.views.has(name)) throw new Error(`Document "${name}" is a read-only derived view`);
    const previous = this.queues.get(name) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      await this.warmDependentViews(name);
      const current = await this.get<T>(name);
      const updated = applyPatch(current, operations);
      this.validators.get(name)?.(updated);
      await writeFileAtomic(this.getFilePath(name), `${JSON.stringify(updated, null, 2)}\n`);
      this.cache.set(name, structuredClone(updated));
      const rev = this.bumpRevision(name);
      this.emit(name, operations, updated, rev);
      await this.recomputeDependents(name);
      return updated;
    });
    this.queues.set(name, next);
    return next;
  }

  /** Waits for all queued writes and in-flight transactions to settle. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.queues.values()]);
  }
}
