import React, {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useCallback,
  useMemo,
} from "react";
import exampleNewick from "../../example/RTtree.nwk?raw";
import exampleCsv from "../../example/RTtreelabels.csv?raw";
import * as d3 from "d3";
import { ColorPickerPanel, Swatch } from "./ColorPicker";
import DragList, { moveItem } from "./DragList";
import TrackStylePanel from "./TrackStylePanel";

import {
  MIN_EDGE_PIXELS,
  MIN_SEG_PX,
  PADDING,
  TRACK_PADDING,
  CIRC_RADIUS_FRACTION,
  LABEL_RESERVE_PX,
} from "../lib/constants";
import type {
  Node,
  Tree,
  AnnotationRow,
  RingBorder,
  ColoredRange,
  PolarCoord,
  TrackConfig,
  EditingColorInfo,
  ContinuousStyle,
} from "../lib/types";
import {
  clamp,
  lerp,
  hexToRgb,
  lerpColor,
  isPointInPolygon,
  originalCategoryColor,
  polarWindow,
  arcInWindow,
} from "../lib/colorUtils";
import type { PolarWindow } from "../lib/colorUtils";
import {
  parseNewick,
  pruneAst,
  buildTree,
  computeLeafCounts,
  ladderizeTree,
  rerootAtNode,
  supportValue,
  guessSupportNames,
  uniformClades,
} from "../lib/treeUtils";
import { rectRangeShape, sectorRangeShape, hullRangeShape, polygonPathData, fillScreenPolygon, unrootedRangePoints } from "../lib/rangeShape";
import {
  layoutRectangular,
  layoutUnrootedEqualAngle,
  rectToPolar,
} from "../lib/treeLayout";
import { parseAnnotations, parseAnnotationFile, parseColorList } from "../lib/parseAnnotations";
import type { ColorKeyEntry, Connection } from "../lib/parseAnnotations";
import {
  DEFAULT_DECOR,
  computeNodeColors,
  connectionControl,
  internalNodeRows,
  labelStyleOf,
  nodeNameIndex,
  resolveNodeRef,
} from "../lib/decorations";
import type { TreeDecor, MarkerRule } from "../lib/decorations";
import { newMarkerRule, markerMatches, parseShape } from "../lib/decorations";
import { FIELD_PALETTE, DEFAULT_SHAPES } from "../lib/rings/util";
import {
  NO_VALUE,
  cellValue,
  commonAncestor,
  findMatchingLeaves,
} from "../lib/annotationFilter";
import type { AnnotationFilter, NumericOp } from "../lib/annotationFilter";
import { drawLegend, layoutLegend, legendFont, legendToSvg } from "../lib/legend";
import type { LegendEditTarget, LegendEntry, LegendHit, LegendLayout, LegendModel, LegendSection } from "../lib/legend";
import {
  contStyle,
  copyStyle,
  makeGradient,
  makeTrackPainter,
  makeValueScale,
  numericStats,
  activeShade,
  pasteCategoryColors,
  scaleLabel,
  scaleTicks,
  logBaseName,
  DEFAULT_SHADE_LOW,
} from "../lib/trackStyle";
import type { Painter, StyleClip } from "../lib/trackStyle";
import { canvasBand, svgBand } from "../lib/rings/band";
import type { BandOut } from "../lib/rings/band";
import type { RingKind, Slot } from "../lib/rings/types";
import { SHAPE_CHOICES } from "../lib/rings/types";
import type { ShapeKind } from "../lib/rings/band";
import AddRingForm from "./AddRingForm";
import MarkerRuleEditor from "./MarkerRuleEditor";
import { RING_MODULES, isColumnRing, ringModule, ringWidth } from "../lib/rings";

// ============================================================
// Categorical colour palettes
// ============================================================

const CATEGORICAL_PALETTES: { name: string; colors: string[] }[] = [
  { name: "Tableau 10",  colors: ["#4c78a8","#f58518","#e45756","#72b7b2","#54a24b","#eeca3b","#b279a2","#ff9da6","#9d755d","#bab0ac"] },
  { name: "Set1",        colors: ["#e41a1c","#377eb8","#4daf4a","#984ea3","#ff7f00","#a65628","#f781bf","#999999"] },
  { name: "Set2",        colors: ["#66c2a5","#fc8d62","#8da0cb","#e78ac3","#a6d854","#ffd92f","#e5c494","#b3b3b3"] },
  { name: "Dark2",       colors: ["#1b9e77","#d95f02","#7570b3","#e7298a","#66a61e","#e6ab02","#a6761d","#666666"] },
  { name: "Paired",      colors: ["#a6cee3","#1f78b4","#b2df8a","#33a02c","#fb9a99","#e31a1c","#ffdead","#ff7f00","#cab2d6","#6a3d9a","#ffff99","#b15928"] },
  { name: "Pastel",      colors: ["#fbb4ae","#b3cde3","#ccebc5","#decbe4","#fed9a6","#ffffcc","#e5d8bd","#fddaec","#f2f2f2"] },
];

/** Space after a ring (px, before zoom scaling). */
const trackGap = (t: TrackConfig) => t.gap ?? TRACK_PADDING;

/**
 * Canvas path for a ring's outline, centred at the origin: two full circles
 * (full = true) or an annular sector from angle a0 to a1 closed by radial ends.
 */
function ringOutlinePath(ctx: CanvasRenderingContext2D, r1: number, r2: number, a0: number, a1: number, full: boolean) {
  ctx.beginPath();
  if (full) {
    ctx.moveTo(r2, 0); ctx.arc(0, 0, r2, 0, 2 * Math.PI);
    ctx.moveTo(r1, 0); ctx.arc(0, 0, r1, 0, 2 * Math.PI);
  } else {
    ctx.moveTo(r2 * Math.cos(a0), r2 * Math.sin(a0));
    ctx.arc(0, 0, r2, a0, a1, false);
    ctx.lineTo(r1 * Math.cos(a1), r1 * Math.sin(a1));
    ctx.arc(0, 0, r1, a1, a0, true);
    ctx.closePath();
  }
}

/** SVG path data for the same outline, centred at (cx, cy) in screen px. */
function svgRingOutline(cx: number, cy: number, r1: number, r2: number, a0: number, a1: number, full: boolean, f: (n: number) => string): string {
  const P = (r: number, a: number) => `${f(cx + r * Math.cos(a))},${f(cy + r * Math.sin(a))}`;
  const circle = (r: number) => `M ${P(r, 0)} A ${f(r)},${f(r)} 0 1,1 ${P(r, Math.PI)} A ${f(r)},${f(r)} 0 1,1 ${P(r, 0)} Z`;
  if (full) return `${circle(r2)} ${circle(r1)}`;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M ${P(r2, a0)} A ${f(r2)},${f(r2)} 0 ${large},1 ${P(r2, a1)} L ${P(r1, a1)} A ${f(r1)},${f(r1)} 0 ${large},0 ${P(r1, a0)} Z`;
}

/**
 * Continuous-ring style from a colour key's rows for one column: "(low)" /
 * "(mid)" / "(high)" give a gradient, "(color)" the bar colour. Null if neither.
 */
function keyedContStyle(t: TrackConfig, key: Map<string, string> | undefined): ContinuousStyle | null {
  if (!key) return null;
  const low = key.get("(low)"), mid = key.get("(mid)"), high = key.get("(high)"), bar = key.get("(color)");
  if (low || high) return { ...contStyle(t), mode: "gradient", stops: [low ?? "#ffffff", ...(mid ? [mid] : []), high ?? bar ?? "#000000"] };
  if (bar) return { ...contStyle(t), barColor: bar };
  return null;
}

// Side panel width limits (px) and where the chosen width is remembered.
const PANEL_DEFAULT_W = 260;
const PANEL_MIN_W = 200;
const PANEL_MAX_W = 720;
const PANEL_WIDTH_KEY = "mytol.panelWidth";
/** Panel width clamped to the limits, leaving at least 240 px for the canvas. */
const clampPanelWidth = (w: number) =>
  Math.round(Math.max(PANEL_MIN_W, Math.min(PANEL_MAX_W, window.innerWidth - 240, w)));

/** Legend entry id of a coloured range (ranges are grouped by label + colour). */
const rangeEntryId = (label: string, color: string) => `ranges\x00${label}\x00${color}`;

/** Longest category list drawn per legend section (the rest collapse to "… N more"). */
const LEGEND_MAX_ENTRIES = 100;
type SupportStop = { c: string; v: number };
/** Leaf-marker rules with more matches than this thin overlapping markers on screen (not in SVG). */
const MARKER_THIN_ABOVE = 2000;
/** Longest item list shown per section in the Legend panel. */
const LEGEND_PANEL_MAX_ITEMS = 300;

/**
 * Apply a drag within the currently listed ids to a saved order without
 * forgetting ids that aren't listed right now (hidden categories, absent
 * sections): only the listed ids are permuted, the rest keep their slots.
 */
function mergeMove(prev: string[] | undefined, listed: string[], from: number, to: number): string[] {
  const merged = [...(prev ?? [])];
  const seen = new Set(merged);
  for (const id of listed) if (!seen.has(id)) merged.push(id);
  const moved = moveItem(listed, from, to);
  const isListed = new Set(listed);
  let k = 0;
  return merged.map(id => (isListed.has(id) ? moved[k++] : id));
}

/** Sort items by a saved key order; items not in the order keep their relative order after. */
function applyOrder<T>(items: T[], key: (t: T) => string, order: string[] | undefined): T[] {
  if (!order || order.length === 0) return items;
  const rank = new Map(order.map((k, i) => [k, i]));
  return items
    .map((it, i) => ({ it, r: rank.get(key(it)) ?? order.length + i }))
    .sort((a, b) => a.r - b.r)
    .map(x => x.it);
}

/**
 * Integer input that can be typed into freely: in-range values apply as you
 * type, anything else is clamped when the field loses focus or on Enter.
 */
function IntField({ value, min, max, onChange, style }: {
  value: number; min: number; max: number; onChange: (v: number) => void; style?: React.CSSProperties;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = (s: string) => {
    const n = Math.round(Number(s));
    if (s.trim() !== "" && Number.isFinite(n)) onChange(clamp(n, min, max));
    setDraft(null);
  };
  return (
    <input
      type="number" min={min} max={max} step={1} value={draft ?? value} style={style}
      onChange={(e) => {
        const s = e.target.value;
        setDraft(s);
        const n = Number(s);
        if (s.trim() !== "" && Number.isInteger(n) && n >= min && n <= max) onChange(n);
      }}
      onBlur={(e) => commit(e.target.value)}
      onKeyDown={(e) => { if (e.key === "Enter") commit(e.currentTarget.value); }}
    />
  );
}

// ============================================================
// Node fingerprint helpers — stable identifiers across tree rebuilds
// A fingerprint is "firstLeafName\x00lastLeafName" for the subtree.
// ============================================================

function nodeToFingerprint(tr: Tree, nodeId: number): string {
  const nd = tr.nodes[nodeId];
  const first = tr.nodes[tr.leaves[nd.L]].name ?? "";
  const last = tr.nodes[tr.leaves[nd.R - 1]].name ?? "";
  return `${first}\x00${last}`;
}

function fingerprintToNode(tr: Tree, fp: string): number | null {
  const sep = fp.indexOf("\x00");
  const firstName = fp.slice(0, sep);
  const lastName = fp.slice(sep + 1);
  const idA = tr.nameToNode.get(firstName);
  const idB = tr.nameToNode.get(lastName);
  if (idA === undefined || idB === undefined) return null;
  if (idA === idB) return idA;
  // LCA: collect ancestors of A, then walk up from B
  const pathA = new Set<number>();
  let cur: number | null = idA;
  while (cur !== null) { pathA.add(cur); cur = tr.nodes[cur].parent; }
  cur = idB;
  while (cur !== null) { if (pathA.has(cur)) return cur; cur = tr.nodes[cur].parent; }
  return null;
}

// ============================================================
// Component
// ============================================================

export default function Phylo() {
  // ------------ Data / annotations ------------

  const [newickFile, setNewickFile] = useState<File | null>(null);
  // Loaded annotation files. Each contributes its rows/columns to the merged
  // annotation map; users can stack multiple files and close them individually.
  const [annotationFiles, setAnnotationFiles] = useState<
    Array<{ name: string; rows: AnnotationRow[]; columns: string[]; note?: string }>
  >([]);
  // Connection files (source/target tables) and column-driven tree decorations.
  const [connectionFiles, setConnectionFiles] = useState<Array<{ name: string; connections: Connection[] }>>([]);
  // Colour key files (column / value / color). Each recolours once when loaded;
  // ids already applied (or restored from a session) are not applied again.
  const [colorKeyFiles, setColorKeyFiles] = useState<Array<{ id: string; name: string; entries: ColorKeyEntry[] }>>([]);
  const appliedColorKeys = useRef(new Set<string>());
  const colorKey = useMemo(() => {
    const m = new Map<string, Map<string, string>>();
    for (const f of colorKeyFiles) for (const e of f.entries) {
      if (!m.has(e.column)) m.set(e.column, new Map());
      m.get(e.column)!.set(e.value, e.color);
    }
    return m;
  }, [colorKeyFiles]);
  // Read by the annotation effect so columns loaded after a key get its colours.
  const colorKeyRef = useRef(colorKey);
  colorKeyRef.current = colorKey;
  const [decor, setDecor] = useState<TreeDecor>(DEFAULT_DECOR);
  const patchDecor = (patch: Partial<TreeDecor>) => setDecor(d => ({ ...d, ...patch }));

  // Bug fix: store raw text so ladderize changes don't re-read from disk
  const [newickText, setNewickText] = useState<string | null>(null);

  const [tree, setTree] = useState<Tree | null>(null);
  const [annotations, setAnnotations] = useState<Map<string, AnnotationRow>>(
    new Map()
  );
  const [trackConfig, setTrackConfig] = useState<TrackConfig[]>([]);
  // The one-column rings, i.e. the annotation columns (multi-column rings excluded).
  const columnRings = useMemo(() => trackConfig.filter(isColumnRing), [trackConfig]);
  const [showTracks, setShowTracks] = useState(true);
  const [colorMaps, setColorMaps] = useState<Map<string, Map<string, string>>>(
    new Map()
  );
  const [showLegendKey, setShowLegendKey] = useState<string | null>(null);
  const [editingColor, setEditingColor] = useState<EditingColorInfo | null>(
    null
  );
  const [editingSupportSlot, setEditingSupportSlot] = useState<number | null>(null);
  const [selectedPalette, setSelectedPalette] = useState(CATEGORICAL_PALETTES[0].name);

  // ------------ Track placement ------------

  const [trackOffset, setTrackOffset] = useState(6);
  const [trackOffsetMode, setTrackOffsetMode] = useState<"manual" | "auto">(
    "auto"
  );
  // Radial layouts: when true, rings live in tree space — anchored at the
  // tree's outer edge, with a width that scales with zoom. When false, rings
  // hug the outermost visible branch with a fixed on-screen width.
  const [tracksZoomWithTree, setTracksZoomWithTree] = useState(true);

  // Track list drag-and-drop reordering
  const dragTrackKey = useRef<string | null>(null);
  const [trackDropTarget, setTrackDropTarget] = useState<{ index: number; after: boolean } | null>(null);

  // ------------ Annotation search ------------

  const [annSearchKey, setAnnSearchKey] = useState<string | null>(null);
  const [annSearchValues, setAnnSearchValues] = useState<Set<string>>(() => new Set());
  const [annSearchValueFilter, setAnnSearchValueFilter] = useState("");
  const [annSearchOp, setAnnSearchOp] = useState<NumericOp>("gte");
  const [annSearchA, setAnnSearchA] = useState("");
  const [annSearchB, setAnnSearchB] = useState("");
  const [annSearchInvert, setAnnSearchInvert] = useState(false);
  const [annHighlight, setAnnHighlight] = useState(true);
  const [annHighlightColor, setAnnHighlightColor] = useState("#e6007e");
  const [annDotSize, setAnnDotSize] = useState(3.5); // dot radius, px
  const [annMatchCursor, setAnnMatchCursor] = useState(-1);

  // ------------ Annotation columns: deletion, style clipboard, colour editing ------------

  /** Columns removed by the user (ignored when merging annotation files). */
  const [deletedColumns, setDeletedColumns] = useState<Set<string>>(() => new Set());
  const [styleClip, setStyleClip] = useState<StyleClip | null>(null);
  const [annExportFormat, setAnnExportFormat] = useState<"tsv" | "csv">("tsv");
  const [annExportVisibleOnly, setAnnExportVisibleOnly] = useState(false);
  /** Generic colour editor (gradient stops, bar colours, shade lows …). */
  const [colorEdit, setColorEdit] = useState<{ title: string; color: string; apply: (c: string) => void } | null>(null);

  // ------------ On-canvas legend ------------

  const [legendShow, setLegendShow] = useState(true);
  const [legendTitle, setLegendTitle] = useState("Legend");
  const [legendFontSize, setLegendFontSize] = useState(12);
  const [legendColumns, setLegendColumns] = useState(1);
  const [legendBox, setLegendBox] = useState(true);
  const [legendOnlyPresent, setLegendOnlyPresent] = useState(true);
  /** Top-left corner in canvas px; null = default corner. */
  const [legendPos, setLegendPos] = useState<{ x: number; y: number } | null>(null);
  /** Section ids left out of the legend (track sections are "track:<key>"). */
  const [legendExcluded, setLegendExcluded] = useState<Set<string>>(() => new Set(["support"]));
  const [legendHiddenEntries, setLegendHiddenEntries] = useState<Set<string>>(() => new Set());
  /** Legend-only text overrides keyed by section/entry id (data is untouched). */
  const [legendLabels, setLegendLabels] = useState<Record<string, string>>({});
  const [legendEdit, setLegendEdit] = useState<{ hit: LegendHit; value: string } | null>(null);
  /** Legend section order (ids); sections not listed follow in ring order. */
  const [legendOrder, setLegendOrder] = useState<string[]>([]);
  /** Per-section entry order (entry ids); entries not listed keep their default order after. */
  const [legendEntryOrder, setLegendEntryOrder] = useState<Record<string, string[]>>({});
  const [legendExpanded, setLegendExpanded] = useState<Set<string>>(() => new Set());
  const [editingRangeGroup, setEditingRangeGroup] = useState<number[] | null>(null);

  // ------------ Layout / view state ------------

  const [layout, setLayout] = useState<"rect" | "circular" | "unrooted">(
    "rect"
  );
  const [phylogram, setPhylogram] = useState<boolean>(true);

  const [vZoom, setVZoom] = useState(1); // vertical zoom (rect)
  const [gZoom, setGZoom] = useState(1); // global zoom (circular/unrooted)
  const [offset, setOffset] = useState({ x: 0, y: 0 });

  const [ranges, setRanges] = useState<ColoredRange[]>([]);
  const [activeRangeColor, setActiveRangeColor] = useState("#ffe08a");
  const [activeRangeLabel, setActiveRangeLabel] = useState("");
  const [showRangePanel, setShowRangePanel] = useState(false);
  // undefined = not chosen yet (defaults to the first categorical ring); null = Manual.
  const [rangeColorTrackKey, setRangeColorTrackKey] = useState<string | null | undefined>(undefined);
  const [editingRangeIndex, setEditingRangeIndex] = useState<number | null>(
    null
  );

  const [selectedNode, setSelectedNode] = useState<number | null>(null);

  const [collapsedNodes, setCollapsedNodes] = useState<Set<number>>(
    () => new Set()
  );
  // Leaf names removed from the tree entirely (triggers a tree rebuild).
  const [hiddenLeafNames, setHiddenLeafNames] = useState<Set<string>>(
    () => new Set()
  );

  const [showLeafLabels, setShowLeafLabels] = useState(true);

  const [ladderize, setLadderize] = useState<"none" | "asc" | "desc">("desc");
  const [rotation, setRotation] = useState(210);
  const [arc, setArc] = useState(350);
  const [hSpan, setHSpan] = useState<number>(0.0);
  const [lockHScale, setLocKHScale] = useState(false);

  // ------------ Support colouring ------------

  /** Colour stops of the support gradient (any number ≥ 2), value in display units (0–1 or %). */
  const [supportStops, setSupportStops] = useState<SupportStop[]>([
    { c: "#e31919", v: 0 }, { c: "#ffd424", v: 0.5 }, { c: "#000000", v: 1 },
  ]);
  /** Number of squares in the support legend. */
  const [supportLegendSteps, setSupportLegendSteps] = useState(5);
  const [supportAsPercent, setSupportAsPercent] = useState<boolean>(false);
  // Labels with several values (IQ-TREE "SH-aLRT/aBayes/UFBoot"): which one colours
  // and labels branches (null = the last), user names for them, and label mode.
  const [supportIndex, setSupportIndex] = useState<number | null>(null);
  const [supportNames, setSupportNames] = useState("");
  const [supportLabelsAll, setSupportLabelsAll] = useState(false);


  // ------------ Interaction / hover ------------

  const [hoverNode, setHoverNode] = useState<number | null>(null);
  const [hoverInfo, setHoverInfo] = useState<string | null>(null);
  const [hoverPos, setHoverPos] = useState<{ x: number; y: number } | null>(
    null
  );
  const [cursorStyle, setCursorStyle] = useState("grab");
  const [isDragOver, setIsDragOver] = useState(false);

  // ------------ Search UI ------------

  const [searchText, setSearchText] = useState("");
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [suggestIx, setSuggestIx] = useState<number>(-1);
  const [showSuggests, setShowSuggests] = useState<boolean>(false);

  // ------------ Export / options ------------
  const [exportScale, setExportScale] = useState(2);

  // User-tunable rendering options
  const [optFontScale, setOptFontScale] = useState(1.0);
  const [optLodMinPx, setOptLodMinPx] = useState(1.5);
  const [optBranchThickness, setOptBranchThickness] = useState(1.5);
  const [optBarFill, setOptBarFill] = useState(1.0);
  const [optPctIncludeUnlabelled, setOptPctIncludeUnlabelled] = useState(false);
  const [optBackground, setOptBackground] = useState("#ffffff");
  const [optShowSupportLabels, setOptShowSupportLabels] = useState(false);
  const [optSupportColouring, setOptSupportColouring] = useState(true);
  const [optTaperBranches, setOptTaperBranches] = useState(true);
  const [rangeDisplayMode, setRangeDisplayMode] = useState<"background" | "branches">("background");
  // Background ranges: opacity, how far the shape extends past its edge (px), corner rounding (px).
  const [rangeOpacity, setRangeOpacity] = useState(0.33);
  const [rangeExtend, setRangeExtend] = useState(0);
  const [rangeRound, setRangeRound] = useState(0);
  // Background ranges drawn behind the branches (default) or in front of them.
  const [rangeInFront, setRangeInFront] = useState(false);
  // Warning shown over the canvas when rings are drawn in the unrooted layout (can be dismissed).
  const [unrootedRingWarningHidden, setUnrootedRingWarningHidden] = useState(false);
  // Default branch colour (where no range or support colour applies).
  const [optBranchColor, setOptBranchColor] = useState("#333333");
  // Coloured Ranges → "From a column": collapse / colour every uniform clade of a column.
  const [cladeCol, setCladeCol] = useState<string | null>(null);
  const [cladeMin, setCladeMin] = useState(2);

  const [panelVisible, setPanelVisible] = useState(true);
  // Side panel width (drag its right edge); remembered per browser.
  const [panelWidth, setPanelWidth] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem(PANEL_WIDTH_KEY));
      if (Number.isFinite(v) && v >= PANEL_MIN_W && v <= PANEL_MAX_W) return v;
    } catch { /* storage unavailable */ }
    return PANEL_DEFAULT_W;
  });
  useEffect(() => {
    try { localStorage.setItem(PANEL_WIDTH_KEY, String(panelWidth)); } catch { /* storage unavailable */ }
  }, [panelWidth]);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [sectionOpen, setSectionOpen] = useState({
    files: true, export: false, ranges: false, layout: true, tree: true, tracks: false, support: false, options: false,
    annSearch: true, legend: false, decor: false,
  });
  const toggleSection = (key: keyof typeof sectionOpen) =>
    setSectionOpen((s) => ({ ...s, [key]: !s[key] }));

  // ------------ Refs ------------

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  // Redraw when the canvas area changes size (window resize, panel resized or hidden).
  const [viewSize, setViewSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const w = el.clientWidth, h = el.clientHeight;
        setViewSize((s) => (s.w === w && s.h === h ? s : { w, h }));
      });
    });
    ro.observe(el);
    return () => { ro.disconnect(); cancelAnimationFrame(raf); };
  }, []);

  const dragging = useRef(false);
  const last = useRef({ x: 0, y: 0 });
  const wasDragging = useRef(false);

  // Legend placement from the last draw (canvas px) — used for hit-testing.
  const legendBoxRef = useRef<{ x: number; y: number; layout: LegendLayout } | null>(null);
  const legendDrag = useRef<{ startX: number; startY: number; origX: number; origY: number; moved: boolean } | null>(null);
  // Set when a legend drag ends so the trailing click doesn't select a node.
  const legendDragMoved = useRef(false);
  // Set once an inline legend edit is committed/cancelled/hidden, so the blur
  // fired when the input unmounts doesn't commit a second time.
  const legendEditClosed = useRef(false);
  const legendEditRef = useRef<HTMLDivElement | null>(null);

  // Keep the inline rename box inside the canvas (it is wider than short labels).
  useLayoutEffect(() => {
    const el = legendEditRef.current, cont = containerRef.current;
    if (!el || !cont) return;
    const left = parseFloat(el.style.left) || 0, top = parseFloat(el.style.top) || 0;
    el.style.left = `${clamp(left, 0, Math.max(0, cont.clientWidth - el.offsetWidth))}px`;
    el.style.top = `${clamp(top, 0, Math.max(0, cont.clientHeight - el.offsetHeight))}px`;
  }, [legendEdit?.hit]);

  // Pending remap: fingerprints saved before a hide/show-only rebuild so
  // collapsed nodes and ranges survive the tree rebuild.
  const remapCollapsedRef = useRef<string[]>([]);
  const remapRangesRef = useRef<Array<{ fp: string; color: string; label?: string }>>([]);
  const remapPendingRef = useRef(false);
  // Style of deleted columns, reapplied if they are restored.
  const deletedStyleStash = useRef(new Map<string, { track: TrackConfig; colors: Map<string, string> | undefined }>());
  // Selected node to restore (by fingerprint) once a loaded session's tree is built.
  const pendingSelectRef = useRef<string | null>(null);

  // ==========================================================
  // Derived layouts (memoised)
  // ==========================================================

  const rectLayout = useMemo(() => {
    if (!tree) return null;
    return layoutRectangular(tree, phylogram);
  }, [tree, phylogram]);

  const unrootedLayout = useMemo(() => {
    if (!tree) return null;
    return layoutUnrootedEqualAngle(tree, !phylogram);
  }, [tree, phylogram]);

  // Leaves in equal-angle branch-direction order (ring order in the unrooted layout).
  const unrootedLeafOrder = useMemo(() => {
    if (!tree || !unrootedLayout) return [] as number[];
    const c = unrootedLayout.coords;
    return [...tree.leaves].sort((a, b) => c[a].angle - c[b].angle);
  }, [tree, unrootedLayout]);



  // ==========================================================
  // Data loading
  // ==========================================================

  // Bug fix: separate file-reading from tree-building.
  // Effect 1: Read file bytes → store text. Resets view only on new file.
  useEffect(() => {
    if (!newickFile) return;
    newickFile.text().then((text) => {
      setNewickText(text);
      setVZoom(1);
      setGZoom(1);
      setOffset({ x: 0, y: 0 });
    });
  }, [newickFile]);

  // Effect 2: Parse + build tree from in-memory text.
  // Runs when text, ladderize, or hiddenLeafNames changes.
  // hiddenLeafNames prunes the AST before building so the layout is computed
  // on only the visible leaves — the tree genuinely looks as if those leaves
  // don't exist (correct spacing in all three layout modes).
  useEffect(() => {
    if (!newickText) return;
    try {
      const ast = parseNewick(newickText);
      const finalAst = hiddenLeafNames.size > 0
        ? (pruneAst(ast, hiddenLeafNames) ?? ast)
        : ast;
      const tr = buildTree(finalAst);
      computeLeafCounts(tr);
      if (ladderize !== "none") ladderizeTree(tr, ladderize);
      setTree(tr);
      // Remap collapsed nodes and ranges to new node IDs via leaf-name fingerprints.
      if (remapPendingRef.current) {
        remapPendingRef.current = false;
        const newCollapsed = new Set<number>();
        for (const fp of remapCollapsedRef.current) {
          const id = fingerprintToNode(tr, fp);
          if (id !== null) newCollapsed.add(id);
        }
        setCollapsedNodes(newCollapsed);
        const newRanges: ColoredRange[] = [];
        for (const r of remapRangesRef.current) {
          const id = fingerprintToNode(tr, r.fp);
          if (id !== null) newRanges.push({ nodeId: id, color: r.color, label: r.label });
        }
        setRanges(newRanges);
      }
    } catch (e) {
      console.error("Failed to parse Newick:", e);
    }
  }, [newickText, ladderize, hiddenLeafNames]);

  // When the set of hidden leaves changes, node IDs are remapped.
  // Only clear the selected node (its ID is no longer valid); collapsed nodes
  // and ranges are handled by the fingerprint remap above.
  useEffect(() => {
    setSelectedNode(null);
    setShowRangePanel(false);
  }, [hiddenLeafNames]);

  // Restore a session's selection after its tree is built. Declared after the
  // effect above so it wins over that effect's selection reset.
  useEffect(() => {
    if (!tree || pendingSelectRef.current === null) return;
    const id = fingerprintToNode(tree, pendingSelectRef.current);
    pendingSelectRef.current = null;
    if (id !== null) setSelectedNode(id);
  }, [tree]);

  // Annotations: derive merged annotation map + track configs + colour maps
  // from the list of loaded files. Multiple files stack (later files overwrite
  // overlapping cells per id). User customisations on existing tracks/colours
  // are preserved when files are added or removed.
  useEffect(() => {
    // Merge rows by id across all files (later files override overlapping cells).
    const map = new Map<string, AnnotationRow>();
    for (const f of annotationFiles) {
      for (const r of f.rows) {
        const existing = map.get(r.id);
        if (existing) Object.assign(existing, r);
        else map.set(r.id, { ...r });
      }
    }
    // Columns the user deleted are dropped from the merged rows entirely.
    if (deletedColumns.size > 0) {
      for (const row of map.values()) for (const c of deletedColumns) delete row[c];
    }
    setAnnotations(map);

    // Ordered union of columns across files (insertion order = load order).
    const allColumns: string[] = [];
    const seenCols = new Set<string>();
    for (const f of annotationFiles) {
      for (const c of f.columns) {
        if (!seenCols.has(c) && !deletedColumns.has(c)) { seenCols.add(c); allColumns.push(c); }
      }
    }

    // Per-column type detection on merged rows.
    const rowsList = [...map.values()];
    const colMeta = new Map<string, { isContinuous: boolean; maxVal: number; cats: Set<string>; filled: number }>();
    for (const col of allColumns) {
      let isContinuous = true;
      let maxVal = -Infinity;
      let filled = 0;
      const cats = new Set<string>();
      for (const r of rowsList) {
        const val = r[col];
        if (val === null || val === undefined || val === "") continue;
        filled++;
        if (isContinuous) {
          const num = Number(val);
          if (isNaN(num)) isContinuous = false;
          else if (num > maxVal) maxVal = num;
        }
        // Always collect: numeric-looking values seen before the first
        // non-numeric one still need colours if the column is categorical.
        cats.add(val.toString());
      }
      colMeta.set(col, { isContinuous, maxVal: maxVal > 0 ? maxVal : 1, cats, filled });
    }

    // Styles of deleted columns that are being restored (snapshot: the
    // updaters below run later, after the stash is pruned at the end).
    const restoring = new Map([...deletedStyleStash.current].filter(([k]) => !deletedColumns.has(k)));

    setTrackConfig(prev => {
      const prevByKey = new Map(prev.map(t => [t.key, t]));
      // Keep the user's ring order for existing columns; new columns go last, in file order.
      // Multi-column rings (heatmaps etc.) are not tied to one column: keep them in place.
      const ordered = [
        ...prev.map(t => t.key).filter(k => colMeta.has(k) || !isColumnRing(prevByKey.get(k)!)),
        ...allColumns.filter(c => !prevByKey.has(c)),
      ];
      return ordered.map(col => {
        const kept = prevByKey.get(col);
        if (kept && !isColumnRing(kept)) return kept;
        const meta = colMeta.get(col)!;
        const existing = prevByKey.get(col) ?? restoring.get(col)?.track;
        const desiredType = meta.isContinuous ? "continuous" : "categorical";
        // Keep the existing ring (including a user's switch to categorical);
        // only force categorical when a continuous column gains text values.
        if (existing) {
          if (existing.type === "continuous") {
            return desiredType === "continuous"
              ? { ...existing, maxVal: Math.max(existing.maxVal ?? 1, meta.maxVal) }
              : { ...existing, type: "categorical" as const };
          }
          // Categorical stays categorical if the user chose it; an automatic
          // one reverts to continuous once the column is all numeric again.
          if (desiredType === "continuous" && !existing.userType) {
            return { ...existing, type: "continuous" as const, maxVal: meta.maxVal };
          }
          return existing;
        }
        if (meta.isContinuous) {
          const t: TrackConfig = { key: col, label: col, type: "continuous", height: 20, maxVal: meta.maxVal, visible: true };
          const cont = keyedContStyle(t, colorKeyRef.current.get(col));
          return cont ? { ...t, cont } : t;
        }
        // Mostly-unique text (sequences, domain strings, value lists, free text)
        // makes a useless colour strip: start hidden; use it in a multi-column ring instead.
        const idLike = meta.cats.size > 100 && meta.cats.size > 0.3 * meta.filled;
        // A column of shape names (for Leaf markers' "shape from") is no use as a strip either.
        const shapeLike = meta.cats.size > 0 && [...meta.cats].every(c => parseShape(c) !== null && !/^\d+$/.test(c.trim()));
        return { key: col, label: col, type: "categorical" as const, height: 8, visible: !idLike && !shapeLike };
      });
    });

    setColorMaps(prev => {
      const next = new Map<string, Map<string, string>>();
      for (const col of allColumns) {
        const meta = colMeta.get(col)!;
        const old = prev.get(col) ?? restoring.get(col)?.colors;
        // Numeric columns get colours only if the user made them categorical.
        if (meta.isContinuous && !old) continue;
        const colorMap = new Map<string, string>();
        for (const cat of meta.cats) {
          colorMap.set(cat, old?.get(cat) ?? colorKeyRef.current.get(col)?.get(cat) ?? originalCategoryColor(cat));
        }
        next.set(col, colorMap);
      }
      return next;
    });

    // Clear legend/colour-editor selections if their column went away.
    setShowLegendKey(prev => (prev && (seenCols.has(prev) || prev.startsWith("ring:")) ? prev : null));
    setEditingColor(prev => (prev && seenCols.has(prev.trackKey) ? prev : null));
    // Keep the user's choice (including Manual) while its column exists;
    // otherwise default to the first categorical column.
    setRangeColorTrackKey(prev => {
      if (prev === null || (prev !== undefined && seenCols.has(prev))) return prev;
      return allColumns.find(c => !colMeta.get(c)!.isContinuous) ?? undefined;
    });

    // Each stashed style is used once: drop entries for columns now restored.
    for (const k of [...deletedStyleStash.current.keys()]) {
      if (!deletedColumns.has(k)) deletedStyleStash.current.delete(k);
    }
  }, [annotationFiles, deletedColumns]);

  // Deleting stashes the ring's style so "Restore" brings it back as it was.
  const deleteColumn = (key: string) => {
    const t = trackConfig.find(c => c.key === key);
    if (t) deletedStyleStash.current.set(key, { track: t, colors: colorMaps.get(key) });
    setDeletedColumns(prev => new Set(prev).add(key));
  };
  /** Bulk delete (same stash/restore behaviour as deleteColumn). */
  const deleteColumns = (keys: string[]) => {
    for (const key of keys) {
      const t = trackConfig.find(c => c.key === key);
      if (t) deletedStyleStash.current.set(key, { track: t, colors: colorMaps.get(key) });
    }
    setDeletedColumns(prev => new Set([...prev, ...keys]));
    setShowLegendKey(prev => (prev && keys.includes(prev) ? null : prev));
  };

  // Append annotation files. Parses them in parallel, then pushes the ones that
  // parsed onto the file list in the order given (one update) — the effect
  // above rebuilds derived state.
  const addAnnotationFiles = async (files: File[]) => {
    const results = await Promise.allSettled(files.map(f => parseAnnotationFile(f)));
    const added: Array<{ name: string; rows: AnnotationRow[]; columns: string[]; note?: string }> = [];
    const conns: Array<{ name: string; connections: Connection[] }> = [];
    const keys: Array<{ id: string; name: string; entries: ColorKeyEntry[] }> = [];
    const stamp = Date.now().toString(36);
    results.forEach((r, i) => {
      if (r.status !== "fulfilled") { console.error(`Failed to parse annotations (${files[i].name}):`, r.reason); return; }
      const p = r.value;
      if (p.kind === "connections") conns.push({ name: files[i].name, connections: p.connections });
      else if (p.kind === "colors") {
        if (p.skipped) console.warn(`${files[i].name}: ${p.skipped} colour key rows skipped (no column or not a colour)`);
        keys.push({ id: `${files[i].name}:${stamp}:${i}`, name: files[i].name, entries: p.entries });
      }
      else added.push({ name: files[i].name, rows: p.rows, columns: p.columns, note: p.note });
    });
    if (added.length) setAnnotationFiles(prev => [...prev, ...added]);
    if (conns.length) setConnectionFiles(prev => [...prev, ...conns]);
    if (keys.length) setColorKeyFiles(prev => [...prev, ...keys]);
  };

  // Apply newly loaded colour keys: category colours and continuous ring
  // colours of matching columns (multi-column rings pick them up when added).
  useEffect(() => {
    const fresh = colorKeyFiles.filter(f => !appliedColorKeys.current.has(f.id));
    if (!fresh.length) return;
    for (const f of fresh) appliedColorKeys.current.add(f.id);
    const km = new Map<string, Map<string, string>>();
    for (const f of fresh) for (const e of f.entries) {
      if (!km.has(e.column)) km.set(e.column, new Map());
      km.get(e.column)!.set(e.value, e.color);
    }
    setColorMaps(prev => {
      let changed = false;
      const next = new Map(prev);
      for (const [col, m] of km) {
        const cur = prev.get(col);
        if (!cur) continue;
        const upd = new Map(cur);
        for (const [v, c] of m) if (upd.has(v) && upd.get(v) !== c) { upd.set(v, c); changed = true; }
        next.set(col, upd);
      }
      return changed ? next : prev;
    });
    setTrackConfig(prev => prev.map(t => {
      if (!isColumnRing(t) || t.type !== "continuous") return t;
      const cont = keyedContStyle(t, km.get(t.key));
      return cont ? { ...t, cont } : t;
    }));
  }, [colorKeyFiles]);

  const removeAnnotationFile = (idx: number) => {
    setAnnotationFiles(prev => prev.filter((_, i) => i !== idx));
  };

  // ==========================================================
  // Annotation search — find leaves by the value of one column
  // ==========================================================

  const annSearchTrack = columnRings.find(t => t.key === annSearchKey) ?? null;

  // Switching column starts a blank query. (Done here rather than in an effect
  // on annSearchKey so a session load can restore key and query together.)
  const chooseAnnSearchKey = (key: string | null) => {
    setAnnSearchKey(key);
    setAnnSearchValues(new Set());
    setAnnSearchValueFilter("");
    setAnnSearchA("");
    setAnnSearchB("");
  };

  // Keep the chosen column valid as annotation files come and go.
  useEffect(() => {
    if (annSearchKey !== null && columnRings.some(t => t.key === annSearchKey)) return;
    chooseAnnSearchKey(columnRings[0]?.key ?? null);
  }, [columnRings, annSearchKey]);

  // Distinct values (with leaf counts) of a categorical column among the tree's
  // leaves; only computed while the search section is open.
  const annSearchIsCategorical = annSearchTrack?.type === "categorical";
  const annSearchValueCounts = useMemo((): Array<[string, number]> => {
    if (!tree || !annSearchKey || !annSearchIsCategorical || !sectionOpen.annSearch) return [];
    const counts = new Map<string, number>();
    for (const id of tree.leaves) {
      const v = cellValue(annotations.get(tree.nodes[id].name || ""), annSearchKey);
      const k = v === "" ? NO_VALUE : v;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }, [tree, annotations, annSearchKey, annSearchIsCategorical, sectionOpen.annSearch]);

  // Checklist rows: values matching the text filter (capped), plus any ticked
  // values no longer present in the tree so they can still be unticked.
  const ANN_LIST_MAX = 500;
  const annValueRows = useMemo(() => {
    const q = annSearchValueFilter.trim().toLowerCase();
    const label = (v: string) => (v === NO_VALUE ? "(no value)" : v.toLowerCase());
    const rows: Array<[string, number]> = [];
    let total = 0;
    const present = new Set<string>();
    for (const e of annSearchValueCounts) {
      present.add(e[0]);
      if (q && !label(e[0]).includes(q)) continue;
      total++;
      if (rows.length < ANN_LIST_MAX) rows.push(e);
    }
    for (const v of annSearchValues) {
      if (present.has(v) || (q && !label(v).includes(q))) continue;
      total++;
      rows.push([v, 0]);
    }
    return { rows, total };
  }, [annSearchValueCounts, annSearchValueFilter, annSearchValues]);

  // Memoised so hover re-renders (every canvas mousemove) skip these rows.
  const annSearchColors = annSearchKey ? colorMaps.get(annSearchKey) : undefined;
  const annValueListEl = useMemo(() => (
    <div className="ann-value-list">
      {annValueRows.rows.map(([v, count]) => (
        <label key={v} className="ann-value-item">
          <input
            type="checkbox"
            checked={annSearchValues.has(v)}
            onChange={(e) => setAnnSearchValues(prev => {
              const next = new Set(prev);
              if (e.target.checked) next.add(v); else next.delete(v);
              return next;
            })}
          />
          {v !== NO_VALUE && annSearchColors?.get(v) && (
            <span className="ann-value-swatch" style={{ background: annSearchColors.get(v) }} />
          )}
          <span className="ann-value-name" title={v === NO_VALUE ? "(no value)" : v}>{v === NO_VALUE ? <em>(no value)</em> : v}</span>
          <span className="note">{count.toLocaleString()}</span>
        </label>
      ))}
      {annValueRows.total > annValueRows.rows.length && (
        <div className="note" style={{ padding: "2px 6px" }}>
          … {(annValueRows.total - annValueRows.rows.length).toLocaleString()} more — type to narrow the list
        </div>
      )}
    </div>
  ), [annValueRows, annSearchValues, annSearchColors]);

  const annSearchNumRange = useMemo(() => {
    if (!tree || !annSearchKey || annSearchTrack?.type !== "continuous") return null;
    let lo = Infinity, hi = -Infinity;
    for (const id of tree.leaves) {
      const v = cellValue(annotations.get(tree.nodes[id].name || ""), annSearchKey);
      if (v.trim() === "") continue;
      const n = Number(v);
      if (isNaN(n)) continue;
      if (n < lo) lo = n;
      if (n > hi) hi = n;
    }
    return isFinite(lo) ? { lo, hi } : null;
  }, [tree, annotations, annSearchKey, annSearchTrack?.type]);

  const annFilter = useMemo((): AnnotationFilter | null => {
    if (!annSearchTrack) return null;
    if (annSearchTrack.type === "categorical") {
      if (annSearchValues.size === 0) return null;
      return { kind: "categorical", key: annSearchTrack.key, values: annSearchValues, invert: annSearchInvert };
    }
    const a = parseFloat(annSearchA), b = parseFloat(annSearchB);
    if (isNaN(a) || (annSearchOp === "between" && isNaN(b))) return null;
    return { kind: "continuous", key: annSearchTrack.key, op: annSearchOp, a, b: isNaN(b) ? a : b, invert: annSearchInvert };
  }, [annSearchTrack?.key, annSearchTrack?.type, annSearchValues, annSearchOp, annSearchA, annSearchB, annSearchInvert]);

  // Matching leaf ids (display order) plus a per-node flag for O(1) lookups while drawing.
  const annMatches = useMemo(() => {
    if (!tree || !annFilter) return null;
    const ids = findMatchingLeaves(tree, annotations, annFilter);
    const flag = new Uint8Array(tree.nodes.length);
    for (const id of ids) flag[id] = 1;
    return { ids, flag };
  }, [tree, annotations, annFilter]);

  // For each leaf (by leafIndex), the collapsed clade drawn in its place, or -1.
  // Same top-down rule as draw()'s skipNode: the first collapsed node met from
  // the root (excluding the root) stands for its whole clade.
  const collapsedRepByLeaf = useMemo(() => {
    if (!tree || collapsedNodes.size === 0) return null;
    const rep = new Int32Array(tree.leaves.length).fill(-1);
    const stack = [tree.root];
    while (stack.length) {
      const id = stack.pop()!;
      const nd = tree.nodes[id];
      if (id !== tree.root && collapsedNodes.has(id)) {
        for (let i = nd.L; i < nd.R; i++) rep[i] = id;
        continue;
      }
      for (const ch of nd.children) stack.push(ch);
    }
    return rep;
  }, [tree, collapsedNodes]);

  // Prev/Next targets: matches in leaf order, with matches inside a collapsed
  // clade replaced by that clade (once), since those leaves aren't drawn.
  // matchReps: the collapsed clades that contain at least one match.
  const annStepTargets = useMemo(() => {
    const targets: number[] = [];
    const matchReps = new Set<number>();
    let inCollapsed = 0;
    if (!tree || !annMatches) return { targets, matchReps, inCollapsed };
    for (const id of annMatches.ids) {
      const rep = collapsedRepByLeaf ? collapsedRepByLeaf[tree.nodes[id].leafIndex] : -1;
      if (rep >= 0) { inCollapsed++; matchReps.add(rep); }
      const t = rep >= 0 ? rep : id;
      if (targets[targets.length - 1] !== t) targets.push(t);
    }
    return { targets, matchReps, inCollapsed };
  }, [tree, annMatches, collapsedRepByLeaf]);

  useEffect(() => { setAnnMatchCursor(-1); }, [annStepTargets]);

  // ==========================================================
  // Legend model
  // ==========================================================

  // Categories present among the tree's current leaves, per categorical track.
  const catTrackKeysSig = columnRings.filter(t => t.type === "categorical").map(t => t.key).join("\x00");
  const presentCategories = useMemo(() => {
    const m = new Map<string, Set<string>>();
    if (!tree || !catTrackKeysSig) return m;
    const keys = catTrackKeysSig.split("\x00");
    for (const k of keys) m.set(k, new Set());
    for (const id of tree.leaves) {
      const row = annotations.get(tree.nodes[id].name || "");
      if (!row) continue;
      for (const k of keys) {
        const v = cellValue(row, k);
        if (v !== "") m.get(k)!.add(v);
      }
    }
    return m;
  }, [tree, annotations, catTrackKeysSig]);

  // Support per node (0–1) for the chosen value; names for each value.
  const supportCount = tree?.supportCount ?? 0;
  const supportIdx = supportCount ? clamp(supportIndex ?? supportCount - 1, 0, supportCount - 1) : 0;
  const nodeSupport = useMemo(
    () => (tree ? tree.nodes.map(nd => supportValue(tree, nd, supportIdx)) : []),
    [tree, supportIdx]
  );
  const treeHasSupport = useMemo(() => nodeSupport.some(v => v !== undefined), [nodeSupport]);
  const supportGuess = useMemo(() => guessSupportNames(supportCount, tree?.supportScale ?? []), [tree, supportCount]);
  const supportNameList = useMemo(() => {
    const user = supportNames.split("/").map(n => n.trim());
    return supportGuess.map((g, i) => user[i] || g);
  }, [supportGuess, supportNames]);
  const fmtSupport = (v: number) => (Number.isFinite(v) ? String(v) : "–");
  /** Branch label: the chosen value as written in the tree, or all of them. */
  const supportLabel = (nd: Node) =>
    supportLabelsAll ? (nd.supports ?? []).map(fmtSupport).join("/") : fmtSupport(nd.supports?.[supportIdx] ?? NaN);
  // Coloured Ranges → "From a column": uniform clades of a categorical column.
  const cladesFromColumn = useMemo(() => {
    if (!tree || !cladeCol) return null;
    return uniformClades(tree, id => {
      const v = annotations.get(tree.nodes[id].name || "")?.[cladeCol];
      return v === undefined || v === null || v === "" ? null : String(v);
    }, cladeMin);
  }, [tree, annotations, cladeCol, cladeMin]);

  /** "SH-aLRT 92.7 · aBayes 0.995 · UFBoot 93" (tooltips, selection info). */
  const supportText = (nd: Node) =>
    (nd.supports ?? []).map((v, i) => (supportCount > 1 ? `${supportNameList[i] ?? `Value ${i + 1}`} ${fmtSupport(v)}` : fmtSupport(v))).join(" · ");

  // Numeric stats for every column (drive value scales) and one painter per
  // ring — shared by all canvas and SVG renderers and by the legend.
  // Sorted: reordering rings must not trigger a full re-scan of the rows.
  const trackKeysSig = columnRings.map(t => t.key).sort().join("\x00");
  const numStats = useMemo(
    () => numericStats(annotations.values(), trackKeysSig ? trackKeysSig.split("\x00") : []),
    [annotations, trackKeysSig]
  );
  // Hover lines for one leaf's annotation row: every visible ring's value(s).
  const ringTooltipLines = (row: AnnotationRow | undefined): string[] => {
    const lines: string[] = [];
    for (const t of trackConfig) {
      if (!t.visible) continue;
      if (isColumnRing(t)) { lines.push(`${t.label}: ${row?.[t.key] || "N/A"}`); continue; }
      const m = ringModule(t);
      if (m.tooltip) lines.push(...m.tooltip(t, row, ringInfo));
      else for (const fk of t.fields ?? []) lines.push(`${columnLabel(fk)}: ${row?.[fk] || "N/A"}`);
    }
    return lines;
  };

  // Display name of a column: its ring's label (or the key).
  const columnLabel = (key: string) => columnRings.find(t => t.key === key)?.label ?? key;

  // Every annotation row (stable identity per annotation change) and the
  // context ring modules use for legends, tooltips and data-dependent widths.
  const annotationRows = useMemo(() => [...annotations.values()], [annotations]);
  const ringInfo = { stats: numStats, colorMaps, columnLabel, rows: annotationRows, fontScale: optFontScale };

  // ==========================================================
  // Tree decorations from annotation columns
  // ==========================================================

  // Named nodes (leaves + named internal nodes) and rows attached to clades ("A|B" ids).
  const decorNodeIndex = useMemo(() => (tree ? nodeNameIndex(tree) : new Map<string, number>()), [tree]);
  const internalRows = useMemo(
    () => (tree ? internalNodeRows(tree, annotationRows, decorNodeIndex) : new Map<number, AnnotationRow>()),
    [tree, annotationRows, decorNodeIndex]
  );
  const leafRow = (leafId: number) => (tree ? annotations.get(tree.nodes[leafId].name || "") : undefined);
  const nodeRow = (id: number) => (tree && tree.nodes[id].isLeaf ? leafRow(id) : internalRows.get(id));

  // Colour of a cell in column `key`: its category colour, or (numbers) its ring's gradient.
  const columnColorFn = (key: string | null): ((row: AnnotationRow | undefined) => string | null) | null => {
    if (!key) return null;
    const ring = columnRings.find(t => t.key === key);
    if (!ring) return null;
    const asGradient = ring.type === "continuous" ? { ...ring, cont: { ...contStyle(ring), mode: "gradient" as const } } : ring;
    const paint = makeTrackPainter(asGradient, colorMaps.get(key), numStats);
    return (row) => paint(row)?.color ?? null;
  };

  // ---- Leaf markers ----
  // Shapes given in colour keys (shape column), by column and value.
  const colorKeyShapes = useMemo(() => {
    const m = new Map<string, Map<string, ShapeKind>>();
    for (const f of colorKeyFiles) for (const e of f.entries) {
      const sh = parseShape(e.shape);
      if (!sh) continue;
      if (!m.has(e.column)) m.set(e.column, new Map());
      m.get(e.column)!.set(e.value, sh);
    }
    return m;
  }, [colorKeyFiles]);
  // Leaves and clade rows matching each rule (with their value), in leaf order.
  const markerHits = useMemo(() => {
    const out = new Map<string, Array<{ id: number; value: string }>>();
    if (!tree) return out;
    for (const rule of decor.markers) {
      const hits: Array<{ id: number; value: string }> = [];
      const test = (id: number, row: AnnotationRow | undefined) => {
        if (!markerMatches(rule, row)) return;
        const v = rule.column ? row?.[rule.column] : "";
        hits.push({ id, value: v === null || v === undefined ? "" : String(v).trim() });
      };
      for (const id of tree.leaves) test(id, annotations.get(tree.nodes[id].name || ""));
      if (rule.column) for (const [id, row] of internalRows) test(id, row);
      out.set(rule.id, hits);
    }
    return out;
  }, [tree, annotations, internalRows, decor.markers]);
  /** Marker shape for a value: the rule's shape, or per value (rule → colour key → a default cycle). */
  const markerShape = (rule: MarkerRule, value: string, row?: AnnotationRow): ShapeKind => {
    if (rule.shapeColumn) {
      const raw = row?.[rule.shapeColumn];
      const sh = parseShape(raw === null || raw === undefined ? "" : String(raw));
      if (sh) return sh;
    }
    if (!rule.shapeByValue) return rule.shape;
    const given = rule.shapes[value] ?? (rule.column ? colorKeyShapes.get(rule.column)?.get(value) : undefined);
    if (given) return given;
    const cats = rule.column ? [...(colorMaps.get(rule.column)?.keys() ?? [])] : [];
    const i = Math.max(0, cats.indexOf(value));
    return DEFAULT_SHAPES[i % DEFAULT_SHAPES.length];
  };
  const markerColor = (rule: MarkerRule): ((row: AnnotationRow | undefined) => string) => {
    if (rule.colorColumn) {
      const fn = columnColorFn(rule.colorColumn);
      return (row) => fn?.(row) ?? rule.color ?? "#333333";
    }
    if (rule.color) return () => rule.color!;
    const fn = rule.column ? columnColorFn(rule.column) : null;
    return (row) => fn?.(row) ?? "#333333";
  };
  /** The first matching row for each value (legend / editor swatches with shape or colour columns). */
  const markerFirstRows = (rule: MarkerRule): Map<string, AnnotationRow | undefined> => {
    const m = new Map<string, AnnotationRow | undefined>();
    for (const h of markerHits.get(rule.id) ?? []) if (!m.has(h.value)) m.set(h.value, nodeRow(h.id));
    return m;
  };
  /** Values a rule's leaves carry, in category order (legend, per-value shape list). */
  const markerValues = (rule: MarkerRule): string[] => {
    const present = new Set((markerHits.get(rule.id) ?? []).map(h => h.value).filter(v => v !== ""));
    const order = rule.column ? [...(colorMaps.get(rule.column)?.keys() ?? [])] : [];
    return [...order.filter(v => present.has(v)), ...[...present].filter(v => !order.includes(v))];
  };

  // Branch colours by column (null = not set).
  const decorBranchColors = useMemo(() => {
    if (!tree || !decor.branchColorBy) return null;
    const f = columnColorFn(decor.branchColorBy);
    if (!f) return null;
    return computeNodeColors(tree, leafRow, internalRows, f, decor.branchColorMode);
  }, [tree, decor.branchColorBy, decor.branchColorMode, internalRows, annotations, columnRings, colorMaps, numStats]);

  // Per-node branch width. Taper: width ∝ (cladeSize/N)^0.3, min 0.5×; optionally
  // scaled 1–3× by a numeric column (leaves and clade rows).
  const nodeWidthPx = useMemo(() => {
    if (!tree) return new Float32Array(0);
    const { nodes, leaves } = tree;
    const N_leaves = leaves.length || 1;
    const arr = new Float32Array(nodes.length);
    for (let i = 0; i < nodes.length; i++) {
      const nd = nodes[i];
      arr[i] = optTaperBranches
        ? optBranchThickness * Math.max(0.5, Math.pow((nd.R - nd.L) / N_leaves, 0.3))
        : optBranchThickness;
    }
    const wcol = decor.branchWidthBy;
    const st = wcol ? numStats.get(wcol) : undefined;
    if (wcol && st && st.count > 0 && st.max > 0) {
      for (let i = 0; i < nodes.length; i++) {
        const v = Number(nodes[i].isLeaf ? annotations.get(nodes[i].name || "")?.[wcol] : internalRows.get(i)?.[wcol]);
        if (Number.isFinite(v) && v > 0) arr[i] *= 1 + 2 * Math.min(1, v / st.max);
      }
    }
    return arr;
  }, [tree, optTaperBranches, optBranchThickness, decor.branchWidthBy, numStats, annotations, internalRows]);

  // Leaf label decorations.
  const decorLabelColorFn = useMemo(() => columnColorFn(decor.labelColorBy), [decor.labelColorBy, columnRings, colorMaps, numStats]);
  const decorLabelBgFn = useMemo(() => columnColorFn(decor.labelBgBy), [decor.labelBgBy, columnRings, colorMaps, numStats]);
  const labelText = (leafId: number, name: string) => {
    if (!decor.labelRenameBy) return name;
    const v = leafRow(leafId)?.[decor.labelRenameBy];
    return v === undefined || v === null || v === "" ? name : String(v);
  };
  const labelStyle = (leafId: number) => {
    if (!decor.labelStyleBy) return null;
    const st = labelStyleOf(leafRow(leafId)?.[decor.labelStyleBy]);
    return st.bold || st.italic ? st : null;
  };

  // Connections resolved to node ids.
  const resolvedConnections = useMemo(() => {
    const out: Array<{ a: number; b: number; c: Connection; width: number }> = [];
    if (!tree) return out;
    for (const f of connectionFiles) {
      // Weights are relative: drawn 0.5–3× the default width across the file's range.
      let maxW = 0;
      for (const c of f.connections) if (c.weight !== undefined && c.weight > maxW) maxW = c.weight;
      for (const c of f.connections) {
        const a = resolveNodeRef(tree, decorNodeIndex, c.source), b = resolveNodeRef(tree, decorNodeIndex, c.target);
        if (a === null || b === null) continue;
        const w = c.width ?? (c.weight !== undefined && maxW > 0 ? decor.connWidth * (0.5 + 2.5 * Math.max(0, c.weight) / maxW) : decor.connWidth);
        out.push({ a, b, c, width: Math.max(0.25, w) });
      }
    }
    return out;
  }, [tree, connectionFiles, decorNodeIndex, decor.connWidth]);

  // Largest row total over the node-pie columns (pies sized by total).
  const pieMaxTotal = useMemo(() => {
    let maxTotal = 0;
    if (!decor.pieScaled || !decor.pieFields.length) return 0;
    for (const row of annotationRows) {
      let t = 0;
      for (const fk of decor.pieFields) { const n = Number(row[fk]); if (Number.isFinite(n) && n > 0) t += n; }
      if (t > maxTotal) maxTotal = t;
    }
    return maxTotal;
  }, [annotationRows, decor.pieFields, decor.pieScaled]);

  // Drop decoration settings that point at columns which no longer exist.
  useEffect(() => {
    const has = (k: string | null) => k === null || columnRings.some(t => t.key === k);
    const keys = ["branchColorBy", "branchWidthBy", "labelColorBy", "labelBgBy", "labelRenameBy", "labelStyleBy", "symbolBy"] as const;
    const bad = keys.filter(k => !has(decor[k]));
    const pies = decor.pieFields.filter(k => has(k));
    if (bad.length || pies.length !== decor.pieFields.length) {
      setDecor(d => {
        const next = { ...d, pieFields: d.pieFields.filter(k => has(k)) };
        for (const k of bad) next[k] = null;
        return next;
      });
    }
  }, [columnRings]);

  // Every possible legend section with all of its entries, in the user's
  // order (legendOrder / legendEntryOrder). Exclusion, hidden entries and the
  // entry cap are applied afterwards in legendModel; the panel lists this.
  const legendCatalog = useMemo((): LegendSection[] => {
    if (!tree) return [];
    const text = (id: string, fallback: string) => legendLabels[id] ?? fallback;
    const sections: LegendSection[] = [];
    const colLabel = columnLabel;

    // One section per visible annotation ring.
    if (showTracks) {
      for (const t of trackConfig) {
        if (!t.visible) continue;
        const sid = `track:${t.key}`;
        if (!isColumnRing(t)) {
          // Multi-column rings describe themselves; their swatch entries can be reordered too.
          const secs = ringModule(t).legend?.(t, ringInfo) ?? [];
          for (const sec of secs) {
            // The main section's title is the ring name (renamed via the ring); sub-sections and entries take legend overrides.
            const title = sec.id === sid ? sec.title : text(sec.id, sec.title);
            sections.push(sec.kind === "swatches"
              ? { ...sec, title, entries: applyOrder(sec.entries.map(e => ({ ...e, label: text(e.id, e.label) })), e => e.id, legendEntryOrder[sec.id]) }
              : { ...sec, title });
          }
          continue;
        }
        if (t.type === "categorical") {
          const cmap = colorMaps.get(t.key);
          if (!cmap) continue;
          const present = legendOnlyPresent ? presentCategories.get(t.key) : undefined;
          const shade = activeShade(t, numStats);
          let note: string | undefined;
          if (shade) {
            const sc = makeValueScale(shade, numStats.get(shade.by));
            const { lo, hi } = scaleLabel(sc);
            note = `shaded by ${colLabel(shade.by)}: ${lo} – ${hi}${sc.log ? ` (${logBaseName(sc.base)})` : ""}`;
          }
          const entries: LegendEntry[] = [...cmap]
            .filter(([cat]) => !present || present.has(cat))
            .map(([cat, color]) => {
              const id = `${sid}\x00${cat}`;
              const edit: LegendEditTarget = { type: "category", trackKey: t.key, category: cat };
              const stops = shade
                ? [{ color: shade.low[cat] ?? DEFAULT_SHADE_LOW, opacity: 1 }, { color, opacity: 1 }]
                : undefined;
              return { id, label: text(id, cat), color, fillAlpha: 1, stops, edit };
            });
          sections.push({ id: sid, title: t.label, note, kind: "swatches", entries: applyOrder(entries, e => e.id, legendEntryOrder[sid]), more: 0 });
        } else {
          const cs = contStyle(t);
          const sc = makeValueScale(cs, numStats.get(t.key));
          const { lo, hi } = scaleLabel(sc);
          sections.push({
            id: sid, title: t.label, kind: "ramp", min: lo, max: hi,
            style: cs.mode, color: cs.barColor,
            stops: cs.mode === "gradient" ? cs.stops.map(color => ({ color, opacity: 1 })) : undefined,
            note: sc.log ? `${logBaseName(sc.base)} scale` : undefined,
            ticks: scaleTicks(sc),
          });
        }
      }
    }

    // Coloured ranges, merged by label + colour.
    if (ranges.length > 0) {
      const groups = new Map<string, { label: string; color: string; indices: number[] }>();
      ranges.forEach((r, i) => {
        const label = r.label || `Node ${r.nodeId}`;
        const key = `${label}\x00${r.color}`;
        const g = groups.get(key);
        if (g) g.indices.push(i);
        else groups.set(key, { label, color: r.color, indices: [i] });
      });
      const entries: LegendEntry[] = [...groups].map(([key, g]) => {
        const edit: LegendEditTarget = { type: "ranges", indices: g.indices };
        return { id: rangeEntryId(g.label, g.color), label: g.label, color: g.color, fillAlpha: rangeDisplayMode === "background" ? rangeOpacity : 1, edit };
      });
      sections.push({ id: "ranges", title: text("ranges", "Coloured ranges"), kind: "swatches", entries: applyOrder(entries, e => e.id, legendEntryOrder["ranges"]), more: 0 });
    }

    // Node symbols: one entry per category (shape in its colour).
    const symRing = decor.symbolBy ? columnRings.find(t => t.key === decor.symbolBy) : undefined;
    if (decor.symbolBy && symRing && symRing.type === "continuous") {
      // Numeric symbol column: symbols use its gradient, so show that ramp.
      const cs = { ...contStyle(symRing), mode: "gradient" as const };
      const sc = makeValueScale(cs, numStats.get(symRing.key));
      const { lo, hi } = scaleLabel(sc);
      sections.push({
        id: "decor:symbols", title: text("decor:symbols", colLabel(decor.symbolBy)), kind: "ramp", min: lo, max: hi,
        style: "gradient", color: cs.barColor, stops: cs.stops.map(color => ({ color, opacity: 1 })),
        note: sc.log ? `${logBaseName(sc.base)} scale` : undefined, ticks: scaleTicks(sc),
      });
    } else if (decor.symbolBy) {
      const cmap = colorMaps.get(decor.symbolBy);
      const sid = "decor:symbols";
      const entries: LegendEntry[] = cmap
        ? [...cmap].map(([cat, color]) => ({ id: `${sid}\x00${cat}`, label: text(`${sid}\x00${cat}`, cat), color, fillAlpha: 1, shape: decor.symbolShape, hollow: !decor.symbolFilled }))
        : [{ id: `${sid}\x00all`, label: text(`${sid}\x00all`, colLabel(decor.symbolBy)), color: "#333", fillAlpha: 1, shape: decor.symbolShape, hollow: !decor.symbolFilled }];
      sections.push({ id: sid, title: text(sid, colLabel(decor.symbolBy)), kind: "swatches", entries: applyOrder(entries, e => e.id, legendEntryOrder[sid]), more: 0 });
    }
    // Leaf markers: one section per visible rule.
    for (const rule of decor.markers) {
      if (!rule.visible || !(markerHits.get(rule.id)?.length)) continue;
      const sid = `decor:marker:${rule.id}`;
      const title = text(sid, rule.label || (rule.column ? colLabel(rule.column) : "Leaf markers"));
      const ring = rule.column ? columnRings.find(t => t.key === rule.column) : undefined;
      if (!rule.color && ring && ring.type === "continuous") {
        const cs = { ...contStyle(ring), mode: "gradient" as const };
        const sc = makeValueScale(cs, numStats.get(ring.key));
        const { lo, hi } = scaleLabel(sc);
        sections.push({ id: sid, title, kind: "ramp", min: lo, max: hi, style: "gradient", color: cs.barColor,
          stops: cs.stops.map(color => ({ color, opacity: 1 })), ticks: scaleTicks(sc) });
        continue;
      }
      const byValue = rule.column && (rule.shapeByValue || !rule.color || rule.shapeColumn || rule.colorColumn);
      const firstRows = markerFirstRows(rule);
      const colorOf = markerColor(rule);
      const entries: LegendEntry[] = byValue
        ? markerValues(rule).map(v => ({ id: `${sid}\x00${v}`, label: text(`${sid}\x00${v}`, v), color: colorOf(firstRows.get(v)),
            fillAlpha: 1, shape: markerShape(rule, v, firstRows.get(v)), hollow: !rule.filled }))
        : [{ id: `${sid}\x00all`, label: text(`${sid}\x00all`, rule.label || (rule.column ? colLabel(rule.column) : "Marked leaves")),
            color: rule.color ?? "#333333", fillAlpha: 1, shape: rule.shape, hollow: !rule.filled }];
      sections.push({ id: sid, title, kind: "swatches", entries: applyOrder(entries, e => e.id, legendEntryOrder[sid]), more: 0 });
    }
    // Node pies: one swatch per field.
    if (decor.pieFields.length) {
      const sid = "decor:pies";
      const entries: LegendEntry[] = decor.pieFields.map((fk, i) => ({
        id: `${sid}\x00${fk}`, label: text(`${sid}\x00${fk}`, colLabel(fk)), color: FIELD_PALETTE[i % FIELD_PALETTE.length], fillAlpha: 1, shape: "circle" as const,
      }));
      sections.push({ id: sid, title: text(sid, "Node pie charts"), kind: "swatches", entries: applyOrder(entries, e => e.id, legendEntryOrder[sid]), more: 0 });
    }

    if (optSupportColouring && treeHasSupport) {
      const fmt = (v: number) => (supportAsPercent ? v.toFixed(0) : String(+v.toFixed(2)));
      // Stepped legend: evenly spaced values between the lowest and highest stop (e.g. 0, 25, 50, 75, 100).
      const sid = "support";
      const vals = supportStops.map(st => st.v);
      const lo = Math.min(...vals), hi = Math.max(...vals);
      const steps = Math.max(2, supportLegendSteps);
      const entries: LegendEntry[] = Array.from({ length: steps }, (_, i) => {
        const v = lo + ((hi - lo) * i) / (steps - 1);
        const stopIdx = supportStops.findIndex(st => Math.abs(st.v - v) < 1e-9 * Math.max(1, Math.abs(hi - lo)));
        return {
          id: `${sid}\x00${i}`, label: fmt(v), color: supportColorAt(v), fillAlpha: 1,
          edit: stopIdx >= 0 ? { type: "support" as const, slot: stopIdx } : undefined,
        };
      });
      sections.push({
        id: sid, title: text(sid, supportCount > 1 ? `Branch support (${supportNameList[supportIdx]})` : "Branch support"),
        kind: "swatches", entries, more: 0,
      });
    }

    return applyOrder(sections, sec => sec.id, legendOrder);
  }, [
    tree, legendLabels, legendOnlyPresent, legendOrder, legendEntryOrder,
    showTracks, trackConfig, colorMaps, presentCategories, numStats, annotationRows, columnRings,
    decor.symbolBy, decor.symbolShape, decor.symbolFilled, decor.pieFields, decor.markers, markerHits, colorKeyShapes,
    ranges, rangeDisplayMode, rangeOpacity,
    optSupportColouring, treeHasSupport, supportAsPercent,
    supportStops, supportLegendSteps,
    supportCount, supportNameList, supportIdx,
  ]);

  // What the legend actually draws: included sections, visible entries, capped.
  const legendModel = useMemo((): LegendModel | null => {
    if (!tree || !legendShow) return null;
    const sections: LegendSection[] = [];
    for (const sec of legendCatalog) {
      if (legendExcluded.has(sec.id)) continue;
      if (sec.kind !== "swatches") { sections.push(sec); continue; }
      const shown = sec.entries.filter(e => !legendHiddenEntries.has(e.id));
      if (!shown.length) continue;
      const entries = shown.slice(0, LEGEND_MAX_ENTRIES);
      sections.push({ ...sec, entries, more: (sec.more ?? 0) + shown.length - entries.length });
    }
    return { title: legendTitle, sections };
  }, [tree, legendShow, legendCatalog, legendExcluded, legendHiddenEntries, legendTitle]);

  // ==========================================================
  // Colouring helpers
  // ==========================================================

  /** Colour for a support value (0–1); thresholds are in display units (% or 0–1). */
  function supportColor(val: number): string {
    return supportColorAt(supportAsPercent ? val * 100 : val);
  }

  /** Same, for a value already in display units (also used by the legend). Piecewise-linear through the stops. */
  function supportColorAt(u: number): string {
    const st = [...supportStops].sort((a, b) => a.v - b.v);
    if (!st.length) return optBranchColor;
    if (u <= st[0].v) return st[0].c;
    for (let k = 1; k < st.length; k++) {
      if (u <= st[k].v) {
        const d = st[k].v - st[k - 1].v;
        return lerpColor(st[k - 1].c, st[k].c, d > 0 ? (u - st[k - 1].v) / d : 0);
      }
    }
    return st[st.length - 1].c;
  }

  /** Resample the gradient to n stops evenly spaced between its lowest and highest value. */
  function resizeSupportStops(n: number) {
    n = Math.max(2, Math.min(12, Math.round(n) || 2));
    setSupportStops((cur) => {
      if (n === cur.length) return cur;
      const vals = cur.map(x => x.v);
      const lo = Math.min(...vals), hi = Math.max(...vals);
      const sorted = [...cur].sort((a, b) => a.v - b.v);
      const colAt = (u: number) => {
        if (u <= sorted[0].v) return sorted[0].c;
        for (let k = 1; k < sorted.length; k++) if (u <= sorted[k].v) {
          const d = sorted[k].v - sorted[k - 1].v;
          return lerpColor(sorted[k - 1].c, sorted[k].c, d > 0 ? (u - sorted[k - 1].v) / d : 0);
        }
        return sorted[sorted.length - 1].c;
      };
      return Array.from({ length: n }, (_, i) => {
        const v = lo + ((hi - lo) * i) / (n - 1);
        return { v: +v.toFixed(4), c: colAt(v) };
      });
    });
  }

  const getEffectiveTrackWidth = useCallback(() => {
    if (!showTracks) return 0;
    return d3.sum(
      trackConfig.filter((t) => t.visible),
      (t) => ringWidth(t, ringInfo) + trackGap(t)
    );
  }, [trackConfig, showTracks, ringInfo]);

  // ==========================================================
  // Track positioning helpers (auto/manual)
  // ==========================================================

  // World units per track-height px in radial layouts. Rings that zoom with
  // the tree are laid out in world units; otherwise their width stays fixed
  // on screen, so the world-space thickness shrinks as you zoom in.
  function trackWorldScale(): number {
    return tracksZoomWithTree ? 1 : 1 / gZoom;
  }

  // Scale bar geometry (shared by canvas draw and SVG export): a round branch
  // length whose bar is 50-200px, or null when there is no phylogram scale.
  function scaleBarSpec(W: number, H: number, maxX: number, trackWidth: number): { barLen: number; barPx: number; label: string } | null {
    if (!phylogram) return null;
    let pxPerUnit = 0;
    if (layout === "rect") {
      pxPerUnit = computeRectSx(W, maxX, trackWidth);
    } else {
      const R = Math.min(W, H) * CIRC_RADIUS_FRACTION;
      const rScale = layout === "unrooted" && unrootedLayout
        ? R / (unrootedLayout.maxR || 1)
        : R / (maxX || 1);
      pxPerUnit = rScale * gZoom;
    }
    if (!(pxPerUnit > 0)) return null;
    const rawLen = 100 / pxPerUnit;
    const mag = Math.pow(10, Math.floor(Math.log10(rawLen)));
    let barLen = mag;
    for (const m of [1, 2, 5, 10]) {
      const candidate = mag * m;
      if (candidate * pxPerUnit >= 50 && candidate * pxPerUnit <= 200) { barLen = candidate; break; }
    }
    const label = barLen < 0.01 ? barLen.toExponential(1) : barLen < 1 ? barLen.toPrecision(2) : String(barLen);
    return { barLen, barPx: barLen * pxPerUnit, label };
  }

  // Computes the horizontal pixels-per-branch-length-unit for the rect layout.
  // In auto mode (hSpan === 0) the tree is sized to leave room for tracks + labels
  // so that both are always visible regardless of vertical zoom.
  function computeRectSx(W: number, maxX: number, trackWidth: number): number {
    const labelW = showLeafLabels ? LABEL_RESERVE_PX : 0;
    // 6px gap keeps leaf tips from touching the screen-space overlay
    const reserve = trackWidth + labelW + 6;
    if (hSpan > 0 && phylogram) return (W - 2 * PADDING - reserve) / hSpan;
    const treeAreaWidth = Math.max(50, W - 2 * PADDING - reserve);
    return maxX > 0 ? treeAreaWidth / maxX : treeAreaWidth;
  }

  // Track start position is simply the right edge of the tree plus an optional
  // manual offset — no need to scan visible leaves since sx already reserves space.
  function computeRectTrackStartX(W: number, sx: number, maxX: number): number {
    return -W / 2 + PADDING + sx * maxX + trackOffset;
  }

  function computeCircularTrackRadii(
    W: number,
    H: number,
    rectLayout: { coords: any[]; maxX: number },
    R: number,
    N: number,
    effectiveTrackWidth: number
  ): { trackStartRadius: number; trackOuterRadius: number } {
    const { coords, maxX } = rectLayout;
    const globalBaseRadius = R;
    const trackWorldWidth = effectiveTrackWidth * trackWorldScale();

    if (!showTracks || trackOffsetMode === "manual" || tracksZoomWithTree) {
      const trackStartRadius = globalBaseRadius + trackOffset;
      return { trackStartRadius, trackOuterRadius: trackStartRadius + trackWorldWidth };
    }

    // AUTO: hug the outermost visible leaf radius
    let maxVisibleRadius = 0;
    const margin = 40;
    for (let i = 0; i < tree!.leaves.length; i++) {
      const leafId = tree!.leaves[i];
      const pRect = (coords as any)[leafId];
      if (!pRect) continue;
      const polar = rectToPolar(
        maxX > 0 ? pRect.x / maxX : 0,
        pRect.y,
        N,
        R,
        rotation,
        arc
      );
      const xScreen = W / 2 + offset.x + gZoom * polar.x;
      const yScreen = H / 2 + offset.y + gZoom * polar.y;
      if (xScreen < -margin || xScreen > W + margin || yScreen < -margin || yScreen > H + margin) continue;
      if (polar.radius > maxVisibleRadius) maxVisibleRadius = polar.radius;
    }

    const baseRadius = maxVisibleRadius > 0 ? maxVisibleRadius : globalBaseRadius;
    const trackStartRadius = baseRadius + trackOffset;
    return { trackStartRadius, trackOuterRadius: trackStartRadius + trackWorldWidth };
  }

  // Per-node colour from coloured ranges in "branches" display mode
  // (largest range first, so the innermost range wins).
  function rangeBranchColors(tr: Tree): Map<number, string> {
    const m = new Map<number, string>();
    if (rangeDisplayMode !== "branches" || ranges.length === 0) return m;
    const sorted = [...ranges]
      .filter(r => tr.nodes[r.nodeId])
      .sort((a, b) => (tr.nodes[b.nodeId].R - tr.nodes[b.nodeId].L) - (tr.nodes[a.nodeId].R - tr.nodes[a.nodeId].L));
    for (const r of sorted) {
      const stk = [r.nodeId];
      while (stk.length) {
        const id = stk.pop()!;
        m.set(id, r.color);
        for (const ch of tr.nodes[id].children) stk.push(ch);
      }
    }
    return m;
  }

  // ---------------- Node decorations (connections, pies, symbols) ----------------
  // Drawn into a BandOut with an identity mapping (band u = screen y, v = screen x),
  // so canvas and SVG share the code. nodeScreen gives a node's screen point.
  function renderDecorations(
    out: BandOut,
    strokeCurve: (p: [number, number], q: [number, number], cp: [number, number] | null, color: string, width: number, dashed: boolean, alpha: number, cp2?: [number, number]) => void,
    nodeScreen: (id: number) => [number, number] | null,
    W: number, H: number, center: [number, number], mode: "rect" | "radial",
    leafFrom: number, leafTo: number,
    /** Approximate screen distance between neighbouring leaves (for level of detail). */
    leafPx: number,
    /** SVG export: draw every marker (no thinning). */
    exporting = false
  ) {
    if (!tree) return;
    const onScreen = (p: [number, number], m: number) => p[0] >= -m && p[0] <= W + m && p[1] >= -m && p[1] <= H + m;
    // A node hidden inside a collapsed clade is represented by that clade.
    const shown = (id: number): number | null => {
      let u: number | null = id;
      while (u !== null && nodeScreen(u) === null) u = tree.nodes[u].parent;
      return u;
    };

    // Connections (over the tree).
    if (decor.connShow && resolvedConnections.length) {
      for (const { a: a0, b: b0, c, width } of resolvedConnections) {
        const a = shown(a0), b = shown(b0);
        if (a === null || b === null) continue;
        const p = nodeScreen(a), q = nodeScreen(b);
        if (!p || !q) continue;
        const color = c.color || decor.connColor;
        if (a === b) {
          if (a0 !== b0) continue; // both ends inside the same collapsed clade
          // Self-connection: a teardrop loop pointing away from the centre / root.
          const r = 10;
          if (!onScreen(p, r * 3)) continue;
          let o: [number, number] = mode === "rect" ? [1, 0] : [p[0] - center[0], p[1] - center[1]];
          const ol = Math.hypot(o[0], o[1]) || 1;
          o = [o[0] / ol, o[1] / ol];
          const nrm: [number, number] = [-o[1], o[0]];
          strokeCurve(p, p,
            [p[0] + r * (2 * o[0] + 1.2 * nrm[0]), p[1] + r * (2 * o[1] + 1.2 * nrm[1])],
            color, width, !!c.dashed, decor.connOpacity,
            [p[0] + r * (2 * o[0] - 1.2 * nrm[0]), p[1] + r * (2 * o[1] - 1.2 * nrm[1])]);
          continue;
        }
        const cp = connectionControl(p, q, decor.connCurve, mode, center);
        const xs = [p[0], q[0], cp ? cp[0] : p[0]], ys = [p[1], q[1], cp ? cp[1] : p[1]];
        if (Math.max(...xs) < -20 || Math.min(...xs) > W + 20 || Math.max(...ys) < -20 || Math.min(...ys) > H + 20) continue;
        strokeCurve(p, q, cp, color, width, !!c.dashed, decor.connOpacity);
        if (decor.connArrows) {
          const from = cp ?? p;
          const ang = Math.atan2(q[1] - from[1], q[0] - from[0]);
          const L = 6 + width * 2;
          out.polyline([
            [q[1] - L * Math.sin(ang - 0.45), q[0] - L * Math.cos(ang - 0.45)],
            [q[1], q[0]],
            [q[1] - L * Math.sin(ang + 0.45), q[0] - L * Math.cos(ang + 0.45)],
          ], color, Math.max(1, width));
        }
      }
      out.flush();
    }

    // Nodes carrying data: leaves (rect: the visible rows), sampled so neighbouring
    // glyphs are about a glyph apart (level of detail), plus every clade row.
    const glyphPx = Math.max(decor.pieFields.length ? decor.pieRadius * 2 : 0, decor.symbolBy ? decor.symbolSize : 0, 1);
    const step = Math.max(1, Math.ceil((glyphPx * 0.9) / Math.max(1e-6, leafPx)));
    const dataNodes: number[] = [];
    for (let i = leafFrom - (leafFrom % step); i < leafTo; i += step) if (i >= 0) dataNodes.push(tree.leaves[i]);
    for (const id of internalRows.keys()) dataNodes.push(id);

    // Node pies.
    if (decor.pieFields.length) {
      const fields = decor.pieFields;
      const maxTotal = pieMaxTotal;
      const colors = fields.map((_, i) => FIELD_PALETTE[i % FIELD_PALETTE.length]);
      const cellPx = Math.max(2, decor.pieRadius * 1.6);
      const taken = new Set<number>();
      for (const id of dataNodes) {
        const row = nodeRow(id);
        if (!row) continue;
        const vals = fields.map(fk => { const n = Number(row[fk]); return Number.isFinite(n) && n > 0 ? n : 0; });
        const total = vals.reduce((x, y) => x + y, 0);
        if (!(total > 0)) continue;
        const p = nodeScreen(id);
        const r = decor.pieScaled && maxTotal > 0 ? Math.max(2, decor.pieRadius * Math.sqrt(total / maxTotal)) : decor.pieRadius;
        if (!p || !onScreen(p, r)) continue;
        const key = Math.floor(p[0] / cellPx) * 100003 + Math.floor(p[1] / cellPx);
        if (taken.has(key)) continue;
        taken.add(key);
        out.pie(p[1], p[0], r, vals, colors, "#ffffff", 0.75);
        out.flush(); // one pie at a time, so later pies cover earlier ones
      }
    }

    // Node symbols (thinned on a grid one symbol wide).
    if (decor.symbolBy) {
      const colorFn = columnColorFn(decor.symbolBy);
      const size = decor.symbolSize;
      const cell = Math.max(2, size * 0.9);
      const seen = new Set<number>();
      for (const id of dataNodes) {
        const row = nodeRow(id);
        const v = row?.[decor.symbolBy];
        if (v === undefined || v === null || v === "") continue;
        const p = nodeScreen(id);
        if (!p || !onScreen(p, size)) continue;
        const key = Math.floor(p[0] / cell) * 100003 + Math.floor(p[1] / cell);
        if (seen.has(key)) continue;
        seen.add(key);
        const color = colorFn?.(row) ?? "#333";
        out.shape(decor.symbolShape, p[1], p[0], size, decor.symbolFilled ? color : null, decor.symbolFilled ? "rgba(0,0,0,0.4)" : color, decor.symbolFilled ? 0.5 : 1.5);
      }
      out.flush();
    }

    // Leaf markers: each visible rule further out from the tip (rect: to the right;
    // circular: away from the centre; unrooted: along the leaf's branch).
    let markerOffset = 2;
    for (const rule of decor.markers) {
      if (!rule.visible) continue;
      const hits = markerHits.get(rule.id) ?? [];
      const size = rule.size;
      const o = markerOffset + size / 2;
      markerOffset += size + 2;
      if (!hits.length) continue;
      const colorOf = markerColor(rule);
      // Overlapping markers are thinned on screen only for big rules, unless "Draw all".
      const thin = !exporting && !rule.drawAll && hits.length > MARKER_THIN_ABOVE;
      const cell = Math.max(2, size * 0.9);
      const seen = new Set<number>();
      for (const h of hits) {
        const id = shown(h.id);
        if (id === null) continue;
        const p = nodeScreen(id);
        if (!p) continue;
        let dir: [number, number] = [1, 0];
        if (mode !== "rect") {
          const par = layout === "unrooted" && tree.nodes[id].parent !== null ? nodeScreen(tree.nodes[id].parent!) : null;
          dir = par ? [p[0] - par[0], p[1] - par[1]] : [p[0] - center[0], p[1] - center[1]];
          const dl = Math.hypot(dir[0], dir[1]) || 1;
          dir = [dir[0] / dl, dir[1] / dl];
        }
        const q: [number, number] = [p[0] + dir[0] * o, p[1] + dir[1] * o];
        if (!onScreen(q, size)) continue;
        if (thin) {
          const key = Math.floor(q[0] / cell) * 100003 + Math.floor(q[1] / cell);
          if (seen.has(key)) continue;
          seen.add(key);
        }
        const row = nodeRow(h.id);
        const color = colorOf(row);
        const border = rule.border ?? true;
        out.shape(markerShape(rule, h.value, row), q[1], q[0], size,
          rule.filled ? color : null,
          rule.filled ? (border ? rule.borderColor ?? "#333333" : null) : color,
          rule.filled ? (rule.borderWidth ?? 0.6) : Math.max(1, rule.borderWidth ?? 1.5));
      }
      out.flush();
    }
  }

  function drawDecorations(
    ctx: CanvasRenderingContext2D, nodeScreen: (id: number) => [number, number] | null,
    W: number, H: number, center: [number, number], mode: "rect" | "radial", skipNode: Uint8Array,
    leafFrom: number, leafTo: number, leafPx: number
  ) {
    void skipNode;
    if (!decor.symbolBy && !decor.pieFields.length && !(decor.connShow && resolvedConnections.length) && !decor.markers.some(r => r.visible)) return;
    const out = canvasBand(ctx, { kind: "rect", x0: 0 });
    renderDecorations(out, (p, q, cp, color, width, dashed, alpha, cp2) => {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash(dashed ? [8, 6] : []);
      ctx.beginPath();
      ctx.moveTo(p[0], p[1]);
      if (cp && cp2) ctx.bezierCurveTo(cp[0], cp[1], cp2[0], cp2[1], q[0], q[1]);
      else if (cp) ctx.quadraticCurveTo(cp[0], cp[1], q[0], q[1]);
      else ctx.lineTo(q[0], q[1]);
      ctx.stroke();
      ctx.restore();
    }, nodeScreen, W, H, center, mode, leafFrom, leafTo, leafPx);
  }

  // ---------------- Ring slots (one per sampled leaf) per layout ----------------
  // Sampling is aligned to multiples of leafStep so it doesn't shimmer while panning.

  // Rectangular: rows i0..i1 (screen px along y).
  function rectSlots(rowY: (i: number) => number, sp: number, i0: number, i1: number, leafStep: number, skipNode: Uint8Array): Slot[] {
    const slots: Slot[] = [];
    if (!tree) return slots;
    const N = tree.leaves.length;
    for (let i = Math.max(0, i0 - (i0 % leafStep)); i < i1; i += leafStep) {
      const leafId = tree.leaves[i];
      if (skipNode[leafId] === 2) continue;
      const name = tree.nodes[leafId].name || "";
      slots.push({ leafId, name, row: annotations.get(name), lo: rowY(i) - sp / 2, hi: rowY(Math.min(i + leafStep, N)) - sp / 2 });
    }
    return slots;
  }

  // Circular: each sampled leaf's slot of the arc (centred on the leaf, abutting
  // its neighbours). Slots outside `win` are dropped (tested on the extent a
  // cell can cover, which bar fill > 1 widens).
  function circularSlots(N: number, leafStep: number, skipNode: Uint8Array, win?: PolarWindow): Slot[] {
    const slots: Slot[] = [];
    if (!tree) return slots;
    const startRad = (rotation * Math.PI) / 180;
    const arcRad = (arc * Math.PI) / 180;
    // Cull with a margin: bar fill > 1 and some ring types draw beyond their slot.
    const grow = Math.max(1, (optBarFill * 2 - 1) / 2);
    for (let i = 0; i < tree.leaves.length; i += leafStep) {
      const leafId = tree.leaves[i];
      if (skipNode[leafId] === 2) continue;
      const hi = startRad - (i / N) * arcRad;
      const lo = startRad - (Math.min(i + leafStep, N) / N) * arcRad;
      const g = (hi - lo) * grow;
      if (win && !arcInWindow(lo - g, hi + g, win)) continue;
      const name = tree.nodes[leafId].name || "";
      slots.push({ leafId, name, row: annotations.get(name), lo, hi });
    }
    return slots;
  }

  // Unrooted: leaves in equal-angle branch-direction order. Each slot is centred
  // on its leaf, reaching halfway to the neighbouring sampled leaves but never
  // more than leafStep leaf wedges (so it doesn't spread into collapsed gaps).
  function unrootedSlots(order: number[], coords: PolarCoord[], leafStep: number, skipNode: Uint8Array, win?: PolarWindow): Slot[] {
    const slots: Slot[] = [];
    const ids = order.filter(id => skipNode[id] !== 2);
    const n = ids.length;
    if (!n) return slots;
    const cap = (leafStep * Math.PI) / Math.max(1, order.length);
    const lastSampled = Math.floor((n - 1) / leafStep) * leafStep;
    const pos = (d: number) => { while (d <= 0) d += 2 * Math.PI; return d; };
    const grow = Math.max(1, (optBarFill * 2 - 1) / 2);
    for (let i = 0; i < n; i += leafStep) {
      const id = ids[i];
      const a = coords[id].angle;
      const nextA = i + leafStep < n ? coords[ids[i + leafStep]].angle : coords[ids[0]].angle + 2 * Math.PI;
      const prevA = i - leafStep >= 0 ? coords[ids[i - leafStep]].angle : coords[ids[lastSampled]].angle - 2 * Math.PI;
      const dn = n > 1 ? pos(nextA - a) : 2 * cap, dp = n > 1 ? pos(a - prevA) : 2 * cap;
      const lo = a - Math.min(cap, dp / 2), hi = a + Math.min(cap, dn / 2);
      const g = (hi - lo) * grow;
      if (win && !arcInWindow(lo - g, hi + g, win)) continue;
      const name = tree!.nodes[id].name || "";
      slots.push({ leafId: id, name, row: annotations.get(name), lo, hi });
    }
    return slots;
  }

  // Draw every visible ring outward from `base` (rect: x of the stack's inner
  // edge; polar: radius), one BandOut per ring, then its border.
  // `range` (polar) skips rings entirely outside the visible radii.
  function renderRingStack(
    mk: (base: number) => BandOut,
    base: number,
    pxScale: number,
    slots: Slot[],
    uStart: number,
    uEnd: number,
    fullCircle: boolean,
    range?: { min: number; max: number },
    /** Visible depth extent of the whole stack in the same units as `base` (rect: screen x; polar: radius). */
    visible: { min: number; max: number } = { min: -Infinity, max: Infinity }
  ) {
    let cur = base;
    const borders: Array<{ start: number; w: number; ring: TrackConfig }> = [];
    for (const ring of trackConfig) {
      if (!ring.visible) continue;
      const w = ringWidth(ring, ringInfo) * pxScale;
      const start = cur;
      cur += w + trackGap(ring) * pxScale;
      if (range && (start + w < range.min || start > range.max)) continue;
      if (ring.border?.show) borders.push({ start, w, ring });
      const out = mk(start);
      ringModule(ring).draw(ring, {
        out, slots, width: w, scale: pxScale, barFill: optBarFill, uStart, uEnd,
        vMin: visible.min - start, vMax: visible.max - start,
        fontScale: optFontScale, stats: numStats, colorMaps, columnLabel, rows: annotationRows,
      });
      out.flush();
    }
    // Borders last, so the next ring's cells never cover half of a border.
    for (const { start, w, ring } of borders) {
      const out = mk(start);
      const bw = ring.border!.width * pxScale;
      if (fullCircle) {
        out.alongLine(0, 2 * Math.PI, 0, ring.border!.color, bw);
        out.alongLine(0, 2 * Math.PI, w, ring.border!.color, bw);
      } else {
        out.strokeCell(uStart, uEnd, 0, w, ring.border!.color, bw);
      }
      out.flush();
    }
  }

  function computeUnrootedTrackRadii(
    W: number,
    H: number,
    unrootLayout: { coords: PolarCoord[]; maxR: number },
    R: number,
    effectiveTrackWidth: number
  ): { ringR: number; trackOuterRingR: number } {
    const { coords, maxR: computedMaxR } = unrootLayout;
    const globalBaseRadius = computedMaxR * R;
    const trackWorldWidth = effectiveTrackWidth * trackWorldScale();

    if (!showTracks || trackOffsetMode === "manual" || tracksZoomWithTree) {
      const ringR = globalBaseRadius + trackOffset;
      return { ringR, trackOuterRingR: ringR + trackWorldWidth };
    }

    // AUTO: hug the outermost visible leaf
    let maxVisibleRadius = 0;
    const margin = 40;
    for (let i = 0; i < tree!.leaves.length; i++) {
      const leafId = tree!.leaves[i];
      const p = coords[leafId];
      if (!p) continue;
      const xScreen = W / 2 + offset.x + gZoom * (p.x * R);
      const yScreen = H / 2 + offset.y + gZoom * (p.y * R);
      if (xScreen < -margin || xScreen > W + margin || yScreen < -margin || yScreen > H + margin) continue;
      const rLeaf = Math.hypot(p.x * R, p.y * R);
      if (rLeaf > maxVisibleRadius) maxVisibleRadius = rLeaf;
    }

    const baseRadius = maxVisibleRadius > 0 ? maxVisibleRadius : globalBaseRadius;
    const ringR = baseRadius + trackOffset;
    return { ringR, trackOuterRingR: ringR + trackWorldWidth };
  }

  // ==========================================================
  // Rendering — main draw dispatcher
  // ==========================================================

  // draw() is a plain function (not useCallback). It is only ever called from
  // the useEffect below, which captures the latest closure on every render, so
  // stale-closure issues do not arise in practice.
  function draw() {
    const canvas = canvasRef.current;
    const cont = containerRef.current;
    if (!canvas || !cont || !tree) return;
    const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;

    const W = cont.clientWidth;
    const H = cont.clientHeight;

    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W;
      canvas.height = H;
    }

    ctx.fillStyle = optBackground;
    ctx.fillRect(0, 0, W, H);
    ctx.save();

    ctx.translate(W / 2 + offset.x, H / 2 + offset.y);
    if (layout === "rect") ctx.scale(1, vZoom);
    else ctx.scale(gZoom, gZoom);

    // World-space viewport bounds for cheap culling
    let worldXMin: number, worldXMax: number, worldYMin: number, worldYMax: number;
    if (layout === "rect") {
      worldXMin = -W / 2 - offset.x;
      worldXMax = W / 2 - offset.x;
      worldYMin = (-H / 2 - offset.y) / vZoom;
      worldYMax = (H / 2 - offset.y) / vZoom;
    } else {
      worldXMin = (-W / 2 - offset.x) / gZoom;
      worldXMax = (W / 2 - offset.x) / gZoom;
      worldYMin = (-H / 2 - offset.y) / gZoom;
      worldYMax = (H / 2 - offset.y) / gZoom;
    }
    const worldCullMargin = 10 / (layout === "rect" ? vZoom : gZoom);
    function worldVisible(x: number, y: number): boolean {
      return (
        x >= worldXMin - worldCullMargin &&
        x <= worldXMax + worldCullMargin &&
        y >= worldYMin - worldCullMargin &&
        y <= worldYMax + worldCullMargin
      );
    }

    const nodes = tree.nodes;
    const leaves = tree.leaves;
    const treeRoot = tree.root;
    const effectiveTrackWidth = getEffectiveTrackWidth();

    if (!rectLayout) { ctx.restore(); return; }

    const { coords: rectCoords, height: rectHeight, maxX: rectMaxX } = rectLayout;

    const sx = computeRectSx(W, rectMaxX, effectiveTrackWidth);
    const sy = (H - 2 * PADDING) / Math.max(1, rectHeight);

    // Visible leaf index range (rect only, for culling)
    let visibleLeafStart = 0;
    let visibleLeafEnd = tree.leaves.length;
    if (layout === "rect") {
      const topWy = (0 - H / 2 - offset.y) / vZoom;
      const bottomWy = (H - H / 2 - offset.y) / vZoom;
      const rawTopIdx = (topWy + H / 2 - PADDING) / sy;
      const rawBottomIdx = (bottomWy + H / 2 - PADDING) / sy;
      visibleLeafStart = clamp(Math.floor(rawTopIdx) - 1, 0, tree.leaves.length);
      visibleLeafEnd = clamp(Math.ceil(rawBottomIdx) + 1, 0, tree.leaves.length);
      if (visibleLeafEnd < visibleLeafStart)
        [visibleLeafStart, visibleLeafEnd] = [visibleLeafEnd, visibleLeafStart];
    }

    const trackStartX = computeRectTrackStartX(W, sx, rectMaxX);
    const trackRightEdgeX = trackStartX + effectiveTrackWidth;

    // skipNode: 0 = draw normally, 1 = draw as collapsed triangle/wedge, 2 = skip entirely.
    // Propagates manual collapse (collapsedNodes) and hide (hiddenNodes) to all descendants.
    // Applied in all three layout draw functions.
    const skipNode = new Uint8Array(nodes.length);
    {
      const stack = [treeRoot];
      while (stack.length) {
        const id = stack.pop()!;
        if (skipNode[id] === 2) continue;
        const nd = nodes[id];
        if (id !== treeRoot && collapsedNodes.has(id)) {
          skipNode[id] = 1;
          for (const ch of nd.children) {
            const inner = [ch];
            while (inner.length) {
              const u = inner.pop()!;
              skipNode[u] = 2;
              for (const c of nodes[u].children) inner.push(c);
            }
          }
          continue;
        }
        for (const ch of nd.children) stack.push(ch);
      }
    }

    // Per-node range colour map for "branches" display mode.
    const nodeRangeColor = rangeBranchColors(tree);

    // Branch colour: range override → support colour → default
    const nodeColor = (id: number, support?: number): string =>
      nodeRangeColor.get(id) ?? decorBranchColors?.[id] ?? (optSupportColouring && support !== undefined ? supportColor(support) : optBranchColor);

    // Leaf label colour: annotation-search match → label-colour column → range colour → default
    const matchFlag = annHighlight && annMatches ? annMatches.flag : null;
    const labelColor = (leafId: number): string =>
      matchFlag && matchFlag[leafId] ? annHighlightColor
        : decorLabelColorFn?.(leafRow(leafId)) ?? nodeRangeColor.get(leafId) ?? "#222";

    // Draw one leaf label at the current origin (already translated/rotated):
    // renamed text, style, optional background box, colour.
    const paintLabel = (leafId: number, name: string, fs: number, align: "left" | "right") => {
      const text = labelText(leafId, name);
      const st = labelStyle(leafId);
      const baseFont = ctx.font;
      if (st) ctx.font = `${st.italic ? "italic " : ""}${st.bold ? "bold " : ""}${fs}px sans-serif`;
      const bg = decorLabelBgFn?.(leafRow(leafId));
      if (bg) {
        const w = ctx.measureText(text).width;
        ctx.globalAlpha = decor.labelBgAlpha;
        ctx.fillStyle = bg;
        ctx.fillRect(align === "left" ? -fs * 0.15 : -w - fs * 0.15, -fs * 0.62, w + fs * 0.3, fs * 1.24);
        ctx.globalAlpha = 1;
      }
      ctx.fillStyle = labelColor(leafId);
      ctx.fillText(text, 0, 0);
      if (st) ctx.font = baseFont;
    };

    // ------ Highlight helpers (defined here to close over shared vars) ------

    const drawHoverHighlightRect = () => {
      if (hoverNode === null || hoverNode === selectedNode || showRangePanel) return;
      const nd = nodes[hoverNode];
      const a = (rectCoords as any)[nd.id];
      const xNode = -W / 2 + PADDING + sx * a.x;
      const y1 = -H / 2 + PADDING + sy * nd.L;
      const y2 = -H / 2 + PADDING + sy * (nd.R - 1) + sy;
      const grad = ctx.createLinearGradient(xNode, 0, trackRightEdgeX, 0);
      grad.addColorStop(0, "rgba(80,140,255,0.35)");
      grad.addColorStop(1, "rgba(80,140,255,0.2)");
      ctx.fillStyle = grad;
      ctx.fillRect(xNode, y1, trackRightEdgeX - xNode, y2 - y1);
      const gradL = ctx.createLinearGradient(-W / 2, 0, xNode, 0);
      gradL.addColorStop(1, "rgba(80,140,255,0.06)");
      gradL.addColorStop(0, "rgba(80,140,255,0.0)");
      ctx.fillStyle = gradL;
      ctx.fillRect(-W / 2, y1, xNode - -W / 2, y2 - y1);
    };

    const drawSelectHighlightRect = () => {
      if (selectedNode === null) return;
      const color = showRangePanel ? activeRangeColor : "#FF8200";
      const [r, g, b] = hexToRgb(color);
      const alpha1 = showRangePanel ? 0.55 : 0.4;
      const alpha2 = showRangePanel ? 0.4 : 0.25;
      const nd = nodes[selectedNode];
      const a = (rectCoords as any)[nd.id];
      const xNode = -W / 2 + PADDING + sx * a.x;
      const y1 = -H / 2 + PADDING + sy * nd.L;
      const y2 = -H / 2 + PADDING + sy * (nd.R - 1) + sy;
      ctx.shadowColor = `rgba(${r},${g},${b},0.5)`;
      ctx.shadowBlur = 10;
      const grad = ctx.createLinearGradient(xNode, 0, trackRightEdgeX, 0);
      grad.addColorStop(0, `rgba(${r},${g},${b},${alpha1})`);
      grad.addColorStop(1, `rgba(${r},${g},${b},${alpha2})`);
      ctx.fillStyle = grad;
      ctx.fillRect(xNode, y1, trackRightEdgeX - xNode, y2 - y1);
      ctx.shadowBlur = 0;
      ctx.shadowColor = "transparent";
      const gradL = ctx.createLinearGradient(-W / 2, 0, xNode, 0);
      gradL.addColorStop(1, `rgba(${r},${g},${b},0.1)`);
      gradL.addColorStop(0, `rgba(${r},${g},${b},0.0)`);
      ctx.fillStyle = gradL;
      ctx.fillRect(-W / 2, y1, xNode - -W / 2, y2 - y1);
      // Bold left-edge bar
      ctx.fillStyle = `rgba(${r},${g},${b},0.85)`;
      ctx.fillRect(xNode - 1, y1, 2, y2 - y1);
    };

    const drawHoverHighlightCirc = () => {
      if (hoverNode === null || hoverNode === selectedNode || showRangePanel) return;
      const N = leaves.length || 1;
      const R = Math.min(W, H) * CIRC_RADIUS_FRACTION;
      const nd = nodes[hoverNode];
      const a0 = (rotation * Math.PI) / 180 - (nd.L / N) * ((arc * Math.PI) / 180);
      const a1 = (rotation * Math.PI) / 180 - (nd.R / N) * ((arc * Math.PI) / 180);
      const aRect = (rectCoords as any)[nd.id];
      const rNode = rectToPolar(rectMaxX > 0 ? aRect.x / rectMaxX : 0, aRect.y, N, R, rotation, arc).radius;
      const { trackOuterRadius } = computeCircularTrackRadii(W, H, { coords: rectCoords as any[], maxX: rectMaxX }, R, N, effectiveTrackWidth);
      const steps = 8;
      for (let i = 0; i < steps; i++) {
        const t0 = i / steps;
        const t1 = (i + 1) / steps;
        const r0 = rNode + t0 * (trackOuterRadius - rNode);
        const r1 = rNode + t1 * (trackOuterRadius - rNode);
        const alpha = lerp(0.35, 0.2, t0);
        ctx.beginPath();
        ctx.arc(0, 0, r1, a1, a0, false);
        ctx.arc(0, 0, r0, a0, a1, true);
        ctx.closePath();
        ctx.fillStyle = `rgba(80,140,255,${alpha.toFixed(3)})`;
        ctx.fill();
      }
    };

    const drawSelectHighlightCirc = () => {
      if (selectedNode === null) return;
      const color = showRangePanel ? activeRangeColor : "#FF8200";
      const [r, g, b] = hexToRgb(color);
      const alphaStart = showRangePanel ? 0.55 : 0.4;
      const alphaEnd = showRangePanel ? 0.4 : 0.25;
      const N = leaves.length || 1;
      const R = Math.min(W, H) * CIRC_RADIUS_FRACTION;
      const nd = nodes[selectedNode];
      const a0 = (rotation * Math.PI) / 180 - (nd.L / N) * ((arc * Math.PI) / 180);
      const a1 = (rotation * Math.PI) / 180 - (nd.R / N) * ((arc * Math.PI) / 180);
      const aRect = (rectCoords as any)[nd.id];
      const rNode = rectToPolar(rectMaxX > 0 ? aRect.x / rectMaxX : 0, aRect.y, N, R, rotation, arc).radius;
      const { trackOuterRadius } = computeCircularTrackRadii(W, H, { coords: rectCoords as any[], maxX: rectMaxX }, R, N, effectiveTrackWidth);
      ctx.shadowColor = `rgba(${r},${g},${b},0.5)`;
      ctx.shadowBlur = 10;
      const steps = 8;
      for (let i = 0; i < steps; i++) {
        const t0 = i / steps;
        const t1 = (i + 1) / steps;
        const r0 = rNode + t0 * (trackOuterRadius - rNode);
        const r1 = rNode + t1 * (trackOuterRadius - rNode);
        const alpha = lerp(alphaStart, alphaEnd, t0);
        ctx.beginPath();
        ctx.arc(0, 0, r1, a1, a0, false);
        ctx.arc(0, 0, r0, a0, a1, true);
        ctx.closePath();
        ctx.fillStyle = `rgba(${r},${g},${b},${alpha.toFixed(3)})`;
        ctx.fill();
      }
      ctx.shadowBlur = 0;
      ctx.shadowColor = "transparent";
    };


    const drawHoverHighlightUnrooted = () => {
      if (hoverNode === null || hoverNode === selectedNode || showRangePanel) return;
      if (!unrootedLayout) return;
      const { coords, maxR: computedMaxR } = unrootedLayout;
      const R = (Math.min(W, H) * CIRC_RADIUS_FRACTION) / (computedMaxR || 1);
      const nd = nodes[hoverNode];
      const { ringR } = computeUnrootedTrackRadii(W, H, { coords, maxR: computedMaxR }, R, effectiveTrackWidth);
      const points: [number, number][] = [];
      for (let i = nd.L; i < nd.R; i++) {
        const leafId = leaves[i];
        // Leaf tip — anchors the hull to the tree geometry
        points.push([coords[leafId].x * R, coords[leafId].y * R]);
        // Inner ring edge at the branch angle — hull touches but doesn't overlap annotations
        const angle = coords[leafId].angle;
        points.push([ringR * Math.cos(angle), ringR * Math.sin(angle)]);
      }
      points.push([coords[nd.id].x * R, coords[nd.id].y * R]);
      const hull = d3.polygonHull(points);
      if (!hull) return;
      ctx.beginPath();
      ctx.moveTo(hull[0][0], hull[0][1]);
      for (let i = 1; i < hull.length; i++) ctx.lineTo(hull[i][0], hull[i][1]);
      ctx.closePath();
      ctx.fillStyle = "rgba(80,140,255,0.25)";
      ctx.fill();
    };

    const drawSelectHighlightUnrooted = () => {
      if (selectedNode === null || !unrootedLayout) return;
      const color = showRangePanel ? activeRangeColor : "#FF8200";
      const [r, g, b] = hexToRgb(color);
      const alpha = showRangePanel ? 0.45 : 0.3;
      const { coords, maxR: computedMaxR } = unrootedLayout;
      const R = (Math.min(W, H) * CIRC_RADIUS_FRACTION) / (computedMaxR || 1);
      const nd = nodes[selectedNode];
      const { ringR } = computeUnrootedTrackRadii(W, H, { coords, maxR: computedMaxR }, R, effectiveTrackWidth);
      const points: [number, number][] = [];
      for (let i = nd.L; i < nd.R; i++) {
        const leafId = leaves[i];
        points.push([coords[leafId].x * R, coords[leafId].y * R]);
        const angle = coords[leafId].angle;
        points.push([ringR * Math.cos(angle), ringR * Math.sin(angle)]);
      }
      points.push([coords[nd.id].x * R, coords[nd.id].y * R]);
      const hull = d3.polygonHull(points);
      if (!hull) return;
      ctx.beginPath();
      ctx.moveTo(hull[0][0], hull[0][1]);
      for (let i = 1; i < hull.length; i++) ctx.lineTo(hull[i][0], hull[i][1]);
      ctx.closePath();
      ctx.shadowColor = `rgba(${r},${g},${b},0.5)`;
      ctx.shadowBlur = 10;
      ctx.fillStyle = `rgba(${r},${g},${b},${alpha})`;
      ctx.fill();
      ctx.strokeStyle = `rgba(${r},${g},${b},0.7)`;
      ctx.lineWidth = 1.5 / gZoom;
      ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.shadowColor = "transparent";
    };

    // ---- Per-layout draw functions ----

    function drawRectLayout() {
      // Coloured ranges (background mode only): behind the branches, or after them when "In front".
      const paintRanges = () => { for (const r of ranges) {
        if (rangeDisplayMode !== "background") continue;
        const nd = nodes[r.nodeId];
        if (!nd) continue;
        // Screen space (the SVG export draws the same shape).
        const a = (rectCoords as any)[nd.id];
        const cx = W / 2 + offset.x, cy = H / 2 + offset.y;
        const xNode = cx + (-W / 2 + PADDING + sx * a.x);
        const y1 = cy + vZoom * (-H / 2 + PADDING + sy * nd.L);
        const y2 = cy + vZoom * (-H / 2 + PADDING + sy * (nd.R - 1) + sy);
        fillScreenPolygon(ctx, rectRangeShape(xNode, y1, cx + trackRightEdgeX, y2, rangeExtend, rangeRound), r.color, rangeOpacity);
      } };
      if (!rangeInFront) paintRanges();

      for (const nd of nodes) {
        if (skipNode[nd.id] === 2) continue;
        if (nd.R <= visibleLeafStart || nd.L >= visibleLeafEnd) continue;

        const a = (rectCoords as any)[nd.id];
        const xp = -W / 2 + PADDING + sx * a.x;
        const yp = -H / 2 + PADDING + sy * a.y;

        // Auto-collapse when clade is too small to see (but not if manually collapsed)
        if (nd.id !== treeRoot && skipNode[nd.id] === 0) {
          const cladePx = (nd.R - nd.L) * sy * vZoom;
          if (cladePx < optLodMinPx && optLodMinPx > 0) continue;
        }

        // Draw triangle for manually collapsed nodes
        if (skipNode[nd.id] === 1) {
          const yTop = -H / 2 + PADDING + sy * nd.L;
          const yBot = -H / 2 + PADDING + sy * (nd.R - 1) + sy;
          const yMid = (yTop + yBot) / 2;
          const triLen = Math.min((nd.R - nd.L) * sy * 0.4, 60 / vZoom);
          ctx.beginPath();
          ctx.moveTo(xp, yMid);
          ctx.lineTo(xp + triLen, yTop);
          ctx.lineTo(xp + triLen, yBot);
          ctx.closePath();
          ctx.fillStyle = "rgba(100,100,100,0.18)";
          ctx.fill();
          ctx.strokeStyle = "#666";
          ctx.lineWidth = 1 / vZoom;
          ctx.stroke();
          continue;
        }

        if (nd.id === treeRoot) {
          ctx.fillStyle = "#000";
          ctx.beginPath();
          ctx.arc(xp, yp, 3 / vZoom, 0, 2 * Math.PI);
          ctx.fill();
        }

        const color_P = nodeColor(nd.id, nodeSupport[nd.id]);
        const lw_P = nodeWidthPx[nd.id];

        for (const ch of nd.children) {
          const b = (rectCoords as any)[ch];
          const xc = -W / 2 + PADDING + sx * b.x;
          const yc = -H / 2 + PADDING + sy * b.y;

          const color_C = nodeColor(ch, nodeSupport[ch]);
          const lw_C = nodeWidthPx[ch];

          // Vertical segment
          if (Math.abs(yc - yp) * vZoom >= MIN_EDGE_PIXELS) {
            ctx.fillStyle = color_P;
            const rw = lw_P;
            if (yp < yc) ctx.fillRect(xp - rw / 2, yp, rw, yc - yp);
            else ctx.fillRect(xp - rw / 2, yc, rw, yp - yc);
          }

          // Horizontal segment
          if (Math.abs(xc - xp) >= MIN_EDGE_PIXELS) {
            ctx.fillStyle = color_C;
            const rh = lw_C / vZoom;
            if (xp < xc) ctx.fillRect(xp, yc - rh / 2, xc - xp, rh);
            else ctx.fillRect(xc, yc - rh / 2, xp - xc, rh);
          }

          // Round elbow: filled ellipse at the corner compensates for vZoom Y-stretch
          ctx.beginPath();
          ctx.ellipse(xp, yc, lw_P / 2, lw_P / (2 * Math.max(vZoom, 0.01)), 0, 0, 2 * Math.PI);
          ctx.fillStyle = color_P;
          ctx.fill();
        }
      }

      if (rangeInFront) paintRanges();
    }
    // Tracks and labels for rect layout are drawn as screen-space overlays after ctx.restore().

    function drawCircularLayout() {
      const R = Math.min(W, H) * CIRC_RADIUS_FRACTION;
      const N = leaves.length || 1;
      const startAngleDeg = rotation;
      const arcDeg = arc;

      const { trackOuterRadius } = computeCircularTrackRadii(
        W, H, { coords: rectCoords as any[], maxX: rectMaxX }, R, N, effectiveTrackWidth
      );

      // Coloured ranges (background mode only): behind the branches, or after them when "In front".
      const paintRanges = () => { for (const r of ranges) {
        if (rangeDisplayMode !== "background") continue;
        const nd = nodes[r.nodeId];
        const a0 = (startAngleDeg * Math.PI) / 180 - (nd.L / N) * ((arcDeg * Math.PI) / 180);
        const a1 = (startAngleDeg * Math.PI) / 180 - (nd.R / N) * ((arcDeg * Math.PI) / 180);
        const aRect = (rectCoords as any)[nd.id];
        const rNode = rectToPolar(rectMaxX > 0 ? aRect.x / rectMaxX : 0, aRect.y, N, R, startAngleDeg, arcDeg).radius;
        const shape = sectorRangeShape(W / 2 + offset.x, H / 2 + offset.y, Math.max(0, rNode) * gZoom, trackOuterRadius * gZoom, a0, a1, rangeExtend, rangeRound);
        fillScreenPolygon(ctx, shape, r.color, rangeOpacity);
      } };
      if (!rangeInFront) paintRanges();

      // Root dot
      ctx.fillStyle = "#000";
      ctx.beginPath();
      ctx.arc(0, 0, 3 / gZoom, 0, 2 * Math.PI);
      ctx.fill();

      const drawShortArc = (radius: number, a1: number, a2: number) => {
        let start = a1, end = a2;
        let da = end - start;
        if (da > Math.PI) { end -= 2 * Math.PI; da = end - start; }
        else if (da < -Math.PI) { end += 2 * Math.PI; da = end - start; }
        ctx.arc(0, 0, radius, start, end, da < 0);
      };

      const arcRad = (arcDeg * Math.PI) / 180;
      const anglePerLeaf = N > 0 ? arcRad / N : 0;

      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      // Edges
      for (const nd of nodes) {
        if (skipNode[nd.id] === 2) continue;
        // Auto-collapse when arc is too small to see
        if (nd.id !== treeRoot && skipNode[nd.id] === 0) {
          const cladeArcLenPx = (nd.R - nd.L) * anglePerLeaf * trackOuterRadius * gZoom;
          if (cladeArcLenPx < optLodMinPx && optLodMinPx > 0) continue;
        }
        // Draw wedge for manually collapsed nodes
        if (skipNode[nd.id] === 1) {
          const a0 = (startAngleDeg * Math.PI) / 180 - (nd.L / N) * arcRad;
          const a1 = (startAngleDeg * Math.PI) / 180 - (nd.R / N) * arcRad;
          const aRect = (rectCoords as any)[nd.id];
          const rNode = rectToPolar(rectMaxX > 0 ? aRect.x / rectMaxX : 0, aRect.y, N, R, startAngleDeg, arcDeg).radius;
          const wedgeR = rNode + Math.min((nd.R - nd.L) * anglePerLeaf * R * 0.4, 40 / gZoom);
          ctx.beginPath();
          ctx.arc(0, 0, wedgeR, a1, a0, false);
          ctx.arc(0, 0, Math.max(0, rNode), a0, a1, true);
          ctx.closePath();
          ctx.fillStyle = "rgba(100,100,100,0.18)";
          ctx.fill();
          ctx.strokeStyle = "#666";
          ctx.lineWidth = 1 / gZoom;
          ctx.stroke();
          continue;
        }
        const aRect = (rectCoords as any)[nd.id];
        const P = rectToPolar(rectMaxX > 0 ? aRect.x / rectMaxX : 0, aRect.y, N, R, startAngleDeg, arcDeg);
        if (!worldVisible(P.x, P.y)) continue;

        const color_P = nodeColor(nd.id, nodeSupport[nd.id]);
        const lw_P = nodeWidthPx[nd.id] / gZoom;

        for (const ch of nd.children) {
          const bRect = (rectCoords as any)[ch];
          const C = rectToPolar(rectMaxX > 0 ? bRect.x / rectMaxX : 0, bRect.y, N, R, startAngleDeg, arcDeg);
          if (!worldVisible(P.x, P.y) && !worldVisible(C.x, C.y)) continue;

          const color_C = nodeColor(ch, nodeSupport[ch]);
          const lw_C = nodeWidthPx[ch] / gZoom;

          if (P.radius > 0) {
            ctx.beginPath();
            ctx.moveTo(P.x, P.y);
            drawShortArc(P.radius, P.angle, C.angle);
            ctx.strokeStyle = color_P;
            ctx.lineWidth = lw_P;
            ctx.stroke();
          }
          ctx.beginPath();
          ctx.moveTo(P.radius * Math.cos(C.angle), P.radius * Math.sin(C.angle));
          ctx.lineTo(C.x, C.y);
          ctx.strokeStyle = color_C;
          ctx.lineWidth = lw_C;
          ctx.stroke();
        }
      }

      // Annotation tracks are drawn as a screen-space overlay after ctx.restore() below.

      // Leaf labels (circular)
      if (showLeafLabels) {
        const labelR = trackOuterRadius + 6 / gZoom;
        const arcPerLeaf = N > 0 ? ((arcDeg * Math.PI) / 180) / N : 0;
        const labelSpacingPx = labelR * arcPerLeaf * gZoom;
        if (labelSpacingPx >= 6) {
          const fontSize = Math.min(Math.floor(labelSpacingPx * 0.75 * optFontScale), 13 * optFontScale);
          ctx.save();
          ctx.font = `${fontSize / gZoom}px sans-serif`;
          ctx.textBaseline = "middle";
          for (let i = 0; i < leaves.length; i++) {
            const leafId = leaves[i];
            if (skipNode[leafId] === 2) continue;
            const name = nodes[leafId].name;
            if (!name) continue;
            const pRect = (rectCoords as any)[leafId];
            const { angle } = rectToPolar(rectMaxX > 0 ? pRect.x / rectMaxX : 0, pRect.y, N, R, startAngleDeg, arcDeg);
            const lx = labelR * Math.cos(angle);
            const ly = labelR * Math.sin(angle);
            if (!worldVisible(lx, ly)) continue;
            ctx.save();
            ctx.translate(lx, ly);
            const cosA = Math.cos(angle);
            if (cosA >= 0) { ctx.rotate(angle); ctx.textAlign = "left"; }
            else { ctx.rotate(angle + Math.PI); ctx.textAlign = "right"; }
            paintLabel(leafId, name, fontSize / gZoom, cosA >= 0 ? "left" : "right");
            ctx.restore();
          }
          ctx.restore();
        }
      }
      if (rangeInFront) paintRanges();
    }

    function drawUnrootedLayout() {
      if (!unrootedLayout) return;
      const { coords, maxR: computedMaxR } = unrootedLayout;
      const R = (Math.min(W, H) * CIRC_RADIUS_FRACTION) / (computedMaxR || 1);

      const { ringR, trackOuterRingR } = computeUnrootedTrackRadii(W, H, { coords, maxR: computedMaxR }, R, effectiveTrackWidth);

      const N = leaves.length || 1;
      const anglePerLeaf = N > 0 ? (2 * Math.PI) / N : 0;

      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      // Coloured ranges: behind the branches, or after them (end of this function) when "In front".
      const paintRanges = () => drawUnrootedRanges(R, anglePerLeaf, trackOuterRingR);
      if (!rangeInFront) paintRanges();

      // Edges
      for (const nd of nodes) {
        if (skipNode[nd.id] === 2) continue;
        // Auto-collapse when arc too small to see
        if (nd.id !== treeRoot && skipNode[nd.id] === 0) {
          const cladeArcLenPx = (nd.R - nd.L) * anglePerLeaf * trackOuterRingR * gZoom;
          if (cladeArcLenPx < optLodMinPx && optLodMinPx > 0) continue;
        }
        // Small filled circle to mark manually collapsed subtrees in unrooted layout
        if (skipNode[nd.id] === 1) {
          const px = coords[nd.id].x * R, py = coords[nd.id].y * R;
          const r = Math.max(3, Math.min((nd.R - nd.L) * anglePerLeaf * trackOuterRingR * 0.15, 12)) / gZoom;
          ctx.beginPath();
          ctx.arc(px, py, r, 0, 2 * Math.PI);
          ctx.fillStyle = "rgba(100,100,100,0.35)";
          ctx.fill();
          ctx.strokeStyle = "#666";
          ctx.lineWidth = nodeWidthPx[nd.id] / gZoom;
          ctx.stroke();
          continue;
        }
        for (const ch of nd.children) {
          const ax = coords[nd.id].x * R, ay = coords[nd.id].y * R;
          const bx = coords[ch].x * R, by = coords[ch].y * R;
          if (!worldVisible(ax, ay) && !worldVisible(bx, by)) continue;
          const segLenPx = Math.hypot((bx - ax) * gZoom, (by - ay) * gZoom);
          if (segLenPx <= MIN_SEG_PX) continue;
          const sup = nodeSupport[ch];
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.strokeStyle = nodeColor(ch, sup);
          ctx.lineWidth = nodeWidthPx[ch] / gZoom;
          ctx.stroke();
        }
      }

      // Annotation rings are drawn in screen space after ctx.restore() (see below).

      // Leaf labels (unrooted) — anchored at actual leaf tips, extending outward.
      // Deferred until after the rings (drawn in screen space later) so labels stay on top.
      if (showLeafLabels) deferredWorldDraw = () => {
        const arcPerLeaf = N > 0 ? (2 * Math.PI) / N : 0;
        const labelSpacingPx = ringR * arcPerLeaf * gZoom;
        if (labelSpacingPx >= 6) {
          const fontSize = Math.min(Math.floor(labelSpacingPx * 0.75 * optFontScale), 13 * optFontScale);
          const labelOffset = effectiveTrackWidth * trackWorldScale() + trackOffset + 6 / gZoom;
          ctx.save();
          ctx.font = `${fontSize / gZoom}px sans-serif`;
          ctx.textBaseline = "middle";
          for (const leafId of leaves) {
            if (skipNode[leafId] === 2) continue;
            const name = nodes[leafId].name;
            if (!name) continue;
            const lx = coords[leafId].x * R;
            const ly = coords[leafId].y * R;
            const len = Math.hypot(lx, ly);
            if (len < 0.001) continue;
            const dirAngle = Math.atan2(ly, lx);
            const px = lx + labelOffset * (lx / len);
            const py = ly + labelOffset * (ly / len);
            if (!worldVisible(px, py)) continue;
            ctx.save();
            ctx.translate(px, py);
            const cosA = Math.cos(dirAngle);
            if (cosA >= 0) { ctx.rotate(dirAngle); ctx.textAlign = "left"; }
            else { ctx.rotate(dirAngle + Math.PI); ctx.textAlign = "right"; }
            paintLabel(leafId, name, fontSize / gZoom, cosA >= 0 ? "left" : "right");
            ctx.restore();
          }
          ctx.restore();
        }
      };

      if (rangeInFront) paintRanges();
    }

    function drawUnrootedRanges(R: number, anglePerLeaf: number, trackOuterRingR: number) {
      if (!unrootedLayout) return;
      const { coords } = unrootedLayout;
      for (const r of ranges) {
        if (rangeDisplayMode !== "background") continue;
        const nd = nodes[r.nodeId];
        if (!nd || skipNode[nd.id] === 2) continue;
        // Hull of what is drawn (world units, kept for picking): visible leaves + collapsed circles.
        const collapsedR = (id: number) =>
          Math.max(3, Math.min((nodes[id].R - nodes[id].L) * anglePerLeaf * trackOuterRingR * 0.15, 12)) / gZoom;
        const points = unrootedRangePoints(nd.id, nodes, skipNode, id => [coords[id].x * R, coords[id].y * R], collapsedR);
        const hull = d3.polygonHull(points);
        if (!hull) continue;
        (r as any).hull = hull;
        const ux = W / 2 + offset.x, uy = H / 2 + offset.y;
        const screenHull = hull.map(([hx, hy]) => [ux + gZoom * hx, uy + gZoom * hy] as [number, number]);
        fillScreenPolygon(ctx, hullRangeShape(screenHull, rangeExtend, rangeRound), r.color, rangeOpacity);
      }
    }

    // World-space drawing to run after the screen-space rings (unrooted labels).
    let deferredWorldDraw: (() => void) | null = null;

    // ---- Dispatch to layout-specific draw ----

    if (layout === "rect") {
      drawRectLayout();
      drawHoverHighlightRect();
      drawSelectHighlightRect();
    } else if (layout === "circular") {
      drawCircularLayout();
      drawHoverHighlightCirc();
      drawSelectHighlightCirc();
    } else if (layout === "unrooted") {
      drawUnrootedLayout();
      drawHoverHighlightUnrooted();
      drawSelectHighlightUnrooted();
    }

    ctx.restore();

    // ---- Radial layouts: annotation rings in screen space ----
    // Circular: the stack starts at the tree's outer edge (or, with fixed-width
    // rings, the outermost visible branch); unrooted: around the farthest leaf.
    // Ring widths scale with zoom when tracksZoomWithTree.
    if (showTracks && effectiveTrackWidth > 0 && (layout === "circular" || layout === "unrooted")) {
      const cx = W / 2 + offset.x, cy = H / 2 + offset.y;
      const pad = 50;
      const win = polarWindow(-pad - cx, -pad - cy, W + pad - cx, H + pad - cy);
      let r0 = 0, pxScale = 1, uStart = 0, uEnd = 0, full = true;
      let slots: Slot[] = [];
      if (layout === "circular" && rectLayout) {
        const R = Math.min(W, H) * CIRC_RADIUS_FRACTION;
        const N = leaves.length || 1;
        const arcRad = (arc * Math.PI) / 180;
        const { trackStartRadius } = computeCircularTrackRadii(
          W, H, { coords: rectCoords as any[], maxX: rectMaxX }, R, N, effectiveTrackWidth
        );
        r0 = trackStartRadius * gZoom;
        pxScale = tracksZoomWithTree ? gZoom : 1;
        const leafArcPx = r0 * (arcRad / N);
        const leafStep = leafArcPx > 0 ? Math.max(1, Math.floor(optLodMinPx / leafArcPx)) : 1;
        const rOuter = r0 + effectiveTrackWidth * pxScale;
        if (rOuter >= win.rMin && r0 <= win.rMax) slots = circularSlots(N, leafStep, skipNode, win);
        uStart = (rotation * Math.PI) / 180;
        uEnd = uStart - arcRad;
        full = arc >= 360;
      } else if (layout === "unrooted" && unrootedLayout) {
        const { coords, maxR: computedMaxR } = unrootedLayout;
        const R = (Math.min(W, H) * CIRC_RADIUS_FRACTION) / (computedMaxR || 1);
        const { ringR } = computeUnrootedTrackRadii(W, H, { coords, maxR: computedMaxR }, R, effectiveTrackWidth);
        r0 = ringR * gZoom;
        pxScale = trackWorldScale() * gZoom;
        // LOD from the leaves actually shown (collapsed clades remove many).
        let n = 0;
        for (const id of unrootedLeafOrder) if (skipNode[id] !== 2) n++;
        n = n || 1;
        const leafArcPx = r0 * ((2 * Math.PI) / n);
        const leafStep = leafArcPx > 0 ? Math.max(1, Math.floor(optLodMinPx / leafArcPx)) : 1;
        const rOuter = r0 + effectiveTrackWidth * pxScale;
        if (rOuter >= win.rMin && r0 <= win.rMax) slots = unrootedSlots(unrootedLeafOrder, coords, leafStep, skipNode, win);
        uStart = unrootedLeafOrder.length ? coords[unrootedLeafOrder[0]].angle : 0;
        uEnd = uStart + 2 * Math.PI;
        full = true;
      }
      renderRingStack(
        base => canvasBand(ctx, { kind: "polar", cx, cy, r0: base }),
        r0, pxScale, slots, uStart, uEnd, full, { min: win.rMin, max: win.rMax }, { min: win.rMin, max: win.rMax }
      );
    }

    // Unrooted leaf labels over the rings (same world transform as the tree).
    const runDeferred = deferredWorldDraw as (() => void) | null;
    if (runDeferred) {
      ctx.save();
      ctx.translate(W / 2 + offset.x, H / 2 + offset.y);
      ctx.scale(gZoom, gZoom);
      runDeferred();
      ctx.restore();
    }

    // ---- Rect layout: tracks and labels as screen-space overlay ----
    // Drawn after ctx.restore() so coordinates are pure screen pixels.
    // This keeps tracks/labels pinned to the right edge regardless of pan/zoom.
    if (layout === "rect") {
      const labelW = showLeafLabels ? LABEL_RESERVE_PX : 0;
      const overlayTrackX = W - PADDING - effectiveTrackWidth - labelW;
      const overlayLabelX = W - PADDING - labelW + 4;
      const leafSpacingPx = sy * vZoom;

      if (showTracks && effectiveTrackWidth > 0) {
        const leafStep = leafSpacingPx > 0 ? Math.max(1, Math.floor(optLodMinPx / leafSpacingPx)) : 1;
        const rowY = (i: number) => H / 2 + offset.y + vZoom * (-H / 2 + PADDING + sy * i);
        const slots = rectSlots(rowY, leafSpacingPx, visibleLeafStart, visibleLeafEnd, leafStep, skipNode);
        renderRingStack(
          base => canvasBand(ctx, { kind: "rect", x0: base }),
          overlayTrackX, 1, slots,
          rowY(0) - leafSpacingPx / 2, rowY(leaves.length - 1) + leafSpacingPx / 2, false,
          undefined, { min: -20, max: W + 20 }
        );
      }

      if (showLeafLabels && leafSpacingPx >= 6) {
        const fontSize = Math.min(Math.floor(leafSpacingPx * 0.75 * optFontScale), 13 * optFontScale);
        ctx.save();
        ctx.font = `${fontSize}px sans-serif`;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        for (let i = visibleLeafStart; i < visibleLeafEnd; i++) {
          const leafId = leaves[i];
          if (skipNode[leafId] === 2) continue;
          const name = nodes[leafId].name;
          if (!name) continue;
          const screenY = H / 2 + offset.y + vZoom * (-H / 2 + PADDING + sy * i);
          ctx.save();
          ctx.translate(overlayLabelX, screenY);
          paintLabel(leafId, name, fontSize, "left");
          ctx.restore();
        }
        ctx.restore();
      }

      // Support value labels (screen-space overlay — avoids horizontal squish from vZoom scale)
      if (optShowSupportLabels) {
        const fontSize = Math.min(Math.max(Math.floor(leafSpacingPx * 1.5 * optFontScale), 8), 11);
        ctx.save();
        ctx.font = `${fontSize}px sans-serif`;
        ctx.textAlign = "left";
        ctx.textBaseline = "bottom";
        for (const nd of nodes) {
          if (skipNode[nd.id] === 2 || skipNode[nd.id] === 1) continue;
          const sup = nodeSupport[nd.id];
          if (sup === undefined || nd.children.length === 0) continue;
          if (nd.id !== treeRoot) {
            const cladePx = (nd.R - nd.L) * leafSpacingPx;
            if (cladePx < optLodMinPx && optLodMinPx > 0) continue;
          }
          const a = (rectCoords as any)[nd.id];
          const screenX = PADDING + sx * a.x + offset.x;
          const screenY = H / 2 + offset.y + vZoom * (-H / 2 + PADDING + sy * a.y);
          if (screenY < -fontSize || screenY > H + fontSize || screenX < 0 || screenX > W) continue;
          const label = supportLabel(nd);
          ctx.fillStyle = optSupportColouring ? supportColor(sup) : "#555";
          ctx.fillText(label, screenX + 3, screenY);
        }
        ctx.restore();
      }
    }

    // ---- Scale bar (screen space) ----
    {
      const sb = scaleBarSpec(W, H, rectMaxX, effectiveTrackWidth);
      if (sb) {
        const bx = 16, by = H - 24;
        ctx.save();
        ctx.strokeStyle = "#333";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(bx, by); ctx.lineTo(bx + sb.barPx, by);
        ctx.moveTo(bx, by - 5); ctx.lineTo(bx, by + 5);
        ctx.moveTo(bx + sb.barPx, by - 5); ctx.lineTo(bx + sb.barPx, by + 5);
        ctx.stroke();
        ctx.fillStyle = "#333";
        ctx.font = "11px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillText(sb.label, bx + sb.barPx / 2, by + 7);
        ctx.restore();
      }
    }

    // ---- Tree decorations: connections, node pies, node symbols (screen space) ----
    {
      const cx = W / 2 + offset.x, cy = H / 2 + offset.y;
      const N = leaves.length || 1;
      const Rc = Math.min(W, H) * CIRC_RADIUS_FRACTION;
      const Ru = unrootedLayout ? Rc / (unrootedLayout.maxR || 1) : 0;
      const nodeScreen = (id: number): [number, number] | null => {
        if (skipNode[id] === 2) return null;
        if (layout === "rect") {
          const a = (rectCoords as any)[id];
          return [cx + (-W / 2 + PADDING + sx * a.x), cy + vZoom * (-H / 2 + PADDING + sy * a.y)];
        }
        if (layout === "circular") {
          const a = (rectCoords as any)[id];
          const P = rectToPolar(rectMaxX > 0 ? a.x / rectMaxX : 0, a.y, N, Rc, rotation, arc);
          return [cx + gZoom * P.x, cy + gZoom * P.y];
        }
        if (!unrootedLayout) return null;
        const p = unrootedLayout.coords[id];
        return [cx + gZoom * p.x * Ru, cy + gZoom * p.y * Ru];
      };
      const leafPx = layout === "rect" ? sy * vZoom
        : layout === "circular" ? Rc * gZoom * ((arc * Math.PI) / 180) / N
        : Rc * gZoom * (2 * Math.PI) / N;
      drawDecorations(ctx, nodeScreen, W, H, [cx, cy], layout === "rect" ? "rect" : "radial", skipNode,
        layout === "rect" ? visibleLeafStart : 0, layout === "rect" ? visibleLeafEnd : leaves.length, leafPx);
    }

    // ---- Annotation-search matches: dots at leaf tips (screen space) ----
    // Matches inside a collapsed clade get one dot on the collapsed glyph.
    // Dots are thinned on a grid about one dot wide, so the number drawn is
    // bounded by screen area rather than by the number of matches.
    if (matchFlag && annMatches && annMatches.ids.length > 0) {
      const cx = W / 2 + offset.x, cy = H / 2 + offset.y;
      const N = leaves.length || 1;
      const Rc = Math.min(W, H) * CIRC_RADIUS_FRACTION;
      const Ru = unrootedLayout ? Rc / (unrootedLayout.maxR || 1) : 0;
      const arcRad = (arc * Math.PI) / 180;
      const dotR = annDotSize;
      const cell = Math.max(2, dotR * 1.4); // thinning grid ≈ one dot wide
      const gw = Math.ceil(W / cell) + 2, gh = Math.ceil(H / cell) + 2;
      const grid = new Uint8Array(gw * gh);
      let drawn = 0;
      ctx.save();
      ctx.beginPath();
      const addDot = (px: number, py: number) => {
        if (px < -dotR || px > W + dotR || py < -dotR || py > H + dotR) return;
        const gi = (Math.floor(py / cell) + 1) * gw + Math.floor(px / cell) + 1;
        if (grid[gi]) return;
        grid[gi] = 1;
        drawn++;
        ctx.moveTo(px + dotR, py);
        ctx.arc(px, py, dotR, 0, 2 * Math.PI);
      };
      // Screen position of a leaf tip, or of the collapsed glyph for a collapsed node.
      const dotAt = (id: number, collapsed: boolean) => {
        const nd = nodes[id];
        if (layout === "rect") {
          const a = (rectCoords as any)[id];
          let wx = -W / 2 + PADDING + sx * a.x, wy = -H / 2 + PADDING + sy * a.y;
          if (collapsed) {
            wx += Math.min((nd.R - nd.L) * sy * 0.4, 60 / vZoom);
            wy = -H / 2 + PADDING + (sy * (nd.L + nd.R)) / 2;
          }
          addDot(cx + wx, cy + vZoom * wy);
        } else if (layout === "circular") {
          const a = (rectCoords as any)[id];
          const P = rectToPolar(rectMaxX > 0 ? a.x / rectMaxX : 0, a.y, N, Rc, rotation, arc);
          let r = P.radius, ang = P.angle;
          if (collapsed) {
            r += Math.min((nd.R - nd.L) * (arcRad / N) * Rc * 0.4, 40 / gZoom);
            ang = (rotation * Math.PI) / 180 - ((nd.L + nd.R) / 2 / N) * arcRad;
          }
          addDot(cx + gZoom * r * Math.cos(ang), cy + gZoom * r * Math.sin(ang));
        } else if (unrootedLayout) {
          const p = unrootedLayout.coords[id];
          addDot(cx + gZoom * p.x * Ru, cy + gZoom * p.y * Ru);
        }
      };
      // Rect: only leaves in the visible row range (ids are in leaf order).
      let ids = annMatches.ids;
      if (layout === "rect") {
        const lower = (target: number) => {
          let lo = 0, hi = ids.length;
          while (lo < hi) { const m = (lo + hi) >> 1; if (nodes[ids[m]].leafIndex < target) lo = m + 1; else hi = m; }
          return lo;
        };
        ids = ids.slice(lower(visibleLeafStart), lower(visibleLeafEnd));
      }
      for (const id of ids) if (skipNode[id] !== 2) dotAt(id, false);
      // One dot per collapsed clade containing matches (screen-culled in addDot,
      // so it shows even when the matching rows themselves are off-screen).
      for (const rep of annStepTargets.matchReps) if (skipNode[rep] === 1) dotAt(rep, true);
      ctx.fillStyle = annHighlightColor;
      ctx.fill();
      if (drawn < 5000) {
        ctx.lineWidth = 1;
        ctx.strokeStyle = "rgba(255,255,255,0.9)";
        ctx.stroke();
      }
      ctx.restore();
    }

    // ---- Legend (screen space, drawn last so it sits on top) ----
    legendBoxRef.current = null;
    const legendLayout = computeLegendLayout(ctx);
    if (legendLayout) {
      const margin = 16;
      const lx = clamp(legendPos ? legendPos.x : margin, 0, Math.max(0, W - legendLayout.w));
      const ly = clamp(legendPos ? legendPos.y : margin, 0, Math.max(0, H - legendLayout.h));
      drawLegend(ctx, legendLayout, lx, ly);
      legendBoxRef.current = { x: lx, y: ly, layout: legendLayout };
    }
  }

  // Legend layout for the current model/style, measured with the given context.
  function computeLegendLayout(ctx: CanvasRenderingContext2D): LegendLayout | null {
    if (!legendModel || legendModel.sections.length === 0) return null;
    ctx.save();
    const measure = (text: string, size: number, bold: boolean) => {
      ctx.font = legendFont(size, bold);
      return ctx.measureText(text).width;
    };
    const L = layoutLegend(
      legendModel,
      { fontSize: legendFontSize, columns: legendColumns, box: legendBox, background: optBackground },
      measure
    );
    ctx.restore();
    return L;
  }

  // Bug fix: added collapsedNodes and hiddenNodes to the dependency array so
  // that manual collapse/hide operations correctly trigger a redraw.
  useEffect(() => {
    draw();
  }, [
    tree,
    annotations,
    layout,
    phylogram,
    vZoom,
    gZoom,
    offset,
    ranges,
    hSpan,
    supportStops,
    supportAsPercent,
    hoverNode,
    selectedNode,
    rotation,
    arc,
    trackConfig,
    showTracks,
    colorMaps,
    trackOffset,
    trackOffsetMode,
    showRangePanel,
    activeRangeColor,
    collapsedNodes,
    showLeafLabels,
    optFontScale, optLodMinPx, nodeWidthPx, optBarFill,
    optBackground, optShowSupportLabels, optSupportColouring,
    rangeDisplayMode,
    tracksZoomWithTree, numStats, unrootedLeafOrder,
    decor, decorBranchColors, decorLabelColorFn, decorLabelBgFn, resolvedConnections, internalRows, annotationRows,
    annMatches, annHighlight, annHighlightColor, annStepTargets, annDotSize,
    legendModel, legendPos, legendFontSize, legendColumns, legendBox,
    viewSize, nodeSupport, supportLabelsAll,
    rangeOpacity, rangeExtend, rangeRound, rangeInFront, optBranchColor, markerHits, colorKeyShapes, colorMaps,
  ]);

  // ==========================================================
  // Picking helpers
  // ==========================================================

  function getAngleAndIndexFromMouse(wx: number, wy: number) {
    if (!tree) return { idx: 0, inGap: true };
    const startRad = (rotation * Math.PI) / 180;
    const arcRad = (arc * Math.PI) / 180;
    const endRad = startRad - arcRad;
    let a = Math.atan2(wy, wx);

    if (!(startRad < endRad)) {
      if (a < endRad % (2 * Math.PI)) a += 2 * Math.PI;
    }

    let inGap = false;
    if (a > startRad || a < endRad) inGap = true;

    let t = startRad - a;
    while (t < 0) t += 2 * Math.PI;
    t = (t % (2 * Math.PI)) / arcRad;
    if (inGap) t = -1;

    const idx = clamp(Math.floor(t * tree.leaves.length), 0, tree.leaves.length - 1);
    return { idx, inGap };
  }

  function pickRangeFromWorld(
    wx: number,
    wy: number,
    W: number,
    H: number
  ): { range: ColoredRange; index: number } | null {
    if (!tree || !rectLayout) return null;
    const effectiveTrackWidth = getEffectiveTrackWidth();
    const { coords, height, maxX } = rectLayout;
    const sx = computeRectSx(W, maxX, effectiveTrackWidth);
    const sy = (H - 2 * PADDING) / Math.max(1, height);
    const N = tree.leaves.length || 1;

    for (let i = ranges.length - 1; i >= 0; i--) {
      const r = ranges[i];
      const nd = tree.nodes[r.nodeId];
      if (!nd) continue;

      if (layout === "rect") {
        const a = (coords as any)[nd.id];
        const xNode = -W / 2 + PADDING + sx * a.x;
        const y1 = -H / 2 + PADDING + sy * nd.L;
        const y2 = -H / 2 + PADDING + sy * (nd.R - 1) + sy;
        const xEdge = -W / 2 + PADDING + sx * maxX; // tree right edge
        if (wx >= xNode && wx <= xEdge && wy >= y1 && wy <= y2) return { range: r, index: i };

      } else if (layout === "circular") {
        const R = Math.min(W, H) * CIRC_RADIUS_FRACTION;
        const { trackOuterRadius } = computeCircularTrackRadii(W, H, { coords: coords as any[], maxX }, R, N, effectiveTrackWidth);
        const rMouse = Math.hypot(wx, wy);
        const aMouse = Math.atan2(wy, wx);
        const a0 = (rotation * Math.PI) / 180 - (nd.L / N) * ((arc * Math.PI) / 180);
        const a1 = (rotation * Math.PI) / 180 - (nd.R / N) * ((arc * Math.PI) / 180);
        const aRect = (coords as any)[nd.id];
        const rNode = rectToPolar(maxX > 0 ? aRect.x / maxX : 0, aRect.y, N, R, rotation, arc).radius;
        const inAngle = a1 < a0 ? aMouse <= a0 && aMouse >= a1 : aMouse <= a0 || aMouse >= a1;
        if (inAngle && rMouse >= rNode && rMouse <= trackOuterRadius) return { range: r, index: i };

      } else if (layout === "unrooted") {
        const hull = (r as any).hull;
        if (hull && isPointInPolygon([wx, wy], hull)) return { range: r, index: i };
      }
    }
    return null;
  }

  function pickNodeFromWorld(wx: number, wy: number, W: number, H: number): number | null {
    if (!tree || !rectLayout) return null;
    const { coords, height, maxX } = rectLayout;
    const effectiveTrackWidth = getEffectiveTrackWidth();
    const sx = computeRectSx(W, maxX, effectiveTrackWidth);
    const sy = (H - 2 * PADDING) / Math.max(1, height);

    if (layout === "rect") {
      const leafIdxEst = clamp(Math.round((wy + H / 2 - PADDING) / sy), 0, tree.leaves.length - 1);
      const leafId = tree.leaves[leafIdxEst];
      // Tracks are screen-space overlays: reconstruct screen x from world x
      const screenX = wx + W / 2 + offset.x;
      const labelW = showLeafLabels ? LABEL_RESERVE_PX : 0;
      const overlayTrackX = W - PADDING - effectiveTrackWidth - labelW;
      if (showTracks && screenX > overlayTrackX && screenX < W - PADDING + 6) return leafId;

      let cur: number | null = leafId;
      const pathNodes: number[] = [];
      while (cur != null) { pathNodes.push(cur); cur = tree.nodes[cur].parent; }

      let bestNode: number | null = null, bestDist = Infinity;
      for (const id of pathNodes) {
        const a = (coords as any)[id];
        const d = Math.hypot(wx - (-W / 2 + PADDING + sx * a.x), wy - (-H / 2 + PADDING + sy * a.y));
        if (d < bestDist) { bestDist = d; bestNode = id; }
      }
      return bestDist <= 18 ? bestNode : null;

    } else if (layout === "circular") {
      const R = Math.min(W, H) * CIRC_RADIUS_FRACTION;
      const N = tree.leaves.length || 1;
      const { trackStartRadius, trackOuterRadius } = computeCircularTrackRadii(W, H, { coords: coords as any[], maxX }, R, N, effectiveTrackWidth);
      const r = Math.hypot(wx, wy);
      if (r < 4 || r > trackOuterRadius + 80) return null;
      const { idx, inGap } = getAngleAndIndexFromMouse(wx, wy);
      if (inGap) return null;
      const leafId = tree.leaves[idx];
      if (showTracks && r > trackStartRadius && r < trackOuterRadius + 6) return leafId;

      let cur: number | null = leafId;
      const pathNodes: number[] = [];
      while (cur != null) { pathNodes.push(cur); cur = tree.nodes[cur].parent; }

      let bestNode: number | null = null, bestDist = Infinity;
      for (const id of pathNodes) {
        const aRect = (coords as any)[id];
        const P = rectToPolar(maxX > 0 ? aRect.x / maxX : 0, aRect.y, N, R, rotation, arc);
        const d = Math.hypot(wx - P.x, wy - P.y);
        if (d < bestDist) { bestDist = d; bestNode = id; }
      }
      return bestDist <= 18 / gZoom ? bestNode : null;

    } else {
      if (!unrootedLayout) return null;
      const { coords: uCoords, maxR: computedMaxR } = unrootedLayout;
      const R = (Math.min(W, H) * CIRC_RADIUS_FRACTION) / (computedMaxR || 1);
      const { ringR, trackOuterRingR } = computeUnrootedTrackRadii(W, H, { coords: uCoords, maxR: computedMaxR }, R, effectiveTrackWidth);
      const r = Math.hypot(wx, wy);

      if (showTracks && r > ringR && r < trackOuterRingR + 6) {
        const mouseAngle = Math.atan2(wy, wx);
        let bestDist = Infinity, bestLeaf: number | null = null;
        for (const leafId of tree.leaves) {
          let da = mouseAngle - uCoords[leafId].angle;
          while (da > Math.PI) da -= 2 * Math.PI;
          while (da < -Math.PI) da += 2 * Math.PI;
          if (Math.abs(da) < bestDist) { bestDist = Math.abs(da); bestLeaf = leafId; }
        }
        if (bestLeaf !== null && bestDist < (Math.PI / tree.leaves.length) * 1.5) return bestLeaf;
      }

      let bestNode: number | null = null, bestDist = Infinity;
      for (const nd of tree.nodes) {
        const d = Math.hypot(wx - uCoords[nd.id].x * R, wy - uCoords[nd.id].y * R);
        if (d < bestDist) { bestDist = d; bestNode = nd.id; }
      }
      return bestDist <= 20 / gZoom ? bestNode : null;
    }
  }

  // ==========================================================
  // Mouse move / tooltips
  // ==========================================================

  // Legend hit-test in canvas px: null when outside the legend box, otherwise
  // the specific element under the point (or null hit for the box background).
  function legendAt(x: number, y: number): { hit: LegendHit | null } | null {
    const lb = legendBoxRef.current;
    if (!lb || x < lb.x || y < lb.y || x > lb.x + lb.layout.w || y > lb.y + lb.layout.h) return null;
    const lx = x - lb.x, ly = y - lb.y;
    const hit = lb.layout.hits.find(h => lx >= h.x && lx <= h.x + h.w && ly >= h.y && ly <= h.y + h.h) ?? null;
    return { hit };
  }

  function onMouseMove(e: React.MouseEvent) {
    if (!tree || !rectLayout) return;
    const canvas = canvasRef.current!;
    const cont = containerRef.current!;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const W = cont.clientWidth, H = cont.clientHeight;

    const overLegend = legendAt(x, y);
    if (overLegend) {
      setHoverNode(null);
      setHoverInfo(null);
      setCursorStyle(overLegend.hit?.kind === "swatch" ? "pointer" : "move");
      return;
    }

    const wx = layout === "rect" ? x - W / 2 - offset.x : (x - W / 2 - offset.x) / gZoom;
    const wy = layout === "rect" ? (y - H / 2 - offset.y) / vZoom : (y - H / 2 - offset.y) / gZoom;

    let tip: string | null = null;
    let isHoveringClickable = false;
    const effectiveTrackWidth = getEffectiveTrackWidth();
    const { coords, height, maxX } = rectLayout;
    const sy = (H - 2 * PADDING) / Math.max(1, height);

    if (layout === "rect") {
      // Tracks and labels are screen-space overlays — use raw screen x for hit test
      const labelW = showLeafLabels ? LABEL_RESERVE_PX : 0;
      const overlayTrackX = W - PADDING - effectiveTrackWidth - labelW;
      if (x > overlayTrackX - 12 && x < W - PADDING + 20 && showTracks) {
        const leafIdxEst = clamp(Math.round((wy + H / 2 - PADDING) / sy), 0, tree.leaves.length - 1);
        const leafId = tree.leaves[leafIdxEst];
        isHoveringClickable = true;
        const name = tree.nodes[leafId].name || "";
        const row = annotations.get(name);
        tip = name;
        if (row) tip += ringTooltipLines(row).map(l => `\n${l}`).join("");
      }
    } else if (layout === "circular") {
      const R = Math.min(W, H) * CIRC_RADIUS_FRACTION;
      const N = tree.leaves.length || 1;
      const { trackStartRadius, trackOuterRadius } = computeCircularTrackRadii(W, H, { coords: coords as any[], maxX }, R, N, effectiveTrackWidth);
      const r = Math.hypot(wx, wy);
      if (showTracks && r > trackStartRadius - 12 && r < trackOuterRadius + 20) {
        const { idx, inGap } = getAngleAndIndexFromMouse(wx, wy);
        if (!inGap) {
          isHoveringClickable = true;
          const leafId = tree.leaves[idx];
          const name = tree.nodes[leafId].name || "";
          const row = annotations.get(name);
          tip = name;
          if (row) tip += ringTooltipLines(row).map(l => `\n${l}`).join("");
        }
      }
    } else if (layout === "unrooted" && unrootedLayout) {
      const { coords: uCoords, maxR: computedMaxR } = unrootedLayout;
      const R = (Math.min(W, H) * CIRC_RADIUS_FRACTION) / (computedMaxR || 1);
      const { ringR, trackOuterRingR } = computeUnrootedTrackRadii(W, H, { coords: uCoords, maxR: computedMaxR }, R, effectiveTrackWidth);
      const r = Math.hypot(wx, wy);
      if (showTracks && r > ringR - 12 && r < trackOuterRingR + 20) {
        const mouseAngle = Math.atan2(wy, wx);
        let bestDist = Infinity, bestLeaf: number | null = null;
        for (const leafId of tree.leaves) {
          let da = mouseAngle - uCoords[leafId].angle;
          while (da > Math.PI) da -= 2 * Math.PI;
          while (da < -Math.PI) da += 2 * Math.PI;
          if (Math.abs(da) < bestDist) { bestDist = Math.abs(da); bestLeaf = leafId; }
        }
        if (bestLeaf !== null && bestDist < (Math.PI / tree.leaves.length) * 1.5) {
          isHoveringClickable = true;
          const name = tree.nodes[bestLeaf].name || "";
          const row = annotations.get(name);
          tip = name;
          if (row) tip += ringTooltipLines(row).map(l => `\n${l}`).join("");
        }
      }
    }

    const nodeUnder = pickNodeFromWorld(wx, wy, W, H);
    setHoverNode(nodeUnder);
    if (nodeUnder !== null) isHoveringClickable = true;

    if (tip === null && nodeUnder != null && nodeUnder !== selectedNode) {
      const nd = tree.nodes[nodeUnder];
      const leaves = (nd as any).leaves ?? nd.R - nd.L;
      let info = `${leaves} leaves\nBranch: ${nd.length.toFixed(4)}`;
      if (nd.supports) info += `\nSupport: ${supportText(nd)}`;
      if (nd.isLeaf) {
        const name = nd.name || "";
        const row = annotations.get(name);
        tip = name;
        if (row && showTracks) tip += ringTooltipLines(row).map(l => `\n${l}`).join("");
        tip += "\n" + info;
      } else {
        tip = info;
      }
    }

    if (tip === null) {
      const pickedRange = pickRangeFromWorld(wx, wy, W, H);
      if (pickedRange?.range.label) { tip = pickedRange.range.label; isHoveringClickable = true; }
    }

    setCursorStyle(isHoveringClickable ? "pointer" : dragging.current ? "grabbing" : "grab");
    setHoverPos({ x, y });
    setHoverInfo(tip);
  }

  // ==========================================================
  // Click & drag
  // ==========================================================

  const openLegendSwatch = (edit: LegendEditTarget) => {
    if (edit.type === "category") setEditingColor({ trackKey: edit.trackKey, category: edit.category });
    else if (edit.type === "ranges") setEditingRangeGroup(edit.indices);
    else setEditingSupportSlot(edit.slot);
  };

  function onClick(e: React.MouseEvent) {
    if (!tree || wasDragging.current) { wasDragging.current = false; return; }

    const canvas = canvasRef.current!;
    const cont = containerRef.current!;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const W = cont.clientWidth, H = cont.clientHeight;

    // Clicks on the legend never select nodes; a click on a swatch recolours it.
    if (legendDragMoved.current) { legendDragMoved.current = false; return; }
    const onLegend = legendAt(x, y);
    if (onLegend) {
      if (onLegend.hit?.kind === "swatch" && onLegend.hit.edit) openLegendSwatch(onLegend.hit.edit);
      return;
    }

    if (showRangePanel) { setShowRangePanel(false); setEditingRangeIndex(null); }
    const wx = layout === "rect" ? x - W / 2 - offset.x : (x - W / 2 - offset.x) / gZoom;
    const wy = layout === "rect" ? (y - H / 2 - offset.y) / vZoom : (y - H / 2 - offset.y) / gZoom;

    const targetNode = pickNodeFromWorld(wx, wy, W, H);
    if (targetNode === selectedNode) { setSelectedNode(null); setShowRangePanel(false); }
    else { setSelectedNode(targetNode); setShowRangePanel(false); }
  }

  function onDoubleClick(e: React.MouseEvent) {
    if (!tree) return;
    const canvas = canvasRef.current!;
    const cont = containerRef.current!;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const W = cont.clientWidth, H = cont.clientHeight;

    // Double-click legend text to rename it in place.
    const onLegend = legendAt(x, y);
    if (onLegend) {
      const hit = onLegend.hit;
      if (hit && hit.kind !== "swatch") openLegendEdit(hit);
      return;
    }

    const wx = layout === "rect" ? x - W / 2 - offset.x : (x - W / 2 - offset.x) / gZoom;
    const wy = layout === "rect" ? (y - H / 2 - offset.y) / vZoom : (y - H / 2 - offset.y) / gZoom;

    const pickedRange = pickRangeFromWorld(wx, wy, W, H);
    if (pickedRange) {
      setSelectedNode(pickedRange.range.nodeId);
      setActiveRangeColor(pickedRange.range.color);
      setActiveRangeLabel(pickedRange.range.label || "");
      setEditingRangeIndex(pickedRange.index);
      setShowRangePanel(true);
    }
  }

  function onMouseDown(e: React.MouseEvent) {
    wasDragging.current = false;
    legendDragMoved.current = false;
    legendDrag.current = null;
    // Left button only: a right-click's mouseup goes to the context menu, which
    // would otherwise leave a drag stuck to the cursor.
    if (e.button !== 0 || e.ctrlKey) return;
    const lb = legendBoxRef.current;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (lb && rect && legendAt(e.clientX - rect.left, e.clientY - rect.top)) {
      // Drag the legend instead of panning the tree.
      legendDrag.current = { startX: e.clientX, startY: e.clientY, origX: lb.x, origY: lb.y, moved: false };
      setCursorStyle("move");
      return;
    }
    dragging.current = true;
    last.current = { x: e.clientX, y: e.clientY };
    setCursorStyle("grabbing");
  }

  function onMouseUp() {
    if (legendDrag.current) {
      legendDragMoved.current = legendDrag.current.moved;
      legendDrag.current = null;
    }
    dragging.current = false;
    setCursorStyle(hoverNode !== null ? "pointer" : "grab");
  }

  function onMouseLeave() {
    dragging.current = false;
    legendDrag.current = null;
    setHoverInfo(null);
    setHoverNode(null);
    setCursorStyle("grab");
  }

  function onMouseMoveWrap(e: React.MouseEvent) {
    // Drop any drag whose button was released outside our view of events.
    if ((e.buttons & 1) === 0) { legendDrag.current = null; dragging.current = false; }
    const ld = legendDrag.current;
    if (ld) {
      const dx = e.clientX - ld.startX, dy = e.clientY - ld.startY;
      if (!ld.moved && Math.hypot(dx, dy) < 3) return;
      ld.moved = true;
      setLegendPos({ x: ld.origX + dx, y: ld.origY + dy });
      return;
    }
    onMouseMove(e);
    if (!dragging.current) return;
    if (!wasDragging.current) { setShowRangePanel(false); setEditingRangeIndex(null); }
    wasDragging.current = true;
    const dx = e.clientX - last.current.x;
    const dy = e.clientY - last.current.y;
    last.current = { x: e.clientX, y: e.clientY };
    setOffset((o) => ({ x: o.x + dx, y: o.y + dy }));
  }

  // Bug fix: added lockHScale to the dependency array
  const onWheel = useCallback(
    (e: React.WheelEvent | WheelEvent) => {
      e.preventDefault();
      if (!canvasRef.current || !containerRef.current) return;
      const rect = canvasRef.current.getBoundingClientRect();
      const W = containerRef.current.clientWidth, H = containerRef.current.clientHeight;

      let x = (e as any).clientX - rect.left;
      let y = (e as any).clientY - rect.top;

      if (tree && selectedNode !== null) {
        if (layout === "rect" && rectLayout) {
          const { coords, height, maxX } = rectLayout;
          const sx = computeRectSx(W, maxX, getEffectiveTrackWidth());
          const sy = (H - 2 * PADDING) / Math.max(1, height);
          const a = (coords as any)[selectedNode];
          if (a) {
            x = W / 2 + offset.x + (-W / 2 + PADDING + sx * a.x);
            y = H / 2 + offset.y + vZoom * (-H / 2 + PADDING + sy * a.y);
          }
        } else if (layout === "circular" && rectLayout) {
          const { coords, maxX } = rectLayout;
          const R = Math.min(W, H) * CIRC_RADIUS_FRACTION;
          const N = tree.leaves.length || 1;
          const aRect = (coords as any)[selectedNode];
          if (aRect) {
            const P = rectToPolar(maxX > 0 ? aRect.x / maxX : 0, aRect.y, N, R, rotation, arc);
            x = W / 2 + offset.x + gZoom * P.x;
            y = H / 2 + offset.y + gZoom * P.y;
          }
        } else if (layout === "unrooted" && unrootedLayout) {
          const { coords, maxR } = unrootedLayout;
          const R = (Math.min(W, H) * CIRC_RADIUS_FRACTION) / (maxR || 1);
          const p = coords[selectedNode];
          if (p) { x = W / 2 + offset.x + gZoom * p.x * R; y = H / 2 + offset.y + gZoom * p.y * R; }
        }
      }

      if (layout === "rect") {
        const new_vZoom = Math.max(0.01, vZoom * ((e as any).deltaY < 0 ? 1.1 : 0.9));
        const wy_before = (y - H / 2 - offset.y) / vZoom;
        const new_offsetY = y - H / 2 - new_vZoom * wy_before;
        let new_offsetX = offset.x;

        if (!lockHScale && phylogram && rectLayout && tree) {
          const { coords, height } = rectLayout;
          const metrics = computeVisibleRectMetricsAt(new_vZoom, { x: new_offsetX, y: new_offsetY }, W, H, tree, coords as any[], height);
          if (metrics) {
            const span = metrics.span > 0 ? metrics.span : metrics.maxVisibleX;
            setHSpan(span);
            new_offsetX = computeRectAutoPanX(W, span, metrics.localRootX, PADDING);
          }
        }
        setOffset({ x: new_offsetX, y: new_offsetY });
        setVZoom(new_vZoom);
      } else {
        const new_gZoom = Math.max(0.01, gZoom * ((e as any).deltaY < 0 ? 1.1 : 0.9));
        const wx_before = (x - W / 2 - offset.x) / gZoom;
        const wy_before = (y - H / 2 - offset.y) / gZoom;
        setOffset({ x: x - W / 2 - new_gZoom * wx_before, y: y - H / 2 - new_gZoom * wy_before });
        setGZoom(new_gZoom);
      }
    },
    [layout, vZoom, gZoom, offset.x, offset.y, rectLayout, unrootedLayout, tree, selectedNode, hSpan, phylogram, rotation, arc, lockHScale]
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const handleWheel = (e: WheelEvent) => onWheel(e as any);
    canvas.addEventListener("wheel", handleWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", handleWheel);
  }, [onWheel]);

  // ==========================================================
  // Zoom helpers
  // ==========================================================

  const zoomByFactor = (factor: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const W = rect.width, H = rect.height;
    let x = W / 2, y = H / 2;

    if (tree && selectedNode !== null) {
      if (layout === "rect" && rectLayout) {
        const { coords, height, maxX } = rectLayout;
        const sx = computeRectSx(W, maxX, getEffectiveTrackWidth());
        const sy = (H - 2 * PADDING) / Math.max(1, height);
        const a = (coords as any)[selectedNode];
        if (a) { x = W / 2 + offset.x + (-W / 2 + PADDING + sx * a.x); y = H / 2 + offset.y + vZoom * (-H / 2 + PADDING + sy * a.y); }
      } else if (layout === "circular" && rectLayout) {
        const { coords, maxX } = rectLayout;
        const R = Math.min(W, H) * CIRC_RADIUS_FRACTION;
        const N = tree.leaves.length || 1;
        const aRect = (coords as any)[selectedNode];
        if (aRect) {
          const P = rectToPolar(maxX > 0 ? aRect.x / maxX : 0, aRect.y, N, R, rotation, arc);
          x = W / 2 + offset.x + gZoom * P.x; y = H / 2 + offset.y + gZoom * P.y;
        }
      } else if (layout === "unrooted" && unrootedLayout) {
        const { coords, maxR } = unrootedLayout;
        const R = (Math.min(W, H) * CIRC_RADIUS_FRACTION) / (maxR || 1);
        const p = coords[selectedNode];
        if (p) { x = W / 2 + offset.x + gZoom * p.x * R; y = H / 2 + offset.y + gZoom * p.y * R; }
      }
    }

    if (layout === "rect") {
      const new_vZoom = Math.max(0.01, vZoom * factor);
      const wy_before = (y - H / 2 - offset.y) / vZoom;
      setOffset((o) => ({ x: o.x, y: y - H / 2 - new_vZoom * wy_before }));
      setVZoom(new_vZoom);
    } else {
      const new_gZoom = Math.max(0.01, gZoom * factor);
      const wx_before = (x - W / 2 - offset.x) / gZoom;
      const wy_before = (y - H / 2 - offset.y) / gZoom;
      setOffset({ x: x - W / 2 - new_gZoom * wx_before, y: y - H / 2 - new_gZoom * wy_before });
      setGZoom(new_gZoom);
    }
  };

  const handleZoomIn = () => zoomByFactor(1.2);
  const handleZoomOut = () => zoomByFactor(1 / 1.2);
  const handleFrameAll = () => { setOffset({ x: 0, y: 0 }); setVZoom(1); setGZoom(1); };

  // Keyboard shortcuts — use a ref so the effect never needs to re-register.
  const kbRef = useRef<(e: KeyboardEvent) => void>(() => {});
  kbRef.current = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomByFactor(1.2); }
    else if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomByFactor(1 / 1.2); }
    else if (e.key === "f" || e.key === "F") { e.preventDefault(); setOffset({ x: 0, y: 0 }); setVZoom(1); setGZoom(1); }
    else if (e.key === "Escape") { e.preventDefault(); setSelectedNode(null); setShowRangePanel(false); }
    else if ((e.key === "r" || e.key === "R") && selectedNode !== null && tree) { e.preventDefault(); handleReroot(); }
    else if ((e.key === "c" || e.key === "C") && selectedNode !== null) { e.preventDefault(); handleColorRangeClick(); }
    else if (e.key === "Enter" && showRangePanel) { e.preventDefault(); confirmColorRange(); }
  };
  useEffect(() => {
    const handler = (e: KeyboardEvent) => kbRef.current(e);
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, []);

  // ==========================================================
  // Horizontal scale helpers (rect phylogram)
  // ==========================================================

  function computeRectAutoPanX(W: number, span: number, localRootX: number, padding = PADDING): number {
    const targetWidth = W - 2 * padding;
    const sx = span > 0 ? targetWidth / span : targetWidth;
    return -sx * localRootX;
  }

  function computeVisibleRectMetricsAt(
    vZoomP: number,
    offsetP: { x: number; y: number },
    W: number,
    H: number,
    tree: Tree,
    rectCoords: any[],
    rectHeight: number
  ) {
    const sy = (H - 2 * PADDING) / Math.max(1, rectHeight);
    const topWy = (0 - H / 2 - offsetP.y) / vZoomP;
    const bottomWy = (H - H / 2 - offsetP.y) / vZoomP;
    let visibleStart = clamp(Math.floor((topWy + H / 2 - PADDING) / sy) - 1, 0, tree.leaves.length);
    let visibleEnd = clamp(Math.ceil((bottomWy + H / 2 - PADDING) / sy) + 1, 0, tree.leaves.length);
    if (visibleEnd < visibleStart) [visibleStart, visibleEnd] = [visibleEnd, visibleStart];

    let maxVisibleX = 0;
    for (let i = visibleStart; i < visibleEnd; i++) {
      const p = rectCoords[tree.leaves[i]];
      if (p && p.x > maxVisibleX) maxVisibleX = p.x;
    }

    if (tree.leaves.length === 0) return { visibleStart, visibleEnd, localRootX: 0, maxVisibleX: 0, span: 0 };
    const leftLeafId = tree.leaves[clamp(visibleStart, 0, tree.leaves.length - 1)];
    const rightLeafId = tree.leaves[clamp(visibleEnd - 1, 0, tree.leaves.length - 1)];

    function lca(aId: number, bId: number): number {
      const j = tree.nodes[bId].leafIndex;
      let u: number | null = aId;
      while (u != null) {
        const n: Node = tree.nodes[u];
        if (n.L <= j && j < n.R) return u;
        u = n.parent;
      }
      return tree.root;
    }

    const rootId = lca(leftLeafId, rightLeafId);
    const localRootX = rectCoords[rootId]?.x ?? 0;
    const span = Math.max(0, maxVisibleX - localRootX);
    return { visibleStart, visibleEnd, localRootX, maxVisibleX, span };
  }

  // ==========================================================
  // Track UI helpers
  // ==========================================================

  // Keyboard fallback for the drag handle (Arrow keys while it has focus).
  const moveTrack = (index: number, direction: "up" | "down") => {
    const newConfig = [...trackConfig];
    const target = direction === "up" ? index - 1 : index + 1;
    if (target < 0 || target >= newConfig.length) return;
    [newConfig[index], newConfig[target]] = [newConfig[target], newConfig[index]];
    setTrackConfig(newConfig);
  };

  // Drag-and-drop: move the dragged track to just before/after the row it was dropped on.
  const dropTrack = (targetIndex: number, after: boolean) => {
    const fromKey = dragTrackKey.current;
    dragTrackKey.current = null;
    setTrackDropTarget(null);
    if (!fromKey) return;
    setTrackConfig(prev => {
      const from = prev.findIndex(t => t.key === fromKey);
      if (from < 0) return prev;
      let to = targetIndex + (after ? 1 : 0);
      if (from < to) to -= 1;
      if (to === from) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  };

  // ==========================================================
  // Legend editing
  // ==========================================================

  // Range legend entries are keyed by label + colour (rangeEntryId); when either
  // changes, carry the entry's saved position and hidden state over to its new id.
  const renameRangeEntry = (oldId: string, newId: string) => {
    if (oldId === newId) return;
    setLegendEntryOrder(prev => {
      const order = prev["ranges"];
      if (!order || !order.includes(oldId)) return prev;
      const next = order.filter(id => id !== newId).map(id => (id === oldId ? newId : id));
      return { ...prev, ranges: next };
    });
    setLegendHiddenEntries(prev => {
      if (!prev.has(oldId)) return prev;
      const next = new Set(prev);
      next.delete(oldId);
      next.add(newId);
      return next;
    });
  };

  const openLegendEdit = (hit: LegendHit) => {
    legendEditClosed.current = false;
    setLegendEdit({ hit, value: hit.text ?? "" });
  };

  const closeLegendEdit = () => {
    legendEditClosed.current = true;
    setLegendEdit(null);
  };

  const commitLegendEdit = (raw: string) => {
    if (!legendEdit || legendEditClosed.current) return;
    const { hit } = legendEdit;
    const v = raw.trim();
    // Unchanged text (e.g. clicking away) must not turn a display default such
    // as an unlabelled range's "Node 12" into real data or an override.
    if (v === (hit.text ?? "").trim()) { closeLegendEdit(); return; }
    // Empty text (or a category's own name) reverts an override to its default.
    const isDefault = !v || (hit.edit?.type === "category" && v === hit.edit.category);
    const setOverride = (id: string) =>
      setLegendLabels(prev => {
        const next = { ...prev };
        if (isDefault) delete next[id]; else next[id] = v;
        return next;
      });
    if (hit.kind === "title") {
      setLegendTitle(v);
    } else if (hit.kind === "section") {
      const key = hit.id.startsWith("track:") ? hit.id.slice("track:".length) : null;
      if (key !== null && trackConfig.some(t => t.key === key)) {
        // A ring's main section shares the ring's display name with the panel.
        if (v) setTrackConfig(prev => prev.map(t => (t.key === key ? { ...t, label: v } : t)));
      } else {
        setOverride(hit.id);
      }
    } else if (hit.kind === "entry") {
      if (hit.edit?.type === "ranges") {
        // Range labels are user data already, so rename the ranges themselves.
        const idx = new Set(hit.edit.indices);
        const r0 = ranges[hit.edit.indices[0]];
        if (r0) renameRangeEntry(rangeEntryId(r0.label || `Node ${r0.nodeId}`, r0.color), rangeEntryId(v || `Node ${r0.nodeId}`, r0.color));
        setRanges(prev => prev.map((r, i) => (idx.has(i) ? { ...r, label: v } : r)));
      } else {
        setOverride(hit.id);
      }
    }
    closeLegendEdit();
  };

  const hideLegendItem = (hit: LegendHit) => {
    if (hit.kind === "title") setLegendTitle("");
    else if (hit.kind === "section") setLegendExcluded(prev => new Set(prev).add(hit.id));
    else setLegendHiddenEntries(prev => new Set(prev).add(hit.id));
    closeLegendEdit();
  };

  const toggleLegendSection = (id: string, include: boolean) =>
    setLegendExcluded(prev => {
      const next = new Set(prev);
      if (include) next.delete(id); else next.add(id);
      return next;
    });


  const updateTrack = (index: number, key: "type" | "height" | "visible" | "label", value: any) => {
    const newConfig = [...trackConfig];
    const track = { ...newConfig[index] };
    if (key === "type") { track.type = value; track.userType = true; }
    if (key === "height") track.height = clamp(Number(value) || 0, 1, 400);
    if (key === "visible") track.visible = !!value;
    if (key === "label") track.label = String(value);
    newConfig[index] = track;
    setTrackConfig(newConfig);
    // A column switched to categorical needs colours for its values.
    if (key === "type" && value === "categorical" && !colorMaps.has(track.key)) {
      const cmap = new Map<string, string>();
      for (const row of annotations.values()) {
        const v = cellValue(row, track.key);
        if (v !== "" && !cmap.has(v)) cmap.set(v, originalCategoryColor(v));
      }
      setColorMaps(prev => new Map(prev).set(track.key, cmap));
    }
  };

  // Column picker choices for ring options / the Add ring form.
  const columnChoices = columnRings.map(t => ({ key: t.key, label: t.label, numeric: (numStats.get(t.key)?.count ?? 0) > 0 }));

  const clipFits = (t: TrackConfig) =>
    !!styleClip && styleClip.kind === (t.kind ?? "column") && (!isColumnRing(t) || styleClip.type === t.type);

  // New multi-column ring (heatmap, domains …) over the chosen columns, added outermost.
  const addRing = (kind: RingKind, fields: string[], label: string) => {
    const m = RING_MODULES.find(x => x.kind === kind);
    if (!m || fields.length === 0) return;
    let n = 1;
    while (trackConfig.some(t => t.key === `ring:${kind}:${n}`)) n++;
    // Keys are never reused (legend state is keyed by them).
    const key = `ring:${kind}:${Date.now().toString(36)}`;
    // Start from the module defaults, then take colours from any loaded colour key.
    const opts: Record<string, any> = { ...m.defaults(fields, ringInfo) };
    for (const f of m.options) {
      if (f.type === "fieldColors") {
        const fc: Record<string, string> = {};
        for (const k of fields) { const c = colorKey.get(k)?.get("(color)"); if (c) fc[k] = c; }
        if (Object.keys(fc).length) opts[f.key] = { ...(opts[f.key] ?? {}), ...fc };
      } else if (f.type === "gradient") {
        const km = colorKey.get(fields[0]);
        const low = km?.get("(low)"), mid = km?.get("(mid)"), high = km?.get("(high)");
        if (low || high) opts[f.key] = [low ?? "#ffffff", ...(mid ? [mid] : []), high ?? "#000000"];
      } else if (f.type === "categoryColors") {
        const cc: Record<string, string> = {};
        for (const k of fields) for (const [v, c] of colorKey.get(k) ?? []) if (!v.startsWith("(")) cc[v] = c;
        if (Object.keys(cc).length) opts[f.key] = { ...(opts[f.key] ?? {}), ...cc };
      }
    }
    const ring: TrackConfig = {
      key, kind, fields, label: label.trim() || `${m.title}${n > 1 ? ` ${n}` : ""}`,
      type: "categorical", height: 40, visible: true, opts,
    };
    setTrackConfig(prev => [...prev, ring]);
    setShowLegendKey(key);
  };

  // Remove a multi-column ring and forget its legend settings.
  const removeRing = (key: string) => {
    setTrackConfig(prev => prev.filter(t => t.key !== key));
    const sid = `track:${key}`;
    const mine = (id: string) => id === sid || id.startsWith(`${sid}\x00`) || id.startsWith(`${sid}:`);
    setLegendExcluded(prev => new Set([...prev].filter(id => !mine(id))));
    setLegendHiddenEntries(prev => new Set([...prev].filter(id => !mine(id))));
    setLegendLabels(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => !mine(id))));
    setLegendEntryOrder(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => !mine(id))));
    setLegendOrder(prev => prev.filter(id => !mine(id)));
  };

  const patchTrack = (key: string, patch: Partial<TrackConfig>) =>
    setTrackConfig(prev => prev.map(t => (t.key === key ? { ...t, ...patch } : t)));

  // Load colours into one ring only (Style → Load colours…), so a colour file
  // never recolours other columns that share category names.
  const [ringColorNote, setRingColorNote] = useState<{ key: string; text: string } | null>(null);
  const loadRingColors = async (t: TrackConfig, file: File) => {
    const { entries, skipped } = parseColorList(await file.text());
    // A colour key that names columns: use the rows for this ring if there are any.
    const names = new Set([t.key, t.label, ...(t.fields ?? [])]);
    const mine = entries.filter(e => !e.column || names.has(e.column));
    const use = mine.length ? mine : entries;
    const byValue = new Map(use.map(e => [e.value, e.color]));
    const note = (applied: number, of: number, what: string) =>
      setRingColorNote({ key: t.key, text: `${file.name}: ${applied} of ${of} colours applied${what}${skipped ? ` (${skipped} rows without a colour)` : ""}` });
    if (isColumnRing(t) && t.type === "categorical") {
      const cur = colorMaps.get(t.key) ?? new Map<string, string>();
      const hits = [...byValue].filter(([v]) => cur.has(v));
      setColorMaps(prev => {
        const next = new Map(prev);
        const m = new Map(prev.get(t.key) ?? []);
        for (const [v, c] of hits) m.set(v, c);
        next.set(t.key, m);
        return next;
      });
      const missing = byValue.size - hits.length;
      note(hits.length, byValue.size, missing ? `; ${missing} values are not in this ring` : "");
    } else if (isColumnRing(t)) {
      const cont = keyedContStyle(t, byValue);
      if (cont) patchTrack(t.key, { cont });
      note(cont ? 1 : 0, 1, cont ? "" : ' — a numeric ring needs "(color)" or "(low)" / "(high)" rows');
    } else {
      const m = ringModule(t);
      const opts: Record<string, any> = { ...(t.opts ?? {}) };
      let applied = 0;
      for (const f of m.options) {
        if (f.type === "fieldColors") {
          const fc: Record<string, string> = { ...(opts[f.key] ?? {}) };
          for (const k of t.fields ?? []) {
            const c = byValue.get(k) ?? entries.find(e => e.column === k && e.value === "(color)")?.color;
            if (c) { fc[k] = c; applied++; }
          }
          opts[f.key] = fc;
        } else if (f.type === "gradient") {
          const low = byValue.get("(low)"), mid = byValue.get("(mid)"), high = byValue.get("(high)");
          if (low || high) { opts[f.key] = [low ?? "#ffffff", ...(mid ? [mid] : []), high ?? "#000000"]; applied++; }
        } else if (f.type === "categoryColors") {
          const cats = new Set(m.categories?.(t, f.key, ringInfo) ?? []);
          const cc: Record<string, string> = { ...(opts[f.key] ?? {}) };
          for (const [v, c] of byValue) if (cats.has(v)) { cc[v] = c; applied++; }
          opts[f.key] = cc;
        }
      }
      patchTrack(t.key, { opts });
      note(applied, byValue.size, "");
    }
  };

  // Columns with numeric values (for "shade by").
  const numericColumns = columnRings
    .filter(t => (numStats.get(t.key)?.count ?? 0) > 0)
    .map(t => ({ key: t.key, label: t.label }));

  // Paste a copied ring style. Categorical: colours by category name, then the
  // remaining source colours in order; shading (scale + low colours) comes too.
  // Continuous: display mode, colours and scale type (this ring keeps its min/max).
  const pasteStyleTo = (t: TrackConfig) => {
    const clip = styleClip;
    if (!clip || !clipFits(t)) return;
    if (!isColumnRing(t)) {
      const m = ringModule(t);
      const src: Record<string, any> = clip.opts ? JSON.parse(JSON.stringify(clip.opts)) : {};
      const opts: Record<string, any> = { ...(t.opts ?? {}), ...src };
      const tf = t.fields ?? [], sf = clip.fields ?? [];
      for (const f of m.options) {
        // Column choices belong to the target ring.
        if (f.type === "column") opts[f.key] = t.opts?.[f.key] ?? null;
        // Per-field colours/shapes follow field position.
        if ((f.type === "fieldColors" || f.type === "fieldShapes") && src[f.key] && sf.length) {
          const mapped: Record<string, string> = {};
          tf.forEach((fk, i) => { const v = src[f.key][sf[i % sf.length]]; if (v !== undefined) mapped[fk] = v; });
          opts[f.key] = mapped;
        }
        // Category colours merge into the target's own.
        if (f.type === "categoryColors") opts[f.key] = { ...(t.opts?.[f.key] ?? {}), ...(src[f.key] ?? {}) };
      }
      patchTrack(t.key, { opts, border: clip.border ? { ...clip.border } : undefined, gap: clip.gap });
      return;
    }
    if (t.type === "categorical") {
      const target = colorMaps.get(t.key);
      if (!target) return;
      setColorMaps(prev => new Map(prev).set(t.key, pasteCategoryColors(clip, target)));
      let shade = null;
      if (clip.shade) {
        // Dense low map over the source categories (unset = white), so one custom
        // low colour doesn't spill onto categories that were white in the source.
        const lows = pasteCategoryColors(
          { ...clip, colors: clip.colors.map(([cat]) => [cat, clip.shade!.low[cat] ?? DEFAULT_SHADE_LOW] as [string, string]) },
          new Map([...target.keys()].map(k => [k, DEFAULT_SHADE_LOW]))
        );
        const byOk = columnRings.some(c => c.key === clip.shade!.by && c.key !== t.key);
        shade = { ...clip.shade, by: byOk ? clip.shade.by : (t.shade?.by ?? ""), low: Object.fromEntries(lows) };
        if (!shade.by) shade = null;
      }
      patchTrack(t.key, { shade, border: clip.border ? { ...clip.border } : undefined, gap: clip.gap });
    } else if (clip.cont) {
      const cur = contStyle(t);
      patchTrack(t.key, {
        cont: { ...clip.cont, stops: [...clip.cont.stops], min: cur.min, max: cur.max },
        border: clip.border ? { ...clip.border } : undefined, gap: clip.gap,
      });
    }
  };

  const handleColorChange = (newColor: string) => {
    if (!editingColor) return;
    const { trackKey, category } = editingColor;
    setColorMaps((prev) => {
      const newMaps = new Map(prev);
      const trackMap = new Map(newMaps.get(trackKey));
      trackMap.set(category, newColor);
      newMaps.set(trackKey, trackMap);
      return newMaps;
    });
  };

  const applyPalette = (trackKey: string, paletteName: string) => {
    const palette = CATEGORICAL_PALETTES.find(p => p.name === paletteName);
    if (!palette) return;
    setColorMaps((prev) => {
      const newMaps = new Map(prev);
      const oldMap = newMaps.get(trackKey);
      if (!oldMap) return prev;
      const newMap = new Map<string, string>();
      let i = 0;
      for (const cat of oldMap.keys()) {
        newMap.set(cat, palette.colors[i % palette.colors.length]);
        i++;
      }
      newMaps.set(trackKey, newMap);
      return newMaps;
    });
  };

  const currentLegendMap = showLegendKey ? colorMaps.get(showLegendKey) : null;

  // ==========================================================
  // Selection actions
  // ==========================================================

  const handleReroot = () => {
    if (selectedNode === null || !tree) return;
    rerootAtNode(tree, selectedNode, ladderize);
    setOffset({ x: 0, y: 0 });
    setVZoom(1); setGZoom(1);
    setTree({ ...tree });
    setShowRangePanel(false);
  };

  const sessionInputRef = useRef<HTMLInputElement>(null);
  const newickInputRef = useRef<HTMLInputElement | null>(null);
  const csvInputRef = useRef<HTMLInputElement | null>(null);

  const handleExportSvg = () => {
    if (!tree || !containerRef.current) return;
    const cont = containerRef.current;
    const W = cont.clientWidth, H = cont.clientHeight;
    const f = (n: number) => n.toFixed(2);
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

    // Background ranges: one filled path per range (the on-screen shape), named after the range.
    // "In front": held back and written after the branches (frontRanges).
    const frontRanges: string[] = [];
    const svgRanges = (to: string[], shapeOf: (r: ColoredRange) => [number, number][] | null, fmt: (n: number) => string, escape: (s: string) => string) => {
      const out = rangeInFront ? frontRanges : to;
      out.push('<g id="coloured-ranges">');
      ranges.forEach((r, i) => {
        if (!tree.nodes[r.nodeId]) return;
        const shape = shapeOf(r);
        if (!shape || shape.length < 3) return;
        const name = r.label || `Range ${i + 1}`;
        out.push(`<path id="range-${i + 1}" fill="${r.color}" fill-opacity="${+rangeOpacity.toFixed(3)}" d="${polygonPathData(shape, fmt)}"><title>${escape(name)}</title></path>`);
      });
      out.push('</g>');
    };

    // Rebuild skipNode (same logic as draw())
    const skipNode = new Uint8Array(tree.nodes.length);
    {
      const stk = [tree.root];
      while (stk.length) {
        const id = stk.pop()!;
        if (skipNode[id] === 2) continue;
        const nd = tree.nodes[id];
        if (id !== tree.root && collapsedNodes.has(id)) {
          skipNode[id] = 1;
          const inner = [...nd.children];
          while (inner.length) { const u = inner.pop()!; skipNode[u] = 2; for (const c of tree.nodes[u].children) inner.push(c); }
          continue;
        }
        for (const ch of nd.children) stk.push(ch);
      }
    }

    const effectiveTrackW = getEffectiveTrackWidth();
    const lines: string[] = [];

    // Branch colour with the canvas's precedence: range (branch mode) → branch-colour column → support → default.
    const rangeBranch = rangeBranchColors(tree);
    const svgBranchColor = (id: number) =>
      rangeBranch.get(id) ?? decorBranchColors?.[id] ??
      (optSupportColouring && nodeSupport[id] !== undefined ? supportColor(nodeSupport[id]!) : optBranchColor);

    // One leaf label (renamed text, colour, style, optional background box).
    const measureCtx = canvasRef.current?.getContext("2d") ?? null;
    const svgLabel = (leafId: number, name: string, x: number, y: number, anchor: string, rot: number, fz: number): string[] => {
      const text = labelText(leafId, name);
      const st = labelStyle(leafId);
      const row = leafRow(leafId);
      const color = annHighlight && annMatches?.flag[leafId] ? annHighlightColor : decorLabelColorFn?.(row) ?? rangeBranch.get(leafId) ?? "#222";
      const tf = rot ? ` transform="rotate(${f(rot)},${f(x)},${f(y)})"` : "";
      const out: string[] = [];
      const bg = decorLabelBgFn?.(row);
      if (bg && measureCtx) {
        measureCtx.font = `${st?.italic ? "italic " : ""}${st?.bold ? "bold " : ""}${fz}px sans-serif`;
        const w = measureCtx.measureText(text).width;
        const x0 = anchor === "end" ? x - w - fz * 0.15 : x - fz * 0.15;
        out.push(`<rect x="${f(x0)}" y="${f(y - fz * 0.62)}" width="${f(w + fz * 0.3)}" height="${f(fz * 1.24)}" fill="${bg}" fill-opacity="${decor.labelBgAlpha}"${tf}/>`);
      }
      const attrs = [
        `x="${f(x)}"`, `y="${f(y)}"`, anchor !== "start" ? `text-anchor="${anchor}"` : "",
        color !== "#222" ? `fill="${color}"` : "", st?.bold ? `font-weight="bold"` : "", st?.italic ? `font-style="italic"` : "",
      ].filter(Boolean).join(" ");
      out.push(`<text ${attrs}${tf}>${esc(text)}</text>`);
      return out;
    };
    lines.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
    lines.push('<rect width="100%" height="100%" fill="white"/>');

    // Screen-space visibility check (same role as worldVisible in canvas draw)
    const svgMargin = 20;
    const svgVisible = (sx: number, sy: number) =>
      sx >= -svgMargin && sx <= W + svgMargin && sy >= -svgMargin && sy <= H + svgMargin;

    // ── Rect layout ──────────────────────────────────────────────────────────
    if (layout === "rect" && rectLayout) {
      const { coords, height: rectHeight, maxX: rectMaxX } = rectLayout;
      const sx = computeRectSx(W, rectMaxX, effectiveTrackW);
      const sy = (H - 2 * PADDING) / Math.max(1, rectHeight);
      const labelW = showLeafLabels ? LABEL_RESERVE_PX : 0;
      const overlayTrackX = W - PADDING - effectiveTrackW - labelW;
      const overlayLabelX = W - PADDING - labelW + 4;
      const leafSpacingPx = sy * vZoom;
      const cx = W / 2 + offset.x, cy = H / 2 + offset.y;
      const nsX = (nodeX: number) => cx + (-W / 2 + PADDING + sx * nodeX);
      const nsY = (nodeY: number) => cy + vZoom * (-H / 2 + PADDING + sy * nodeY);
      const lw = optBranchThickness;

      // Visible leaf range (same calculation as canvas draw())
      const topWy = (0 - H / 2 - offset.y) / vZoom;
      const bottomWy = (H - H / 2 - offset.y) / vZoom;
      const visLeafStart = clamp(Math.floor((topWy + H / 2 - PADDING) / sy) - 1, 0, tree.leaves.length);
      const visLeafEnd   = clamp(Math.ceil((bottomWy + H / 2 - PADDING) / sy) + 1, 0, tree.leaves.length);

      // Colored ranges
      if (rangeDisplayMode === "background") {
        const trackRight = cx + computeRectTrackStartX(W, sx, rectMaxX) + effectiveTrackW;
        svgRanges(lines, (r) => {
          const nd = tree.nodes[r.nodeId]; const a = (coords as any)[nd.id];
          return rectRangeShape(nsX(a.x), nsY(nd.L), trackRight, nsY(nd.R - 1) + leafSpacingPx, rangeExtend, rangeRound);
        }, f, esc);
      }

      // Branches — stroked paths, LOD-culled like canvas.
      // vPaths: vertical clade-connector lines (stroke-width = lw)
      // hPaths: horizontal branch-length lines (stroke-width = lw/vZoom)
      const vPaths = new Map<string, string[]>();
      const hPaths = new Map<string, string[]>();
      for (const nd of tree.nodes) {
        if (skipNode[nd.id] === 2) continue;
        if (nd.R <= visLeafStart || nd.L >= visLeafEnd) continue;
        if (nd.id !== tree.root && skipNode[nd.id] === 0) {
          if ((nd.R - nd.L) * sy * vZoom < optLodMinPx && optLodMinPx > 0) continue;
        }
        const a = (coords as any)[nd.id];
        const xp = nsX(a.x), yp = nsY(a.y);
        const cP = svgBranchColor(nd.id);
        for (const ch of nd.children) {
          if (skipNode[ch] === 2) continue;
          const b = (coords as any)[ch];
          const xc = nsX(b.x), yc = nsY(b.y);
          const cC = svgBranchColor(ch);
          const vh = Math.abs(yc - yp);
          if (vh >= MIN_EDGE_PIXELS) {
            const kP = `${cP}|${nodeWidthPx[nd.id]}`;
            if (!vPaths.has(kP)) vPaths.set(kP, []);
            vPaths.get(kP)!.push(`M ${f(xp)},${f(Math.min(yp, yc))} v ${f(vh)}`);
          }
          const hw = Math.abs(xc - xp);
          if (hw >= MIN_EDGE_PIXELS) {
            const kC = `${cC}|${nodeWidthPx[ch]}`;
            if (!hPaths.has(kC)) hPaths.set(kC, []);
            hPaths.get(kC)!.push(`M ${f(Math.min(xp, xc))},${f(yc)} h ${f(hw)}`);
          }
        }
      }
      lines.push('<g id="branches">');
      for (const [key, paths] of vPaths) { const [color, w] = key.split("|"); lines.push(`<path stroke="${color}" stroke-width="${f(Number(w))}" fill="none" d="${paths.join(" ")}"/>`); }
      const swH = f(lw / vZoom);
      for (const [key, paths] of hPaths) { const [color, w] = key.split("|"); lines.push(`<path stroke="${color}" stroke-width="${f(Number(w) / vZoom)}" fill="none" d="${paths.join(" ")}"/>`); }
      lines.push('</g>');
      lines.push(...frontRanges.splice(0));

      // Annotation rings (same slots, LOD and drawing code as the canvas)
      if (showTracks && effectiveTrackW > 0) {
        const leafStep = leafSpacingPx > 0 ? Math.max(1, Math.floor(optLodMinPx / leafSpacingPx)) : 1;
        const rowY = (i: number) => H / 2 + offset.y + vZoom * (-H / 2 + PADDING + sy * i);
        const slots = rectSlots(rowY, leafSpacingPx, visLeafStart, visLeafEnd, leafStep, skipNode);
        lines.push('<g id="annotations">');
        renderRingStack(
          base => svgBand(lines, { kind: "rect", x0: base }, f),
          overlayTrackX, 1, slots,
          rowY(0) - leafSpacingPx / 2, rowY(tree.leaves.length - 1) + leafSpacingPx / 2, false,
          undefined, { min: -svgMargin, max: W + svgMargin }
        );
        lines.push('</g>');
      }

      // Leaf labels — only within visible leaf range
      if (showLeafLabels && leafSpacingPx >= 6) {
        const fz = Math.min(Math.floor(leafSpacingPx * 0.75 * optFontScale), 13 * optFontScale);
        lines.push(`<g id="labels" font-family="sans-serif" font-size="${f(fz)}" fill="#222" dominant-baseline="middle">`);
        for (let i = visLeafStart; i < visLeafEnd; i++) {
          const leafId = tree.leaves[i]; if (skipNode[leafId] === 2) continue;
          const name = tree.nodes[leafId].name; if (!name) continue;
          const sY = H / 2 + offset.y + vZoom * (-H / 2 + PADDING + sy * i);
          if (sY < 0 || sY > H) continue;
          lines.push(...svgLabel(leafId, name, overlayLabelX, sY, "start", 0, fz));
        }
        lines.push('</g>');
      }

    // ── Circular layout ───────────────────────────────────────────────────────
    } else if (layout === "circular" && rectLayout) {
      const { coords, maxX: rectMaxX } = rectLayout;
      const R = Math.min(W, H) * CIRC_RADIUS_FRACTION;
      const N = tree.leaves.length || 1;
      const startAngleDeg = rotation, arcDeg = arc;
      const cx = W / 2 + offset.x, cy = H / 2 + offset.y;
      const gp = (p: { x: number; y: number }) => ({ x: cx + gZoom * p.x, y: cy + gZoom * p.y });
      const getPolar = (id: number) => {
        const pr = (coords as any)[id];
        return rectToPolar(rectMaxX > 0 ? pr.x / rectMaxX : 0, pr.y, N, R, startAngleDeg, arcDeg);
      };
      const { trackStartRadius, trackOuterRadius } = computeCircularTrackRadii(W, H, { coords: coords as any[], maxX: rectMaxX }, R, N, effectiveTrackW);
      const arcRad = (arcDeg * Math.PI) / 180;
      const anglePerLeaf = N > 0 ? arcRad / N : 0;
      const lw = optBranchThickness;

      // Colored ranges
      if (rangeDisplayMode === "background") {
        svgRanges(lines, (r) => {
          const nd = tree.nodes[r.nodeId];
          const a0 = (startAngleDeg * Math.PI) / 180 - (nd.L / N) * arcRad;
          const a1 = (startAngleDeg * Math.PI) / 180 - (nd.R / N) * arcRad;
          return sectorRangeShape(cx, cy, Math.max(0, getPolar(nd.id).radius) * gZoom, trackOuterRadius * gZoom, a0, a1, rangeExtend, rangeRound);
        }, f, esc);
      }

      // Branches — batch by colour, LOD-culled like canvas
      const bPaths = new Map<string, string[]>();
      for (const nd of tree.nodes) {
        if (skipNode[nd.id] === 2) continue;
        // Auto-collapse tiny clades
        if (nd.id !== tree.root && skipNode[nd.id] === 0) {
          if ((nd.R - nd.L) * anglePerLeaf * trackOuterRadius * gZoom < optLodMinPx && optLodMinPx > 0) continue;
        }
        const P = getPolar(nd.id); const Ps = gp(P);
        if (!svgVisible(Ps.x, Ps.y)) continue;
        const cP = svgBranchColor(nd.id);
        for (const ch of nd.children) {
          if (skipNode[ch] === 2) continue;
          const C = getPolar(ch); const Cs = gp(C);
          if (!svgVisible(Ps.x, Ps.y) && !svgVisible(Cs.x, Cs.y)) continue;
          const cC = svgBranchColor(ch);
          if (P.radius > 0) {
            let da = C.angle - P.angle;
            if (da > Math.PI) da -= 2 * Math.PI; else if (da < -Math.PI) da += 2 * Math.PI;
            const sw = da >= 0 ? 1 : 0;
            const arcR = P.radius * gZoom;
            const ex = cx + arcR * Math.cos(C.angle), ey = cy + arcR * Math.sin(C.angle);
            const kP = `${cP}|${nodeWidthPx[nd.id]}`, kC = `${cC}|${nodeWidthPx[ch]}`;
            if (!bPaths.has(kP)) bPaths.set(kP, []);
            bPaths.get(kP)!.push(`M ${f(Ps.x)},${f(Ps.y)} A ${f(arcR)},${f(arcR)} 0 0,${sw} ${f(ex)},${f(ey)}`);
            if (!bPaths.has(kC)) bPaths.set(kC, []);
            bPaths.get(kC)!.push(`M ${f(ex)},${f(ey)} L ${f(Cs.x)},${f(Cs.y)}`);
          } else {
            const kC = `${cC}|${nodeWidthPx[ch]}`;
            if (!bPaths.has(kC)) bPaths.set(kC, []);
            bPaths.get(kC)!.push(`M ${f(Ps.x)},${f(Ps.y)} L ${f(Cs.x)},${f(Cs.y)}`);
          }
        }
      }
      lines.push('<g id="branches">');
      for (const [key, paths] of bPaths) { const [color, w] = key.split("|"); lines.push(`<path stroke="${color}" stroke-width="${f(Number(w))}" fill="none" d="${paths.join(" ")}"/>`); }
      lines.push('</g>');
      lines.push(...frontRanges.splice(0));

      // Annotation rings (same drawing code as the canvas; no culling)
      if (showTracks && effectiveTrackW > 0) {
        const r0 = trackStartRadius * gZoom;
        const pxScale = tracksZoomWithTree ? gZoom : 1;
        const leafArcPx = r0 * anglePerLeaf;
        const leafStep = leafArcPx > 0 ? Math.max(1, Math.floor(optLodMinPx / leafArcPx)) : 1;
        // Same viewport culling as the canvas (the SVG viewBox is the screen).
        const win = polarWindow(-svgMargin - cx, -svgMargin - cy, W + svgMargin - cx, H + svgMargin - cy);
        const rOuter = r0 + effectiveTrackW * pxScale;
        const slots = rOuter >= win.rMin && r0 <= win.rMax ? circularSlots(N, leafStep, skipNode, win) : [];
        const uStart = (startAngleDeg * Math.PI) / 180;
        lines.push('<g id="annotations">');
        renderRingStack(
          base => svgBand(lines, { kind: "polar", cx, cy, r0: base }, f),
          r0, pxScale, slots, uStart, uStart - arcRad, arcDeg >= 360,
          { min: win.rMin, max: win.rMax }, { min: win.rMin, max: win.rMax }
        );
        lines.push('</g>');
      }

      // Leaf labels
      if (showLeafLabels) {
        const labelR = trackOuterRadius + 6 / gZoom;
        const labelSpacingPx = labelR * anglePerLeaf * gZoom;
        if (labelSpacingPx >= 6) {
          const fz = Math.min(Math.floor(labelSpacingPx * 0.75 * optFontScale), 13 * optFontScale);
          lines.push(`<g id="labels" font-family="sans-serif" font-size="${f(fz)}" fill="#222" dominant-baseline="middle">`);
          for (let i = 0; i < tree.leaves.length; i++) {
            const leafId = tree.leaves[i]; if (skipNode[leafId] === 2) continue;
            const name = tree.nodes[leafId].name; if (!name) continue;
            const { angle } = getPolar(leafId);
            const lx = cx + labelR * gZoom * Math.cos(angle), ly = cy + labelR * gZoom * Math.sin(angle);
            if (!svgVisible(lx, ly)) continue;
            const cosA = Math.cos(angle);
            const ta = cosA >= 0 ? "start" : "end";
            const rot = cosA >= 0 ? angle * 180 / Math.PI : angle * 180 / Math.PI + 180;
            lines.push(...svgLabel(leafId, name, lx, ly, ta, rot, fz));
          }
          lines.push('</g>');
        }
      }

    // ── Unrooted layout ───────────────────────────────────────────────────────
    } else if (layout === "unrooted" && unrootedLayout) {
      const { coords, maxR: computedMaxR } = unrootedLayout;
      const R = (Math.min(W, H) * CIRC_RADIUS_FRACTION) / (computedMaxR || 1);
      const cx = W / 2 + offset.x, cy = H / 2 + offset.y;
      const ns = (id: number) => ({ x: cx + gZoom * coords[id].x * R, y: cy + gZoom * coords[id].y * R });
      const { ringR, trackOuterRingR } = computeUnrootedTrackRadii(W, H, { coords, maxR: computedMaxR }, R, effectiveTrackW);
      const lw = optBranchThickness;
      const N = tree.leaves.length || 1;
      const anglePerLeaf = (2 * Math.PI) / N;

      // Colored ranges — convex hull of leaf positions + clade root
      if (rangeDisplayMode === "background") {
        svgRanges(lines, (r) => {
          const nd = tree.nodes[r.nodeId];
          if (skipNode[nd.id] === 2) return null;
          const collapsedR = (id: number) =>
            Math.max(3, Math.min((tree.nodes[id].R - tree.nodes[id].L) * anglePerLeaf * trackOuterRingR * 0.15, 12));
          const points = unrootedRangePoints(nd.id, tree.nodes, skipNode,
            id => [cx + gZoom * coords[id].x * R, cy + gZoom * coords[id].y * R], collapsedR);
          const hull = d3.polygonHull(points);
          return hull ? hullRangeShape(hull, rangeExtend, rangeRound) : null;
        }, f, esc);
      }

      // Branches — batch by colour, LOD-culled like canvas
      const bPaths = new Map<string, string[]>();
      for (const nd of tree.nodes) {
        if (skipNode[nd.id] === 2) continue;
        // Auto-collapse tiny clades (same as canvas)
        if (nd.id !== tree.root && skipNode[nd.id] === 0) {
          if ((nd.R - nd.L) * anglePerLeaf * trackOuterRingR * gZoom < optLodMinPx && optLodMinPx > 0) continue;
        }
        const p = ns(nd.id);
        for (const ch of nd.children) {
          if (skipNode[ch] === 2) continue;
          const c = ns(ch);
          if (!svgVisible(p.x, p.y) && !svgVisible(c.x, c.y)) continue;
          const segLen = Math.hypot(c.x - p.x, c.y - p.y);
          if (segLen <= MIN_SEG_PX) continue;
          const color = svgBranchColor(ch);
          const k = `${color}|${nodeWidthPx[ch]}`;
          if (!bPaths.has(k)) bPaths.set(k, []);
          bPaths.get(k)!.push(`M ${f(p.x)},${f(p.y)} L ${f(c.x)},${f(c.y)}`);
        }
      }
      lines.push('<g id="branches">');
      for (const [key, paths] of bPaths) { const [color, w] = key.split("|"); lines.push(`<path stroke="${color}" stroke-width="${f(Number(w))}" fill="none" d="${paths.join(" ")}"/>`); }
      lines.push('</g>');
      lines.push(...frontRanges.splice(0));

      // Annotation rings (same drawing code as the canvas; no culling)
      if (showTracks && effectiveTrackW > 0) {
        const r0 = ringR * gZoom;
        const pxScale = trackWorldScale() * gZoom;
        let n = 0;
        for (const id of unrootedLeafOrder) if (skipNode[id] !== 2) n++;
        n = n || 1;
        const leafArcPx = r0 * ((2 * Math.PI) / n);
        const leafStep = leafArcPx > 0 ? Math.max(1, Math.floor(optLodMinPx / leafArcPx)) : 1;
        const win = polarWindow(-svgMargin - cx, -svgMargin - cy, W + svgMargin - cx, H + svgMargin - cy);
        const rOuter = r0 + effectiveTrackW * pxScale;
        const slots = rOuter >= win.rMin && r0 <= win.rMax ? unrootedSlots(unrootedLeafOrder, coords, leafStep, skipNode, win) : [];
        const uStart = unrootedLeafOrder.length ? coords[unrootedLeafOrder[0]].angle : 0;
        lines.push('<g id="annotations">');
        renderRingStack(
          base => svgBand(lines, { kind: "polar", cx, cy, r0: base }, f),
          r0, pxScale, slots, uStart, uStart + 2 * Math.PI, true,
          { min: win.rMin, max: win.rMax }, { min: win.rMin, max: win.rMax }
        );
        lines.push('</g>');
      }

      // Leaf labels
      if (showLeafLabels) {
        const arcPerLeaf = tree.leaves.length > 0 ? (2 * Math.PI) / tree.leaves.length : 0;
        const labelSpacingPx = ringR * arcPerLeaf * gZoom;
        if (labelSpacingPx >= 6) {
          const fz = Math.min(Math.floor(labelSpacingPx * 0.75 * optFontScale), 13 * optFontScale);
          const labelOffsetPx = (effectiveTrackW * trackWorldScale() + trackOffset) * gZoom + 6;
          lines.push(`<g id="labels" font-family="sans-serif" font-size="${f(fz)}" fill="#222" dominant-baseline="middle">`);
          for (const leafId of tree.leaves) {
            if (skipNode[leafId] === 2) continue;
            const name = tree.nodes[leafId].name; if (!name) continue;
            const p = coords[leafId];
            const tipDist = Math.hypot(p.x, p.y) * R * gZoom;
            const angle = Math.atan2(p.y, p.x);
            const lx = cx + (tipDist + labelOffsetPx) * Math.cos(angle);
            const ly = cy + (tipDist + labelOffsetPx) * Math.sin(angle);
            if (!svgVisible(lx, ly)) continue;
            const cosA = Math.cos(angle);
            const ta = cosA >= 0 ? "start" : "end";
            const rot = cosA >= 0 ? angle * 180 / Math.PI : angle * 180 / Math.PI + 180;
            lines.push(...svgLabel(leafId, name, lx, ly, ta, rot, fz));
          }
          lines.push('</g>');
        }
      }
    }

    // Node decorations (connections, pies, symbols) at their on-screen positions.
    {
      const cx = W / 2 + offset.x, cy = H / 2 + offset.y;
      const N = tree.leaves.length || 1;
      const Rc = Math.min(W, H) * CIRC_RADIUS_FRACTION;
      const Ru = unrootedLayout ? Rc / (unrootedLayout.maxR || 1) : 0;
      let nodeScreen: (id: number) => [number, number] | null = () => null;
      let from = 0, to = tree.leaves.length;
      if (layout === "rect" && rectLayout) {
        const { coords, height: rh, maxX } = rectLayout;
        const sxv = computeRectSx(W, maxX, effectiveTrackW);
        const syv = (H - 2 * PADDING) / Math.max(1, rh);
        nodeScreen = (id) => skipNode[id] === 2 ? null : [cx + (-W / 2 + PADDING + sxv * (coords as any)[id].x), cy + vZoom * (-H / 2 + PADDING + syv * (coords as any)[id].y)];
        const topWy = (0 - H / 2 - offset.y) / vZoom, bottomWy = (H - H / 2 - offset.y) / vZoom;
        from = clamp(Math.floor((topWy + H / 2 - PADDING) / syv) - 1, 0, N);
        to = clamp(Math.ceil((bottomWy + H / 2 - PADDING) / syv) + 1, 0, N);
      } else if (layout === "circular" && rectLayout) {
        const { coords, maxX } = rectLayout;
        nodeScreen = (id) => {
          if (skipNode[id] === 2) return null;
          const a = (coords as any)[id];
          const P = rectToPolar(maxX > 0 ? a.x / maxX : 0, a.y, N, Rc, rotation, arc);
          return [cx + gZoom * P.x, cy + gZoom * P.y];
        };
      } else if (unrootedLayout) {
        const uc = unrootedLayout.coords;
        nodeScreen = (id) => skipNode[id] === 2 ? null : [cx + gZoom * uc[id].x * Ru, cy + gZoom * uc[id].y * Ru];
      }
      const out = svgBand(lines, { kind: "rect", x0: 0 }, f);
      lines.push('<g id="decorations">');
      const leafPx = layout === "rect" && rectLayout ? vZoom * (H - 2 * PADDING) / Math.max(1, rectLayout.height)
        : layout === "circular" ? Rc * gZoom * ((arc * Math.PI) / 180) / N
        : Rc * gZoom * (2 * Math.PI) / N;
      renderDecorations(out, (p, q, cp, color, width, dashed, alpha, cp2) => {
        const d = cp && cp2 ? `M ${f(p[0])},${f(p[1])} C ${f(cp[0])},${f(cp[1])} ${f(cp2[0])},${f(cp2[1])} ${f(q[0])},${f(q[1])}`
          : cp ? `M ${f(p[0])},${f(p[1])} Q ${f(cp[0])},${f(cp[1])} ${f(q[0])},${f(q[1])}`
          : `M ${f(p[0])},${f(p[1])} L ${f(q[0])},${f(q[1])}`;
        lines.push(`<path fill="none" stroke="${color}" stroke-width="${f(width)}" stroke-opacity="${alpha}"${dashed ? ' stroke-dasharray="8,6"' : ""} d="${d}"/>`);
      }, nodeScreen, W, H, [cx, cy], layout === "rect" ? "rect" : "radial", from, to, leafPx, true);
      out.flush();
      lines.push('</g>');
    }

    // Legend at its on-screen position (same layout as the canvas).
    // Scale bar (same geometry as the canvas)
    {
      const sb = scaleBarSpec(W, H, rectLayout?.maxX ?? 0, effectiveTrackW);
      if (sb) {
        const bx = 16, by = H - 24;
        lines.push(`<g id="scale-bar" stroke="#333" stroke-width="2" fill="none">` +
          `<path d="M ${f(bx)},${f(by)} L ${f(bx + sb.barPx)},${f(by)} M ${f(bx)},${f(by - 5)} L ${f(bx)},${f(by + 5)} M ${f(bx + sb.barPx)},${f(by - 5)} L ${f(bx + sb.barPx)},${f(by + 5)}"/>` +
          `<text x="${f(bx + sb.barPx / 2)}" y="${f(by + 7)}" dominant-baseline="hanging" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#333" stroke="none">${esc(sb.label)}</text></g>`);
      }
    }

    const lb = legendBoxRef.current;
    const legendLayout = lb && measureCtx ? computeLegendLayout(measureCtx) : null;
    if (lb && legendLayout) lines.push(...legendToSvg(legendLayout, lb.x, lb.y));

    lines.push("</svg>");
    const blob = new Blob([lines.join("\n")], { type: "image/svg+xml" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "tree.svg";
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const handleExportPng = () => {
    const canvas = canvasRef.current;
    const cont = containerRef.current;
    if (!canvas || !cont) return;
    if (exportScale === 1) {
      const url = canvas.toDataURL("image/png");
      const a = document.createElement("a");
      a.href = url;
      a.download = "tree.png";
      a.click();
    } else {
      const W = cont.clientWidth * exportScale;
      const H = cont.clientHeight * exportScale;
      const offscreen = document.createElement("canvas");
      offscreen.width = W;
      offscreen.height = H;
      const ctx2 = offscreen.getContext("2d")!;
      ctx2.scale(exportScale, exportScale);
      ctx2.drawImage(canvas, 0, 0, cont.clientWidth, cont.clientHeight);
      const url = offscreen.toDataURL("image/png");
      const a = document.createElement("a");
      a.href = url;
      a.download = `tree-${exportScale}x.png`;
      a.click();
    }
  };

  const loadExample = async () => {
    deletedStyleStash.current.clear();
    setDeletedColumns(new Set());
    setConnectionFiles([]);
    setColorKeyFiles([]);
    setDecor(DEFAULT_DECOR);
    setTrackConfig(prev => prev.filter(isColumnRing)); // multi-column rings referred to the previous data
    setCollapsedNodes(new Set());
    setRanges([]);
    setSelectedNode(null);
    setNewickFile(new File([exampleNewick], "RTtree.nwk", { type: "text/plain" }));
    // Replace any loaded annotation files with the example file.
    const exFile = new File([exampleCsv], "RTtreelabels.csv", { type: "text/csv" });
    try {
      const { rows, columns } = await parseAnnotations(exFile);
      setAnnotationFiles([{ name: exFile.name, rows, columns }]);
    } catch (e) {
      console.error("Failed to parse example annotations:", e);
    }
  };

  // Session file: everything needed to reopen the current view — tree text,
  // annotation data (minus deleted columns), ring/legend styling, view,
  // filters, hidden/collapsed nodes, ranges, selection, search and options.
  const handleSaveSession = () => {
    if (!tree || !newickText) return;
    const stripDeleted = (f: { name: string; rows: AnnotationRow[]; columns: string[] }) => ({
      name: f.name,
      columns: f.columns.filter(c => !deletedColumns.has(c)),
      rows: deletedColumns.size === 0 ? f.rows : f.rows.map(r => {
        const o = { ...r };
        for (const c of deletedColumns) delete o[c];
        return o;
      }),
    });
    const session = {
      version: 2,
      newickText,
      layout, phylogram, ladderize, rotation, arc, hSpan, lockHScale,
      vZoom, gZoom, offset,
      showLeafLabels, showTracks, trackOffset, trackOffsetMode, tracksZoomWithTree,
      annotationFiles: annotationFiles.map(stripDeleted),
      connectionFiles,
      colorKeyFiles,
      decor,
      trackConfig,
      colorMaps: Object.fromEntries(
        [...colorMaps.entries()].map(([k, v]) => [k, Object.fromEntries(v)])
      ),
      legend: {
        show: legendShow, title: legendTitle, fontSize: legendFontSize, columns: legendColumns,
        box: legendBox, onlyPresent: legendOnlyPresent, pos: legendPos,
        excluded: [...legendExcluded], hiddenEntries: [...legendHiddenEntries], labels: legendLabels,
        order: legendOrder, entryOrder: legendEntryOrder,
      },
      collapsedFingerprints: [...collapsedNodes].map((id) => nodeToFingerprint(tree, id)),
      ranges: ranges.map((r) => ({ fp: nodeToFingerprint(tree, r.nodeId), color: r.color, label: r.label })),
      rangeDisplayMode, rangeColorTrackKey,
      rangeStyle: { opacity: rangeOpacity, extend: rangeExtend, round: rangeRound, inFront: rangeInFront },
      hiddenLeafNames: [...hiddenLeafNames],
      selectedFingerprint: selectedNode !== null && tree.nodes[selectedNode] ? nodeToFingerprint(tree, selectedNode) : null,
      search: {
        key: annSearchKey, values: [...annSearchValues], op: annSearchOp, a: annSearchA, b: annSearchB,
        invert: annSearchInvert, highlight: annHighlight, color: annHighlightColor, dotSize: annDotSize,
      },
      support: {
        colouring: optSupportColouring, showLabels: optShowSupportLabels, asPercent: supportAsPercent,
        stops: supportStops, legendSteps: supportLegendSteps,
        index: supportIndex, names: supportNames, labelsAll: supportLabelsAll,
      },
      options: {
        fontScale: optFontScale, lodMinPx: optLodMinPx, branchThickness: optBranchThickness, barFill: optBarFill,
        pctIncludeUnlabelled: optPctIncludeUnlabelled, background: optBackground, taperBranches: optTaperBranches,
        branchColor: optBranchColor,
        exportScale,
      },
    };
    // Large annotation tables are written compactly.
    const rowCount = annotationFiles.reduce((n, f) => n + f.rows.length, 0);
    const json = rowCount > 20000 ? JSON.stringify(session) : JSON.stringify(session, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "tree-session.json";
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const handleLoadSession = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = "";
    file.text().then((text) => {
      try {
        const s = JSON.parse(text);
        if (s.newickText) {
          remapCollapsedRef.current = s.collapsedFingerprints ?? [];
          remapRangesRef.current = s.ranges ?? [];
          remapPendingRef.current = true;
          pendingSelectRef.current = s.selectedFingerprint ?? null;
          setHiddenLeafNames(new Set(s.hiddenLeafNames ?? []));
          setNewickText(s.newickText);
        }
        if (s.layout) setLayout(s.layout);
        if (s.phylogram !== undefined) setPhylogram(s.phylogram);
        if (s.ladderize) setLadderize(s.ladderize);
        if (s.rotation !== undefined) setRotation(s.rotation);
        if (s.arc !== undefined) setArc(s.arc);
        if (s.hSpan !== undefined) setHSpan(s.hSpan);
        if (s.lockHScale !== undefined) setLocKHScale(s.lockHScale);
        if (s.vZoom !== undefined) setVZoom(s.vZoom);
        if (s.gZoom !== undefined) setGZoom(s.gZoom);
        if (s.offset) setOffset(s.offset);
        if (s.showLeafLabels !== undefined) setShowLeafLabels(s.showLeafLabels);
        if (s.showTracks !== undefined) setShowTracks(s.showTracks);
        if (s.trackOffset !== undefined) setTrackOffset(s.trackOffset);
        if (s.trackOffsetMode) setTrackOffsetMode(s.trackOffsetMode);
        if (s.tracksZoomWithTree !== undefined) setTracksZoomWithTree(s.tracksZoomWithTree);
        // Version 2+ sessions carry their annotation data (deleted columns already removed).
        if (Array.isArray(s.annotationFiles)) {
          setAnnotationFiles(s.annotationFiles);
          setDeletedColumns(new Set());
          deletedStyleStash.current.clear();
        }
        if (s.trackConfig) setTrackConfig(s.trackConfig);
        setConnectionFiles(Array.isArray(s.connectionFiles) ? s.connectionFiles : []);
        // Restored keys are already reflected in the saved colours: don't re-apply them.
        const keys = Array.isArray(s.colorKeyFiles) ? s.colorKeyFiles : [];
        for (const f of keys) appliedColorKeys.current.add(f.id);
        setColorKeyFiles(keys);
        setDecor({ ...DEFAULT_DECOR, ...(s.decor ?? {}) });
        if (s.colorMaps) {
          const cm = new Map<string, Map<string, string>>();
          for (const [k, v] of Object.entries(s.colorMaps)) {
            cm.set(k, new Map(Object.entries(v as Record<string, string>)));
          }
          setColorMaps(cm);
        }
        // Sessions saved before the legend existed get a default legend rather
        // than inheriting renames/positions from whatever was open before.
        {
          const L = s.legend ?? {
            show: true, title: "Legend", fontSize: 12, columns: 1, box: true, onlyPresent: true,
            pos: null, excluded: ["support"], hiddenEntries: [], labels: {},
          };
          if (L.show !== undefined) setLegendShow(L.show);
          if (L.title !== undefined) setLegendTitle(L.title);
          if (L.fontSize !== undefined) setLegendFontSize(L.fontSize);
          if (L.columns !== undefined) setLegendColumns(L.columns);
          if (L.box !== undefined) setLegendBox(L.box);
          if (L.onlyPresent !== undefined) setLegendOnlyPresent(L.onlyPresent);
          if (L.pos !== undefined) setLegendPos(L.pos);
          if (L.excluded) setLegendExcluded(new Set(L.excluded));
          if (L.hiddenEntries) setLegendHiddenEntries(new Set(L.hiddenEntries));
          if (L.labels) setLegendLabels(L.labels);
          setLegendOrder(Array.isArray(L.order) ? L.order : []);
          setLegendEntryOrder(L.entryOrder && typeof L.entryOrder === "object" ? L.entryOrder : {});
        }
        if (s.rangeDisplayMode) setRangeDisplayMode(s.rangeDisplayMode);
        setRangeOpacity(typeof s.rangeStyle?.opacity === "number" ? s.rangeStyle.opacity : 0.33);
        setRangeExtend(typeof s.rangeStyle?.extend === "number" ? s.rangeStyle.extend : 0);
        setRangeRound(typeof s.rangeStyle?.round === "number" ? s.rangeStyle.round : 0);
        setRangeInFront(!!s.rangeStyle?.inFront);
        if (s.rangeColorTrackKey !== undefined) setRangeColorTrackKey(s.rangeColorTrackKey);
        if (s.search) {
          const q = s.search;
          if (q.key !== undefined) setAnnSearchKey(q.key);
          setAnnSearchValues(new Set(Array.isArray(q.values) ? q.values : []));
          setAnnSearchValueFilter("");
          if (q.op) setAnnSearchOp(q.op);
          setAnnSearchA(q.a ?? "");
          setAnnSearchB(q.b ?? "");
          setAnnSearchInvert(!!q.invert);
          if (q.highlight !== undefined) setAnnHighlight(q.highlight);
          if (q.color) setAnnHighlightColor(q.color);
          if (q.dotSize !== undefined) setAnnDotSize(q.dotSize);
        }
        if (s.support) {
          const sp = s.support;
          if (sp.colouring !== undefined) setOptSupportColouring(sp.colouring);
          if (sp.showLabels !== undefined) setOptShowSupportLabels(sp.showLabels);
          if (sp.asPercent !== undefined) setSupportAsPercent(sp.asPercent);
          if (Array.isArray(sp.stops) && sp.stops.length >= 2) setSupportStops(sp.stops.map((x: any) => ({ c: String(x.c), v: Number(x.v) })));
          else if (sp.c0 && sp.c2) setSupportStops([
            { c: sp.c0, v: sp.v0 ?? 0 }, ...(sp.c1 ? [{ c: sp.c1, v: sp.v1 ?? 0.5 }] : []), { c: sp.c2, v: sp.v2 ?? 1 },
          ]);
          if (typeof sp.legendSteps === "number") setSupportLegendSteps(sp.legendSteps);
          setSupportIndex(typeof sp.index === "number" ? sp.index : null);
          setSupportNames(typeof sp.names === "string" ? sp.names : "");
          setSupportLabelsAll(!!sp.labelsAll);
        }
        if (s.options) {
          const o = s.options;
          if (o.fontScale !== undefined) setOptFontScale(o.fontScale);
          if (o.lodMinPx !== undefined) setOptLodMinPx(o.lodMinPx);
          if (o.branchThickness !== undefined) setOptBranchThickness(o.branchThickness);
          if (o.barFill !== undefined) setOptBarFill(o.barFill);
          if (o.pctIncludeUnlabelled !== undefined) setOptPctIncludeUnlabelled(o.pctIncludeUnlabelled);
          if (o.background) setOptBackground(o.background);
          setOptBranchColor(typeof o.branchColor === "string" ? o.branchColor : "#333333");
          if (o.taperBranches !== undefined) setOptTaperBranches(o.taperBranches);
          if (o.exportScale !== undefined) setExportScale(o.exportScale);
        }
      } catch (err) {
        console.error("Failed to load session:", err);
      }
    });
  };

  // Annotation table for the leaves currently on the tree: one row per leaf
  // that has annotations, current (non-deleted) columns in ring order. Headers
  // are the rings' display names (made unique).
  const handleExportAnnotations = () => {
    if (!tree) return;
    const tracks = columnRings.filter(t => !annExportVisibleOnly || t.visible);
    const used = new Set<string>(["id"]);
    const headers = tracks.map(t => {
      const base = (t.label || t.key).trim() || t.key;
      let h = base, n = 2;
      while (used.has(h)) h = `${base}_${n++}`;
      used.add(h);
      return h;
    });
    const rows: Record<string, string>[] = [];
    for (const id of tree.leaves) {
      const name = tree.nodes[id].name;
      if (!name) continue;
      const row = annotations.get(name);
      if (!row) continue;
      const out: Record<string, string> = { id: name };
      tracks.forEach((t, i) => { out[headers[i]] = cellValue(row, t.key); });
      rows.push(out);
    }
    const text = (annExportFormat === "csv" ? d3.csvFormat : d3.tsvFormat)(rows, ["id", ...headers]);
    const url = URL.createObjectURL(new Blob([text], { type: annExportFormat === "csv" ? "text/csv" : "text/tab-separated-values" }));
    const aEl = document.createElement("a");
    aEl.href = url;
    aEl.download = `annotations.${annExportFormat}`;
    aEl.click();
    URL.revokeObjectURL(url);
  };

  const handleResetTree = () => {
    setCollapsedNodes(new Set());
    setHiddenLeafNames(new Set());
    setRanges([]);
    setSelectedNode(null);
    setShowRangePanel(false);
    setOffset({ x: 0, y: 0 });
    setVZoom(1);
    setGZoom(1);
  };

  const handleMidpointRoot = () => {
    if (!tree) return;
    const n = tree.nodes.length;
    if (n === 0 || tree.leaves.length === 0) return;

    const adj: Array<Array<{ to: number; len: number }>> = Array.from({ length: n }, () => []);
    for (const nd of tree.nodes) {
      for (const ch of nd.children) {
        const len = tree.nodes[ch].length;
        adj[nd.id].push({ to: ch, len });
        adj[ch].push({ to: nd.id, len });
      }
    }

    const dfsDistances = (start: number) => {
      const dist = new Float64Array(n);
      dist.fill(NaN);
      dist[start] = 0;
      (function rec(u: number, parent: number) {
        for (const e of adj[u]) {
          if (e.to === parent) continue;
          dist[e.to] = dist[u] + e.len;
          rec(e.to, u);
        }
      })(start, -1);
      return dist;
    };

    const leaves = tree.leaves;
    const distA = dfsDistances(leaves[0]);
    let leafB = leaves[0]; let maxD = -1;
    for (const leaf of leaves) { const d = distA[leaf]; if (d > maxD) { maxD = d; leafB = leaf; } }

    const distB = dfsDistances(leafB);
    let leafC = leafB; maxD = -1;
    for (const leaf of leaves) { const d = distB[leaf]; if (d > maxD) { maxD = d; leafC = leaf; } }

    const diameter = maxD;
    if (!isFinite(diameter) || diameter <= 0) return;
    const target = diameter / 2;

    const path: number[] = [];
    function dfsPath(u: number, parent: number): boolean {
      if (u === leafC) { path.push(u); return true; }
      for (const e of adj[u]) {
        if (e.to === parent) continue;
        if (dfsPath(e.to, u)) { path.push(u); return true; }
      }
      return false;
    }
    dfsPath(leafB, -1);
    path.reverse();
    if (path.length === 0) return;

    let accum = 0, midNode = path[0];
    for (let i = 0; i < path.length - 1; i++) {
      const edge = adj[path[i]].find((e) => e.to === path[i + 1]);
      const len = edge ? edge.len : 0;
      if (accum + len >= target) { midNode = target - accum > accum + len - target ? path[i + 1] : path[i]; break; }
      accum += len;
    }

    rerootAtNode(tree, midNode, ladderize);
    setOffset({ x: 0, y: 0 }); setVZoom(1); setGZoom(1);
    setTree({ ...tree });
  };

  const getMostCommonCategory = (nodeId: number, trackKey: string): { color: string; name: string } => {
    if (!tree) return { color: "#ffe08a", name: "" };
    const nd = tree.nodes[nodeId];
    const counts = new Map<string, number>();
    for (let i = nd.L; i < nd.R; i++) {
      const name = tree.nodes[tree.leaves[i]].name || "";
      const row = annotations.get(name);
      const val = row?.[trackKey]?.toString();
      if (val !== undefined && val !== "") counts.set(val, (counts.get(val) ?? 0) + 1);
    }
    let bestCat = "", bestCount = 0;
    for (const [cat, count] of counts) { if (count > bestCount) { bestCount = count; bestCat = cat; } }
    return { color: colorMaps.get(trackKey)?.get(bestCat) ?? "#ffe08a", name: bestCat };
  };

  const handleColorRangeClick = () => {
    if (selectedNode === null) return;
    if (showRangePanel) { setShowRangePanel(false); setEditingRangeIndex(null); }
    else {
      setEditingRangeIndex(null);
      const { color: defaultColor, name: defaultName } = rangeColorTrackKey
        ? getMostCommonCategory(selectedNode, rangeColorTrackKey)
        : { color: "#ffe08a", name: "" };
      setActiveRangeColor(defaultColor);
      setActiveRangeLabel(defaultName);
      setShowRangePanel(true);
    }
  };

  const confirmColorRange = () => {
    if (selectedNode === null) return;
    const newRange = { nodeId: selectedNode, color: activeRangeColor, label: activeRangeLabel };
    if (editingRangeIndex !== null) {
      const newRanges = [...ranges]; newRanges[editingRangeIndex] = newRange; setRanges(newRanges);
    } else {
      setRanges((prev) => [newRange, ...prev]);
    }
    setShowRangePanel(false); setEditingRangeIndex(null);
  };

  const getSelectedLeaves = (): string[] => {
    if (selectedNode === null || !tree) return [];
    const nd = tree.nodes[selectedNode];
    const names: string[] = [];
    for (let i = nd.L; i < nd.R; i++) {
      const name = tree.nodes[tree.leaves[i]].name;
      if (name) names.push(name);
    }
    return names;
  };

  const handleSaveSelection = () => {
    const names = getSelectedLeaves();
    if (!names.length) return;
    const url = URL.createObjectURL(new Blob([names.join("\n")], { type: "text/plain" }));
    const aEl = document.createElement("a");
    aEl.href = url; aEl.download = "leaves.txt"; aEl.click();
    URL.revokeObjectURL(url);
  };

  const handleSaveLeavesInRanges = () => {
    if (!tree) return;
    ranges.forEach((r, idx) => {
      const nd = tree.nodes[r.nodeId];
      if (!nd) return;
      const names: string[] = [];
      for (let i = nd.L; i < nd.R; i++) {
        const name = tree.nodes[tree.leaves[i]].name;
        if (name) names.push(name);
      }
      if (!names.length) return;
      const filename = (r.label ? r.label.trim() : `range_${r.nodeId}`) + ".txt";
      setTimeout(() => {
        const url = URL.createObjectURL(new Blob([names.join("\n")], { type: "text/plain" }));
        const aEl = document.createElement("a");
        aEl.href = url; aEl.download = filename; aEl.click();
        URL.revokeObjectURL(url);
      }, idx * 200);
    });
  };

  const handleCopyLeaves = () => {
    const names = getSelectedLeaves();
    if (!names.length) return;
    navigator.clipboard.writeText(names.join("\n")).catch((err) => console.error("Failed to copy:", err));
  };

  const handlePercentToggle = (isChecked: boolean) => {
    setSupportAsPercent(isChecked);
    const factor = isChecked ? 100 : 1 / 100;
    setSupportStops((cur) => cur.map(st => ({ ...st, v: +(st.v * factor).toFixed(6) })));
  };

  // Choosing a support value also switches the threshold units to its scale.
  const pickSupportValue = (i: number) => {
    setSupportIndex(i);
    const pct = tree?.supportScale?.[i] === 100;
    if (pct !== supportAsPercent) handlePercentToggle(pct);
  };

  const selectedNodeInfo = selectedNode !== null && tree ? tree.nodes[selectedNode] : null;

  const handleCollapseSelected = () => {
    if (selectedNode === null || !tree || selectedNode === tree.root) return;
    setCollapsedNodes((prev) => { const next = new Set(prev); next.add(selectedNode); return next; });
  };

  // Remove leaves from the tree (by name) and rebuild. Collapsed nodes and
  // ranges are carried across the rebuild via leaf-name fingerprints. Unions
  // with existing hidden leaves so serial hides keep narrowing the view.
  const hideLeafNames = (toHide: Set<string>) => {
    if (!tree || toHide.size === 0) return;
    const next = new Set([...hiddenLeafNames, ...toHide]);
    // Hiding every leaf would prune the tree to nothing (the rebuild then falls
    // back to the full tree and every later hide becomes a no-op), so refuse.
    if (!tree.leaves.some(id => { const n = tree.nodes[id].name; return !n || !next.has(n); })) return;
    remapCollapsedRef.current = [...collapsedNodes].map((id) => nodeToFingerprint(tree, id));
    remapRangesRef.current = ranges.map((r) => ({ fp: nodeToFingerprint(tree, r.nodeId), color: r.color, label: r.label }));
    remapPendingRef.current = true;
    setHiddenLeafNames(next);
  };

  // Hide every leaf whose name is not in keepNames.
  const showOnlyLeafNames = (keepNames: Set<string>) => {
    if (!tree) return;
    const hideNames = new Set<string>();
    for (const leafId of tree.leaves) {
      const name = tree.nodes[leafId].name;
      if (name && !keepNames.has(name)) hideNames.add(name);
    }
    hideLeafNames(hideNames);
  };

  const cladeLeafNames = (nodeId: number): Set<string> => {
    const names = new Set<string>();
    if (!tree) return names;
    const nd = tree.nodes[nodeId];
    for (let i = nd.L; i < nd.R; i++) {
      const name = tree.nodes[tree.leaves[i]].name;
      if (name) names.add(name);
    }
    return names;
  };

  // Rebuild the tree without the selected subtree's leaves.
  // The layout recomputes so spacing is correct in all three modes.
  const handleHideSelected = () => {
    if (selectedNode === null || !tree) return;
    hideLeafNames(cladeLeafNames(selectedNode));
  };

  // Rebuild the tree with ONLY the selected subtree's leaves visible.
  // Everything else is structurally removed, giving a clean focused view.
  const handleShowOnly = () => {
    if (selectedNode === null || !tree) return;
    showOnlyLeafNames(cladeLeafNames(selectedNode));
  };

  // ---- Annotation search actions ----

  const matchLeafNames = (): string[] => {
    if (!tree || !annMatches) return [];
    const names: string[] = [];
    for (const id of annMatches.ids) {
      const name = tree.nodes[id].name;
      if (name) names.push(name);
    }
    return names;
  };

  // Step through matches (collapsed clades count once), panning to each in turn.
  const stepAnnMatch = (dir: 1 | -1) => {
    const { targets } = annStepTargets;
    const n = targets.length;
    if (n === 0) return;
    const next = annMatchCursor < 0 ? (dir === 1 ? 0 : n - 1) : (annMatchCursor + dir + n) % n;
    setAnnMatchCursor(next);
    focusNode(targets[next]);
  };

  // Select the smallest clade containing every match, so the usual selection
  // actions (colour range, collapse, reroot, …) apply to it.
  const handleSelectMatchClade = () => {
    if (!tree || !annMatches) return;
    const id = commonAncestor(tree, annMatches.ids);
    if (id === null) return;
    setSelectedNode(id);
    setShowRangePanel(false);
  };

  const handleCopyMatches = () => {
    const names = matchLeafNames();
    if (!names.length) return;
    navigator.clipboard.writeText(names.join("\n")).catch((err) => console.error("Failed to copy:", err));
  };

  const handleSaveMatches = () => {
    const names = matchLeafNames();
    if (!names.length) return;
    const url = URL.createObjectURL(new Blob([names.join("\n")], { type: "text/plain" }));
    const aEl = document.createElement("a");
    aEl.href = url; aEl.download = "matching-leaves.txt"; aEl.click();
    URL.revokeObjectURL(url);
  };

  const handleClearAnnSearch = () => {
    setAnnSearchValues(new Set());
    setAnnSearchA("");
    setAnnSearchB("");
    setAnnSearchInvert(false);
  };

  // Selected node's clade: how many of its leaves match the current search.
  const selectedCladeMatchCount = useMemo(() => {
    if (!tree || !annMatches || selectedNode === null) return null;
    const nd = tree.nodes[selectedNode];
    if (!nd) return null;
    let n = 0;
    for (let i = nd.L; i < nd.R; i++) if (annMatches.flag[tree.leaves[i]]) n++;
    return n;
  }, [tree, annMatches, selectedNode]);

  // ==========================================================
  // Hover clade stats
  // ==========================================================

  const hoverCladeStats = useMemo(() => {
    if (hoverNode === null || !tree) return null;
    const catTracks = columnRings.filter((t) => t.type === "categorical" && t.visible);
    if (catTracks.length === 0) return null;
    const nd = tree.nodes[hoverNode];
    const counts = new Map<string, Map<string, number>>();
    catTracks.forEach((t) => counts.set(t.key, new Map()));
    for (let i = nd.L; i < nd.R; i++) {
      const name = tree.nodes[tree.leaves[i]].name;
      if (!name) continue;
      const row = annotations.get(name);
      if (!row) continue;
      for (const t of catTracks) {
        const val = row[t.key];
        if (val !== undefined && val !== null && val !== "") {
          const sVal = String(val);
          const m = counts.get(t.key)!;
          m.set(sVal, (m.get(sVal) || 0) + 1);
        }
      }
    }
    return catTracks.map((t) => {
      const m = counts.get(t.key)!;
      const sorted = [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
      const labelledCount = [...m.values()].reduce((s, v) => s + v, 0);
      return { key: t.key, label: t.label || t.key, topValues: sorted, totalLeaves: nd.R - nd.L, labelledCount };
    }).filter((g) => g.topValues.length > 0);
  }, [hoverNode, tree, annotations, columnRings]);

  // ==========================================================
  // Search
  // ==========================================================

  const leafNameToId = useMemo(() => {
    const m = new Map<string, number>();
    if (!tree) return m;
    for (const id of tree.leaves) {
      const nm = tree.nodes[id].name;
      if (nm && !m.has(nm)) m.set(nm, id);
    }
    return m;
  }, [tree]);

  // Sorted by lowercased name — O(N log N) fast ASCII sort, much faster than localeCompare for large trees.
  const allLeafNames = useMemo(() => {
    const names = Array.from(leafNameToId.keys());
    names.sort((a, b) => { const al = a.toLowerCase(), bl = b.toLowerCase(); return al < bl ? -1 : al > bl ? 1 : 0; });
    return names;
  }, [leafNameToId]);

  useEffect(() => {
    if (!searchText.trim() || allLeafNames.length === 0) { setSuggestions([]); setSuggestIx(-1); return; }
    const q = searchText.trim().toLowerCase();
    const MAX = 50;

    // Binary search for first name whose lowercase >= q (O(log N) prefix lookup)
    let lo = 0, hi = allLeafNames.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (allLeafNames[mid].toLowerCase() < q) lo = mid + 1; else hi = mid; }
    const starts: string[] = [];
    for (let i = lo; i < allLeafNames.length && starts.length < MAX; i++) {
      if (!allLeafNames[i].toLowerCase().startsWith(q)) break;
      starts.push(allLeafNames[i]);
    }

    // Contains search — scan once, stop as soon as we have MAX total
    const leftover = MAX - starts.length;
    const contains: string[] = [];
    if (leftover > 0) {
      for (const name of allLeafNames) {
        const lc = name.toLowerCase();
        if (!lc.startsWith(q) && lc.includes(q)) {
          contains.push(name);
          if (contains.length >= leftover) break;
        }
      }
    }
    const list = [...starts, ...contains];
    setSuggestions(list);
    setSuggestIx(list.length ? 0 : -1);
  }, [searchText, allLeafNames]);

  function focusLeafByName(name: string) {
    const id = leafNameToId.get(name);
    if (id == null) return;
    focusNode(id);
    setShowSuggests(false); setSuggestions([]);
  }

  // Select a node (leaf or collapsed clade) and pan so it sits at the centre of the view.
  function focusNode(id: number) {
    if (!tree || !rectLayout || !containerRef.current) return;
    setSelectedNode(id);
    const W = containerRef.current.clientWidth;
    const H = containerRef.current.clientHeight;

    if (layout === "rect") {
      const { coords, height, maxX } = rectLayout;
      const sx = computeRectSx(W, maxX, getEffectiveTrackWidth());
      const sy = (H - 2 * PADDING) / Math.max(1, height);
      const p = (coords as any)[id];
      setOffset({ x: -(-W / 2 + PADDING + sx * p.x), y: -vZoom * (-H / 2 + PADDING + sy * p.y) });
    } else if (layout === "circular") {
      const N = tree.leaves.length || 1;
      const R = Math.min(W, H) * CIRC_RADIUS_FRACTION;
      const aRect = (rectLayout.coords as any)[id];
      const P = rectToPolar(rectLayout.maxX > 0 ? aRect.x / rectLayout.maxX : 0, aRect.y, N, R, rotation, arc);
      setOffset({ x: -gZoom * P.x, y: -gZoom * P.y });
    } else if (layout === "unrooted" && unrootedLayout) {
      const { coords, maxR } = unrootedLayout;
      const R = (Math.min(W, H) * CIRC_RADIUS_FRACTION) / (maxR || 1);
      const p = coords[id];
      setOffset({ x: -gZoom * (p.x * R), y: -gZoom * (p.y * R) });
    }
  }

  useEffect(() => {
    const onDocClick = () => setShowSuggests(false);
    document.addEventListener("click", onDocClick);
    return () => document.removeEventListener("click", onDocClick);
  }, []);

  // ==========================================================
  // Render
  // ==========================================================

  return (
    <div className="app-container">
      {/* Panel show button (visible only when panel is hidden) */}
      {!panelVisible && (
        <button
          type="button"
          className="panel-show-btn"
          onClick={() => setPanelVisible(true)}
          title="Show panel"
        >☰</button>
      )}

      {/* Left control panel */}
      <div className="panel" ref={panelRef} style={{ display: panelVisible ? undefined : "none", width: panelWidth }}>

        {/* Panel header */}
        <div className="panel-header">
          <span style={{ fontWeight: 600, fontSize: 14 }}>myTOL</span>
          <button type="button" className="btn" onClick={() => setPanelVisible(false)} title="Hide panel" style={{ padding: "0 6px" }}>✕</button>
        </div>

        {/* ── SECTION: Load ── */}
        <div className="section-header" onClick={() => toggleSection("files")}>
          <span>Load</span><span>{sectionOpen.files ? "▲" : "▼"}</span>
        </div>
        {sectionOpen.files && (<>
          <div className="row">
            <label className="label">Tree (Newick)</label>
            <div className="file-input-row">
              <button type="button" className="btn" onClick={() => newickInputRef.current?.click()}>Choose file…</button>
              <span className="note file-input-name">{newickFile?.name ?? "No file chosen"}</span>
              <input type="file" ref={newickInputRef} accept=".nwk,.newick,.tree,.treefile,.txt" style={{ display: "none" }} onChange={(e) => setNewickFile(e.target.files?.[0] || null)} />
            </div>
            {tree && (
              <div className="note" style={{ marginTop: 4 }}>
                {tree.leaves.length.toLocaleString()} leaves · {tree.nodes.length.toLocaleString()} nodes
              </div>
            )}
          </div>
          <div className="row">
            <label className="label">Annotations (CSV/TSV)</label>
            <div className="file-input-row">
              <button type="button" className="btn" onClick={() => csvInputRef.current?.click()}>
                {annotationFiles.length > 0 ? "Add files…" : "Choose files…"}
              </button>
              <span className="note file-input-name">
                {annotationFiles.length === 0
                  ? "No file chosen"
                  : `${annotationFiles.length} file${annotationFiles.length === 1 ? "" : "s"} loaded`}
              </span>
              <input
                type="file"
                ref={csvInputRef}
                accept=".csv,.tsv"
                multiple
                style={{ display: "none" }}
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  if (files.length) addAnnotationFiles(files);
                  e.target.value = "";
                }}
              />
            </div>
            {annotationFiles.length > 0 && (
              <div style={{ marginTop: 4 }}>
                {annotationFiles.map((f, idx) => (
                  <span key={idx} className="chip" title={`${f.note ? f.note + "\n" : ""}${f.rows.length} rows · ${f.columns.length} columns`}>
                    <span style={{ maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {f.name}
                    </span>
                    <button
                      className="btn"
                      onClick={() => removeAnnotationFile(idx)}
                      title="Close this annotation file"
                    >×</button>
                  </span>
                ))}
              </div>
            )}
            {colorKeyFiles.length > 0 && (
              <div style={{ marginTop: 4 }}>
                {colorKeyFiles.map((f, idx) => (
                  <span key={f.id} className="chip" title={`Colour key: ${f.entries.length} colours for ${new Set(f.entries.map(e => e.column)).size} column(s). Removing it keeps the colours.`}>
                    <span className="color-key-icon" />
                    <span style={{ maxWidth: 150, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.name}</span>
                    <button className="btn" onClick={() => setColorKeyFiles(prev => prev.filter((_, i) => i !== idx))} title="Close this colour key">×</button>
                  </span>
                ))}
              </div>
            )}
            {connectionFiles.length > 0 && (
              <div style={{ marginTop: 4 }}>
                {connectionFiles.map((f, idx) => (
                  <span key={idx} className="chip" title={`Connections: ${f.connections.length} (see Tree decorations)`}>
                    <span style={{ maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>⇄ {f.name}</span>
                    <button className="btn" onClick={() => setConnectionFiles(prev => prev.filter((_, i) => i !== idx))} title="Close this connections file">×</button>
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="row">
            <button type="button" className="btn" style={{ width: "100%" }} onClick={loadExample}>
              Load example data
            </button>
          </div>
          <div className="row" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button type="button" className="btn" onClick={handleSaveSession} disabled={!tree}>Save session</button>
            <button type="button" className="btn" onClick={() => sessionInputRef.current?.click()}>Load session</button>
            <input type="file" accept=".json" ref={sessionInputRef} style={{ display: "none" }} onChange={handleLoadSession} />
          </div>
        </>)}

        {/* ── SECTION: Export ── */}
        <div className="section-header" onClick={() => toggleSection("export")}>
          <span>Export</span><span>{sectionOpen.export ? "▲" : "▼"}</span>
        </div>
        {sectionOpen.export && (
          <div className="row">
            <div style={{ marginBottom: 6 }}>
              <label className="label" style={{ marginBottom: 4 }}>PNG</label>
              <div style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center", marginBottom: 6 }}>
                {[1, 2, 4, 6, 8, 12, 16].map(s => (
                  <button
                    key={s}
                    type="button"
                    className={"btn" + (exportScale === s ? " active" : "")}
                    style={{ padding: "2px 6px", fontSize: 11 }}
                    onClick={() => setExportScale(s)}
                  >{s}×</button>
                ))}
              </div>
              <button type="button" className="btn" onClick={handleExportPng} disabled={!tree}>Export PNG</button>
            </div>
            <div style={{ marginBottom: 6 }}>
              <label className="label" style={{ marginBottom: 4 }}>SVG</label>
              <button type="button" className="btn" onClick={handleExportSvg} disabled={!tree}>Export SVG</button>
            </div>
            <div>
              <label className="label" style={{ marginBottom: 4 }}>Annotations</label>
              <div className="note" style={{ marginBottom: 4 }}>
                One row per leaf currently on the tree, with the current (non-deleted) columns in ring order.
              </div>
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", marginBottom: 4 }}>
                <div className="toggle-pill">
                  {(["tsv", "csv"] as const).map(fmt => (
                    <button key={fmt} type="button" className={annExportFormat === fmt ? "active" : ""} onClick={() => setAnnExportFormat(fmt)}>
                      {fmt.toUpperCase()}
                    </button>
                  ))}
                </div>
                <label className="note" style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  <input type="checkbox" checked={annExportVisibleOnly} onChange={(e) => setAnnExportVisibleOnly(e.target.checked)} />
                  Visible rings only
                </label>
              </div>
              <button type="button" className="btn" onClick={handleExportAnnotations} disabled={!tree || trackConfig.length === 0}>
                Export annotations
              </button>
            </div>
          </div>
        )}

        {/* ── SECTION: Coloured Ranges ── */}
        <div className="section-header" onClick={() => toggleSection("ranges")}>
          <span>Coloured Ranges{ranges.length > 0 ? ` (${ranges.length})` : ""}</span>
          <span>{sectionOpen.ranges ? "▲" : "▼"}</span>
        </div>
        {sectionOpen.ranges && (
          <div className="row">
            <div style={{ display: "flex", gap: 4, marginBottom: 6 }}>
              {(["background", "branches"] as const).map((mode) => (
                <button
                  key={mode}
                  className={`btn${rangeDisplayMode === mode ? " active" : ""}`}
                  onClick={() => setRangeDisplayMode(mode)}
                  style={{ flex: 1, fontSize: 12 }}
                >
                  {mode === "background" ? "Background" : "Colour branches"}
                </button>
              ))}
            </div>
            {rangeDisplayMode === "background" && (
              <div className="style-panel" style={{ gap: 4, marginBottom: 8 }}>
                {([
                  ["Opacity", rangeOpacity, setRangeOpacity, 0.05, 1, 0.05, (v: number) => `${Math.round(v * 100)}%`],
                  ["Extend", rangeExtend, setRangeExtend, 0, 60, 1, (v: number) => `${v} px`],
                  ["Round corners", rangeRound, setRangeRound, 0, 60, 1, (v: number) => `${v} px`],
                ] as const).map(([label, val, set, min, max, step, fmt]) => (
                  <div key={label} className="style-row" title={label === "Extend" ? "Grow each shaded area past its edge" : label === "Round corners" ? "Smooth the corners of each shaded area" : undefined}>
                    <span className="note">{label}</span>
                    <input type="range" min={min} max={max} step={step} value={val}
                      onChange={(e) => (set as (v: number) => void)(Number(e.target.value))} style={{ flex: 1, minWidth: 0 }} />
                    <span className="note" style={{ minWidth: 40, textAlign: "right" }}>{fmt(val)}</span>
                  </div>
                ))}
                <div className="style-row">
                  <span className="note">Layer</span>
                  <div className="toggle-pill">
                    <button type="button" className={!rangeInFront ? "active" : ""} onClick={() => setRangeInFront(false)}>Behind branches</button>
                    <button type="button" className={rangeInFront ? "active" : ""} onClick={() => setRangeInFront(true)}>In front</button>
                  </div>
                </div>
              </div>
            )}
            {columnRings.some(t => t.type === "categorical") && (
              <div style={{ marginBottom: 8 }}>
                <div className="note" style={{ fontWeight: 600 }}>From a column</div>
                <div className="note" style={{ marginBottom: 4 }}>Every largest clade whose leaves share one value; a value split over several places gives one clade per piece.</div>
                <div className="style-row">
                  <select value={cladeCol ?? ""} onChange={(e) => setCladeCol(e.target.value || null)} style={{ fontSize: 12, flex: 1, minWidth: 0 }}>
                    <option value="">Column…</option>
                    {columnRings.filter(t => t.type === "categorical").map(t => <option key={t.key} value={t.key}>{t.label || t.key}</option>)}
                  </select>
                  <span className="note" title="Skip values with fewer leaves than this in total">min</span>
                  <IntField value={cladeMin} min={2} max={100000} onChange={setCladeMin} style={{ width: 52, fontSize: 12 }} />
                </div>
                {cladesFromColumn && (<>
                  <div className="style-row" style={{ marginTop: 4 }}>
                    <span className="note">{cladesFromColumn.clades.length} clades</span>
                    <button type="button" className="btn" disabled={!cladesFromColumn.clades.length} title="Add a coloured range (category colour + name) for each clade"
                      onClick={() => {
                        const cmap = cladeCol ? colorMaps.get(cladeCol) : undefined;
                        setRanges(prev => [...prev, ...cladesFromColumn.clades.map(c => ({ nodeId: c.nodeId, color: cmap?.get(c.value) ?? "#ffe08a", label: c.value }))]);
                      }}>Add ranges</button>
                    <button type="button" className="btn" disabled={!cladesFromColumn.clades.length} title="Collapse each clade (each piece of a split value separately)"
                      onClick={() => setCollapsedNodes(prev => { const n = new Set(prev); for (const c of cladesFromColumn.clades) n.add(c.nodeId); return n; })}>Collapse</button>
                  </div>
                  {cladesFromColumn.splitAcrossRoot.length > 0 && (
                    <div className="note" style={{ marginTop: 2 }}>
                      Split across the root: {cladesFromColumn.splitAcrossRoot.slice(0, 6).join(", ")}{cladesFromColumn.splitAcrossRoot.length > 6 ? "…" : ""}. <b>Re-root at midpoint</b> (Layout &amp; View) may join their pieces.
                    </div>
                  )}
                </>)}
              </div>
            )}
            {ranges.length === 0 ? (
              <div className="note">No ranges yet. Select a node and press <kbd>C</kbd>.</div>
            ) : (<>
              <div>
                {ranges.map((r, idx) => (
                  <span
                    key={idx}
                    className="chip"
                    onClick={() => {
                      setSelectedNode(r.nodeId);
                      setActiveRangeColor(r.color);
                      setActiveRangeLabel(r.label || "");
                      setEditingRangeIndex(idx);
                      setShowRangePanel(true);
                    }}
                  >
                    <span style={{ display: "inline-block", width: 12, height: 12, borderRadius: 2, background: r.color }} />
                    {r.label || `Node ${r.nodeId}`}
                    <button className="btn" onClick={(e) => { e.stopPropagation(); setRanges((prev) => prev.filter((_, i) => i !== idx)); }}>×</button>
                  </span>
                ))}
              </div>
              <div style={{ marginTop: 6 }}>
                <button className="btn" onClick={handleSaveLeavesInRanges}>Save leaves in ranges</button>
              </div>
            </>)}
          </div>
        )}

        <div className="row">
          <label className="label">Search leaf</label>
          <div className="search-box">
            <input
              type="text"
              value={searchText}
              placeholder="Type leaf name…"
              onChange={(e) => { setSearchText(e.target.value); setShowSuggests(true); }}
              onFocus={() => setShowSuggests(true)}
              onKeyDown={(e) => {
                if (!showSuggests && (e.key === "ArrowDown" || e.key === "ArrowUp")) setShowSuggests(true);
                if (e.key === "ArrowDown") { e.preventDefault(); setSuggestIx((i) => Math.min((i < 0 ? -1 : i) + 1, suggestions.length - 1)); }
                else if (e.key === "ArrowUp") { e.preventDefault(); setSuggestIx((i) => Math.max((i < 0 ? suggestions.length : i) - 1, 0)); }
                else if (e.key === "Enter") {
                  e.preventDefault();
                  const choice = (suggestIx >= 0 && suggestions[suggestIx]) || searchText.trim();
                  if (choice && leafNameToId.has(choice)) focusLeafByName(choice);
                } else if (e.key === "Escape") setShowSuggests(false);
              }}
            />
            {!!searchText && (
              <button type="button" className="search-clear" onClick={() => { setSearchText(""); setSuggestions([]); setSuggestIx(-1); setShowSuggests(false); }} aria-label="Clear search">×</button>
            )}
            {showSuggests && suggestions.length > 0 && (
              <div className="search-suggest-list" onMouseDown={(e) => e.preventDefault()}>
                {suggestions.map((s, i) => (
                  <div key={`${s}-${i}`} className={"search-suggest-item" + (i === suggestIx ? " active" : "")} onMouseEnter={() => setSuggestIx(i)} onMouseDown={() => { setSearchText(s); focusLeafByName(s); }}>
                    {s}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* ── SECTION: Find by annotation ── */}
        {columnRings.length > 0 && (<>
          <div className="section-header" onClick={() => toggleSection("annSearch")}>
            <span>Find by annotation{annMatches ? ` (${annMatches.ids.length.toLocaleString()})` : ""}</span>
            <span>{sectionOpen.annSearch ? "▲" : "▼"}</span>
          </div>
          {sectionOpen.annSearch && (
            <div className="row ann-search">
              <select value={annSearchKey ?? ""} onChange={(e) => chooseAnnSearchKey(e.target.value || null)} style={{ width: "100%", marginBottom: 6 }}>
                {columnRings.map(t => <option key={t.key} value={t.key}>{t.label || t.key}</option>)}
              </select>

              {annSearchTrack?.type === "categorical" && (<>
                <input
                  type="text"
                  value={annSearchValueFilter}
                  placeholder={`Filter ${annSearchValueCounts.length} values…`}
                  onChange={(e) => setAnnSearchValueFilter(e.target.value)}
                  style={{ width: "100%", boxSizing: "border-box", marginBottom: 4 }}
                />
                {annValueListEl}
                <div style={{ display: "flex", gap: 4, marginTop: 4 }}>
                  <button type="button" className="btn" style={{ fontSize: 11, padding: "2px 6px" }}
                    title="Add every value matching the filter (including any beyond the list cap) to the selection"
                    onClick={() => {
                      const q = annSearchValueFilter.trim().toLowerCase();
                      const add = annSearchValueCounts
                        .map(([v]) => v)
                        .filter(v => !q || (v === NO_VALUE ? "(no value)" : v.toLowerCase()).includes(q));
                      setAnnSearchValues(prev => new Set([...prev, ...add]));
                    }}
                  >{annSearchValueFilter.trim() ? "Tick listed" : "Tick all"}</button>
                  <button type="button" className="btn" style={{ fontSize: 11, padding: "2px 6px" }} onClick={() => setAnnSearchValues(new Set())}>Untick all</button>
                </div>
              </>)}

              {annSearchTrack?.type === "continuous" && (<>
                <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                  <select value={annSearchOp} onChange={(e) => setAnnSearchOp(e.target.value as NumericOp)}>
                    <option value="gte">≥</option>
                    <option value="gt">&gt;</option>
                    <option value="lte">≤</option>
                    <option value="lt">&lt;</option>
                    <option value="eq">=</option>
                    <option value="between">between</option>
                  </select>
                  <input type="number" value={annSearchA} onChange={(e) => setAnnSearchA(e.target.value)} style={{ width: 64 }} placeholder="value" />
                  {annSearchOp === "between" && (<>
                    <span className="note">and</span>
                    <input type="number" value={annSearchB} onChange={(e) => setAnnSearchB(e.target.value)} style={{ width: 64 }} placeholder="value" />
                  </>)}
                </div>
                {annSearchNumRange && (
                  <div className="note" style={{ marginTop: 2 }}>
                    Range in tree: {annSearchNumRange.lo.toLocaleString()} – {annSearchNumRange.hi.toLocaleString()}
                  </div>
                )}
              </>)}

              <label className="note" style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6 }}>
                <input type="checkbox" checked={annSearchInvert} onChange={(e) => setAnnSearchInvert(e.target.checked)} />
                Invert (match everything else)
              </label>

              {annMatches && (
                <div className="ann-results">
                  <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
                    <strong style={{ fontSize: 13 }}>{annMatches.ids.length.toLocaleString()}</strong>
                    <span className="note" style={{ marginRight: "auto" }}>of {(tree?.leaves.length ?? 0).toLocaleString()} leaves match</span>
                    <button type="button" className="btn" style={{ padding: "0 6px" }} disabled={!annStepTargets.targets.length} onClick={() => stepAnnMatch(-1)} title="Previous match">◀</button>
                    <span className="note" style={{ minWidth: 34, textAlign: "center" }}>
                      {annMatchCursor >= 0 ? `${annMatchCursor + 1}` : "–"}
                    </span>
                    <button type="button" className="btn" style={{ padding: "0 6px" }} disabled={!annStepTargets.targets.length} onClick={() => stepAnnMatch(1)} title="Next match">▶</button>
                  </div>
                  {annStepTargets.inCollapsed > 0 && (
                    <div className="note" style={{ marginTop: -4, marginBottom: 6 }}>
                      {annStepTargets.inCollapsed.toLocaleString()} inside collapsed clades (one dot per clade)
                    </div>
                  )}
                  <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
                    <label className="note" style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <input type="checkbox" checked={annHighlight} onChange={(e) => setAnnHighlight(e.target.checked)} />
                      Highlight on tree
                    </label>
                    <Swatch color={annHighlightColor} title="Highlight colour" size={18}
                      onClick={() => setColorEdit({ title: "Search highlight colour", color: annHighlightColor, apply: setAnnHighlightColor })} />
                    <label className="note" style={{ display: "flex", alignItems: "center", gap: 4, marginLeft: "auto" }} title="Dot radius in pixels">
                      Dot size
                      <input type="range" min={1} max={12} step={0.5} value={annDotSize}
                        onChange={(e) => setAnnDotSize(Number(e.target.value))} style={{ width: 64 }} />
                      <span style={{ minWidth: 22 }}>{annDotSize}</span>
                    </label>
                  </div>
                  <div className="selection-actions">
                    <button className="btn" onClick={handleSelectMatchClade} disabled={!annMatches.ids.length}
                      title="Select the smallest clade containing every match">Select clade</button>
                    <button className="btn" onClick={handleCopyMatches} disabled={!annMatches.ids.length}>Copy</button>
                    <button className="btn" onClick={handleSaveMatches} disabled={!annMatches.ids.length}>Save</button>
                  </div>
                  <div className="selection-actions" style={{ marginTop: 4 }}>
                    <button className="btn" onClick={() => hideLeafNames(new Set(matchLeafNames()))}
                      disabled={!annMatches.ids.length || annMatches.ids.length === tree?.leaves.length}
                      title={annMatches.ids.length === tree?.leaves.length ? "Every leaf matches — nothing would be left" : undefined}
                    >Hide matches</button>
                    <button className="btn" onClick={() => showOnlyLeafNames(new Set(matchLeafNames()))} disabled={!annMatches.ids.length}>Show only</button>
                    <button className="btn" onClick={handleClearAnnSearch}>Clear</button>
                  </div>
                </div>
              )}
            </div>
          )}
        </>)}

        {/* Selection panel */}
        {selectedNodeInfo && (
          <div className="row selection-panel">
            <div className="label-row">
              <span className="label">Selection: Node {selectedNodeInfo.id}</span>
              <button onClick={() => { setSelectedNode(null); setShowRangePanel(false); }} style={{ border: "none", background: "transparent", cursor: "pointer", fontSize: 16 }}>×</button>
            </div>
            <div className="selection-info">
              <strong>Leaves:</strong> {(selectedNodeInfo as any).leaves ?? selectedNodeInfo.R - selectedNodeInfo.L}<br />
              <strong>Length:</strong> {selectedNodeInfo.length.toFixed(4)}<br />
              <strong>Support:</strong> {selectedNodeInfo.supports ? supportText(selectedNodeInfo) : "N/A"}
              {selectedCladeMatchCount !== null && (<>
                <br /><strong>Search matches:</strong> {selectedCladeMatchCount.toLocaleString()}
              </>)}
            </div>
            <div className="selection-actions">
              <button className="btn active" onClick={handleColorRangeClick}>{showRangePanel ? "Cancel Range" : "Colour Range"} (C)</button>
              <button className="btn" onClick={handleSaveSelection}>Save Leaves</button>
              <button className="btn" onClick={handleCopyLeaves}>Copy Leaves</button>
            </div>
            <div className="selection-actions" style={{ marginTop: 4, opacity: 0.85 }}>
              <button className="btn" onClick={handleReroot}>Reroot (R)</button>
              <button className="btn" onClick={handleCollapseSelected}>Collapse</button>
              <button className="btn" onClick={handleHideSelected}>Hide</button>
              <button className="btn" onClick={handleShowOnly} title="Rebuild tree showing only leaves in this clade">Show only</button>
            </div>
          </div>
        )}

        {/* Inline range colour panel */}
        {selectedNode !== null && showRangePanel && (
          <div className="row range-panel" style={{ borderColor: activeRangeColor }}>
            <label className="label">{editingRangeIndex !== null ? "Edit Range" : "Add New Range"}</label>
            <div className="row">
              <label className="label" style={{ fontSize: 13, fontWeight: "normal" }}>Range Colour</label>
              <ColorPickerPanel color={activeRangeColor} onChange={setActiveRangeColor} />
            </div>
            <div className="row">
              <label className="label" style={{ fontSize: 13, fontWeight: "normal" }}>Range Label (optional)</label>
              <input type="text" value={activeRangeLabel} onChange={(e) => setActiveRangeLabel(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); confirmColorRange(); } }} placeholder="e.g., Clade A" style={{ width: "100%", boxSizing: "border-box" }} />
            </div>
            <div className="modal-footer">
              <button className="btn active" onClick={confirmColorRange}>Confirm</button>
            </div>
          </div>
        )}


        {/* ── SECTION: Layout ── */}
        <div className="section-header" onClick={() => toggleSection("layout")}>
          <span>Layout &amp; View</span><span>{sectionOpen.layout ? "▲" : "▼"}</span>
        </div>
        {sectionOpen.layout && (<>
          <div className="row">
            <label className="label">Zoom</label>
            <div className="zoom-row">
              <button className="btn" type="button" onClick={handleZoomIn}>+</button>
              <button className="btn" type="button" onClick={handleZoomOut}>–</button>
              <button className="btn" type="button" onClick={handleFrameAll} title="Frame all (F)">Fit</button>
            </div>
          </div>
          <div className="row">
            <label className="label">Layout</label>
            <div className="layout-toggle-group">
              {(["rect", "circular", "unrooted"] as const).map((l) => (
                <button key={l} type="button" className={"layout-toggle-btn" + (layout === l ? " active" : "")} onClick={() => {
                  // Reset view when switching between rect and radial coordinate systems to avoid landing in white space
                  if ((layout === "rect") !== (l === "rect")) { setOffset({ x: 0, y: 0 }); setVZoom(1); setGZoom(1); }
                  setLayout(l); setSelectedNode(null); setShowRangePanel(false);
                }}>
                  <img src={`/icons/layout-${l === "rect" ? "rect" : l === "circular" ? "circular" : "unrooted"}.svg`} alt={l} />
                  {l === "rect" ? "Rect" : l === "circular" ? "Circ" : "Unrooted"}
                </button>
              ))}
            </div>
          </div>
          {layout === "circular" && (<>
            <div className="row">
              <label className="label">Rotation (deg)</label>
              <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                <button className="btn" type="button" style={{ padding: "2px 7px" }} onClick={() => setRotation(r => r - 15)}>−15</button>
                <input type="number" step={5} value={rotation} onChange={(e) => setRotation(Number(e.target.value))} style={{ flex: 1 }} />
                <button className="btn" type="button" style={{ padding: "2px 7px" }} onClick={() => setRotation(r => r + 15)}>+15</button>
              </div>
            </div>
            <div className="row">
              <label className="label">Arc (deg)</label>
              <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                <button className="btn" type="button" style={{ padding: "2px 7px" }} onClick={() => setArc(a => clamp(a - 10, 1, 360))}>−10</button>
                <input type="number" step={5} max={360} value={arc} onChange={(e) => setArc(clamp(Number(e.target.value), 1, 360))} style={{ flex: 1 }} />
                <button className="btn" type="button" style={{ padding: "2px 7px" }} onClick={() => setArc(a => clamp(a + 10, 1, 360))}>+10</button>
              </div>
            </div>
          </>)}
          <div className="row">
            <label className="label">Scale</label>
            <select value={phylogram ? "phylo" : "clado"} onChange={(e) => setPhylogram(e.target.value === "phylo")}>
              <option value="phylo">Phylogram</option>
              <option value="clado">Cladogram</option>
            </select>
          </div>
          <div className="row">
            <label className="label">Ladderize</label>
            <select value={ladderize} onChange={(e) => setLadderize(e.target.value as any)}>
              <option value="none">None</option>
              <option value="asc">Ascending</option>
              <option value="desc">Descending</option>
            </select>
          </div>
          <div className="row">
            <label style={{ fontSize: 13, display: "flex", alignItems: "center", gap: 6 }}>
              <input type="checkbox" checked={showLeafLabels} onChange={(e) => setShowLeafLabels(e.target.checked)} />
              Leaf labels
            </label>
          </div>
          <div className="row" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button type="button" className="btn" onClick={handleMidpointRoot}>Re-root at midpoint</button>
            <button type="button" className="btn" onClick={handleResetTree} disabled={!tree} title="Clear hidden/collapsed nodes and reset view">Reset tree</button>
          </div>
          {(collapsedNodes.size > 0 || hiddenLeafNames.size > 0) && (
            <div className="row">
              <span className="label">Collapsed / Hidden</span>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {collapsedNodes.size > 0 && <button type="button" className="btn" onClick={() => setCollapsedNodes(new Set())}>Uncollapse all ({collapsedNodes.size})</button>}
                {hiddenLeafNames.size > 0 && (
                  <button type="button" className="btn" onClick={() => setHiddenLeafNames(new Set())}>
                    Unhide all ({hiddenLeafNames.size})
                  </button>
                )}
              </div>
            </div>
          )}
          {layout === "rect" && (
            <div className="row">
              <label className="label">Horizontal Scale</label>
              {!phylogram && <div className="note" style={{ marginBottom: 6 }}>No effect in cladogram mode.</div>}
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", opacity: phylogram ? 1 : 0.45, pointerEvents: phylogram ? "auto" : "none" }}>
                <button className="btn" onClick={() => {
                  if (!tree || !rectLayout || !containerRef.current) return;
                  const W = containerRef.current.clientWidth;
                  const H = containerRef.current.clientHeight;
                  const { coords, height } = rectLayout;
                  const m = computeVisibleRectMetricsAt(vZoom, offset, W, H, tree, coords as any[], height);
                  if (!m) return;
                  const span = m.span > 0 ? m.span : m.maxVisibleX;
                  setHSpan(span);
                  setOffset((o) => ({ x: computeRectAutoPanX(W, span, m.localRootX, PADDING), y: o.y }));
                }}>Auto-fit visible</button>
                <input type="number" step="0.5" min="0" value={hSpan} onChange={(e) => setHSpan(Math.max(0, Number(e.target.value) || 0))} style={{ width: 80 }} />
                <label className="note" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <input type="checkbox" checked={lockHScale} onChange={(e) => setLocKHScale(e.target.checked)} />
                  Lock scale
                </label>
              </div>
              <div className="note">When unlocked, rectangular phylogram auto-fits horizontally as you zoom vertically.</div>
            </div>
          )}
        </>)}

        {/* ── SECTION: Support ── */}
        <div className="section-header" onClick={() => toggleSection("support")}>
          <span>Support colouring</span>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <label style={{ fontSize: 12, fontWeight: "normal" }} onClick={(e) => e.stopPropagation()}>
              <input type="checkbox" checked={optSupportColouring} onChange={(e) => setOptSupportColouring(e.target.checked)} /> On
            </label>
            {supportStops.map((st, k) => <div key={k} style={{ width: 12, height: 8, borderRadius: 3, background: st.c }} />)}
            <span>{sectionOpen.support ? "▲" : "▼"}</span>
          </div>
        </div>
        {sectionOpen.support && (
          <div className="row">
            {supportCount > 1 && (
              <div className="style-panel" style={{ marginTop: 6, marginBottom: 8, gap: 4 }}>
                <div className="style-row">
                  <span className="note">Colour by</span>
                  <select value={supportIdx} onChange={(e) => pickSupportValue(Number(e.target.value))} style={{ flex: 1, minWidth: 0, fontSize: 12 }}>
                    {supportNameList.map((n, i) => (
                      <option key={i} value={i}>{`${n} (value ${i + 1}, ${tree?.supportScale?.[i] === 100 ? "0–100" : "0–1"})`}</option>
                    ))}
                  </select>
                </div>
                <div className="style-row">
                  <span className="note">Names</span>
                  <input type="text" value={supportNames} placeholder={supportGuess.join(" / ")}
                    title="Names for the values, separated by /"
                    onChange={(e) => setSupportNames(e.target.value)} style={{ flex: 1, minWidth: 0, fontSize: 12 }} />
                </div>
                <label className="note" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input type="checkbox" checked={supportLabelsAll} onChange={(e) => setSupportLabelsAll(e.target.checked)} />
                  Branch labels show all values
                </label>
                <div className="note">
                  Each node label holds {supportCount} values. IQ-TREE writes them as SH-aLRT / aBayes / UFBoot (only the tests you ran, in that order); the names are guessed from their scales, so type your own if they differ.
                </div>
              </div>
            )}
            <div className="style-row" style={{ marginTop: 6, alignItems: "center", gap: 4 }}>
              <span className="note" style={{ flex: 1 }}># of colours</span>
              <button onClick={() => resizeSupportStops((supportStops.length - 1))} style={{ width: 24 }}>−</button>
              <input type="number" min={2} max={12} step={1} value={supportStops.length} onChange={(e) => resizeSupportStops(Number(e.target.value))} style={{ width: 48, textAlign: "center" }} />
              <button onClick={() => resizeSupportStops((supportStops.length + 1))} style={{ width: 24 }}>+</button>
            </div>
            <div className="style-row" style={{ marginTop: 6, alignItems: "center", gap: 4 }}>
              <span className="note" style={{ flex: 1 }}>Legend squares</span>
              <button onClick={() => setSupportLegendSteps(Math.max(2, Math.min(12, Math.round((supportLegendSteps - 1)) || 2)))} style={{ width: 24 }}>−</button>
              <input type="number" min={2} max={12} step={1} value={supportLegendSteps} onChange={(e) => setSupportLegendSteps(Math.max(2, Math.min(12, Math.round(Number(e.target.value)) || 2)))} style={{ width: 48, textAlign: "center" }} />
              <button onClick={() => setSupportLegendSteps(Math.max(2, Math.min(12, Math.round((supportLegendSteps + 1)) || 2)))} style={{ width: 24 }}>+</button>
            </div>
            <div className="note" style={{ marginTop: 4 }}>Click a swatch to edit its colour; type a value to move its stop.</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 8 }}>
              {supportStops.map((st, k) => (
                <div key={k} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <div className="legend-swatch" style={{ width: 36, height: 22, background: st.c, cursor: "pointer", borderRadius: 4, flexShrink: 0 }}
                    onClick={() => setEditingSupportSlot(k)} />
                  <input type="number" step={supportAsPercent ? 1 : 0.01} value={st.v}
                    onChange={(e) => { const v = Number(e.target.value); setSupportStops((cur) => cur.map((x, i) => i === k ? { ...x, v } : x)); }}
                    style={{ flex: 1, minWidth: 0 }} />
                </div>
              ))}
            </div>
            <div style={{ marginTop: 8 }}>
              <label style={{ fontSize: 12 }}><input type="checkbox" checked={supportAsPercent} onChange={(e) => handlePercentToggle(e.target.checked)} /> Values are in % (0–100)</label>
            </div>
          </div>
        )}

        {/* ── SECTION: Annotation Tracks (moved to bottom) ── */}
        {(trackConfig.length > 0 || deletedColumns.size > 0) && (<>
          <div className="section-header" onClick={() => toggleSection("tracks")}>
            <span>Annotation Tracks</span>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <label style={{ fontSize: 12, fontWeight: "normal" }} onClick={(e) => e.stopPropagation()}>
                <input type="checkbox" checked={showTracks} onChange={(e) => setShowTracks(e.target.checked)} /> Show
              </label>
              <span>{sectionOpen.tracks ? "▲" : "▼"}</span>
            </div>
          </div>
          {sectionOpen.tracks && (
            <div className="row">
              {layout === "unrooted" && showTracks && (
                <div className="warn-note" style={{ marginBottom: 8 }}>
                  <b>Unrooted layout:</b> rings place each leaf by its order around the circle, not next to its branch, so they
                  don't line up with the tree. Don't read clade membership from them; use <b>Rect</b> or <b>Circ</b> for that.
                </div>
              )}
              <div style={{ marginBottom: 8 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, marginBottom: 6 }}>
                  <input type="checkbox" checked={tracksZoomWithTree} onChange={(e) => setTracksZoomWithTree(e.target.checked)} />
                  Rings zoom with tree
                </label>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 4 }}>
                  <div className="toggle-pill" style={tracksZoomWithTree ? { opacity: 0.45, pointerEvents: "none" } : undefined}>
                    <button type="button" className={trackOffsetMode === "auto" ? "active" : ""} onClick={() => setTrackOffsetMode("auto")}>Auto</button>
                    <button type="button" className={trackOffsetMode === "manual" ? "active" : ""} onClick={() => setTrackOffsetMode("manual")}>Manual</button>
                  </div>
                  <label className="note" style={{ display: "flex", alignItems: "center" }}>
                    Offset&nbsp;(px)
                    <input type="number" step={10} min={-999} value={trackOffset} onChange={(e) => setTrackOffset(Number(e.target.value) || 0)} style={{ width: 60, marginLeft: 4 }} />
                  </label>
                </div>
                <div className="note">
                  {tracksZoomWithTree
                    ? "Circular/unrooted: rings sit at the tree's outer edge and scale with zoom."
                    : "Rings keep a fixed on-screen width. Auto: start at outermost visible branch + offset."}
                </div>
              </div>
              {columnRings.some(t => t.type === "categorical") && (
                <div style={{ marginBottom: 6, display: "flex", alignItems: "center", gap: 6 }}>
                  <span className="note">Default range colour source:</span>
                  <select
                    className="note"
                    value={rangeColorTrackKey ?? ""}
                    onChange={(e) => setRangeColorTrackKey(e.target.value || null)}
                    style={{ fontSize: 12 }}
                  >
                    <option value="">Manual</option>
                    {columnRings.filter(t => t.type === "categorical").map(t => (
                      <option key={t.key} value={t.key}>{t.label || t.key}</option>
                    ))}
                  </select>
                </div>
              )}
              <div
                className="track-config-list"
                onDragLeave={(e) => {
                  // Clear the insertion line once the drag really leaves the list
                  // (bounds check: relatedTarget is null on dragleave in Safari).
                  if (!dragTrackKey.current) return;
                  const r = e.currentTarget.getBoundingClientRect();
                  if (e.clientX <= r.left || e.clientX >= r.right || e.clientY <= r.top || e.clientY >= r.bottom) {
                    setTrackDropTarget(null);
                  }
                }}
              >
                {trackConfig.map((track, i) => (
                  <div
                    key={track.key}
                    className={
                      "track-row" +
                      (trackDropTarget?.index === i ? (trackDropTarget.after ? " drop-after" : " drop-before") : "")
                    }
                    onDragOver={(e) => {
                      if (!dragTrackKey.current) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      const r = e.currentTarget.getBoundingClientRect();
                      const after = e.clientY > r.top + r.height / 2;
                      setTrackDropTarget(prev => (prev?.index === i && prev.after === after ? prev : { index: i, after }));
                    }}
                    onDrop={(e) => {
                      if (!dragTrackKey.current) return;
                      e.preventDefault();
                      e.stopPropagation();
                      const r = e.currentTarget.getBoundingClientRect();
                      dropTrack(i, e.clientY > r.top + r.height / 2);
                    }}
                  >
                    <div className="track-item">
                      <span
                        className="track-drag-handle"
                        draggable
                        role="button"
                        tabIndex={0}
                        title="Drag to reorder (or focus and use ↑/↓)"
                        aria-label={`Reorder ${track.label}`}
                        onDragStart={(e) => {
                          dragTrackKey.current = track.key;
                          e.dataTransfer.effectAllowed = "move";
                          // Private type: text fields ignore it on drop (Firefox needs some setData to start a drag).
                          e.dataTransfer.setData("application/x-mytol-track", track.key);
                          const row = e.currentTarget.closest(".track-row");
                          if (row) e.dataTransfer.setDragImage(row, 12, 12);
                        }}
                        onDragEnd={() => { dragTrackKey.current = null; setTrackDropTarget(null); }}
                        onKeyDown={(e) => {
                          if (e.key === "ArrowUp") { e.preventDefault(); moveTrack(i, "up"); }
                          else if (e.key === "ArrowDown") { e.preventDefault(); moveTrack(i, "down"); }
                        }}
                      >⠿</span>
                      <input type="checkbox" style={{ gridColumn: "3 / 4", gridRow: "1 / 3" }} checked={track.visible} onChange={(e) => updateTrack(i, "visible", e.target.checked)} />
                      {/* Editable display name */}
                      <input
                        className="track-item-name"
                        value={track.label}
                        onChange={(e) => updateTrack(i, "label", e.target.value)}
                        title={`Column key: ${track.key}`}
                        style={{ border: "1px solid transparent", borderRadius: 3, background: "transparent", cursor: "text", width: "100%" }}
                        onFocus={(e) => (e.currentTarget.style.borderColor = "#999")}
                        onBlur={(e) => (e.currentTarget.style.borderColor = "transparent")}
                      />
                      <div className="track-item-controls">
                        {isColumnRing(track) ? (
                          <select value={track.type} onChange={(e) => updateTrack(i, "type", e.target.value)}>
                            <option value="categorical">Categorical</option>
                            <option value="continuous">Continuous</option>
                          </select>
                        ) : (
                          <span className="ring-kind-chip" title={(track.fields ?? []).map(columnLabel).join(", ")}>
                            {ringModule(track).title} · {(track.fields ?? []).length} col
                          </span>
                        )}
                        {ringModule(track).width ? (
                          <span className="note" title="Width comes from this ring's options">{Math.round(ringWidth(track, ringInfo))} px</span>
                        ) : (<>
                          <input type="number" value={track.height} onChange={(e) => updateTrack(i, "height", e.target.value)} style={{ width: 46 }} min="1" max="400" />
                          <span className="note">px</span>
                        </>)}
                        <button className="btn" style={{ padding: "2px 5px", fontSize: 11 }} onClick={() => setShowLegendKey(track.key === showLegendKey ? null : track.key)}>
                          Style {showLegendKey === track.key ? "▴" : "▾"}
                        </button>
                        <button className="btn btn-danger" style={{ padding: "2px 5px", fontSize: 11 }}
                          title={isColumnRing(track) ? "Delete this annotation column (restore it from the list below)" : "Remove this ring (its columns stay loaded)"}
                          aria-label={`${isColumnRing(track) ? "Delete column" : "Remove ring"} ${track.label}`}
                          onClick={() => { if (isColumnRing(track)) deleteColumn(track.key); else removeRing(track.key); if (showLegendKey === track.key) setShowLegendKey(null); }}>
                          ✕
                        </button>
                      </div>
                    </div>
                    {/* Ring style editor */}
                    {showLegendKey === track.key && (
                      <div className="track-style-box">
                        <TrackStylePanel
                          track={track}
                          colorMap={colorMaps.get(track.key)}
                          numericColumns={numericColumns}
                          stats={numStats}
                          palettes={CATEGORICAL_PALETTES}
                          selectedPalette={selectedPalette}
                          setSelectedPalette={setSelectedPalette}
                          applyPalette={applyPalette}
                          onPatch={(patch) => patchTrack(track.key, patch)}
                          onEditCategory={(category) => setEditingColor({ trackKey: track.key, category })}
                          editColor={(title, color, apply) => setColorEdit({ title, color, apply })}
                          ringModule={isColumnRing(track) ? undefined : ringModule(track)}
                          columns={columnChoices}
                          categories={(optKey) => ringModule(track).categories?.(track, optKey, ringInfo) ?? []}
                          categoryColor={(optKey, cat) => ringModule(track).categoryColor?.(track, optKey, cat, ringInfo)}
                        />
                        <div className="style-actions">
                          <button type="button" className="btn" onClick={() => setStyleClip(copyStyle(track, colorMaps.get(track.key)))}
                            title="Copy this ring's colours and style">Copy style</button>
                          <button type="button" className="btn"
                            disabled={!clipFits(track)}
                            title={!styleClip ? "Copy a ring's style first"
                              : !clipFits(track) ? `Copied style is from a different kind of ring`
                              : `Paste the style copied from “${styleClip.fromLabel}”`}
                            onClick={() => pasteStyleTo(track)}
                          >Paste style{styleClip && clipFits(track) ? ` (${styleClip.fromLabel})` : ""}</button>
                          <label className="btn" style={{ cursor: "pointer" }}
                            title="Load colours from a file into this ring only: rows of value + colour (e.g. UG9 #f04f27), or a colour key (column / value / color)">
                            Load colours…
                            <input type="file" accept=".tsv,.csv,.txt" style={{ display: "none" }}
                              onChange={(e) => { const f = e.target.files?.[0]; if (f) loadRingColors(track, f); e.target.value = ""; }} />
                          </label>
                          {isColumnRing(track) ? (
                            <button type="button" className="btn btn-danger" style={{ marginLeft: "auto" }}
                              title="Remove this annotation column (restore it from the list below)"
                              onClick={() => { deleteColumn(track.key); setShowLegendKey(null); }}
                            >Delete column</button>
                          ) : (
                            <button type="button" className="btn btn-danger" style={{ marginLeft: "auto" }}
                              title="Remove this ring (its columns stay loaded)"
                              onClick={() => { removeRing(track.key); setShowLegendKey(null); }}
                            >Remove ring</button>
                          )}
                        </div>
                        {ringColorNote?.key === track.key && <div className="note" style={{ marginTop: 4 }}>{ringColorNote.text}</div>}
                      </div>
                    )}
                  </div>
                ))}
              </div>
              {(() => {
                const unchecked = trackConfig.filter(t => isColumnRing(t) && !t.visible);
                if (unchecked.length === 0) return null;
                return (
                  <div style={{ marginTop: 6 }}>
                    <button type="button" className="btn btn-danger" style={{ fontSize: 11, padding: "2px 8px" }}
                      title="Untick the columns you want to drop, then delete them all at once (restore from the list below)"
                      onClick={() => {
                        if (window.confirm(`Delete ${unchecked.length} unticked annotation column${unchecked.length === 1 ? "" : "s"}?`))
                          deleteColumns(unchecked.map(t => t.key));
                      }}>
                      Delete {unchecked.length} unticked column{unchecked.length === 1 ? "" : "s"}
                    </button>
                  </div>
                );
              })()}
              <AddRingForm
                columns={columnChoices}
                onAdd={(kind, fields, label) => addRing(kind, fields, label)}
              />
              {deletedColumns.size > 0 && (
                <div className="note" style={{ marginTop: 6, display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                  Deleted: {[...deletedColumns].join(", ")}
                  <button type="button" className="btn" style={{ fontSize: 11, padding: "1px 6px" }} onClick={() => setDeletedColumns(new Set())}>
                    Restore
                  </button>
                </div>
              )}
            </div>
          )}
        </>)}

        {/* ── SECTION: Legend ── */}
        {tree && (<>
          <div className="section-header" onClick={() => toggleSection("legend")}>
            <span>Legend</span>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <label style={{ fontSize: 12, fontWeight: "normal" }} onClick={(e) => e.stopPropagation()}>
                <input type="checkbox" checked={legendShow} onChange={(e) => setLegendShow(e.target.checked)} /> Show
              </label>
              <span>{sectionOpen.legend ? "▲" : "▼"}</span>
            </div>
          </div>
          {sectionOpen.legend && (
            <div className="row">
              <div className="note" style={{ marginBottom: 6 }}>
                Drag the legend to move it. Double-click any text to rename it; click a swatch to recolour.
              </div>
              <label className="label" style={{ fontSize: 12 }}>Title</label>
              <input type="text" value={legendTitle} onChange={(e) => setLegendTitle(e.target.value)} placeholder="(no title)"
                style={{ width: "100%", boxSizing: "border-box", marginBottom: 6 }} />
              {([
                ["Font size", legendFontSize, setLegendFontSize, 8, 32],
                ["Columns", legendColumns, setLegendColumns, 1, 6],
              ] as [string, number, (v: number) => void, number, number][]).map(([label, val, setter, min, max]) => (
                <div key={label} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                  <span style={{ fontSize: 12 }}>{label}</span>
                  <IntField value={val} min={min} max={max} onChange={setter} style={{ width: 70, fontSize: 12 }} />
                </div>
              ))}
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, marginBottom: 4 }}>
                <input type="checkbox" checked={legendBox} onChange={(e) => setLegendBox(e.target.checked)} />
                Background box
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, marginBottom: 8 }}>
                <input type="checkbox" checked={legendOnlyPresent} onChange={(e) => setLegendOnlyPresent(e.target.checked)} />
                Only categories present in the tree
              </label>
              <div className="note" style={{ fontWeight: 600, marginBottom: 2 }}>Sections &amp; items</div>
              <div className="note" style={{ marginBottom: 4 }}>Drag ⠿ to reorder; untick to leave out; ▸ to reorder or hide items.</div>
              {legendCatalog.length === 0 && <div className="note">Nothing to show yet — load annotations or add coloured ranges.</div>}
              <DragList
                items={legendCatalog}
                getKey={(sec) => sec.id}
                onMove={(from, to) => setLegendOrder(prev => mergeMove(prev, legendCatalog.map(sec => sec.id), from, to))}
                renderItem={(sec, handle) => {
                  const open = legendExpanded.has(sec.id);
                  return (
                    <div className="legend-sec">
                      <div className="legend-sec-head">
                        {handle}
                        <input type="checkbox" checked={!legendExcluded.has(sec.id)} onChange={(e) => toggleLegendSection(sec.id, e.target.checked)} />
                        <span className="legend-sec-title">{sec.title}</span>
                        {sec.kind === "swatches" && (
                          <button type="button" className="btn legend-sec-toggle" title={open ? "Hide items" : "Show items"}
                            onClick={() => setLegendExpanded(prev => { const n = new Set(prev); if (n.has(sec.id)) n.delete(sec.id); else n.add(sec.id); return n; })}
                          >{open ? "▾" : "▸"} {sec.entries.length}</button>
                        )}
                      </div>
                      {open && sec.kind === "swatches" && (
                        <div className="legend-sec-items">
                          <DragList
                            items={sec.entries.slice(0, LEGEND_PANEL_MAX_ITEMS)}
                            getKey={(e) => e.id}
                            onMove={(from, to) => setLegendEntryOrder(prev => ({ ...prev, [sec.id]: mergeMove(prev[sec.id], sec.entries.map(e => e.id), from, to) }))}
                            renderItem={(e, h) => (
                              <div className="legend-entry-row">
                                {h}
                                <input type="checkbox" checked={!legendHiddenEntries.has(e.id)} title="Show in legend"
                                  onChange={(ev) => setLegendHiddenEntries(prev => { const n = new Set(prev); if (ev.target.checked) n.delete(e.id); else n.add(e.id); return n; })} />
                                <span className="legend-swatch" style={{ width: 12, height: 12, background: e.stops ? `linear-gradient(to right, ${e.stops.map(x => x.color).join(", ")})` : e.color, opacity: e.fillAlpha < 1 ? 0.6 : 1 }} />
                                <span className="legend-entry-label" title={e.label}>{e.label}</span>
                              </div>
                            )}
                          />
                          {sec.entries.length > LEGEND_PANEL_MAX_ITEMS && (
                            <div className="note">… {sec.entries.length - LEGEND_PANEL_MAX_ITEMS} more not listed</div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                }}
              />
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
                <button type="button" className="btn" onClick={() => setLegendPos(null)} disabled={!legendPos}>Reset position</button>
                {legendHiddenEntries.size > 0 && (
                  <button type="button" className="btn" onClick={() => setLegendHiddenEntries(new Set())}>
                    Restore hidden entries ({legendHiddenEntries.size})
                  </button>
                )}
                {(legendOrder.length > 0 || Object.keys(legendEntryOrder).length > 0) && (
                  <button type="button" className="btn" onClick={() => { setLegendOrder([]); setLegendEntryOrder({}); }}>Reset order</button>
                )}
                {Object.keys(legendLabels).length > 0 && (
                  <button type="button" className="btn" onClick={() => setLegendLabels({})}>Reset renamed text</button>
                )}
              </div>
            </div>
          )}
        </>)}

        {/* ── SECTION: Tree decorations (from annotation columns) ── */}
        {tree && (columnRings.length > 0 || connectionFiles.length > 0) && (<>
          <div className="section-header" onClick={() => toggleSection("decor")}>
            <span>Tree decorations</span><span>{sectionOpen.decor ? "▲" : "▼"}</span>
          </div>
          {sectionOpen.decor && (
            <div className="row decor-panel">
              <div className="note" style={{ marginBottom: 6 }}>
                Style the tree from annotation columns. Rows whose id is “leafA|leafB” apply to that clade.
              </div>
              {([
                ["Branch colour", "branchColorBy"],
                ["Label colour", "labelColorBy"],
                ["Label background", "labelBgBy"],
                ["Rename labels from", "labelRenameBy"],
                ["Label style (bold/italic)", "labelStyleBy"],
              ] as const).map(([lbl, key]) => (
                <div key={key} className="style-row">
                  <span className="note decor-label">{lbl}</span>
                  <select value={decor[key] ?? ""} onChange={(e) => patchDecor({ [key]: e.target.value || null } as Partial<TreeDecor>)} style={{ fontSize: 11, flex: 1, minWidth: 0 }}>
                    <option value="">— none —</option>
                    {columnChoices.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
                  </select>
                </div>
              ))}
              {decor.branchColorBy && (
                <label className="note style-row" style={{ gap: 6 }}>
                  <input type="checkbox" checked={decor.branchColorMode === "clades"} onChange={(e) => patchDecor({ branchColorMode: e.target.checked ? "clades" : "leaves" })} />
                  Colour a clade's branches when all its leaves agree
                </label>
              )}
              {decor.labelBgBy && (
                <div className="style-row">
                  <span className="note decor-label">Background opacity</span>
                  <input type="range" min={0.1} max={1} step={0.05} value={decor.labelBgAlpha} onChange={(e) => patchDecor({ labelBgAlpha: Number(e.target.value) })} style={{ flex: 1 }} />
                </div>
              )}
              <div className="style-row">
                <span className="note decor-label">Branch width by</span>
                <select value={decor.branchWidthBy ?? ""} onChange={(e) => patchDecor({ branchWidthBy: e.target.value || null })} style={{ fontSize: 11, flex: 1, minWidth: 0 }}>
                  <option value="">— none —</option>
                  {columnChoices.filter(c => c.numeric).map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
                </select>
              </div>

              <div className="note decor-heading">Leaf markers</div>
              <div className="note" style={{ marginBottom: 4 }}>Symbols at the tips of the leaves (or clade rows) that match a rule; each rule sits further out.</div>
              {decor.markers.map((rule, idx) => (
                <MarkerRuleEditor
                  key={rule.id}
                  rule={rule}
                  index={idx}
                  count={decor.markers.length}
                  columns={columnChoices}
                  categories={rule.column ? [...(colorMaps.get(rule.column)?.keys() ?? [])] : []}
                  shownValues={markerValues(rule)}
                  shapeOf={(v) => markerShape(rule, v, markerFirstRows(rule).get(v))}
                  colorOf={(v) => (rule.colorColumn ? markerColor(rule)(markerFirstRows(rule).get(v)) : rule.color ?? (rule.column ? colorMaps.get(rule.column)?.get(v) : undefined) ?? "#333333")}
                  matches={markerHits.get(rule.id)?.length ?? 0}
                  onChange={(patch) => patchDecor({ markers: decor.markers.map(r => (r.id === rule.id ? { ...r, ...patch } : r)) })}
                  onRemove={() => patchDecor({ markers: decor.markers.filter(r => r.id !== rule.id) })}
                  onMove={(dir) => {
                    const j = idx + dir;
                    if (j < 0 || j >= decor.markers.length) return;
                    const next = [...decor.markers];
                    [next[idx], next[j]] = [next[j], next[idx]];
                    patchDecor({ markers: next });
                  }}
                  editColor={(title, color, apply) => setColorEdit({ title, color, apply })}
                />
              ))}
              <button type="button" className="btn" style={{ marginBottom: 4 }}
                onClick={() => patchDecor({ markers: [...decor.markers, newMarkerRule(columnChoices.find(c => !c.numeric)?.key ?? null)] })}>+ Add marker rule</button>

              <div className="note decor-heading">Node symbols</div>
              <div className="style-row">
                <span className="note decor-label">Symbol by</span>
                <select value={decor.symbolBy ?? ""} onChange={(e) => patchDecor({ symbolBy: e.target.value || null })} style={{ fontSize: 11, flex: 1, minWidth: 0 }}>
                  <option value="">— none —</option>
                  {columnChoices.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
                </select>
              </div>
              {decor.symbolBy && (
                <div className="style-row">
                  <select value={decor.symbolShape} onChange={(e) => patchDecor({ symbolShape: e.target.value as TreeDecor["symbolShape"] })} style={{ fontSize: 11 }}>
                    {SHAPE_CHOICES.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
                  </select>
                  <span className="note">size</span>
                  <input type="range" min={3} max={24} step={1} value={decor.symbolSize} onChange={(e) => patchDecor({ symbolSize: Number(e.target.value) })} style={{ width: 60 }} />
                  <label className="note" style={{ display: "flex", alignItems: "center", gap: 3 }}>
                    <input type="checkbox" checked={decor.symbolFilled} onChange={(e) => patchDecor({ symbolFilled: e.target.checked })} /> filled
                  </label>
                </div>
              )}

              <div className="note decor-heading">Node pie charts</div>
              <div className="ann-value-list" style={{ maxHeight: 100 }}>
                {columnChoices.filter(c => c.numeric).map(c => (
                  <label key={c.key} className="ann-value-item">
                    <input type="checkbox" checked={decor.pieFields.includes(c.key)}
                      onChange={(e) => patchDecor({ pieFields: e.target.checked ? [...decor.pieFields, c.key] : decor.pieFields.filter(k => k !== c.key) })} />
                    <span className="ann-value-swatch" style={{ background: decor.pieFields.includes(c.key) ? FIELD_PALETTE[decor.pieFields.indexOf(c.key) % FIELD_PALETTE.length] : "transparent" }} />
                    <span className="ann-value-name">{c.label}</span>
                  </label>
                ))}
              </div>
              {decor.pieFields.length > 0 && (
                <div className="style-row">
                  <span className="note">radius</span>
                  <input type="range" min={3} max={40} step={1} value={decor.pieRadius} onChange={(e) => patchDecor({ pieRadius: Number(e.target.value) })} style={{ width: 70 }} />
                  <label className="note" style={{ display: "flex", alignItems: "center", gap: 3 }}>
                    <input type="checkbox" checked={decor.pieScaled} onChange={(e) => patchDecor({ pieScaled: e.target.checked })} /> size by total
                  </label>
                </div>
              )}

              {connectionFiles.length > 0 && (<>
                <div className="note decor-heading">Connections ({resolvedConnections.length} of {connectionFiles.reduce((n, f) => n + f.connections.length, 0)} matched)</div>
                <label className="note style-row" style={{ gap: 6 }}>
                  <input type="checkbox" checked={decor.connShow} onChange={(e) => patchDecor({ connShow: e.target.checked })} /> Show connections
                </label>
                <div className="style-row">
                  <span className="note decor-label">Curve</span>
                  <select value={decor.connCurve} onChange={(e) => patchDecor({ connCurve: e.target.value as TreeDecor["connCurve"] })} style={{ fontSize: 11 }}>
                    <option value="root">Bow towards the root</option>
                    <option value="center">Through the centre (radial)</option>
                    <option value="straight">Straight</option>
                  </select>
                </div>
                <div className="style-row">
                  <Swatch color={decor.connColor} title="Default colour (rows can set their own)" onClick={() => setColorEdit({ title: "Connection colour", color: decor.connColor, apply: (c) => patchDecor({ connColor: c }) })} />
                  <span className="note">width</span>
                  <input type="range" min={0.5} max={8} step={0.5} value={decor.connWidth} onChange={(e) => patchDecor({ connWidth: Number(e.target.value) })} style={{ width: 55 }} />
                  <span className="note">opacity</span>
                  <input type="range" min={0.1} max={1} step={0.05} value={decor.connOpacity} onChange={(e) => patchDecor({ connOpacity: Number(e.target.value) })} style={{ width: 55 }} />
                </div>
                <label className="note style-row" style={{ gap: 6 }}>
                  <input type="checkbox" checked={decor.connArrows} onChange={(e) => patchDecor({ connArrows: e.target.checked })} /> Arrowheads at the target
                </label>
              </>)}
              <div className="note" style={{ marginTop: 6 }}>To colour or collapse every clade of a column, use <b>Coloured Ranges → From a column</b>.</div>
              <div style={{ marginTop: 6 }}>
                <button type="button" className="btn" onClick={() => setDecor(DEFAULT_DECOR)}>Reset decorations</button>
              </div>
            </div>
          )}
        </>)}

        {/* ── SECTION: Options ── */}
        <div className="section-header" onClick={() => toggleSection("options")}>
          <span>Options</span><span>{sectionOpen.options ? "▲" : "▼"}</span>
        </div>
        {sectionOpen.options && (
          <div className="row">
            <div className="note" style={{ fontWeight: 600, marginBottom: 6 }}>Display</div>
            {([
              ["Font scale", optFontScale, setOptFontScale, 0.1, 3, 0.1],
              ["Branch thickness", optBranchThickness, setOptBranchThickness, 0.5, 8, 0.5],
            ] as [string, number, (v: number) => void, number, number, number][]).map(([label, val, setter, min, max, step]) => (
              <div key={label} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                <span style={{ fontSize: 12 }}>{label}</span>
                <input type="number" min={min} max={max} step={step} value={val}
                  onChange={(e) => setter(clamp(Number(e.target.value), min, max))}
                  style={{ width: 70, fontSize: 12 }} />
              </div>
            ))}
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, marginBottom: 6 }}>
              <input type="checkbox" checked={optTaperBranches}
                onChange={(e) => setOptTaperBranches(e.target.checked)} />
              Taper branches
            </label>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <span style={{ fontSize: 12 }} title="Used where no coloured range or support colour applies">Branch colour</span>
              <input type="color" value={optBranchColor} onChange={(e) => setOptBranchColor(e.target.value)}
                style={{ width: 44, height: 26, padding: 1, border: "1px solid #ccc", borderRadius: 4, cursor: "pointer" }} />
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <span style={{ fontSize: 12 }}>Background colour</span>
              <input type="color" value={optBackground} onChange={(e) => setOptBackground(e.target.value)}
                style={{ width: 44, height: 26, padding: 1, border: "1px solid #ccc", borderRadius: 4, cursor: "pointer" }} />
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, marginBottom: 2 }}>
              <input type="checkbox" checked={optShowSupportLabels}
                onChange={(e) => setOptShowSupportLabels(e.target.checked)} />
              Show support values on branches
            </label>
            <div className="note" style={{ marginBottom: 6 }}>Requires numeric bootstrap values in newick, e.g. <code>(A,B)95</code>. Rect layout only.</div>

            <div className="note" style={{ fontWeight: 600, marginBottom: 6, marginTop: 4 }}>Level of detail</div>
            {([
              ["LOD threshold (px)", optLodMinPx, setOptLodMinPx, 0, 50, 0.5],
              ["Annotation bar fill", optBarFill, setOptBarFill, 0, 2, 0.05],
            ] as [string, number, (v: number) => void, number, number, number][]).map(([label, val, setter, min, max, step]) => (
              <div key={label} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                <span style={{ fontSize: 12 }}>{label}</span>
                <input type="number" min={min} max={max} step={step} value={val}
                  onChange={(e) => setter(clamp(Number(e.target.value), min, max))}
                  style={{ width: 70, fontSize: 12 }} />
              </div>
            ))}
            <div className="note" style={{ marginBottom: 8 }}>LOD 0 = off (show all). Higher = skip smaller clades and thin annotations. Bar fill &gt; 1 slightly overlaps bars to fill gaps.</div>

            <div className="note" style={{ fontWeight: 600, marginBottom: 6 }}>Statistics</div>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
              <input type="checkbox" checked={optPctIncludeUnlabelled}
                onChange={(e) => setOptPctIncludeUnlabelled(e.target.checked)} />
              Clade % includes unlabelled leaves
            </label>
          </div>
        )}

        <div className="shortcut-strip">
          <div className="shortcut-strip-row">
            <span style={{ marginRight: 4 }}>Mouse:</span>
            <span>Click select · Drag pan · Scroll zoom</span>
          </div>
          <div className="shortcut-strip-row">
            <kbd>+</kbd><kbd>−</kbd>&nbsp;zoom&nbsp;
            <kbd>F</kbd>&nbsp;fit&nbsp;
            <kbd>R</kbd>&nbsp;reroot&nbsp;
            <kbd>C</kbd>&nbsp;colour range&nbsp;
            <kbd>Enter</kbd>&nbsp;confirm&nbsp;
            <kbd>Esc</kbd>&nbsp;deselect
          </div>
        </div>
      </div>

      {/* Drag handle to resize the panel (double-click resets) */}
      {panelVisible && (
        <div
          className="panel-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize panel"
          aria-valuenow={panelWidth}
          aria-valuemin={PANEL_MIN_W}
          aria-valuemax={PANEL_MAX_W}
          tabIndex={0}
          title="Drag to resize the panel (double-click to reset)"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            const handle = e.currentTarget;
            const panel = panelRef.current;
            const x0 = e.clientX;
            const w0 = panel?.getBoundingClientRect().width ?? panelWidth;
            let w = w0;
            handle.setPointerCapture(e.pointerId);
            handle.classList.add("dragging");
            document.body.classList.add("resizing-panel");
            // Resize the panel directly while dragging; commit to state on release.
            const move = (ev: PointerEvent) => {
              w = clampPanelWidth(w0 + ev.clientX - x0);
              if (panel) panel.style.width = `${w}px`;
            };
            const up = () => {
              handle.classList.remove("dragging");
              document.body.classList.remove("resizing-panel");
              handle.removeEventListener("pointermove", move);
              handle.removeEventListener("pointerup", up);
              handle.removeEventListener("pointercancel", up);
              setPanelWidth(w);
            };
            handle.addEventListener("pointermove", move);
            handle.addEventListener("pointerup", up);
            handle.addEventListener("pointercancel", up);
          }}
          onDoubleClick={() => setPanelWidth(PANEL_DEFAULT_W)}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 50 : 10;
            if (e.key === "ArrowLeft") { e.preventDefault(); setPanelWidth((w) => clampPanelWidth(w - step)); }
            else if (e.key === "ArrowRight") { e.preventDefault(); setPanelWidth((w) => clampPanelWidth(w + step)); }
          }}
        />
      )}

      {/* Canvas */}
      <div
        className="canvas-wrap"
        ref={containerRef}
        onDragOver={(e) => {
          // Always cancel so the browser never navigates to a dropped link, but
          // only OS file drags are accepted (not track rows from the panel).
          e.preventDefault();
          if (dragTrackKey.current || !Array.from(e.dataTransfer.types).includes("Files")) {
            e.dataTransfer.dropEffect = "none";
            return;
          }
          setIsDragOver(true);
        }}
        onDragLeave={() => setIsDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragOver(false);
          if (dragTrackKey.current) return;
          // Any mix of files: the first tree file loads the tree, every CSV/TSV is added.
          const files = Array.from(e.dataTransfer.files);
          const ext = (f: File) => f.name.split(".").pop()?.toLowerCase() ?? "";
          const treeFile = files.find(f => ["nwk", "newick", "tree", "treefile", "txt"].includes(ext(f)));
          const annFiles = files.filter(f => ["csv", "tsv"].includes(ext(f)));
          if (treeFile) setNewickFile(treeFile);
          if (annFiles.length) addAnnotationFiles(annFiles);
        }}
      >
        {tree && layout === "unrooted" && showTracks && trackConfig.some(t => t.visible) && !unrootedRingWarningHidden && (
          <div className="canvas-warning" role="note">
            <span>
              <b>Rings don't line up with an unrooted tree.</b> Each leaf's ring cell sits at its position in the leaf order
              around the circle, not next to its branch. Use them for an overview only; switch to <b>Rect</b> or <b>Circ</b> to
              read annotations against clades.
            </span>
            <button type="button" className="btn" title="Hide this warning" onClick={() => setUnrootedRingWarningHidden(true)}>×</button>
          </div>
        )}
        {!tree && (
          <div className={"drop-zone-hint" + (isDragOver ? " drag-over" : "")}>
            <div className="drop-zone-hint-text">
              <div style={{ fontSize: 40, marginBottom: 10 }}>🌿</div>
              <div style={{ fontWeight: 600, fontSize: 16, marginBottom: 6 }}>Drop a Newick file here</div>
              <div style={{ fontSize: 13, color: "#999" }}>or use the Load panel on the left</div>
            </div>
          </div>
        )}
        <canvas
          ref={canvasRef}
          style={{ display: "block", width: "100%", height: "100%", background: optBackground, cursor: cursorStyle }}
          onMouseMove={onMouseMoveWrap}
          onMouseDown={onMouseDown}
          onMouseUp={onMouseUp}
          onMouseLeave={onMouseLeave}
          onClick={onClick}
          onDoubleClick={onDoubleClick}
        />
        {/* Inline rename for legend text (double-click on the canvas legend) */}
        {legendEdit && legendBoxRef.current && (
          <div
            ref={legendEditRef}
            className="legend-edit"
            style={{
              left: legendBoxRef.current.x + legendEdit.hit.x - 4,
              top: legendBoxRef.current.y + legendEdit.hit.y,
            }}
          >
            <input
              autoFocus
              value={legendEdit.value}
              onChange={(e) => setLegendEdit({ ...legendEdit, value: e.target.value })}
              onFocus={(e) => e.currentTarget.select()}
              onBlur={(e) => commitLegendEdit(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); commitLegendEdit(e.currentTarget.value); }
                else if (e.key === "Escape") { e.preventDefault(); closeLegendEdit(); }
              }}
              placeholder={legendEdit.hit.kind === "title" ? "(no title)" : "(default)"}
              style={{ fontSize: legendFontSize, width: Math.max(140, legendEdit.hit.w + 40) }}
            />
            <button
              type="button"
              className="btn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => hideLegendItem(legendEdit.hit)}
              title="Remove from the legend"
            >Hide</button>
          </div>
        )}
        {/* Clade stats overlay — fixed to bottom-right of canvas so it never shifts sidebar layout */}
        {hoverCladeStats && hoverCladeStats.length > 0 && (
          <div style={{
            position: "absolute", bottom: 16, right: 16,
            background: "rgba(255,255,255,0.95)", border: "1px solid #ddd",
            borderRadius: 6, padding: "10px 14px", minWidth: 200, maxWidth: 280,
            pointerEvents: "none", boxShadow: "0 2px 8px rgba(0,0,0,0.15)", zIndex: 10,
            fontSize: 12,
          }}>
            <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 8 }}>Clade statistics</div>
            {hoverCladeStats.map((stat) => (
              <div key={stat.key} style={{ marginBottom: 10 }}>
                <div style={{ fontWeight: "bold", marginBottom: 3 }}>
                  {stat.label} <span style={{ fontWeight: "normal", color: "#666" }}>({stat.totalLeaves} leaves)</span>
                </div>
                {stat.topValues.map(([cat, count]) => {
                  const color = colorMaps.get(stat.key)?.get(cat) || "#aaa";
                  const denom = optPctIncludeUnlabelled ? stat.totalLeaves : stat.labelledCount;
                  const pct = denom > 0 ? ((count / denom) * 100).toFixed(1) : "0.0";
                  return (
                    <div key={cat} style={{ display: "flex", alignItems: "center", marginBottom: 2 }}>
                      <span style={{ width: 10, height: 10, background: color, marginRight: 6, borderRadius: 2, flexShrink: 0 }} />
                      <span style={{ marginRight: "auto", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{cat}</span>
                      <strong style={{ marginLeft: 6 }}>{count}</strong>
                      <span style={{ color: "#888", marginLeft: 4, minWidth: 35, textAlign: "right" }}>({pct}%)</span>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Tooltip */}
      {hoverInfo && hoverPos && (
        <div className="tooltip" style={{ position: "absolute", left: hoverPos.x + 5, top: hoverPos.y + 5, pointerEvents: "none" }}>
          {hoverInfo.split("\n").map((l, i) => <div key={i}>{l}</div>)}
        </div>
      )}

      {/* Support colour picker modal */}
      {editingSupportSlot && (
        <>
          <div className="modal-backdrop" onClick={() => setEditingSupportSlot(null)} />
          <div className="modal-content">
            <div className="modal-header">
              <span>Support colour: stop {editingSupportSlot + 1}</span>
              <button onClick={() => setEditingSupportSlot(null)} style={{ border: "none", background: "transparent", cursor: "pointer", fontSize: 16 }}>×</button>
            </div>
            <ColorPickerPanel
              color={supportStops[editingSupportSlot]?.c ?? "#000000"}
              onChange={(c) => setSupportStops((cur) => cur.map((x, i) => i === editingSupportSlot ? { ...x, c } : x))}
            />
          </div>
        </>
      )}

      {/* Colour picker for a group of coloured ranges (from the legend) */}
      {editingRangeGroup && (
        <>
          <div className="modal-backdrop" onClick={() => setEditingRangeGroup(null)} />
          <div className="modal-content">
            <div className="modal-header">
              <span>{ranges[editingRangeGroup[0]]?.label || "Range colour"}</span>
              <button onClick={() => setEditingRangeGroup(null)} style={{ border: "none", background: "transparent", cursor: "pointer", fontSize: 16 }}>×</button>
            </div>
            <ColorPickerPanel
              color={ranges[editingRangeGroup[0]]?.color ?? "#ffe08a"}
              onChange={(c) => {
                const idx = new Set(editingRangeGroup);
                const r0 = ranges[editingRangeGroup[0]];
                if (r0) renameRangeEntry(rangeEntryId(r0.label || `Node ${r0.nodeId}`, r0.color), rangeEntryId(r0.label || `Node ${r0.nodeId}`, c));
                setRanges(prev => prev.map((r, i) => (idx.has(i) ? { ...r, color: c } : r)));
              }}
            />
          </div>
        </>
      )}

      {/* Generic colour editor (gradient stops, bar colours, shade lows …) */}
      {colorEdit && (
        <>
          <div className="modal-backdrop" onClick={() => setColorEdit(null)} />
          <div className="modal-content">
            <div className="modal-header">
              <span>{colorEdit.title}</span>
              <button onClick={() => setColorEdit(null)} style={{ border: "none", background: "transparent", cursor: "pointer", fontSize: 16 }}>×</button>
            </div>
            <ColorPickerPanel
              color={colorEdit.color}
              onChange={(c) => { colorEdit.apply(c); setColorEdit(ce => (ce ? { ...ce, color: c } : ce)); }}
            />
          </div>
        </>
      )}

      {/* Colour picker modal for legend items */}
      {editingColor && (
        <>
          <div className="modal-backdrop" onClick={() => setEditingColor(null)} />
          <div className="modal-content">
            <div className="modal-header">
              <span>{editingColor.category || "(empty)"}</span>
              <button onClick={() => setEditingColor(null)} style={{ border: "none", background: "transparent", cursor: "pointer", fontSize: 16 }}>×</button>
            </div>
            <ColorPickerPanel color={colorMaps.get(editingColor.trackKey)?.get(editingColor.category) || "#aaa"} onChange={handleColorChange} />
          </div>
        </>
      )}
    </div>
  );
}
