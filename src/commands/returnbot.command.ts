import { env } from '../config/env.js';
import { bridgeMessages } from '../services/bridge-messages.js';
import { commandCustomerKey } from './phone.js';
import type { CommandContext } from './index.js';

export async function returnbotHandler(ctx: CommandContext): Promise<string> {
  const phone = commandCustomerKey(ctx.args[0]);
  if (!phone) return bridgeMessages.returnbotUsage;

  const conv = ctx.repos.conversation.getByPhone(phone);
  if (!conv) return bridgeMessages.leadNotFound(phone);

  if (ctx.repos.conversation.getBookedAt(phone)) {
    return bridgeMessages.returnbotBooked;
  }

  const session = ctx.repos.bridgeSession.getByCustomer(phone);
  if (session) {
    ctx.repos.bridgeSession.close(session.agentChatId);
  }

  ctx.repos.conversation.clearHandoff(phone);

  // Only a closed bridge starts the notice window; without one nothing follows the lead.
  return session
    ? `${bridgeMessages.returnbotDone(phone)}\n${bridgeMessages.afterBridge(phone, false, env.BRIDGE_NOTICE_WINDOW_HOURS)}`
    : bridgeMessages.returnbotDone(phone);
}
