import { registerIconLibrary } from "@awesome.me/webawesome/dist/components/icon/library.js";
import {
  Bell,
  Bot,
  Check,
  Copy,
  Heart,
  Home,
  Lock,
  LogOut,
  Moon,
  Plus,
  RefreshCw,
  Rocket,
  Shield,
  Sparkles,
  Sun,
  Trash2,
  Unlock,
  UserPlus,
  Users,
  UserX,
  Zap,
  type IconNode,
} from "lucide";

const LUCIDE_ICONS: Record<string, IconNode> = {
  home: Home,
  sparkles: Sparkles,
  rocket: Rocket,
  bell: Bell,
  check: Check,
  heart: Heart,
  sun: Sun,
  moon: Moon,
  zap: Zap,
  plus: Plus,
  "trash-2": Trash2,
  users: Users,
  copy: Copy,
  "refresh-cw": RefreshCw,
  shield: Shield,
  lock: Lock,
  "log-out": LogOut,
  unlock: Unlock,
  bot: Bot,
  "user-plus": UserPlus,
  "user-x": UserX,
};

export const AVAILABLE_ICONS = Object.keys(LUCIDE_ICONS);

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
  const node = LUCIDE_ICONS[name.toLowerCase()];
  if (!node) return "";
  return `data:image/svg+xml,${encodeURIComponent(iconNodeToSvg(node))}`;
}

export function registerLucideIcons(): void {
  registerIconLibrary("default", {
    resolver: (name) => resolveLucideIcon(name),
    mutator: (svg) => {
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "currentColor");
    },
  });
}
