import "@awesome.me/webawesome/dist/components/badge/badge.js";
import "@awesome.me/webawesome/dist/components/button/button.js";
import "@awesome.me/webawesome/dist/components/card/card.js";
import "@awesome.me/webawesome/dist/components/icon/icon.js";
import "@awesome.me/webawesome/dist/components/input/input.js";
import type WaInput from "@awesome.me/webawesome/dist/components/input/input.js";
import type { AppToastDetail, DocPatchEventDetail } from "../../core/client/dom-sync.ts";
import { htmlTemplate } from "../../core/client/template.ts";
import { encodePointerSegment, type JsonPatchOperation } from "../../core/json-patch.ts";
import "./checklist-item.ts";
import type { ChecklistItem } from "./checklist-item.ts";

const renderTemplate = htmlTemplate(`
  <style>
    :host { display: block; width: min(28rem, calc(100vw - 2 * var(--wa-space-m))); }
    wa-card { width: 100%; }
    .header { display: flex; align-items: center; justify-content: space-between; gap: var(--wa-space-s); }
    .header-title {
      display: inline-flex; align-items: center; gap: var(--wa-space-xs);
      font-family: var(--wa-font-family-heading); font-size: var(--wa-font-size-l);
      font-weight: var(--wa-font-weight-heading); color: var(--wa-color-text-normal);
    }
    .items { display: flex; flex-direction: column; gap: var(--wa-space-xs); }
    .empty { margin: 0; color: var(--wa-color-text-quiet); font-size: var(--wa-font-size-s); }
    form { display: flex; gap: var(--wa-space-xs); margin-top: var(--wa-space-m); }
    wa-input { flex: 1; }
  </style>
  <wa-card>
    <div slot="header" class="header">
      <div class="header-title"><wa-icon class="icon"></wa-icon><span class="title"></span></div>
      <wa-badge class="progress" variant="neutral" pill></wa-badge>
    </div>
    <div class="items"><slot name="items"></slot></div>
    <p class="empty">No items yet.</p>
    <form>
      <wa-input placeholder="Add a task..." size="small"></wa-input>
      <wa-button type="submit" variant="brand" size="small">
        <wa-icon name="plus" label="Add item"></wa-icon>
      </wa-button>
    </form>
  </wa-card>
`);

export class ChecklistCard extends HTMLElement {
  static observedAttributes = ["title", "icon"];
  private iconEl: HTMLElement;
  private titleEl: HTMLElement;
  private progressEl: HTMLElement;
  private emptyEl: HTMLElement;
  private inputEl: WaInput;
  private observer: MutationObserver;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    shadow.append(renderTemplate());
    this.iconEl = shadow.querySelector(".icon")!;
    this.titleEl = shadow.querySelector(".title")!;
    this.progressEl = shadow.querySelector(".progress")!;
    this.emptyEl = shadow.querySelector(".empty")!;
    this.inputEl = shadow.querySelector("wa-input") as WaInput;
    this.observer = new MutationObserver(() => this.renderProgress());

    shadow.querySelector("slot")?.addEventListener("slotchange", () => this.renderProgress());
    shadow.querySelector("form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const text = (this.inputEl.value ?? "").trim();
      if (!text) return;
      this.inputEl.value = "";
      const maxOrder = this.getItems().reduce((m, el) => Math.max(m, Number(el.getAttribute("order")) || 0), 0);
      this.emitPatch([{
        op: "add",
        path: `/items/${encodePointerSegment(crypto.randomUUID())}`,
        value: { text, done: false, order: maxOrder + 1 },
      }]);
    });

    this.addEventListener("item-toggle", (e) => {
      const id = this.keyOf(e.target);
      if (id) this.emitPatch([{ op: "replace", path: `/items/${encodePointerSegment(id)}/done`, value: e.detail.checked }]);
    });

    this.addEventListener("item-remove", (e) => {
      const id = this.keyOf(e.target);
      if (id) this.emitPatch([{ op: "remove", path: `/items/${encodePointerSegment(id)}` }]);
    });

    this.addEventListener("doc-patched", (e) => {
      if (e.detail.isSnapshot) return;
      const added = e.detail.patch.find(
        (op): op is Extract<JsonPatchOperation, { op: "add" }> => op.op === "add" && op.path.startsWith("/items/"),
      );
      if (added && typeof added.value === "object" && added.value !== null && "text" in added.value) {
        this.dispatchEvent(new CustomEvent<AppToastDetail>("app-toast", {
          bubbles: true,
          composed: true,
          detail: {
            message: `Added: ${String((added.value as { text: unknown }).text)}`,
            icon: this.getAttribute("icon") ?? "check",
            variant: "success",
          },
        }));
      }
    });
  }

  connectedCallback(): void {
    this.observer.observe(this, { subtree: true, attributes: true, attributeFilter: ["done"] });
    this.renderHeader();
    this.renderProgress();
  }

  disconnectedCallback(): void { this.observer.disconnect(); }
  attributeChangedCallback(): void { this.renderHeader(); }

  private keyOf(target: EventTarget | null): string | null {
    const el = target as ChecklistItem | null;
    return el?.getAttribute("data-key") ?? el?.getAttribute("id") ?? null;
  }

  private getItems(): ChecklistItem[] {
    return Array.from(this.children).filter((c): c is ChecklistItem => c.getAttribute("slot") === "items");
  }

  private emitPatch(patch: JsonPatchOperation[]): void {
    this.dispatchEvent(new CustomEvent<DocPatchEventDetail>("doc-patch", { bubbles: true, composed: true, detail: { patch } }));
  }

  private renderHeader(): void {
    this.titleEl.textContent = this.getAttribute("title") ?? "Checklist";
    const icon = this.getAttribute("icon") ?? "";
    this.iconEl.hidden = !icon;
    if (icon) this.iconEl.setAttribute("name", icon);
    else this.iconEl.removeAttribute("name");
  }

  private renderProgress(): void {
    const items = this.getItems();
    const done = items.filter((item) => item.hasAttribute("done")).length;
    this.progressEl.textContent = `${done} / ${items.length}`;
    this.progressEl.setAttribute("variant", items.length > 0 && done === items.length ? "success" : "neutral");
    this.emptyEl.hidden = items.length > 0;
  }
}

customElements.define("checklist-card", ChecklistCard);

declare global {
  interface HTMLElementTagNameMap {
    "checklist-card": ChecklistCard;
  }
}
