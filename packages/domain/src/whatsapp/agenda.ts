import { normalizeClientPhone } from "../clients.ts";
import { parseCalendarDateMs } from "../business-calendar/values.ts";
import type { AppointmentTermsSnapshot } from "../appointments/lifecycle.ts";

/** Only the received-message adapter may create this evidence. Never parse user prose as an address. */
export interface SenderEvidence {
  phone: string;
  pnJid: string;
  lidJid: string | null;
}
export interface ProviderAddressKey {
  remoteJid?: string | null;
  remoteJidAlt?: string | null;
  participant?: string | null;
  participantAlt?: string | null;
  fromMe?: boolean | null;
}
const pnAddress = /^([1-9][0-9]{6,14})(?::([0-9]+))?@s\.whatsapp\.net$/;
const lidAddress = /^([1-9][0-9]{0,19})(?::([0-9]+))?@lid$/;
function address(jid: string) {
  const pn = pnAddress.exec(jid);
  if (pn) {
    // Adding + is mandatory: manual Argentina defaults are not provider identity evidence.
    const phone = normalizeClientPhone(`+${pn[1]}`);
    return phone ? { kind: "pn" as const, jid: `${pn[1]}@s.whatsapp.net`, phone } : null;
  }
  const lid = lidAddress.exec(jid);
  return lid ? { kind: "lid" as const, jid: `${lid[1]}@lid`, phone: null } : null;
}
export function receivedSenderEvidence(key: ProviderAddressKey): SenderEvidence | null {
  if (key.fromMe || key.participant || key.participantAlt || !key.remoteJid) return null;
  const primary = address(key.remoteJid);
  if (!primary) return null;
  const alternate = key.remoteJidAlt == null ? null : address(key.remoteJidAlt);
  if (key.remoteJidAlt != null && (!alternate || alternate.kind === primary.kind)) return null;
  const pn = primary.kind === "pn" ? primary : alternate?.kind === "pn" ? alternate : null;
  const lid = primary.kind === "lid" ? primary : alternate?.kind === "lid" ? alternate : null;
  if (!pn?.phone) return null;
  return { phone: pn.phone, pnJid: pn.jid, lidJid: lid?.jid ?? null };
}
export function validSenderEvidence(remoteJid: string, evidence: SenderEvidence | null | undefined): boolean {
  if (!evidence) return false;
  const primary = address(remoteJid);
  if (!primary || (primary.jid !== evidence.pnJid && primary.jid !== evidence.lidJid)) return false;
  const reconstructed = receivedSenderEvidence({
    remoteJid: evidence.pnJid,
    ...(evidence.lidJid ? { remoteJidAlt: evidence.lidJid } : {}),
  });
  return reconstructed !== null && reconstructed.phone === evidence.phone
    && reconstructed.pnJid === evidence.pnJid && reconstructed.lidJid === evidence.lidJid;
}

export interface AgendaQuote {
  kind: "book" | "change";
  appointmentId: string | null;
  startsAt: string;
  terms: AppointmentTermsSnapshot;
  preference: string | null;
  /** A change quote binds the inspected appointment, not merely its identifier. */
  previous: string | null;
  name: string | null;
  sourceMessageId: string;
  outboundId: string | null;
}
export interface AgendaDialogue {
  quote: AgendaQuote | null;
  awaitingNames: boolean;
  /** Concrete expected answers, not a permanent conversation-wide agenda mode. */
  awaiting?: readonly string[];
  requestedDate?: string;
  requestedTime?: string;
  /** Pending booking only: explicit customer preference and verified name survive offers. */
  bookingPreference?: string | null;
  bookingUnresolvedPreference?: boolean;
  bookingName?: string | null;
  /** Exact delivered booking quote accepted before its missing name was supplied. */
  acceptedBookingQuote?: string;
  /** Missing service/resource choices are scoped to an inspected owned appointment. */
  change?: { appointmentId: string; previous: string; kind: "service" | "resource" };
  /** Owned appointment and inspected structure bind a multi-turn reschedule selection. */
  reschedule?: {
    appointmentId: string;
    previous: string;
    serviceId: string;
    resourceId: string | null;
    preference?: string | null;
    unresolvedPreference?: boolean;
    date?: string;
    time?: string;
  };
}
export const emptyAgendaDialogue = (): AgendaDialogue => ({ quote: null, awaitingNames: false });
const plain = (text: string) => text.trim().normalize("NFC").toLocaleLowerCase("es-AR");
/** A model's 'confirmed' assertion, a past summary, and an embedded yes are not consent. */
export function explicitQuoteConfirmation(text: string): boolean {
  return /^(sí|si|confirmo|sí, confirmo|si, confirmo|confirmar|acepto)[.!]?$/u.test(plain(text));
}
export function explicitCustomerNames(text: string): string | null {
  const name = /^(?:mi nombre es|me llamo)\s+([\p{L}][\p{L}\p{M}'’ -]*)$/iu.exec(text.trim())?.[1];
  return name && name.length <= 100 ? name : null;
}
export function explicitPreference(text: string, resourceName: string | null): boolean {
  if (resourceName === null) return /^(?:sin preferencia|quitar preferencia)[.!]?$/iu.test(text.trim());
  // Exact expression; a quoted history, resource mentions or model inference are insufficient.
  return plain(text).replace(/[.!]$/, "") === `prefiero ${plain(resourceName)}`;
}
export function expressedBookingPreference(text: string, resourceName: string): boolean {
  const value = plain(text).replace(/[.!]$/, "");
  const expression = `prefiero ${plain(resourceName)}`;
  return value === expression || value.endsWith(`, ${expression}`) || value.endsWith(`; ${expression}`);
}
export function quoteTermsEqual(a: AppointmentTermsSnapshot, b: AppointmentTermsSnapshot): boolean {
  return a.serviceId === b.serviceId && a.resourceId === b.resourceId
    && a.serviceName === b.serviceName && a.resourceName === b.resourceName
    && a.durationMinutes === b.durationMinutes && a.priceArs === b.priceArs;
}
export function argentinaDate(instant: string): string {
  return new Date(Date.parse(instant) - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
export function nearbyDate(date: string, offset: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + offset * 86400000).toISOString().slice(0, 10);
}
export function customerTemporalSelection(text: string, now: string): { date?: string; time?: string } {
  const selected: { date?: string; time?: string } = {};
  const date = /\b([0-9]{4}-[0-9]{2}-[0-9]{2})\b/u.exec(text);
  if (date && parseCalendarDateMs(date[1]) !== undefined) selected.date = date[1]!;
  const value = plain(text);
  if (!selected.date) {
    if (/\bpasado mañana\b/u.test(value)) selected.date = nearbyDate(argentinaDate(now), 2);
    else if (/\bmañana\b/u.test(value)) selected.date = nearbyDate(argentinaDate(now), 1);
    else if (/\bhoy\b/u.test(value)) selected.date = argentinaDate(now);
    else {
      const weekdays = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
      const requested = weekdays.findIndex(day => value.includes(day));
      if (requested >= 0) {
        const today = argentinaDate(now);
        const weekday = new Date(`${today}T12:00:00Z`).getUTCDay();
        selected.date = nearbyDate(today, (requested - weekday + 7) % 7);
      }
    }
  }
  const time = /(?:^|\s)([01]?[0-9]|2[0-3]):([0-5][0-9])(?:\s|[.,!]|$)/u.exec(text);
  if (time) selected.time = `${time[1]!.padStart(2, "0")}:${time[2]}`;
  return selected;
}
