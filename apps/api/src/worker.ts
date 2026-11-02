import { drizzle } from "drizzle-orm/d1";
import * as schema from "@andarama/db";
import {
  cfPasswordHasher,
  createAeAnalytics,
  createCfKv,
  createCfQueue,
  createFetchEmail,
  createR2Storage,
  createSqlAnalytics,
  type AnalyticsEngineDatasetLike,
  type KVNamespaceLike,
  type QueueLike,
  type R2BucketLike,
} from "@andarama/adapters/cloudflare";
import type { PlatformRuntime } from "@andarama/adapters";
import { createApp } from "./app.js";
import type { AppConfig, Db } from "./lib/context.js";
import { parseTemplatesConfig } from "./lib/templates.js";
import { purgeExpiredSessions } from "./lib/session.js";
import { purgeTrashedProjects } from "./routes/projects.js";
import { getSettings } from "./lib/helpers.js";
import { parseAdminEmails } from "./lib/admins.js";
import { sendTrialEmails } from "./lib/trial-emails.js";
import { parseEmailDomains } from "./lib/plans.js";

export { LiveTourRoomDO, ProjectPresenceDO } from "@andarama/realtime/durable-objects";
import { RT_USER_ID_HEADER, RT_USER_NAME_HEADER } from "@andarama/realtime/durable-objects";
import { verifyRealtimeTicket } from "@andarama/realtime";

/**
 * Entrada Cloudflare Workers: construye el PlatformRuntime a partir de los
 * bindings y delega en la app Hono compartida. Los WebSockets de tiempo
 * real van a los Durable Objects; los assets estaticos (Studio + visor) los
 * sirve Workers Assets.
 */

interface Env {
  DB: unknown;
  BUCKET: R2BucketLike;
  KV: KVNamespaceLike;
  QUEUE?: QueueLike;
  ANALYTICS?: AnalyticsEngineDatasetLike;
  LIVE_DO: { idFromName(name: string): unknown; get(id: unknown): { fetch(req: Request) : Promise<Response> } };
  PRESENCE_DO: { idFromName(name: string): unknown; get(id: unknown): { fetch(req: Request): Promise<Response> } };
  ASSETS?: { fetch(req: Request): Promise<Response> };
  AI?: { run(model: string, input: Record<string, unknown>): Promise<unknown> };
  PUBLIC_URL?: string;
  APP_SECRET: string;
  EMAIL_FROM?: string;
  EMAIL_WEBHOOK_URL?: string;
  EMAIL_WEBHOOK_KEY?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  CONVERSIONS_TOKEN?: string;
  DEMO_NOTIFY_TO?: string;
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  OIDC_ALLOWED_DOMAINS?: string;
  CF_ACCOUNT_ID?: string;
  CF_ANALYTICS_TOKEN?: string;
  ANALYTICS_BACKEND?: string;
  ANALYTICS_DATASET?: string;
  R2_BUCKET_NAME?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  STREAM_ACCOUNT_ID?: string;
  STREAM_API_TOKEN?: string;
  CLERK_PUBLISHABLE_KEY?: string;
  CLERK_SECRET_KEY?: string;
  CLERK_JWT_KEY?: string;
  CLERK_AUTHORIZED_PARTIES?: string;
  /** Proyecto que se clona como tour de ejemplo a cada cuenta nueva. */
  SAMPLE_PROJECT_ID?: string;
  /** Plantillas por sector de «Nuevo proyecto»: `sector:id` separados por comas. */
  TEMPLATE_PROJECTS?: string;
  CLERK_WEBHOOK_SECRET?: string;
  /** Administradores de la instancia, separados por comas. */
  ADMIN_EMAILS?: string;
  INSTITUTION_EMAIL_DOMAINS?: string;
}

function buildRuntime(env: Env, publicUrl: string, waitUntil: (p: Promise<unknown>) => void, uploadOrigin?: string): PlatformRuntime {
  const db = drizzle(env.DB as never, { schema }) as unknown as Db;
  const kv = createCfKv(env.KV);
  const useAe = env.ANALYTICS != null && env.ANALYTICS_BACKEND !== "d1";
  const analytics = useAe
    ? createAeAnalytics(
        env.ANALYTICS!,
        env.CF_ACCOUNT_ID != null && env.CF_ANALYTICS_TOKEN != null
          ? { accountId: env.CF_ACCOUNT_ID, apiToken: env.CF_ANALYTICS_TOKEN, datasetName: env.ANALYTICS_DATASET ?? "andarama_events" }
          : null,
      )
    : createSqlAnalytics(db);
  return {
    platform: "cloudflare",
    publicUrl,
    db,
    kv,
    storage: createR2Storage(env.BUCKET, {
      hmacSecret: env.APP_SECRET,
      publicUrl,
      // El navegador sube al mismo host desde el que está hablando
      uploadOrigin,
      s3:
        env.CF_ACCOUNT_ID != null && env.R2_ACCESS_KEY_ID != null && env.R2_SECRET_ACCESS_KEY != null && env.R2_BUCKET_NAME != null
          ? {
              accountId: env.CF_ACCOUNT_ID,
              bucket: env.R2_BUCKET_NAME,
              accessKeyId: env.R2_ACCESS_KEY_ID,
              secretAccessKey: env.R2_SECRET_ACCESS_KEY,
            }
          : undefined,
    }),
    queue: createCfQueue(env.QUEUE),
    analytics,
    passwords: cfPasswordHasher,
    email: createFetchEmail({
      webhookUrl: env.EMAIL_WEBHOOK_URL,
      apiKey: env.EMAIL_WEBHOOK_KEY,
      from: env.EMAIL_FROM ?? "andarama@localhost",
    }),
    deferred: waitUntil,
  };
}

function buildConfig(env: Env, publicUrl: string): AppConfig {
  return {
    publicUrl,
    secret: env.APP_SECRET,
    emailFrom: env.EMAIL_FROM ?? "andarama@localhost",
    turnstileSiteKey: env.TURNSTILE_SITE_KEY,
    turnstileSecret: env.TURNSTILE_SECRET,
    conversionsToken: env.CONVERSIONS_TOKEN,
    demoNotifyTo: env.DEMO_NOTIFY_TO,
    maxUploadBytes: 512 * 1024 * 1024,
    oidc:
      env.OIDC_ISSUER != null && env.OIDC_CLIENT_ID != null && env.OIDC_CLIENT_SECRET != null
        ? {
            issuer: env.OIDC_ISSUER,
            clientId: env.OIDC_CLIENT_ID,
            clientSecret: env.OIDC_CLIENT_SECRET,
            allowedDomains: env.OIDC_ALLOWED_DOMAINS?.split(",").map((d) => d.trim()).filter((d) => d !== ""),
          }
        : undefined,
    stream:
      env.STREAM_ACCOUNT_ID != null && env.STREAM_API_TOKEN != null
        ? { accountId: env.STREAM_ACCOUNT_ID, apiToken: env.STREAM_API_TOKEN }
        : undefined,
    // Instancia alojada: con las dos claves, Clerk pone la puerta y los planes
    clerk:
      env.CLERK_PUBLISHABLE_KEY != null && env.CLERK_SECRET_KEY != null
        ? {
            publishableKey: env.CLERK_PUBLISHABLE_KEY,
            secretKey: env.CLERK_SECRET_KEY,
            jwtKey: env.CLERK_JWT_KEY,
            authorizedParties: env.CLERK_AUTHORIZED_PARTIES?.split(",").map((s) => s.trim()).filter((s) => s !== ""),
          }
        : undefined,
    templates: parseTemplatesConfig(env.SAMPLE_PROJECT_ID, env.TEMPLATE_PROJECTS),
    adminEmails: parseAdminEmails(env.ADMIN_EMAILS),
    institutionDomains: parseEmailDomains(env.INSTITUTION_EMAIL_DOMAINS),
    clerkWebhookSecret: env.CLERK_WEBHOOK_SECRET,
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
    const url = new URL(request.url);
    const publicUrl = env.PUBLIC_URL ?? `${url.protocol}//${url.host}`;

    // Tiempo real -> Durable Objects
    const liveMatch = /^\/rt\/live\/([A-Za-z0-9-]+)/.exec(url.pathname);
    if (liveMatch != null) {
      const stub = env.LIVE_DO.get(env.LIVE_DO.idFromName(liveMatch[1]!));
      return stub.fetch(request);
    }
    const projectMatch = /^\/rt\/project\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    if (projectMatch != null) {
      // Sala de edición: el Worker comprueba el billete que firmó la API y
      // presenta a la persona al Durable Object. El DO nunca ve la petición
      // original, así que nadie puede colarle cabeceras ni el /notify interno.
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Se esperaba WebSocket", { status: 426 });
      }
      const projectId = projectMatch[1]!;
      const identity = await verifyRealtimeTicket(env.APP_SECRET, url.searchParams.get("t"), projectId);
      if (identity == null) return new Response("No autorizado", { status: 401 });
      const headers = new Headers(request.headers);
      headers.set(RT_USER_ID_HEADER, identity.userId);
      headers.set(RT_USER_NAME_HEADER, encodeURIComponent(identity.name));
      const stub = env.PRESENCE_DO.get(env.PRESENCE_DO.idFromName(projectId));
      return stub.fetch(new Request("https://do/connect", { headers }));
    }

    const runtime = buildRuntime(env, publicUrl, (p) => ctx.waitUntil(p), url.origin);
    const app = createApp({
      runtime,
      config: buildConfig(env, publicUrl),
      getAi: () => env.AI ?? null,
      notifyProject: async (projectId, event) => {
        const stub = env.PRESENCE_DO.get(env.PRESENCE_DO.idFromName(projectId));
        const res = await stub.fetch(
          new Request("https://do/notify", { method: "POST", body: JSON.stringify(event), headers: { "content-type": "application/json" } }),
        );
        await res.body?.cancel();
      },
      createLiveRoom: async () => {
        const code = randomRoomCode();
        const stub = env.LIVE_DO.get(env.LIVE_DO.idFromName(code));
        const res = await stub.fetch(new Request(`https://do/rt/live/${code}/guide-key`));
        const { guideKey } = (await res.json()) as { guideKey: string };
        return { code, guideKey };
      },
    });

    // -----------------------------------------------------------------------
    // Enrutado por host. El mismo worker sirve tres portadas:
    //   andarama.com        -> la landing (y los tours /t/... para compartir)
    //   app.andarama.com    -> el Studio, con URL limpias en la raiz
    //   docs.andarama.com   -> la documentacion, con URL limpias en la raiz
    // Los hosts *.workers.dev y el self-host siguen siendo por rutas (/studio,
    // /docs), que es lo que esperan los despliegues de un solo dominio.
    // -----------------------------------------------------------------------
    const apexHost = (() => {
      try {
        return new URL(publicUrl).host;
      } catch {
        return url.host;
      }
    })();
    const appHost = `app.${apexHost}`;
    const docsHost = `docs.${apexHost}`;
    const path = url.pathname;
    // Solo la instancia alojada mide el Studio con Plausible (dominio app.)
    const medirStudio = env.CLERK_PUBLISHABLE_KEY != null && env.CLERK_SECRET_KEY != null;
    const studioHtml = (res: Response): Promise<Response> => (medirStudio ? conPlausible(res, appHost) : Promise.resolve(res));
    // Un fichero lleva extension; una pagina, no. Distinguirlo permite
    // redirigir las paginas a su URL limpia sin tocar los assets.
    const esPagina = !/\.[a-z0-9]+$/i.test(path.split("/").pop() ?? "");

    if (url.host === `www.${apexHost}`) {
      return Response.redirect(`https://${apexHost}${path}${url.search}`, 301);
    }

    if (url.host === apexHost) {
      // Las rutas de la app que Clerk conoce como relativas (acceso, alta,
      // plan) viven en el subdominio de la app: el apex las acompaña
      if (/^\/(login|register|reset|invite|plan|account)$/.test(path)) {
        return Response.redirect(`https://${appHost}${path}${url.search}`, 302);
      }
      // Las secciones viven en sus subdominios: las URL viejas acompanan
      if ((path === "/studio" || path.startsWith("/studio/")) && esPagina) {
        const resto = path.slice("/studio".length) || "/";
        return Response.redirect(`https://${appHost}${resto}${url.search}`, 301);
      }
      if ((path === "/docs" || path.startsWith("/docs/")) && esPagina) {
        const resto = path.slice("/docs".length) || "/";
        return Response.redirect(`https://${docsHost}${resto}${url.search}`, 301);
      }
      // El sitio público (apps/web) vive en /landing dentro de los assets,
      // pero sus URL limpias son las de la raíz del apex: /en/, /blog/...
      if ((path === "/landing" || path.startsWith("/landing/")) && esPagina) {
        const resto = path.slice("/landing".length) || "/";
        return Response.redirect(`https://${apexHost}${resto}${url.search}`, 301);
      }
    }
    if (url.host === appHost || url.host === docsHost) {
      const prefijo = url.host === appHost ? "/studio" : "/docs";
      if ((path === prefijo || path.startsWith(`${prefijo}/`)) && esPagina) {
        const resto = path.slice(prefijo.length) || "/";
        return Response.redirect(`https://${url.host}${resto}${url.search}`, 301);
      }
      // El manifiesto de la PWA cambia de ambito cuando el Studio vive en la
      // raiz: id, start_url y scope pasan a "/" (fichero gemelo pregenerado)
      if (url.host === appHost && path === "/studio/manifest.webmanifest" && env.ASSETS != null) {
        return env.ASSETS.fetch(new Request(`${url.origin}/studio/manifest-root.webmanifest`, { headers: request.headers }));
      }
    }

    // Dominio propio (CNAME): un host desconocido sirve su tour en la raiz
    let effectiveRequest = request;
    const esConocido =
      url.host === apexHost || url.host === appHost || url.host === docsHost ||
      url.host.endsWith(".workers.dev") || url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (!esConocido) {
      const passthrough =
        path.startsWith("/api/") || path.startsWith("/viewer/") || path.startsWith("/ingest/") || path.startsWith("/studio") ||
        path.startsWith("/rt/") || path.startsWith("/docs") || path.startsWith("/t/") || path.startsWith("/embed.js");
      if (!passthrough) {
        const slug = await env.KV.get(`domain:${url.host}`);
        if (slug != null) {
          const rewritten = new URL(url.toString());
          rewritten.pathname = `/t/${slug}${path === "/" ? "" : path}`;
          effectiveRequest = new Request(rewritten.toString(), request);
        }
      }
    }

    // La raiz de cada host: landing en el apex (y en workers.dev), Studio en
    // el subdominio de la app, documentacion en el suyo
    if (new URL(effectiveRequest.url).pathname === "/" && env.ASSETS != null) {
      const portada =
        url.host === appHost ? "/studio/index.html" : url.host === docsHost ? "/docs/index.html" : "/landing/index.html";
      const res = await env.ASSETS.fetch(new Request(`${url.origin}${portada}`, { headers: request.headers }));
      return url.host === appHost ? studioHtml(res) : res;
    }

    const response = await app.fetch(effectiveRequest, env as never, ctx as never);
    // Rutas no manejadas: assets estaticos (Studio + visor + docs + landing)
    if (response.status === 404 && env.ASSETS != null && request.method === "GET" && !path.startsWith("/api/")) {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status !== 404) {
        // /studio y /studio/ sirven el index del Studio como asset: medirlo también
        return path === "/studio" || path === "/studio/" || path === "/studio/index.html" ? studioHtml(assetRes) : assetRes;
      }
      // En los subdominios, las rutas limpias se resuelven contra su seccion
      const prefijo = url.host === appHost ? "/studio" : url.host === docsHost ? "/docs" : url.host === apexHost ? "/landing" : null;
      const esSeccion = path.startsWith("/studio") || path.startsWith("/docs") || path.startsWith("/viewer") || path.startsWith("/landing");
      if (prefijo != null && !esSeccion) {
        const traducida = await env.ASSETS.fetch(new Request(`${url.origin}${prefijo}${path}`, { headers: request.headers }));
        // Workers Assets redirige «/en» a «/landing/en/» para poner la barra
        // final: la redirección se devuelve sin el prefijo, que es interno
        const destino = traducida.headers.get("location");
        if (traducida.status >= 300 && traducida.status < 400 && destino != null && destino.startsWith(`${prefijo}/`)) {
          return Response.redirect(`${url.origin}${destino.slice(prefijo.length)}`, traducida.status as 301 | 302 | 307 | 308);
        }
        if (traducida.status !== 404) return traducida;
      }
      // SPA fallback del Studio (rutas del editor, tanto /studio/... como
      // limpias). Solo para paginas: un fichero con extension que no existe
      // debe ser un 404, no un index.html disfrazado.
      if (esPagina && (path.startsWith("/studio") || url.host === appHost)) {
        return studioHtml(await env.ASSETS.fetch(new Request(`${url.origin}/studio/index.html`, { headers: request.headers })));
      }
    }
    return response;
  },

  /** Cron: limpieza de sesiones, papelera y trabajos pendientes. */
  async scheduled(_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<void> {
    const publicUrl = env.PUBLIC_URL ?? "https://localhost";
    const runtime = buildRuntime(env, publicUrl, (p) => ctx.waitUntil(p));
    const db = runtime.db as Db;
    await purgeExpiredSessions(db);
    const settings = await getSettings(db);
    const purged = await purgeTrashedProjects(db, settings.trashRetentionDays);
    if (purged > 0) console.log(`[cron] papelera: ${purged} proyectos eliminados definitivamente`);
    // Correos del ciclo de la prueba de 14 días (bienvenida, día 7, día 12, final)
    const templates = parseTemplatesConfig(env.SAMPLE_PROJECT_ID, env.TEMPLATE_PROJECTS);
    const enviados = await sendTrialEmails(db, runtime.email, {
      secret: env.APP_SECRET,
      apiUrl: publicUrl,
      studioUrl: `${publicUrl}/studio/`,
      sampleTour: templates?.sampleProjectId != null,
      institutionDomains: parseEmailDomains(env.INSTITUTION_EMAIL_DOMAINS),
    });
    if (enviados > 0) console.log(`[cron] prueba: ${enviados} correos enviados`);
  },

  /** Consumidor de Cloudflare Queues: en Workers los trabajos pesados se
   *  delegan al contenedor externo; aqui solo se marca su estado. */
  async queue(batch: { messages: { body: unknown; ack(): void }[] }, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<void> {
    const publicUrl = env.PUBLIC_URL ?? "https://localhost";
    const runtime = buildRuntime(env, publicUrl, (p) => ctx.waitUntil(p));
    const { processJob } = await import("./jobs.js");
    for (const msg of batch.messages) {
      const body = msg.body as { id?: string };
      if (body?.id != null) {
        await processJob({ db: runtime.db as Db, runtime, heavyCapable: false }, body.id);
      }
      msg.ack();
    }
  },
};

/**
 * Plausible en el Studio de la instancia alojada.
 *
 * El `index.html` del Studio es un asset estático de Vite: no pasa por Hono
 * ni lleva CSP con nonce, así que la forma limpia de medir sin tocar el
 * build es inyectar el script al servirlo desde aquí. Solo en modo Clerk
 * (con las dos claves): el self-host no habla con nadie. La cola
 * `window.plausible` evita perder los eventos que el Studio dispare antes
 * de que cargue el script.
 */
async function conPlausible(res: Response, dominio: string): Promise<Response> {
  if (res.status !== 200 || !(res.headers.get("content-type") ?? "").includes("text/html")) return res;
  const html = await res.text();
  if (html.includes("plausible.io/js/")) return new Response(html, res);
  const script =
    `<script>window.plausible=window.plausible||function(){(window.plausible.q=window.plausible.q||[]).push(arguments)}</script>\n` +
    `<script defer data-domain="${dominio}" src="https://plausible.io/js/script.js"></script>`;
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(html.replace("</head>", `${script}\n</head>`), { status: res.status, headers });
}

function randomRoomCode(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  let out = "";
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}
