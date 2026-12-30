import type { MessageKey } from '../i18n/types.ts';
import { t } from '../i18n/index.ts';
import { isLimitReached } from '../types.ts';
import { FIVE_HOUR_WINDOW_MS, SEVEN_DAY_WINDOW_MS, resolveUsagePaces, type UsagePace } from '../usage-pace.ts';
import type { Frame, Layout } from './frame.ts';
import { critical, formatQuotaPercent, label, quotaBar } from './colors.ts';
import { barLabel, type LabelAlign } from './labels.ts';
import { formatResetTime, formatWindowTime, limitTimeFormat, wallClock } from './time.ts';
import { formatUsd } from '../cost.ts';
import { getUsageFromStdin, getSpendLimitFromStdin } from '../stdin.ts';

// A spend cap resets monthly; this sizes its window for the elapsed time formats.
const SPEND_LIMIT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const SPEND_LIMIT_LABEL = 'spend';

const wholeUsd = (amount: number): string => `$${Math.round(amount)}`;
const budgetUsd = (amount: number): string => Number.isInteger(amount) ? wholeUsd(amount) : formatUsd(amount);

/** Claude Code identifies subscription windows separately from the organization cap. */
function hasSubscriptionWindows(f: Frame): boolean {
  return f.usageData?.fiveHour != null || f.usageData?.sevenDay != null || getUsageFromStdin(f.stdin) !== null;
}

/** Local observed spend is informational for subscribers, independent of the cap. */
export function monthlyCostPart(f: Frame): string | null {
  if (!f.config.display.iconLayout || !hasSubscriptionWindows(f) || f.costTotals?.monthUsd == null) return null;
  return label(`💰 Mes ${formatUsd(f.costTotals.monthUsd)}`, f.config.colors);
}

/**
 * `spend: ██████░░░░ 63% (20d)`: the organization's spend cap from stdin, as a bar like the usage windows.
 * With display.spendLimitUsd set, the amounts follow the percent: `63% $314/$500`.
 */
export function spendLimitPart(f: Frame): string | null {
  const display = f.config?.display;
  if (display?.showSpendLimit === false || (display?.iconLayout && hasSubscriptionWindows(f))) return null;
  const cap = display?.spendLimitUsd ?? null;
  const local = f.costTotals?.monthUsd;
  const reported = getSpendLimitFromStdin(f.stdin);
  const spend = reported ?? (display?.iconLayout && cap && local != null
    ? { percent: Math.round(local / cap * 100), resetAt: null } : null);
  if (!spend) return null;
  const colors = f.config?.colors;
  const timeFormat = display?.timeFormat ?? 'relative';
  const percent = formatQuotaPercent(spend.percent, colors, display?.usageValue ?? 'percent', null);
  const dollars = display?.iconLayout ? budgetUsd : wholeUsd;
  const used = reported && cap ? (cap * reported.percent) / 100 : local;
  const amounts = cap && used != null ? ` ${label(`${dollars(used)}/${dollars(cap)}`, colors)}` : '';
  const reset = formatWindowTime(spend.resetAt, SPEND_LIMIT_WINDOW_MS, timeFormat, wallClock(display), f.now);
  const bar = quotaBar(spend.percent, f.barWidth, colors, null);
  return `${label(display?.iconLayout ? '💰 Mes' : `${SPEND_LIMIT_LABEL}:`, colors)} ${bar} ${percent}${amounts}${reset ? ` ${label(`(${reset})`, colors)}` : ''}`;
}

/** The usage windows, then the spend cap, as one list of parts. */
export function usageAndSpendParts(f: Frame, layout: Layout, align: LabelAlign = {}): string[] | null {
  const parts = [...(usageParts(f, layout, align) ?? []), spendLimitPart(f)].filter((part): part is string => !!part);
  return parts.length > 0 ? parts : null;
}

interface UsageWindow {
  label: string;
  /** Aligned label key for stacked bars (the weekly window). */
  labelKey?: MessageKey;
  percent: number | null;
  resetAt: Date | null;
  windowMs: number;
  pace: UsagePace | null;
  /** Prefix the label even in bar mode. */
  forceLabel?: boolean;
  /** Compact bars show `(1h 30m / 5h)`; this names the window after the slash. */
  durationLabel?: string;
}

function formatWindow(f: Frame, layout: Layout, w: UsageWindow, align: LabelAlign): string {
  const display = f.config?.display;
  const colors = f.config?.colors;
  const timeFormat = display?.timeFormat ?? 'relative';
  const percent = formatQuotaPercent(w.percent, colors, display?.usageValue ?? 'percent', w.pace);
  const reset = formatWindowTime(w.resetAt, w.windowMs, timeFormat, wallClock(display), f.now);

  if (display?.iconLayout && !w.durationLabel) {
    const prefix = w.labelKey ? '📅 7d' : '⏳ 5h';
    const bar = display.usageCompactBar ? quotaBar(w.percent ?? 0, f.barWidth, colors, w.pace) + ' ' : '';
    const time = reset?.replace(/(\d+h) (\d+m)/, '$1$2');
    return `${label(prefix, colors)} ${bar}${percent}${time ? label(` (${time})`, colors) : ''}`;
  }
  if (display?.usageCompact) {
    const bar = display.usageCompactBar ? `${quotaBar(w.percent ?? 0, f.barWidth, colors, w.pace)} ` : '';
    return reset
      ? `${label(`${w.label}:`, colors)} ${bar}${percent} ${label(`(${reset})`, colors)}`
      : `${label(`${w.label}:`, colors)} ${bar}${percent}`;
  }

  const elapsedMode = timeFormat === 'elapsed' || timeFormat === 'elapsedAndAbsolute';
  const wording = (display?.showResetLabel ?? true) && !elapsedMode;
  const resetText = reset && wording ? `${t(timeFormat === 'absolute' ? 'format.resets' : 'format.resetsIn')} ${reset}` : reset;
  const styledLabel = w.labelKey ? barLabel(w.labelKey, colors, align) : label(w.label, colors);

  if (display?.usageBarEnabled ?? true) {
    const barReset = layout === 'compact' && timeFormat === 'relative' && reset
      ? `${reset} / ${w.durationLabel ?? w.label}`
      : resetText;
    const body = `${quotaBar(w.percent ?? 0, f.barWidth, colors, w.pace)} ${percent}${barReset ? ` (${barReset})` : ''}`;
    return w.forceLabel ? `${styledLabel} ${body}` : body;
  }
  return `${styledLabel} ${percent}${resetText ? ` (${resetText})` : ''}`;
}

function limitNotice(f: Frame): string {
  const display = f.config?.display;
  const usage = f.usageData!;
  const format = limitTimeFormat(display?.timeFormat ?? 'relative');
  const resetAt = usage.fiveHour === 100 ? usage.fiveHourResetAt : usage.sevenDayResetAt;
  const reset = formatResetTime(resetAt, format, wallClock(display), f.now);
  if (display?.usageCompact) {
    return critical(`⚠ Limit${reset ? ` (${reset})` : ''}`, f.config?.colors);
  }
  const resetsKey = format === 'absolute' ? 'format.resets' : 'format.resetsIn';
  const suffix = reset ? ((display?.showResetLabel ?? true) ? ` (${t(resetsKey)} ${reset})` : ` (${reset})`) : '';
  return critical(`⚠ ${t('status.limitReached')}${suffix}`, f.config?.colors);
}

/**
 * The usage windows as separator-joined parts. Expanded joins them into one line;
 * compact lays them out with the rest of its line and leaves `Usage` off the
 * limit, weekly-only, and below-threshold parts.
 */
export function usageParts(f: Frame, layout: Layout, align: LabelAlign = {}): string[] | null {
  const display = f.config?.display;
  const usage = f.usageData;
  if (display?.showUsage === false || !usage) return null;

  const colors = f.config?.colors;
  const compact = layout === 'compact';
  const usageLabel = barLabel('label.usage', colors, align);
  const withLabel = (part: string): string => `${usageLabel} ${part}`;
  const balance = usage.balanceLabel ?? null;
  const withBalance = (parts: string[]): string[] => (balance ? [...parts, balance] : parts);
  const scopedWindows = display?.showModelScopedUsage === false ? [] : usage.scopedWindows ?? [];
  const hasWindowData = usage.fiveHour !== null || usage.sevenDay !== null || scopedWindows.length > 0;

  if (balance && !hasWindowData) return [withLabel(balance)];

  const paces = resolveUsagePaces(usage, scopedWindows, display, f.now);
  const scoped = scopedWindows.map((w, i) => formatWindow(f, layout, {
    label: w.label,
    percent: w.percent,
    resetAt: w.resetAt,
    windowMs: SEVEN_DAY_WINDOW_MS,
    pace: paces.scoped[i],
    forceLabel: true,
    durationLabel: '7d',
  }, align));

  if (!display?.iconLayout && isLimitReached(usage)) {
    const notice = limitNotice(f);
    return withBalance([compact || display?.usageCompact ? notice : withLabel(notice), ...scoped]);
  }

  const effectiveUsage = Math.max(usage.fiveHour ?? 0, usage.sevenDay ?? 0, ...scopedWindows.map((w) => w.percent ?? 0));
  if (effectiveUsage < (display?.usageThreshold ?? 0) && !paces.alert) {
    return balance ? [compact ? balance : withLabel(balance)] : null;
  }

  const fiveHour = (): string => formatWindow(f, layout, {
    label: '5h',
    percent: usage.fiveHour,
    resetAt: usage.fiveHourResetAt,
    windowMs: FIVE_HOUR_WINDOW_MS,
    pace: paces.fiveHour,
  }, align);
  const sevenDay = (): string => formatWindow(f, layout, {
    label: display?.usageCompact ? '7d' : t('label.weekly'),
    labelKey: 'label.weekly',
    percent: usage.sevenDay,
    resetAt: usage.sevenDayResetAt,
    windowMs: SEVEN_DAY_WINDOW_MS,
    pace: paces.sevenDay,
    forceLabel: true,
  }, align);

  if (display?.iconLayout && (usage.fiveHour !== null || usage.sevenDay !== null)) {
    const windows = usage.fiveHour !== null ? [fiveHour()] : [];
    windows.push(usage.sevenDay !== null ? sevenDay() : label('📅 7d —', colors));
    if (isLimitReached(usage)) windows.push(critical('⚠', colors));
    return withBalance([...windows, ...scoped]);
  }

  if (display?.usageCompact) {
    const windows = [
      usage.fiveHour !== null ? fiveHour() : null,
      usage.sevenDay !== null && (usage.fiveHour === null || paces.showSevenDay) ? sevenDay() : null,
    ].filter((part): part is string => part !== null);
    const parts = [...windows, ...scoped];
    return parts.length > 0 ? withBalance(parts) : null;
  }

  if (usage.fiveHour === null && usage.sevenDay === null) {
    const [first, ...rest] = scoped;
    return first ? withBalance([withLabel(first), ...rest]) : balance ? [withLabel(balance)] : null;
  }

  if (usage.fiveHour === null) {
    const weekly = sevenDay();
    return withBalance([compact ? weekly : withLabel(weekly), ...scoped]);
  }

  const parts = [withLabel(fiveHour())];
  if (paces.showSevenDay) parts.push(sevenDay());
  return withBalance([...parts, ...scoped]);
}
