const icons = {
  home: <><path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" /><path d="M9 21v-8h6v8" /></>,
  briefcase: <><rect x="3" y="7" width="18" height="14" rx="2" /><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 13h18" /></>,
  sliders: <path d="M4 7h16M4 17h16M9 3v8M15 13v8" />,
  search: <><circle cx="10.5" cy="10.5" r="7" /><path d="m16 16 5 5" /></>,
  arrow: <path d="M5 12h14m-6-6 6 6-6 6" />,
  back: <path d="M19 12H5m6-6-6 6 6 6" />,
  send: <path d="M12 19V5m-6 6 6-6 6 6" strokeWidth="2.2" />,
  chat: <path d="M20 13.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v14l4.5-3.5H17a3 3 0 0 0 3-3Z" />,
  newChat: <path d="M20 13.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v14l4.5-3.5H17a3 3 0 0 0 3-3ZM12 7.5v6m-3-3h6" />,
  check: <path d="m4 12 5 5L20 6" />,
  x: <path d="M18 6 6 18M6 6l12 12" />,
  pencil: <path d="m4 20 4.3-.9L20 7.4a2.1 2.1 0 0 0-3-3L5.3 16.1zM14.8 6.6l3 3" />,
  users: <><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M16 4.5a4 4 0 0 1 0 8M22 21v-2a4 4 0 0 0-3-3.87" /><circle cx="9" cy="7" r="4" /></>,
  trash: <path d="M4 7h16M10 11v6m4-6v6M6 7l1 14h10l1-14M9 7V4h6v3" />,
  alert: <path d="m12 3 10 18H2zM12 9v5m0 4h.01" />,
  logout: <path d="M10 17l5-5-5-5m5 5H3M12 3h6a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3h-6" />,
  block: <><rect x="3" y="3" width="18" height="18" rx="3" /><path d="m4 20 16-16" /></>,
};

export function AdminAvatar({ name, warm = false }: { name: string; warm?: boolean }) {
  return <span className={`adm-avatar${warm ? " coral" : ""}`} aria-hidden="true">{name.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join("").toUpperCase()}</span>;
}

export function AdminIcon({ name }: { name: keyof typeof icons }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{icons[name]}</svg>;
}
