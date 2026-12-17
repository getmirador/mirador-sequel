import type { ColumnInfo, ForeignKeyInfo, TableInfo } from "../sequel/model.ts";
import { tableKeyOf } from "./table-keys.ts";

export const CARD_W = 236;
export const HEADER_H = 34;
export const ROW_H = 22;
const MAX_SHOWN_COLUMNS = 14;
const CHANNEL_W = 96;
const CARD_GAP_Y = 40;
const CORRIDOR_H = 56;
const PAD = 32;
const LANE_GAP = 8;
const LANE_MARGIN = 10;
const TARGET_ASPECT = 1.6;
const ORDERING_SWEEPS = 4;
const COLUMN_OVERFILL = 1.15;
const CORNER_RADIUS = 6;
const ROW_NUDGE = ROW_H / 4;
const SAME_HEIGHT = LANE_GAP / 2;
const MIN_WIDTH = 540;
const MIN_HEIGHT = 360;

export interface Point {
  x: number;
  y: number;
}

export interface CardLayout {
  key: string;
  table: TableInfo;
  x: number;
  y: number;
  w: number;
  h: number;
  shownCols: ColumnInfo[];
  hiddenColCount: number;
}

export interface EdgeLayout {
  id: string;
  fromKey: string;
  toKey: string;
  label: string;
  points: Point[];
  path: string;
}

export interface ErLayout {
  cards: CardLayout[];
  edges: EdgeLayout[];
  width: number;
  height: number;
}

interface Node extends CardLayout {
  parents: Node[];
  children: Node[];
  rankParents: Node[];
  rank: number;
  band: number;
  column: number;
}

interface Link {
  id: string;
  from: Node;
  to: Node;
  column: string;
  refColumn: string;
}

interface Band {
  top: number;
  bottom: number;
  columns: Node[][];
}

interface Slot {
  lo: number;
  hi: number;
  isCorridor: boolean;
  uses: SlotUse[];
}

interface SlotUse {
  group: string;
  desired: number;
  y: number;
}

interface ChannelUse {
  channel: number;
  group: string;
  x: number;
}

interface Route {
  link: Link;
  start: Point;
  end: Point;
  channels: ChannelUse[];
  slots: SlotUse[];
}

const columnX = (column: number) => PAD + column * (CARD_W + CHANNEL_W);
const channelCenterX = (channel: number) => columnX(channel) - CHANNEL_W / 2;
const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const stackHeight = (nodes: Node[]) => sum(nodes.map((node) => node.h)) + CARD_GAP_Y * Math.max(0, nodes.length - 1);
const footprint = (node: Node) => (CARD_W + CHANNEL_W) * (node.h + CARD_GAP_Y);

function pushInto<K, V>(groups: Map<K, V[]>, key: K, value: V) {
  const group = groups.get(key);
  if (group) group.push(value);
  else groups.set(key, [value]);
}

function shownColumnsOf(columns: ColumnInfo[], keyColumnNames: Set<string>): ColumnInfo[] {
  if (columns.length <= MAX_SHOWN_COLUMNS) return columns;
  const isKey = (column: ColumnInfo) => column.primaryKey || keyColumnNames.has(column.name);
  const keys = columns.filter(isKey);
  if (keys.length >= MAX_SHOWN_COLUMNS) return keys.slice(0, MAX_SHOWN_COLUMNS);
  const shownOthers = new Set(columns.filter((column) => !isKey(column)).slice(0, MAX_SHOWN_COLUMNS - keys.length));
  return columns.filter((column) => isKey(column) || shownOthers.has(column));
}

function rowCenterY(node: Node, columnName: string): number {
  const row = node.shownCols.findIndex((column) => column.name === columnName);
  if (row >= 0) return node.y + HEADER_H + row * ROW_H + ROW_H / 2;
  return node.hiddenColCount > 0 ? node.y + node.h - 11 : node.y + HEADER_H / 2;
}

function buildGraph(tables: TableInfo[]): { nodes: Node[]; links: Link[] } {
  const byKey = new Map<string, TableInfo>();
  const byName = new Map<string, TableInfo>();
  tables.forEach((table) => {
    byKey.set(tableKeyOf(table).toLowerCase(), table);
    byName.set(table.name.toLowerCase(), table);
  });
  const targetOf = (source: TableInfo, fk: ForeignKeyInfo) => {
    const namedSchema = fk.refSchema || undefined;
    const named = byKey.get(tableKeyOf({ schema: namedSchema ?? source.schema, name: fk.refTable }).toLowerCase());
    return named ?? (namedSchema ? undefined : byName.get(fk.refTable.toLowerCase()));
  };

  const keyColumnNames = new Map(tables.map((table) => [table, new Set(table.foreignKeys.map((fk) => fk.column))]));
  tables.forEach((table) =>
    table.foreignKeys.forEach((fk) => {
      const target = targetOf(table, fk);
      if (target) keyColumnNames.get(target)!.add(fk.refColumn);
    }),
  );

  const nodeOf = new Map<TableInfo, Node>();
  const nodes = tables.map((table) => {
    const shownCols = shownColumnsOf(table.columns, keyColumnNames.get(table)!);
    const hiddenColCount = table.columns.length - shownCols.length;
    const node: Node = {
      key: tableKeyOf(table),
      table,
      x: 0,
      y: 0,
      w: CARD_W,
      h: HEADER_H + Math.max(1, shownCols.length) * ROW_H + (hiddenColCount > 0 ? 20 : 8),
      shownCols,
      hiddenColCount,
      parents: [],
      children: [],
      rankParents: [],
      rank: 0,
      band: 0,
      column: 0,
    };
    nodeOf.set(table, node);
    return node;
  });

  const links = nodes.flatMap((from) =>
    from.table.foreignKeys.flatMap((fk, index): Link[] => {
      const target = targetOf(from.table, fk);
      if (!target) return [];
      const to = nodeOf.get(target)!;
      if (to !== from) {
        from.parents.push(to);
        to.children.push(from);
      }
      return [{ id: `${from.key}.${fk.column}->${to.key}.${fk.refColumn}-${index}`, from, to, column: fk.column, refColumn: fk.refColumn }];
    }),
  );
  return { nodes, links };
}

/** Longest-path layers with parents before children; a foreign key that closes a cycle doesn't count. */
function assignRanks(linked: Node[]) {
  const state = new Map<Node, "visiting" | "done">();
  const visit = (node: Node) => {
    state.set(node, "visiting");
    for (const parent of new Set(node.parents)) {
      if (state.get(parent) === "visiting") continue;
      if (!state.has(parent)) visit(parent);
      node.rankParents.push(parent);
    }
    node.rank = Math.max(-1, ...node.rankParents.map((parent) => parent.rank)) + 1;
    state.set(node, "done");
  };
  linked.forEach((node) => state.has(node) || visit(node));

  const rankChildren = new Map<Node, Node[]>();
  linked.forEach((node) => node.rankParents.forEach((parent) => pushInto(rankChildren, parent, node)));
  linked
    .filter((node) => node.rankParents.length === 0 && rankChildren.has(node))
    .forEach((source) => (source.rank = Math.min(...rankChildren.get(source)!.map((child) => child.rank)) - 1));
}

/** Orders each layer by its neighbours' positions in the layers beside it, sweeping down and up, to cut crossings. */
function orderedRanks(linked: Node[]): Node[][] {
  const rankCount = Math.max(...linked.map((node) => node.rank)) + 1;
  const ranks = Array.from({ length: rankCount }, (): Node[] => []);
  const degree = (node: Node) => node.parents.length + node.children.length;
  [...linked].sort((a, b) => degree(b) - degree(a) || a.key.localeCompare(b.key)).forEach((node) => ranks[node.rank]!.push(node));

  const position = new Map<Node, number>();
  const place = (rank: Node[]) => rank.forEach((node, index) => position.set(node, (index + 0.5) / rank.length));
  ranks.forEach(place);

  const reorder = (rank: Node[], isBeside: (other: Node) => boolean) => {
    const weight = new Map(
      rank.map((node) => {
        const beside = [...node.parents, ...node.children].filter(isBeside).map((other) => position.get(other)!);
        return [node, beside.length > 0 ? sum(beside) / beside.length : position.get(node)!];
      }),
    );
    rank.sort((a, b) => weight.get(a)! - weight.get(b)! || position.get(a)! - position.get(b)!);
    place(rank);
  };
  for (let sweep = 0; sweep < ORDERING_SWEEPS; sweep++) {
    for (let r = 1; r < rankCount; r++) reorder(ranks[r]!, (other) => other.rank < r);
    for (let r = rankCount - 2; r >= 0; r--) reorder(ranks[r]!, (other) => other.rank > r);
  }
  return ranks;
}

/** Splits a tall layer into columns, those that later layers reference in the last column, nearest them. */
function splitIntoColumns(rank: Node[], targetHeight: number): Node[][] {
  const columnCount = Math.max(1, Math.ceil(stackHeight(rank) / targetHeight));
  const columnHeight = stackHeight(rank) / columnCount;
  const isReferencedLater = (node: Node) => node.children.some((child) => child.rank > node.rank);
  const ordered = columnCount > 1 ? [...rank.filter((node) => !isReferencedLater(node)), ...rank.filter(isReferencedLater)] : rank;
  const columns: Node[][] = [[]];
  let filled = 0;
  for (const node of ordered) {
    const current = columns.at(-1)!;
    const grown = current.length === 0 ? node.h : filled + CARD_GAP_Y + node.h;
    if (current.length > 0 && grown > columnHeight * COLUMN_OVERFILL) {
      columns.push([node]);
      filled = node.h;
    } else {
      current.push(node);
      filled = grown;
    }
  }
  return columns;
}

function intoBands(rankColumns: Node[][][], maxColumnsPerBand: number): Node[][][] {
  const bands: Node[][][] = [[]];
  for (const columns of rankColumns) {
    if (bands.at(-1)!.length > 0 && bands.at(-1)!.length + columns.length > maxColumnsPerBand) bands.push([]);
    for (const column of columns) {
      if (bands.at(-1)!.length >= maxColumnsPerBand) bands.push([]);
      bands.at(-1)!.push(column);
    }
  }
  return bands;
}

/** One band unless that would be far wider than tall; otherwise the band count whose shape comes closest to the target. */
function bandCountFor(columnCount: number, columnHeight: number): number {
  const aspectWith = (bands: number) => (Math.ceil(columnCount / bands) * (CARD_W + CHANNEL_W)) / (bands * columnHeight + (bands - 1) * CORRIDOR_H);
  if (aspectWith(1) <= TARGET_ASPECT * 2) return 1;
  const misfit = (bands: number) => Math.abs(Math.log(aspectWith(bands) / TARGET_ASPECT));
  return Array.from({ length: columnCount }, (_, index) => index + 1).reduce((best, bands) => (misfit(bands) < misfit(best) ? bands : best));
}

function placeBands(bandColumns: Node[][][]): Band[] {
  let top = PAD;
  return bandColumns.map((columns, bandIndex) => {
    columns.forEach((column, columnIndex) => {
      let y = top;
      column.forEach((node) => {
        Object.assign(node, { band: bandIndex, column: columnIndex, x: columnX(columnIndex), y });
        y += node.h + CARD_GAP_Y;
      });
    });
    const bottom = Math.max(...columns.map((column) => column.at(-1)!.y + column.at(-1)!.h));
    const band = { top, bottom, columns };
    top = bottom + CORRIDOR_H;
    return band;
  });
}

function placeUnlinked(unlinked: Node[], top: number, minColumns: number) {
  const fitting = Math.round(Math.sqrt(sum(unlinked.map(footprint)) * TARGET_ASPECT) / (CARD_W + CHANNEL_W));
  const columnCount = Math.max(1, Math.min(unlinked.length, Math.max(minColumns, fitting)));
  const columnTops = new Array<number>(columnCount).fill(top);
  [...unlinked]
    .sort((a, b) => a.key.localeCompare(b.key))
    .forEach((node) => {
      const shortest = columnTops.indexOf(Math.min(...columnTops));
      Object.assign(node, { x: columnX(shortest), y: columnTops[shortest]! });
      columnTops[shortest] = node.y + node.h + CARD_GAP_Y;
    });
}

function preferredY(slot: Slot, towardY: number): number {
  const margin = Math.min(LANE_MARGIN, (slot.hi - slot.lo) / 2);
  return slot.isCorridor ? (slot.lo + slot.hi) / 2 : clamp(towardY, slot.lo + margin, slot.hi - margin);
}

/** Plans each line through the free space: the channels between columns, the gaps between cards, and the corridors between bands. */
function planRoutes(links: Link[], bands: Band[]): { routes: Route[]; corridors: Slot[]; gaps: Slot[][][] } {
  const corridors: Slot[] = [
    { lo: 0, hi: bands[0]!.top, isCorridor: true, uses: [] },
    ...bands.map((band, index) => ({ lo: band.bottom, hi: bands[index + 1]?.top ?? band.bottom + CORRIDOR_H, isCorridor: true, uses: [] })),
  ];
  const gaps = bands.map((band) =>
    band.columns.map((column): Slot[] => {
      const between = column.slice(1).map((node, index) => ({ lo: column[index]!.y + column[index]!.h, hi: node.y, isCorridor: false, uses: [] }));
      const last = column.at(-1)!;
      const below = band.bottom - (last.y + last.h) >= 2 * LANE_MARGIN ? [{ lo: last.y + last.h, hi: band.bottom, isCorridor: false, uses: [] }] : [];
      return [...between, ...below];
    }),
  );

  const slotAcross = (bandIndex: number, column: number, fromY: number, towardY: number): Slot => {
    const candidates = [...gaps[bandIndex]![column]!, corridors[bandIndex]!, corridors[bandIndex + 1]!];
    const cost = (slot: Slot) => {
      const y = preferredY(slot, towardY);
      return Math.abs(fromY - y) + Math.abs(y - towardY) * 1.01;
    };
    return candidates.reduce((best, slot) => (cost(slot) < cost(best) ? slot : best));
  };

  const routes = links.map((link): Route => {
    const { from: a, to: b } = link;
    const group = `${b.key}\u0000${link.refColumn}`;
    const loopsOnOneRow = a === b && rowCenterY(a, link.column) === rowCenterY(b, link.refColumn);
    const startY = rowCenterY(a, link.column) - (loopsOnOneRow ? ROW_NUDGE : 0);
    const endY = rowCenterY(b, link.refColumn) + (loopsOnOneRow ? ROW_NUDGE : 0);
    let startX: number;
    let endX: number;
    let channels: number[];
    let slots: Slot[] = [];

    if (a.band === b.band && a.column !== b.column) {
      const step = Math.sign(b.column - a.column);
      startX = step < 0 ? a.x : a.x + CARD_W;
      endX = step < 0 ? b.x + CARD_W : b.x;
      const firstChannel = step < 0 ? a.column : a.column + 1;
      channels = Array.from({ length: Math.abs(b.column - a.column) }, (_, index) => firstChannel + step * index);
      let y = startY;
      for (let crossed = a.column + step; crossed !== b.column; crossed += step) {
        const slot = slotAcross(a.band, crossed, y, endY);
        slots.push(slot);
        y = preferredY(slot, endY);
      }
    } else if (a.band === b.band) {
      startX = a.x + CARD_W;
      endX = b.x + CARD_W;
      channels = [a.column + 1];
    } else {
      const exitChannel = b.column < a.column ? a.column : a.column + 1;
      const entryChannel = exitChannel <= b.column ? b.column : b.column + 1;
      startX = exitChannel === a.column ? a.x : a.x + CARD_W;
      endX = entryChannel === b.column ? b.x : b.x + CARD_W;
      channels = exitChannel === entryChannel ? [exitChannel] : [exitChannel, entryChannel];
      if (exitChannel !== entryChannel) slots = [corridors[a.band < b.band ? b.band : b.band + 1]!];
    }

    for (let index = 1; index < slots.length; index++) {
      if (slots[index] === slots[index - 1]) {
        slots.splice(index, 1);
        channels.splice(index, 1);
        index--;
      }
    }

    const slotUses = slots.map((slot) => {
      const use = { group, desired: preferredY(slot, endY), y: 0 };
      slot.uses.push(use);
      return use;
    });
    const channelUses = channels.map((channel) => ({ channel, group, x: channelCenterX(channel) }));
    return { link, start: { x: startX, y: startY }, end: { x: endX, y: endY }, channels: channelUses, slots: slotUses };
  });
  return { routes, corridors, gaps };
}

/**
 * Lines into one row merge into a trunk, so another line's end at the same height in the same channel would read as joining
 * it. A line's source end belongs to no trunk, so it moves a quarter row up or down, staying within its row.
 */
function separateSourceEnds(routes: Route[]) {
  const groupsAt = new Map<string, string[]>();
  const placeAt = (channel: number, y: number) => `${channel}@${y}`;
  routes.forEach((route) => pushInto(groupsAt, placeAt(route.channels.at(-1)!.channel, route.end.y), route.channels[0]!.group));
  routes.forEach((route) => {
    const { channel, group } = route.channels[0]!;
    const takenByOthers = (y: number) => (groupsAt.get(placeAt(channel, y)) ?? []).some((other) => other !== group);
    const y = [0, ROW_NUDGE, -ROW_NUDGE].map((nudge) => route.start.y + nudge).find((candidate) => !takenByOthers(candidate)) ?? route.start.y;
    route.start = { ...route.start, y };
    pushInto(groupsAt, placeAt(channel, y), group);
  });
}

/** The heights a route runs at, from its start through each slot to its end: channel `i` takes it from the `i`th to the next. */
const heightsAlong = (route: Route) => [route.start.y, ...route.slots.map((use) => use.y), route.end.y];

/** Where a line turns between its lane in a channel and the column on one `side` of it (-1 left, 1 right). */
interface ChannelEnd {
  y: number;
  side: number;
}

/** The lines in one channel that run to the same row, sharing a lane. */
interface ChannelGroup {
  from: number;
  to: number;
  uses: ChannelUse[];
  ends: ChannelEnd[];
}

function channelGroupsOf(routes: Route[]): Map<number, ChannelGroup[]> {
  const byChannel = new Map<number, Map<string, ChannelGroup>>();
  routes.forEach((route) => {
    const heights = heightsAlong(route);
    const turnXs = [route.start.x, ...route.channels.map((use) => channelCenterX(use.channel)), route.end.x];
    route.channels.forEach((use, index) => {
      const center = channelCenterX(use.channel);
      const [fromY, toY] = [heights[index]!, heights[index + 1]!];
      const ends = [
        { y: fromY, side: Math.sign(turnXs[index]! - center) },
        { y: toY, side: Math.sign(turnXs[index + 2]! - center) },
      ];
      const groups = byChannel.get(use.channel) ?? byChannel.set(use.channel, new Map()).get(use.channel)!;
      const group = groups.get(use.group);
      if (group) {
        group.from = Math.min(group.from, fromY, toY);
        group.to = Math.max(group.to, fromY, toY);
        group.uses.push(use);
        group.ends.push(...ends);
      } else groups.set(use.group, { from: Math.min(fromY, toY), to: Math.max(fromY, toY), uses: [use], ends });
    });
  });
  return new Map([...byChannel].map(([channel, groups]) => [channel, [...groups.values()]]));
}

/**
 * Pairs of groups where `left` turns off to the left within SAME_HEIGHT of a height where `right` turns off to the right, so
 * the two run together unless `left` has the lane further left; nearest first.
 */
function opposingTurns(groups: ChannelGroup[]): { left: ChannelGroup; right: ChannelGroup; apart: number }[] {
  const turnsTo = (side: number) =>
    groups.flatMap((group) => group.ends.filter((end) => end.side === side).map((end) => ({ group, y: end.y }))).sort((a, b) => a.y - b.y);
  const rightTurns = turnsTo(1);
  const nearest = new Map<ChannelGroup, Map<ChannelGroup, number>>();
  let firstNear = 0;
  for (const turn of turnsTo(-1)) {
    while (firstNear < rightTurns.length && rightTurns[firstNear]!.y <= turn.y - SAME_HEIGHT) firstNear++;
    for (let index = firstNear; index < rightTurns.length && rightTurns[index]!.y < turn.y + SAME_HEIGHT; index++) {
      const { group: right, y } = rightTurns[index]!;
      if (right === turn.group) continue;
      const fromLeft = nearest.get(turn.group) ?? nearest.set(turn.group, new Map()).get(turn.group)!;
      fromLeft.set(right, Math.min(fromLeft.get(right) ?? Infinity, Math.abs(turn.y - y)));
    }
  }
  return [...nearest]
    .flatMap(([left, rights]) => [...rights].map(([right, apart]) => ({ left, right, apart })))
    .sort((a, b) => a.apart - b.apart);
}

/** Which groups must lie left of each group, nearest turns first; one that would contradict those already taken is left out. */
function leftNeighboursOf(groups: ChannelGroup[]): Map<ChannelGroup, ChannelGroup[]> {
  const leftNeighbours = new Map(groups.map((group): [ChannelGroup, ChannelGroup[]] => [group, []]));
  const rightNeighbours = new Map(groups.map((group): [ChannelGroup, ChannelGroup[]] => [group, []]));
  const mustLieRightOf = (group: ChannelGroup, other: ChannelGroup, seen = new Set<ChannelGroup>()): boolean =>
    rightNeighbours.get(other)!.some((next) => next === group || (!seen.has(next) && seen.add(next) && mustLieRightOf(group, next, seen)));
  opposingTurns(groups).forEach(({ left, right }) => {
    if (mustLieRightOf(left, right)) return;
    leftNeighbours.get(right)!.push(left);
    rightNeighbours.get(left)!.push(right);
  });
  return leftNeighbours;
}

/** Fills lanes from the left, each with the earliest-starting groups that fit and whose left neighbours already have a lane. */
function lanesFor(groups: ChannelGroup[]): ChannelGroup[][] {
  const leftNeighbours = leftNeighboursOf(groups);
  const placed = new Set<ChannelGroup>();
  const lanes: ChannelGroup[][] = [];
  let pending = [...groups].sort((a, b) => a.from - b.from || a.to - b.to);
  while (pending.length > 0) {
    const lane: ChannelGroup[] = [];
    for (const group of pending) {
      const fits = lane.length === 0 || lane.at(-1)!.to + LANE_GAP <= group.from;
      if (fits && leftNeighbours.get(group)!.every((neighbour) => placed.has(neighbour))) lane.push(group);
    }
    lane.forEach((group) => placed.add(group));
    pending = pending.filter((group) => !placed.has(group));
    lanes.push(lane);
  }
  return lanes;
}

/**
 * Lines to the same row share a lane; other lines get lanes of their own wherever their spans overlap, ordered so that no
 * line's turn into a column runs along another line's turn at the same height.
 */
function assignChannelLanes(routes: Route[]) {
  channelGroupsOf(routes).forEach((groups, channel) => {
    const lanes = lanesFor(groups);
    const spacing = lanes.length > 1 ? Math.min(LANE_GAP, (CHANNEL_W - 2 * LANE_MARGIN) / (lanes.length - 1)) : 0;
    lanes.forEach((lane, index) => {
      const x = channelCenterX(channel) + (index - (lanes.length - 1) / 2) * spacing;
      lane.forEach((group) => group.uses.forEach((use) => (use.x = x)));
    });
  });
}

/**
 * Heights for the groups crossing a gap, in order, each near the height it wants and `spacing` apart, keeping clear of the
 * heights other lines take through the gaps beside it, since two lines crossing neighbouring columns at one height would
 * meet in the channel between them.
 */
function gapHeights(groups: SlotUse[][], lo: number, hi: number, spacing: number, usesBeside: SlotUse[]): number[] {
  const ascending = [...usesBeside].sort((a, b) => a.y - b.y);
  const descending = [...ascending].reverse();
  const clearOfOthers = (index: number, y: number, beside: SlotUse[], step: number) =>
    beside.reduce((free, use) => (use.group !== groups[index]![0]!.group && Math.abs(use.y - free) < SAME_HEIGHT ? use.y + step * SAME_HEIGHT : free), y);
  const ys = groups.map((group) => clamp(group[0]!.desired, lo, hi));
  for (let index = 1; index < ys.length; index++) ys[index] = Math.max(ys[index]!, ys[index - 1]! + spacing);
  for (let index = ys.length - 1; index >= 0; index--) ys[index] = Math.min(ys[index]!, (ys[index + 1] ?? hi + spacing) - spacing);
  ys.forEach((y, index) => {
    const floor = index > 0 ? ys[index - 1]! + spacing : lo;
    const ceiling = index < ys.length - 1 ? ys[index + 1]! - spacing : hi;
    const clear = [clearOfOthers(index, y, ascending, 1), clearOfOthers(index, y, descending, -1)].filter((free) => free >= floor && free <= ceiling);
    ys[index] = clear.sort((a, b) => Math.abs(a - y) - Math.abs(b - y))[0] ?? y;
  });
  return ys;
}

function spreadSlotLanes(slot: Slot, usesBeside: SlotUse[]) {
  if (slot.uses.length === 0) return;
  const groups = new Map<string, SlotUse[]>();
  slot.uses.forEach((use) => pushInto(groups, use.group, use));
  const usesAlongside = usesBeside.filter((use) => use.y > slot.lo - SAME_HEIGHT && use.y < slot.hi + SAME_HEIGHT);
  const heightBeside = new Map(usesAlongside.map((use) => [use.group, use.y]));
  const keptBeside = (group: SlotUse[]) => heightBeside.get(group[0]!.group) ?? group[0]!.desired;
  const ordered = [...groups.values()].sort((a, b) => keptBeside(a) - keptBeside(b) || a[0]!.desired - b[0]!.desired);
  const margin = Math.min(LANE_MARGIN, (slot.hi - slot.lo) / 4);
  const lo = slot.lo + margin;
  const hi = slot.hi - margin;
  const spacing = ordered.length > 1 ? Math.min(LANE_GAP, (hi - lo) / (ordered.length - 1)) : 0;
  const ys = slot.isCorridor
    ? ordered.map((_, index) => (lo + hi) / 2 + (index - (ordered.length - 1) / 2) * spacing)
    : gapHeights(ordered, lo, hi, spacing, usesAlongside);
  ordered.forEach((group, index) => group.forEach((use) => (use.y = ys[index]!)));
}

/** Spreads the lines through every slot, a band's gaps column by column, so each can keep clear of the column on its left. */
function spreadAllSlotLanes(corridors: Slot[], gaps: Slot[][][]) {
  corridors.forEach((slot) => spreadSlotLanes(slot, []));
  gaps.forEach((columns) =>
    columns.forEach((column, index) => {
      const usesOnLeft = (columns[index - 1] ?? []).flatMap((slot) => slot.uses);
      column.forEach((slot) => spreadSlotLanes(slot, usesOnLeft));
    }),
  );
}

function withoutRedundantPoints(points: Point[]): Point[] {
  const distinct = points.filter((point, index) => index === 0 || point.x !== points[index - 1]!.x || point.y !== points[index - 1]!.y);
  return distinct.filter((point, index) => {
    const before = distinct[index - 1];
    const after = distinct[index + 1];
    if (!before || !after) return true;
    return !((before.x === point.x && point.x === after.x) || (before.y === point.y && point.y === after.y));
  });
}

function pointsOf(route: Route): Point[] {
  const heights = heightsAlong(route);
  const turns = route.channels.flatMap((use, index) => [
    { x: use.x, y: heights[index]! },
    { x: use.x, y: heights[index + 1]! },
  ]);
  return withoutRedundantPoints([route.start, ...turns, route.end]);
}

function towards(from: Point, to: Point, distance: number): Point {
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  if (length === 0) return from;
  return { x: from.x + ((to.x - from.x) / length) * distance, y: from.y + ((to.y - from.y) / length) * distance };
}

/** An SVG path along right-angled points, with the corners rounded. */
export function pathThrough(points: Point[]): string {
  const [first, ...rest] = points;
  if (!first) return "";
  const corners = rest.slice(0, -1).flatMap((corner, index) => {
    const before = points[index]!;
    const after = rest[index + 1]!;
    const radius = Math.min(CORNER_RADIUS, Math.hypot(corner.x - before.x, corner.y - before.y) / 2, Math.hypot(after.x - corner.x, after.y - corner.y) / 2);
    const entry = towards(corner, before, radius);
    const exit = towards(corner, after, radius);
    return [`L ${entry.x} ${entry.y}`, `Q ${corner.x} ${corner.y} ${exit.x} ${exit.y}`];
  });
  const last = rest.at(-1);
  return [`M ${first.x} ${first.y}`, ...corners, ...(last ? [`L ${last.x} ${last.y}`] : [])].join(" ");
}

/** Whether a line belongs to one of the tables named by key (case kept, as `tableKeyOf` gives it). */
export function touchesAny(edge: EdgeLayout, keys: ReadonlySet<string>): boolean {
  return keys.has(edge.fromKey) || keys.has(edge.toKey);
}

/**
 * Lays tables out in layers by their foreign keys, parents left of the tables that reference them, wrapping tall layers
 * into more columns and long chains into bands, with unlinked tables in a grid below; then routes each line at right
 * angles through the space between cards, so no line passes behind a card.
 */
export function layoutErGraph(tables: TableInfo[]): ErLayout {
  const { nodes, links } = buildGraph(tables);
  const hasLinks = new Set(links.flatMap((link) => [link.from, link.to]));
  const linked = nodes.filter((node) => hasLinks.has(node));
  const unlinked = nodes.filter((node) => !hasLinks.has(node));

  let bands: Band[] = [];
  if (linked.length > 0) {
    assignRanks(linked);
    const area = sum(linked.map(footprint));
    const targetHeight = Math.max(...linked.map((node) => node.h), Math.sqrt(area / TARGET_ASPECT));
    const rankColumns = orderedRanks(linked).map((rank) => splitIntoColumns(rank, targetHeight));
    const columnCount = rankColumns.flat().length;
    const bandCount = bandCountFor(columnCount, Math.max(...rankColumns.flat().map(stackHeight)));
    bands = placeBands(intoBands(rankColumns, Math.ceil(columnCount / bandCount)));
  }
  const widestBand = Math.max(0, ...bands.map((band) => band.columns.length));
  placeUnlinked(unlinked, bands.length > 0 ? bands.at(-1)!.bottom + CORRIDOR_H : PAD, widestBand);

  const { routes, corridors, gaps } = bands.length > 0 ? planRoutes(links, bands) : { routes: [], corridors: [], gaps: [] };
  separateSourceEnds(routes);
  spreadAllSlotLanes(corridors, gaps);
  assignChannelLanes(routes);

  const cards = [...bands.flatMap((band) => band.columns.flat()), ...unlinked.sort((a, b) => a.y - b.y || a.x - b.x)];
  const edges = routes.map((route): EdgeLayout => {
    const { link } = route;
    const points = pointsOf(route);
    return {
      id: link.id,
      fromKey: link.from.key,
      toKey: link.to.key,
      label: `${link.from.key}.${link.column} → ${link.to.key}.${link.refColumn}`,
      points,
      path: pathThrough(points),
    };
  });

  const right = Math.max(0, ...cards.map((card) => card.x + card.w));
  const bottom = Math.max(0, ...cards.map((card) => card.y + card.h));
  const lowestLine = Math.max(0, ...edges.flatMap((edge) => edge.points.map((point) => point.y)));
  return {
    cards: cards.map(({ key, table, x, y, w, h, shownCols, hiddenColCount }) => ({ key, table, x, y, w, h, shownCols, hiddenColCount })),
    edges,
    width: Math.max(MIN_WIDTH, right + CHANNEL_W + PAD),
    height: Math.max(MIN_HEIGHT, bottom + PAD, lowestLine + LANE_MARGIN),
  };
}
