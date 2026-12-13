import { logger } from '../config/logger.js';
import { broadcastToAllLines } from '../services/broadcast.js';
import { assignLine, getLineByTelegramChat, isOwnerChat, isReferralLine, pickSalesLine } from '../services/lead-routing.js';
import { bridgeMessages } from '../services/bridge-messages.js';
import { bogotaLocalToUtcIso, getBogotaCalendarDate } from '../services/colombia-calendar.js';
import { reportPurchase } from '../services/meta-conversions.js';
import { normalizeCommandPhone } from './phone.js';
import type { CommandContext } from './index.js';

const MAX_BACKDATE_DAYS = 180;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Optional payment day (`AAAA-MM-DD`, Bogotá) for a booking confirmed late. Returns
 * `undefined` when absent and `null` when invalid: not a real date, in the future, or
 * older than `MAX_BACKDATE_DAYS`. Stored at Bogotá noon so the day never shifts.
 */
function parsePaymentDay(raw: string | undefined, now: Date): { day: string; iso: string } | null | undefined {
  if (!raw) return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  const today = getBogotaCalendarDate(now);
  const todayUtc = Date.UTC(today.year, today.month - 1, today.day);
  if (probe.getTime() > todayUtc || todayUtc - probe.getTime() > MAX_BACKDATE_DAYS * DAY_MS) return null;
  return { day: raw, iso: bogotaLocalToUtcIso({ year, month, day }, 12, 0) };
}

export async function bookingHandler(ctx: CommandContext): Promise<string> {
  const phone = normalizeCommandPhone(ctx.args[0]);
  if (!phone) return bridgeMessages.bookingUsage;
  const paymentDay = parsePaymentDay(ctx.args[1], new Date());
  if (paymentDay === null) return bridgeMessages.bookingInvalidDate;

  const conv = ctx.repos.conversation.getByPhone(phone);
  if (!conv) return bridgeMessages.leadNotFound(phone);

  const chatId = String(ctx.chatId);
  const isOwner = isOwnerChat(chatId);
  // A lead whose sticky line was erased before 2.7.1, or that never raised an alert, gets
  // the same hashed line back, but only when this booking will go through: a refused
  // command must not write.
  let assignment = ctx.repos.conversation.getAssignment(phone);
  if (!assignment) {
    const hashedLine = pickSalesLine(phone);
    if (hashedLine && (isOwner || hashedLine.telegramChatId === chatId)) {
      assignLine(ctx.repos, phone);
      assignment = ctx.repos.conversation.getAssignment(phone);
    }
  }
  // The owner may book any lead, as with /chat. Agents only their own.
  if (!isOwner) {
    if (!assignment) return pickSalesLine(phone) ? bridgeMessages.leadAssignedToOther : bridgeMessages.leadNotAssigned;
    if (assignment.assignedAgentChat !== chatId) return bridgeMessages.leadAssignedToOther;
  }

  const existing = ctx.repos.conversation.getBookedAt(phone);
  if (existing) return bridgeMessages.alreadyBooked(existing.slice(0, 10));

  ctx.repos.conversation.setBooked(phone, paymentDay?.iso);
  void reportPurchase(ctx.repos, phone);

  const line = getLineByTelegramChat(chatId);
  const who = line ? `${line.agentName}${isReferralLine(line) ? ` (${line.displayNumber})` : ''}` : 'Telegram';
  logger.info({ chatId: ctx.chatId, phone, who, paymentDay: paymentDay?.day }, '[TELEGRAM_BOT] booking confirmed via /booking command');

  void broadcastToAllLines(bridgeMessages.bookingBroadcast({ who, phone, name: conv.collected_name, paidDay: paymentDay?.day }));

  return bridgeMessages.bookingConfirmed(conv.collected_name ?? phone, paymentDay?.day);
}
