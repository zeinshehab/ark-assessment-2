"use strict";
/* Light/dark theme. Loaded in <head> without defer, so a saved choice is applied before the first paint (no flash
   of the wrong theme). Without a saved choice the page follows the operating system (app.css: color-scheme +
   light-dark()). The header button switches to the opposite of what is showing and remembers it. */
(() => {
  const KEY = "theme";
  const root = document.documentElement;
  const system = window.matchMedia("(prefers-color-scheme: dark)");

  const saved = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
  const current = () => root.dataset.theme || (system.matches ? "dark" : "light");

  if (saved() === "light" || saved() === "dark") root.dataset.theme = saved();

  function label(button) {
    const dark = current() === "dark";
    const text = dark ? "Switch to light theme" : "Switch to dark theme";
    button.setAttribute("aria-label", text);
    button.title = text;
    button.dataset.showing = dark ? "dark" : "light";
  }

  document.addEventListener("DOMContentLoaded", () => {
    const button = document.getElementById("theme-toggle");
    if (!button) return;
    label(button);
    button.addEventListener("click", () => {
      const next = current() === "dark" ? "light" : "dark";
      root.dataset.theme = next;
      try { localStorage.setItem(KEY, next); } catch { /* private mode: the choice lasts for this page only */ }
      label(button);
    });
    system.addEventListener("change", () => label(button));  // following the system: keep the label honest
  });
})();
