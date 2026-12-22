// Search, and nothing else. Without this file the whole board is still there to read.
const find = document.getElementById("find"), wait = document.getElementById("wait"), found = document.getElementById("found");
const all = [...document.querySelectorAll("article")].map((el) => [el, el.textContent.toLowerCase()]);
const go = () => {
  const words = find.value.toLowerCase().split(/\s+/).filter(Boolean), some = words.length || wait.checked;
  let n = 0;
  for (const [el, text] of all) {
    const show = words.every((w) => text.includes(w)) && (!wait.checked || "wait" in el.dataset);
    el.hidden = !show; n += show;
    const more = el.querySelector("details");
    if (more) more.open = !!some && show;
  }
  found.textContent = some ? (n === 1 ? "1 agent" : n + " agents") : "";
};
find.addEventListener("input", go); wait.addEventListener("change", go);
const form = document.querySelector("form");
form.addEventListener("submit", (e) => e.preventDefault());
form.hidden = false;
