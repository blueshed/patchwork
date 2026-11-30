import "@awesome.me/webawesome/dist/components/toast/toast.js";
import "@awesome.me/webawesome/dist/components/toast-item/toast-item.js";
import "@awesome.me/webawesome/dist/components/button/button.js";
import "./hello-greeting.ts";

console.log("Hello from app.js!");

const greetingEl = document.getElementById("greeting");
const toast = document.getElementById("toast");

if (greetingEl) {
  greetingEl.setAttribute("status", "Served with Bun — app.js loaded.");
}

async function showHelloToast(message) {
  await customElements.whenDefined("wa-toast");
  toast?.create(message, {
    variant: "brand",
    duration: 5000,
  });
}

greetingEl?.addEventListener("show-toast", (event) => {
  showHelloToast(event.detail.message);
});

showHelloToast(greetingEl?.getAttribute("greeting") ?? "Hello, World!");
