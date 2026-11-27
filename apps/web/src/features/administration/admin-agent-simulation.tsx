"use client";

import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { api, type Business } from "../../api/api-client";
import { useOutsideDismiss } from "../../components/dialog-dismiss";
import { AdminIcon } from "./admin-icons";

type Message = { sender: "Vos" | "Agente"; text: string };
const MAX_MESSAGE_LENGTH = 4000;

export function AdminAgentSimulation({ business, disabled }: { business: Business; disabled: boolean }) {
  const [opened, setOpened] = useState(false);
  const [simulationId, setSimulationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<"start" | "send" | null>(null);
  const [error, setError] = useState("");
  const canSend = simulationId !== null && pending === null && draft.length <= MAX_MESSAGE_LENGTH && draft.trim().length > 0;
  const request = useRef<AbortController | null>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => () => request.current?.abort(), []);
  useLayoutEffect(() => {
    if (!opened || !dialog.current) return;
    dialog.current.showModal();
    closeButton.current?.focus();
  }, [opened]);
  useLayoutEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [messages]);

  function clearConversation() {
    request.current?.abort();
    request.current = null;
    setSimulationId(null);
    setMessages([]);
    setDraft("");
    setPending(null);
    setError("");
  }

  async function run(turn?: { id: string; text: string }) {
    if (!turn) clearConversation();
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    setPending(turn ? "send" : "start");
    try {
      if (turn) {
        const { text } = await api.sendSimulationMessage(business.id, turn.id, turn.text, signal);
        if (signal.aborted) return;
        if (text !== null && typeof text !== "string") throw new TypeError("Invalid simulation reply");
        setMessages(previous => [...previous, { sender: "Vos", text: turn.text },
          ...(text === null ? [] : [{ sender: "Agente" as const, text }])]);
        setDraft("");
      } else {
        const { simulationId } = await api.createSimulation(business.id, signal);
        if (signal.aborted) return;
        if (typeof simulationId !== "string" || !simulationId.trim()) throw new TypeError("Invalid simulation ID");
        setSimulationId(simulationId);
      }
    } catch {
      if (signal.aborted) return;
      // A failed response does not establish whether the server processed the turn.
      setSimulationId(null);
      setError(turn ? "No se pudo confirmar el envío. Iniciá una nueva conversación." : "No se pudo iniciar la simulación. Volvé a intentar.");
    } finally {
      if (!signal.aborted) {
        request.current = null;
        setPending(null);
      }
    }
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSend || !simulationId || request.current) return;
    composer.current?.focus();
    void run({ id: simulationId, text: draft });
  }

  function close() {
    clearConversation();
    dialog.current?.close();
    setOpened(false);
    launcher.current?.focus();
  }
  const backdrop = useOutsideDismiss(close);

  return <>
    <div className="adm-simulation-tools">
      <button ref={launcher} type="button" className="primary" aria-haspopup="dialog" disabled={disabled} onClick={() => {
        setOpened(true);
        void run();
      }}>Probar agente</button>
    </div>
    {opened && <dialog ref={dialog} className="adm-dialog" aria-labelledby="adm-simulation-title" aria-describedby="adm-simulation-notice"
      {...backdrop} onCancel={event => { event.preventDefault(); event.stopPropagation(); close(); }}>
      <header className="adm-dialog-head">
        <span className="adm-dialog-icon"><AdminIcon name="briefcase" /></span>
        <h2 id="adm-simulation-title">Probar agente</h2>
        <button ref={closeButton} type="button" className="adm-dialog-close" aria-label="Cerrar" onClick={close}><AdminIcon name="x" /></button>
      </header>
      <div className="adm-dialog-body">
        <div className="adm-modal-intro"><strong>{business.name}</strong></div>
        <p id="adm-simulation-notice" className="adm-timing-note">Simulación: no se registran turnos reales ni se envían mensajes por WhatsApp.</p>
        <div ref={log} className="adm-simulation-log" role="log" aria-label="Conversación simulada" tabIndex={0}>
          <ol role="list">{messages.map(({ sender, text }, index) => <li key={index} data-sender={sender}><strong>{sender}:</strong> {text}</li>)}</ol>
        </div>
        <p className="adm-caption" role="status">{pending === "start" ? "Iniciando simulación…" : pending === "send" ? "Esperando respuesta…" : ""}</p>
        {error && <p role="alert">{error}</p>}
        <form id="adm-simulation-form" aria-busy={pending !== null} onSubmit={send}>
          <label className="adm-simulation-input">Mensaje
            <textarea ref={composer} rows={2} value={draft} maxLength={MAX_MESSAGE_LENGTH} aria-describedby="adm-simulation-message-limit"
              readOnly={!simulationId || pending !== null} onChange={event => setDraft(event.target.value)} />
          </label>
          <small id="adm-simulation-message-limit" className="adm-caption">Máximo {MAX_MESSAGE_LENGTH} caracteres.</small>
        </form>
      </div>
      <footer className="adm-dialog-footer">
        <button type="button" onClick={() => void run()}>Nueva conversación</button>
        <button type="submit" form="adm-simulation-form" className="primary" disabled={!canSend}>Enviar</button>
      </footer>
    </dialog>}
  </>;
}
