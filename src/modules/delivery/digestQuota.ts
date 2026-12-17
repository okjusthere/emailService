import { z } from "zod";
import { inTransaction } from "../../db/transactions.js";

const slotKey = "ACS_DIGEST_RESERVATIONS";
const reservations = z.object({
  cooldown: z.number(),
  slots: z.array(z.object({ id: z.string(), at: z.number() })),
});
type Reservation = { state: "ready" | "duplicate" } | { state: "limited"; wait: number };

// Campaigns reserve at most 60 submissions/hour, with up to three polls each.
// Keep 4 of the subscription's 100 hourly submissions spare, even across replicas.
export async function digestQuota(id: string, rejectedFor?: number): Promise<Reservation> {
  return inTransaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(891011, -2)`;
    const setting = await tx.systemSetting.findUnique({ where: { key: slotKey } });
    const [{ clock }] = await tx.$queryRaw<[{ clock: Date }]>`SELECT clock_timestamp() AS clock`;
    const now = clock.getTime();
    const state = reservations.parse(setting?.value ?? { cooldown: 0, slots: [] });
    state.slots = state.slots.filter((s) => s.at > now - 86400000);
    if (rejectedFor !== undefined) {
      // Release only a proven pre-acceptance throttle. An uncertain operation stays reserved.
      state.slots = state.slots.filter((s) => s.id !== id);
      state.cooldown = Math.max(state.cooldown, now + rejectedFor * 1000);
    } else {
      if (state.slots.some((s) => s.id === id)) return { state: "duplicate" };
      const recent = state.slots.filter((s) => s.at > now - 3600000);
      const sameTick = recent.filter((s) => Math.floor(s.at / 300000) === Math.floor(now / 300000));
      const until = Math.max(
        state.cooldown,
        recent.length >= 36 ? recent[0]!.at + 3600000 : 0,
        sameTick.length >= 3 ? (Math.floor(now / 300000) + 1) * 300000 : 0
      );
      if (until > now) return { state: "limited", wait: Math.ceil((until - now) / 1000) };
      state.slots.push({ id, at: now });
    }
    await tx.systemSetting.upsert({
      where: { key: slotKey },
      create: { key: slotKey, value: state },
      update: { value: state },
    });
    return { state: "ready" };
  });
}
