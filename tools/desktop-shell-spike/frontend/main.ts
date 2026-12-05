export {};

interface NativeBridge {
  core: {
    invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  };
}

declare global {
  interface Window {
    __TAURI__: NativeBridge;
  }
}

const { core: { invoke } } = window.__TAURI__;

const status = document.querySelector<HTMLParagraphElement>("#status")!;
const marker = document.querySelector<HTMLParagraphElement>("#marker")!;
const reveal = document.querySelector<HTMLButtonElement>("#reveal")!;
const mode = document.querySelector<HTMLButtonElement>("#mode")!;
const recreate = document.querySelector<HTMLButtonElement>("#recreate")!;
const quit = document.querySelector<HTMLButtonElement>("#quit")!;

let transitioning = false;
let leaving = false;
let monitoring: number | undefined;

function stopMonitoring(): void {
  window.clearTimeout(monitoring);
  marker.hidden = true;
}

async function checkExclusion(): Promise<void> {
  const active = await invoke<boolean>("probe_exclusion", { apply: false }).catch(() => false);
  if (leaving) return;
  if (!active) {
    stopMonitoring();
    status.textContent = "Исключение потеряно; надпись скрыта";
    reveal.disabled = false;
    return;
  }
  monitoring = window.setTimeout(() => void checkExclusion(), 350);
}

async function showMarker(): Promise<void> {
  reveal.disabled = true;
  status.textContent = "Проверка окна…";
  const active = await invoke<boolean>("probe_exclusion", { apply: true }).catch(() => false);
  if (leaving) return;
  if (!active) {
    status.textContent = "Исключение недоступно; надпись скрыта";
    reveal.disabled = false;
    return;
  }
  marker.hidden = false;
  status.textContent = control ? "Положительный контроль без исключения"
    : "Настройка подтверждена; проверяйте кадры";
  if (!control) monitoring = window.setTimeout(() => void checkExclusion(), 350);
}

async function toggleMode(): Promise<void> {
  if (transitioning || leaving) return;
  transitioning = true;
  try {
    await invoke("toggle_spike_mode");
  } catch {
    status.textContent = "Не удалось изменить размер";
  } finally {
    transitioning = false;
  }
}

recreate.addEventListener("click", async () => {
  leaving = true;
  stopMonitoring();
  recreate.disabled = true;
  reveal.disabled = true;
  mode.disabled = true;
  status.textContent = "Нейтральный экран";
  try {
    await invoke("recreate_spike");
  } catch {
    leaving = false;
    recreate.disabled = false;
    reveal.disabled = false;
    mode.disabled = false;
    status.textContent = "Не удалось пересоздать окно";
  }
});

quit.addEventListener("click", () => void invoke("quit_spike"));
reveal.addEventListener("click", () => void showMarker());
mode.addEventListener("click", () => void toggleMode());
const control = await invoke<boolean>("control_mode");
window.addEventListener("resize", () => {
  const expanded = window.innerHeight >= 332;
  mode.textContent = expanded ? "Свернуть" : "Развернуть";
  mode.setAttribute("aria-expanded", String(expanded));
});
window.addEventListener("pagehide", () => {
  leaving = true;
  stopMonitoring();
}, { once: true });
reveal.disabled = false;
mode.disabled = false;
recreate.disabled = false;
