import { randomUUID } from "node:crypto";
import { AppointmentError, tenantContext, type AppointmentAvailabilityContext, type AppointmentChangeContext,
  type PostgresRepositories, type RegistryClient, type RolePool, type StoredAppointment, type TenantContext } from "@agendia/db";
import { canEditAppointmentNotes, ClientInputSchema, InstantSchema, resolveCustomerResourcePreference,
  type ConversationSummarizer, type ConversationSummaryContent, type ToolConversationProvider } from "@agendia/domain";
import { appointmentNotesCommand, assertAppointmentTransition } from "../../../../packages/db/src/repositories/appointments.ts";
import { emptyAgendaDialogue } from "../../../../packages/domain/src/whatsapp/agenda.ts";
import { boundedSummary } from "./context.ts";
import { converseAgent } from "./runtime.ts";
import { AgendaTurn, type AgendaPort, type AgendaTurnSource } from "./turn.ts";

type Reads = PostgresRepositories;
export type SimulationAgendaReads = {
  readonly businessId: string;
  loadContext(): Promise<{ profile: Record<string, string>; agent: Record<string, string> }>;
  listServices(): ReturnType<AgendaPort["listServices"]>;
  listResources(): ReturnType<AgendaPort["listResources"]>;
  getResource(id: string): ReturnType<Reads["getResource"]>;
  getBusinessCalendar(): ReturnType<Reads["getBusinessCalendar"]>;
  listBusinessClosures(): ReturnType<Reads["listBusinessClosures"]>;
  listAppointmentAvailability(input: unknown, options: {
    clock?: () => string; simulation: NonNullable<AppointmentAvailabilityContext["simulation"]>;
  }): ReturnType<Reads["listAppointmentAvailability"]>;
};

/** After admin authorization, bind every read to the selected tenant. */
export function postgresSimulationReads(pool: Pick<RolePool, "run">, trusted: TenantContext): SimulationAgendaReads {
  const context = tenantContext(trusted), { businessId } = context;
  return {
    businessId,
    loadContext: () => pool.run(context, async repo => {
      const profile = await repo.profile(), agent = await repo.agent();
      return { profile: profile ? { display_name: profile.displayName, description: profile.description, address: profile.address } : {},
        agent: agent ? { style: agent.style, business_instructions: agent.businessInstructions } : {} };
    }),
    listServices: () => pool.run(context, repo => repo.listServices()),
    listResources: () => pool.run(context, repo => repo.listResources(businessId)),
    getResource: id => pool.run(context, repo => repo.getResource(businessId, id)),
    getBusinessCalendar: () => pool.run(context, repo => repo.getBusinessCalendar(businessId)),
    listBusinessClosures: () => pool.run(context, repo => repo.listBusinessClosures(businessId)),
    listAppointmentAvailability: (input, { clock, simulation }) => pool.run(context,
      repo => repo.listAppointmentAvailability(businessId, input, { ...(clock ? { clock } : {}), simulation })),
  };
}

/** One ephemeral chat. The caller owns authorization, expiry and storage of this instance.
 * A rejected turn changes no session state. Overlapping calls are rejected, not queued. */
export class AgentSimulation {
  readonly #scope = randomUUID();
  #dialogue = emptyAgendaDialogue();
  #client: RegistryClient | null = null;
  #appointments = new Map<string, StoredAppointment>();
  #history: AgendaTurnSource["turns"] = [];
  #summary: { covered_through: string; structured_summary: ConversationSummaryContent } | null = null;
  #latestActionSequence = "0";
  #inFlight = false;
  readonly #agenda: AgendaTurn;

  constructor(private readonly reads: SimulationAgendaReads, private readonly provider: ToolConversationProvider,
    clock = () => new Date().toISOString(), private readonly summarizer?: ConversationSummarizer) {
    this.#agenda = new AgendaTurn(clock);
  }

  async #summarizeHistory() {
    const prior = this.#summary;
    const covered = this.#history.at(-1)?.sequence;
    // Match the worker's 8K history budget and summarize only beyond the prior boundary.
    // Unlike the queued worker, this turn can use the result immediately for committed history.
    if (!this.summarizer || !covered || covered === prior?.covered_through
      || this.#history.reduce((cost, turn) => cost + turn.raw_text.length + 24, 0) <= 8_000) return prior;
    try {
      const summary = await this.summarizer.summarize({ prior: prior ? structuredClone(prior.structured_summary) : null,
        messages: this.#history.filter(turn => Number(turn.sequence) > Number(prior?.covered_through ?? 0)).map(turn => ({
          sequence: Number(turn.sequence), role: turn.direction === "inbound" ? "customer" : "agent", text: turn.raw_text,
        })), correlationId: `summary:${this.#scope}:${covered}` });
      if (boundedSummary(summary)) return { covered_through: covered, structured_summary: structuredClone(summary) };
    } catch { /* Summary provider failure must not prevent a reply. */ }
    return prior;
  }

  async turn(text: string, correlationId: string, signal?: AbortSignal): Promise<{ text: string | null }> {
    if (this.#inFlight) throw new Error("Agent simulation turn already in progress");
    this.#inFlight = true;
    try {
      signal?.throwIfAborted();
      const summary = await this.#summarizeHistory();
      signal?.throwIfAborted();
      const { reads } = this;
      const customer = `simulation:${this.#scope}`;
      const appointments = new Map(this.#appointments);
      let client = this.#client;
      const get = (id: string) => {
        const ap = appointments.get(id.toLowerCase());
        if (!ap) throw new AppointmentError("UNKNOWN_OWNED_ID");
        return ap;
      };
      const save = (ap: StoredAppointment) => { appointments.set(ap.id, ap); return ap; };
      const preference = async (previous: string | null, context: AppointmentChangeContext) => {
        const chosen = resolveCustomerResourcePreference(previous, context.customerResourceExpression);
        if (context.customerResourceExpression?.kind === "chosen" && !await reads.getResource(chosen!))
          throw new AppointmentError("UNKNOWN_OWNED_ID");
        return chosen;
      };
      const sequence = Number(this.#history.at(-1)?.sequence ?? 0) + 1;
      const inbound = { id: randomUUID(), sequence: String(sequence), raw_text: text, direction: "inbound", processing_state: "pending" };
      const source: AgendaTurnSource = { ...inbound, ...await reads.loadContext(), connection_id: this.#scope,
        currentGroup: [inbound], turns: [...this.#history, inbound], summaries: summary ? [summary] : [] };
      const port: AgendaPort = {
        agendaSender: async id => source.turns.some(turn => turn.id === id && turn.direction === "inbound") ? customer : null,
        agendaQuoteDelivered: async id => id !== null && id === this.#dialogue.quote?.outboundId,
        findClientByCanonicalPhone: async phone => phone === customer ? client : null,
        listServices: () => reads.listServices(),
        listResources: () => reads.listResources(),
        getResource: (_, id) => reads.getResource(id),
        getBusinessCalendar: () => reads.getBusinessCalendar(),
        listBusinessClosures: () => reads.listBusinessClosures(),
        getAppointment: async (_, id) => appointments.get(id.toLowerCase()) ?? null,
        listAppointments: async () => [...appointments.values()].sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id)),
        listAppointmentAvailability: (_, input, { appointmentId, clock } = {}) => {
          const current = appointmentId ? get(appointmentId) : undefined;
          const busy = [...appointments.values()].filter(ap => ap.state === "confirmed" && ap.id !== current?.id)
            .map(({ startMs, endMs, terms }) => ({ startMs, endMs, resourceId: terms.resourceId }));
          return reads.listAppointmentAvailability(input, { ...(clock ? { clock } : {}), simulation: { ...(current ? { current } : {}), busy } });
        },
        // Local commands validate before touching the draft. Unhandled errors discard the whole turn.
        appointmentOperationSavepoint: work => work(port),
        createAppointment: async (_, input, context, { startMs, endMs, terms }) => {
          const customerResourcePreference = await preference(null, context);
          if (!client) {
            const name = ClientInputSchema.shape.name.safeParse(input.newClient?.name);
            if (!name.success) throw new AppointmentError("INVALID_INPUT");
            client = { id: randomUUID(), name: name.data, phone: customer };
          }
          return save({ id: randomUUID(), client, startsAt: input.startRaw, startMs, endMs, terms,
            state: "confirmed", origin: context.origin, notes: input.notes ?? null, customerResourcePreference });
        },
        changeAppointment: async (_, id, _input, context, { start, startMs, endMs, terms }) => {
          const current = get(id);
          const customerResourcePreference = await preference(current.customerResourcePreference, context);
          if (customerResourcePreference !== current.customerResourcePreference && Date.parse(context.now) >= current.startMs)
            throw new AppointmentError("STARTED_STRUCTURE_LOCKED");
          return save({ ...current, startsAt: start, startMs, endMs, terms, customerResourcePreference });
        },
        transitionAppointment: async (_, id, target, context) => {
          if (target !== "cancelled" || !InstantSchema.safeParse(context.now).success) throw new AppointmentError("INVALID_INPUT");
          const current = get(id);
          assertAppointmentTransition(current, target, context);
          return save({ ...current, state: target });
        },
        setAppointmentNotes: async (_, id, input, context) => {
          const parsed = appointmentNotesCommand.safeParse(input);
          if (!parsed.success || !InstantSchema.safeParse(context.now).success) throw new AppointmentError("INVALID_INPUT");
          const current = get(id);
          if (!canEditAppointmentNotes(current.state).ok) throw new AppointmentError("NOTES_LOCKED");
          return save({ ...current, notes: parsed.data.notes });
        },
        setAgendaPreference: async (_, id, resourceId, now) => {
          const current = get(id);
          if (current.state !== "confirmed") throw new AppointmentError("STATE_LOCKED");
          if (Date.parse(now) >= current.startMs) throw new AppointmentError("STARTED_STRUCTURE_LOCKED");
          if (resourceId !== null && !await reads.getResource(resourceId)) throw new AppointmentError("UNKNOWN_OWNED_ID");
          return save({ ...current, customerResourcePreference: resourceId });
        },
      };
      const outcome = await this.#agenda.run(port, reads.businessId, source, customer, structuredClone(this.#dialogue),
        async () => this.#latestActionSequence,
        session => converseAgent(this.provider, session, [...session.context.messages!], correlationId,
          { repairFinalJson: true, ...(signal ? { signal } : {}) }));
      signal?.throwIfAborted();
      if (outcome.text !== null) {
        const outbound = { id: randomUUID(), sequence: String(sequence + 1), direction: "outbound",
          raw_text: outcome.text, processing_state: "sent" };
        // A presented reply in this chat is delivered at local commit, without transport.
        outcome.recordPresentation(outbound.id);
        source.turns.push(outbound);
      }
      this.#history = source.turns;
      this.#summary = summary;
      this.#dialogue = outcome.dialogue;
      this.#appointments = appointments;
      this.#client = client;
      if (outcome.actions.length || outcome.pendingCleared) this.#latestActionSequence = inbound.sequence;
      return { text: outcome.text };
    } finally { this.#inFlight = false; }
  }
}
