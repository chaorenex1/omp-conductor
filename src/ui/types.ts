export type Tone = 'accent' | 'muted' | 'warning' | 'success' | 'error';
export interface PanelLink { tab: number; key: string; label: string }
export interface PanelRow {
  key: string;
  title: string;
  subtitle?: string;
  tone?: Tone;
  detail: () => string[];
  links?: () => PanelLink[];
}
export interface PanelPage { rows: PanelRow[]; empty: string }
