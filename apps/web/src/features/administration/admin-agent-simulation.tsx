"use client";

import { useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { api, type Business } from "../../api/api-client";
import { AdminAvatar, AdminIcon } from "./admin-icons";

type Message = { sender: "Vos" | "Agente"; text: string };
type Thread = {
  simulationId: string | null;
  messages: Message[];
  draft: string | null; // null is an empty composer the user has not edited since it was cleared.
  pending: "start" | "send" | null;
  failure: "start" | "send" | null;
  unsentDraft: string | null;
};
const empty: Thread = { simulationId: null, messages: [], draft: null, pending: null, failure: null, unsentDraft: null };
const MAX_MESSAGE_LENGTH = 4000;

export function AdminAgentSimulation({ businesses, disabled, feedback }: { businesses: Business[]; disabled: boolean; feedback: ReactNode }) {
  const [selected, setSelected] = useState<string>();
  const [reading, setReading] = useState(false);
  const [query, setQuery] = useState("");
  const [threads, setThreads] = useState<Record<string, Thread>>({});
  const requests = useRef(new Map<string, AbortController>());
  const search = useRef<HTMLInputElement>(null);
  const row = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(false);
  const business = businesses.find(item => item.id === selected) ?? businesses[0];
  const thread = (business && threads[business.id]) ?? empty;
  const draft = thread.draft ?? "";
  const visible = businesses.filter(item => item.name.toLocaleLowerCase("es-AR").includes(query.trim().toLocaleLowerCase("es-AR")));
  const canSend = !disabled && !thread.pending && thread.failure !== "send" && draft.length <= MAX_MESSAGE_LENGTH && !!draft.trim();

  useLayoutEffect(() => {
    const current = requests.current;
    return () => { current.forEach(request => request.abort()); current.clear(); };
  }, []);
  useLayoutEffect(() => {
    if (moveFocus.current) {
      moveFocus.current = false;
      (reading ? back.current : row.current ?? search.current)?.focus();
    }
  }, [reading, selected]);
  useLayoutEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [business?.id, reading, thread.messages, thread.pending, thread.failure]);

  function update(id: string, change: Partial<Thread> | ((thread: Thread) => Partial<Thread>)) {
    setThreads(previous => {
      const thread = previous[id] ?? empty;
      return { ...previous, [id]: { ...thread, ...(typeof change === "function" ? change(thread) : change) } };
    });
  }

  async function run(id: string, current: Thread, reset = false) {
    const controller = new AbortController();
    const { signal } = controller;
    if (reset) requests.current.get(id)?.abort();
    requests.current.set(id, controller);
    let stage: NonNullable<Thread["pending"]> = current.simulationId ? "send" : "start";
    const sentDraft = current.draft ?? "";
    const messages: Message[] = reset ? empty.messages : [...current.messages, { sender: "Vos", text: sentDraft }];
    update(id, { ...(reset ? empty : { messages, draft: null }), pending: stage, failure: null, unsentDraft: null });
    try {
      let simulationId = current.simulationId;
      if (!simulationId) {
        ({ simulationId } = await api.createSimulation(id, signal));
        if (signal.aborted) return;
        if (typeof simulationId !== "string" || !simulationId.trim()) throw new TypeError("Invalid simulation ID");
      }
      if (reset) {
        update(id, { simulationId });
      } else {
        stage = "send";
        update(id, { pending: stage });
        const { text } = await api.sendSimulationMessage(id, simulationId, sentDraft, signal);
        if (signal.aborted) return;
        if (text !== null && typeof text !== "string") throw new TypeError("Invalid simulation reply");
        update(id, text === null ? { simulationId } : { simulationId, messages: [...messages, { sender: "Agente", text }] });
      }
    } catch {
      // Only a failed start is safe to retry: no message was sent.
      if (!signal.aborted) update(id, latest => ({ simulationId: null, failure: stage,
        ...(!reset && stage === "start" ? {
          messages: current.messages, draft: latest.draft ?? sentDraft,
          unsentDraft: latest.draft === null ? null : sentDraft,
        } : {}) }));
    } finally {
      if (!signal.aborted) {
        requests.current.delete(id);
        update(id, { pending: null });
      }
    }
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!business || !canSend || requests.current.has(business.id)) return;
    composer.current?.focus();
    void run(business.id, thread);
  }

  return <main className="adm-app adm-agents" data-ui="admin-screen" aria-label="Chat de prueba" aria-describedby="adm-agents-notice">
    <span id="adm-agents-notice" hidden>No se registran turnos reales ni se envían mensajes por WhatsApp.</span>
    {feedback}
    <div className="adm-review-sheet adm-inbox" data-reading={reading && !!business}>
      <aside className="adm-threads" aria-label="Negocios">
        <input ref={search} type="text" role="searchbox" inputMode="search" aria-label="Buscar negocio" placeholder="Buscar negocio…"
          value={query} onChange={event => setQuery(event.target.value)} />
        <div>{visible.map(item => <button type="button" className="adm-thread-row" key={item.id} aria-label={item.name} aria-pressed={business?.id === item.id}
          ref={business?.id === item.id ? row : undefined} onClick={() => {
            moveFocus.current = window.matchMedia("(max-width: 700px)").matches;
            setSelected(item.id);
            setReading(true);
          }}>
          <AdminAvatar name={item.name} /><span><strong>{item.name}</strong><small>{threads[item.id]?.messages.at(-1)?.text ?? "Sin mensajes"}</small></span>
        </button>)}</div>
        {visible.length === 0 && <p role="status">{businesses.length ? "Sin coincidencias" : "Aún no hay negocios"}</p>}
      </aside>
      {business && <section className="adm-thread" aria-label={`Chat con ${business.name}`}>
        <header className="adm-thread-tools">
          <div className="adm-thread-who">
            <button ref={back} type="button" className="adm-thread-back" aria-label="Volver a los negocios" onClick={() => {
              moveFocus.current = true;
              setReading(false);
            }}><AdminIcon name="back" /></button>
            <strong>{business.name}</strong>
          </div>
          <button type="button" className="adm-thread-reset" aria-label="Nueva conversación" title="Nueva conversación" disabled={disabled} onClick={() => {
            composer.current?.focus();
            void run(business.id, empty, true);
          }}><AdminIcon name="newChat" /></button>
        </header>
        <div className="adm-thread-scroll" ref={log} role="region" aria-label="Historial del chat" tabIndex={0}>
          <div role="log" aria-label="Conversación">
            <ol role="list">{thread.messages.map(({ sender, text }, index) => <li key={index} data-sender={sender}><b>{sender}</b>{" "}<p>{text}</p></li>)}</ol>
          </div>
          {!thread.messages.length && !thread.pending && !thread.failure && <p className="adm-thread-status">Escribí el primer mensaje para {business.name}.</p>}
          <p className="adm-thread-status" role="status">{thread.pending === "start" ? "Iniciando conversación…" : thread.pending === "send" ? "Esperando respuesta…" : ""}</p>
          {thread.failure && <p role="alert">{thread.failure === "start" ? "No se pudo iniciar la simulación. Volvé a intentar." : "No se pudo confirmar el envío. Iniciá una nueva conversación."}</p>}
          {thread.unsentDraft !== null && <p className="adm-thread-status" style={{ whiteSpace: "pre-wrap" }}>Mensaje no enviado: {thread.unsentDraft}</p>}
        </div>
        <form className="adm-thread-compose" aria-busy={!!thread.pending} onSubmit={send}>
          <textarea ref={composer} rows={2} maxLength={MAX_MESSAGE_LENGTH} aria-label="Mensaje" aria-describedby="adm-thread-limit"
            placeholder="Escribí un mensaje…" readOnly={disabled || thread.failure === "send"} value={draft}
            onChange={event => update(business.id, { draft: event.target.value })} onKeyDown={event => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              if (!event.repeat && canSend) event.currentTarget.form?.requestSubmit();
            }} />
          <span id="adm-thread-limit" hidden>Máximo {MAX_MESSAGE_LENGTH} caracteres.</span>
          <button type="submit" className="primary adm-thread-send" aria-label="Enviar mensaje" title="Enviar mensaje" disabled={!canSend}><AdminIcon name="send" /></button>
        </form>
      </section>}
    </div>
  </main>;
}
