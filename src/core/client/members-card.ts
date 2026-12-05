import "@awesome.me/webawesome/dist/components/badge/badge.js";
import "@awesome.me/webawesome/dist/components/button/button.js";
import "@awesome.me/webawesome/dist/components/dialog/dialog.js";
import "@awesome.me/webawesome/dist/components/icon/icon.js";
import "@awesome.me/webawesome/dist/components/input/input.js";
import type WaDialog from "@awesome.me/webawesome/dist/components/dialog/dialog.js";
import type WaInput from "@awesome.me/webawesome/dist/components/input/input.js";
import "./agent-row.ts";
import { renderClosedPage, type AppToastDetail } from "./dom-sync.ts";
import "./member-row.ts";
import type { MemberRowAction } from "./member-row.ts";
import { buildAgentMcpConfig } from "./helpers.ts";
import { htmlTemplate } from "./template.ts";

interface PendingReasonAction {
  kind: "set-readonly" | "remove-member";
  targetId: string;
  targetName: string;
}

const renderTemplate = htmlTemplate(`
  <style>
    :host { display: contents; }
    :host([inline]), :host([data-inline]) { display: inline-flex; align-items: center; }
    .trigger { position: fixed; top: var(--wa-space-m); right: var(--wa-space-m); z-index: 10; }
    :host([inline]) .trigger, :host([data-inline]) .trigger { position: static; top: auto; right: auto; z-index: auto; }
    .trigger-inner { display: inline-flex; align-items: center; gap: var(--wa-space-2xs); }
    .presence-dot {
      display: inline-block; width: 0.5rem; height: 0.5rem; border-radius: 9999px; flex-shrink: 0;
      background: var(--wa-color-neutral-border-normal, #cbd5e1);
    }
    .presence-dot.online {
      background: var(--wa-color-success-fill-loud, #22c55e);
      box-shadow: 0 0 0 2px var(--wa-color-success-fill-quiet, rgba(34, 197, 94, 0.2));
    }
    wa-dialog { --width: min(30rem, calc(100vw - 2 * var(--wa-space-m))); }
    .dialog-label { display: inline-flex; align-items: center; gap: var(--wa-space-xs); flex-wrap: wrap; }
    .banner {
      margin-bottom: var(--wa-space-s); padding: var(--wa-space-xs) var(--wa-space-s);
      border-radius: var(--wa-border-radius-m); background: var(--wa-color-warning-fill-quiet, #fef3c7);
      color: var(--wa-color-text-normal); font-size: var(--wa-font-size-s);
    }
    .list { display: flex; flex-direction: column; gap: var(--wa-space-xs); }
    .reason-box {
      margin-top: var(--wa-space-s); padding: var(--wa-space-s);
      border: 1px solid var(--wa-color-surface-border); border-radius: var(--wa-border-radius-m);
      display: flex; flex-direction: column; gap: var(--wa-space-xs);
    }
    .reason-label { font-size: var(--wa-font-size-s); font-weight: 600; }
    .inline-form { display: flex; gap: var(--wa-space-xs); margin-top: var(--wa-space-s); }
    .reason-box .inline-form { margin-top: 0; }
    .inline-form wa-input, .reason-box wa-input { flex: 1; }
    .section { margin-top: var(--wa-space-m); padding-top: var(--wa-space-m); border-top: 1px solid var(--wa-color-surface-border); }
    .section-title {
      display: inline-flex; align-items: center; gap: var(--wa-space-xs);
      font-size: var(--wa-font-size-s); font-weight: 600; margin-bottom: var(--wa-space-xs);
      color: var(--wa-color-text-normal);
    }
    .empty { margin: 0; font-size: var(--wa-font-size-s); color: var(--wa-color-text-quiet); }
    [hidden] { display: none !important; }
  </style>
  <wa-button class="trigger" part="trigger" size="small" appearance="outlined" pill hidden>
    <wa-icon slot="start" name="users"></wa-icon>
    <span class="trigger-inner">
      <span class="presence-dot"></span>
      <span class="trigger-label">Members</span>
      <wa-badge class="trigger-count" variant="neutral" pill></wa-badge>
    </span>
  </wa-button>
  <wa-dialog label="Members" light-dismiss>
    <div slot="label" class="dialog-label">
      <wa-icon name="users"></wa-icon>
      <span>Members</span>
      <wa-badge class="viewer-badge" variant="neutral" pill></wa-badge>
    </div>
    <div class="banner" hidden></div>
    <div class="list"><slot name="members"></slot></div>
    <form class="reason-box" hidden>
      <div class="reason-label"></div>
      <div class="inline-form">
        <wa-input class="reason-input" size="small" placeholder="Say why..."></wa-input>
        <wa-button type="submit" size="small" variant="danger">Confirm</wa-button>
        <wa-button class="reason-cancel" type="button" size="small" appearance="outlined">Cancel</wa-button>
      </div>
    </form>
    <form class="inline-form invite-form">
      <wa-input class="invite-input" size="small" placeholder="Invite member by name..."></wa-input>
      <wa-button type="submit" size="small" variant="brand">
        <wa-icon name="user-plus" label="Invite"></wa-icon>
      </wa-button>
    </form>
    <div class="section agents-section">
      <div class="section-title"><wa-icon name="bot"></wa-icon><span class="agents-title"></span></div>
      <div class="list"><slot name="agents"></slot></div>
      <p class="empty agents-empty">No agent links yet.</p>
      <form class="inline-form agent-form">
        <wa-input class="agent-input" size="small" placeholder="New agent link label..."></wa-input>
        <wa-button type="submit" size="small" variant="brand">
          <wa-icon name="plus" label="Create agent link"></wa-icon>
        </wa-button>
      </form>
    </div>
    <div slot="footer">
      <wa-button class="sign-out" size="small" appearance="outlined" variant="neutral">
        <wa-icon slot="start" name="log-out"></wa-icon>Sign out
      </wa-button>
    </div>
  </wa-dialog>
`);

export class MembersCard extends HTMLElement {
  static observedAttributes = [
    "viewer-id", "viewer-name", "viewer-is-bdfl", "viewer-is-agent",
    "viewer-agent-label", "viewer-read-only", "viewer-read-only-reason",
    "active-count", "can-invite", "can-create-agent", "own-agent-count", "max-agent-links",
  ];

  private triggerDotEl: HTMLSpanElement;
  private triggerLabelEl: HTMLSpanElement;
  private triggerCountEl: HTMLElement;
  private triggerBtnEl: HTMLElement;
  private dialogEl: WaDialog;
  private viewerBadgeEl: HTMLElement;
  private bannerEl: HTMLDivElement;
  private reasonBoxEl: HTMLFormElement;
  private reasonLabelEl: HTMLDivElement;
  private reasonInputEl: WaInput;
  private inviteFormEl: HTMLFormElement;
  private inviteInputEl: WaInput;
  private agentsSectionEl: HTMLDivElement;
  private agentsTitleEl: HTMLSpanElement;
  private agentsEmptyEl: HTMLElement;
  private agentFormEl: HTMLFormElement;
  private agentInputEl: WaInput;
  private pendingReason: PendingReasonAction | null = null;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    shadow.append(renderTemplate());

    this.triggerBtnEl = shadow.querySelector(".trigger")!;
    this.triggerDotEl = shadow.querySelector(".presence-dot")!;
    this.triggerLabelEl = shadow.querySelector(".trigger-label")!;
    this.triggerCountEl = shadow.querySelector(".trigger-count")!;
    this.dialogEl = shadow.querySelector("wa-dialog") as WaDialog;
    this.viewerBadgeEl = shadow.querySelector(".viewer-badge")!;
    this.bannerEl = shadow.querySelector(".banner")!;
    this.reasonBoxEl = shadow.querySelector(".reason-box")!;
    this.reasonLabelEl = shadow.querySelector(".reason-label")!;
    this.reasonInputEl = shadow.querySelector(".reason-input") as WaInput;
    this.inviteFormEl = shadow.querySelector(".invite-form")!;
    this.inviteInputEl = shadow.querySelector(".invite-input") as WaInput;
    this.agentsSectionEl = shadow.querySelector(".agents-section")!;
    this.agentsTitleEl = shadow.querySelector(".agents-title")!;
    this.agentsEmptyEl = shadow.querySelector(".agents-empty")!;
    this.agentFormEl = shadow.querySelector(".agent-form")!;
    this.agentInputEl = shadow.querySelector(".agent-input") as WaInput;

    this.triggerBtnEl.addEventListener("click", () => { this.dialogEl.open = true; });
    this.dialogEl.addEventListener("wa-after-hide", () => this.clearReason());
    shadow.querySelector(".reason-cancel")?.addEventListener("click", () => this.clearReason());
    this.reasonBoxEl.addEventListener("submit", (e) => { e.preventDefault(); void this.submitReason(); });
    this.inviteFormEl.addEventListener("submit", (e) => { e.preventDefault(); void this.handleInvite(); });
    this.agentFormEl.addEventListener("submit", (e) => { e.preventDefault(); void this.handleCreateAgent(); });
    shadow.querySelector(".sign-out")?.addEventListener("click", () => {
      void fetch("/auth/logout", { method: "POST" }).then(() => { location.href = "/"; });
    });

    for (const slot of shadow.querySelectorAll("slot")) {
      slot.addEventListener("slotchange", () => this.render());
    }
    this.addEventListener("member-action", (e) => { void this.handleRowAction(e.detail); });
  }

  connectedCallback(): void { this.render(); }
  attributeChangedCallback(): void { this.render(); }

  private clearReason(): void {
    this.pendingReason = null;
    this.reasonBoxEl.hidden = true;
  }

  private toast(message: string, variant: AppToastDetail["variant"] = "brand", icon = "users"): void {
    document.dispatchEvent(new CustomEvent<AppToastDetail>("app-toast", { detail: { message, variant, icon } }));
  }

  private async copyLink(path: string, label: string): Promise<void> {
    const fullUrl = new URL(path, location.origin).toString();
    try {
      await navigator.clipboard.writeText(fullUrl);
      this.toast(`Copied ${label} link`, "success", "copy");
    } catch {
      this.toast(fullUrl, "neutral", "copy");
    }
  }

  private async runAction(payload: Record<string, unknown>): Promise<{ ok?: boolean; id?: string; link?: string; error?: string }> {
    const res = await fetch("/auth/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = (await res.json()) as { ok?: boolean; id?: string; link?: string; error?: string };
    if (!res.ok) this.toast(data.error ?? "Action failed", "danger", "lock");
    return data;
  }

  private async handleRowAction(action: MemberRowAction): Promise<void> {
    switch (action.kind) {
      case "copy-link":
        await this.copyLink(action.link, action.label);
        return;
      case "copy-mcp-config": {
        const config = buildAgentMcpConfig(location.origin, action.link, action.label);
        try {
          await navigator.clipboard.writeText(config);
          this.toast(`Copied MCP config for "${action.label}"`, "success", "terminal");
        } catch {
          this.toast(config, "neutral", "terminal");
        }
        return;
      }
      case "replace-link": {
        const res = await this.runAction({ kind: "replace-link", targetId: action.targetId });
        if (res.ok && res.link) {
          if (action.isSelf) {
            renderClosedPage("Your sign-in link was replaced. Open your new link to sign back in.", res.link);
          } else {
            await this.copyLink(res.link, `${action.targetName}'s new`);
          }
        }
        return;
      }
      case "set-readonly":
      case "remove-member":
        this.pendingReason = action;
        this.reasonLabelEl.textContent = action.kind === "remove-member"
          ? `Why are you removing ${action.targetName}?`
          : `Why are you making ${action.targetName} read-only?`;
        this.reasonInputEl.value = "";
        this.reasonBoxEl.hidden = false;
        this.reasonInputEl.focus();
        return;
      case "clear-readonly":
        await this.runAction({ kind: "clear-readonly", targetId: action.targetId });
        return;
      case "revoke-agent":
        await this.runAction({ kind: "revoke-agent", agentId: action.agentId });
        return;
    }
  }

  private async handleInvite(): Promise<void> {
    const name = (this.inviteInputEl.value ?? "").trim();
    if (!name) return;
    this.inviteInputEl.value = "";
    const res = await this.runAction({ kind: "invite", name });
    if (res.ok && res.link) await this.copyLink(res.link, name);
  }

  private async handleCreateAgent(): Promise<void> {
    const label = (this.agentInputEl.value ?? "").trim();
    if (!label) return;
    this.agentInputEl.value = "";
    const res = await this.runAction({ kind: "create-agent", label });
    if (res.ok && res.link) await this.copyLink(res.link, `agent "${label}"`);
  }

  private async submitReason(): Promise<void> {
    if (!this.pendingReason) return;
    const reason = (this.reasonInputEl.value ?? "").trim();
    if (!reason) {
      this.toast("A reason is required", "warning", "lock");
      return;
    }
    const { kind, targetId } = this.pendingReason;
    this.clearReason();
    await this.runAction({ kind, targetId, reason });
  }

  private render(): void {
    const viewerId = this.getAttribute("viewer-id");
    this.triggerBtnEl.hidden = !viewerId;
    if (!viewerId) return;

    const viewerName = this.getAttribute("viewer-name") ?? "";
    const viewerIsBdfl = this.hasAttribute("viewer-is-bdfl");
    const viewerIsAgent = this.hasAttribute("viewer-is-agent");
    const viewerAgentLabel = this.getAttribute("viewer-agent-label") ?? "";
    const viewerReadOnly = this.hasAttribute("viewer-read-only");
    const viewerReadOnlyReason = this.getAttribute("viewer-read-only-reason") ?? "";

    const memberCount = [...this.children].filter((el) => el.getAttribute("slot") === "members").length;
    const agentCount = [...this.children].filter((el) => el.getAttribute("slot") === "agents").length;
    const activeCount = Number(this.getAttribute("active-count") ?? "0") || 0;

    this.triggerDotEl.classList.toggle("online", activeCount > 0);
    this.triggerDotEl.title = `${activeCount} of ${memberCount} online`;
    this.triggerLabelEl.textContent = viewerName || "Members";
    this.triggerCountEl.textContent = activeCount > 0 ? `${activeCount}/${memberCount}` : String(memberCount);
    this.triggerCountEl.setAttribute("variant", activeCount > 0 ? "success" : "neutral");
    this.triggerBtnEl.setAttribute("variant", viewerReadOnly ? "warning" : "neutral");

    this.viewerBadgeEl.textContent = viewerIsAgent
      ? `${viewerName} (agent: ${viewerAgentLabel})`
      : viewerIsBdfl ? `${viewerName} · BDFL` : viewerName;

    if (viewerReadOnly) {
      this.bannerEl.hidden = false;
      this.bannerEl.textContent = viewerReadOnlyReason ? `You are read-only: ${viewerReadOnlyReason}` : "You are read-only.";
    } else if (viewerIsAgent) {
      this.bannerEl.hidden = false;
      this.bannerEl.textContent = "Signed in via agent link — acts as your member, cannot change the group.";
    } else {
      this.bannerEl.hidden = true;
    }

    this.inviteFormEl.hidden = !this.hasAttribute("can-invite");
    const ownCount = this.getAttribute("own-agent-count") ?? "0";
    const maxAgents = this.getAttribute("max-agent-links") ?? "10";
    this.agentsSectionEl.hidden = viewerIsAgent;
    this.agentsTitleEl.textContent = `Agent Links (${ownCount} / ${maxAgents})`;
    this.agentsEmptyEl.hidden = agentCount > 0;
    this.agentFormEl.hidden = !this.hasAttribute("can-create-agent");
  }
}

if (!customElements.get("members-card")) {
  customElements.define("members-card", MembersCard);
}
