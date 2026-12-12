import { Bot } from 'lucide-react';
import codex from '@/assets/agents/codex.svg';
import claude from '@/assets/agents/claude.svg';
import deepseek from '@/assets/agents/deepseek.svg';
import opencode from '@/assets/agents/opencode.svg';
import { cn } from '@/lib/utils';

const marks: Record<string, string> = { codex, claude, dsh: deepseek, opencode };

/** Local, unmodified Lobe Icons brand assets; inherits every application theme. */
export function AgentBrandIcon({ agentId, className }: { agentId: string; className?: string }) {
  const source = marks[agentId];
  // Escape data-URL quotes as a CSS string as well as ordinary asset paths.
  const mask = source ? `url(${JSON.stringify(source)})` : undefined;
  return source ? <span aria-hidden="true" data-agent-brand={agentId} className={cn('inline-block size-5 shrink-0 bg-current', className)} style={{ maskImage: mask, WebkitMaskImage: mask, maskSize: 'contain', WebkitMaskSize: 'contain', maskPosition: 'center', WebkitMaskPosition: 'center', maskRepeat: 'no-repeat', WebkitMaskRepeat: 'no-repeat' }} /> : <Bot aria-hidden="true" className={cn('size-5 shrink-0', className)} />;
}
