import { randomUUID } from "node:crypto";
import {
  sealLinkCode,
  tenantContext,
  type createRuntimePools,
} from "@agendia/db";
import type { InboundWhatsAppEvent } from "./inbound.ts";

export type BaileysLifecycleEvent =
  | { type: "qr"; value: string }
  | { type: "open"; linkedNumber: string }
  | { type: "transient-close" }
  | { type: "logout" }
  | { type: "corrupt" }
  | { type: "inbound-failed" };

export interface WhatsAppGateway {
  connect(
    connectionId: string,
    onEvent: (event: BaileysLifecycleEvent) => unknown,
    onInbound?: (event: InboundWhatsAppEvent) => unknown,
    sessionPublicId?: string,
  ): unknown | Promise<unknown>;
}

type Pools = ReturnType<typeof createRuntimePools>;
const RESTART_CONCURRENCY = 5;
type Lease = { closed: Promise<void>; close(): void };
export class PostgresWhatsAppManager {
  private readonly active = new Map<
    string,
    {
      lease: Lease;
      heartbeat: ReturnType<typeof setInterval>;
      done: Promise<void>;
      ownership: string;
    }
  >();
  constructor(
    private readonly pools: Pools,
    private readonly ownerId: string,
    private readonly gatewayFor: (businessId: string) => WhatsAppGateway,
    private readonly heartbeatMs = 15_000,
    private readonly onInbound: (event: InboundWhatsAppEvent, ownership: string) => unknown = () =>
      undefined,
    private readonly linkCodeKey: Buffer = Buffer.alloc(32),
    private readonly onConnected?: (sessionPublicId: string, ownership: string) => Promise<void>,
  ) {}
  private context(businessId: string) {
    return tenantContext({
      businessId,
      actorId: this.ownerId,
      role: "internal_worker",
      requestId: `whatsapp-manager:${this.ownerId}`,
    });
  }
  private async start(
    businessId: string,
    id: string | undefined,
    now: number,
    command?: { command_id: string; claim: string },
  ): Promise<boolean> {
    const context = this.context(businessId);
    if (!id)
      await this.pools.manager.run(context, (repo) =>
        repo.saveConnection(randomUUID(), businessId),
      );
    const connection = await this.pools.manager.run(context, (repo) =>
      repo.connection(),
    );
    id = connection?.id;
    if (!id || !connection) return false;
    const active = this.active.get(id);
    if (active) {
      if (command) await this.pools.manager.run(context, repo =>
        repo.completeWhatsAppLink(command.command_id, command.claim, active.ownership));
      return false;
    }
    const release = await this.pools.manager.reserveAdvisoryLock(id);
    if (!release) return false;
    let lease: Lease | undefined;
    let handedOff = false;
    const ownership = randomUUID();
    try {
      const link: { token?: string } = {};
      const admitted = await this.pools.manager.run(context, async (repo) => {
        await repo.takeOverWhatsApp(id!, this.ownerId, ownership, new Date(now));
        if (command && !await repo.admitWhatsAppLink(id!, command.command_id, command.claim)) return false;
        await repo.recordRuntimeEvent(businessId, {
          code: "whatsapp.manager.started",
          outcome: "success",
          source: "whatsapp-manager",
          actorId: this.ownerId,
          requestId: context.requestId,
          severity: "info",
        });
        const current = await repo.currentLinkCode(new Date(now));
        if (current) link.token = current.token;
        return true;
      });
      if (!admitted) return false;
      // A replay after open/logout is already admitted, not a new link request.
      const admittedConnection = command ? await this.pools.manager.run(context, repo => repo.connection()) : null;
      if (command && (!admittedConnection?.linkPending || admittedConnection.linkCommandId !== command.command_id)) {
        await this.pools.manager.run(context, repo =>
          repo.completeWhatsAppLink(command.command_id, command.claim, ownership));
        return true;
      }
      const pending: Promise<unknown>[] = [];
      let connected: unknown;
      try {
        connected = await this.gatewayFor(businessId).connect(
          id,
          (event) => {
            const work = this.apply(context, businessId, id!, ownership, event, now, link)
              .then(opened => {
                if (opened === true) return this.onConnected?.(connection.sessionPublicId, ownership);
              });
            pending.push(work);
            return work;
          },
          (event) => this.onInbound(event, ownership),
          connection.sessionPublicId,
        );
      } catch (error) {
        // Only unreadable credentials are terminal; anything else stays restorable.
        const corrupt = error instanceof Error && error.message === "authentication record corrupt";
        await this.pools.manager.run(context, async (repo) => {
          if (!await repo.lockWhatsAppOwnership(id!, ownership)) return;
          // Keep the admission pending on a failed connect, so restart can resume it.
          await repo.setWhatsAppState(id!, corrupt ? "ERROR" : "RECONNECTING", new Date(now));
          if (link.token) await repo.invalidateLinkCode(id!, link.token);
          await repo.recordRuntimeEvent(businessId, {
            code: "whatsapp.connection_failed",
            outcome: "failure",
            source: "whatsapp-manager",
            actorId: this.ownerId,
            requestId: context.requestId,
            severity: "error",
          });
        });
        return false;
      }
      if (connected && typeof connected === "object" && "closed" in connected)
        lease = connected as Lease;
      await Promise.all(pending);
      if (command) await this.pools.manager.run(context, repo =>
        repo.completeWhatsAppLink(command.command_id, command.claim, ownership));
      if (lease) {
        let heartbeatWork = Promise.resolve<unknown>(undefined), superseded = false;
        const heartbeat = setInterval(() => {
          heartbeatWork = heartbeatWork
            .then(async () => {
              if (superseded) return;
              const updated = await this.pools.manager.run(context, (repo) =>
                repo.heartbeatWhatsApp(id!, this.ownerId, new Date(), ownership),
              );
              // No row left for our ownership token: another manager took over, so stop this socket.
              if (updated.count === 0) {
                superseded = true;
                lease!.close();
              }
            })
            .catch(() => undefined);
        }, this.heartbeatMs);
        // The lock session died: another manager may now acquire the session.
        void release.lost?.then(() => lease!.close());
        const done = lease.closed.finally(async () => {
          clearInterval(heartbeat);
          this.active.delete(id!);
          try {
            await heartbeatWork;
            await this.pools.manager.run(context, (repo) =>
              repo.releaseWhatsApp(id!, this.ownerId, ownership),
            );
          } finally {
            await release();
          }
        });
        this.active.set(id, { lease, heartbeat, done, ownership });
        handedOff = true;
      }
      return true;
    } finally {
      if (!handedOff) {
        try {
          lease?.close();
          await this.pools.manager.run(context, repo => repo.releaseWhatsApp(id!, this.ownerId, ownership));
        } finally { await release(); }
      }
    }
  }
  private apply(
    context: ReturnType<PostgresWhatsAppManager["context"]>,
    businessId: string,
    id: string,
    ownership: string,
    event: BaileysLifecycleEvent,
    now: number,
    link: { token?: string },
  ) {
    return this.pools.manager.run(context, async (repo) => {
      if (!await repo.lockWhatsAppOwnership(id, ownership)) return;
      if (event.type === "inbound-failed")
        return repo.recordTechnicalEvent(businessId, "whatsapp-manager", "whatsapp.inbound_failed", "error");
      if (event.type === "qr") {
        const token = randomUUID();
        link.token = token;
        await repo.replaceLinkCode(
          id,
          sealLinkCode(this.linkCodeKey, businessId, id, token, event.value),
          new Date(now + 5 * 60_000),
        );
        return repo.recordRuntimeEvent(businessId, {
          code: "whatsapp.link_qr_available",
          outcome: "success",
          source: "whatsapp-manager",
          actorId: this.ownerId,
          requestId: context.requestId,
          severity: "info",
        });
      }
      const mapped =
        event.type === "open"
          ? {
              state: "CONNECTED",
              code: "whatsapp.connected",
              outcome: "success",
              severity: "info",
            }
          : event.type === "transient-close"
            ? {
                state: "RECONNECTING",
                code: "whatsapp.disconnected",
                outcome: "failure",
                severity: "warning",
              }
            : event.type === "logout"
              ? {
                  state: "LINK_REQUIRED",
                  code: "whatsapp.link_required",
                  outcome: "success",
                  severity: "warning",
                }
              : {
                  state: "ERROR",
                  code: "whatsapp.connection_failed",
                  outcome: "failure",
                  severity: "error",
                };
      await repo.setWhatsAppState(
        id,
        mapped.state,
        new Date(now),
        event.type === "open" ? event.linkedNumber : undefined,
      );
      if (link.token && ["open", "logout", "corrupt"].includes(event.type))
        await repo.invalidateLinkCode(id, link.token);
      await repo.recordRuntimeEvent(businessId, {
        code: mapped.code,
        outcome: mapped.outcome as "success" | "failure",
        source: "whatsapp-manager",
        actorId: this.ownerId,
        requestId: context.requestId,
        severity: mapped.severity as "info" | "warning" | "error",
      });
      return event.type === "open";
    });
  }
  ownershipTokens(): string[] {
    return [...this.active.values()].map(item => item.ownership);
  }
  async processNext(now = Date.now()): Promise<boolean> {
    const claim = randomUUID();
    const command = await this.pools.manager.run(undefined, (repo) =>
      repo.claimWhatsAppLink(claim),
    );
    return command
      ? this.start(command.business_id, undefined, now, { ...command, claim })
      : false;
  }
  async restart(now = Date.now()): Promise<string[]> {
    const rows = await this.pools.manager.run(undefined, (repo) =>
      repo.restorableWhatsApp(),
    );
    const results = new Array<boolean>(rows.length);
    let next = 0;
    // Bounded, so one slow connect does not hold up the rest and a large fleet does not open all at once.
    await Promise.all(
      Array.from({ length: Math.min(RESTART_CONCURRENCY, rows.length) }, async () => {
        for (let i = next++; i < rows.length; i = next++)
          results[i] = await this.start(rows[i]!.business_id, rows[i]!.id, now);
      }),
    );
    return rows.filter((_, i) => results[i]).map(row => row.id);
  }
  async stop(): Promise<void> {
    const active = [...this.active.values()];
    for (const item of active) item.lease.close();
    await Promise.all(active.map((item) => item.done));
  }
}
