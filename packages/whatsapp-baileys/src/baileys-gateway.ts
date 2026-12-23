import { createDecipheriv, createHmac, timingSafeEqual } from "node:crypto";
import makeWASocket, {
  Browsers,
  BufferJSON,
  DEFAULT_ORIGIN,
  DEF_MEDIA_HOST,
  fetchLatestWaWebVersion,
  getMediaKeys,
  initAuthCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
  type proto,
} from "@whiskeysockets/baileys";
import type { BaileysLifecycleEvent } from "../../../apps/whatsapp-manager/src/connection.ts";
import type { BaileysAuthStore } from "./auth-store.ts";
import { receivedSenderEvidence, type SenderEvidence } from "../../domain/src/whatsapp/agenda.ts";

type Update = {
  qr?: string;
  connection?: string;
  lastDisconnect?: { error?: unknown };
};
type RawContent = {
  conversation?: unknown;
  extendedTextMessage?: { text?: unknown } | null;
  imageMessage?: unknown;
  audioMessage?: proto.Message.IAudioMessage | null;
  videoMessage?: unknown;
  documentMessage?: unknown;
};
type RawMessage = {
  key?: {
    id?: string | null;
    remoteJid?: string | null;
    remoteJidAlt?: string | null;
    participant?: string | null;
    participantAlt?: string | null;
    fromMe?: boolean | null;
  };
  messageStubType?: number | null;
  message?: RawContent | null;
  messageTimestamp?: number | { toNumber(): number } | null;
};
export type NormalizedInboundEvent = {
  sessionPublicId: string;
  providerMessageId: string;
  remoteJid: string;
  chatType: "individual" | "group";
  fromMe: boolean;
  kind: "text" | "image" | "audio" | "video" | "document";
  text: string | null;
  receivedAt: number;
  senderEvidence?: SenderEvidence;
  loadVoice?(): Promise<Uint8Array>;
};
export type BaileysSocket = {
  user?: { id: string };
  ready?: Promise<void>;
  ev: { on(name: string, listener: (value: any) => unknown): void };
  sendMessage?(
    jid: string,
    content: { text: string },
    options?: { messageId?: string },
  ): Promise<{ key?: { id?: string } }>;
  end?(error?: Error): void;
};
export type SocketFactory = (options: Record<string, unknown>) => BaileysSocket;
export type WhatsAppVersion = [number, number, number];
export type WhatsAppVersionResolver = () => Promise<{
  version: WhatsAppVersion;
  isLatest?: boolean;
}>;
export type DefaultSocketDependencies = {
  socketFactory: SocketFactory;
  versionResolver?: WhatsAppVersionResolver;
};
export interface GatewayLease {
  closed: Promise<void>;
  close(): void;
}

const defaultSocketDependencies: DefaultSocketDependencies = {
  // SAFETY: Baileys accepts a richer socket configuration and returns the subset used by this gateway.
  socketFactory: makeWASocket as unknown as SocketFactory,
  versionResolver: fetchLatestWaWebVersion,
};
const browserIdentity = Browsers.ubuntu("Chrome");
const jidPattern = /^[^@\s]+@(s\.whatsapp\.net|lid|g\.us)$/;
export function normalizeBaileysMessage(
  sessionPublicId: string,
  raw: RawMessage,
  receivedUpsert = true,
): NormalizedInboundEvent | null {
  const providerMessageId = raw.key?.id ?? "",
    remoteJid = raw.key?.remoteJid ?? "",
    message = raw.message;
  if (!providerMessageId || !jidPattern.test(remoteJid) || !message || raw.messageStubType)
    return null;
  const text =
    typeof message.conversation === "string"
      ? message.conversation
      : typeof message.extendedTextMessage?.text === "string"
        ? message.extendedTextMessage.text
        : null;
  const kind =
    text === null
      ? message.imageMessage
        ? "image"
        : message.audioMessage
          ? "audio"
          : message.videoMessage
            ? "video"
            : message.documentMessage
              ? "document"
              : null
      : "text";
  if (!kind) return null;
  const timestamp =
    typeof raw.messageTimestamp === "object"
      ? raw.messageTimestamp?.toNumber()
      : raw.messageTimestamp;
  const evidence = receivedUpsert && raw.key ? receivedSenderEvidence(raw.key) : null;
  return {
    ...(evidence ? { senderEvidence: evidence } : {}),
    sessionPublicId,
    providerMessageId,
    remoteJid,
    chatType: remoteJid.endsWith("@g.us") ? "group" : "individual",
    fromMe: raw.key?.fromMe === true,
    kind,
    text,
    receivedAt: timestamp ? timestamp * 1_000 : Date.now(),
  };
}
const individualJid = /^[^@\s]+@(s\.whatsapp\.net|lid)$/;
const maxVoiceBytes = 10 * 1024 * 1024;
const voiceMacBytes = 10;
const maxEncryptedVoiceBytes = maxVoiceBytes + 16 + voiceMacBytes;

async function loadVoice(audio: proto.Message.IAudioMessage): Promise<Uint8Array> {
  const failed = new Error("WhatsApp voice download failed");
  try {
    const source = audio.directPath || audio.url;
    if (!source || audio.mediaKey?.byteLength !== 32) throw failed;
    const origin = audio.url ? new URL(audio.url).origin : `https://${DEF_MEDIA_HOST}`;
    const url = new URL(source, origin);
    if (url.protocol !== "https:" || !url.hostname.endsWith(".whatsapp.net") ||
        url.port || url.username || url.password) throw failed;

    // Baileys' media fetch does not forward the abort signal or redirect policy.
    const response = await fetch(url, {
      headers: { Origin: DEFAULT_ORIGIN },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw failed;
    }
    const reader = response.body.getReader();
    let encrypted = new Uint8Array(0), size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const nextSize = size + value.byteLength;
        if (nextSize > maxEncryptedVoiceBytes) throw failed;
        if (nextSize > encrypted.byteLength) {
          const grown = new Uint8Array(Math.min(maxEncryptedVoiceBytes, Math.max(nextSize, encrypted.byteLength * 2)));
          grown.set(encrypted);
          encrypted = grown;
        }
        encrypted.set(value, size);
        size = nextSize;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }

    if (size <= voiceMacBytes) throw failed;
    const ciphertext = encrypted.subarray(0, size - voiceMacBytes);
    const tag = encrypted.subarray(size - voiceMacBytes, size);
    const { iv, cipherKey, macKey } = await getMediaKeys(audio.mediaKey, "audio");
    if (!macKey) throw failed;
    const expectedTag = createHmac("sha256", macKey).update(iv).update(ciphertext).digest().subarray(0, voiceMacBytes);
    if (!timingSafeEqual(tag, expectedTag)) throw failed;
    const decipher = createDecipheriv("aes-256-cbc", cipherKey, iv);
    const voice = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (!voice.byteLength || voice.byteLength > maxVoiceBytes) throw failed;
    return voice;
  } catch {
    throw failed;
  }
}

export class BaileysAuthStateAdapter {
  constructor(
    private readonly store: Pick<BaileysAuthStore, "read" | "readMany" | "put">,
  ) {}
  private revive(value: unknown) {
    return JSON.parse(JSON.stringify(value), BufferJSON.reviver);
  }
  private persistable(value: unknown) {
    try {
      return JSON.parse(JSON.stringify(value, BufferJSON.replacer));
    } catch {
      throw new Error("Baileys auth state serialization failed");
    }
  }
  async load(
    businessId: string,
    connectionId: string,
  ): Promise<{ state: AuthenticationState; saveCreds(): Promise<void> }> {
    const creds =
      this.revive(await this.store.read(businessId, connectionId, "creds")) ??
      initAuthCreds();
    const keys = {
      get: async <T extends keyof SignalDataTypeMap>(
        type: T,
        ids: string[],
      ) => {
        const result: Partial<Record<string, SignalDataTypeMap[T]>> = {};
        const values = await this.store.readMany(businessId, connectionId, ids.map(id => `${type}:${id}`));
        ids.forEach((id, index) => {
          const value = this.revive(values[index]);
          if (value != null) result[id] = value;
        });
        return result as Record<string, SignalDataTypeMap[T]>;
      },
      set: async (data: SignalDataSet) => {
        // A null value is Baileys' delete signal: drop the record instead of storing "null".
        await this.store.put(businessId, connectionId, Object.entries(data).flatMap(([type, values]) =>
          Object.entries(values ?? {}).map(([id, value]): [string, unknown] =>
            [`${type}:${id}`, value == null ? null : this.persistable(value)])));
      },
    };
    return {
      state: { creds, keys },
      saveCreds: async () => {
        await this.store.put(businessId, connectionId, [["creds", this.persistable(creds)]]);
      },
    };
  }
}

export class BaileysGateway {
  private readonly active = new Map<string, BaileysSocket>();
  private readonly sockets: SocketFactory;
  private readonly versionResolver: WhatsAppVersionResolver | undefined;
  constructor(
    private readonly auth: (
      connectionId: string,
    ) => ReturnType<BaileysAuthStateAdapter["load"]>,
    socketFactory?: SocketFactory,
    private readonly log: (record: Record<string, unknown>) => void = () =>
      undefined,
    defaults: DefaultSocketDependencies = defaultSocketDependencies,
    // Backoff before each onInbound retry: rides out a DB blip without delaying the chat for long.
    private readonly inboundRetryDelaysMs: number[] = [250, 1_000, 4_000],
  ) {
    this.sockets = socketFactory ?? defaults.socketFactory;
    this.versionResolver =
      socketFactory === undefined ? defaults.versionResolver : undefined;
  }
  async connect(
    connectionId: string,
    onEvent: (event: BaileysLifecycleEvent) => unknown,
    onInbound: (event: NormalizedInboundEvent) => unknown = () => undefined,
    sessionPublicId = connectionId,
  ): Promise<GatewayLease> {
    const auth = await this.auth(connectionId);
    const logger: Record<string, unknown> = { child: () => logger };
    for (const level of ["trace", "debug", "info", "warn", "error", "fatal"])
      logger[level] = () => undefined;
    const options: Record<string, unknown> = {
      auth: auth.state,
      browser: [...browserIdentity],
      printQRInTerminal: false,
      logger,
    };
    if (this.versionResolver)
      options.version = (await this.versionResolver()).version;
    const socket = this.sockets(options);
    this.active.set(connectionId, socket);
    let close!: () => void;
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    // A failed save is transient (the next creds.update retries it); only unreadable credentials are terminal.
    let pendingCreds = Promise.resolve(),
      authCorrupt = false,
      opening: Promise<unknown> | undefined;
    // Listener errors must never escape into the socket's event emitter; the manager observes its own work promises.
    const emit = async (event: BaileysLifecycleEvent) => {
      try { await onEvent(event); } catch { /* handled by the manager's pending work */ }
    };
    socket.ev.on("creds.update", () => {
      pendingCreds = pendingCreds
        .then(() => auth.saveCreds())
        .then(
          () => { authCorrupt = false; },
          (error) => { authCorrupt = (error as Error | undefined)?.message === "authentication record corrupt"; },
        );
      return pendingCreds;
    });
    const deliver = async (event: NormalizedInboundEvent) => {
      // Voice notes may arrive while the CONNECTED state is still being committed.
      await opening;
      for (let attempt = 0; ; attempt++) {
        try { return await onInbound(event); }
        catch {
          const delay = this.inboundRetryDelaysMs[attempt];
          if (delay === undefined) break;
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
      await emit({ type: "inbound-failed" });
    };
    const inboundTails = new Map<string, Promise<unknown>>();
    socket.ev.on(
      "messages.upsert",
      async ({ messages, type }: { messages?: RawMessage[]; type?: string }) => {
        const pending = [];
        for (const raw of messages ?? []) {
          // Mapping-store updates happen before decryption. Only successful live
          // receive upserts attest identity, never history/append or raw mappings.
          const event = normalizeBaileysMessage(sessionPublicId, raw, type === "notify");
          if (!event) continue;
          const audio = raw.message?.audioMessage;
          if (event.kind === "audio" && event.chatType === "individual" &&
              !event.fromMe && audio?.ptt === true) {
            // History must not claim the provider ID ahead of the live note.
            if (type !== "notify") continue;
            event.loadVoice = () => loadVoice(audio);
          }
          const jid = event.remoteJid;
          const next = (inboundTails.get(jid) ?? Promise.resolve())
            .then(() => deliver(event))
            .finally(() => {
              if (inboundTails.get(jid) === next) inboundTails.delete(jid);
            });
          inboundTails.set(jid, next);
          pending.push(next);
        }
        await Promise.all(pending);
      },
    );
    socket.ev.on("connection.update", async (update: Update) => {
      if (update.qr) await emit({ type: "qr", value: update.qr });
      if (update.connection === "open") {
        opening = emit({
          type: "open",
          linkedNumber: socket.user?.id.split(":")[0] ?? "unknown",
        });
        await opening;
      }
      if (update.connection !== "close") return;
      this.active.delete(connectionId);
      const candidateStatus = (
        update.lastDisconnect?.error as { output?: { statusCode?: unknown } }
      )?.output?.statusCode;
      const statusCode =
        typeof candidateStatus === "number" && Number.isFinite(candidateStatus)
          ? candidateStatus
          : "unknown";
      await pendingCreds;
      const type =
        authCorrupt || statusCode === 500
          ? "corrupt"
          : statusCode === 401
            ? "logout"
            : "transient-close";
      this.log({ code: `whatsapp.${type}`, statusCode });
      try { await emit({ type }); } finally { close(); }
    });
    await socket.ready;
    return {
      closed,
      close: () => {
        this.active.delete(connectionId);
        socket.end?.();
        close();
      },
    };
  }
  async send(command: {
    connectionId: string;
    outboundId: string;
    remoteJid: string;
    text: string;
  }) {
    const socket = this.active.get(command.connectionId);
    if (!socket?.sendMessage || !individualJid.test(command.remoteJid))
      return { outcome: "rejected" as const };
    try {
      const sent = await socket.sendMessage(command.remoteJid, {
        text: command.text,
      }, { messageId: command.outboundId });
      return {
        outcome: "ack" as const,
        providerMessageId: sent.key?.id ?? command.outboundId,
      };
    } catch (error) {
      const candidateStatus = (error as { output?: { statusCode?: unknown } })
        .output?.statusCode;
      this.log({
        code: "whatsapp.send_failed",
        statusCode:
          typeof candidateStatus === "number" &&
          Number.isFinite(candidateStatus)
            ? candidateStatus
            : "unknown",
      });
      if ((error as { code?: string }).code === "WA_REJECTED")
        return { outcome: "rejected" as const };
      throw error;
    }
  }
}
