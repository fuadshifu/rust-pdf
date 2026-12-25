function setTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("rust-pdf-web-theme", theme);
  const sun = document.getElementById("icon-sun");
  const moon = document.getElementById("icon-moon");
  if (sun && moon) {
    sun.classList.toggle("hidden", theme === "dark");
    moon.classList.toggle("hidden", theme === "light");
  }
}

setTheme(localStorage.getItem("rust-pdf-web-theme") || "dark");

const btnTheme = document.getElementById("btn-theme");
if (btnTheme) {
  btnTheme.addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme");
    setTheme(cur === "dark" ? "light" : "dark");
  });
}
