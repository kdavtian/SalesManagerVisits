// The device's own date selector on any button (owner, 2026-12-30: "it should open the native date selector. Everywhere"; until then a wheel
// of ours). A real <input type="date"> lies, see-through, over the button, so the tap itself opens it: Safari opens it for nothing else.

/**
 * nativeDate(button, { value: () => "YYYY-MM-DD" | "", label, onPick(day), onOpen })
 * onPick is told every day chosen on the way (an iPhone keeps its calendar open and tells each tap), so it fills a form in and never saves.
 * onOpen: the button was tapped, whatever is chosen then (the same day again tells nothing).
 */
export function nativeDate(button, { value, label = "", onPick, onOpen = null }) {
  const box = document.createElement("span");
  box.className = "date-over";
  const input = document.createElement("input");
  input.type = "date";
  input.className = "date-over-input";
  input.setAttribute("aria-label", label || button.textContent.trim());
  button.before(box);
  box.append(button, input);
  button.tabIndex = -1; // the field on top of it takes the focus and the keys
  button.setAttribute("aria-hidden", "true");
  const sync = () => (input.value = value() || "");
  sync();
  input.addEventListener("pointerdown", sync);
  input.addEventListener("focus", sync);
  input.addEventListener("click", () => openOnComputer(input));
  button.addEventListener("click", () => showPicker(input)); // a tap on the field's caption (<label for>)
  input.addEventListener("click", () => onOpen?.());
  input.addEventListener("change", () => {
    if (input.value) onPick(input.value);
    else setTimeout(sync); // "Reset" on the iPhone: these dates are never empty
  });
  return input;
}

/** A computer opens its calendar only from the little icon, which is not to be seen here: a click anywhere on the field opens it. */
export function openOnComputer(input) {
  if (window.matchMedia("(pointer: fine)").matches) showPicker(input);
}
function showPicker(input) {
  try {
    input.showPicker?.();
  } catch {
    input.focus(); // typed instead
  }
}
