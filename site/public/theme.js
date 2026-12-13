// Runs in the head, before first paint, so a remembered theme or a dismissed notice never flashes. Then it serves the
// header's theme button and the notice's close button; both choices are remembered in this browser only.
const root = document.documentElement;
try {
  root.dataset.theme = localStorage.getItem("ob_theme") || "";
  if (localStorage.getItem("ob_notice")) root.dataset.notice = "off";
} catch { /* storage unavailable */ }

document.addEventListener("click", (e) => {
  if (e.target.closest("#theme-toggle")) {
    const dark = root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
    root.dataset.theme = dark ? "light" : "dark";
    try { localStorage.setItem("ob_theme", root.dataset.theme); } catch { /* storage unavailable */ }
  } else if (e.target.closest(".notice-x")) {
    document.getElementById("notice").remove();
    try { localStorage.setItem("ob_notice", "1"); } catch { /* storage unavailable */ }
  }
});
