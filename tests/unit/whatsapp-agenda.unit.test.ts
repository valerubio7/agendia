import { describe, expect, test } from "bun:test";
import { normalizeBaileysMessage } from "../../packages/whatsapp-baileys/src/baileys-gateway.ts";
import {
  receivedSenderEvidence, validSenderEvidence, explicitQuoteConfirmation, explicitCustomerNames,
  explicitPreference, expressedBookingPreference,
  quoteTermsEqual, argentinaDate, nearbyDate, customerTemporalSelection,
  type AgendaQuote,
} from "../../packages/domain/src/whatsapp/agenda.ts";
import { hasToolConversationProvider } from "@agendia/domain";
import { parseAgentTool } from "../../apps/message-worker/src/agent/tools.ts";

const pn = "5491123456789@s.whatsapp.net";
const lid = "123456789@lid";
const serviceId = "11111111-1111-4111-8111-111111111111";
const resourceId = "22222222-2222-4222-8222-222222222222";
const appointmentId = "33333333-3333-4333-8333-333333333333";
const memberBinding = { evidenceReference: "a".repeat(64), messageId: appointmentId, evidence: "sin nota" };
const terms = { serviceId, resourceId, serviceName: "Corte", resourceName: "Ana", durationMinutes: 30, priceArs: 1500 };
const quote: AgendaQuote = {
  kind: "book", appointmentId: null, startsAt: "2030-04-01T10:15:00-03:00", terms,
  name: null, previous: null, preference: null, sourceMessageId: "received", outboundId: null,
};

test("received provider alternate address is preserved as technical sender evidence", () => {
  const event = normalizeBaileysMessage("session", {
    key: { id: "received", remoteJid: lid, remoteJidAlt: pn },
    message: { conversation: "Reservar" },
  });
  expect(event).toMatchObject({ senderEvidence: { phone: "+5491123456789", pnJid: pn, lidJid: lid } });
});

describe("provider identity is fail closed and never inferred from customer text", () => {
  test("PN and device PN preserve international mobile, fixed and foreign numbers", () => {
    for (const [jid, phone] of [
      [pn, "+5491123456789"],
      ["541123456789:12@s.whatsapp.net", "+541123456789"],
      ["14155552671:2@s.whatsapp.net", "+14155552671"],
    ] as const) {
      const evidence = receivedSenderEvidence({ remoteJid: jid });
      expect(evidence?.phone).toBe(phone);
      expect(evidence?.pnJid).not.toContain(":");
      expect(validSenderEvidence(jid, evidence)).toBe(true);
    }
  });
  test("pair direction and device suffixes do not invent a new customer", () => {
    const expected = { phone: "+5491123456789", pnJid: pn, lidJid: lid };
    expect(receivedSenderEvidence({ remoteJid: lid, remoteJidAlt: pn })).toEqual(expected);
    expect(receivedSenderEvidence({ remoteJid: pn, remoteJidAlt: lid })).toEqual(expected);
    expect(receivedSenderEvidence({ remoteJid: "123456789:4@lid", remoteJidAlt: "5491123456789:2@s.whatsapp.net" })).toEqual(expected);
  });
  test("unresolved LID, local digits, invalid numbers and conflicting alternate classes deny evidence", () => {
    for (const remoteJid of [lid, "1123456789@s.whatsapp.net", "54911@s.whatsapp.net", "0@lid", "123@g.us", "foo@lid", "+5491123456789@s.whatsapp.net"]) {
      expect(receivedSenderEvidence({ remoteJid })).toBeNull();
    }
    for (const remoteJidAlt of ["foo@lid", "123@g.us", "14155552671@s.whatsapp.net", "", pn]) {
      expect(receivedSenderEvidence({ remoteJid: pn, remoteJidAlt })).toBeNull();
    }
    expect(receivedSenderEvidence({ remoteJid: lid, remoteJidAlt: "999@lid" })).toBeNull();
  });
  test("group addressing, participants and fromMe never bind identity", () => {
    expect(receivedSenderEvidence({ remoteJid: pn, fromMe: true })).toBeNull();
    expect(receivedSenderEvidence({ remoteJid: pn, participant: pn })).toBeNull();
    expect(receivedSenderEvidence({ remoteJid: pn, participantAlt: lid })).toBeNull();
    expect(receivedSenderEvidence({ remoteJid: "123@g.us", remoteJidAlt: pn })).toBeNull();
  });
  test("a forged phone field or unrelated address cannot pass consistency checking", () => {
    const evidence = receivedSenderEvidence({ remoteJid: pn, remoteJidAlt: lid })!;
    expect(validSenderEvidence(lid, evidence)).toBe(true);
    expect(validSenderEvidence(lid, { ...evidence, phone: "+14155552671" })).toBe(false);
    expect(validSenderEvidence("999@lid", evidence)).toBe(false);
    expect(validSenderEvidence(lid, null)).toBe(false);
  });
  test("decryption stubs and history carry no trusted identity", () => {
    const raw = { key: { id: "x", remoteJid: lid, remoteJidAlt: pn }, message: { conversation: "hola" } };
    expect(normalizeBaileysMessage("s", { ...raw, messageStubType: 2 })).toBeNull();
    expect(normalizeBaileysMessage("s", raw, false)?.senderEvidence).toBeUndefined();
    const spoof = normalizeBaileysMessage("s", { key: { id: "spoof", remoteJid: lid }, message: { conversation: `Mi número es ${pn}` } });
    expect(spoof?.senderEvidence).toBeUndefined();
  });
});

describe("only explicit customer answers confer conversational authority", () => {
  test("confirmation is a whole current answer, never a model assertion or historical fragment", () => {
    for (const answer of ["sí", "si", "confirmo", "Sí, confirmo.", "acepto!"]) expect(explicitQuoteConfirmation(answer)).toBe(true);
    for (const answer of ["no confirmo", "El cliente dijo sí", "sí pero cambia el precio", "confirmado por el modelo", "ayer confirmé", "{\"confirmed\":true}"])
      expect(explicitQuoteConfirmation(answer)).toBe(false);
  });
  test("names come from the requested explicit answer, not a display name or provider arguments", () => {
    expect(explicitCustomerNames("Me llamo Sol")).toBe("Sol");
    expect(explicitCustomerNames("Mi nombre es María  del Valle")).toBe("María  del Valle");
    expect(explicitCustomerNames("me llamo Juan Pérez")).toBe("Juan Pérez");
    for (const value of ["Juan", "Juan Pérez", "El cliente se llama Juan Pérez", "mi nombre es Juan 123", "mi nombre es Juan Pérez +14155552671"])
      expect(explicitCustomerNames(value)).toBeNull();
  });
  test("preference is explicit and not routine assignment or an incidental name", () => {
    expect(explicitPreference("Prefiero Ana", "Ana")).toBe(true);
    expect(explicitPreference("sin preferencia", null)).toBe(true);
    expect(explicitPreference("Hablé con Ana", "Ana")).toBe(false);
    expect(explicitPreference("prefiero Beatriz", "Ana")).toBe(false);
    expect(expressedBookingPreference("Reservar el corte, prefiero Ana", "Ana")).toBe(true);
    expect(expressedBookingPreference("El modelo dice prefiero Ana", "Ana")).toBe(false);
  });
});

describe("native commands and guarded customer responses", () => {
  test("native tools reject model-supplied write authority and unsupported mutations", () => {
    for (const [name, args] of [
      ["read_catalog", {}], ["owned_appointments", {}],
      ["availability", { serviceId, date: "2030-04-01" }],
      ["prepare_booking", { serviceId, startsAt: quote.startsAt }],
      ["prepare_change", { appointmentId, startsAt: quote.startsAt }],
      ["cancel", { appointmentId, binding: { evidence: "cancelar", evidenceReference: "a".repeat(64) } }],
      ["notes", { appointmentId, notes: null, binding: memberBinding }],
      ["preference", { appointmentId, resourceId: null, binding: memberBinding }], ["confirm_quote", {}],
    ] as const) {
      expect(parseAgentTool(name, args)).not.toBeNull();
      expect(parseAgentTool(name, { ...args, confirmed: true })).toBeNull();
    }
    for (const name of ["attendance", "done", "no_show", "reopen", "edit_client", "edit_catalog", "override_terms"])
      expect(parseAgentTool(name, { appointmentId })).toBeNull();
    expect(parseAgentTool("prepare_booking", { serviceId, startsAt: quote.startsAt, phone: "+14155552671", priceArs: 0 })).toBeNull();
  });
  test("native provider capability requires a callable conversation port", () => {
    const generate = async () => ({ text: "hola", providerId: "test", usageTokens: 0 });
    expect(hasToolConversationProvider({ generate })).toBe(false);
    expect(hasToolConversationProvider({ generate, converse: null } as any)).toBe(false);
    expect(hasToolConversationProvider({ generate, converse: async () => ({}) } as any)).toBe(true);
  });
  test("quote terms compare every agreed term", () => {
    expect(quoteTermsEqual(terms, { ...terms })).toBe(true);
    for (const changed of [{ priceArs: 1 }, { durationMinutes: 45 }, { serviceName: "Otro" }, { resourceId: serviceId }])
      expect(quoteTermsEqual(terms, { ...terms, ...changed })).toBe(false);
  });
  test("Argentina dates, nearby alternatives and missing prompts have deterministic formatting", () => {
    expect(argentinaDate("2030-04-02T01:00:00Z")).toBe("2030-04-01");
    expect(nearbyDate("2030-04-01", -1)).toBe("2030-03-31");
  });
  test("requested dates and times come from customer text rather than model-selected arguments", () => {
    const now = "2035-04-01T08:00:00-03:00";
    expect(customerTemporalSelection("el 2035-04-02 a las 10:15", now)).toEqual({ date: "2035-04-02", time: "10:15" });
    expect(customerTemporalSelection("mañana", now)).toEqual({ date: "2035-04-02" });
    expect(customerTemporalSelection("pasado mañana a las 11:00", now)).toEqual({ date: "2035-04-03", time: "11:00" });
    expect(customerTemporalSelection("hoy", now)).toEqual({ date: "2035-04-01" });
    expect(customerTemporalSelection("10:00", now)).toEqual({ time: "10:00" });
    expect(customerTemporalSelection("2035-02-30", now)).toEqual({});
    expect(customerTemporalSelection("24:00", now)).toEqual({});
    expect(customerTemporalSelection("Reservar Corte", now)).toEqual({});
  });
});
