/**
 * Canal que se quitó pero tenía chats: se conserva para no perder el historial (borrarlo se
 * lleva en cascada conversaciones y mensajes). Sin ruta de webhook; si se reconecta el mismo
 * número, vuelve a quedar activo.
 */
export const CHANNEL_ARCHIVED = "archivado";
