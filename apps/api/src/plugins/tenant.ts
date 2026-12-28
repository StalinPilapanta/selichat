import { type Database, schema } from "@chatea/db";
import { ADDONS, type Role } from "@chatea/shared";
import { fromNodeHeaders } from "better-auth/node";
import { and, eq } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Auth } from "../auth.js";
import {
  addonForRequest,
  apiOpenWhenBlocked,
  hasAddon,
  tenantBilling,
} from "../billing/service.js";

export interface TenantContext {
  userId: string;
  tenantId: string;
  role: Role;
}

declare module "fastify" {
  interface FastifyRequest {
    ctx: TenantContext;
  }
}

/**
 * preHandler: exige sesión + organización activa y verifica la membresía en DB.
 * Deja en request.ctx el tenant y rol; las rutas solo usan request.ctx.tenantId.
 */
export function requireTenant(auth: Auth, db: Database, allowed?: readonly Role[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) return reply.code(401).send({ error: "no_autenticado" });

    const tenantId = session.session.activeOrganizationId;
    if (!tenantId) return reply.code(409).send({ error: "sin_organizacion_activa" });

    const [m] = await db
      .select({ role: schema.member.role })
      .from(schema.member)
      .where(
        and(eq(schema.member.organizationId, tenantId), eq(schema.member.userId, session.user.id)),
      )
      .limit(1);
    if (!m) return reply.code(403).send({ error: "no_es_miembro" });

    const role = m.role as Role;
    if (allowed && !allowed.includes(role))
      return reply.code(403).send({ error: "rol_insuficiente" });

    // Prueba terminada sin pago (o suspendida): solo Inicio, configuración y pago.
    if (!apiOpenWhenBlocked(request.url)) {
      const { state } = await tenantBilling(db, tenantId);
      if (state.blocked)
        return reply.code(402).send({
          error: "pago_requerido",
          message: "Tu prueba terminó. Actualiza tu pago para continuar.",
          status: state.status,
        });
    }

    // Complementos (Telegram, llamadas, espía): se usan solo si la tienda los tiene.
    const addon = addonForRequest(request.method, request.url);
    if (addon && !(await hasAddon(db, tenantId, addon)))
      return reply.code(402).send({
        error: "complemento_requerido",
        addon,
        message: `Activa «${ADDONS[addon].name}» ($${ADDONS[addon].price}/mes) en Plan y pago para usarlo.`,
      });

    request.ctx = { userId: session.user.id, tenantId, role };
  };
}
