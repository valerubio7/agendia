import { tenantContext, type createRuntimePools } from "@agendia/db";
import type { SenderEvidence } from "../../../packages/domain/src/whatsapp/agenda.ts";

export type InboundMessageKind =
  | "text"
  | "image"
  | "audio"
  | "video"
  | "document";
export interface InboundWhatsAppEvent {
  sessionPublicId: string;
  providerMessageId: string;
  remoteJid: string;
  chatType: "individual" | "group";
  fromMe: boolean;
  kind: InboundMessageKind;
  text: string | null;
  receivedAt: number;
  senderEvidence?: SenderEvidence;
  loadVoice?(): Promise<Uint8Array>;
}

export type InboundOutcome =
  | "unknown_session"
  | "duplicate"
  | "ignored_group"
  | "generated_echo"
  | "accepted_business"
  | "ignored_non_text"
  | "automation_inactive"
  | "voice_superseded"
  | "accepted";
export interface InboundResult {
  outcome: InboundOutcome;
  sequence?: number;
}

export function classifyInbound(
  event: InboundWhatsAppEvent,
):
  | Exclude<
      InboundOutcome,
      "unknown_session" | "duplicate" | "automation_inactive" | "generated_echo" | "voice_superseded"
    > {
  if (event.chatType === "group") return "ignored_group";
  if (event.kind !== "text" || event.text === null) return "ignored_non_text";
  return event.fromMe ? "accepted_business" : "accepted";
}

type Pools = ReturnType<typeof createRuntimePools>;
class VoiceAdmissionRejected extends Error {
  constructor(readonly outcome: InboundOutcome) { super(outcome); }
}

// Caps paid transcription per sender: a few notes per hour cover real use, a flood does not run up the bill.
const MAX_TRANSCRIPTIONS_PER_JID = 5;
const TRANSCRIPTION_WINDOW_MS = 60 * 60_000;

export class PostgresInboundHandler {
  private readonly transcriptions = new Map<string, number[]>();
  constructor(private pools: Pools, private transcribe?: (bytes: Uint8Array) => Promise<string | null>) {}

  private admitTranscription(jid: string): boolean {
    const now = Date.now();
    // Forget senders whose window expired, so the map stays bounded by recent senders.
    for (const [key, times] of this.transcriptions)
      if (now - times[times.length - 1]! >= TRANSCRIPTION_WINDOW_MS) this.transcriptions.delete(key);
    const recent = (this.transcriptions.get(jid) ?? []).filter(at => now - at < TRANSCRIPTION_WINDOW_MS);
    if (recent.length >= MAX_TRANSCRIPTIONS_PER_JID) {
      this.transcriptions.set(jid, recent);
      return false;
    }
    this.transcriptions.set(jid, [...recent, now]);
    return true;
  }

  async recoverVoice(sessionPublicId: string, ownership: string): Promise<void> {
    const route = await this.pools.manager.run(undefined, r => r.routeSession(sessionPublicId));
    if (!route) return;
    const context = tenantContext({
      businessId: route.business_id, actorId: "whatsapp-manager",
      role: "internal_worker", requestId: "voice-recovery",
    });
    const pending = await this.pools.manager.run(context, r => r.abandonedVoice(route.connection_id, ownership));
    for (const { id } of pending)
      await this.pools.manager.run(context, r => r.finishVoice({
        messageId: id, connectionId: route.connection_id, sessionPublicId, ownership, recover: true,
      }, null));
  }

  async handle(event: InboundWhatsAppEvent, ownership?: string): Promise<InboundResult> {
    const route = await this.pools.manager.run(undefined, (r) =>
      r.routeSession(event.sessionPublicId),
    );
    if (!route) return { outcome: "unknown_session" };
    const loadVoice = event.kind === "audio" && event.chatType === "individual" && !event.fromMe
      ? event.loadVoice : undefined;
    const lease = ownership ? { sessionPublicId: event.sessionPublicId, ownership } : undefined;
    if (loadVoice && !lease) return { outcome: "unknown_session" };
    let outcome: InboundOutcome = loadVoice ? "accepted" : classifyInbound(event);
    if (
      !loadVoice && outcome === "accepted" &&
      (route.business_status !== "active" || !route.agent_active)
    )
      outcome = "automation_inactive";
    const context = tenantContext({
      businessId: route.business_id,
      actorId: "whatsapp-manager",
      role: "internal_worker",
      requestId: `inbound:${event.providerMessageId}`,
    });
    try {
      const stored = await this.pools.manager.run(context, async (r) => {
        const result = await r.ingestInbound({
          businessId: route.business_id,
          connectionId: route.connection_id,
          providerId: event.providerMessageId,
          remoteJid: event.remoteJid,
          text: event.text,
          receivedAt: new Date(event.receivedAt),
          classification: outcome,
          ...(outcome === "accepted" && event.senderEvidence ? { senderEvidence: event.senderEvidence } : {}),
          ...(lease ? (loadVoice ? { voice: true, lease } : { lease }) : {}),
        });
        // A stale socket must not consume the receipt before the current one sees it.
        if (result?.outcome) throw new VoiceAdmissionRejected(result.outcome);
        return result;
      });
      if (!stored) return { outcome: "duplicate" };
      if (loadVoice && lease && stored.messageId) {
        const source = { ...lease, messageId: stored.messageId, connectionId: route.connection_id };
        try {
          let text: string | null = null;
          if (this.transcribe) {
            const bytes = await Promise.resolve().then(loadVoice).catch(() => null);
            if (bytes?.byteLength) {
              const eligible = await this.pools.manager.run(context, r => r.finishVoice(source));
              if (eligible !== "accepted") return { outcome: eligible };
              if (this.admitTranscription(event.remoteJid)) {
                try { text = (await this.transcribe(bytes))?.trim() || null; }
                catch { /* The worker asks for a resend without involving the agent. */ }
              }
            }
          }
          const finished = await this.pools.manager.run(context, r => r.finishVoice(source, text));
          if (finished !== "accepted") return { outcome: finished };
        } catch (error) {
          // Do not leave the stored note pending until the next open; one best-effort retry, then surface the cause.
          await this.pools.manager.run(context, r => r.finishVoice(source, null)).catch(() => undefined);
          throw error;
        }
      }
      if (stored.generatedEcho) return { outcome: "generated_echo" };
      if (outcome !== "accepted" && outcome !== "accepted_business") return { outcome };
      if (stored.sequence === undefined)
        throw new Error("accepted message was not persisted");
      return { outcome, sequence: stored.sequence };
    } catch (error) {
      if (error instanceof VoiceAdmissionRejected) return { outcome: error.outcome };
      throw error;
    }
  }
}
