import type { Locale } from '@/i18n';
import type { AgentSession } from '@/lib/agentChat';
import { AiStatus } from '@/components/ui/ai-status';
import { TaskMotion } from '@/components/feedback/TaskMotion';
import { agentToolTitle } from '@/components/agent/AgentToolTrace';

type Copy = [string, string, string, string];
const pick = (language: Locale) => (value: Copy) => value[language === 'zh' ? 0 : language === 'en' ? 1 : language === 'es' ? 2 : 3];
const RUNNING = new Set(['running', 'inProgress', 'in_progress', 'pending']);

/** What a busy agent is doing right now: thinking, using a tool, or writing its reply. */
export function agentLiveState(session: AgentSession): { state: 'thinking' | 'researching' | 'writing'; toolId?: string } {
  const tool = [...session.tools].reverse().find(item => RUNNING.has(item.status || ''));
  if (tool) return { state: 'researching', toolId: tool.id };
  const last = session.messages[session.messages.length - 1];
  if (last?.role === 'assistant' && last.status === 'streaming' && last.text) return { state: 'writing' };
  return { state: 'thinking' };
}

export function AgentLiveStatus({ session, language }: { session: AgentSession; language: Locale }) {
  const t = pick(language);
  const live = agentLiveState(session);
  const tool = live.toolId ? session.tools.find(item => item.id === live.toolId) : undefined;
  return <AiStatus
    className="agent-live-status [&_[data-slot=ai-status-icon]]:size-7"
    state={live.state}
    detail={tool ? agentToolTitle(tool, language) : undefined}
    states={{
      thinking: { label: t(['思考中', 'Thinking', 'Pensando', '考え中']) },
      researching: { icon: <TaskMotion state="delegating" size={28} />, label: t(['调用工具', 'Using a tool', 'Usando una herramienta', 'ツールを使用中']) },
      writing: { icon: <TaskMotion state="writing" size={28} />, label: t(['正在回复', 'Writing', 'Escribiendo', '返信中']) },
    }}
  />;
}
