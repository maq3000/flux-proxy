export interface SessionMarkPreset {
  id: string;
  color: string;
  label: string;
  shortLabel: string;
}

export const SESSION_MARK_PALETTE: SessionMarkPreset[] = [
  {
    id: "red",
    color: "#ef4444",
    label: "Красный — Ошибка / 401 / 500",
    shortLabel: "Red",
  },
  {
    id: "amber",
    color: "#f59e0b",
    label: "Янтарный — Протухший токен / Кэш",
    shortLabel: "Amber",
  },
  {
    id: "emerald",
    color: "#10b981",
    label: "Изумрудный — Эталон 200 OK",
    shortLabel: "Green",
  },
  {
    id: "sky",
    color: "#0ea5e9",
    label: "Синий — Проверка API",
    shortLabel: "Blue",
  },
  {
    id: "violet",
    color: "#8b5cf6",
    label: "Фиолетовый — Auth / Куки",
    shortLabel: "Violet",
  },
  {
    id: "fuchsia",
    color: "#d946ef",
    label: "Пурпурный — Валидация 422",
    shortLabel: "Fuchsia",
  },
  {
    id: "teal",
    color: "#14b8a6",
    label: "Бирюзовый — CDN / Passthrough",
    shortLabel: "Teal",
  },
  {
    id: "orange",
    color: "#f97316",
    label: "Оранжевый — Деградация времени",
    shortLabel: "Orange",
  },
];

const STRICT_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const VALID_MARK_PALETTE_HEX = new Set(
  SESSION_MARK_PALETTE.map((preset) => preset.color.toLowerCase())
);

/**
 * Strictly validates `markedColor` against `#RGB` / `#RRGGBB` hex colors (which also
 * covers every preset in `SESSION_MARK_PALETTE`), returning normalized lowercase hex
 * or `null` to block CSS injection in inline `style.boxShadow` / `backgroundColor`.
 */
export function sanitizeMarkedColor(color?: string | null): string | null {
  if (typeof color !== "string") return null;
  const trimmed = color.trim();
  if (!STRICT_HEX_COLOR_RE.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.toLowerCase();
  if (VALID_MARK_PALETTE_HEX.has(normalized)) {
    return normalized;
  }
  return normalized;
}

/**
 * Safely converts `#RGB` or `#RRGGBB` into `rgba(r, g, b, alpha)` for custom row fills
 * that remain legible across both Dark and Light themes.
 */
export function hexToRgba(hex?: string | null, alpha = 0.2): string | null {
  if (!hex) return null;
  const clean = hex.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return null;
}
