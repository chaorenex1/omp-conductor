export type Tone = 'accent' | 'muted' | 'warning' | 'success' | 'error';
export interface PanelLink { tab: number; key: string; label: string }
export type PanelLine = {
  text: string;
  tone?: Tone;
  kind?: 'section' | 'file' | 'completed' | 'in_progress' | 'pending' | 'abandoned';
  meta?: string;
  progress?: { done: number; total: number };
};
export interface PanelRow {
  key: string;
  title: string;
  subtitle?: string;
  group?: string;
  status?: string;
  ref?: string;
  preview?: () => PanelLine[];
  preferred?: boolean;
  tone?: Tone;
  detail: () => string[];
  expandedDetail?: () => string[];
  searchDetail?: { version: string; matches: (query: string) => boolean | null };
  links?: () => PanelLink[];
  open?: () => void;
}
export interface PanelPage { rows: PanelRow[]; empty: string }
