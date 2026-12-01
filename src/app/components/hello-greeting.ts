import "@awesome.me/webawesome/dist/components/badge/badge.js";
import "@awesome.me/webawesome/dist/components/button/button.js";
import "@awesome.me/webawesome/dist/components/icon/icon.js";
import type { AppToastDetail, DocPatchEventDetail } from "../../core/client/dom-sync.ts";

export class HelloGreeting extends HTMLElement {
  static observedAttributes = [
    "greeting",
    "status",
    "icon",
    "button-label",
    "toast-count",
  ];

  private headingEl: HTMLHeadingElement;
  private iconEl: HTMLElement;
  private textEl: HTMLSpanElement;
  private statusEl: HTMLParagraphElement;
  private actionsEl: HTMLDivElement;
  private buttonEl: HTMLElement;
  private countBadgeEl: HTMLElement;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        display: flex;
        flex-direction: column;
        align-items: center;
        text-align: center;
        gap: var(--wa-space-s);
      }

      h1 {
        display: inline-flex;
        align-items: center;
        gap: var(--wa-space-xs);
        font-family: var(--wa-font-family-heading);
        font-size: var(--wa-font-size-3xl);
        font-weight: var(--wa-font-weight-heading);
        line-height: var(--wa-line-height-condensed);
        color: var(--wa-color-text-normal);
        margin: 0;
      }

      wa-icon {
        font-size: 0.9em;
      }

      p {
        color: var(--wa-color-text-quiet);
        margin: 0;
      }

      .actions {
        display: inline-flex;
        align-items: center;
        gap: var(--wa-space-xs);
      }
    `;

    this.headingEl = document.createElement("h1");
    this.iconEl = document.createElement("wa-icon");
    this.textEl = document.createElement("span");
    this.headingEl.append(this.iconEl, this.textEl);

    this.statusEl = document.createElement("p");

    this.actionsEl = document.createElement("div");
    this.actionsEl.className = "actions";

    this.buttonEl = document.createElement("wa-button");
    this.buttonEl.setAttribute("variant", "brand");
    this.buttonEl.addEventListener("click", () => {
      this.dispatchEvent(
        new CustomEvent<DocPatchEventDetail>("doc-patch", {
          bubbles: true,
          composed: true,
          detail: {
            patch: [
              {
                op: "replace",
                path: "/toastCount",
                value: this.toastCount + 1,
              },
            ],
          },
        }),
      );
    });

    this.countBadgeEl = document.createElement("wa-badge");
    this.countBadgeEl.setAttribute("variant", "brand");
    this.countBadgeEl.setAttribute("pill", "");

    this.actionsEl.append(this.buttonEl, this.countBadgeEl);
    shadow.append(style, this.headingEl, this.statusEl, this.actionsEl);

    this.addEventListener("doc-patched", (event) => {
      if (event.detail.isSnapshot) return;
      const toastCountChanged = event.detail.patch.some(
        (op) => op.path === "/toastCount" || op.path === "",
      );
      if (toastCountChanged) {
        const suffix = this.toastCount > 0 ? ` (#${this.toastCount})` : "";
        this.dispatchEvent(
          new CustomEvent<AppToastDetail>("app-toast", {
            bubbles: true,
            composed: true,
            detail: {
              message: `${this.greeting}${suffix}`,
              icon: this.icon || undefined,
              variant: "brand",
            },
          }),
        );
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
    if (this.icon) {
      this.iconEl.setAttribute("name", this.icon);
    } else {
      this.iconEl.removeAttribute("name");
    }
  }
}

customElements.define("hello-greeting", HelloGreeting);

declare global {
  interface HTMLElementTagNameMap {
    "hello-greeting": HelloGreeting;
  }
}
