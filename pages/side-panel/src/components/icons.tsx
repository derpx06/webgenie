import type { ReactNode, SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

/** One stroke style for every glyph in the panel. */
const make = (paths: ReactNode, strokeWidth = 1.8) =>
  function Icon({ size = 18, ...rest }: IconProps) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        {...rest}>
        {paths}
      </svg>
    );
  };

export const IconPlus = make(<path d="M12 5v14M5 12h14" />, 2);
export const IconNewChat = make(
  <>
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
  </>,
);
export const IconHistory = make(
  <>
    <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
    <path d="M3 3v5h5M12 7v5l3 2" />
  </>,
);
export const IconSettings = make(
  <>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
  </>,
  1.6,
);
export const IconBack = make(<path d="M15 18l-6-6 6-6" />);
export const IconChevron = make(<path d="M6 9l6 6 6-6" />, 2);
export const IconCheck = make(<path d="M5 12.5 10 17l9-10" />, 2.2);
export const IconClose = make(<path d="M6 6l12 12M18 6 6 18" />);
export const IconSend = make(<path d="M12 19V5M5 12l7-7 7 7" />, 2.2);
export const IconStop = ({ size = 12 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true">
    <rect x="1" y="1" width="10" height="10" rx="2.5" fill="currentColor" />
  </svg>
);
export const IconPause = make(<path d="M9 5v14M15 5v14" />, 2.2);
export const IconPlay = make(<path d="M7 5v14l12-7Z" />, 2);
export const IconMic = make(
  <>
    <rect x="9" y="3" width="6" height="12" rx="3" />
    <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
  </>,
);
export const IconPaperclip = make(<path d="m21 11-8.6 8.6a5 5 0 0 1-7-7l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4L15.5 7" />);
export const IconTabs = make(
  <>
    <rect x="3" y="6" width="18" height="14" rx="2.5" />
    <path d="M7 3h10" />
  </>,
);
export const IconSearch = make(
  <>
    <circle cx="11" cy="11" r="6.5" />
    <path d="m20 20-4.2-4.2" />
  </>,
);
export const IconCopy = make(
  <>
    <rect x="8" y="8" width="12" height="12" rx="2.5" />
    <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
  </>,
);
export const IconDownload = make(<path d="M12 4v11M7 10l5 5 5-5M5 20h14" />);
export const IconTrash = make(<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />);
export const IconBookmark = make(<path d="M6 4h12v16l-6-4-6 4Z" />);
export const IconQuestion = make(<path d="M12 3.5A8.5 8.5 0 1 1 5 16.5L3 21l4.5-2A8.5 8.5 0 0 1 12 3.5Z" />);
export const IconShield = make(
  <>
    <path d="M12 3 19.5 6v6c0 4.6-3.2 8.3-7.5 9-4.3-.7-7.5-4.4-7.5-9V6Z" />
    <path d="m9 12 2 2 4-4" />
  </>,
);
export const IconAlert = make(
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7.5v5.5M12 16.5h.01" />
  </>,
  2,
);
export const IconCancel = make(
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="m8.5 8.5 7 7" />
  </>,
);
export const IconResume = make(
  <>
    <path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1" />
    <path d="M3 3.5v4.5h4.5" />
  </>,
);
export const IconExpand = make(<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7" />);
export const IconGlobe = make(
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M3 12h18M12 3c2.5 2.5 3.8 5.5 3.8 9S14.5 18.5 12 21c-2.5-2.5-3.8-5.5-3.8-9S9.5 5.5 12 3Z" />
  </>,
  1.6,
);
export const IconWaveform = make(<path d="M4 10v4M8 6v12M12 3v18M16 7v10M20 10v4" />);

/* Mode glyphs: one tab, choose for me, several tabs, read and cite. */
export const IconModeNormal = make(<path d="M5 12h14M13 6l6 6-6 6" />);
export const IconModeAuto = make(<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9ZM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8Z" />, 1.6);
export const IconModeSwarm = make(
  <>
    <rect x="3" y="4" width="7.5" height="7.5" rx="2" />
    <rect x="13.5" y="4" width="7.5" height="7.5" rx="2" />
    <rect x="3" y="14.5" width="7.5" height="5.5" rx="2" />
    <rect x="13.5" y="14.5" width="7.5" height="5.5" rx="2" />
  </>,
);
export const IconModeResearch = make(
  <>
    <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5Z" />
    <path d="M4 20.5A2.5 2.5 0 0 0 6.5 23H20v-5M8 8h8M8 12h5" />
  </>,
);

/* Starting-point glyphs. */
export const IconPrice = make(
  <>
    <path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z" />
    <circle cx="7.5" cy="7.5" r="1.3" />
  </>,
);
export const IconSummary = make(
  <>
    <path d="M6 3h9l4 4v14H6Z" />
    <path d="M9 12h7M9 16h5" />
  </>,
);
export const IconForm = make(
  <>
    <rect x="4" y="3" width="16" height="18" rx="2.5" />
    <path d="M8 8h8M8 12h8M8 16h4" />
  </>,
);
