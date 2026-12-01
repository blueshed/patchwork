import "@awesome.me/webawesome/dist/components/toast/toast.js";
import "@awesome.me/webawesome/dist/components/toast-item/toast-item.js";
import type WaToast from "@awesome.me/webawesome/dist/components/toast/toast.js";
import { observeDomDocuments } from "../core/client/dom-sync.ts";
import { registerLucideIcons } from "../core/client/icons.ts";
import "./components/hello-greeting.ts";
import "./components/summary-bar.ts";
import "./components/checklist-card.ts";
import "../core/client/members-card.ts";

registerLucideIcons();
observeDomDocuments();

const toastEl = document.querySelector<WaToast>("wa-toast");

document.addEventListener("app-toast", (event) => {
  const { message, icon, variant = "brand", duration = 5000 } = event.detail;
  void customElements.whenDefined("wa-toast").then(() =>
    toastEl?.create(message, {
      variant,
      icon,
      duration,
    }),
  );
});
