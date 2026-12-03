import "@awesome.me/webawesome/dist/components/button/button.js";
import "@awesome.me/webawesome/dist/components/icon/icon.js";
import type { MemberRowAction } from "./member-row.ts";
import { htmlTemplate } from "./template.ts";

const renderTemplate = htmlTemplate(`
  <style>
    :host {
      display: flex; flex-direction: column; gap: var(--wa-space-2xs);
      padding: var(--wa-space-xs) var(--wa-space-s);
      border: 1px solid var(--wa-color-surface-border);
      border-radius: var(--wa-border-radius-m);
    }
    .row-name { display: inline-flex; align-items: center; gap: var(--wa-space-2xs); font-weight: 600; color: var(--wa-color-text-normal); }
    .dot {
      display: inline-block; width: 0.5rem; height: 0.5rem; border-radius: 9999px; flex-shrink: 0;
      background: var(--wa-color-neutral-border-normal, #cbd5e1);
    }
    .dot.online {
      background: var(--wa-color-success-fill-loud, #22c55e);
      box-shadow: 0 0 0 2px var(--wa-color-success-fill-quiet, rgba(34, 197, 94, 0.2));
    }
    .actions { display: flex; flex-wrap: wrap; gap: var(--wa-space-2xs); margin-top: 2px; }
    [hidden] { display: none !important; }
  </style>
  <div class="row-name">
    <span class="dot"></span>
    <span class="label"></span>
  </div>
  <div class="actions" hidden>
    <wa-button class="btn-copy" size="small" appearance="outlined" variant="neutral" hidden>
      <wa-icon slot="start" name="copy"></wa-icon>Copy link
    </wa-button>
    <wa-button class="btn-mcp" size="small" appearance="outlined" variant="neutral" hidden>
      <wa-icon slot="start" name="terminal"></wa-icon>Copy MCP config
    </wa-button>
    <wa-button class="btn-revoke" size="small" appearance="outlined" variant="danger" hidden>
      <wa-icon slot="start" name="trash-2"></wa-icon>Revoke
    </wa-button>
  </div>
`);

export class AgentRow extends HTMLElement {
  static observedAttributes = ["id", "label", "owner-name", "show-owner", "is-online", "link", "can-revoke"];

  private dotEl: HTMLSpanElement;
  private labelEl: HTMLSpanElement;
  private actionsEl: HTMLDivElement;
  private copyBtn: HTMLElement;
  private mcpBtn: HTMLElement;
  private revokeBtn: HTMLElement;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    shadow.append(renderTemplate());
    this.dotEl = shadow.querySelector(".dot")!;
    this.labelEl = shadow.querySelector(".label")!;
    this.actionsEl = shadow.querySelector(".actions")!;
    this.copyBtn = shadow.querySelector(".btn-copy")!;
    this.mcpBtn = shadow.querySelector(".btn-mcp")!;
    this.revokeBtn = shadow.querySelector(".btn-revoke")!;

    this.copyBtn.addEventListener("click", () => {
      const link = this.getAttribute("link");
      const label = this.getAttribute("label") ?? "Agent";
      if (link) this.emit({ kind: "copy-link", link, label: `agent "${label}"` });
    });
    this.mcpBtn.addEventListener("click", () => {
      const link = this.getAttribute("link");
      const label = this.getAttribute("label") ?? "Agent";
      if (link) this.emit({ kind: "copy-mcp-config", link, label });
    });
    this.revokeBtn.addEventListener("click", () => {
      const agentId = this.getAttribute("id") ?? "";
      if (agentId) this.emit({ kind: "revoke-agent", agentId });
    });
  }

  connectedCallback(): void { this.render(); }
  attributeChangedCallback(): void { this.render(); }

  private emit(detail: MemberRowAction): void {
    this.dispatchEvent(new CustomEvent<MemberRowAction>("member-action", { bubbles: true, composed: true, detail }));
  }

  private render(): void {
    const label = this.getAttribute("label") ?? "Agent";
    const owner = this.getAttribute("owner-name") ?? "";
    const isOnline = this.hasAttribute("is-online");

    this.dotEl.classList.toggle("online", isOnline);
    this.dotEl.title = isOnline ? "Online" : "Offline";
    this.labelEl.textContent = this.hasAttribute("show-owner") && owner ? `${label} (${owner})` : label;

    const showCopy = Boolean(this.getAttribute("link"));
    const showRevoke = this.hasAttribute("can-revoke");
    this.copyBtn.hidden = !showCopy;
    this.mcpBtn.hidden = !showCopy;
    this.revokeBtn.hidden = !showRevoke;
    this.actionsEl.hidden = !(showCopy || showRevoke);
  }
}

if (!customElements.get("agent-row")) {
  customElements.define("agent-row", AgentRow);
}
