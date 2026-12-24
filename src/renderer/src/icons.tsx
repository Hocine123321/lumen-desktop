import type { ReactNode } from 'react';

export type IconName =
  | 'aperture'
  | 'monitor'
  | 'sliders'
  | 'save'
  | 'play'
  | 'stop'
  | 'mic'
  | 'micOff'
  | 'wave'
  | 'eye'
  | 'eyeOff'
  | 'camera'
  | 'refresh'
  | 'check'
  | 'alert'
  | 'info'
  | 'plus'
  | 'edit'
  | 'trash'
  | 'x'
  | 'chevronDown'
  | 'clock'
  | 'shield'
  | 'terminal'
  | 'spark'
  | 'science'
  | 'plug'
  | 'download'
  | 'list'
  | 'arrowRight';

const iconPaths: Record<IconName, ReactNode> = {
  aperture: (
    <>
      <circle cx="12" cy="12" r="7.5" />
      <circle cx="12" cy="12" r="2.25" fill="currentColor" stroke="none" />
      <path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3" />
    </>
  ),
  monitor: (
    <>
      <rect x="3.5" y="4.5" width="17" height="11.5" rx="2" />
      <path d="M9 20h6M12 16v4" />
    </>
  ),
  sliders: (
    <>
      <path d="M4 7h16M4 12h16M4 17h16" />
      <circle cx="9" cy="7" r="2.2" />
      <circle cx="15" cy="12" r="2.2" />
      <circle cx="10" cy="17" r="2.2" />
    </>
  ),
  save: (
    <>
      <path d="M5 4.5h10.5L19 8v11.5H5V4.5Z" />
      <path d="M8 4.5v5h7v-5M8 19.5v-6h8v6" />
    </>
  ),
  play: <path d="M8 5.5v13l10-6.5-10-6.5Z" fill="currentColor" stroke="none" />,
  stop: <rect x="6.5" y="6.5" width="11" height="11" rx="2.5" fill="currentColor" stroke="none" />,
  mic: (
    <>
      <rect x="9" y="3.5" width="6" height="10.5" rx="3" />
      <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3M9 21h6" />
    </>
  ),
  micOff: (
    <>
      <path d="M9 6a3 3 0 0 1 6 0v4M15 12.5v1a3 3 0 0 1-4.6 2.6" />
      <path d="M5.5 11.5a6.5 6.5 0 0 0 10.9 4.8M12 18v3M9 21h6" />
      <path d="M4 4l16 16" />
    </>
  ),
  wave: <path d="M4 10v4M8 6.5v11M12 4v16M16 7.5v9M20 10v4" />,
  eye: (
    <>
      <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" />
      <circle cx="12" cy="12" r="2.5" />
    </>
  ),
  eyeOff: (
    <>
      <path d="M4 4l16 16" />
      <path d="M9.6 5.7A10.5 10.5 0 0 1 12 6c6 0 9.5 6 9.5 6a16.5 16.5 0 0 1-3 3.8M14.4 18.3A10.5 10.5 0 0 1 12 18c-6 0-9.5-6-9.5-6a16.5 16.5 0 0 1 3-3.8" />
    </>
  ),
  camera: (
    <>
      <path d="M4 8.5h3l1.5-2h7L17 8.5h3v10H4v-10Z" />
      <circle cx="12" cy="13.5" r="3" />
    </>
  ),
  refresh: (
    <>
      <path d="M20 11a8 8 0 0 0-14-4L4 9M4 13a8 8 0 0 0 14 4l2-2" />
      <path d="M4 4v5h5M20 20v-5h-5" />
    </>
  ),
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  alert: (
    <>
      <path d="M12 4l8.5 15h-17L12 4Z" />
      <path d="M12 9.5v4.5M12 17h.01" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5M12 7.8h.01" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  edit: (
    <>
      <path d="M4.5 19.5l4.2-1 9.8-9.8-3.2-3.2-9.8 9.8-1 4.2Z" />
      <path d="M13.8 6.2l3.2 3.2" />
    </>
  ),
  trash: (
    <>
      <path d="M5 7h14M9 7V4.5h6V7M7 7l1 12.5h8L17 7M10 10.5v6M14 10.5v6" />
    </>
  ),
  x: <path d="M6 6l12 12M18 6L6 18" />,
  chevronDown: <path d="M6 9.5l6 6 6-6" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3l7 3v5.5c0 4.2-2.8 7.6-7 9.5-4.2-1.9-7-5.3-7-9.5V6l7-3Z" />
      <path d="M9 12l2.2 2.2L15.5 10" />
    </>
  ),
  terminal: (
    <>
      <path d="M4.5 5.5h15v13h-15v-13Z" />
      <path d="M8 9.5l3 2.5-3 2.5M12.5 15h3.5" />
    </>
  ),
  spark: (
    <>
      <path d="M12 3.5l1.8 5.2 5.2 1.8-5.2 1.8L12 17.5l-1.8-5.2L5 10.5l5.2-1.8L12 3.5Z" />
      <path d="M18.5 16.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2Z" />
    </>
  ),
  science: (
    <>
      <path d="M9 3.5h6M10 3.5v6.1l-4.7 8.1A2 2 0 0 0 7 21h10a2 2 0 0 0 1.7-3.3L14 9.6V3.5" />
      <path d="M8.6 15.5h6.8" />
    </>
  ),
  plug: (
    <>
      <path d="M9 3.5v4M15 3.5v4M7 7.5h10v4a5 5 0 0 1-10 0v-4ZM12 16.5v4" />
    </>
  ),
  download: <path d="M12 4v11M7.5 11l4.5 4.5 4.5-4.5M5 19.5h14" />,
  list: (
    <>
      <path d="M8 6.5h12M8 12h12M8 17.5h12" />
      <path d="M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01" />
    </>
  ),
  arrowRight: <path d="M5 12h14M13.5 6.5L19 12l-5.5 5.5" />
};

export function Icon({
  name,
  size = 18,
  className
}: {
  name: IconName;
  size?: number;
  className?: string;
}): ReactNode {
  return (
    <svg
      aria-hidden="true"
      className={className ? `icon ${className}` : 'icon'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {iconPaths[name]}
    </svg>
  );
}
