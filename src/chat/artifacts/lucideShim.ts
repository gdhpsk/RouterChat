// Lightweight offline `lucide-react` icon shim for sandboxed React artifacts.
// Dynamically imported only inside reactDocument() so it never enters the main entry bundle.

export type SvgNodeSpec = readonly [tag: string, attrs: Record<string, string | number>];

export const LUCIDE_ICONS: Record<string, readonly SvgNodeSpec[]> = {
  Check: [["path", { d: "M20 6 9 17l-5-5" }]],
  X: [
    ["path", { d: "M18 6 6 18" }],
    ["path", { d: "m6 6 12 12" }],
  ],
  Plus: [
    ["path", { d: "M5 12h14" }],
    ["path", { d: "M12 5v14" }],
  ],
  Minus: [["path", { d: "M5 12h14" }]],
  Search: [
    ["circle", { cx: 11, cy: 11, r: 8 }],
    ["path", { d: "m21 21-4.3-4.3" }],
  ],
  Settings: [
    [
      "path",
      {
        d: "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z",
      },
    ],
    ["circle", { cx: 12, cy: 12, r: 3 }],
  ],
  Copy: [
    ["rect", { width: 14, height: 14, x: 8, y: 8, rx: 2, ry: 2 }],
    ["path", { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" }],
  ],
  Trash: [
    ["path", { d: "M3 6h18" }],
    ["path", { d: "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" }],
    ["path", { d: "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" }],
  ],
  Trash2: [
    ["path", { d: "M3 6h18" }],
    ["path", { d: "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" }],
    ["path", { d: "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" }],
    ["line", { x1: 10, x2: 10, y1: 11, y2: 17 }],
    ["line", { x1: 14, x2: 14, y1: 11, y2: 17 }],
  ],
  Edit: [
    ["path", { d: "M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" }],
    ["path", { d: "M18.375 2.625a2.121 2.121 0 1 1 3 3L12 15l-4 1 1-4Z" }],
  ],
  Edit2: [["path", { d: "M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" }]],
  Edit3: [
    ["path", { d: "M12 20h9" }],
    ["path", { d: "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" }],
  ],
  Pencil: [
    ["path", { d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" }],
    ["path", { d: "m15 5 4 4" }],
  ],
  Save: [
    ["path", { d: "M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" }],
    ["polyline", { points: "17 21 17 13 7 13 7 21" }],
    ["polyline", { points: "7 3 7 8 15 8" }],
  ],
  Download: [
    ["path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }],
    ["polyline", { points: "7 10 12 15 17 10" }],
    ["line", { x1: 12, x2: 12, y1: 15, y2: 3 }],
  ],
  Upload: [
    ["path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }],
    ["polyline", { points: "17 8 12 3 7 8" }],
    ["line", { x1: 12, x2: 12, y1: 3, y2: 15 }],
  ],
  Play: [["polygon", { points: "6 3 20 12 6 21 6 3" }]],
  Pause: [
    ["rect", { x: 14, y: 4, width: 4, height: 16, rx: 1 }],
    ["rect", { x: 6, y: 4, width: 4, height: 16, rx: 1 }],
  ],
  Square: [["rect", { width: 18, height: 18, x: 3, y: 3, rx: 2 }]],
  RefreshCw: [
    ["path", { d: "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" }],
    ["path", { d: "M21 3v5h-5" }],
    ["path", { d: "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" }],
    ["path", { d: "M8 16H3v5" }],
  ],
  RotateCcw: [
    ["path", { d: "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" }],
    ["path", { d: "M3 3v5h5" }],
  ],
  ChevronDown: [["path", { d: "m6 9 6 6 6-6" }]],
  ChevronUp: [["path", { d: "m18 15-6-6-6 6" }]],
  ChevronLeft: [["path", { d: "m15 18-6-6 6-6" }]],
  ChevronRight: [["path", { d: "m9 18 6-6-6-6" }]],
  ChevronsUpDown: [
    ["path", { d: "m7 15 5 5 5-5" }],
    ["path", { d: "m7 9 5-5 5 5" }],
  ],
  ArrowRight: [
    ["path", { d: "M5 12h14" }],
    ["path", { d: "m12 5 7 7-7 7" }],
  ],
  ArrowLeft: [
    ["path", { d: "m12 19-7-7 7-7" }],
    ["path", { d: "M19 12H5" }],
  ],
  ArrowUp: [
    ["path", { d: "m5 12 7-7 7 7" }],
    ["path", { d: "M12 19V5" }],
  ],
  ArrowDown: [
    ["path", { d: "M12 5v14" }],
    ["path", { d: "m19 12-7 7-7-7" }],
  ],
  ArrowUpRight: [
    ["path", { d: "M7 7h10v10" }],
    ["path", { d: "M7 17 17 7" }],
  ],
  Sparkles: [
    ["path", { d: "m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" }],
    ["path", { d: "M5 3v4" }],
    ["path", { d: "M19 17v4" }],
    ["path", { d: "M3 5h4" }],
    ["path", { d: "M17 19h4" }],
  ],
  Star: [["polygon", { points: "12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" }]],
  Heart: [["path", { d: "M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" }]],
  Bell: [
    ["path", { d: "M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" }],
    ["path", { d: "M10.3 21a1.94 1.94 0 0 0 3.4 0" }],
  ],
  Calendar: [
    ["path", { d: "M8 2v4" }],
    ["path", { d: "M16 2v4" }],
    ["rect", { width: 18, height: 18, x: 3, y: 4, rx: 2 }],
    ["path", { d: "M3 10h18" }],
  ],
  Clock: [
    ["circle", { cx: 12, cy: 12, r: 10 }],
    ["polyline", { points: "12 6 12 12 16 14" }],
  ],
  User: [
    ["path", { d: "M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" }],
    ["circle", { cx: 12, cy: 7, r: 4 }],
  ],
  Users: [
    ["path", { d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" }],
    ["circle", { cx: 9, cy: 7, r: 4 }],
    ["path", { d: "M22 21v-2a4 4 0 0 0-3-3.87" }],
    ["path", { d: "M16 3.13a4 4 0 0 1 0 7.75" }],
  ],
  Mail: [
    ["rect", { width: 20, height: 16, x: 2, y: 4, rx: 2 }],
    ["path", { d: "m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" }],
  ],
  MessageSquare: [["path", { d: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" }]],
  Send: [
    ["path", { d: "m22 2-7 20-4-9-9-4Z" }],
    ["path", { d: "M22 2 11 13" }],
  ],
  File: [
    ["path", { d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" }],
    ["path", { d: "M14 2v4a2 2 0 0 0 2 2h4" }],
  ],
  FileText: [
    ["path", { d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" }],
    ["path", { d: "M14 2v4a2 2 0 0 0 2 2h4" }],
    ["path", { d: "M10 9H8" }],
    ["path", { d: "M16 13H8" }],
    ["path", { d: "M16 17H8" }],
  ],
  Folder: [["path", { d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" }]],
  Code: [
    ["polyline", { points: "16 18 22 12 16 6" }],
    ["polyline", { points: "8 6 2 12 8 18" }],
  ],
  Terminal: [
    ["polyline", { points: "4 17 10 11 4 5" }],
    ["line", { x1: 12, x2: 20, y1: 19, y2: 19 }],
  ],
  Sun: [
    ["circle", { cx: 12, cy: 12, r: 4 }],
    ["path", { d: "M12 2v2" }],
    ["path", { d: "M12 20v2" }],
    ["path", { d: "m4.93 4.93 1.41 1.41" }],
    ["path", { d: "m17.66 17.66 1.41 1.41" }],
    ["path", { d: "M2 12h2" }],
    ["path", { d: "M20 12h2" }],
    ["path", { d: "m6.34 17.66-1.41 1.41" }],
    ["path", { d: "m19.07 4.93-1.41 1.41" }],
  ],
  Moon: [["path", { d: "M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" }]],
  Eye: [
    ["path", { d: "M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" }],
    ["circle", { cx: 12, cy: 12, r: 3 }],
  ],
  EyeOff: [
    ["path", { d: "M9.88 9.88a3 3 0 1 0 4.24 4.24" }],
    ["path", { d: "M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" }],
    ["path", { d: "M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" }],
    ["line", { x1: 2, x2: 22, y1: 2, y2: 22 }],
  ],
  Lock: [
    ["rect", { width: 18, height: 11, x: 3, y: 11, rx: 2, ry: 2 }],
    ["path", { d: "M7 11V7a5 5 0 0 1 10 0v4" }],
  ],
  Unlock: [
    ["rect", { width: 18, height: 11, x: 3, y: 11, rx: 2, ry: 2 }],
    ["path", { d: "M7 11V7a5 5 0 0 1 9.9-1" }],
  ],
  Info: [
    ["circle", { cx: 12, cy: 12, r: 10 }],
    ["path", { d: "M12 16v-4" }],
    ["path", { d: "M12 8h.01" }],
  ],
  AlertCircle: [
    ["circle", { cx: 12, cy: 12, r: 10 }],
    ["line", { x1: 12, x2: 12, y1: 8, y2: 12 }],
    ["line", { x1: 12, x2: 12.01, y1: 16, y2: 16 }],
  ],
  AlertTriangle: [
    ["path", { d: "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" }],
    ["path", { d: "M12 9v4" }],
    ["path", { d: "M12 17h.01" }],
  ],
  CheckCircle: [
    ["path", { d: "M22 11.08V12a10 10 0 1 1-5.93-9.14" }],
    ["polyline", { points: "22 4 12 14.01 9 11.01" }],
  ],
  CheckCircle2: [
    ["circle", { cx: 12, cy: 12, r: 10 }],
    ["path", { d: "m9 12 2 2 4-4" }],
  ],
  XCircle: [
    ["circle", { cx: 12, cy: 12, r: 10 }],
    ["path", { d: "m15 9-6 6" }],
    ["path", { d: "m9 9 6 6" }],
  ],
  ExternalLink: [
    ["path", { d: "M15 3h6v6" }],
    ["path", { d: "M10 14 21 3" }],
    ["path", { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" }],
  ],
  Link: [
    ["path", { d: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" }],
    ["path", { d: "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" }],
  ],
  Filter: [["polygon", { points: "22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" }]],
  Sliders: [
    ["line", { x1: 4, x2: 4, y1: 21, y2: 14 }],
    ["line", { x1: 4, x2: 4, y1: 10, y2: 3 }],
    ["line", { x1: 12, x2: 12, y1: 21, y2: 12 }],
    ["line", { x1: 12, x2: 12, y1: 8, y2: 3 }],
    ["line", { x1: 20, x2: 20, y1: 21, y2: 16 }],
    ["line", { x1: 20, x2: 20, y1: 12, y2: 3 }],
    ["line", { x1: 2, x2: 6, y1: 14, y2: 14 }],
    ["line", { x1: 10, x2: 14, y1: 8, y2: 8 }],
    ["line", { x1: 18, x2: 22, y1: 16, y2: 16 }],
  ],
  BarChart: [
    ["line", { x1: 12, x2: 12, y1: 20, y2: 10 }],
    ["line", { x1: 18, x2: 18, y1: 20, y2: 4 }],
    ["line", { x1: 6, x2: 6, y1: 20, y2: 16 }],
  ],
  BarChart2: [
    ["line", { x1: 18, x2: 18, y1: 20, y2: 10 }],
    ["line", { x1: 12, x2: 12, y1: 20, y2: 4 }],
    ["line", { x1: 6, x2: 6, y1: 20, y2: 14 }],
  ],
  LineChart: [
    ["path", { d: "M3 3v18h18" }],
    ["path", { d: "m19 9-5 5-4-4-3 3" }],
  ],
  PieChart: [
    ["path", { d: "M21.21 15.89A10 10 0 1 1 8 2.83" }],
    ["path", { d: "M22 12A10 10 0 0 0 12 2v10z" }],
  ],
  TrendingUp: [
    ["polyline", { points: "22 7 13.5 15.5 8.5 10.5 2 17" }],
    ["polyline", { points: "16 7 22 7 22 13" }],
  ],
  TrendingDown: [
    ["polyline", { points: "22 17 13.5 8.5 8.5 13.5 2 7" }],
    ["polyline", { points: "16 17 22 17 22 11" }],
  ],
  Zap: [["polygon", { points: "13 2 3 14 12 14 11 22 21 10 12 10 13 2" }]],
  Home: [
    ["path", { d: "m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" }],
    ["polyline", { points: "9 22 9 12 15 12 15 22" }],
  ],
  Menu: [
    ["line", { x1: 4, x2: 20, y1: 12, y2: 12 }],
    ["line", { x1: 4, x2: 20, y1: 6, y2: 6 }],
    ["line", { x1: 4, x2: 20, y1: 18, y2: 18 }],
  ],
  MoreHorizontal: [
    ["circle", { cx: 12, cy: 12, r: 1 }],
    ["circle", { cx: 19, cy: 12, r: 1 }],
    ["circle", { cx: 5, cy: 12, r: 1 }],
  ],
  MoreVertical: [
    ["circle", { cx: 12, cy: 12, r: 1 }],
    ["circle", { cx: 12, cy: 5, r: 1 }],
    ["circle", { cx: 12, cy: 19, r: 1 }],
  ],
  Globe: [
    ["circle", { cx: 12, cy: 12, r: 10 }],
    ["path", { d: "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" }],
    ["path", { d: "M2 12h20" }],
  ],
  Loader2: [["path", { d: "M21 12a9 9 0 1 1-6.219-8.56" }]],
  Circle: [["circle", { cx: 12, cy: 12, r: 10 }]],
  HelpCircle: [
    ["circle", { cx: 12, cy: 12, r: 10 }],
    ["path", { d: "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" }],
    ["path", { d: "M12 17h.01" }],
  ],
  Share2: [
    ["circle", { cx: 18, cy: 5, r: 3 }],
    ["circle", { cx: 6, cy: 12, r: 3 }],
    ["circle", { cx: 18, cy: 19, r: 3 }],
    ["line", { x1: 8.59, x2: 15.42, y1: 13.51, y2: 17.49 }],
    ["line", { x1: 15.41, x2: 8.59, y1: 6.51, y2: 10.49 }],
  ],
  Bookmark: [["path", { d: "m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" }]],
  Layers: [
    ["polygon", { points: "12 2 2 7 12 12 22 7 12 2" }],
    ["polyline", { points: "2 17 12 22 22 17" }],
    ["polyline", { points: "2 12 12 17 22 12" }],
  ],
  Shield: [["path", { d: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" }]],
  Database: [
    ["ellipse", { cx: 12, cy: 5, rx: 9, ry: 3 }],
    ["path", { d: "M3 5V19A9 3 0 0 0 21 19V5" }],
    ["path", { d: "M3 12A9 3 0 0 0 21 12" }],
  ],
  Activity: [["path", { d: "M22 12h-4l-3 9L9 3l-3 9H2" }]],
};

/**
 * Returns a JS expression string that evaluates (given global `React`) to the
 * `lucide-react` Proxy module, supporting all bundled icons plus a clean fallback SVG
 * for any unknown icon name.
 */
export function lucideModuleExpression(): string {
  const iconsJson = JSON.stringify(LUCIDE_ICONS);
  return `(function(React){
  var ICONS=${iconsJson};
  var FALLBACK=[["circle",{cx:12,cy:12,r:9}],["circle",{cx:12,cy:12,r:1}]];
  var cache=Object.create(null);
  function makeIcon(name){
    if(cache[name])return cache[name];
    var spec=ICONS[name];
    if(!spec&&name.length>4&&name.slice(-4)==="Icon")spec=ICONS[name.slice(0,-4)];
    var nodes=spec||FALLBACK;
    var Comp=React.forwardRef(function(props,ref){
      props=props||{};
      var size=props.size!=null?props.size:24;
      var color=props.color!=null?props.color:"currentColor";
      var sw=props.strokeWidth!=null?props.strokeWidth:2;
      if(props.absoluteStrokeWidth)sw=(Number(sw)*24)/Number(size);
      var svgProps={
        ref:ref,
        xmlns:"http://www.w3.org/2000/svg",
        width:size,
        height:size,
        viewBox:"0 0 24 24",
        fill:"none",
        stroke:color,
        strokeWidth:sw,
        strokeLinecap:"round",
        strokeLinejoin:"round",
        "data-lucide":name
      };
      var keys=Object.keys(props);
      for(var i=0;i<keys.length;i++){
        var k=keys[i];
        if(k==="size"||k==="color"||k==="strokeWidth"||k==="absoluteStrokeWidth"||k==="children")continue;
        svgProps[k]=props[k];
      }
      var kids=[];
      for(var j=0;j<nodes.length;j++){
        var n=nodes[j];
        var a=Object.assign({key:j},n[1]);
        kids.push(React.createElement(n[0],a));
      }
      if(props.children)kids.push(props.children);
      return React.createElement("svg",svgProps,kids);
    });
    Comp.displayName=name;
    cache[name]=Comp;
    return Comp;
  }
  var target={__esModule:true};
  var proxy=new Proxy(target,{
    get:function(t,prop){
      if(prop==="__esModule")return true;
      if(prop==="default")return proxy;
      if(typeof prop!=="string"||prop==="then"||prop==="$$typeof")return undefined;
      return makeIcon(prop);
    }
  });
  return proxy;
})(React)`;
}
