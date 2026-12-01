import "@awesome.me/webawesome/dist/components/badge/badge.js";
import "@awesome.me/webawesome/dist/components/button/button.js";
import "@awesome.me/webawesome/dist/components/icon/icon.js";
import type { AppToastDetail, DocPatchEventDetail } from "../../core/client/dom-sync.ts";
import { htmlTemplate } from "../../core/client/template.ts";

const renderTemplate = htmlTemplate(`
  <style>
    :host { display: flex; flex-direction: column; align-items: center; text-align: center; gap: var(--wa-space-s); }
    h1 {
      display: inline-flex; align-items: center; gap: var(--wa-space-xs);
      font-family: var(--wa-font-family-heading); font-size: var(--wa-font-size-3xl);
      font-weight: var(--wa-font-weight-heading); line-height: var(--wa-line-height-condensed);
      color: var(--wa-color-text-normal); margin: 0;
    }
    wa-icon { font-size: 0.9em; }
    p { color: var(--wa-color-text-quiet); margin: 0; }
    .actions { display: inline-flex; align-items: center; gap: var(--wa-space-xs); }
  </style>
  <h1><wa-icon></wa-icon><span class="text"></span></h1>
  <p class="status"></p>
  <div class="actions">
    <wa-button variant="brand"></wa-button>
    <wa-badge variant="brand" pill></wa-badge>
  </div>
`);

export class HelloGreeting extends HTMLElement {
  static observedAttributes = ["greeting", "status", "icon", "button-label", "toast-count"];

  private iconEl: HTMLElement;
  private textEl: HTMLElement;
  private statusEl: HTMLElement;
  private buttonEl: HTMLElement;
  private countBadgeEl: HTMLElement;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    shadow.append(renderTemplate());

    this.iconEl = shadow.querySelector("wa-icon")!;
    this.textEl = shadow.querySelector(".text")!;
    this.statusEl = shadow.querySelector(".status")!;
    this.buttonEl = shadow.querySelector("wa-button")!;
    this.countBadgeEl = shadow.querySelector("wa-badge")!;

    this.buttonEl.addEventListener("click", () => {
      this.dispatchEvent(new CustomEvent<DocPatchEventDetail>("doc-patch", {
        bubbles: true,
        composed: true,
        detail: {
          patch: [{ op: "replace", path: "/toastCount", value: this.toastCount + 1 }],
        },
      }));
    });

    this.addEventListener("doc-patched", (event) => {
      if (event.detail.isSnapshot) return;
      if (event.detail.patch.some((op) => op.path === "/toastCount" || op.path === "")) {
        const suffix = this.toastCount > 0 ? ` (#${this.toastCount})` : "";
        this.dispatchEvent(new CustomEvent<AppToastDetail>("app-toast", {
          bubbles: true,
          composed: true,
          detail: {
            message: `${this.greeting}${suffix}`,
            icon: this.icon || undefined,
            variant: "brand",
          },
        }));
      }
    });
  }

  get greeting(): string {
    return this.getAttribute("greeting") ?? "Hello, World!";
  }

  get status(): string {
    return this.getAttribute("status") ?? "";
  }

  get icon(): string {
    return this.getAttribute("icon") ?? "";
  }

  get buttonLabel(): string {
    return this.getAttribute("button-label") ?? "Show Toast";
  }

  get toastCount(): number {
    const parsed = Number(this.getAttribute("toast-count"));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  connectedCallback(): void {
    this.render();
  }

  attributeChangedCallback(): void {
    this.render();
  }

  private render(): void {
    this.textEl.textContent = this.greeting;
    this.statusEl.textContent = this.status;
    this.statusEl.hidden = !this.status;
    this.buttonEl.textContent = this.buttonLabel;
    this.countBadgeEl.textContent = String(this.toastCount);
    this.iconEl.hidden = !this.icon;
    if (this.icon) this.iconEl.setAttribute("name", this.icon);
    else this.iconEl.removeAttribute("name");
  }
}

customElements.define("hello-greeting", HelloGreeting);

declare global {
  interface HTMLElementTagNameMap {
    "hello-greeting": HelloGreeting;
  }
}
