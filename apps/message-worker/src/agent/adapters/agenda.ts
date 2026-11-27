import { createHash } from "node:crypto";
import { tenantContext, type createRuntimePools } from "@agendia/db";
import { emptyAgendaDialogue } from "../../../../../packages/domain/src/whatsapp/agenda.ts";
import type { PostgresAiJob } from "../../jobs/ai-job.ts";
import type { AgentToolSession, AgentSessionOutcome, AgentToolDiagnostics } from "../tools.ts";
import { AgendaTurn } from "../turn.ts";

type Pools = ReturnType<typeof createRuntimePools>;

export class PostgresWhatsAppAgenda {
  private readonly turn: AgendaTurn;

  constructor(private pools: Pools, clock = () => new Date().toISOString(), diagnose?: AgentToolDiagnostics) {
    this.turn = new AgendaTurn(clock, diagnose);
  }
  private context(job: PostgresAiJob) {
    return tenantContext({ businessId: job.businessId, actorId: "message-worker", role: "internal_worker", requestId: job.correlationId });
  }
  /** Don't send from the callback: provider and staged effects run under the source,
   * dialogue and calendar fences until the reply and its effects commit together. */
  async withAgentSession(job: PostgresAiJob,
    converse: (session: AgentToolSession) => Promise<string>): Promise<AgentSessionOutcome> {
    let completedSession: AgentToolSession | undefined;
    try {
      const outcome = await this.pools.worker.run(this.context(job), async repo => {
        const source = await repo.lockAgendaSource(job.messageId);
        if (!source || source.business_id !== job.businessId) return { status: "not_current" } as const;
        const phone = await repo.agendaSender(job.messageId);
        const storedDialogue = phone ? await repo.lockAgendaDialogue(job.businessId, source.connection_id, phone) : emptyAgendaDialogue();
        await repo.acquireBusinessCalendarLock({ businessId: job.businessId });
        const turn = await this.turn.run(repo, job.businessId, source, phone, storedDialogue,
          () => repo.latestAgendaActionSequence(job.businessId, source.connection_id, source.conversation_id, phone!), converse);
        const { text, dialogue, actions, pendingCleared } = turn;
        completedSession = turn.session;
        if (text === null) {
          if (!await repo.saveSilentCompletion(job.messageId, job.businessId)) throw new Error("Agent source changed before atomic save");
          await repo.recordAgendaReceipt(job.businessId, job.messageId, null, "silent");
          await repo.appendAudit(job.businessId, {
            eventType: "whatsapp.agenda.silent", outcome: "success",
            eventHash: createHash("sha256").update(job.messageId).digest("hex"),
          });
          return { status: "silent" } as const;
        }
        const output = await repo.saveGenerated(job.messageId, job.businessId, text);
        if (!output) throw new Error("Agent source changed before atomic save");
        turn.recordPresentation(output.outbound_id);
        if (phone) await repo.saveAgendaDialogue(job.businessId, source.connection_id, phone, dialogue);
        await repo.recordAgendaReceipt(job.businessId, job.messageId, output.outbound_id,
          actions[0]?.operation ?? (pendingCleared ? "clear_pending" : "agent"));
        await repo.appendAudit(job.businessId, {
          eventType: actions.length ? "whatsapp.agenda.saved" : "whatsapp.agenda.reply", outcome: "success",
          eventHash: createHash("sha256").update(job.messageId).digest("hex"),
        });
        for (const action of actions) await repo.enqueueOutbox(job.businessId, "appointment.changed", `agenda:${job.messageId}`, {
          appointmentId: action.appointmentId, sourceMessageId: job.messageId,
        });
        return { status: "committed", outboundId: output.outbound_id, actions } as const;
      });
      if (outcome.status === "committed" || outcome.status === "silent") completedSession?.reportCompletedTurn();
      return outcome;
    } catch {
      // The source remains retryable and no SQL/provider details become customer facts.
      return { status: "infrastructure_failure" };
    }
  }
}
