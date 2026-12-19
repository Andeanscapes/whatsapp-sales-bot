import { env } from '../config/env.js';
import type { Repositories } from '../db/repositories/index.js';
import { checkCompatibleModelHealth, checkDeepSeekHealth, checkOpenAiModelHealth } from '../services/whatsapp-operational-health.js';
import { getLlmCircuitSnapshot } from '../services/llm/llm-health.js';
import {
  getLlmModelAliases,
  budgetedLlmProviders,
  getLlmModelSpec,
  getProviderBudget,
  isLlmModelConfigured,
  llmCredentialName,
  parseLlmModelAlias,
} from '../services/llm/llm-models.js';
import { formatExperimentWeights, getLlmExperimentConfig } from '../services/llm/llm-routing.js';
import { getReportExcludedPhones } from '../services/report-exclusions.js';
import type { CommandContext } from './index.js';

/**
 * Owner controls and reports for the multi-provider LLM layer. Replies are Telegram
 * Markdown: identifiers that may carry `_` go in backticks.
 */

const PURPOSE_LABEL: Record<string, string> = {
  reply: 'respuesta',
  lead_analysis: 'analisis',
  follow_up: 'seguimiento',
};

function modelLabel(alias: string): string {
  const parsed = parseLlmModelAlias(alias);
  if (!parsed) return `\`${alias}\``;
  const spec = getLlmModelSpec(parsed);
  return `${parsed} (\`${spec.provider}:${spec.model}\`)`;
}

function pct(part: number, total: number): string {
  return total > 0 ? `${Math.round((part / total) * 100)}%` : '-';
}

function usd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function dayStartIso(daysAgo: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo)).toISOString();
}

export function llmRoutingSummaryLines(repos: Repositories): string[] {
  const override = repos.llm.getOverride();
  const experiment = getLlmExperimentConfig();
  const lines = [
    `• Respuesta: ${modelLabel(override?.alias ?? env.LLM_PRIMARY_MODEL)}${override ? ' — forzado con /llmuse' : ''}`,
    `• Respaldo: ${env.LLM_AUTO_FAILOVER_ENABLED && env.LLM_FALLBACK_MODEL !== 'none' ? modelLabel(env.LLM_FALLBACK_MODEL) : 'desactivado'}`,
    `• Analisis: ${modelLabel(env.LLM_ANALYZER_MODEL)} | Seguimiento: ${modelLabel(env.LLM_FOLLOWUP_MODEL)}`,
  ];
  if (experiment.enabled) {
    lines.push(`• Experimento \`${experiment.experimentId}\`: ${formatExperimentWeights(experiment.weights)}${experiment.newCustomersOnly ? ' (solo clientes nuevos)' : ''}`);
  } else {
    lines.push('• Experimento: desactivado');
  }
  return lines;
}

export async function llmStatusHandler(ctx: CommandContext): Promise<string> {
  const override = ctx.repos.llm.getOverride();
  const today = dayStartIso(0);
  const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
  const lines = ['🧠 *Modelos IA*', '', ...llmRoutingSummaryLines(ctx.repos)];
  if (override) lines.push(`• Override: ${override.alias} por \`${override.actor}\` (${override.setAt.slice(0, 16).replace('T', ' ')} UTC)`);

  lines.push('', '*Disponibilidad*');
  for (const circuit of getLlmCircuitSnapshot()) {
    const configured = isLlmModelConfigured(circuit.alias);
    const state = !configured ? 'sin clave' : circuit.available ? 'OK' : `pausado hasta ${circuit.openUntil?.slice(11, 16) ?? '?'} UTC`;
    const failures = circuit.consecutiveFailures > 0 ? ` — ${circuit.consecutiveFailures} fallos (${circuit.lastFailure ?? '?'})` : '';
    lines.push(`• ${circuit.alias}: ${state}${failures}`);
  }

  for (const provider of budgetedLlmProviders()) {
    const budget = getProviderBudget(provider);
    if (!budget) continue;
    const cap = (limit: number): string => (Number.isFinite(limit) ? ` de $${limit.toFixed(2)}` : '');
    lines.push('', `*Gasto ${provider === 'openai' ? 'OpenAI' : provider}*`);
    lines.push(`• Hoy: ${usd(ctx.repos.llm.getProviderCost(provider, today))}${cap(budget.dailyUsd)}`);
    lines.push(`• Mes: ${usd(ctx.repos.llm.getProviderCost(provider, monthStart))}${cap(budget.monthlyUsd)}`);
  }

  const history = ctx.repos.llm.getOverrideHistory(5);
  if (history.length > 0) {
    lines.push('', '*Cambios recientes*');
    for (const entry of history.reverse()) {
      lines.push(`• ${entry.at.slice(0, 16).replace('T', ' ')} UTC: ${entry.alias ?? 'auto (env)'} por \`${entry.actor}\``);
    }
  }
  lines.push('', `_/llmuse ${getLlmModelAliases().join('|')}, /llmauto, /llmhealth, /llmreport [dias]_`);
  return lines.join('\n');
}

export async function llmUseHandler(ctx: CommandContext): Promise<string> {
  const alias = parseLlmModelAlias(ctx.args[0]);
  if (!alias) return `Uso: /llmuse ${getLlmModelAliases().join('|')}`;
  if (!isLlmModelConfigured(alias)) {
    const credential = (llmCredentialName(getLlmModelSpec(alias).provider) ?? 'clave').replace(/_/g, '\\_');
    return `❌ ${alias} no tiene clave configurada (${credential}). Sin cambios.`;
  }
  ctx.repos.llm.setOverride(alias, `telegram:${ctx.chatId}`);
  return [
    `✅ Respuestas a clientes con ${modelLabel(alias)} desde el proximo mensaje.`,
    'Las asignaciones del experimento se conservan; los turnos quedan marcados como override.',
    'Volver a la configuracion del entorno: /llmauto',
  ].join('\n');
}

export async function llmAutoHandler(ctx: CommandContext): Promise<string> {
  const previous = ctx.repos.llm.getOverride();
  ctx.repos.llm.setOverride(null, `telegram:${ctx.chatId}`);
  return [
    previous ? `✅ Override ${previous.alias} eliminado.` : 'No habia override activo.',
    ...llmRoutingSummaryLines(ctx.repos),
  ].join('\n');
}

export async function llmHealthHandler(): Promise<string> {
  const lines = ['🩺 *Salud de proveedores IA*', ''];
  lines.push(`• DeepSeek \`${env.DEEPSEEK_MODEL}\`: ${await checkDeepSeekHealth()}`);
  if (env.OPENAI_API_KEY.trim() === '') {
    lines.push('• OpenAI: no configurado (OPENAI\\_API\\_KEY vacio)');
  } else {
    for (const alias of getLlmModelAliases().filter(item => getLlmModelSpec(item).provider === 'openai')) {
      const model = getLlmModelSpec(alias).model;
      lines.push(`• OpenAI ${alias} \`${model}\`: ${await checkOpenAiModelHealth(model)}`);
    }
  }
  for (const alias of getLlmModelAliases()) {
    const spec = getLlmModelSpec(alias);
    if (spec.protocol !== 'chat_completions' || spec.provider === 'deepseek') continue;
    lines.push(`• ${alias} \`${spec.provider}:${spec.model}\`: ${await checkCompatibleModelHealth(spec)}`);
  }
  return lines.join('\n');
}

export async function llmReportHandler(ctx: CommandContext): Promise<string> {
  const days = Math.min(Math.max(Number.parseInt(ctx.args[0] ?? '7', 10) || 7, 1), 90);
  const since = dayStartIso(days - 1);
  const excluded = getReportExcludedPhones();
  const stats = ctx.repos.llm.getServedModelStats(since, null, excluded);
  const lines = [`📊 *IA por modelo — ultimos ${days} dias*`, '_Modelo que realmente respondio cada llamada_', ''];
  if (stats.length === 0) lines.push('Sin llamadas en el periodo.');
  for (const row of stats) {
    lines.push(`*${row.provider} \`${row.model}\`* — ${PURPOSE_LABEL[row.purpose] ?? row.purpose}`);
    lines.push(`• Llamadas: ${row.calls} (ok ${row.successes}, fallos ${row.failures}, respaldo ${row.fallbackAttempts}) | Clientes: ${row.customers}`);
    lines.push(`• Tokens: ${row.promptTokens.toLocaleString()} in (${pct(row.cachedTokens, row.promptTokens)} cache) | ${row.completionTokens.toLocaleString()} out`);
    lines.push(`• Costo: ${usd(row.costUsd)} | Latencia: ${row.avgLatencyMs ?? '-'} ms prom, ${row.p95LatencyMs ?? '-'} ms p95`);
    if (row.purpose !== 'lead_analysis') lines.push(`• Respuestas entregadas: ${row.deliveredReplies}`);
  }

  const experiment = getLlmExperimentConfig();
  const funnel = ctx.repos.llm.getAssignedModelFunnel(experiment.experimentId, since, null, excluded);
  if (funnel.length > 0) {
    lines.push('', `🧪 *Experimento \`${experiment.experimentId}\`*${experiment.enabled ? '' : ' (desactivado)'}`, '_Clientes por modelo ASIGNADO (incluye turnos servidos por respaldo u override)_');
    for (const arm of funnel) {
      const n = arm.customers;
      lines.push(`*${modelLabel(arm.assignedModel)}* — ${n} clientes`);
      lines.push(`• Contestaron al bot: ${arm.continued} (${pct(arm.continued, n)}) | Grupo: ${arm.groupKnown} (${pct(arm.groupKnown, n)})`);
      lines.push(`• Plan: ${arm.planSelected} (${pct(arm.planSelected, n)}) | Precio dado: ${arm.priceGiven} (${pct(arm.priceGiven, n)})`);
      lines.push(`• Equipo: ${arm.handedOff} (${pct(arm.handedOff, n)}) | Reservas: ${arm.booked} (${pct(arm.booked, n)}) | Bajas: ${arm.optedOut}`);
      lines.push(`• Costo IA: ${usd(arm.costUsd)}${arm.booked > 0 ? ` (${usd(arm.costUsd / arm.booked)} por reserva)` : ''} | Turnos por otro modelo: ${arm.servedByOtherModelTurns}`);
    }
    lines.push('', '_Muestras pequenas: compara tendencias, no decidas con pocos clientes._');
  }
  return lines.join('\n');
}

/** Customer-level attribution block for /customer and /lead. Empty when no AI ran. */
export function customerLlmSection(repos: Repositories, phone: string): string {
  const usage = repos.llm.getCustomerModelUsage(phone);
  const assignment = repos.llm.getLatestAssignment(phone);
  if (usage.length === 0 && !assignment) return '';
  const lines = ['', '*Modelos IA*'];
  if (assignment) lines.push(`• Asignado: ${modelLabel(assignment.assignedModel)} en \`${assignment.experimentId}\` (${assignment.assignedAt.slice(0, 10)})`);
  for (const row of usage) {
    const delivered = row.purpose !== 'lead_analysis' ? `, ${row.deliveredReplies} entregadas` : '';
    const fallback = row.fallbackAttempts > 0 ? `, ${row.fallbackAttempts} por respaldo` : '';
    lines.push(`• ${PURPOSE_LABEL[row.purpose] ?? row.purpose}: ${row.provider} \`${row.model}\` — ${row.calls} llamadas${delivered}${fallback}, ${usd(row.costUsd)}`);
  }
  return lines.join('\n');
}
