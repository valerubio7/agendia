# Simulación de agente para administradores

En el panel de administración, abrí **Agentes** y elegí un negocio. En el teléfono, la flecha vuelve a la bandeja. Cada negocio mantiene su conversación y su borrador mientras el panel está abierto y cambiás de negocio. El primer envío inicia un chat vacío; Enter envía, Shift+Enter agrega un salto de línea. **Nueva conversación** reemplaza solo el chat y el borrador del negocio seleccionado. Si el envío no se pudo confirmar, no se repite: iniciá una nueva conversación. Al salir de Agentes o recargar se pierden los chats y borradores de la pantalla.

Ambas rutas requieren una sesión de administrador de plataforma, el encabezado `Origin` configurado para la aplicación y el `X-CSRF-Token` de esa sesión. Las respuestas usan `Cache-Control: no-store`.

- `POST /admin/businesses/:id/simulations` (sin cuerpo): `201 { "simulationId": "<uuid>" }`. Cada llamada exitosa empieza una conversación vacía. Si se envía un cuerpo JSON, la API responde `400`.
- `POST /admin/businesses/:id/simulations/:simulationId/messages` con `{ "text": "Hola" }`: `200 { "text": "…" }`, o `{ "text": null }` cuando el agente decide no contestar. Se exige texto no vacío de hasta 4.000 unidades UTF-16 y no se admiten campos extra.

La simulación usa el agente de producción y consulta el catálogo y la disponibilidad reales del negocio elegido. Los turnos que reserva o cancela son simulados: solo pertenecen al cliente ficticio del chat, no modifican los datos productivos y no envían nada por WhatsApp. El proveedor de IA procesa los mensajes de prueba y el contexto necesario, y resume las conversaciones largas. El resumen se conserva solo en la memoria del chat. No ingreses información sensible en el chat.

Los chats viven en memoria de una instancia de API por hasta 30 minutos desde su creación y admiten 40 mensajes procesados cada uno. Cada chat pertenece a la sesión web que lo creó (no a todas las sesiones de ese administrador) y al negocio de la URL. `404` indica, entre otros casos, un chat ajeno, inexistente o vencido; `409` indica un turno en curso o un límite alcanzado (hasta 128 chats por instancia). Si la instancia se reinicia o cambia, iniciá una nueva conversación. Si se usan varias réplicas de API, el tráfico del chat debe volver a la misma instancia.

La API arranca sin `DEEPSEEK_API_KEY`: las demás rutas siguen disponibles y al intentar iniciar una simulación responde `503`. Para habilitarla, configurá la clave en el entorno privado de la API, no en el frontend. El Compose de producción pasa a la API la misma configuración de proveedor que al worker; `DEEPSEEK_MODEL` es opcional. No hacen falta credenciales de base de datos del worker ni del manager para simular.
