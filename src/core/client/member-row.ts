import "@awesome.me/webawesome/dist/components/badge/badge.js";
import "@awesome.me/webawesome/dist/components/button/button.js";
import "@awesome.me/webawesome/dist/components/icon/icon.js";
import { htmlTemplate } from "./template.ts";

export type MemberRowAction =
  | { kind: "copy-link"; link: string; label: string }
  | { kind: "copy-mcp-config"; link: string; label: string }
  | { kind: "replace-link"; targetId: string; targetName: string; isSelf: boolean }
  | { kind: "set-readonly"; targetId: string; targetName: string }
  | { kind: "clear-readonly"; targetId: string }
  | { kind: "remove-member"; targetId: string; targetName: string }
  | { kind: "revoke-agent"; agentId: string };

const renderTemplate = htmlTemplate(`
  <style>
    :host {
      display: flex; flex-direction: column; gap: var(--wa-space-2xs);
      padding: var(--wa-space-xs) var(--wa-space-s);
      border: 1px solid var(--wa-color-surface-border);
      border-radius: var(--wa-border-radius-m);
    }
    .row-top { display: flex; align-items: center; justify-content: space-between; gap: var(--wa-space-xs); flex-wrap: wrap; }
    .row-name { display: inline-flex; align-items: center; gap: var(--wa-space-2xs); font-weight: 600; color: var(--wa-color-text-normal); }
    .dot {
      display: inline-block; width: 0.5rem; height: 0.5rem; border-radius: 9999px; flex-shrink: 0;
      background: var(--wa-color-neutral-border-normal, #cbd5e1);
    }
    .dot.online {
      background: var(--wa-color-success-fill-loud, #22c55e);
      box-shadow: 0 0 0 2px var(--wa-color-success-fill-quiet, rgba(34, 197, 94, 0.2));
    }
    .meta { font-size: var(--wa-font-size-xs); color: var(--wa-color-text-quiet); }
    .actions { display: flex; flex-wrap: wrap; gap: var(--wa-space-2xs); margin-top: 2px; }
    [hidden] { display: none !important; }
  </style>
  <div class="row-top">
    <div class="row-name">
      <span class="dot"></span>
      <span class="name"></span>
      <wa-badge class="bdfl-badge" variant="brand" pill hidden>BDFL</wa-badge>
      <wa-badge class="ro-badge" variant="warning" pill hidden>Read-only</wa-badge>
    </div>
  </div>
  <div class="meta invited-meta" hidden></div>
  <div class="meta ro-meta" hidden></div>
  <div class="actions" hidden>
    <wa-button class="btn-copy" size="small" appearance="outlined" variant="neutral" hidden>
      <wa-icon slot="start" name="copy"></wa-icon>Copy link
    </wa-button>
    <wa-button class="btn-replace" size="small" appearance="outlined" variant="neutral" hidden>
      <wa-icon slot="start" name="refresh-cw"></wa-icon>Replace link
    </wa-button>
    <wa-button class="btn-ro" size="small" appearance="outlined" variant="warning" hidden>
      <wa-icon slot="start" name="lock"></wa-icon>Make read-only
    </wa-button>
    <wa-button class="btn-clear-ro" size="small" appearance="outlined" variant="success" hidden>
      <wa-icon slot="start" name="unlock"></wa-icon>Undo read-only
    </wa-button>
    <wa-button class="btn-remove" size="small" appearance="outlined" variant="danger" hidden>
      <wa-icon slot="start" name="user-x"></wa-icon>Remove
    </wa-button>
  </div>
`);

export class MemberRow extends HTMLElement {
  static observedAttributes = [
    "id", "name", "is-bdfl", "is-self", "is-read-only", "is-online", "sessions",
    "invited-by-name", "read-only-by-name", "read-only-reason", "link",
    "can-replace-link", "can-set-readonly", "can-clear-readonly", "can-remove",
  ];

  private dotEl: HTMLSpanElement;
  private nameEl: HTMLSpanElement;
  private bdflBadgeEl: HTMLElement;
  private roBadgeEl: HTMLElement;
  private invitedMetaEl: HTMLDivElement;
  private roMetaEl: HTMLDivElement;
  private actionsEl: HTMLDivElement;
  private copyBtn: HTMLElement;
  private replaceBtn: HTMLElement;
  private roBtn: HTMLElement;
  private clearRoBtn: HTMLElement;
  private removeBtn: HTMLElement;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    shadow.append(renderTemplate());
    this.dotEl = shadow.querySelector(".dot")!;
    this.nameEl = shadow.querySelector(".name")!;
    this.bdflBadgeEl = shadow.querySelector(".bdfl-badge")!;
    this.roBadgeEl = shadow.querySelector(".ro-badge")!;
    this.invitedMetaEl = shadow.querySelector(".invited-meta")!;
    this.roMetaEl = shadow.querySelector(".ro-meta")!;
    this.actionsEl = shadow.querySelector(".actions")!;
    this.copyBtn = shadow.querySelector(".btn-copy")!;
    this.replaceBtn = shadow.querySelector(".btn-replace")!;
    this.roBtn = shadow.querySelector(".btn-ro")!;
    this.clearRoBtn = shadow.querySelector(".btn-clear-ro")!;
    this.removeBtn = shadow.querySelector(".btn-remove")!;

    this.copyBtn.addEventListener("click", () => {
      const link = this.getAttribute("link");
      if (link) this.emit({ kind: "copy-link", link, label: this.memberName() });
    });
    this.replaceBtn.addEventListener("click", () => {
      this.emit({ kind: "replace-link", targetId: this.memberId(), targetName: this.memberName(), isSelf: this.hasAttribute("is-self") });
    });
    this.roBtn.addEventListener("click", () => {
      this.emit({ kind: "set-readonly", targetId: this.memberId(), targetName: this.memberName() });
    });
    this.clearRoBtn.addEventListener("click", () => {
      this.emit({ kind: "clear-readonly", targetId: this.memberId() });
    });
    this.removeBtn.addEventListener("click", () => {
      this.emit({ kind: "remove-member", targetId: this.memberId(), targetName: this.memberName() });
    });
  }

  connectedCallback(): void { this.render(); }
  attributeChangedCallback(): void { this.render(); }

  private memberId(): string { return this.getAttribute("id") ?? ""; }
  private memberName(): string { return this.getAttribute("name") ?? this.memberId(); }

  private emit(detail: MemberRowAction): void {
    this.dispatchEvent(new CustomEvent<MemberRowAction>("member-action", { bubbles: true, composed: true, detail }));
  }

  private render(): void {
    const name = this.memberName();
    const isOnline = this.hasAttribute("is-online");
    const sessions = Number(this.getAttribute("sessions") ?? "0") || 0;
    const isReadOnly = this.hasAttribute("is-read-only");
    const invitedBy = this.getAttribute("invited-by-name") ?? "";
    const roBy = this.getAttribute("read-only-by-name") ?? "";
    const roReason = this.getAttribute("read-only-reason") ?? "";

    this.dotEl.classList.toggle("online", isOnline);
    this.dotEl.title = isOnline ? (sessions > 1 ? `Online (${sessions} tabs)` : "Online") : "Offline";
    this.nameEl.textContent = this.hasAttribute("is-self") ? `${name} (you)` : name;
    this.bdflBadgeEl.hidden = !this.hasAttribute("is-bdfl");
    this.roBadgeEl.hidden = !isReadOnly;

    this.invitedMetaEl.hidden = !invitedBy;
    this.invitedMetaEl.textContent = invitedBy ? `Invited by ${invitedBy}` : "";

    this.roMetaEl.hidden = !(isReadOnly && roReason);
    this.roMetaEl.textContent = roBy ? `Read-only (${roBy}): ${roReason}` : `Read-only: ${roReason}`;

    const showCopy = Boolean(this.getAttribute("link"));
    const showReplace = this.hasAttribute("can-replace-link");
    const showRo = this.hasAttribute("can-set-readonly");
    const showClearRo = this.hasAttribute("can-clear-readonly");
    const showRemove = this.hasAttribute("can-remove");

    this.copyBtn.hidden = !showCopy;
    this.replaceBtn.hidden = !showReplace;
    this.roBtn.hidden = !showRo;
    this.clearRoBtn.hidden = !showClearRo;
    this.removeBtn.hidden = !showRemove;
    this.actionsEl.hidden = !(showCopy || showReplace || showRo || showClearRo || showRemove);
  }
}

if (!customElements.get("member-row")) {
  customElements.define("member-row", MemberRow);
}

declare global {
  interface HTMLElementEventMap {
    "member-action": CustomEvent<MemberRowAction>;
  }
}
