import { memo, type ComponentType } from "react";
import "./task-motion.css";

// Each still frame also identifies the action when reduced motion is enabled.
const symbols = {
  creating: <>
    <path opacity=".6" d="M20 12v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4l3 3h1" />
    <path className="task-plus" d="M18 3v6m-3-3h6" />
    <path className="task-page" d="M7 12h7M7 16h4" />
  </>,
  reviewing: <>
    <path opacity=".45" d="M6 5h12M6 9.5h9M6 14h12M6 18.5h7" />
    <path className="task-scan" d="M3 12h18" />
  </>,
  queued: <>
    <circle cx="17.5" cy="12" r="4.5" opacity=".6" />
    <g stroke="none" fill="currentColor" className="task-queue">
      <circle cx="3" cy="12" r="1.5" /><circle cx="8.5" cy="12" r="1.5" /><circle cx="17.5" cy="12" r="1.5" />
    </g>
  </>,
  sorting: <>
    <path opacity=".4" d="M4 20h16" />
    <g className="task-bars" strokeWidth="3">
      <path d="M6 15V8" /><path d="M12 15V4" /><path d="M18 15v-4" />
    </g>
  </>,
  saving: <>
    <path opacity=".65" d="M4 14v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" />
    <path className="task-save" d="M12 4v10m-4-4 4 4 4-4" />
  </>,
  pairing: <g className="task-pair-orbit">
    <circle cx="12" cy="5.25" r="3.5" stroke="none" fill="currentColor" />
    <circle cx="12" cy="18.75" r="2.8" strokeWidth="1.4" />
  </g>,
  offline: <g className="task-offline">
    <circle className="task-offline-core" cx="12" cy="12" r="2.6" strokeWidth="1.4" fill="currentColor" opacity="0" />
    <circle className="task-offline-echo" cx="12" cy="12" r="8.5" pathLength="48" strokeDasharray=".1 1.9" strokeWidth="1.1" opacity="0" />
    <circle className="task-offline-ring" cx="12" cy="12" r="8.5" pathLength="48" strokeDasharray=".1 3.9" strokeWidth="2.1" />
    <path className="task-offline-mark" d="M9 12h6" />
  </g>,
  delegating: <>
    <path opacity=".5" d="M12 8v4H5v4m7-4h7v4" />
    <circle cx="12" cy="5.5" r="2.5" />
    <g className="task-branches" fill="currentColor" stroke="none">
      <circle cx="5" cy="18" r="2.8" /><circle cx="19" cy="18" r="2.8" />
    </g>
  </>,
  writing: <>
    <path opacity=".5" d="M4 5h15M4 11h10" />
    <path className="task-line" d="M4 17h11" />
    <path className="task-caret" d="M19 14v6" />
  </>,
};

export type TaskMotionState = keyof typeof symbols;
type IconProps = { size: number; className?: string };

// Local design previews are optional. Public builds use only the vectors above.
function loadPreviews() {
  // Load the selected originals before the first status appears. Switching
  // from a fallback glyph mid-action is noticeable even on a fast machine.
  // The sampled pairing and offline clips both end mid-motion. Use the
  // complete vector sequences in every build.
  const modules = import.meta.glob<ComponentType<IconProps>>([
    "/.integration/agent-motion/icons/*.js",
    "!/.integration/agent-motion/icons/pairing.js",
    "!/.integration/agent-motion/icons/offline.js",
  ], { eager: true, import: "default" });
  return Object.fromEntries(Object.entries(modules).map(([path, Icon]) =>
    [path.slice(path.lastIndexOf("/") + 1), Icon]));
}

const previewIcons = import.meta.env?.DEV || import.meta.env?.MODE === "local-motion"
  ? loadPreviews()
  : null;

export const TaskMotion = memo(function TaskMotion({ state, size = 20, className }: {
  state: TaskMotionState;
  size?: number;
  className?: string;
}) {
  const props = { "data-task-motion": state, "aria-hidden": true, className };
  const Preview = previewIcons?.[`${state}.js`];
  if (Preview) return <Preview {...props} size={size} />;
  return (
    <svg {...props} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      {symbols[state]}
    </svg>
  );
});
