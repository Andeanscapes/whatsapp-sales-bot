/**
 * Operator-facing (internal) strings for the Telegram bridge + routing alerts.
 * These are NOT customer-facing business copy, so they live here rather than in
 * the skill JSON. Centralized to avoid scattering literals across services.
 */
const customerMessageBody = (phone: string, text: string): string => `Nuevo mensaje de ${phone}\n\n${text}`;

export const bridgeMessages = {
  bridgeOnlyForApiLine: 'Esta linea esta configurada como referral. Responde desde WhatsApp Business app, no desde Telegram bridge.',
  leadNotFound: (phone: string): string => `No se encontro conversacion para ${phone}`,
  leadNotAssigned: 'Lead sin asignacion. Espera alerta de asignacion o revisa routing.',
  leadAssignedToOther: 'Lead asignado a otro agente. No puedes responder desde este chat.',
  ownerOnlyCommand: 'Comando restringido al owner.',
  customerOptedOut: 'El cliente hizo opt-out. No se puede enviar mensaje.',
  botPaused: 'El bot esta en pausa. Reactiva con /resume antes de responder.',
  serviceWindowClosed: 'Fuera de la ventana de 24h de WhatsApp. El cliente debe escribir primero o usa una plantilla aprobada.',
  noActiveChat: 'No hay chat activo.',
  chatClosed: (phone: string): string => `Chat cerrado con ${phone}.`,
  /** Where this lead's next messages go after a bridge closes. */
  afterBridge: (phone: string, silenced: boolean, noticeHours: number): string => silenced
    ? `Bot silenciado para ${phone}: te reenvio aqui cada mensaje suyo.`
    : noticeHours > 0
      ? `El bot responde a ${phone}; te aviso aqui de sus mensajes por ${noticeHours}h.`
      : `El bot responde a ${phone}.`,
  heldOnSwitch: (phone: string, minutes: number): string =>
    `El bot espera ${minutes} min antes de responder a ${phone}; te aviso aqui si escribe. Usa /returnbot ${phone} para que responda ya.`,
  sent: (phone: string): string => `Enviado a ${phone}`,
  sendFailed: (reason: string): string => `Error enviando WhatsApp desde bridge: ${reason}`,
  bridgeUsage: 'Uso: /chat <telefono>',
  leadUsage: 'Uso: /lead <telefono>',
  bookingUsage: 'Uso: /booking <telefono> [AAAA-MM-DD fecha del pago]',
  bookingInvalidDate: 'Fecha invalida. Usa AAAA-MM-DD: una fecha real, no futura y de los ultimos 180 dias.',
  deleteUsage: 'Uso: /delete <telefono>',
  deletePendingPayment: (phone: string): string =>
    `${phone} tiene un pago pendiente. No se borra para no perder la reserva. Usa /resetme solo para tu propio numero.`,
  resetmeMissingNumber: 'OWNER_PERSONAL_WHATSAPP_NUMBER no es valido.',
  // Operator catalog views (/plans, /dates, /images). Callers escape dynamic values.
  operatorCatalogUnavailable: 'Catalogo no disponible todavia. Reintenta en unos segundos.',
  operatorCatalogStale: 'Aviso: no se pudo actualizar el catalogo; los datos pueden estar desactualizados.',
  plansUsage: 'Uso: /plans <sitio>',
  datesUsage: 'Uso: /dates [sitio]',
  imagesUsage: 'Uso: /images <tema> [sitio]',
  operatorSitesList: (names: string): string => `Sitios: ${names}`,
  operatorPausedTag: '(PAUSADO)',
  operatorSiteUnknown: (query: string, names: string): string => `Sitio "${query}" no existe. Sitios: ${names}`,
  operatorPlansTitle: (site: string): string => `Planes de ${site}`,
  operatorPlanIndividual: (price: string): string => `Individual: ${price}`,
  operatorPlanCouple: (price: string): string => `Pareja: ${price}`,
  operatorNoPrice: 'sin precio',
  operatorPlanInactive: 'Plan INACTIVO',
  operatorSitePaused: 'Sitio PAUSADO',
  operatorNoCard: (plan: string): string => `${plan}: sin tarjeta`,
  operatorDatesTitle: (site: string): string => `Fechas de ${site}`,
  operatorDateStatus: { available: 'disponible', limited: 'pocos cupos' } as Record<string, string>,
  operatorDateSlots: (slots: number): string => `${slots} cupos`,
  operatorMoreDates: (count: number): string => `... y ${count} mas`,
  operatorNoDates: (name: string): string => `${name}: sin fechas disponibles.`,
  operatorNoThemes: 'sin temas',
  operatorNoPhotos: (theme: string): string => `Sin fotos de "${theme}".`,
  operatorPhotoLimit: (shown: number, total: number): string => `Mostrando ${shown} de ${total} fotos.`,
  deleteDone: (params: {
    phone: string;
    conversations: number;
    messages: number;
    processedMessages: number;
    aiUsage: number;
    ownerAlerts: number;
    mediaSends: number;
    outboundMedia: number;
    paymentReservations: number;
    bridgeSessions: number;
  }): string =>
    [
      `🧹 Datos eliminados para ${params.phone}`,
      `conversations: ${params.conversations}`,
      `messages: ${params.messages}`,
      `processed webhooks: ${params.processedMessages}`,
      `ai usage: ${params.aiUsage}`,
      `owner alerts: ${params.ownerAlerts}`,
      `media sends: ${params.mediaSends}`,
      `outbound media: ${params.outboundMedia}`,
      `payment reservations: ${params.paymentReservations}`,
      `bridge sessions: ${params.bridgeSessions}`,
    ].join('\n'),
  alreadyBooked: (sinceDay: string): string => `Ya estaba confirmado desde ${sinceDay}.`,
  bookingConfirmed: (who: string, paidDay?: string): string => `Reserva confirmada para ${who}${paidDay ? ` (pago del ${paidDay})` : ''}. Se notifico a todas las lineas.`,
  botPausedConfirmed: 'Bot pausado. Se notifico a todas las lineas.',
  botResumedConfirmed: 'Bot reactivado. Se notifico a todas las lineas.',
  botPausedBroadcast: (who: string): string =>
    `⏸️ Bot PAUSADO por ${who}\nEl bot no respondera a clientes hasta /resume.`,
  botResumedBroadcast: (who: string): string =>
    `▶️ Bot REACTIVADO por ${who}\nEl bot esta respondiendo a clientes de nuevo.`,
  bookingBroadcast: (params: { who: string; phone: string; name: string | null; paidDay?: string }): string =>
    `🎉 Nueva reserva de *${params.name ?? params.phone}* — ${params.phone}\nConfirmada por ${params.who}${params.paidDay ? ` (pago del ${params.paidDay})` : ''}.\nUn lead mas convertido para el equipo 👏`,
  chatActiveHeader: (phone: string): string =>
    `Chat activo con ${phone}. Escribe mensajes normales aqui para responder por WhatsApp.\nUsa /end para cerrar.`,
  newCustomerMessage: (phone: string, text: string): string => customerMessageBody(phone, text),
  newCustomerImage: (phone: string, caption: string): string =>
    caption.trim().length > 0
      ? `Imagen de ${phone}\n\n${caption}`
      : `Imagen de ${phone}`,
  newCustomerAudio: (phone: string): string => `Audio de ${phone}`,
  newCustomerVideo: (phone: string): string => `Video de ${phone}`,
  // A document from a customer is most often a payment receipt, so it is
  // flagged rather than relayed as a silent attachment.
  newCustomerDocument: (phone: string, caption: string): string =>
    caption.trim().length > 0
      ? `Documento de ${phone} (posible comprobante)\n\n${caption}`
      : `Documento de ${phone} (posible comprobante)`,
  // Sticker/location/contacts/unsupported carry no caption, so the plain
  // "nuevo mensaje" relay would reach the agent as an empty bubble.
  newCustomerOtherMedia: (phone: string, messageType: string): string =>
    `${phone} envio un mensaje de tipo "${messageType}" que no se puede mostrar aqui. Abre el chat de WhatsApp para verlo.`,
  relayFailed: (phone: string, messageType: string): string =>
    `No se pudo entregar al agente el mensaje ${messageType} de ${phone}. El mensaje quedo guardado y el bridge sigue activo.`,
  dormantBridgeNotice: (phone: string, text: string): string =>
    `${customerMessageBody(phone, text)}\n\nUsa /chat ${phone} para tomar control.`,
  operatorHoldNotice: (phone: string, text: string): string =>
    `${customerMessageBody(phone, text)}\n\nEl bot NO respondio: esperaba tu respuesta. Usa /chat ${phone} para seguir o /returnbot ${phone} para dejarlo al bot.`,
  dormantBridgeImageNotice: (phone: string): string =>
    `${phone} envio una imagen.\n\nUsa /chat ${phone} para tomar control.`,
  dormantBridgeAudioNotice: (phone: string): string =>
    `${phone} envio un audio.\n\nUsa /chat ${phone} para tomar control.`,
  dormantBridgeVideoNotice: (phone: string): string =>
    `${phone} envio un video.\n\nUsa /chat ${phone} para tomar control.`,
  dormantBridgeDocumentNotice: (phone: string): string =>
    `${phone} envio un documento (posible comprobante).\n\nUsa /chat ${phone} para tomar control.`,
  dormantBridgeOtherMediaNotice: (phone: string, messageType: string): string =>
    `${phone} envio un mensaje de tipo "${messageType}" que no se puede mostrar aqui.\n\nUsa /chat ${phone} para tomar control.`,
  customerImageFailed: (phone: string): string =>
    `${phone} envio una imagen pero no se pudo descargar. Pidele al cliente que la reenvie.`,
  customerAudioFailed: (phone: string): string =>
    `${phone} envio un audio pero no se pudo descargar. Pidele al cliente que lo reenvie.`,
  customerDocumentFailed: (phone: string): string =>
    `${phone} envio un documento pero no se pudo descargar. Pidele al cliente que lo reenvie.`,
  imageNoActiveChat: 'No hay chat activo. Abre uno con /chat <telefono> antes de enviar una imagen.',
  postHandoffCustomerMessage: (params: { phone: string; text: string; bridge: boolean; displayNumber?: string }): string => {
    const action = params.bridge
      ? `Usa /chat ${params.phone} para responder desde el bridge.`
      : `Responder desde WhatsApp Business app: ${params.displayNumber ?? 'linea asignada'}.`;
    return `Nuevo mensaje del lead ${params.phone}\nWhatsApp: https://wa.me/${params.phone}\n\n${params.text}\n\n${action}`;
  },
  fallbackAlert: (body: string): string => `[FALLBACK] ${body}`,
  /** Prefix of a queued alert delivered after Telegram recovered. `clock` is Bogota HH:MM. */
  lateAlertPrefix: (clock: string): string => `⏰ Alerta retrasada (${clock})`,
  /** Reason line of a lead found waiting for the team with no alert on record. */
  unalertedHandoffReason: (clock: string, phone: string): string =>
    `Lead esperando al equipo desde las ${clock} sin aviso. Revisa con /chat ${phone}.`,
  alertFooter: (params: { label: string; agentName: string; type: string; bridge: boolean; displayNumber?: string }): string => {
    const action = params.bridge
      ? 'Responder con /chat <telefono> y luego escribir aqui.'
      : `El asesor debe escribir desde ${params.displayNumber ?? 'la linea asignada'}.`;
    return `Asignado: ${params.label} (${params.agentName})\nRuta: ${params.type}\n${action}`;
  },
  returnbotUsage: 'Uso: /returnbot <telefono>',
  returnbotBooked: 'Lead confirmado (booked). No se puede devolver al modo bot.',
  returnbotDone: (phone: string): string => `${phone} devuelto al modo bot.`,
  stopbotUsage: 'Uso: /stopbot <telefono>',
  stopbotBooked: 'Lead confirmado (booked). No se puede silenciar.',
  stopbotDone: (phone: string): string => `Bot silenciado para ${phone}. Chat humano activo; usa /end para cerrarlo o /returnbot ${phone} para reactivar el bot.`,
  stopallUsage: 'Uso: /stopall <telefono>',
  stopallDone: (phone: string): string => `Bot silenciado para ${phone}. Usa /returnbot ${phone} para reactivar.`,
} as const;
