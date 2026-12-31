// What a person is told when sign-in is refused with auth.errAccountRestricted (api/src/services/sanctions.ts restrictionExtra):
// { kind, reasonCode, publicNote, expiresAt, appealUrl } sit beside the code in the error body.
//   security_lock : the fixed generic text, and the support mailbox it tells the person to write to. A public note is never shown for a
//                   lock, whatever the body carries.
//   ban           : "banned" + the reason the staff wrote to the person + an appeal link when there is one.
//   suspension    : the same, with the end time.
// Pure (no DOM): tested in test/restriction.test.ts. The DOM half is restriction.ts.

export interface RestrictionView {
  /** Paragraphs, the first is the headline. */
  lines: string[];
  /** Only an https URL ever becomes a link. */
  appeal: { url: string; label: string } | null;
  /** A mailto contact: support for a security lock, else only when there is no https appeal URL. */
  contact: { address: string; label: string } | null;
}

type Say = (key: string, vars?: Record<string, string | number>) => string;

/** The URL when it is a well-formed https URL, else null: the only kind a staff-written link may be rendered or followed as. */
export const httpsUrl = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  try {
    return new URL(v).protocol === "https:" ? v : null;
  } catch {
    return null;
  }
};

/** The text for an error body, in the language `say` speaks. Null when the body does not describe a known restriction. */
export function restrictionView(body: Record<string, unknown>, say: Say, when: (ms: number) => string, supportEmail?: string): RestrictionView | null {
  const kind = body.kind;
  if (kind === "security_lock") {
    return { lines: [say("restrictedLock")], appeal: null, contact: supportEmail ? { address: supportEmail, label: say("restrictedSupport") } : null };
  }
  if (kind !== "ban" && kind !== "suspension") return null;
  const until = kind === "suspension" && typeof body.expiresAt === "number" ? when(body.expiresAt) : null;
  const lines = [kind === "ban" ? say("restrictedBan") : until ? say("restrictedSuspension", { until }) : say("restrictedSuspensionOpen")];
  const note = typeof body.publicNote === "string" ? body.publicNote.trim() : "";
  if (note) lines.push(say("restrictedReason", { reason: note }));
  const url = httpsUrl(body.appealUrl);
  return {
    lines,
    appeal: url ? { url, label: say("restrictedAppeal") } : null,
    contact: !url && supportEmail ? { address: supportEmail, label: say("restrictedContact") } : null,
  };
}
