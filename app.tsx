import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_useThread,
  UrlLink,
  useBbContext,
  useRealtimeConnectionState,
  useSdk,
  useSidebarSplitLayout,
  type PluginBrowserBbSdk,
  type PluginSidebarSplitLayout,
  type PluginThreadActionDataInput,
  type PluginThreadActionTarget,
} from "@get-bb/plugin-sdk/app";
import { conversationMessages, hostName, latestPrs, mergePrs, prHost, prLabel, prsEqual, prUrl, type PrRef } from "./prs";
import "./app.css";

function externalStore<T>(initial: T) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next: T) {
      if (Object.is(snapshot, next)) return;
      snapshot = next;
      for (const listener of listeners) listener();
    },
  };
}

type Trigger = { status: PluginThreadActionTarget["status"]; updatedAt?: number };
type ThreadRefresh = {
  trigger?: Trigger;
  watched: boolean;
  controller?: AbortController;
  /** A timeline read succeeded at least once. */
  loaded: boolean;
  /** The first read, which also pages back through older turns, succeeded. */
  backfilled: boolean;
  /** When the latest read started. */
  fetchedAt?: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  retryCount: number;
};
/** What a read changed in `trigger`, so a failed read can undo it and a retry can redo it. */
type TriggerChange = { from: Trigger | undefined; to: Trigger | undefined };
type TimelineRows = readonly unknown[];
type OlderCursor = { anchorId: string; anchorSeq: number } | null | undefined;

const PAGE_SEGMENTS = "100";
const MAX_INITIAL_PAGES = 5;
const RETRY_DELAYS_MS = [2_000, 8_000];
const MAX_HIDDEN_THREADS = 64;

function createPrStore(sdk: PluginBrowserBbSdk) {
  const prs = externalStore<ReadonlyMap<string, readonly PrRef[]>>(new Map());
  const refreshes = new Map<string, ThreadRefresh>();

  /** Rows of the latest window and, on a thread's first read, of the pages before it; oldest first. */
  async function readRows(threadId: string, entry: ThreadRefresh, signal: AbortSignal): Promise<TimelineRows | null> {
    const query = { threadId, includeNestedRows: "true", segmentLimit: PAGE_SEGMENTS, deferContent: "true", signal } as const;
    const latest = await sdk.threads.timeline(query);
    const pages: TimelineRows[] = [latest.rows];
    if (entry.backfilled) return latest.rows;
    let cursor: OlderCursor = latest.timelinePage?.olderCursor;
    for (let page = 1; cursor && page < MAX_INITIAL_PAGES; page++) {
      if (signal.aborted) return null;
      const older: { rows: TimelineRows; timelinePage?: { olderCursor?: OlderCursor } } = await sdk.threads.timeline({
        ...query, beforeAnchorSeq: String(cursor.anchorSeq), beforeAnchorId: cursor.anchorId,
      });
      pages.unshift(older.rows);
      cursor = older.timelinePage?.olderCursor;
    }
    return pages.flat();
  }

  function store(threadId: string, fresh: readonly PrRef[]) {
    const earlier = prs.get();
    const before = earlier.get(threadId);
    const merged = mergePrs(fresh, before ?? []);
    if (before ? prsEqual(merged, before) : merged.length === 0) return;
    const next = new Map(earlier);
    // Re-insert so the thread is the most recently used.
    next.delete(threadId);
    next.set(threadId, merged);
    prs.set(next);
  }

  function stop(entry: ThreadRefresh) {
    entry.controller?.abort();
    entry.controller = undefined;
    clearTimeout(entry.retryTimer);
    entry.retryTimer = undefined;
  }

  function start(threadId: string, entry: ThreadRefresh, change: TriggerChange | null) {
    stop(entry);
    const controller = new AbortController();
    entry.controller = controller;
    entry.fetchedAt = Date.now();
    void readRows(threadId, entry, controller.signal)
      .then((rows) => {
        if (!rows || controller.signal.aborted) return;
        entry.loaded = true;
        entry.backfilled = true;
        entry.retryCount = 0;
        store(threadId, latestPrs(conversationMessages(rows)));
      })
      .catch(() => {
        // Offline or the thread is gone: keep earlier PRs. An aborted read has a newer one behind it.
        if (controller.signal.aborted || refreshes.get(threadId) !== entry) return;
        // Undo the trigger so the same change still counts as one after the retries.
        if (change && entry.trigger === change.to) entry.trigger = change.from;
        const delay = RETRY_DELAYS_MS[entry.retryCount];
        if (delay === undefined) return;
        entry.retryCount++;
        entry.retryTimer = setTimeout(() => {
          entry.retryTimer = undefined;
          if (refreshes.get(threadId) !== entry) return;
          if (change && entry.trigger === change.from) entry.trigger = change.to;
          start(threadId, entry, change);
        }, delay);
      })
      .finally(() => {
        if (entry.controller === controller) entry.controller = undefined;
      });
  }

  function refresh(threadId: string, entry: ThreadRefresh, next?: Trigger) {
    const previous = entry.trigger;
    const statusChanged = previous !== undefined && next !== undefined && previous.status !== next.status;
    const idleTimeChanged = previous?.updatedAt !== undefined && next?.updatedAt !== undefined
      && previous.updatedAt !== next.updatedAt;
    // A thread with no target (archived, not loaded) has no baseline until its watcher resolves.
    // An update after the read started is one that read can have missed.
    const updatedSinceRead = previous === undefined && next?.updatedAt !== undefined
      && entry.fetchedAt !== undefined && next.updatedAt > entry.fetchedAt;
    const changed = statusChanged || idleTimeChanged || updatedSinceRead;

    // The target has no timestamp. The first idle timestamp sets a baseline, not a second fetch.
    if (next && (!previous || statusChanged || next.updatedAt !== undefined)) entry.trigger = next;
    // A read that failed and ran out of retries leaves nothing pending, so the next call reads again.
    const pending = entry.loaded || entry.controller !== undefined || entry.retryTimer !== undefined;
    if (pending && !changed) return;
    if (changed) entry.retryCount = 0;
    start(threadId, entry, { from: previous, to: entry.trigger });
  }

  /** Drop PR lists of threads no longer shown: empty ones now, the rest beyond a least-recently-shown cap. */
  function prune(visible: ReadonlySet<string>) {
    const current = prs.get() as Map<string, readonly PrRef[]>;
    // Reordering does not change what a reader sees, so it needs no new snapshot.
    for (const id of visible) {
      const shown = current.get(id);
      if (shown && current.delete(id)) current.set(id, shown);
    }
    const hidden = [...current].filter(([id]) => !visible.has(id));
    const kept = hidden.filter(([, list]) => list.length > 0).slice(-MAX_HIDDEN_THREADS);
    if (kept.length === hidden.length) return;
    const keep = new Set(kept.map(([id]) => id));
    prs.set(new Map([...current].filter(([id]) => visible.has(id) || keep.has(id))));
  }

  return {
    prs,
    reconcile({ threadIds, experimental_threads }: PluginThreadActionDataInput) {
      const visible = new Set(threadIds);
      for (const [id, entry] of refreshes) {
        if (visible.has(id)) continue;
        stop(entry);
        refreshes.delete(id);
      }
      prune(visible);
      const targets = new Map(experimental_threads.map(({ id, status }) => [id, { status }]));
      for (const id of visible) {
        let entry = refreshes.get(id);
        if (!entry) {
          entry = { watched: false, loaded: false, backfilled: false, retryCount: 0 };
          refreshes.set(id, entry);
        }
        // Once ready, the watcher owns the trigger; the target may still have an older status.
        if (!entry.watched) refresh(id, entry, targets.get(id));
      }
    },
    watch(threadId: string, trigger?: Trigger) {
      const entry = refreshes.get(threadId);
      if (!entry) return;
      entry.watched = trigger !== undefined;
      if (trigger) refresh(threadId, entry, trigger);
    },
    /** Read every shown thread again, for example after the connection comes back. */
    refreshAll() {
      for (const [id, entry] of refreshes) {
        entry.retryCount = 0;
        start(id, entry, null);
      }
    },
    dispose() {
      for (const entry of refreshes.values()) stop(entry);
      refreshes.clear();
      prs.set(new Map());
    },
  };
}

type PrStore = ReturnType<typeof createPrStore>;
const visibleThreads = externalStore<{ store: PrStore; ids: readonly string[] } | null>(null);

export function resetPrLinkThreadsForTests() {
  visibleThreads.get()?.store.dispose();
  visibleThreads.set(null);
}

function useMentionedPrs({ threadIds, experimental_threads }: PluginThreadActionDataInput) {
  const sdk = useSdk();
  const store = useMemo(() => createPrStore(sdk), [sdk]);
  useEffect(() => () => {
    store.dispose();
    if (visibleThreads.get()?.store === store) visibleThreads.set(null);
  }, [store]);

  useEffect(() => {
    store.reconcile({ threadIds, experimental_threads });
    const current = visibleThreads.get();
    if (current?.store !== store || threadIds.length !== current.ids.length || threadIds.some((id, i) => id !== current.ids[i])) {
      visibleThreads.set({ store, ids: threadIds });
    }
  }, [store, threadIds, experimental_threads]);

  // Reads that failed while offline are done with their retries by the time the connection is back.
  const connection = useRealtimeConnectionState();
  const lastConnection = useRef(connection);
  useEffect(() => {
    const was = lastConnection.current;
    lastConnection.current = connection;
    if (was !== "connected" && connection === "connected") store.refreshAll();
  }, [store, connection]);

  return useSyncExternalStore(store.prs.subscribe, store.prs.get);
}

function ThreadWatcher({ store, threadId }: { store: PrStore; threadId: string }) {
  const { thread } = experimental_useThread(threadId);
  const status = thread?.status;
  const updatedAt = thread?.status === "idle" ? thread.updatedAt : undefined;
  useEffect(() => () => store.watch(threadId), [store, threadId]);
  useEffect(() => {
    store.watch(threadId, status === undefined ? undefined : { status, updatedAt });
  }, [store, threadId, status, updatedAt]);
  return null;
}

function ThreadWatchers() {
  const visible = useSyncExternalStore(visibleThreads.subscribe, visibleThreads.get);
  return visible?.ids.map((id) => <ThreadWatcher key={id} store={visible.store} threadId={id} />);
}

const MENU_WIDTH = 300;
const VIEWPORT_MARGIN = 8;
const HEADER_GAP = 6;
const CARET = 7;
const CARET_INSET = 14;
const RESPONSIVE_ACTION = "[data-thread-header-responsive-action]";
const THREAD_ACTIONS = 'button[aria-label="Thread actions"]';

const FOCUSED_PANES = '[data-split-pane-id][data-focused="true"]:not([aria-hidden="true"])';
const THREAD_HEADER = `header ${RESPONSIVE_ACTION}, header ${THREAD_ACTIONS}, header button`;

/**
 * The pane whose header has the action. The side panel is a focused split pane
 * too, so a pane only counts when it has a thread header.
 */
function menuScope(doc: Document, focusedPaneId?: string | null): ParentNode {
  const hasThreadHeader = (pane: Element) => pane.querySelector(THREAD_HEADER) !== null;
  if (focusedPaneId) {
    const pane = Array.from(doc.querySelectorAll('[data-split-pane-id]:not([aria-hidden="true"])'))
      .find((element) => element.getAttribute("data-split-pane-id") === focusedPaneId && hasThreadHeader(element));
    if (pane) return pane;
  }
  return Array.from(doc.querySelectorAll(FOCUSED_PANES)).find(hasThreadHeader) ?? doc;
}

/**
 * Where the menu hangs (`anchor`) and, when the action is a header button of
 * its own, that button (`toggleTarget`): a press on it toggles the menu, so it
 * must not also dismiss it.
 */
export function resolveMenuAnchor(
  doc: Document,
  label: string,
  focusedPaneId?: string | null,
): { anchor: HTMLElement | null; toggleTarget: HTMLElement | null } {
  const matchesLabel = (element: Element) => element.textContent?.trim() === label || element.getAttribute("aria-label") === label;
  const scope = menuScope(doc, focusedPaneId);
  const active = doc.activeElement;
  if (active instanceof HTMLElement && active.closest("header") && scope.contains(active) && matchesLabel(active)) {
    return { anchor: active, toggleTarget: active };
  }

  const container = Array.from(scope.querySelectorAll<HTMLElement>(`header ${RESPONSIVE_ACTION}`)).at(-1);
  const header = container?.closest("header") ?? scope.querySelector(`header:has(${THREAD_ACTIONS})`);
  if (!header) return { anchor: null, toggleTarget: null };
  const direct = Array.from(header.querySelectorAll<HTMLButtonElement>(`${RESPONSIVE_ACTION} button`)).find(matchesLabel);
  if (direct) return { anchor: direct, toggleTarget: direct };

  // The action is an item in a host popup. Hang the menu from the button that opens that popup.
  const anchor = container
    ? container.querySelector<HTMLElement>('button[aria-haspopup="menu"]') ?? container
    : header.querySelector<HTMLElement>(THREAD_ACTIONS);
  return { anchor, toggleTarget: null };
}

export function findMenuAnchor(doc: Document, label: string, focusedPaneId?: string | null): HTMLElement | null {
  return resolveMenuAnchor(doc, label, focusedPaneId).anchor;
}

export function menuPlacement(anchor: HTMLElement | null, viewportWidth: number, viewportHeight: number) {
  if (!anchor || viewportWidth < 520) return null;
  const rect = anchor.getBoundingClientRect();
  if (!rect.width) return null;
  const headerBottom = anchor.closest("header")?.getBoundingClientRect().bottom ?? rect.bottom;
  const top = Math.max(headerBottom, rect.bottom) + HEADER_GAP + CARET;
  if (viewportHeight - top < 64) return null;

  const width = Math.min(MENU_WIDTH, viewportWidth - 2 * VIEWPORT_MARGIN);
  const left = Math.min(Math.max(VIEWPORT_MARGIN, rect.right - width), viewportWidth - width - VIEWPORT_MARGIN);
  const caretLeft = Math.min(Math.max(rect.left + rect.width / 2 - left, CARET_INSET), width - CARET_INSET);
  return { top, left, width, caretLeft };
}

type Placement = ReturnType<typeof menuPlacement>;
type MenuState = {
  threadId: string;
  prs: readonly PrRef[];
  anchor: HTMLElement | null;
  toggleTarget: HTMLElement | null;
  placement: Placement;
};

/** The split layout as `PrLinkMenu` last saw it: a thread action's `run` has no hooks to read it. */
let splitLayout: PluginSidebarSplitLayout | null = null;

let openMenu: MenuState | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const getMenu = () => openMenu;
function setMenu(next: MenuState | null) {
  if (openMenu === next) return;
  openMenu = next;
  for (const listener of listeners) listener();
}

export function resetPrLinkMenuForTests() {
  setMenu(null);
}

function focusAnchor(anchor: HTMLElement | null) {
  if (anchor?.isConnected) {
    const button = anchor.matches("button") ? anchor
      : anchor.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]') ?? anchor.querySelector("button");
    button?.focus({ preventScroll: true });
  }
}

function toggleMenuForThread(threadId: string, prs: readonly PrRef[], label: string) {
  if (openMenu?.threadId === threadId) {
    setMenu(null);
    return;
  }
  const paneId = splitLayout?.panes.find((pane) => pane.threadId === threadId)?.paneId
    ?? splitLayout?.panes.find((pane) => pane.isFocused)?.paneId
    ?? null;
  const { anchor, toggleTarget } = resolveMenuAnchor(document, label, paneId);
  setMenu({ threadId, prs, anchor, toggleTarget, placement: menuPlacement(anchor, window.innerWidth, window.innerHeight) });
}

const MENU_ITEM = '[role="menuitem"]';
const noStore = () => () => {};
const noPrs = () => null;
const samePlacement = (a: Placement, b: Placement) =>
  a === b || (a !== null && b !== null && a.top === b.top && a.left === b.left && a.width === b.width && a.caretLeft === b.caretLeft);

function PrLinkMenuOverlay() {
  return <><ThreadWatchers /><PrLinkMenu /></>;
}

function PrLinkMenu() {
  const menu = useSyncExternalStore(subscribe, getMenu);
  const { threadId } = useBbContext();
  const layout = useSidebarSplitLayout();
  const focusedThreadId = layout?.panes.find((pane) => pane.isFocused)?.threadId ?? threadId;
  const previousThread = useRef(focusedThreadId);
  const menuRef = useRef<HTMLDivElement>(null);

  // The menu shows the thread's PRs as they are now, not as they were when it opened.
  const visible = useSyncExternalStore(visibleThreads.subscribe, visibleThreads.get);
  const stored = useSyncExternalStore(visible?.store.prs.subscribe ?? noStore, visible?.store.prs.get ?? noPrs);
  const livePrs = menu ? stored?.get(menu.threadId) : undefined;
  const gone = menu !== null && stored !== null && !livePrs?.length;

  // A layout shift moves the menu without a new `menu` object, which would restart the effect below.
  const [moved, setMoved] = useState<{ menu: MenuState; placement: Placement } | null>(null);
  const placement = menu && moved?.menu === menu ? moved.placement : menu?.placement ?? null;
  const placementRef = useRef(placement);
  placementRef.current = placement;

  useLayoutEffect(() => {
    splitLayout = layout ?? null;
  }, [layout]);
  useLayoutEffect(() => {
    if (previousThread.current !== focusedThreadId && getMenu()?.threadId !== focusedThreadId) setMenu(null);
    previousThread.current = focusedThreadId;
  }, [focusedThreadId]);
  useLayoutEffect(() => {
    if (gone) setMenu(null);
  }, [gone]);
  useEffect(() => () => {
    setMenu(null);
    splitLayout = null;
  }, []);

  useLayoutEffect(() => {
    if (!menu) return;
    const element = menuRef.current;
    if (!element) return;
    const menuItems = () => Array.from(element.querySelectorAll<HTMLElement>(MENU_ITEM));
    const focusFirst = () => menuItems()[0]?.focus({ preventScroll: true });
    const close = () => setMenu(null);
    const isTrigger = (node: Node) => Boolean(menu.anchor?.contains(node) || menu.toggleTarget?.contains(node));
    focusFirst();

    // The frame after the host popup closes can leave focus on the page. Never take focus from another control.
    const frame = window.requestAnimationFrame(() => {
      if (getMenu() === menu && document.activeElement === document.body) focusFirst();
    });
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !element.contains(event.target) && !menu.toggleTarget?.contains(event.target)) close();
    };
    const onFocusIn = (event: FocusEvent) => {
      // Closing hands focus to the trigger before this effect is cleaned up.
      if (getMenu() !== menu || !(event.target instanceof Node) || element.contains(event.target)) return;
      // BB's popup restores focus to its trigger as it closes. Any other control takes the menu's place.
      if (isTrigger(event.target)) focusFirst();
      else close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // Leave app shortcuts, and keys typed in another control, to their owners.
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const active = document.activeElement;
      if (active !== document.body && !element.contains(active)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        focusAnchor(menu.anchor);
        return;
      }
      // Leave the menu and let Tab continue from the header trigger.
      if (event.key === "Tab") {
        close();
        focusAnchor(menu.anchor);
        return;
      }
      const items = menuItems();
      const index = items.findIndex((item) => item === active);
      let next: number;
      switch (event.key) {
        case "ArrowDown": next = (index + 1) % items.length; break;
        case "ArrowUp": next = index <= 0 ? items.length - 1 : index - 1; break;
        case "Home": next = 0; break;
        case "End": next = items.length - 1; break;
        case " ":
          if (index < 0) return;
          event.preventDefault();
          event.stopPropagation();
          items[index]?.click();
          return;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
      items[next]?.focus();
    };

    // Follow the anchor when the layout moves it without a window resize.
    const anchor = menu.placement ? menu.anchor : null;
    const syncPlacement = () => {
      if (!anchor || getMenu() !== menu) return;
      const next = anchor.isConnected ? menuPlacement(anchor, window.innerWidth, window.innerHeight) : null;
      if (!next) close();
      else if (!samePlacement(next, placementRef.current)) setMoved({ menu, placement: next });
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && element.contains(event.target)) return;
      syncPlacement();
    };
    let observer: ResizeObserver | undefined;
    if (anchor) {
      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(syncPlacement);
        const observed = new Set([anchor, anchor.closest("header"), anchor.closest("[data-split-pane-id]")]);
        for (const target of observed) if (target) observer.observe(target);
      }
      window.visualViewport?.addEventListener("resize", syncPlacement);
      document.addEventListener("scroll", onScroll, true);
    }

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
      window.visualViewport?.removeEventListener("resize", syncPlacement);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  if (!menu || gone) return null;
  const style = placement ? {
    top: placement.top,
    left: placement.left,
    width: placement.width,
    "--pr-link-caret-left": `${placement.caretLeft}px`,
    "--pr-link-top": `${placement.top}px`,
  } as CSSProperties : undefined;
  return (
    <div className="pr-link-overlay" data-anchored={placement !== null}>
      <div ref={menuRef} className="pr-link-menu" role="menu" aria-label="Mentioned pull requests" style={style}>
        <div className="pr-link-menu-items" role="presentation">
          {(livePrs ?? menu.prs).map((pr) => (
            <UrlLink
              // One PR linked on both hosts is two rows.
              key={`${prLabel(pr).toLowerCase()}|${prHost(pr)}`}
              role="menuitem"
              href={prUrl(pr)}
              tabIndex={-1}
              title={prLabel(pr)}
              className="pr-link-item"
              onClick={() => {
                setMenu(null);
                focusAnchor(menu.anchor);
              }}
            >
              <Icon name="GitPullRequest" fallback="GitBranch" className="pr-link-icon" aria-hidden />
              <span className="pr-link-item-label">
                <span className="pr-link-item-repo">{pr.owner}/{pr.repo}</span>
                <span className="pr-link-item-number">#{pr.number}</span>
              </span>
              <span className="pr-link-item-host">{hostName(prHost(pr))}</span>
            </UrlLink>
          ))}
        </div>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_threadAction({
    id: "pr-link",
    title: "Mentioned pull requests",
    icon: "GitPullRequest",
    group: "pr-link",
    placement: "header",
    useData: useMentionedPrs,
    item: ({ thread, data, navigate }) => {
      const prs = data.get(thread.id);
      const latest = prs?.[0];
      if (!prs || !latest) return null;
      if (prs.length === 1) {
        return {
          label: `PR #${latest.number}`,
          detail: `${prLabel(latest)} · ${hostName(prHost(latest))}`,
          icon: "GitPullRequest",
          run: () => { navigate.openUrl(prUrl(latest)); },
        };
      }
      const label = `PRs (${prs.length})`;
      return {
        label,
        detail: `Most recent: ${prLabel(latest)}`,
        icon: "GitPullRequest",
        run: () => toggleMenuForThread(thread.id, prs, label),
      };
    },
  });
  app.slots.experimental_appOverlay({ id: "pr-link-menu", component: PrLinkMenuOverlay });
});
