import type { HudElement } from '../config/types.ts';
import { separatorLine } from './ansi.ts';
import type { HudRenderFrame } from './frame.ts';
import {
  renderAgentLines,
  renderCacheHitRateLine,
  renderContextLine,
  renderCostLine,
  renderEnvironmentLine,
  renderExtensionStatusesLine,
  renderMcpLine,
  renderMemoryLine,
  renderPromptCacheLine,
  renderSessionTokensLine,
  renderSkillsLine,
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

function renderHeaderLine(f: HudRenderFrame): string | null {
  const parts: string[] = [];

  const badge = renderModelBadge(f);
  if (badge) parts.push(badge);

  const proj = renderProjectPart(f);
  if (proj) parts.push(proj);

  const sess = renderSessionNamePart(f);
  if (sess) parts.push(sess);

  const runtime = renderRuntimeVersionPart(f);
  if (runtime) parts.push(runtime);

  const cost = renderCostPart(f);
  if (cost) parts.push(cost);

  const speed = renderSpeedPart(f);
  if (speed) parts.push(speed);

  const dur = renderDurationPart(f);
  if (dur) parts.push(dur);

  return parts.length > 0 ? parts.join(f.sep) : null;
}

function renderPrimaryMetricsLine(
  f: HudRenderFrame,
  consumed: Set<HudElement>
): string | null {
  const order = f.config.elementOrder;
  const parts: string[] = [];

  if (order.includes('context')) {
    consumed.add('context');
    const ctx = renderContextLine(f);
    if (ctx) parts.push(ctx);
  }

  if (order.includes('usage')) {
    consumed.add('usage');
    const usageParts = renderActiveUsageParts(f, 'expanded');
    for (const up of usageParts) {
      parts.push(up);
    }
  }

  if (order.includes('memory')) {
    consumed.add('memory');
    const ram = renderMemoryLine(f);
    if (ram) parts.push(ram);
  }

  if (order.includes('cacheHitRate')) {
    consumed.add('cacheHitRate');
    const ch = renderCacheHitRateLine(f);
    if (ch) parts.push(ch);
  }

  if (order.includes('promptCache')) {
    consumed.add('promptCache');
    const pc = renderPromptCacheLine(f);
    if (pc) parts.push(pc);
  }

  return parts.length > 0 ? parts.join(f.sep) : null;
}

export function renderExpanded(f: HudRenderFrame): string[] {
  const lines: string[] = [];
  const consumed = new Set<HudElement>();

  // 1. Header line (Model Badge + Project/Git/JJ + Runtime + Cost + Speed + Duration)
  consumed.add('project');
  consumed.add('cost');
  const headerLine = renderHeaderLine(f);
  if (headerLine) {
    lines.push(headerLine);
  }

  // 2. Primary metrics line (Context + Active Usage + RAM + Cache Hit Rate + Prompt Cache TTL)
  const metricsLine = renderPrimaryMetricsLine(f, consumed);
  if (metricsLine) {
    lines.push(metricsLine);
  }

  // 3. Extra quota lines (2-column multi-provider table or compact bar)
  if (f.config.elementOrder.includes('usage')) {
    const quotaLines = renderQuotaExtraLines(f);
    for (const ql of quotaLines) {
      lines.push(ql);
    }
  }

  // 4. Optional horizontal separator when showSeparators is enabled and there are activity lines
  const activityLines: string[] = [];

  for (const el of f.config.elementOrder) {
    if (consumed.has(el)) {
      continue;
    }
    consumed.add(el);

    let line: string | null = null;
    switch (el) {
      case 'environment':
        line = renderEnvironmentLine(f);
        break;
      case 'mcp':
        if (!f.config.elementOrder.includes('environment') || !f.config.display.showConfigCounts) {
          line = renderMcpLine(f);
        }
        break;
      case 'sessionTokens':
        line = renderSessionTokensLine(f);
        break;
      case 'tools':
        line = renderToolsLine(f);
        break;
      case 'agents':
        for (const agentLine of renderAgentLines(f)) {
          activityLines.push(agentLine);
        }
        break;
      case 'todos':
        line = renderTodosLine(f);
        break;
      case 'skills':
        line = renderSkillsLine(f);
        break;
      case 'extensionStatuses':
        line = renderExtensionStatusesLine(f);
        break;
      case 'cost':
        line = renderCostLine(f);
        break;
      default:
        break;
    }

    if (line) {
      activityLines.push(line);
    }
  }

  if (
    f.config.showSeparators &&
    lines.length > 0 &&
    activityLines.length > 0 &&
    f.config.display.quotaStyle !== 'table'
  ) {
    const sepW = f.width && f.width > 0 ? Math.min(f.width, 76) : 60;
    lines.push(separatorLine(sepW, f.unicode));
  }

  for (const al of activityLines) {
    lines.push(al);
  }

  return lines;
}
