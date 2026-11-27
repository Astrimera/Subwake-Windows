import React from "react";

interface IconProps {
  size?: number;
  className?: string;
  strokeWidth?: number;
}

function Svg({
  size = 16,
  className,
  strokeWidth = 1.75,
  children,
}: IconProps & { children: React.ReactNode }) {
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
      className={className}
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

/** Authentic CodeY geometric Y-node mark with emerald #34E0A1 beacon. */
export function CodeYMarkSmall({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        d="M6.47 4.5L15.59 9.01L14.37 11.47L5.25 6.96ZM14.12 9.17L18.04 5.99L19.77 8.12L15.85 11.3ZM16.35 10.24L16.35 17.16L13.61 17.16L13.61 10.24ZM13.61 10.24A1.37 1.37 0 1 1 16.35 10.24A1.37 1.37 0 1 1 13.61 10.24ZM20.6 2.78L23.11 4.23L23.11 7.13L20.6 8.58L18.08 7.13L18.08 4.23ZM19.33 4.95L19.33 6.41L20.6 7.15L21.87 6.41L21.87 4.95L20.6 4.21ZM14.98 16.45L17.49 17.9L17.49 20.8L14.98 22.25L12.47 20.8L12.47 17.9ZM13.71 18.62L13.71 20.08L14.98 20.82L16.25 20.08L16.25 18.62L14.98 17.88Z"
        fill="currentColor"
      />
      <path d="M0.5 4.37A2.62 2.62 0 1 1 5.74 4.37A2.62 2.62 0 1 1 0.5 4.37Z" fill="var(--brand-mint)" />
    </svg>
  );
}

export function CodeYMarkLarge({ size = 64, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 1024 1024" className={className} aria-hidden="true">
      <path
        d="M245.94 187.76L667.39 396.27L627.91 476.08L206.46 267.57ZM619.61 401.6L803.05 252.81L859.14 321.96L675.7 470.75ZM692.17 436.17L692.17 756.17L603.13 756.17L603.13 436.17ZM603.13 436.17A44.52 44.52 0 1 1 692.17 436.17A44.52 44.52 0 1 1 603.13 436.17ZM898.09 123.13L993.27 178.09L993.27 288L898.09 342.96L802.9 288L802.9 178.09ZM843.87 201.74L843.87 264.35L898.09 295.65L952.31 264.35L952.31 201.74L898.09 170.43ZM647.65 732.52L742.84 787.48L742.84 897.39L647.65 952.35L552.46 897.39L552.46 787.48ZM593.43 811.13L593.43 873.74L647.65 905.04L701.87 873.74L701.87 811.13L647.65 779.83ZM184.43 674Q165.43 674 154.98 663.4Q144.52 652.8 144.52 633.48V621.22Q144.52 602.07 154.97 591.6Q165.42 581.13 184.45 581.13Q195.3 581.13 204.06 584.87Q212.82 588.61 218 595.57L203.91 608.78Q200.43 605.09 195.64 603.07Q190.85 601.04 185.57 601.04Q175.92 601.04 170.61 606.33Q165.3 611.61 165.3 621.22V633.48Q165.3 643.34 170.61 648.71Q175.92 654.09 185.57 654.09Q190.84 654.09 195.63 651.91Q200.42 649.73 203.91 645.74L218 659.83Q212.83 666.61 204.04 670.3Q195.26 674 184.43 674ZM274.09 674Q255.93 674 245.97 663.7Q236 653.39 236 634.7V620Q236 601.48 245.97 591.3Q255.93 581.13 274.09 581.13Q292.24 581.13 302.21 591.3Q312.17 601.48 312.17 620V634.96Q312.17 653.57 302.21 663.78Q292.24 674 274.09 674ZM274.05 654.09Q282.3 654.09 286.85 649.06Q291.39 644.03 291.39 634.96V620Q291.39 610.96 286.85 606Q282.3 601.04 274.05 601.04Q265.88 601.04 261.33 606Q256.78 610.96 256.78 620V634.96Q256.78 644.03 261.33 649.06Q265.88 654.09 274.05 654.09ZM388.43 672.7V546.26H409.22V672.7ZM366.61 674.13Q351.91 674.13 343.87 664.21Q335.83 654.3 335.83 636.26V619.09Q335.83 600.9 343.78 590.95Q351.74 581 366.17 581Q373.77 581 380.08 585.24Q386.39 589.48 390.26 597.22L388.43 616.43Q388.43 611.26 386.6 607.6Q384.77 603.94 381.3 602.04Q377.83 600.13 372.87 600.13Q365.12 600.13 360.87 605.15Q356.61 610.17 356.61 619.26V636.26Q356.61 645.23 360.87 650.12Q365.12 655 372.87 655Q377.83 655 381.3 653.06Q384.77 651.12 386.6 647.47Q388.43 643.83 388.43 638.7L389.65 658.52Q387.09 665.26 381.22 669.7Q375.35 674.13 366.61 674.13ZM475.04 674Q455.78 674 445.2 663.46Q434.61 652.91 434.61 633.57V623.39Q434.61 603.22 444.78 592.17Q454.96 581.13 473.48 581.13Q490.96 581.13 500.52 593.98Q510.09 606.83 510.09 630.09V636H448.78V620.83H490.78L490.65 619.78Q489.78 610.43 485.37 605.2Q480.96 599.96 473.48 599.96Q464.17 599.96 459.02 605.83Q453.87 611.7 453.87 622.43V633.91Q453.87 644.13 459.43 649.65Q465 655.17 475.04 655.17Q480.13 655.17 485.13 653.24Q490.13 651.3 494.13 647.78L507.74 660.52Q500.87 666.96 492.3 670.48Q483.74 674 475.04 674Z"
        fill="currentColor"
      />
      <path d="M16 174.61A102.96 102.96 0 1 1 221.91 174.61A102.96 102.96 0 1 1 16 174.61Z" fill="var(--brand-mint)" />
    </svg>
  );
}

export const IconPlus = (p: IconProps) => <Svg {...p}><path d="M12 5v14M5 12h14" /></Svg>;
export const IconCompose = (p: IconProps) => <Svg {...p}><path d="M12 20h9" /><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z" /></Svg>;
export const IconFolder = (p: IconProps) => <Svg {...p}><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" /></Svg>;
export const IconFolderOpen = (p: IconProps) => <Svg {...p}><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" /></Svg>;
export const IconFolderPlus = (p: IconProps) => <Svg {...p}><path d="M12 10v6M9 13h6" /><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></Svg>;
export const IconSearch = (p: IconProps) => <Svg {...p}><circle cx="11" cy="11" r="7.5" /><path d="m20 20-3.8-3.8" /></Svg>;
export const IconHistory = (p: IconProps) => <Svg {...p}><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /><path d="M12 7v5l3.5 2" /></Svg>;
export const IconGlobe = (p: IconProps) => <Svg {...p}><circle cx="12" cy="12" r="9.5" /><path d="M2.5 12h19" /><path d="M12 2.5a14.5 14.5 0 0 1 0 19 14.5 14.5 0 0 1 0-19Z" /></Svg>;
export const IconPin = (p: IconProps) => <Svg {...p}><path d="M12 17v5" /><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 1 1 0 0 0 1-1V4H7v1a1 1 0 0 0 1 1 1 1 0 0 1 1 1Z" /></Svg>;
export const IconMore = (p: IconProps) => <Svg {...p}><circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" /><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none" /></Svg>;
export const IconChevronRight = (p: IconProps) => <Svg {...p}><path d="m9 18 6-6-6-6" /></Svg>;
export const IconChevronDown = (p: IconProps) => <Svg {...p}><path d="m6 9 6 6 6-6" /></Svg>;
export const IconSidebarLeft = (p: IconProps) => <Svg {...p}><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M9 4v16" /></Svg>;
export const IconSidebarRight = (p: IconProps) => <Svg {...p}><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M15 4v16" /></Svg>;
export const IconMaximize = (p: IconProps) => <Svg {...p}><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" /></Svg>;
export const IconMinimize = (p: IconProps) => <Svg {...p}><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" /></Svg>;
export const IconX = (p: IconProps) => <Svg {...p}><path d="M18 6 6 18M6 6l12 12" /></Svg>;
export const IconCheck = (p: IconProps) => <Svg {...p}><path d="M20 6 9 17l-5-5" /></Svg>;
export const IconSend = (p: IconProps) => <Svg {...p}><path d="M12 19V5M5 12l7-7 7 7" /></Svg>;
export const IconPaperclip = (p: IconProps) => <Svg {...p}><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" /></Svg>;
export const IconImage = (p: IconProps) => <Svg {...p}><rect x="3" y="4" width="18" height="16" rx="2.5" /><circle cx="8.5" cy="9.5" r="1.5" /><path d="m21 15-5-5L5 20" /></Svg>;
export const IconFile = (p: IconProps) => <Svg {...p}><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2Z" /><path d="M14 2v6h6" /></Svg>;
export const IconSvgFile = (p: IconProps) => <Svg {...p}><path d="M12 3 4 9l8 6 8-6-8-6Z" /><path d="m4 15 8 6 8-6" /></Svg>;
export const IconSparkles = (p: IconProps) => <Svg {...p}><path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z" /><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16Z" /></Svg>;
export const IconCpu = (p: IconProps) => <Svg {...p}><rect x="6" y="6" width="12" height="12" rx="2" /><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" /></Svg>;
export const IconActivity = (p: IconProps) => <Svg {...p}><path d="M22 12h-4l-3 8-6-16-3 8H2" /></Svg>;
export const IconLayers = (p: IconProps) => <Svg {...p}><path d="m12 2 9 5-9 5-9-5 9-5Z" /><path d="m3 12 9 5 9-5" /><path d="m3 17 9 5 9-5" /></Svg>;
export const IconBot = (p: IconProps) => <Svg {...p}><rect x="4" y="8" width="16" height="11" rx="3" /><path d="M12 4v4" /><circle cx="12" cy="3" r="1" /><circle cx="9" cy="13.5" r="1" fill="currentColor" stroke="none" /><circle cx="15" cy="13.5" r="1" fill="currentColor" stroke="none" /></Svg>;
export const IconClock = (p: IconProps) => <Svg {...p}><circle cx="12" cy="12" r="9.5" /><path d="M12 7v5l3 2" /></Svg>;
export const IconPause = (p: IconProps) => <Svg {...p}><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></Svg>;
export const IconPlay = (p: IconProps) => <Svg {...p}><polygon points="6 4 20 12 6 20 6 4" /></Svg>;
export const IconStop = (p: IconProps) => <Svg {...p}><rect x="5" y="5" width="14" height="14" rx="2.5" /></Svg>;
export const IconRefresh = (p: IconProps) => <Svg {...p}><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" /><path d="M21 3v5h-5" /></Svg>;
export const IconCopy = (p: IconProps) => <Svg {...p}><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></Svg>;
export const IconShield = (p: IconProps) => <Svg {...p}><path d="M12 3 4 6v6c0 5 3.4 8.2 8 9 4.6-.8 8-4 8-9V6l-8-3Z" /></Svg>;
export const IconGauge = (p: IconProps) => <Svg {...p}><path d="M12 14l4-4" /><path d="M3.34 19a10 10 0 1 1 17.32 0" /></Svg>;
export const IconSun = (p: IconProps) => <Svg {...p}><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" /></Svg>;
export const IconMoon = (p: IconProps) => <Svg {...p}><path d="M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a6.8 6.8 0 0 0 11 11Z" /></Svg>;
export const IconLanguages = (p: IconProps) => <Svg {...p}><path d="m5 8 6 6" /><path d="m4 14 6-6 2-3" /><path d="M2 5h12" /><path d="M7 2h1" /><path d="m22 22-5-10-5 10" /><path d="M14 18h6" /></Svg>;
export const IconEye = (p: IconProps) => <Svg {...p}><path d="M2 12s3.8-7 10-7 10 7 10 7-3.8 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" /></Svg>;
export const IconEyeOff = (p: IconProps) => <Svg {...p}><path d="M10.7 5.1A10.6 10.6 0 0 1 12 5c6.2 0 10 7 10 7a17.6 17.6 0 0 1-3.3 4.3" /><path d="M6.6 6.6A17.7 17.7 0 0 0 2 12s3.8 7 10 7a10.4 10.4 0 0 0 5.4-1.6" /><path d="m2 2 20 20" /></Svg>;
export const IconTrash = (p: IconProps) => <Svg {...p}><path d="M3 6h18" /><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /></Svg>;
export const IconExternalLink = (p: IconProps) => <Svg {...p}><path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></Svg>;
export const IconEdit = (p: IconProps) => <Svg {...p}><path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /></Svg>;
export const IconSummary = (p: IconProps) => <Svg {...p}><path d="M4 6h16M4 12h12M4 18h8" /></Svg>;
export const IconAlert = (p: IconProps) => <Svg {...p}><circle cx="12" cy="12" r="9.5" /><path d="M12 8v5" /><circle cx="12" cy="16.5" r=".75" fill="currentColor" stroke="none" /></Svg>;
export const IconUndo = (p: IconProps) => <Svg {...p}><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></Svg>;
export const IconRedo = (p: IconProps) => <Svg {...p}><path d="m15 14 5-5-5-5" /><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" /></Svg>;
export const IconPointer = (p: IconProps) => <Svg {...p}><path d="m4 4 7 16 2.5-6.5L20 11 4 4Z" /></Svg>;
export const IconCrosshair = (p: IconProps) => <Svg {...p}><rect x="4" y="4" width="16" height="16" rx="2" strokeDasharray="3 3" /><path d="M12 8v8M8 12h8" /></Svg>;
export const IconZoomIn = (p: IconProps) => <Svg {...p}><circle cx="11" cy="11" r="7.5" /><path d="m20 20-3.8-3.8M11 8v6M8 11h6" /></Svg>;
export const IconZoomOut = (p: IconProps) => <Svg {...p}><circle cx="11" cy="11" r="7.5" /><path d="m20 20-3.8-3.8M8 11h6" /></Svg>;
export const IconArrowDown = (p: IconProps) => <Svg {...p}><path d="M12 5v14M5 12l7 7 7-7" /></Svg>;
export const IconArrowLeft = (p: IconProps) => <Svg {...p}><path d="M19 12H5M12 19l-7-7 7-7" /></Svg>;
export const IconCommand = (p: IconProps) => <Svg {...p}><path d="M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3Z" /></Svg>;
export const IconWinMin = (p: IconProps) => <Svg {...p} strokeWidth={1.6}><path d="M5 12h14" /></Svg>;
export const IconWinMax = (p: IconProps) => <Svg {...p} strokeWidth={1.6}><rect x="5" y="5" width="14" height="14" rx="1.5" /></Svg>;
export const IconWinRestore = (p: IconProps) => <Svg {...p} strokeWidth={1.6}><rect x="4.5" y="7.5" width="11.5" height="11.5" rx="1.5" /><path d="M8 7.5V5.5A1.5 1.5 0 0 1 9.5 4h9A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H16" /></Svg>;
export const IconChat = (p: IconProps) => <Svg {...p}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z" /></Svg>;
export const IconTerminal = (p: IconProps) => <Svg {...p}><polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" /></Svg>;
export const IconBook = (p: IconProps) => <Svg {...p}><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z" /></Svg>;
export const IconPuzzle = (p: IconProps) => <Svg {...p}><path d="M19.4 12.6a2.5 2.5 0 0 1 0 4.8V20a1 1 0 0 1-1 1h-3.6a2.5 2.5 0 0 0-4.8 0H6a1 1 0 0 1-1-1v-3.6a2.5 2.5 0 0 1 0-4.8V8a1 1 0 0 1 1-1h3.6a2.5 2.5 0 0 1 4.8 0H18a1 1 0 0 1 1 1v4.6Z" /></Svg>;
export const IconPlug = (p: IconProps) => <Svg {...p}><path d="M12 22v-5" /><path d="M9 8V2" /><path d="M15 8V2" /><path d="M18 8v5a6 6 0 0 1-12 0V8Z" /></Svg>;
export const IconUsers = (p: IconProps) => <Svg {...p}><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></Svg>;
export const IconSettings = (p: IconProps) => <Svg {...p}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" /></Svg>;
export const IconSliders = (p: IconProps) => <Svg {...p}><line x1="4" y1="21" x2="4" y2="14" /><line x1="4" y1="10" x2="4" y2="3" /><line x1="12" y1="21" x2="12" y2="12" /><line x1="12" y1="8" x2="12" y2="3" /><line x1="20" y1="21" x2="20" y2="16" /><line x1="20" y1="12" x2="20" y2="3" /><line x1="1" y1="14" x2="7" y2="14" /><line x1="9" y1="8" x2="15" y2="8" /><line x1="17" y1="16" x2="23" y2="16" /></Svg>;
export const IconArchive = (p: IconProps) => <Svg {...p}><rect x="2" y="4" width="20" height="5" rx="1.5" /><path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9" /><path d="M10 13h4" /></Svg>;
export const IconGitBranch = (p: IconProps) => <Svg {...p}><line x1="6" y1="3" x2="6" y2="15" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M18 9a9 9 0 0 1-9 9" /></Svg>;
export const IconWrench = (p: IconProps) => <Svg {...p}><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z" /></Svg>;
export const IconMic = (p: IconProps) => <Svg {...p}><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" /><path d="M19 10v2a7 7 0 0 1-14 0v-2" /><line x1="12" y1="19" x2="12" y2="22" /></Svg>;
export const IconMicOff = (p: IconProps) => <Svg {...p}><line x1="2" y1="2" x2="22" y2="22" /><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" /><path d="M5 10v2a7 7 0 0 0 12 5" /><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" /><path d="M9 9v3a3 3 0 0 0 5.12 2.12" /><line x1="12" y1="19" x2="12" y2="22" /></Svg>;
export const IconZap = (p: IconProps) => <Svg {...p}><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" /></Svg>;
export const IconDatabase = (p: IconProps) => <Svg {...p}><ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14a9 3 0 0 0 18 0V5" /><path d="M3 12a9 3 0 0 0 18 0" /></Svg>;
export const IconDownload = (p: IconProps) => <Svg {...p}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 15 17 10" /><line x1="12" y1="15" x2="12" y2="3" /></Svg>;
export const IconKey = (p: IconProps) => <Svg {...p}><circle cx="7.5" cy="15.5" r="5.5" /><path d="m21 2-9.6 9.6" /><path d="m15.5 7.5 3 3L22 7l-3-3" /></Svg>;
export const IconInfo = (p: IconProps) => <Svg {...p}><circle cx="12" cy="12" r="9.5" /><line x1="12" y1="16" x2="12" y2="12" /><circle cx="12" cy="8" r=".75" fill="currentColor" stroke="none" /></Svg>;
export const IconFileCode = (p: IconProps) => <Svg {...p}><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2Z" /><path d="M14 2v6h6" /><path d="m10 13-2 2 2 2" /><path d="m14 17 2-2-2-2" /></Svg>;
export const IconSave = (p: IconProps) => <Svg {...p}><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z" /><polyline points="17 21 17 13 7 13 7 21" /><polyline points="7 3 7 8 15 8" /></Svg>;
export const IconLogOut = (p: IconProps) => <Svg {...p}><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" y1="12" x2="9" y2="12" /></Svg>;
export const IconChevronUp = (p: IconProps) => <Svg {...p}><path d="m18 15-6-6-6 6" /></Svg>;
export const IconQuote = (p: IconProps) => <Svg {...p}><path d="M10 11H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v6a4 4 0 0 1-4 4" /><path d="M20 11h-4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v6a4 4 0 0 1-4 4" /></Svg>;
export const IconBell = (p: IconProps) => <Svg {...p}><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /></Svg>;
export const IconCode = (p: IconProps) => <Svg {...p}><polyline points="16 18 22 12 16 6" /><polyline points="8 6 2 12 8 18" /></Svg>;
export const IconCalendar = (p: IconProps) => <Svg {...p}><rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></Svg>;
export const IconGripVertical = (p: IconProps) => <Svg {...p}><circle cx="9" cy="6" r="1.25" fill="currentColor" stroke="none" /><circle cx="15" cy="6" r="1.25" fill="currentColor" stroke="none" /><circle cx="9" cy="12" r="1.25" fill="currentColor" stroke="none" /><circle cx="15" cy="12" r="1.25" fill="currentColor" stroke="none" /><circle cx="9" cy="18" r="1.25" fill="currentColor" stroke="none" /><circle cx="15" cy="18" r="1.25" fill="currentColor" stroke="none" /></Svg>;
export const IconArrowUp = (p: IconProps) => <Svg {...p}><path d="M12 19V5M5 12l7-7 7 7" /></Svg>;
export const IconMonitor = (p: IconProps) => <Svg {...p}><rect x="2.5" y="4" width="19" height="13" rx="2.2" /><path d="M8 21h8M12 17v4" /></Svg>;
