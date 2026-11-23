import type { HudRenderFrame } from './frame.ts';
import {
  renderAgentLines,
  renderCacheHitRateLine,
  renderContextLine,
  renderExtensionStatusesLine,
  renderMemoryLine,
  renderTodosLine,
  renderToolsLine,
} from './lines.ts';
import {
  renderCostPart,
  renderDurationPart,
  renderModelBadge,
  renderProjectPart,
  renderRuntimeVersionPart,
  renderSessionNamePart,
  renderSpeedPart,
} from './parts.ts';
import { renderActiveUsageParts, renderQuotaExtraLines } from './quota-table.ts';

export function renderCompact(f: HudRenderFrame): string[] {
  const topSegments: string[] = [];

  const badge = renderModelBadge(f);
  if (badge) topSegments.push(badge);

  const proj = renderProjectPart(f);
  if (proj) topSegments.push(proj);

  const sessName = renderSessionNamePart(f);
  if (sessName) topSegments.push(sessName);

  const ctx = renderContextLine(f);
  if (ctx) topSegments.push(ctx);

  const usageParts = renderActiveUsageParts(f, 'compact');
  for (const up of usageParts) {
    topSegments.push(up);
  }

  if (f.config.elementOrder.includes('cacheHitRate')) {
    const ch = renderCacheHitRateLine(f);
    if (ch) topSegments.push(ch);
  }

  if (f.config.elementOrder.includes('memory')) {
    const ram = renderMemoryLine(f);
    if (ram) topSegments.push(ram);
  }

  const cost = renderCostPart(f);
  if (cost) topSegments.push(cost);

  const speed = renderSpeedPart(f);
  if (speed) topSegments.push(speed);

  const dur = renderDurationPart(f);
  if (dur) topSegments.push(dur);

  const runtime = renderRuntimeVersionPart(f);
  if (runtime) topSegments.push(runtime);

  const lines: string[] = [];
  if (topSegments.length > 0) {
    lines.push(topSegments.join(f.sep));
  }

  // Optional quota table or compact multi-provider bar if explicitly enabled
  if (f.config.display.quotaStyle === 'table' || f.config.display.quotaStyle === 'compact') {
    const extraQuota = renderQuotaExtraLines(f);
    for (const ql of extraQuota) {
      lines.push(ql);
    }
  }

  // Agents: one line per sub-agent
  if (f.config.elementOrder.includes('agents')) {
    for (const agentLine of renderAgentLines(f)) {
      lines.push(agentLine);
    }
  }

  // Compact activity line (tools / todos / extension statuses)
  const activityParts: string[] = [];
  if (f.config.elementOrder.includes('tools')) {
    const tl = renderToolsLine(f);
    if (tl) activityParts.push(tl);
  }
  if (f.config.elementOrder.includes('todos')) {
    const td = renderTodosLine(f);
    if (td) activityParts.push(td);
  }
  if (f.config.elementOrder.includes('extensionStatuses')) {
    const ext = renderExtensionStatusesLine(f);
    if (ext) activityParts.push(ext);
  }

  if (activityParts.length > 0) {
    lines.push(activityParts.join(f.sep));
  }

  return lines;
}
