// Before the first frame: theme, surface and density, so nothing flashes. A
// separate file because the page's content security policy allows no inline
// script. The theme follows glk-theme-toggle (storage key "glk-theme"), "auto"
// until a choice was made; opaque surfaces or glass are a setting per device, and
// without one the surfaces follow the system's wish for less transparency.
(function () {
  var root = document.documentElement;
  var mode = "auto";
  try {
    var stored = localStorage.getItem("glk-theme");
    if (stored === "light" || stored === "dark" || stored === "auto") mode = stored;
    var surface = localStorage.getItem("ergando.surface");
    if (surface === "solid" || surface === "glass") root.dataset.surface = surface;
    var lang = localStorage.getItem("ergando.locale");
    if (lang === "de" || lang === "en") root.lang = lang;
  } catch (e) {
    // storage unavailable: the defaults hold
  }
  root.dataset.themeMode = mode;
  root.dataset.theme = mode === "auto" ? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark") : mode;
  if (matchMedia("(min-width: 1100px)").matches) root.dataset.density = "compact";
})();
