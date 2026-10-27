import { describe, expect, it } from "vitest";
import { cleanPath, DiagCore, DIAG_META_MAX } from "./diag";

function core(now = { t: 0 }) {
  const sent: Record<string, unknown>[] = [];
  const d = new DiagCore(
    "viewer",
    "aula",
    "sid-1",
    "vr",
    { send: (events) => sent.push(...events) },
    () => now.t,
    () => ({ ua: "Quest", webgl: 2 }),
  );
  return { d, sent, now };
}

const meta = (e: Record<string, unknown>) => JSON.parse(e.m as string) as Record<string, unknown>;

describe("diagnóstico del arranque", () => {
  it("manda la línea de tiempo al quedar lista, con el entorno solo la primera vez", () => {
    const { d, sent, now } = core();
    d.mark("boot");
    now.t = 120;
    d.mark("tour.json", { ms: 80 });
    now.t = 900;
    d.markReady("primera-escena");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ t: "aula", e: "diag", d: "vr", sid: "sid-1" });
    const m = meta(sent[0]!);
    expect(m.phase).toBe("ready");
    expect(m.env).toEqual({ ua: "Quest", webgl: 2 });
    expect(m.tl).toEqual(["0 boot", '120 tour.json · {"ms":80}', "900 ready:primera-escena"]);
    d.flush("pagehide");
    expect(meta(sent[1]!).env).toBeUndefined();
  });

  it("el aviso de arranque colgado solo sale si no está lista", () => {
    const { d, sent } = core();
    d.stallCheck(10_000, () => ({ cargando: "clerk" }));
    expect(meta(sent[0]!).phase).toBe("stall:10s");
    expect((meta(sent[0]!).tl as string[]).at(-1)).toContain('"cargando":"clerk"');
    d.markReady("shell");
    d.stallCheck(25_000);
    expect(sent.map((e) => meta(e).phase)).toEqual(["stall:10s", "ready"]);
  });

  it("un error sale suelto como client_error y con la línea de tiempo", () => {
    const { d, sent } = core();
    d.error("tour.json", new TypeError("Failed to fetch"));
    expect(sent.map((e) => e.e)).toEqual(["client_error", "diag"]);
    expect(meta(sent[0]!)).toMatchObject({ stage: "tour.json", app: "viewer" });
    expect(String(meta(sent[0]!).detail)).toContain("TypeError: Failed to fetch");
  });

  it("nunca pasa del tamaño que acepta la ingesta, ni del tope de envíos", () => {
    const { d, sent } = core();
    for (let i = 0; i < 500; i++) d.mark(`hito-${i}`, "x".repeat(300));
    d.flush("grande");
    const m = sent[0]!.m as string;
    expect(m.length).toBeLessThanOrEqual(DIAG_META_MAX);
    const tl = (JSON.parse(m) as { tl: string[] }).tl;
    // Se conserva el principio del arranque
    expect(tl[0]).toContain("hito-0");
    for (let i = 0; i < 100; i++) d.flush(`otra-${i}`);
    expect(sent.length).toBe(25);
  });

  it("las rutas pierden los identificadores largos", () => {
    expect(cleanPath("/projects/GRaJyRA33s5w0xB4xrelT/editor")).toBe("/projects/GRaJ…/editor");
    expect(cleanPath("/t/aula-del-futuro")).toBe("/t/aula-del-futuro");
  });
});
