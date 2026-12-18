import { useCallback, useEffect, useState } from "react";

export type Theme = "paper" | "obsidian";
export const THEME_STORAGE_KEY = "tokledger-theme";

function isDarkValue(value: string | null): boolean {
  return value === "obsidian" || value === "ink";
}

function readInitialTheme(): Theme {
  if (typeof document !== "undefined" && isDarkValue(document.documentElement.dataset.theme ?? null)) return "obsidian";
  try {
    if (typeof localStorage !== "undefined" && isDarkValue(localStorage.getItem(THEME_STORAGE_KEY))) return "obsidian";
  } catch {
    // Storage can be blocked; fall back to Paper.
  }
  return "paper";
}

/** Paper (light) is the default; Obsidian (dark) is opt-in and persisted in localStorage. */
export function useTheme(): { theme: Theme; setTheme: (theme: Theme) => void } {
  const [theme, setThemeState] = useState<Theme>(readInitialTheme);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme === "obsidian" ? "dark" : "light";
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = theme === "obsidian" ? "#0B0B0D" : "#FAF8F5";
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore persistence failures.
    }
  }, [theme]);

  const setTheme = useCallback((next: Theme) => setThemeState(next), []);
  return { theme, setTheme };
}
