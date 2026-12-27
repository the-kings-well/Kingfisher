// A button "Copy" on each block of commands or values.
for (const pre of document.querySelectorAll("pre")) {
  const box = document.createElement("div");
  box.className = "copy";
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Copy";
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(pre.textContent);
      button.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(pre);
      button.textContent = "Selected";
    }
    setTimeout(() => (button.textContent = "Copy"), 2000);
  });
  pre.replaceWith(box);
  box.append(pre, button);
}
