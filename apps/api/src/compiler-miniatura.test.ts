import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { media, mediaDerivatives, scenes } from "@andarama/db";
import type { Hono } from "hono";
import { compileProject } from "./compiler.js";
import { createTestInstance } from "./test-support.js";
import type { AppEnv, Db } from "./lib/context.js";

/**
 * Miniaturas de escena al compilar. El Studio pone «thumb:ID» a toda escena
 * nueva, pero solo los panoramas troceados tienen miniatura generada: las
 * fotos planas y los panoramas pequeños salían en el tour.json con la
 * referencia cruda y el menú de escenas pintaba una imagen rota (recorrido de
 * Casa Amaro Pargo, escenas «Aljibe» y «After»).
 */

let app: Hono<AppEnv>;
let db: Db;
let cookies = "";
let csrf = "";
let orgId = "";
let userId = "";
let proyecto = "";

async function call(path: string, opts: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.body != null) headers["content-type"] = "application/json";
  if (cookies !== "") {
    headers.cookie = cookies;
    if ((opts.method ?? "GET") !== "GET") headers["x-csrf-token"] = csrf;
  }
  const res = await app.request(`http://localhost/api/v1${path}`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body != null ? JSON.stringify(opts.body) : undefined,
  });
  for (const sc of res.headers.getSetCookie?.() ?? []) {
    const [pair] = sc.split(";");
    if (pair == null) continue;
    const name = pair.split("=")[0]!;
    const jar = new Map(cookies.split("; ").filter(Boolean).map((c) => [c.split("=")[0]!, c]));
    jar.set(name, pair);
    cookies = [...jar.values()].join("; ");
    if (name === "u3c") csrf = pair.split("=")[1] ?? "";
  }
  return res;
}

const fila = (id: string, kind: string, mime: string, bytes: number) => ({
  id,
  orgId,
  projectId: proyecto,
  kind,
  filename: id,
  mime,
  bytes,
  width: 1600,
  height: 800,
  r2Key: `media/${orgId}/${id}/original`,
  status: "ready",
  createdBy: userId,
  createdAt: Date.now(),
});

/** Crea una escena que usa `mediaId` y le pone la miniatura como lo hace el Studio. */
async function escena(titulo: string, mediaId: string, tipo: "image" | "flat" = "image"): Promise<string> {
  const res = await call(`/projects/${proyecto}/scenes`, {
    method: "POST",
    body: { title: titulo, type: tipo, mediaId, sourceJson: { kind: tipo === "flat" ? "flat" : "equirect", url: `media:${mediaId}` } },
  });
  expect(res.status).toBeLessThan(300);
  const { id } = (await res.json()) as { id: string };
  await db.update(scenes).set({ metaJson: JSON.stringify({ thumbnail: `thumb:${mediaId}` }) }).where(eq(scenes.id, id));
  return id;
}

beforeAll(async () => {
  ({ app, db } = await createTestInstance());
  expect((await call("/auth/register", { method: "POST", body: { email: "papi@miniaturas.test", name: "Papi", password: "password-larga-1" } })).status).toBe(201);
  const me = (await (await call("/me")).json()) as { user: { id: string }; orgs: { id: string }[] };
  orgId = me.orgs[0]!.id;
  userId = me.user.id;
  proyecto = ((await (await call("/projects", { method: "POST", body: { orgId, title: "Casa Amaro Pargo" } })).json()) as { id: string }).id;
  await db.insert(media).values([
    fila("m-troceado", "panorama", "image/jpeg", 9_000_000),
    fila("m-aljibe", "panorama", "image/jpeg", 355_399),
    fila("m-after", "image", "image/jpeg", 115_505),
    fila("m-gigapixel", "image", "image/jpeg", 80_000_000),
  ]);
  await db.insert(mediaDerivatives).values({
    id: "d-troceado",
    mediaId: "m-troceado",
    kind: "thumb",
    r2Prefix: "derived/m-troceado/thumb.jpg",
    manifestJson: "{}",
    createdAt: Date.now(),
  });
});

describe("miniaturas de escena al compilar", () => {
  it("un panorama troceado usa su miniatura generada", async () => {
    const id = await escena("Entrada", "m-troceado");
    const { tour, assets } = await compileProject(db, proyecto);
    const s = tour.scenes.find((x) => x.id === id)!;
    expect(s.thumbnail).toBe("a/thumb/m-troceado.jpg");
    expect(assets["a/thumb/m-troceado.jpg"]).toBe("derived/m-troceado/thumb.jpg");
  });

  it("una imagen pequeña sin miniatura usa la propia imagen, nunca la referencia cruda", async () => {
    const aljibe = await escena("Aljibe", "m-aljibe");
    const after = await escena("After", "m-after", "flat");
    const { tour, assets } = await compileProject(db, proyecto);
    for (const [id, mediaId] of [[aljibe, "m-aljibe"], [after, "m-after"]] as const) {
      const s = tour.scenes.find((x) => x.id === id)!;
      expect(s.thumbnail).toBe(`a/media/${mediaId}`);
      expect(assets[`a/media/${mediaId}`]).toBe(`media/${orgId}/${mediaId}/original`);
    }
    expect(JSON.stringify(tour)).not.toContain("thumb:");
  });

  it("una foto enorme sin miniatura se queda sin ella en vez de descargarse entera", async () => {
    const id = await escena("Plano gigapíxel", "m-gigapixel", "flat");
    const { tour } = await compileProject(db, proyecto);
    expect(tour.scenes.find((x) => x.id === id)!.thumbnail).toBeUndefined();
    expect(JSON.stringify(tour)).not.toContain("thumb:");
  });
});
