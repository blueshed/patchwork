import "@awesome.me/webawesome/dist/components/badge/badge.js";
import "@awesome.me/webawesome/dist/components/icon/icon.js";

export class SummaryBar extends HTMLElement {
  static observedAttributes = ["done", "total", "all-done", "toast-count"];

  private progressBadge: HTMLElement;
  private progressText: HTMLSpanElement;
  private toastBadge: HTMLElement;
  private toastText: HTMLSpanElement;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        display: inline-flex;
        align-items: center;
        gap: var(--wa-space-s);
        flex-wrap: wrap;
        justify-content: center;
      }

      wa-badge {
        display: inline-flex;
        align-items: center;
        gap: var(--wa-space-2xs);
      }
    `;

    this.progressBadge = document.createElement("wa-badge");
    this.progressBadge.setAttribute("pill", "");
    const checkIcon = document.createElement("wa-icon");
    checkIcon.setAttribute("name", "check");
    this.progressText = document.createElement("span");
    this.progressBadge.append(checkIcon, this.progressText);

    this.toastBadge = document.createElement("wa-badge");
    this.toastBadge.setAttribute("variant", "brand");
    this.toastBadge.setAttribute("pill", "");
    const bellIcon = document.createElement("wa-icon");
    bellIcon.setAttribute("name", "bell");
    this.toastText = document.createElement("span");
    this.toastBadge.append(bellIcon, this.toastText);

    shadow.append(style, this.progressBadge, this.toastBadge);
  }

  connectedCallback(): void {
    this.render();
  }

  attributeChangedCallback(): void {
    this.render();
  }

  private render(): void {
    const done = Number(this.getAttribute("done") ?? 0);
    const total = Number(this.getAttribute("total") ?? 0);
    const allDone = this.hasAttribute("all-done");
    const toasts = Number(this.getAttribute("toast-count") ?? 0);

    this.progressBadge.setAttribute("variant", allDone ? "success" : "neutral");
    this.progressText.textContent = allDone
      ? `All ${total} done`
      : `${done} / ${total} tasks done`;
    this.toastText.textContent = `${toasts} ${toasts === 1 ? "toast" : "toasts"}`;
  }
}

customElements.define("summary-bar", SummaryBar);

declare global {
  interface HTMLElementTagNameMap {
    "summary-bar": SummaryBar;
  }
}
