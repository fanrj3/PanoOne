import { useEffect, useRef, type ReactNode } from 'react';

/** A text treatment for a live client state, never an independent loading state. */
export function AgentRunningText({ children, active = true, className = '' }: {
  children: ReactNode; active?: boolean; className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element || !active) return;
    let visible = false;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => {
      element.toggleAttribute('data-motion-active', visible && !document.hidden && !motion.matches);
    };
    const observer = new IntersectionObserver(entries => {
      visible = entries.some(entry => entry.isIntersecting);
      update();
    });
    observer.observe(element);
    document.addEventListener('visibilitychange', update);
    motion.addEventListener('change', update);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
      motion.removeEventListener('change', update);
      element.removeAttribute('data-motion-active');
    };
  }, [active]);
  return <span ref={ref} className={`agent-running-text ${className}`.trim()}>{children}</span>;
}
