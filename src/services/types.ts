import type { ConversationMode, DateStatus, Repositories } from '../db/repositories/index.js';

export type OutboundDateAction = 'asked' | 'options_offered';
export type LeadLifecycle = 'quoted' | 'human_pending' | 'payment_pending' | 'decision_pending' | 'lost_price';

export interface MergedQualification {
  nombre?: unknown;
  plan?: unknown;
  personas?: unknown;
  fecha?: unknown;
  dateStatus?: DateStatus;
  transporte?: unknown;
  mascota?: unknown;
}

/**
 * A date the team must check. `published: false` is a day no site publishes (the customer
 * asked for it, or the bot promised to validate it); plan and site may still be unknown.
 */
export interface AvailabilityRequest {
  planId?: string;
  siteId?: string;
  date: string;
  published: boolean;
}

export interface ProcessMessageInput {
  repos: Repositories;
  customerPhone: string;
  message: string;
  messageId?: string;
  storeInbound?: boolean;
  metaSentAt?: string;
  /**
   * Set when this inbound was classified as accepting the follow-up permission.
   * Passed through to the prompt so the model acknowledges the permission and does
   * not read a bare "si" as a booking confirmation.
   */
  consentAcceptedThisTurn?: boolean;
  /**
   * Set when this inbound declined the follow-up permission. Like the accepted
   * case it is not a sales signal, so it must not move the lead score.
   */
  consentDeclinedThisTurn?: boolean;
  /** This inbound reopened a consent opportunity after a customer opt-out. */
  followupReopenedThisTurn?: boolean;
}

/** The LLM generation an outbound reply came from (model attribution for reports). */
export interface LlmGenerationRef {
  servedModel: string | null;
  usageId: number | null;
  provider: string;
  model: string;
  alias: string;
  assignedModel: string | null;
  experimentId: string | null;
  routeSource: string;
}

export interface ProcessMessageOutput {
  reply: string;
  shouldSendReply: boolean;
  /**
   * Set only when `reply` is the model's text (the main LLM return). Absent on fixed
   * fallbacks and early returns, so a delivered row never claims a model that did not
   * write it.
   */
  llmGeneration?: LlmGenerationRef;
  leadScore: number;
  usedAi: boolean;
  shouldAlertOwner: boolean;
  ownerAlertType?: string;
  availabilityRequest?: AvailabilityRequest;
  /** The reply told the customer the team is validating their date; the bridge was opened for it. */
  teamValidationPromised?: boolean;
  shouldSendImage: boolean;
  /** First reply of a new conversation: the webhook sends media.ownerImage with `reply` as its caption. */
  shouldSendOwnerImage: boolean;
  /**
   * True when this turn ships gallery photos (see `requestedGalleryImages`).
   * The webhook does not read it: it is the signal the conversation-eval
   * `output_count_at_most` rule counts, so image floods stay measurable.
   */
  shouldSendGalleryImages: boolean;
  /**
   * One gallery image matching the theme of this reply, selected post-LLM from
   * the reply text. Delivered as a single message with `reply` as its caption,
   * so the closing question always renders under the photo. Separate messages
   * cannot guarantee that: WhatsApp fetches `image.link` before delivering, so
   * a text sent afterwards overtakes the image.
   */
  contextualImage?: { url: string };
  /**
   * Gallery photos the customer explicitly asked for, by category. The webhook
   * captions the last successfully claimed photo with the unchanged LLM reply;
   * earlier photos are captionless. URLs only — feed captions are not sales copy.
   */
  requestedGalleryImages?: string[];
  priceJustGiven: boolean;
  quotedPlanIdForFollowup?: string;
  /**
   * The customer switched to another plan after a quote. Delivery treats it like a
   * price turn: the new plan's card carries the reply, because the previous card
   * (and its price) no longer matches what they chose.
   */
  planSwitchedAfterQuote?: boolean;
  /**
   * On a price turn where the customer asked a price, the single plan the reply
   * quoted when it differs from the stored plan. The price card shows this plan;
   * the stored plan is unchanged.
   */
  quotedPlanId?: string | null;
  /**
   * Price turn whose reply quotes the totals of 2+ plans after the customer asked a
   * price ("¿qué precio tienen los dos?"): each plan's card ships, in reply order,
   * the last one carrying the reply. Empty/absent on single-plan and objection turns.
   */
  comparedPlanIds?: string[];
  /**
   * The plan cards this turn may show, in send order (`selectCardPlans`). Always set on an
   * LLM turn: a card shows a plan the reply prices, never another one. Absent only on
   * engine early returns, which never show a card.
   */
  cardPlanIds?: string[];
  /** Two verbatim parts of one validated reply, in delivery order. */
  quotePhotos?: { first: string; second: string; url: string };
  /** Price objection turn: only a uniquely quoted alternative may show a plan card. */
  priceObjectionThisTurn?: boolean;
  /**
   * The customer explicitly asked for photos this turn (photo nouns, a visual
   * imperative, brochure request, continuation, or accepted photo offer), as opposed
   * to a proactive first-selection gallery demonstration. The webhook prefers an
   * eligible plan card over a proactive gallery on a price turn, but never over
   * an explicit request.
   */
  galleryRequestedByCustomer?: boolean;
  /**
   * The reply is a validated in-chat consent ask (§PERMISO-EN-CHAT), marker already
   * stripped. The webhook marks the subscription pending with the sent message id.
   */
  consentAskInChat?: boolean;
  conversationMode?: ConversationMode;
  salesPhase?: string | null;
  softClosed?: boolean;
  reservationReady?: boolean;
  intent?: string | null;
  mediaPlanId?: string | null;
  outboundDateAction?: OutboundDateAction;
  bookingIntent?: boolean;
  handoffCreated?: boolean;
  leadLifecycle?: LeadLifecycle;
  suppressGenericFollowups?: boolean;
}
