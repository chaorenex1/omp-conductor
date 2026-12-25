import type { AsyncJobSnapshot, ExtensionCommandContext, ExtensionRows, ExtensionTheme, ExtensionUiHost } from '@oh-my-pi/pi-coding-agent';
import { decodeInput } from '@oh-my-pi/pi-tui/driver/input/decoder';
import { padTo, truncate, wrap } from '@oh-my-pi/pi-tui/text/width';
import { clean, jobBelongsTo, safeText } from './console-data.ts';
import type { Board, Store } from './model.ts';
import { boardStatus, createPanelData, panelTabs, type PanelPage, type PanelRow } from './panel-data.ts';

const pollMs = 180;
const heartbeatMs = 1000;
const filterLimit = 120;
const graphemes = new Intl.Segmenter();
type Observe = (refresh: (now: number) => void) => () => void;
type Jobs = () => AsyncJobSnapshot | null;

interface Navigation {
  query: string;
  index: number;
  selected?: string;
  top: number;
  detailTop: number;
  focus: 'list' | 'detail';
}

function poll(refresh: (now: number) => void): () => void {
  // One sample per window collapses bursts across local and other SQLite connections.
  const timer = setInterval(() => refresh(Date.now()), pollMs);
  return () => clearInterval(timer);
}

function elapsed(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
    : minutes ? `${minutes} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}

function layout(width: number, height: number, filterMode: boolean) {
  const split = width >= 90;
  const left = split ? Math.min(45, Math.floor(width * 0.38)) : width;
  const right = split ? width - left - 3 : width;
  const extraHelp = !filterMode && !split && height >= 9;
  const liveFooter = height >= 10;
  const chrome = (height >= 7 ? 5 : 3) + Number(extraHelp) + Number(liveFooter);
  return { split, left, right, extraHelp, liveFooter, viewport: Math.max(0, height - chrome) };
}

function activeMembers(board: Board): string[] {
  const members: string[] = [];
  if (board.closed) return members;
  if (board.coordinator && board.coordinator.state !== 'stopped') members.push(board.coordinator.member);
  for (const { lease } of board.native?.groups ?? []) if (lease && lease.state !== 'closed') members.push(lease.member);
  for (const ticket of board.tickets) if (ticket.active) members.push(ticket.active.member);
  return members;
}

export function createTeamPanel(
  store: Pick<Store, 'revision' | 'view'>,
  host: Pick<ExtensionUiHost, 'size' | 'requestRender'>,
  theme: Pick<ExtensionTheme, 'style'>,
  done: () => void,
  jobs: Jobs,
  observe: Observe = poll,
): ExtensionRows {
  let revision = store.revision();
  const initial = store.view();
  let data = createPanelData(initial);
  let members = activeMembers(initial);
  let goal = clean(initial.goal);
  let state = boardStatus(initial);
  let readFailed = false;
  let disposed = false;
  let tab = 0;
  let filterMode = false;
  let listCache: { page: PanelPage; query: string; rows: PanelRow[] } | undefined;
  let wrappedCache: { row: PanelRow; width: number; lines: string[] } | undefined;
  const pages: Navigation[] = panelTabs.map(() => ({ query: '', index: 0, top: 0, detailTop: 0, focus: 'list' }));

  function activity(now: number): string {
    if (!members.length) return '';
    const snapshot = jobs();
    if (!snapshot) return '无法核实本会话作业';
    let count = 0;
    let start = now;
    for (const job of snapshot.running) {
      if (!members.some(member => jobBelongsTo(job, member))) continue;
      count++;
      if (job.startTime < start) start = job.startTime;
    }
    return count ? `本会话活跃作业 ${count} / 最长 ${elapsed(Math.floor((now - start) / 1000))}` : '本会话未检测到团队活跃作业';
  }

  const openedAt = Date.now();
  let active = activity(openedAt);
  let nextHeartbeat = openedAt + heartbeatMs;
  const unsubscribe = observe(now => {
    if (disposed) return;
    let changed = false;
    try {
      const stamp = store.revision();
      if (stamp !== revision) {
        const board = store.view();
        revision = stamp;
        data = createPanelData(board);
        members = activeMembers(board);
        goal = clean(board.goal);
        state = boardStatus(board);
        nextHeartbeat = 0;
        changed = true;
      }
      if (readFailed) { readFailed = false; changed = true; }
    } catch {
      if (!readFailed) { readFailed = true; changed = true; }
    }
    if (now >= nextHeartbeat) {
      nextHeartbeat = now + heartbeatMs;
      const label = activity(now);
      if (active !== label) { active = label; changed = true; }
    }
    if (changed) host.requestRender();
  });

  function list(): PanelRow[] {
    const page = data(tab);
    const nav = pages[tab];
    const query = nav.query.trim().toLowerCase();
    if (listCache?.page === page && listCache.query === query) return listCache.rows;
    const rows = query ? page.rows.filter(row =>
      row.title.toLowerCase().includes(query) || row.subtitle?.toLowerCase().includes(query) ||
      row.detail().some(text => clean(text).toLowerCase().includes(query)),
    ) : page.rows;
    listCache = { page, query, rows };
    const index = nav.selected === undefined ? -1 : rows.findIndex(row => row.key === nav.selected);
    nav.index = index === -1 ? Math.max(0, Math.min(nav.index, rows.length - 1)) : index;
    if (rows[nav.index]?.key !== nav.selected) nav.detailTop = 0;
    nav.selected = rows[nav.index]?.key;
    return rows;
  }

  function details(row: PanelRow, width: number): string[] {
    if (wrappedCache?.row === row && wrappedCache.width === width) return wrappedCache.lines;
    const lines = [row.title, '', ...row.detail()].flatMap(field =>
      safeText(field).split('\n').flatMap(line => wrap(line, Math.max(2, width))),
    );
    wrappedCache = { row, width, lines };
    return lines;
  }

  function render(width: number): string[] {
    const height = host.size().rows;
    if (height <= 0 || width <= 0) return [];
    const nav = pages[tab];
    const rows = list();
    const selected = rows[nav.index];
    const style = (tokens: string, value: string) => theme.style(tokens, value);
    const heading = style('strong accent', truncate(`团队面板  /  ${panelTabs[tab]}`, width));
    if (height < 4) return [heading, style('muted', truncate('Esc 关闭', width))].slice(0, height);

    const header = [heading];
    if (height >= 7) {
      const labels = width >= 109 ? panelTabs : ['概览', '任务组', 'TODO', '工单', '版本', '验收', '消息', '决策', '汇报'];
      if (width >= 75) {
        header.push(labels.map((label, index) => style(index === tab ? 'strong accent underline' : 'muted', `${index + 1} ${label}`)).join('  '));
      } else {
        header.push(style('muted', truncate(`← → 切页  /  ${tab + 1} / ${panelTabs.length}  /  数字键直达`, width)));
      }
      header.push(style(state.tone, truncate(`${state.text}${goal ? `  |  ${goal}` : ''}`, width)));
    }
    const { split, left, right, extraHelp, liveFooter, viewport } = layout(width, height, filterMode);
    const help = filterMode ? 'Esc 关闭  Enter 确定  Ctrl+U 清空' : split
      ? 'Esc 关闭   / 筛选   ←→ / 1–9 切页   ↑↓ 选择/滚动   Tab / Enter 列表与详情'
      : 'Esc 关闭  / 筛选  1–9 切页';
    const footer = [style('muted', truncate(help, width))];
    if (extraHelp) {
      footer.push(style('muted', truncate('↑↓ 选择/滚动  Enter / Tab 详情', width)));
    }
    if (liveFooter) {
      footer.unshift(style(readFailed ? 'warning' : 'muted', truncate(
        `只读  /  ${readFailed ? '暂时读不到最新状态，保留上次快照' : active || '共享状态'}`, width,
      )));
    }

    nav.top = Math.min(Math.max(0, rows.length - viewport), Math.max(0, Math.min(nav.index, Math.max(nav.top, nav.index - viewport + 1))));
    const showDetail = selected && (split || nav.focus === 'detail');
    const full = showDetail ? details(selected, right) : [];
    if (showDetail) nav.detailTop = Math.min(nav.detailTop, Math.max(0, full.length - viewport));

    const listTitle = filterMode ? `筛选 › ${nav.query}▏` : nav.query ? `筛选：${nav.query} / ${rows.length} 条`
      : `${rows.length ? nav.index + 1 : 0} / ${rows.length} 项${nav.focus === 'list' ? '  ▸ 列表' : '  列表'}`;
    const detailTitle = nav.focus === 'detail' ? `▸ 详情${full.length ? `  ${nav.detailTop + 1}–${Math.min(full.length, nav.detailTop + viewport)} / ${full.length} 行` : ''}`
      : '详情  [Enter 展开]';
    const section = (text: string, cells: number, focused: boolean) => style(focused ? 'accent strong' : 'muted', padTo(text, cells));
    const divider = split ? style('muted', ' │ ') : '';
    const detailsVisible = nav.focus === 'detail' && !filterMode && selected;
    header.push(split ? section(listTitle, left, nav.focus === 'list' || filterMode) + divider + section(detailTitle, right, !!detailsVisible)
      : detailsVisible ? section(detailTitle, width, true) : section(listTitle, width, true));

    const empty = nav.query ? '没有匹配项。按 / 编辑，Ctrl+U 清空。' : data(tab).empty;
    for (let i = 0; i < viewport; i++) {
      const item = rows[nav.top + i];
      const isSelected = item !== undefined && item === selected;
      const listLine = item ? `${isSelected ? '› ' : '  '}${item.title}${item.subtitle ? `  ·  ${item.subtitle}` : ''}`
        : (!rows.length && i === 0 ? empty : '');
      const content = full[nav.detailTop + i] ?? (i === 0 && !selected ? '没有可查看的详情。' : '');
      if (split || !detailsVisible) {
        const tokens = isSelected ? 'accent strong selectedBg' : (item?.tone ?? (item ? undefined : 'muted'));
        const clipped = truncate(listLine, left);
        const text = split || isSelected ? padTo(clipped, left) : clipped;
        header.push(style(tokens ?? '', text) + divider + (split ? truncate(content, right) : ''));
      } else header.push(truncate(content, width));
    }
    header.push(...footer);
    return header;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    unsubscribe();
  }

  function appendFilter(nav: Navigation, value: string): void {
    nav.query = `${nav.query}${safeText(value).replace(/\n/g, ' ')}`.slice(0, filterLimit).toWellFormed();
  }

  return {
    render,
    handleInput(raw) {
      if (disposed) return;
      for (const event of decodeInput(raw, { kitty: true })) {
        const nav = pages[tab];
        if (event.type === 'paste') {
          if (filterMode) appendFilter(nav, event.paste.text);
          continue;
        }
        if (event.type !== 'key' || event.key.kind === 'release') continue;
        const { id, text } = event.key;
        if (id === 'escape') { dispose(); done(); return; }
        if (filterMode) {
          if (id === 'enter' || id === 'tab') filterMode = false;
          else if (id === 'ctrl+u') nav.query = '';
          else if (id === 'backspace' && nav.query) {
            nav.query = nav.query.slice(0, graphemes.segment(nav.query).containing(nav.query.length - 1)!.index);
          } else if (text) appendFilter(nav, text);
          continue;
        }
        if (/^[1-9]$/.test(id)) { tab = Number(id) - 1; continue; }
        if (id === 'left' || id === 'right') {
          tab = (tab + (id === 'left' ? -1 : 1) + panelTabs.length) % panelTabs.length;
          continue;
        }
        if (id === '/' || id === 'f') { filterMode = true; nav.focus = 'list'; continue; }
        const rows = list();
        if ((id === 'tab' || id === 'shift+tab' || id === 'enter') && rows.length) {
          nav.focus = nav.focus === 'list' ? 'detail' : 'list';
          continue;
        }
        if (!['down', 'up', 'pageDown', 'pageUp', 'home', 'end'].includes(id)) continue;
        const { columns, rows: height } = host.size();
        const { right, viewport } = layout(columns, height, filterMode);
        const step = id === 'down' ? 1 : id === 'up' ? -1 : id === 'pageDown' ? viewport : -viewport;
        if (nav.focus === 'detail' && rows[nav.index]) {
          const limit = Math.max(0, details(rows[nav.index], right).length - viewport);
          nav.detailTop = id === 'home' ? 0 : id === 'end' ? limit : Math.max(0, Math.min(limit, nav.detailTop + step));
        } else if (rows.length) {
          const index = id === 'home' ? 0 : id === 'end' ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, nav.index + step));
          if (index !== nav.index) { nav.index = index; nav.selected = rows[index].key; nav.detailTop = 0; }
        }
      }
      // OMP repaints the rows component after handling each input event.
    },
    dispose,
  };
}

export async function openTeamPanel(ctx: ExtensionCommandContext, store: Pick<Store, 'revision' | 'view'>): Promise<void> {
  await ctx.ui.custom<void>((ui, theme, _keybindings, done) =>
    createTeamPanel(store, ui, theme, () => done(), () => ctx.getAsyncJobSnapshot()),
  { overlay: true, fullscreen: true });
}
