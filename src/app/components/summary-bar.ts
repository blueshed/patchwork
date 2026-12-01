import "@awesome.me/webawesome/dist/components/badge/badge.js";
import "@awesome.me/webawesome/dist/components/icon/icon.js";
import { htmlTemplate } from "../../core/client/template.ts";

const renderTemplate = htmlTemplate(`
  <style>
    :host { display: inline-flex; align-items: center; gap: var(--wa-space-s); flex-wrap: wrap; justify-content: center; }
    wa-badge { display: inline-flex; align-items: center; gap: var(--wa-space-2xs); }
  </style>
  <wa-badge class="progress" pill><wa-icon name="check"></wa-icon><span class="progress-text"></span></wa-badge>
  <wa-badge variant="brand" pill><wa-icon name="bell"></wa-icon><span class="toast-text"></span></wa-badge>
`);

export class SummaryBar extends HTMLElement {
  static observedAttributes = ["done", "total", "all-done", "toast-count"];

  private progressBadge: HTMLElement;
  private progressText: HTMLElement;
  private toastText: HTMLElement;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    shadow.append(renderTemplate());

    this.progressBadge = shadow.querySelector(".progress")!;
    this.progressText = shadow.querySelector(".progress-text")!;
    this.toastText = shadow.querySelector(".toast-text")!;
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
    this.progressText.textContent = allDone ? `All ${total} done` : `${done} / ${total} tasks done`;
    this.toastText.textContent = `${toasts} ${toasts === 1 ? "toast" : "toasts"}`;
  }
}

customElements.define("summary-bar", SummaryBar);

declare global {
  interface HTMLElementTagNameMap {
    "summary-bar": SummaryBar;
  }
}
