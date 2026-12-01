import "@awesome.me/webawesome/dist/components/badge/badge.js";
import "@awesome.me/webawesome/dist/components/button/button.js";
import "@awesome.me/webawesome/dist/components/dialog/dialog.js";
import "@awesome.me/webawesome/dist/components/icon/icon.js";
import "@awesome.me/webawesome/dist/components/input/input.js";
import type WaDialog from "@awesome.me/webawesome/dist/components/dialog/dialog.js";
import type WaInput from "@awesome.me/webawesome/dist/components/input/input.js";
import { renderClosedPage, type AppToastDetail } from "../dom-sync.ts";

interface PendingReasonAction {
  kind: "set-readonly" | "remove-member";
  targetId: string;
  targetName: string;
}

export class MembersCard extends HTMLElement {
  private triggerDotEl: HTMLSpanElement;
  private triggerLabelEl: HTMLSpanElement;
  private triggerCountEl: HTMLElement;
  private triggerBtnEl: HTMLElement;
  private dialogEl: WaDialog;
  private viewerBadgeEl: HTMLElement;
  private bannerEl: HTMLDivElement;
  private membersListEl: HTMLDivElement;
  private reasonBoxEl: HTMLFormElement;
  private reasonLabelEl: HTMLDivElement;
  private reasonInputEl: WaInput;
  private inviteFormEl: HTMLFormElement;
  private inviteInputEl: WaInput;
  private agentsSectionEl: HTMLDivElement;
  private agentsTitleEl: HTMLSpanElement;
  private agentsListEl: HTMLDivElement;
  private agentFormEl: HTMLFormElement;
  private agentInputEl: WaInput;
  private observer: MutationObserver;
  private pendingReason: PendingReasonAction | null = null;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        display: contents;
      }

      .trigger {
        position: fixed;
        top: var(--wa-space-m);
        right: var(--wa-space-m);
        z-index: 10;
      }

      .trigger-inner {
        display: inline-flex;
        align-items: center;
        gap: var(--wa-space-2xs);
      }

      .presence-dot {
        display: inline-block;
        width: 0.5rem;
        height: 0.5rem;
        border-radius: 9999px;
        flex-shrink: 0;
        background: var(--wa-color-neutral-border-normal, #cbd5e1);
      }

      .presence-dot.online {
        background: var(--wa-color-success-fill-loud, #22c55e);
        box-shadow: 0 0 0 2px var(--wa-color-success-fill-quiet, rgba(34, 197, 94, 0.2));
      }

      wa-dialog {
        --width: min(30rem, calc(100vw - 2 * var(--wa-space-m)));
      }

      .dialog-label {
        display: inline-flex;
        align-items: center;
        gap: var(--wa-space-xs);
        flex-wrap: wrap;
      }

      .banner {
        margin-bottom: var(--wa-space-s);
        padding: var(--wa-space-xs) var(--wa-space-s);
        border-radius: var(--wa-border-radius-m);
        background: var(--wa-color-warning-fill-quiet, #fef3c7);
        color: var(--wa-color-text-normal);
        font-size: var(--wa-font-size-s);
      }

      .list {
        display: flex;
        flex-direction: column;
        gap: var(--wa-space-xs);
      }

      .row {
        display: flex;
        flex-direction: column;
        gap: var(--wa-space-2xs);
        padding: var(--wa-space-xs) var(--wa-space-s);
        border: 1px solid var(--wa-color-surface-border);
        border-radius: var(--wa-border-radius-m);
      }

      .row-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--wa-space-xs);
        flex-wrap: wrap;
      }

      .row-name {
        display: inline-flex;
        align-items: center;
        gap: var(--wa-space-2xs);
        font-weight: 600;
        color: var(--wa-color-text-normal);
      }

      .meta {
        font-size: var(--wa-font-size-xs);
        color: var(--wa-color-text-quiet);
      }

      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--wa-space-2xs);
        margin-top: 2px;
      }

      .reason-box {
        margin-top: var(--wa-space-s);
        padding: var(--wa-space-s);
        border: 1px solid var(--wa-color-surface-border);
        border-radius: var(--wa-border-radius-m);
        display: flex;
        flex-direction: column;
        gap: var(--wa-space-xs);
      }

      .reason-label {
        font-size: var(--wa-font-size-s);
        font-weight: 600;
      }

      .inline-form {
        display: flex;
        gap: var(--wa-space-xs);
        margin-top: var(--wa-space-s);
      }

      .inline-form wa-input,
      .reason-box wa-input {
        flex: 1;
      }

      .section {
        margin-top: var(--wa-space-m);
        padding-top: var(--wa-space-m);
        border-top: 1px solid var(--wa-color-surface-border);
      }

      .section-title {
        display: inline-flex;
        align-items: center;
        gap: var(--wa-space-xs);
        font-size: var(--wa-font-size-s);
        font-weight: 600;
        margin-bottom: var(--wa-space-xs);
        color: var(--wa-color-text-normal);
      }

      .empty {
        margin: 0;
        font-size: var(--wa-font-size-s);
        color: var(--wa-color-text-quiet);
      }

      [hidden] {
        display: none !important;
      }
    `;

    this.triggerBtnEl = document.createElement("wa-button");
    this.triggerBtnEl.className = "trigger";
    this.triggerBtnEl.setAttribute("size", "small");
    this.triggerBtnEl.setAttribute("appearance", "outlined");
    this.triggerBtnEl.setAttribute("pill", "");
    this.triggerBtnEl.hidden = true;

    const triggerIcon = document.createElement("wa-icon");
    triggerIcon.setAttribute("slot", "start");
    triggerIcon.setAttribute("name", "users");

    const triggerInner = document.createElement("span");
    triggerInner.className = "trigger-inner";
    this.triggerDotEl = document.createElement("span");
    this.triggerDotEl.className = "presence-dot";
    this.triggerLabelEl = document.createElement("span");
    this.triggerLabelEl.textContent = "Members";
    this.triggerCountEl = document.createElement("wa-badge");
    this.triggerCountEl.setAttribute("variant", "neutral");
    this.triggerCountEl.setAttribute("pill", "");
    triggerInner.append(
      this.triggerDotEl,
      this.triggerLabelEl,
      this.triggerCountEl,
    );

    this.triggerBtnEl.append(triggerIcon, triggerInner);
    this.triggerBtnEl.addEventListener("click", () => {
      this.dialogEl.open = true;
    });

    this.dialogEl = document.createElement("wa-dialog") as WaDialog;
    this.dialogEl.setAttribute("label", "Members");
    this.dialogEl.setAttribute("light-dismiss", "");
    this.dialogEl.addEventListener("wa-after-hide", () => {
      this.pendingReason = null;
      this.reasonBoxEl.hidden = true;
    });

    const dialogLabel = document.createElement("div");
    dialogLabel.slot = "label";
    dialogLabel.className = "dialog-label";
    const usersIcon = document.createElement("wa-icon");
    usersIcon.setAttribute("name", "users");
    const titleSpan = document.createElement("span");
    titleSpan.textContent = "Members";
    this.viewerBadgeEl = document.createElement("wa-badge");
    this.viewerBadgeEl.setAttribute("variant", "neutral");
    this.viewerBadgeEl.setAttribute("pill", "");
    dialogLabel.append(usersIcon, titleSpan, this.viewerBadgeEl);

    this.bannerEl = document.createElement("div");
    this.bannerEl.className = "banner";
    this.bannerEl.hidden = true;

    this.membersListEl = document.createElement("div");
    this.membersListEl.className = "list";

    this.reasonBoxEl = document.createElement("form");
    this.reasonBoxEl.className = "reason-box";
    this.reasonBoxEl.hidden = true;
    this.reasonLabelEl = document.createElement("div");
    this.reasonLabelEl.className = "reason-label";
    const reasonRow = document.createElement("div");
    reasonRow.className = "inline-form";
    reasonRow.style.marginTop = "0";
    this.reasonInputEl = document.createElement("wa-input") as WaInput;
    this.reasonInputEl.setAttribute("size", "small");
    this.reasonInputEl.setAttribute("placeholder", "Say why...");
    const reasonConfirm = document.createElement("wa-button");
    reasonConfirm.setAttribute("type", "submit");
    reasonConfirm.setAttribute("size", "small");
    reasonConfirm.setAttribute("variant", "danger");
    reasonConfirm.textContent = "Confirm";
    const reasonCancel = document.createElement("wa-button");
    reasonCancel.setAttribute("type", "button");
    reasonCancel.setAttribute("size", "small");
    reasonCancel.setAttribute("appearance", "outlined");
    reasonCancel.textContent = "Cancel";
    reasonCancel.addEventListener("click", () => {
      this.pendingReason = null;
      this.reasonBoxEl.hidden = true;
    });
    reasonRow.append(this.reasonInputEl, reasonConfirm, reasonCancel);
    this.reasonBoxEl.append(this.reasonLabelEl, reasonRow);
    this.reasonBoxEl.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.submitPendingReason();
    });

    this.inviteFormEl = document.createElement("form");
    this.inviteFormEl.className = "inline-form";
    this.inviteInputEl = document.createElement("wa-input") as WaInput;
    this.inviteInputEl.setAttribute("size", "small");
    this.inviteInputEl.setAttribute("placeholder", "Invite member by name...");
    const inviteBtn = document.createElement("wa-button");
    inviteBtn.setAttribute("type", "submit");
    inviteBtn.setAttribute("size", "small");
    inviteBtn.setAttribute("variant", "brand");
    const inviteIcon = document.createElement("wa-icon");
    inviteIcon.setAttribute("name", "user-plus");
    inviteIcon.setAttribute("label", "Invite");
    inviteBtn.append(inviteIcon);
    this.inviteFormEl.append(this.inviteInputEl, inviteBtn);
    this.inviteFormEl.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.handleInvite();
    });

    this.agentsSectionEl = document.createElement("div");
    this.agentsSectionEl.className = "section";
    const agentsHeader = document.createElement("div");
    agentsHeader.className = "section-title";
    const botIcon = document.createElement("wa-icon");
    botIcon.setAttribute("name", "bot");
    this.agentsTitleEl = document.createElement("span");
    agentsHeader.append(botIcon, this.agentsTitleEl);

    this.agentsListEl = document.createElement("div");
    this.agentsListEl.className = "list";

    this.agentFormEl = document.createElement("form");
    this.agentFormEl.className = "inline-form";
    this.agentInputEl = document.createElement("wa-input") as WaInput;
    this.agentInputEl.setAttribute("size", "small");
    this.agentInputEl.setAttribute("placeholder", "New agent link label...");
    const agentBtn = document.createElement("wa-button");
    agentBtn.setAttribute("type", "submit");
    agentBtn.setAttribute("size", "small");
    agentBtn.setAttribute("variant", "brand");
    const plusIcon = document.createElement("wa-icon");
    plusIcon.setAttribute("name", "plus");
    plusIcon.setAttribute("label", "Create agent link");
    agentBtn.append(plusIcon);
    this.agentFormEl.append(this.agentInputEl, agentBtn);
    this.agentFormEl.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.handleCreateAgent();
    });

    this.agentsSectionEl.append(
      agentsHeader,
      this.agentsListEl,
      this.agentFormEl,
    );

    const hiddenMembersSlot = document.createElement("slot");
    hiddenMembersSlot.name = "members";
    hiddenMembersSlot.hidden = true;
    const hiddenAgentsSlot = document.createElement("slot");
    hiddenAgentsSlot.name = "agents";
    hiddenAgentsSlot.hidden = true;

    const footer = document.createElement("div");
    footer.slot = "footer";
    const signOutBtn = this.makeActionButton("Sign out", "log-out", () => {
      void (async () => {
        await fetch("/auth/logout", { method: "POST" });
        location.href = "/";
      })();
    });
    footer.append(signOutBtn);

    this.dialogEl.append(
      dialogLabel,
      this.bannerEl,
      this.membersListEl,
      this.reasonBoxEl,
      this.inviteFormEl,
      this.agentsSectionEl,
      footer,
    );

    shadow.append(
      style,
      this.triggerBtnEl,
      this.dialogEl,
      hiddenMembersSlot,
      hiddenAgentsSlot,
    );

    this.observer = new MutationObserver(() => this.render());
  }

  connectedCallback(): void {
    this.observer.observe(this, {
      attributes: true,
      childList: true,
      subtree: true,
    });
    this.render();
  }

  disconnectedCallback(): void {
    this.observer.disconnect();
  }

  private toast(
    message: string,
    variant: AppToastDetail["variant"] = "brand",
    icon = "users",
  ): void {
    document.dispatchEvent(
      new CustomEvent<AppToastDetail>("app-toast", {
        detail: { message, variant, icon },
      }),
    );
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

  private async runAction(
    payload: Record<string, unknown>,
  ): Promise<{ ok?: boolean; id?: string; link?: string; error?: string }> {
    const res = await fetch("/auth/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      id?: string;
      link?: string;
      error?: string;
    };
    if (!res.ok) {
      this.toast(data.error ?? "Action failed", "danger", "lock");
    }
    return data;
  }

  private async handleInvite(): Promise<void> {
    const name = (this.inviteInputEl.value ?? "").trim();
    if (!name) return;
    this.inviteInputEl.value = "";
    const res = await this.runAction({ kind: "invite", name });
    if (res.ok && res.link) {
      await this.copyLink(res.link, name);
    }
  }

  private async handleCreateAgent(): Promise<void> {
    const label = (this.agentInputEl.value ?? "").trim();
    if (!label) return;
    this.agentInputEl.value = "";
    const res = await this.runAction({ kind: "create-agent", label });
    if (res.ok && res.link) {
      await this.copyLink(res.link, `agent "${label}"`);
    }
  }

  private promptReason(action: PendingReasonAction): void {
    this.pendingReason = action;
    this.reasonLabelEl.textContent =
      action.kind === "remove-member"
        ? `Why are you removing ${action.targetName}?`
        : `Why are you making ${action.targetName} read-only?`;
    this.reasonInputEl.value = "";
    this.reasonBoxEl.hidden = false;
    this.reasonInputEl.focus();
  }

  private async submitPendingReason(): Promise<void> {
    if (!this.pendingReason) return;
    const reason = (this.reasonInputEl.value ?? "").trim();
    if (!reason) {
      this.toast("A reason is required", "warning", "lock");
      return;
    }
    const { kind, targetId } = this.pendingReason;
    this.pendingReason = null;
    this.reasonBoxEl.hidden = true;
    await this.runAction({ kind, targetId, reason });
  }

  private makeActionButton(
    label: string,
    iconName: string,
    onClick: () => void,
    variant: string = "neutral",
  ): HTMLElement {
    const btn = document.createElement("wa-button");
    btn.setAttribute("size", "small");
    btn.setAttribute("appearance", "outlined");
    btn.setAttribute("variant", variant);
    const icon = document.createElement("wa-icon");
    icon.setAttribute("slot", "start");
    icon.setAttribute("name", iconName);
    btn.append(icon, document.createTextNode(label));
    btn.addEventListener("click", onClick);
    return btn;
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
    const viewerReadOnlyReason =
      this.getAttribute("viewer-read-only-reason") ?? "";

    const memberEls = [...this.children].filter(
      (el) => el.getAttribute("slot") === "members",
    );
    const agentEls = [...this.children].filter(
      (el) => el.getAttribute("slot") === "agents",
    );

    const onlineCount = Number(this.getAttribute("online-count") ?? "0") || 0;
    this.triggerDotEl.classList.toggle("online", onlineCount > 0);
    this.triggerDotEl.title = `${onlineCount} of ${memberEls.length} online`;
    this.triggerLabelEl.textContent = viewerName || "Members";
    this.triggerCountEl.textContent =
      onlineCount > 0
        ? `${onlineCount}/${memberEls.length}`
        : String(memberEls.length);
    this.triggerCountEl.setAttribute(
      "variant",
      onlineCount > 0 ? "success" : "neutral",
    );
    this.triggerBtnEl.setAttribute(
      "variant",
      viewerReadOnly ? "warning" : "neutral",
    );

    this.viewerBadgeEl.textContent = viewerIsAgent
      ? `${viewerName} (agent: ${viewerAgentLabel})`
      : viewerIsBdfl
        ? `${viewerName} · BDFL`
        : viewerName;

    if (viewerReadOnly) {
      this.bannerEl.hidden = false;
      this.bannerEl.textContent = viewerReadOnlyReason
        ? `You are read-only: ${viewerReadOnlyReason}`
        : "You are read-only.";
    } else if (viewerIsAgent) {
      this.bannerEl.hidden = false;
      this.bannerEl.textContent =
        "Signed in via agent link — acts as your member, cannot change the group.";
    } else {
      this.bannerEl.hidden = true;
    }

    this.membersListEl.innerHTML = "";
    for (const el of memberEls) {
      const id = el.getAttribute("id") ?? "";
      const name = el.getAttribute("name") ?? id;
      const isBdfl = el.hasAttribute("is-bdfl");
      const isSelf = el.hasAttribute("is-self");
      const isReadOnly = el.hasAttribute("is-read-only");
      const invitedByName = el.getAttribute("invited-by-name") ?? "";
      const readOnlyByName = el.getAttribute("read-only-by-name") ?? "";
      const readOnlyReason = el.getAttribute("read-only-reason") ?? "";
      const link = el.getAttribute("link") ?? "";

      const row = document.createElement("div");
      row.className = "row";

      const top = document.createElement("div");
      top.className = "row-top";

      const isOnline = el.hasAttribute("online");
      const sessions = Number(el.getAttribute("sessions") ?? "0") || 0;

      const nameWrap = document.createElement("div");
      nameWrap.className = "row-name";
      const dot = document.createElement("span");
      dot.className = isOnline ? "presence-dot online" : "presence-dot";
      dot.title = isOnline
        ? sessions > 1
          ? `Online (${sessions} tabs)`
          : "Online"
        : "Offline";
      nameWrap.append(dot, document.createTextNode(isSelf ? `${name} (you)` : name));

      if (isBdfl) {
        const b = document.createElement("wa-badge");
        b.setAttribute("variant", "brand");
        b.setAttribute("pill", "");
        b.textContent = "BDFL";
        nameWrap.append(b);
      }
      if (isReadOnly) {
        const b = document.createElement("wa-badge");
        b.setAttribute("variant", "warning");
        b.setAttribute("pill", "");
        b.textContent = "Read-only";
        nameWrap.append(b);
      }

      top.append(nameWrap);
      row.append(top);

      if (invitedByName) {
        const meta = document.createElement("div");
        meta.className = "meta";
        meta.textContent = `Invited by ${invitedByName}`;
        row.append(meta);
      }

      if (isReadOnly && readOnlyReason) {
        const meta = document.createElement("div");
        meta.className = "meta";
        meta.textContent = readOnlyByName
          ? `Read-only (${readOnlyByName}): ${readOnlyReason}`
          : `Read-only: ${readOnlyReason}`;
        row.append(meta);
      }

      const actions = document.createElement("div");
      actions.className = "actions";

      if (link) {
        actions.append(
          this.makeActionButton("Copy link", "copy", () => {
            void this.copyLink(link, name);
          }),
        );
      }

      if (el.hasAttribute("can-replace-link")) {
        actions.append(
          this.makeActionButton("Replace link", "refresh-cw", () => {
            void (async () => {
              const res = await this.runAction({
                kind: "replace-link",
                targetId: id,
              });
              if (res.ok && res.link) {
                if (isSelf) {
                  renderClosedPage(
                    "Your sign-in link was replaced. Open your new link to sign back in.",
                    res.link,
                  );
                } else {
                  await this.copyLink(res.link, `${name}'s new`);
                }
              }
            })();
          }),
        );
      }

      if (el.hasAttribute("can-set-readonly")) {
        actions.append(
          this.makeActionButton(
            "Make read-only",
            "lock",
            () =>
              this.promptReason({
                kind: "set-readonly",
                targetId: id,
                targetName: name,
              }),
            "warning",
          ),
        );
      }

      if (el.hasAttribute("can-clear-readonly")) {
        actions.append(
          this.makeActionButton(
            "Undo read-only",
            "unlock",
            () => {
              void this.runAction({ kind: "clear-readonly", targetId: id });
            },
            "success",
          ),
        );
      }

      if (el.hasAttribute("can-remove")) {
        actions.append(
          this.makeActionButton(
            "Remove",
            "user-x",
            () =>
              this.promptReason({
                kind: "remove-member",
                targetId: id,
                targetName: name,
              }),
            "danger",
          ),
        );
      }

      if (actions.childElementCount > 0) {
        row.append(actions);
      }

      this.membersListEl.append(row);
    }

    this.inviteFormEl.hidden = !this.hasAttribute("can-invite");

    const ownCount = this.getAttribute("own-agent-count") ?? "0";
    const maxAgents = this.getAttribute("max-agent-links") ?? "10";
    this.agentsSectionEl.hidden = viewerIsAgent;
    this.agentsTitleEl.textContent = `Agent Links (${ownCount} / ${maxAgents})`;
    this.agentFormEl.hidden = !this.hasAttribute("can-create-agent");

    this.agentsListEl.innerHTML = "";
    if (agentEls.length === 0) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "No agent links yet.";
      this.agentsListEl.append(empty);
    } else {
      for (const el of agentEls) {
        const id = el.getAttribute("id") ?? "";
        const label = el.getAttribute("label") ?? "Agent";
        const ownerName = el.getAttribute("owner-name") ?? "";
        const link = el.getAttribute("link") ?? "";

        const row = document.createElement("div");
        row.className = "row";

        const top = document.createElement("div");
        top.className = "row-top";
        const agentOnline = el.hasAttribute("online");
        const nameWrap = document.createElement("div");
        nameWrap.className = "row-name";
        const dot = document.createElement("span");
        dot.className = agentOnline ? "presence-dot online" : "presence-dot";
        dot.title = agentOnline ? "Online" : "Offline";
        nameWrap.append(
          dot,
          document.createTextNode(
            viewerIsBdfl && ownerName && ownerName !== viewerName
              ? `${label} (${ownerName})`
              : label,
          ),
        );
        top.append(nameWrap);
        row.append(top);

        const actions = document.createElement("div");
        actions.className = "actions";
        if (link) {
          actions.append(
            this.makeActionButton("Copy link", "copy", () => {
              void this.copyLink(link, `agent "${label}"`);
            }),
          );
        }
        if (el.hasAttribute("can-revoke")) {
          actions.append(
            this.makeActionButton(
              "Revoke",
              "trash-2",
              () => {
                void this.runAction({ kind: "revoke-agent", agentId: id });
              },
              "danger",
            ),
          );
        }
        row.append(actions);
        this.agentsListEl.append(row);
      }
    }
  }
}

if (!customElements.get("members-card")) {
  customElements.define("members-card", MembersCard);
}
