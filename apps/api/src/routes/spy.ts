/**
 * Espía de productos: ranking de lo que más vende en Dropi (estimado por la baja de stock).
 * Los datos son del catálogo del país de la tienda, compartido por todas las tiendas.
 */
import { type Database, schema, withTenant } from "@chatea/db";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../auth.js";
import { readDropiConfig } from "../orders/service.js";
import { requireTenant } from "../plugins/tenant.js";
import { snapshotStatus, topProducts } from "../spy/service.js";

const { integrations } = schema;

const querySchema = z.object({
  days: z.coerce.number().int().min(1).max(30).default(7),
  q: z.string().max(100).optional(),
  category: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export async function spyRoutes(
  app: FastifyInstance,
  opts: {
    auth: Auth;
    db: Database;
    encryptionKey: string;
    /** Lanza ya la foto del catálogo (si no se tomó hoy); no espera a que termine. */
    snapshotNow?: () => void;
  },
) {
  const { auth, db } = opts;
  const anyMember = requireTenant(auth, db);
  const editors = requireTenant(auth, db, ["owner", "admin"]);

  /** País del catálogo: el de la conexión de Dropi de la tienda (null si no tiene). */
  const countryOf = async (tenantId: string) => {
    const [row] = await withTenant(db, tenantId, (tx) =>
      tx.select().from(integrations).where(eq(integrations.kind, "dropi")),
    );
    if (row?.status !== "active") return null;
    const cfg = readDropiConfig(row.configEnc, opts.encryptionKey);
    return { country: cfg.country, mcp: cfg.mode === "mcp" };
  };

  app.get("/api/spy/products", { preHandler: anyMember }, async (req, reply) => {
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: "datos_invalidos" });
    const dropi = await countryOf(req.ctx.tenantId);
    if (!dropi) return reply.code(409).send({ error: "dropi_no_conectado" });
    const [status, items] = await Promise.all([
      snapshotStatus(db, dropi.country),
      topProducts(db, dropi.country, parsed.data),
    ]);
    return { country: dropi.country, mcp: dropi.mcp, status, items };
  });

  app.post("/api/spy/refresh", { preHandler: editors }, async (req, reply) => {
    const dropi = await countryOf(req.ctx.tenantId);
    if (!dropi) return reply.code(409).send({ error: "dropi_no_conectado" });
    opts.snapshotNow?.();
    return reply.code(202).send({ ok: true });
  });
}
