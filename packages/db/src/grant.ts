/**
 * Operator tool: credit the personal workspace of an existing account.
 *   tsx packages/db/src/grant.ts <email> <tokens> <unique reference>
 * The reference makes it idempotent: running it twice credits once.
 */
import { and, eq, sql } from "drizzle-orm";
import { applyCredits } from "./credits";
import { db } from "./client";
import { member, organization, user } from "./schema";

const [email, amount, reference] = process.argv.slice(2);
const tokens = Number(amount);
if (!email || !Number.isInteger(tokens) || tokens <= 0 || !reference) throw new Error("usage: grant.ts <email> <tokens> <unique reference>");

const wallets = await db
  .select({ id: organization.id, credits: organization.credits })
  .from(organization)
  .innerJoin(member, and(eq(member.organizationId, organization.id), eq(member.role, "owner")))
  .innerJoin(user, eq(user.id, member.userId))
  .where(and(eq(sql`lower(${user.email})`, email.toLowerCase()), eq(organization.personal, true)));

if (wallets.length !== 1) {
  console.log(`[grant] ${reference}: ${wallets.length ? "several personal workspaces" : "no such account"}, nothing credited`);
} else {
  const applied = await applyCredits({ organizationId: wallets[0]!.id, delta: tokens, reason: "admin_adjustment", idempotencyKey: `grant:${reference}` });
  const [after] = await db.select({ credits: organization.credits }).from(organization).where(eq(organization.id, wallets[0]!.id));
  console.log(`[grant] ${reference}: ${applied ? `+${tokens}` : "already credited"}, balance ${wallets[0]!.credits} -> ${after!.credits}`);
}
process.exit(0);
