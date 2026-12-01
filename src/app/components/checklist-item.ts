import "@awesome.me/webawesome/dist/components/button/button.js";
import "@awesome.me/webawesome/dist/components/checkbox/checkbox.js";
import "@awesome.me/webawesome/dist/components/icon/icon.js";
import type WaCheckbox from "@awesome.me/webawesome/dist/components/checkbox/checkbox.js";

export interface ItemToggleEventDetail {
  checked: boolean;
}

export class ChecklistItem extends HTMLElement {
  static observedAttributes = ["text", "done"];

  private rowEl: HTMLDivElement;
  private checkboxEl: WaCheckbox;
  private removeBtnEl: HTMLElement;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        display: block;
      }

      .row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--wa-space-xs);
      }

      .row.done wa-checkbox {
        opacity: 0.65;
        text-decoration: line-through;
      }
    `;

    this.rowEl = document.createElement("div");
    this.rowEl.className = "row";

    this.checkboxEl = document.createElement("wa-checkbox") as WaCheckbox;
    this.checkboxEl.addEventListener("change", () => {
      const checked = this.checkboxEl.checked;
      // Keep UI aligned with attribute truth until the patch comes back
      this.checkboxEl.checked = this.done;
      this.dispatchEvent(
        new CustomEvent<ItemToggleEventDetail>("item-toggle", {
          bubbles: true,
          composed: true,
          detail: { checked },
        }),
      );
    });

    this.removeBtnEl = document.createElement("wa-button");
    this.removeBtnEl.setAttribute("appearance", "plain");
    this.removeBtnEl.setAttribute("size", "small");
    const trashIcon = document.createElement("wa-icon");
    trashIcon.setAttribute("name", "trash-2");
    this.removeBtnEl.append(trashIcon);
    this.removeBtnEl.addEventListener("click", () => {
      this.dispatchEvent(
        new CustomEvent("item-remove", {
          bubbles: true,
          composed: true,
        }),
      );
    });

    this.rowEl.append(this.checkboxEl, this.removeBtnEl);
    shadow.append(style, this.rowEl);
  }

  get text(): string {
    return this.getAttribute("text") ?? "";
  }

  get done(): boolean {
    return this.hasAttribute("done");
  }

  connectedCallback(): void {
    this.render();
  }

  attributeChangedCallback(): void {
    this.render();
  }

  private render(): void {
    this.checkboxEl.textContent = this.text;
    this.checkboxEl.checked = this.done;
    this.rowEl.classList.toggle("done", this.done);
    this.removeBtnEl.setAttribute("aria-label", `Remove ${this.text}`);
  }
}

customElements.define("checklist-item", ChecklistItem);

declare global {
  interface HTMLElementTagNameMap {
    "checklist-item": ChecklistItem;
  }

  interface HTMLElementEventMap {
    "item-toggle": CustomEvent<ItemToggleEventDetail>;
    "item-remove": CustomEvent<undefined>;
  }
}
