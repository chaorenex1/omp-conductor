import type { AsyncJobSnapshot, ExtensionRows, ExtensionUiHost } from '@oh-my-pi/pi-coding-agent';
import { decodeInput } from '@oh-my-pi/pi-tui/driver/input/decoder';
import { padTo, truncate, wrap } from '@oh-my-pi/pi-tui/text/width';
import { detailHeading, listLines, listWindow, pair, previewLines, tabBar, type PanelTheme } from './panel-layout.ts';
import { clean, jobBelongsTo, safeText } from './text.ts';
import type { PanelLink, PanelPage, PanelRow, Tone } from './types.ts';

const heartbeatMs = 1000;
const filterLimit = 120;
const graphemes = new Intl.Segmenter();
type Observe = (refresh: (now: number, nativeOnly?: boolean) => void) => () => void;
type Jobs = () => AsyncJobSnapshot | null;

interface Navigation {
  query: string;
  index: number;
  selected?: string;
  top: number;
  detailTop: number;
  focus: 'list' | 'detail';
}

function elapsed(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
    : minutes ? `${minutes} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}

function layout(width: number, height: number, filterMode: boolean) {
  const split = width >= 90;
  const left = split ? Math.max(29, Math.floor(width * 0.31)) - 2 : width;
  const right = split ? width - left - 6 : width;
  const extraHelp = !filterMode && width < 80 && height >= 11;
  const liveFooter = height >= 10;
  const rule = height >= 16;
  const chrome = (height >= 7 ? 4 : 3) + Number(extraHelp) + Number(liveFooter) + Number(rule);
  return { split, left, right, extraHelp, liveFooter, rule, viewport: Math.max(0, height - chrome) };
}

type Snapshot = {
  data: (tab: number) => PanelPage;
  members: string[];
  goal: string;
  revision?: number;
  state: { text: string; tone: Tone };
};
type PanelSource = {
  tabs: readonly string[];
  drillDown?: boolean;
  backLabel?: string;
  switchTeam?(): void;
  sample(nativeOnly?: boolean): Snapshot | undefined;
};

export function createPanelRenderer(
  source: PanelSource,
  host: Pick<ExtensionUiHost, 'size' | 'requestRender'>,
  getTheme: () => PanelTheme,
  done: () => void,
  jobs: Jobs,
  observe: Observe,
  lifetime?: AbortSignal,
): ExtensionRows {
  let snapshot: Snapshot;
  const { tabs, drillDown, backLabel } = source;
  const closeKey = backLabel ? `Esc ${backLabel}` : 'Esc 关闭';
  const trail: { tab: number; nav: Navigation }[] = [];
  let picker: { links: PanelLink[]; index: number } | undefined;
  let readFailed = false;
  let disposed = false;
  let tab = 0;
  let filterMode = false;
  let listCache: { page: PanelPage; query: string; includeOriginal: boolean; rows: PanelRow[]; unavailable: boolean } | undefined;
  let reportSearch: { tab: number; query: string; matches: Map<string, boolean | null> } | undefined;
  let wrappedCache: { row: PanelRow; width: number; theme: PanelTheme; focused: boolean; lines: string[] } | undefined;
  let reportCache: { fields: string[]; width: number; lines: string[] } | undefined;
  const linkKeys = new Map<number, Set<string>>();
  const pages: Navigation[] = tabs.map(() => ({ query: '', index: 0, top: 0, detailTop: 0, focus: 'list' }));

  function activity(now: number): string {
    const { members } = snapshot;
    if (!members.length) return '';
    const observed = jobs();
    if (!observed) return '无法核实本会话作业';
    let count = 0;
    let start = now;
    for (const job of observed.running) {
      if (!members.some(member => jobBelongsTo(job, member))) continue;
      count++;
      if (job.startTime < start) start = job.startTime;
    }
    return count ? `本会话活跃作业 ${count} / 最长 ${elapsed(Math.floor((now - start) / 1000))}` : '本会话未观测到成员运行';
  }

  let active = '';
  let nextHeartbeat = 0;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  function updateActivity(now: number) {
    if (now < nextHeartbeat) return false;
    nextHeartbeat = now + heartbeatMs;
    if (snapshot.members.length && !heartbeat) {
      heartbeat = setInterval(() => {
        if (!disposed && updateActivity(Date.now())) host.requestRender();
      }, heartbeatMs);
      heartbeat.unref();
    } else if (!snapshot.members.length && heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    const label = activity(now);
    if (active === label) return false;
    active = label;
    return true;
  }

  // Subscribe before sampling; synchronous callbacks run before the initial snapshot.
  const unsubscribe = observe((now, nativeOnly) => {
    if (disposed || !snapshot) return;
    let changed = false;
    try {
      const next = source.sample(nativeOnly);
      if (next) {
        snapshot = next;
        linkKeys.clear();
        if (picker) {
          const selected = picker.links[picker.index];
          const related = availableLinks();
          const index = related.findIndex(link => link.tab === selected.tab && link.key === selected.key);
          picker = index < 0 ? undefined : { links: related, index };
        }
        nextHeartbeat = 0;
        changed = true;
      }
      if (readFailed) { readFailed = false; changed = true; }
    } catch {
      if (!readFailed) { readFailed = true; changed = true; }
    }
    if (updateActivity(now) || changed) host.requestRender();
  });
  try {
    snapshot = source.sample()!;
    updateActivity(Date.now());
  } catch (error) {
    unsubscribe();
    throw error;
  }
  if (lifetime?.aborted) dispose();
  else lifetime?.addEventListener('abort', dispose, { once: true });

  function list(): PanelRow[] {
    const page = snapshot.data(tab);
    const nav = pages[tab];
    const query = nav.query.trim().toLowerCase();
    const includeOriginal = !!query && !filterMode;
    if (listCache?.page === page && listCache.query === query && listCache.includeOriginal === includeOriginal) return listCache.rows;
    const prior = reportSearch?.tab === tab && reportSearch.query === query ? reportSearch.matches : undefined;
    let matches: Map<string, boolean | null> | undefined;
    let unavailable = false;
    const matchesText = (text?: string) => !!text && clean(text).toLowerCase().includes(query);
    const rows = query ? page.rows.filter(row => {
      if (matchesText(row.title) || matchesText(row.subtitle) || matchesText(row.group) || matchesText(row.ref) ||
        matchesText(row.status) || row.preview?.().some(line => matchesText(line.text) || matchesText(line.meta)) ||
        row.detail().some(matchesText)) return true;
      if (!includeOriginal || !row.searchDetail) return false;
      const { version, matches: find } = row.searchDetail;
      const cached = prior?.get(version);
      const found = cached === undefined ? find(query) : cached;
      (matches ??= new Map()).set(version, found);
      if (found === null) unavailable = true;
      return found === true;
    }) : page.rows;
    // Retain only the current query's outcomes for visible immutable references, not report bodies.
    if (includeOriginal || !query) reportSearch = matches && { tab, query, matches };
    listCache = { page, query, includeOriginal, rows, unavailable };
    const index = nav.selected === undefined ? rows.findIndex(row => row.preferred) : rows.findIndex(row => row.key === nav.selected);
    nav.index = index === -1 ? Math.max(0, Math.min(nav.index, rows.length - 1)) : index;
    if (rows[nav.index]?.key !== nav.selected) nav.detailTop = 0;
    nav.selected = rows[nav.index]?.key;
    return rows;
  }

  function availableLinks() {
    return list()[pages[tab].index]?.links?.().filter(link => {
      let keys = linkKeys.get(link.tab);
      if (!keys) {
        keys = new Set(snapshot.data(link.tab).rows.map(row => row.key));
        linkKeys.set(link.tab, keys);
      }
      return keys.has(link.key);
    }) ?? [];
  }

  function details(row: PanelRow, width: number, focused: boolean, theme: PanelTheme): string[] {
    if (wrappedCache?.row === row && wrappedCache.width === width && wrappedCache.theme === theme &&
      wrappedCache.focused === focused) return wrappedCache.lines;
    const lines = row.preview ? previewLines(theme, row.preview(), width) : [];
    if (row.preview || row.expandedDetail) {
      const icon = theme.symbols.symbol(focused ? 'nav.collapse' : 'nav.expand');
      const label = tab === 0 && drillDown ? '执行与交件详情' : '关联记录';
      if (lines.length) lines.push('');
      lines.push(theme.style(focused ? 'accent strong' : 'muted', `${icon} ${focused ? '收起' : '展开'}${label}`));
    }
    if (focused || !row.preview) {
      const full = focused && row.expandedDetail;
      const fields = (full || row.detail)();
      // Preserve wrapped originals across board updates, not colors or symbols.
      const prior = full && reportCache?.width === width ? reportCache : undefined;
      const text = prior && prior.fields.length === fields.length && fields.every((field, i) => field === prior.fields[i])
        ? prior.lines : fields.flatMap(field => safeText(field).split('\n').flatMap(line => wrap(line, Math.max(2, width))));
      if (full) reportCache = { fields, width, lines: text };
      for (const line of text) {
        const colon = line.indexOf('：');
        lines.push(colon > 0 && colon <= 12 ? theme.style('muted', line.slice(0, colon + 1)) + line.slice(colon + 1) : line);
      }
    }
    wrappedCache = { row, width, theme, focused, lines };
    return lines;
  }

  function render(width: number): string[] {
    const height = host.size().rows;
    if (height <= 0 || width <= 0) return [];
    const theme = getTheme();
    const { symbols } = theme;
    const style = (tokens: string, value: string) => theme.style(tokens, value);
    const nav = pages[tab];
    const rows = list();
    const selected = rows[nav.index];
    const { state, revision } = snapshot;
    const status = (revision ? style('muted', `目标 r${revision}   `) : '') + style(state.tone, clean(state.text));
    const heading = pair(style('strong accent', '/team') + '  ' + clean(snapshot.goal), status, width);
    if (height < 4) return [heading, style('muted', truncate(closeKey, width))].slice(0, height);

    if (picker) {
      const count = height - 3;
      const start = Math.min(Math.floor(picker.index / count) * count, Math.max(0, picker.links.length - count));
      return [heading, style('accent', truncate('关联项', width)),
        ...picker.links.slice(start, start + count).map((link, i) => {
          const on = start + i === picker!.index;
          const cursor = on ? symbols.symbol('nav.cursor') : '';
          return style(on ? 'selectedBg strong accent' : 'text', truncate(`${cursor} ${clean(link.label)}`, width, '…', on));
        }),
        style('muted', truncate('↑↓ 选择  Enter 打开  Esc 返回', width))];
    }

    const { split, left, right, extraHelp, liveFooter, rule, viewport } = layout(width, height, filterMode);
    const header = [heading];
    if (height >= 7) {
      const bar = tabBar(theme, tabs, tab, width);
      header.push(source.switchTeam && split ? pair(bar, style('muted', 'T 切换团队'), width) : bar);
    }
    if (rule) header.push(style('dim', truncate(symbols.box.horizontal.repeat(width), width)));
    const focused = nav.focus === 'detail' && !!selected;
    const full = selected && (split || focused) ? details(selected, right, focused, theme) : [];
    nav.detailTop = focused ? Math.min(nav.detailTop, Math.max(0, full.length - viewport)) : 0;
    const filter = filterMode ? `筛选：${nav.query}▏` : nav.query ? `筛选：${nav.query} / ${rows.length} 条` : `筛选${tabs[tab]}`;
    const listTitle = style(filterMode ? 'accent strong' : 'muted',
      pair(`${symbols.icon('icon.search')} ${filter}`, nav.query || filterMode ? '' : '/', left));
    const detailTitle = selected ? detailHeading(theme, selected, right) : '';
    const divider = split ? style('dim', ` ${symbols.box.vertical}   `) : '';
    const columns = (item: string, content: string) => split
      ? ' ' + padTo(item, left) + divider + content : focused ? content : item;
    header.push(columns(listTitle, detailTitle));

    const empty = nav.query ? '没有匹配项。按 / 编辑，Ctrl+U 清空。' : snapshot.data(tab).empty;
    let visible: string[] = [];
    if (split || !focused) {
      const window = listWindow(rows, nav.index, nav.top, viewport);
      nav.top = window.top;
      visible = listLines(theme, rows, nav.index, window, left, viewport, empty);
    }
    for (let i = 0; i < viewport; i++) {
      const item = visible[i] ?? '';
      const content = truncate(full[nav.detailTop + i] ?? '', right);
      header.push(columns(item, content));
    }
    if (liveFooter) {
      const warning = readFailed ? '暂时读不到最新状态，保留上次快照' : listCache?.unavailable ? '部分原文不可读' : '';
      const position = focused && full.length > viewport
        ? `详情 ${nav.detailTop + 1}–${nav.detailTop + viewport} / ${full.length}` : '';
      const hint = source.switchTeam && !split ? 'T 切换团队' : '';
      header.push(style(warning ? 'warning' : 'muted', pair(warning || active, [position, hint, '只读'].filter(Boolean).join('   '), width)));
    }
    const escape = focused || trail.length ? 'Esc 返回' : nav.query ? 'Esc 清除筛选' : closeKey;
    const help = focused ? '↑↓ 滚动  Enter 收起详情' : selected?.open ? '↑↓ 选择  Enter 打开  Tab 详情' : '↑↓ 选择  Enter 展开详情';
    const views = tabs.length > 1 ? '←→ 切换视图  ' : '';
    const more = `/ 筛选${drillDown ? '  L 关联项' : ''}`;
    const keys = filterMode ? 'Esc 取消  Enter 搜索原文  Ctrl+U 清空'
      : width < 80 ? `${escape}  ${help}` : `${views}${help}  ${more}  ${escape}`;
    header.push(style('muted', truncate(keys, width)));
    if (extraHelp) header.push(style('muted', truncate(views + more, width)));
    return header;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clearInterval(heartbeat);
    lifetime?.removeEventListener('abort', dispose);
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
        if (id === 'escape') {
          if (filterMode) { filterMode = false; nav.query = ''; }
          else if (picker) picker = undefined;
          else if (trail.length) {
            const from = trail.pop()!;
            tab = from.tab;
            pages[tab] = from.nav;
            listCache = undefined;
          } else if (nav.focus === 'detail') nav.focus = 'list';
          else if (nav.query) nav.query = '';
          else { dispose(); done(); return; }
          continue;
        }
        if (filterMode) {
          if (id === 'enter' || id === 'tab') filterMode = false;
          else if (id === 'ctrl+u') nav.query = '';
          else if (id === 'backspace' && nav.query) {
            nav.query = nav.query.slice(0, graphemes.segment(nav.query).containing(nav.query.length - 1)!.index);
          } else if (text) appendFilter(nav, text);
          continue;
        }
        if (picker) {
          if (id === 'backspace' || id === 'l') picker = undefined;
          else if (id === 'up') picker.index = Math.max(0, picker.index - 1);
          else if (id === 'down') picker.index = Math.min(picker.links.length - 1, picker.index + 1);
          else if (id === 'home') picker.index = 0;
          else if (id === 'end') picker.index = picker.links.length - 1;
          else if (id === 'enter') {
            const target = picker.links[picker.index];
            trail.push({ tab, nav: { ...nav } });
            tab = target.tab;
            pages[tab] = { query: '', index: 0, selected: target.key, top: 0, detailTop: 0, focus: 'detail' };
            listCache = undefined;
            picker = undefined;
          }
          continue;
        }
        if ((id === 't' || id === 'shift+t' || id === 'T') && source.switchTeam) {
          dispose();
          source.switchTeam();
          return;
        }
        if (drillDown && id === 'backspace') {
          const from = trail.pop();
          if (from) { tab = from.tab; pages[tab] = from.nav; listCache = undefined; }
          continue;
        }
        const direct = /^[1-9]$/.test(id) && Number(id) <= tabs.length;
        if (direct || id === 'left' || id === 'right') {
          tab = direct ? Number(id) - 1 : (tab + (id === 'left' ? -1 : 1) + tabs.length) % tabs.length;
          pages[tab].focus = 'list';
          pages[tab].detailTop = 0;
          trail.length = 0;
          continue;
        }
        if (id === '/' || id === 'f') { filterMode = true; nav.focus = 'list'; wrappedCache = undefined; continue; }
        const rows = list();
        if (drillDown && id === 'l') {
          const links = availableLinks();
          if (links.length) picker = { links, index: 0 };
          continue;
        }
        if (id === 'enter' && nav.focus === 'list') {
          const open = rows[nav.index]?.open;
          if (open) { dispose(); open(); return; }
        }
        if ((id === 'tab' || id === 'shift+tab' || id === 'enter') && rows.length) {
          nav.focus = nav.focus === 'list' ? 'detail' : 'list';
          nav.detailTop = 0;
          continue;
        }
        if (!['down', 'up', 'pageDown', 'pageUp', 'home', 'end'].includes(id)) continue;
        const { columns, rows: height } = host.size();
        const { right, viewport } = layout(columns, height, filterMode);
        const step = id === 'down' ? 1 : id === 'up' ? -1 : id === 'pageDown' ? viewport : -viewport;
        if (nav.focus === 'detail' && rows[nav.index]) {
          const limit = Math.max(0, details(rows[nav.index], right, true, getTheme()).length - viewport);
          nav.detailTop = id === 'home' ? 0 : id === 'end' ? limit : Math.max(0, Math.min(limit, nav.detailTop + step));
        } else if (rows.length) {
          const index = id === 'home' ? 0 : id === 'end' ? rows.length - 1
            : id === 'up' || id === 'down' ? (nav.index + step + rows.length) % rows.length
            : Math.max(0, Math.min(rows.length - 1, nav.index + step));
          if (index !== nav.index) { nav.index = index; nav.selected = rows[index].key; nav.detailTop = 0; }
        }
      }
      // OMP repaints the rows component after handling each input event.
    },
    dispose,
  };
}
