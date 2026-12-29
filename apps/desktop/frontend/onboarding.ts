export const visibleWindowWarning = "Окно может попасть в запись или демонстрацию экрана.";

export function protectionReport(status: "unsupported" | "lost", version: string): string {
  const release = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]{1,40})?$/.test(version) ? version : "unknown";
  return `Replika Desktop / Linux / app ${release} / window protection: ${status === "lost" ? "lost" : "unverified"}`;
}

export async function copySelected(input: HTMLInputElement): Promise<boolean> {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(input.value);
      return true;
    }
  } catch { /* WebKit may not expose the Clipboard API on a custom scheme. */ }
  const prevUserSelect = input.style.userSelect;
  const prevWebkitUserSelect = input.style.webkitUserSelect;
  input.style.userSelect = "text";
  input.style.webkitUserSelect = "text";
  input.focus();
  input.select();
  let copied = false;
  try { copied = document.execCommand("copy"); }
  catch { copied = false; }
  finally {
    input.setSelectionRange?.(0, 0);
    document.getSelection()?.removeAllRanges();
    input.blur();
    input.style.userSelect = prevUserSelect;
    input.style.webkitUserSelect = prevWebkitUserSelect;
  }
  return copied;
}

/** The whole line is exposed to assistive technology; only the visual copy is animated. */
export function speak(element: HTMLElement, message: string): () => void {
  element.replaceChildren();
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    element.classList.remove("speaking");
    element.textContent = message;
    return () => undefined;
  }
  element.classList.remove("speaking");
  void element.offsetWidth;
  element.classList.add("speaking");
  const label = document.createElement("span");
  label.className = "sr-only";
  label.textContent = message;
  element.append(label);
  const letters: HTMLElement[] = [];
  for (const word of message.split(" ")) {
    const visual = document.createElement("span");
    visual.setAttribute("aria-hidden", "true");
    for (const character of word) {
      const letter = document.createElement("span");
      letter.dataset.letter = "";
      letter.textContent = character;
      letters.push(letter);
      visual.append(letter);
    }
    element.append(visual, " ");
  }
  let next = 0;
  const startedAt = performance.now();
  let frame = requestAnimationFrame(reveal);
  function reveal(now: number): void {
    const until = Math.ceil((now - startedAt + 15) / 12);
    while (next < letters.length && next < until) letters[next++].classList.add("spoken");
    if (next < letters.length && element.isConnected) frame = requestAnimationFrame(reveal);
  }
  return () => cancelAnimationFrame(frame);
}
