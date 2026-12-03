import { registerIconLibrary } from "@awesome.me/webawesome/dist/components/icon/library.js";
import {
  Bot,
  Check,
  Copy,
  Lock,
  LogOut,
  Plus,
  RefreshCw,
  Shield,
  Terminal,
  Trash2,
  Unlock,
  UserPlus,
  Users,
  UserX,
  type IconNode,
} from "lucide";

/** Minimal icon set required by Patchwork core UI components (`<members-card>`, `<agent-row>`, etc.). */
export const CORE_ICONS: Readonly<Record<string, IconNode>> = {
  bot: Bot,
  check: Check,
  copy: Copy,
  lock: Lock,
  "log-out": LogOut,
  plus: Plus,
  "refresh-cw": RefreshCw,
  shield: Shield,
  terminal: Terminal,
  "trash-2": Trash2,
  unlock: Unlock,
  "user-plus": UserPlus,
  "user-x": UserX,
  users: Users,
};

const iconRegistry = new Map<string, IconNode>(Object.entries(CORE_ICONS));

export const AVAILABLE_ICONS: string[] = [...iconRegistry.keys()];

export function getAvailableIcons(): string[] {
  return [...iconRegistry.keys()];
}

/** Adds custom Lucide icons to the live registry without touching Patchwork core. */
export function addLucideIcons(icons: Record<string, IconNode>): void {
  for (const [name, node] of Object.entries(icons)) {
    const key = name.toLowerCase();
    iconRegistry.set(key, node);
    if (!AVAILABLE_ICONS.includes(key)) AVAILABLE_ICONS.push(key);
  }
}

export function iconNodeToSvg(node: IconNode): string {
  const children = node
    .map(([tag, attrs]) => {
      const serializedAttrs = Object.entries(attrs)
        .map(([key, value]) => `${key}="${String(value)}"`)
        .join(" ");
      return `<${tag} ${serializedAttrs} />`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${children}</svg>`;
}

export function resolveLucideIcon(name: string): string {
  const node = iconRegistry.get(name.toLowerCase());
  if (!node) return "";
  return `data:image/svg+xml,${encodeURIComponent(iconNodeToSvg(node))}`;
}

export function registerLucideIcons(extraIcons?: Record<string, IconNode>): void {
  if (extraIcons) addLucideIcons(extraIcons);
  registerIconLibrary("default", {
    resolver: (name) => resolveLucideIcon(name),
    mutator: (svg) => {
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "currentColor");
    },
  });
}
