import "@awesome.me/webawesome/dist/components/button/button.js";
import "@awesome.me/webawesome/dist/components/checkbox/checkbox.js";
import "@awesome.me/webawesome/dist/components/icon/icon.js";
import type WaCheckbox from "@awesome.me/webawesome/dist/components/checkbox/checkbox.js";
import { htmlTemplate } from "../../core/client/template.ts";

export interface ItemToggleEventDetail {
  checked: boolean;
}

const renderTemplate = htmlTemplate(`
  <style>
    :host { display: block; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: var(--wa-space-xs); }
    .row.done wa-checkbox { opacity: 0.65; text-decoration: line-through; }
  </style>
  <div class="row">
    <wa-checkbox></wa-checkbox>
    <wa-button appearance="plain" size="small"><wa-icon name="trash-2"></wa-icon></wa-button>
  </div>
`);

export class ChecklistItem extends HTMLElement {
  static observedAttributes = ["text", "done"];

  private rowEl: HTMLElement;
  private checkboxEl: WaCheckbox;
  private removeBtnEl: HTMLElement;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    shadow.append(renderTemplate());

    this.rowEl = shadow.querySelector(".row")!;
    this.checkboxEl = shadow.querySelector("wa-checkbox") as WaCheckbox;
    this.removeBtnEl = shadow.querySelector("wa-button")!;

    this.checkboxEl.addEventListener("change", () => {
      const checked = this.checkboxEl.checked;
      this.checkboxEl.checked = this.done;
      this.dispatchEvent(new CustomEvent<ItemToggleEventDetail>("item-toggle", {
        bubbles: true,
        composed: true,
        detail: { checked },
      }));
    });

    this.removeBtnEl.addEventListener("click", () => {
      this.dispatchEvent(new CustomEvent("item-remove", { bubbles: true, composed: true }));
    });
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
