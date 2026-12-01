import "@awesome.me/webawesome/dist/components/badge/badge.js";
import "@awesome.me/webawesome/dist/components/button/button.js";
import "@awesome.me/webawesome/dist/components/card/card.js";
import "@awesome.me/webawesome/dist/components/icon/icon.js";
import "@awesome.me/webawesome/dist/components/input/input.js";
import type WaInput from "@awesome.me/webawesome/dist/components/input/input.js";
import type { JsonPatchOperation } from "../../core/json-patch.ts";
import "./checklist-item.ts";
import type { ChecklistItem } from "./checklist-item.ts";
import type { AppToastDetail, DocPatchEventDetail } from "../../core/client/dom-sync.ts";

export class ChecklistCard extends HTMLElement {
  static observedAttributes = ["title", "icon"];

  private iconEl: HTMLElement;
  private titleEl: HTMLSpanElement;
  private progressBadgeEl: HTMLElement;
  private slotEl: HTMLSlotElement;
  private emptyEl: HTMLParagraphElement;
  private inputEl: WaInput;
  private observer: MutationObserver;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        display: block;
        width: min(28rem, calc(100vw - 2 * var(--wa-space-m)));
      }

      wa-card {
        width: 100%;
      }

      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--wa-space-s);
      }

      .header-title {
        display: inline-flex;
        align-items: center;
        gap: var(--wa-space-xs);
        font-family: var(--wa-font-family-heading);
        font-size: var(--wa-font-size-l);
        font-weight: var(--wa-font-weight-heading);
        color: var(--wa-color-text-normal);
      }

      .items {
        display: flex;
        flex-direction: column;
        gap: var(--wa-space-xs);
      }

      .empty {
        margin: 0;
        color: var(--wa-color-text-quiet);
        font-size: var(--wa-font-size-s);
      }

      form {
        display: flex;
        gap: var(--wa-space-xs);
        margin-top: var(--wa-space-m);
      }

      wa-input {
        flex: 1;
      }
    `;

    const card = document.createElement("wa-card");

    const header = document.createElement("div");
    header.slot = "header";
    header.className = "header";

    const headerTitle = document.createElement("div");
    headerTitle.className = "header-title";
    this.iconEl = document.createElement("wa-icon");
    this.titleEl = document.createElement("span");
    headerTitle.append(this.iconEl, this.titleEl);

    this.progressBadgeEl = document.createElement("wa-badge");
    this.progressBadgeEl.setAttribute("variant", "neutral");
    this.progressBadgeEl.setAttribute("pill", "");
    header.append(headerTitle, this.progressBadgeEl);

    const itemsWrap = document.createElement("div");
    itemsWrap.className = "items";
    this.slotEl = document.createElement("slot");
    this.slotEl.name = "items";
    this.slotEl.addEventListener("slotchange", () => this.renderProgress());
    itemsWrap.append(this.slotEl);

    this.emptyEl = document.createElement("p");
    this.emptyEl.className = "empty";
    this.emptyEl.textContent = "No items yet.";

    const form = document.createElement("form");
    this.inputEl = document.createElement("wa-input") as WaInput;
    this.inputEl.setAttribute("placeholder", "Add a task...");
    this.inputEl.setAttribute("size", "small");

    const addBtn = document.createElement("wa-button");
    addBtn.setAttribute("type", "submit");
    addBtn.setAttribute("variant", "brand");
    addBtn.setAttribute("size", "small");
    const plusIcon = document.createElement("wa-icon");
    plusIcon.setAttribute("name", "plus");
    plusIcon.setAttribute("label", "Add item");
    addBtn.append(plusIcon);

    form.append(this.inputEl, addBtn);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = (this.inputEl.value ?? "").trim();
      if (!text) return;
      this.inputEl.value = "";
      this.emitPatch([
        {
          op: "add",
          path: "/items/-",
          value: {
            id: crypto.randomUUID(),
            text,
            done: false,
          },
        },
      ]);
    });

    card.append(header, itemsWrap, this.emptyEl, form);
    shadow.append(style, card);

    // Watch Light DOM child attributes (e.g. `done` toggled via WS or DevTools)
    this.observer = new MutationObserver(() => this.renderProgress());

    this.addEventListener("item-toggle", (event) => {
      const target = event.target as ChecklistItem;
      const index = this.getItems().indexOf(target);
      if (index === -1) return;
      const itemId = target.getAttribute("id");
      const ops: JsonPatchOperation[] = [];
      if (itemId) {
        ops.push({ op: "test", path: `/items/${index}/id`, value: itemId });
      }
      ops.push({
        op: "replace",
        path: `/items/${index}/done`,
        value: event.detail.checked,
      });
      this.emitPatch(ops);
    });

    this.addEventListener("item-remove", (event) => {
      const target = event.target as ChecklistItem;
      const index = this.getItems().indexOf(target);
      if (index === -1) return;
      const itemId = target.getAttribute("id");
      const ops: JsonPatchOperation[] = [];
      if (itemId) {
        ops.push({ op: "test", path: `/items/${index}/id`, value: itemId });
      }
      ops.push({ op: "remove", path: `/items/${index}` });
      this.emitPatch(ops);
    });

    this.addEventListener("doc-patched", (event) => {
      if (event.detail.isSnapshot) return;
      const added = event.detail.patch.find(
        (op): op is Extract<JsonPatchOperation, { op: "add" }> =>
          op.op === "add" && op.path.startsWith("/items"),
      );
      if (
        added &&
        typeof added.value === "object" &&
        added.value !== null &&
        "text" in added.value
      ) {
        this.dispatchEvent(
          new CustomEvent<AppToastDetail>("app-toast", {
            bubbles: true,
            composed: true,
            detail: {
              message: `Added: ${String((added.value as { text: unknown }).text)}`,
              icon: this.getAttribute("icon") ?? "check",
              variant: "success",
            },
          }),
        );
      }
    });
  }

  connectedCallback(): void {
    this.observer.observe(this, {
      subtree: true,
      attributes: true,
      attributeFilter: ["done"],
    });
    this.renderHeader();
    this.renderProgress();
  }

  disconnectedCallback(): void {
    this.observer.disconnect();
  }

  attributeChangedCallback(): void {
    this.renderHeader();
  }

  private getItems(): ChecklistItem[] {
    return Array.from(this.children).filter(
      (child): child is ChecklistItem => child.getAttribute("slot") === "items",
    );
  }

  private emitPatch(patch: JsonPatchOperation[]): void {
    this.dispatchEvent(
      new CustomEvent<DocPatchEventDetail>("doc-patch", {
        bubbles: true,
        composed: true,
        detail: { patch },
      }),
    );
  }

  private renderHeader(): void {
    this.titleEl.textContent = this.getAttribute("title") ?? "Checklist";
    const icon = this.getAttribute("icon") ?? "";
    this.iconEl.hidden = !icon;
    if (icon) {
      this.iconEl.setAttribute("name", icon);
    } else {
      this.iconEl.removeAttribute("name");
    }
  }

  private renderProgress(): void {
    const items = this.getItems();
    const doneCount = items.filter((item) => item.hasAttribute("done")).length;
    const totalCount = items.length;
    this.progressBadgeEl.textContent = `${doneCount} / ${totalCount}`;
    this.progressBadgeEl.setAttribute(
      "variant",
      totalCount > 0 && doneCount === totalCount ? "success" : "neutral",
    );
    this.emptyEl.hidden = totalCount > 0;
  }
}

customElements.define("checklist-card", ChecklistCard);

declare global {
  interface HTMLElementTagNameMap {
    "checklist-card": ChecklistCard;
  }
}
