import "@awesome.me/webawesome/dist/components/toast/toast.js";
import "@awesome.me/webawesome/dist/components/toast-item/toast-item.js";
import type WaToast from "@awesome.me/webawesome/dist/components/toast/toast.js";
import { Bell, Heart, Home, Moon, Rocket, Sparkles, Sun, Zap } from "lucide";
import { observeDomDocuments, registerLucideIcons } from "patchwork/client";
import "patchwork/client/members-card";
import "./components/hello-greeting.ts";
import "./components/summary-bar.ts";
import "./components/checklist-card.ts";

registerLucideIcons({
  bell: Bell,
  heart: Heart,
  home: Home,
  moon: Moon,
  rocket: Rocket,
  sparkles: Sparkles,
  sun: Sun,
  zap: Zap,
});
observeDomDocuments();

const toastEl = document.querySelector<WaToast>("wa-toast");

function showToast(
  message: string,
  options: { icon?: string; variant?: "brand" | "success" | "warning" | "danger" | "neutral"; duration?: number } = {},
): void {
  const { icon, variant = "brand", duration = 5000 } = options;
  void customElements.whenDefined("wa-toast").then(() =>
    toastEl?.create(message, { variant, icon, duration }),
  );
}

document.addEventListener("app-toast", (event) => {
  const { message, icon, variant = "brand", duration = 5000 } = event.detail;
  showToast(message, { icon, variant, duration });
});

document.addEventListener("doc-error", (event) => {
  const { message } = (event as CustomEvent<{ doc?: string; message: string }>).detail;
  showToast(message, { variant: "danger" });
});
