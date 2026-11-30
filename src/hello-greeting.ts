import { createElement, Home, type IconNode } from "lucide";

const ICONS: Record<string, IconNode> = {
  home: Home,
};

export class HelloGreeting extends HTMLElement {
  static observedAttributes = [
    "greeting",
    "status",
    "icon",
    "button-label",
  ];

  private headingEl: HTMLHeadingElement;
  private iconSlotEl: HTMLSpanElement;
  private textEl: HTMLSpanElement;
  private statusEl: HTMLParagraphElement;
  private buttonEl: HTMLElement;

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
        gap: 0.75rem;
      }

      h1 {
        display: inline-flex;
        align-items: center;
        gap: 0.5rem;
        font-size: 2.5rem;
        margin: 0;
      }

      .icon {
        width: 2.25rem;
        height: 2.25rem;
        display: block;
      }

      p {
        color: #475569;
        margin: 0;
      }
    `;

    this.headingEl = document.createElement("h1");
    this.iconSlotEl = document.createElement("span");
    this.textEl = document.createElement("span");
    this.headingEl.append(this.iconSlotEl, this.textEl);

    this.statusEl = document.createElement("p");

    this.buttonEl = document.createElement("wa-button");
    this.buttonEl.setAttribute("variant", "brand");
    this.buttonEl.addEventListener("click", () => {
      this.dispatchEvent(
        new CustomEvent("show-toast", {
          bubbles: true,
          composed: true,
          detail: {
            message: this.greeting,
          },
        }),
      );
    });

    shadow.append(style, this.headingEl, this.statusEl, this.buttonEl);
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

    this.iconSlotEl.replaceChildren();
    const iconNode = ICONS[this.icon.toLowerCase()];
    this.iconSlotEl.hidden = !iconNode;
    if (iconNode) {
      this.iconSlotEl.append(createElement(iconNode, { class: "icon" }));
    }
  }
}

customElements.define("hello-greeting", HelloGreeting);

declare global {
  interface HTMLElementTagNameMap {
    "hello-greeting": HelloGreeting;
  }
}
