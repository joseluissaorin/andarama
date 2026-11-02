import { beforeAll, describe, expect, it } from "vitest";
import { bearerCaller, createTestInstance, fakeClerk, type TestInstance } from "./test-support.js";

/** El plan institucional: lo da el dominio del correo, y solo ese dominio. */

const people = {
  "tok-ull": { email: "profe@ull.edu.es", name: "Profe", plan: null },
  "tok-pago": { email: "pago@ull.es", name: "Con plan", plan: "u:andar" },
  "tok-fuera": { email: "fuera@ull.edu.es.otro.com", name: "Fuera", plan: null },
};

const TODAS = ["classroom", "scorm", "lti", "whiteLabel", "customDomain", "team", "invoice"];

let inst: TestInstance;
let call: ReturnType<typeof bearerCaller>;

async function billing(token: string): Promise<Record<string, unknown>> {
  return (await (await call(token, "/api/v1/billing/me")).json()) as Record<string, unknown>;
}

beforeAll(async () => {
  inst = await createTestInstance(
    { clerk: { publishableKey: "pk_test", secretKey: "sk_test" }, institutionDomains: ["ull.edu.es", "ull.es"] },
    fakeClerk(people),
  );
  call = bearerCaller(inst.app);
});

describe("plan institucional", () => {
  it("una cuenta de la institución tiene todas las funciones y la mejor cuota", async () => {
    const yo = await billing("tok-ull");
    expect(yo).toMatchObject({ plan: "institucion", planName: "Institución", quota: { quotaTours: 1000 } });
    expect(yo.capabilities).toEqual(TODAS);
    const me = (await (await call("tok-ull", "/api/v1/me")).json()) as { billing: { plan: string; capabilities: string[] } };
    expect(me.billing.plan).toBe("institucion");
    expect(me.billing.capabilities).toEqual(TODAS);
  });

  it("manda sobre el plan pagado", async () => {
    expect(await billing("tok-pago")).toMatchObject({ plan: "institucion", planFromClerk: "andar" });
  });

  it("su organización pasa las comprobaciones del servidor (LTI)", async () => {
    const me = (await (await call("tok-ull", "/api/v1/me")).json()) as { orgs: { id: string }[] };
    const res = await call("tok-ull", "/api/v1/lti/registrations", {
      method: "POST",
      body: {
        orgId: me.orgs[0]!.id,
        issuer: "https://moodle.test",
        clientId: "cliente-ull",
        deploymentId: "dep-1",
        authUrl: "https://moodle.test/mod/lti/auth.php",
        tokenUrl: "https://moodle.test/mod/lti/token.php",
        jwksUrl: "https://moodle.test/mod/lti/certs.php",
      },
    });
    expect(res.status).toBe(201);
  });

  it("un dominio que solo se le parece sigue en la prueba", async () => {
    const yo = await billing("tok-fuera");
    expect(yo.plan).toBe("prueba");
    expect(yo.capabilities).toEqual([]);
  });
});
