/**
 * Fallos del Studio en el navegador de quien lo usa.
 *
 * El Studio no dejaba rastro de nada de lo que pasaba en el navegador: en las
 * Meta Quest se quedaba en «Cargando» y luego en blanco, y en los registros no
 * aparecía nada. Ahora los errores sin recoger y el arranque que no termina
 * van a la analítica (`/ingest/e`) como `client_error`, con la etapa, el
 * mensaje y el navegador. Sin datos de la persona ni de sus proyectos.
 */

const ENDPOINT = "/ingest/e";
/** Tope por página: un error en bucle no inunda la analítica. */
const MAX_REPORTS = 8;
let sent = 0;

function device(): string {
  const ua = navigator.userAgent;
  if (/Quest|OculusBrowser|Pico|Wolvic|Mobile VR/i.test(ua)) return "vr";
  if (/iPad|Tablet/i.test(ua) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua))) return "tablet";
  if (/Mobi|Android|iPhone/i.test(ua)) return "mobile";
  return "desktop";
}

function sessionId(): string {
  try {
    let id = sessionStorage.getItem("andarama:sid");
    if (id == null) {
      id = crypto.randomUUID();
      sessionStorage.setItem("andarama:sid", id);
    }
    return id;
  } catch {
    return "sin-sesion";
  }
}

export function reportClientError(stage: string, detail?: string): void {
  if (sent >= MAX_REPORTS) return;
  sent++;
  const meta = {
    stage,
    detail: detail?.slice(0, 500),
    path: location.pathname.slice(0, 120),
    ua: navigator.userAgent.slice(0, 300),
    sw: navigator.serviceWorker?.controller != null,
  };
  const payload = JSON.stringify({
    events: [{ t: "studio", e: "client_error", d: device(), sid: sessionId(), l: navigator.language, m: JSON.stringify(meta) }],
  });
  try {
    if (navigator.sendBeacon?.(ENDPOINT, new Blob([payload], { type: "application/json" })) === true) return;
  } catch {
    // sin sendBeacon: fetch
  }
  void fetch(ENDPOINT, { method: "POST", body: payload, headers: { "content-type": "application/json" }, keepalive: true }).catch(
    () => undefined,
  );
}

function describe(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack ?? ""}`;
  return String(value);
}

export function setupClientErrors(): void {
  window.addEventListener("error", (event) => {
    // Un <script> o <link> que no carga llega aquí sin `error`
    const target = event.target as HTMLElement | null;
    if (target != null && target !== (window as unknown) && "src" in target) {
      reportClientError("resource", String((target as HTMLScriptElement).src));
      return;
    }
    reportClientError("error", describe(event.error ?? event.message));
  }, true);
  window.addEventListener("unhandledrejection", (event) => {
    reportClientError("unhandledrejection", describe(event.reason));
  });
  // Arranque que no termina: a los 20 s sigue una pantalla de «Cargando»
  // (data-cargando dice cuál: Clerk o la cuenta) o la raíz está vacía.
  setTimeout(() => {
    const cargando = document.querySelector<HTMLElement>("[data-cargando]");
    const root = document.getElementById("root");
    if (cargando != null) reportClientError(`boot_stall:${cargando.dataset.cargando ?? "?"}`);
    else if (root != null && root.childElementCount === 0) reportClientError("boot_stall:empty");
  }, 20000);
}
