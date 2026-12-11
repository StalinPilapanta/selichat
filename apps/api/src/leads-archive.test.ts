import { randomUUID } from "node:crypto";
import { createDb, schema, withTenant } from "@chatea/db";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reopenOnInbound, runLeadHousekeeping } from "./services/leads.js";
import { client, hasDb, testApp } from "./test-helpers.js";

const HOUR = 3600_000;

describe.skipIf(!hasDb)("leads cerrados: se archivan y a los 6 meses queda el resumen", () => {
  let app: FastifyInstance;
  let h: ReturnType<typeof client>;
  const { db, client: pg } = createDb(process.env.DATABASE_URL ?? "", { max: 2 });

  beforeAll(async () => {
    app = await testApp();
    h = client(app);
  });
  afterAll(async () => {
    await app?.close();
    await pg.end();
  });

  it("archiva el cerrado, lo devuelve si escribe y luego borra sus mensajes", async () => {
    const o = await h.owner("archivo");
    const t0 = Date.now();
    const at = (hours: number) => new Date(t0 + hours * HOUR);
    // Canal, contacto y conversación con dos mensajes (sin pasar por Meta ni la IA).
    const convId = await withTenant(db, o.org.id, async (tx) => {
      const pnid = `arch-${randomUUID().slice(0, 8)}`;
      const [ch] = await tx
        .insert(schema.channels)
        .values({
          name: "Principal",
          phoneNumberId: pnid,
          wabaId: "1",
          accessTokenEnc: "x",
          appSecretEnc: "x",
          verifyToken: "x",
          status: "activo",
        })
        .returning({ id: schema.channels.id });
      if (!ch) throw new Error("sin canal");
      await tx
        .insert(schema.channelRoutes)
        .values({ channelId: ch.id, tenantId: o.org.id, phoneNumberId: pnid });
      const [ct] = await tx
        .insert(schema.contacts)
        .values({ phone: "593991112233", name: "Ana" })
        .returning({ id: schema.contacts.id });
      if (!ct) throw new Error("sin contacto");
      const [c] = await tx
        .insert(schema.conversations)
        .values({
          contactId: ct.id,
          channelId: ch.id,
          leadStage: "cerrado",
          leadStageAt: new Date(t0),
          lastMessageAt: new Date(t0),
        })
        .returning({ id: schema.conversations.id });
      if (!c) throw new Error("sin conversación");
      await tx.insert(schema.messages).values([
        { conversationId: c.id, direction: "in", author: "cliente", type: "text", body: "hola" },
        { conversationId: c.id, direction: "out", author: "ia", type: "text", body: "¡Hola!" },
      ]);
      return c.id;
    });
    const list = async (filter?: string) =>
      (
        await h.call(o.cookie, "GET", `/api/conversations${filter ? `?filter=${filter}` : ""}`)
      ).json() as { id: string; archivedAt: string | null; purgedAt: string | null }[];
    const msgs = async () =>
      ((await h.call(o.cookie, "GET", `/api/conversations/${convId}/messages`)).json() as unknown[])
        .length;

    // Antes de 72 h sigue en la bandeja.
    await runLeadHousekeeping(db, at(71), [o.org.id]);
    expect((await list()).map((c) => c.id)).toEqual([convId]);
    // A las 72 h se archiva: sale de la bandeja y del tablero, con sus mensajes.
    const r = await runLeadHousekeeping(db, at(73), [o.org.id]);
    expect(r.archived).toBe(1);
    expect(await list()).toEqual([]);
    expect((await h.call(o.cookie, "GET", "/api/leads")).json()).toEqual([]);
    expect((await list("archivadas")).map((c) => c.id)).toEqual([convId]);
    expect(await msgs()).toBe(2);

    // Escribe otra vez: vuelve a la bandeja como Interesado, con su historial.
    await withTenant(db, o.org.id, (tx) => reopenOnInbound(tx, convId));
    const [back] = await list();
    expect(back?.id).toBe(convId);
    expect(back?.archivedAt).toBeNull();
    expect(await msgs()).toBe(2);

    // Se cierra de nuevo y pasan más de 6 meses archivada: quedan el resumen sin mensajes.
    await withTenant(db, o.org.id, (tx) =>
      tx
        .update(schema.conversations)
        .set({ leadStage: "cerrado", leadStageAt: new Date(t0) })
        .where(eq(schema.conversations.id, convId)),
    );
    await runLeadHousekeeping(db, at(73), [o.org.id]);
    expect((await runLeadHousekeeping(db, at(72 + 179 * 24), [o.org.id])).purged).toBe(0);
    expect((await runLeadHousekeeping(db, at(74 + 181 * 24), [o.org.id])).purged).toBe(1);
    const [summary] = await list("archivadas");
    expect(summary?.id).toBe(convId);
    expect(summary?.purgedAt).not.toBeNull();
    expect(await msgs()).toBe(0);
  });
});
