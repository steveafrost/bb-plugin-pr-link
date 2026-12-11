import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  experimental_useAppPanel,
  experimental_useThreadRequests,
  useBbNavigate,
  useSdk,
  type ExperimentalThread,
  type ExperimentalThreadState,
  type PluginBrowserBbSdk,
  type PluginThreadActionDataInput,
  type PluginThreadActionTarget,
} from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot, type CapturedPluginApp, type RenderSlotOptions } from "@get-bb/plugin-sdk/testing/app";
import app, { findMenuAnchor, menuPlacement, resetPrLinkMenuForTests, resetPrLinkThreadsForTests, resolveMenuAnchor } from "../app";
import type { PrRef } from "../prs";

// Every test forbids the sidebar hook, including when a visible thread is absent from the sidebar.
vi.mock(import("@get-bb/plugin-sdk/app"), async (importOriginal) => {
  const sdk = await importOriginal();
  return {
    ...sdk,
    experimental_useSidebarThreads: () => { throw new Error("PR Link must not subscribe to the sidebar"); },
    useSdk: vi.fn(sdk.useSdk),
  };
});

let registered: CapturedPluginApp;
const target: PluginThreadActionTarget = {
  id: "thread-a",
  projectId: "project",
  status: "idle",
  parentThreadId: null,
  parentNotifications: "auto",
  archivedAt: null,
  pinnedAt: null,
  sectionId: null,
  isUnread: false,
  isHidden: false,
  environment: null,
};
const github = "https://github.com/acme/widgets/pull/42";
const delta = "https://delta.shopify.io/shop/world/pull/2500000";
const third = "https://github.com/acme/tools/pull/7";

beforeAll(async () => { registered = await loadPluginApp(app); });
afterEach(() => {
  cleanup();
  resetPrLinkMenuForTests();
  resetPrLinkThreadsForTests();
  vi.mocked(useSdk).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  dataSnapshots.length = 0;
});

type TimelineInput = Parameters<PluginBrowserBbSdk["threads"]["timeline"]>[0];
type Timeline = Extract<Awaited<ReturnType<PluginBrowserBbSdk["threads"]["timeline"]>>, { rows: readonly unknown[] }>;
const timeline = (...texts: string[]) => ({
  rows: texts.map((text) => ({ kind: "conversation", text })),
}) as Timeline;

function watchedThread(id: string, archivedAt: number | null = null) {
  return { id, archivedAt, status: "idle", updatedAt: 1 } as ExperimentalThread;
}

type HeaderProps = PluginThreadActionDataInput & {
  showOverlay?: boolean;
  /** Render the action as an item of a host popup, behind a Commit split button. */
  secondary?: boolean;
  /** Put the header in this split pane, beside a focused pane whose header has the same label. */
  paneId?: string;
};

/** The slot data of every render, to see what the store broadcasts. */
const dataSnapshots: ReadonlyMap<string, readonly PrRef[]>[] = [];

function TestHeader({ threadIds, experimental_threads, secondary, paneId }: HeaderProps) {
  const slot = registered.threadActions[0];
  const data = slot.useData?.({ threadIds, experimental_threads });
  dataSnapshots.push(data as ReadonlyMap<string, readonly PrRef[]>);
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const panel = experimental_useAppPanel();
  const threadRequests = experimental_useThreadRequests();
  const thread = experimental_threads.find(({ id }) => id === target.id) ?? target;
  const action = slot.item({ thread, data, sdk, navigate, panel, threadRequests, composer: null });
  const button = action && <button title={action.detail} onClick={() => void action.run({ requestRename: vi.fn() })}>{action.label}</button>;
  if (secondary) {
    return (
      <>
        <header>
          <span data-thread-header-responsive-action="">
            <button>Commit</button>
            <button aria-haspopup="menu" aria-label="More actions" />
          </span>
        </header>
        <div data-host-popup="">{button}</div>
      </>
    );
  }
  const header = <header><span data-thread-header-responsive-action="">{button}</span></header>;
  if (!paneId) return header;
  return (
    <>
      <div data-split-pane-id={paneId}>{header}</div>
      <div data-split-pane-id="other-pane" data-focused="true">
        <header><span data-thread-header-responsive-action=""><button data-decoy="">{action?.label}</button></span></header>
      </div>
      <div data-split-pane-id="side-panel" data-focused="true"><button>Side panel</button></div>
    </>
  );
}

function mount(readTimeline: (args: TimelineInput) => Promise<Timeline>, options: RenderSlotOptions = {}, header: Partial<HeaderProps> = {}) {
  const { component: Overlay } = registered.appOverlays[0];
  function Host(props: HeaderProps) {
    return <><TestHeader {...props} />{props.showOverlay !== false && <Overlay />}<button>Outside</button></>;
  }
  let props: HeaderProps = { threadIds: [target.id], experimental_threads: [target], ...header };
  const view = renderSlot({ component: Host }, props, {
    context: { threadId: target.id },
    openUrl: () => true,
    sdk: { threads: { timeline: readTimeline } },
    ...options,
  });
  return {
    ...view,
    update: (next: Partial<HeaderProps> = {}) => {
      props = { ...props, ...next };
      view.lifecycle.rerender(<Host {...props} />);
    },
  };
}

function stubRect(element: Element, x: number, y: number, width: number, height: number) {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(new DOMRect(x, y, width, height));
}

function setHeaderGeometry(button: HTMLElement) {
  stubRect(button.closest("header")!, 0, 0, 1_024, 46);
  stubRect(button, 854, 6, 72, 28);
  button.focus();
}

describe("PR Link header action", () => {
  it("registers only supported slots and uses host navigation for a single PR", async () => {
    expect(registered.threadHeaderActions).toEqual([]);
    expect(registered.threadActions).toEqual([expect.objectContaining({
      id: "pr-link", title: "Mentioned pull requests", icon: "GitPullRequest", group: "pr-link", placement: "header",
    })]);
    expect(registered.appOverlays).toEqual([expect.objectContaining({ id: "pr-link-menu" })]);

    const fetchTimeline = vi.fn(async () => timeline(github));
    const view = mount(fetchTimeline);
    expect(screen.queryByRole("button", { name: /PR #/ })).toBeNull();
    const button = await screen.findByRole("button", { name: "PR #42" });
    expect(button.title).toBe("acme/widgets#42 · GitHub");
    expect(fetchTimeline).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      threadId: target.id, includeNestedRows: "true", segmentLimit: "100", signal: expect.any(AbortSignal),
    }));
    fireEvent.click(button);
    expect(view.inspection.navigateCalls).toEqual([{ method: "openUrl", url: github }]);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("shows the whole PR list in order, supports keyboard navigation, and opens the chosen URL", async () => {
    const view = mount(async () => timeline(third, github, delta));
    const button = await screen.findByRole("button", { name: "PRs (3)" });
    expect(button.title).toBe("Most recent: shop/world#2500000");
    setHeaderGeometry(button);
    fireEvent.click(button);
    const menu = screen.getByRole("menu", { name: "Mentioned pull requests" });
    expect(menu.parentElement?.dataset.anchored).toBe("true");
    expect(menu.style.top).toBe("59px");
    const items = screen.getAllByRole("menuitem");
    expect(items.map((item) => [item.textContent, item.getAttribute("href")])).toEqual([
      ["shop/world#2500000Delta", delta],
      ["acme/widgets#42GitHub", github],
      ["acme/tools#7GitHub", third],
    ]);

    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1], { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(items[2], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: "End" });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(items[2], { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);
    fireEvent.click(screen.getAllByRole("menuitem")[1]);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(view.inspection.navigateCalls).toEqual([{ method: "openUrl", url: github }]);
  });

  it("toggles on the trigger and dismisses on outside pointerdown, resize, and thread change", async () => {
    const pane = { paneId: "pane-a", isFocused: true, threadId: target.id, rect: { x: 0, y: 0, width: 1, height: 1 } };
    const view = mount(async () => timeline(github, delta), { sidebarSplitLayout: { panes: [pane] } });
    const button = await screen.findByRole("button", { name: "PRs (2)" });
    setHeaderGeometry(button);

    fireEvent.click(button);
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.pointerDown(button);
    fireEvent.click(button);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(button);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Outside" }));
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(button);
    fireEvent(window, new Event("resize"));
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(button);
    pane.threadId = "thread-b";
    view.update({ threadIds: [target.id] });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("uses a centered overlay when the header can't anchor it", async () => {
    mount(async () => timeline(github, delta));
    fireEvent.click(await screen.findByRole("button", { name: "PRs (2)" }));
    const menu = screen.getByRole("menu");
    expect(menu.parentElement?.dataset.anchored).toBe("false");
    expect(menu.style.top).toBe("");
    fireEvent.pointerDown(menu.parentElement!);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("refreshes on target status changes without an overlay and deduplicates unchanged targets", async () => {
    const read = vi.fn(async () => timeline(github));
    const view = mount(read, {}, { showOverlay: false });
    expect(await screen.findByRole("button", { name: "PR #42" })).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(1);

    await act(async () => {
      view.update({ experimental_threads: [{ ...target, status: "active" }] });
    });
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => {
      view.update({ experimental_threads: [{ ...target, status: "active", isUnread: true }] });
    });
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => {
      view.update({ experimental_threads: [target] });
    });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])("refreshes an idle thread from its individual state (archived: %s)", async (archived) => {
    const archivedAt = archived ? 1 : null;
    const thread = watchedThread(target.id, archivedAt);
    const state: ExperimentalThreadState = archived ? { status: "loading", thread: null } : { status: "ready", thread };
    const read = vi.fn(async () => timeline(github));
    const view = mount(read, {
      threads: { [target.id]: state },
    }, { experimental_threads: archived ? [] : [{ ...target, archivedAt }] });

    expect(await screen.findByRole("button", { name: "PR #42" })).toBeTruthy();
    if (archived) {
      // The SDK fixture retains this object across renders, like a lookup that finishes later.
      Object.assign(state, { status: "ready", thread });
      view.update();
    }
    expect(read).toHaveBeenCalledTimes(1);
    thread.updatedAt++;
    read.mockResolvedValue(timeline(github, delta));
    view.update();
    expect(await screen.findByRole("button", { name: "PRs (2)" })).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
    view.update();
    thread.title = "Unrelated metadata change";
    view.update();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("aborts the old timeline when the SDK changes", async () => {
    let oldSignal: AbortSignal | undefined;
    let resolveOld!: (response: Timeline) => void;
    const view = mount(({ signal }) => new Promise<Timeline>((resolve) => {
      oldSignal = signal;
      resolveOld = resolve;
    }));
    expect(oldSignal?.aborted).toBe(false);

    const sdkHook = vi.mocked(useSdk);
    const original = sdkHook.mock.results.at(-1)?.value as PluginBrowserBbSdk;
    const newRead = vi.fn(async () => timeline(github));
    sdkHook.mockReturnValue({ ...original, threads: { ...original.threads, timeline: newRead } });
    view.update();
    expect(oldSignal?.aborted).toBe(true);
    expect(await screen.findByRole("button", { name: "PR #42" })).toBeTruthy();

    await act(async () => { resolveOld(timeline(delta)); });
    expect(screen.getByRole("button", { name: "PR #42" })).toBeTruthy();
    expect(newRead).toHaveBeenCalledTimes(1);
  });

  it("deduplicates both sources, preserves Delta routing, and ignores aborted results", async () => {
    const first = watchedThread(target.id);
    const second = watchedThread("thread-b");
    const threadIds = [first.id, second.id];
    const pending: { input: TimelineInput; resolve: (result: Timeline) => void }[] = [];
    const read = vi.fn((input: TimelineInput) => new Promise<Timeline>((resolve) => { pending.push({ input, resolve }); }));
    const view = mount(read, {
      threads: { [first.id]: { status: "ready", thread: first }, [second.id]: { status: "ready", thread: second } },
    }, { threadIds });
    expect(pending.map(({ input }) => input.threadId)).toEqual(threadIds);
    const resolve = (request: number, ...texts: string[]) => act(async () => { pending[request].resolve(timeline(...texts)); });
    const explicitDelta = "https://delta.shopify.io/acme/widgets/pull/42";
    await resolve(0, explicitDelta);
    expect(screen.getByRole("button", { name: "PR #42" }).title).toBe("acme/widgets#42 · Delta");

    first.updatedAt++;
    view.update();
    expect(read).toHaveBeenCalledTimes(3);
    expect(pending[1].input.signal?.aborted).toBe(false);

    first.status = "active";
    view.update({ experimental_threads: [{ ...target, status: "active" }] });
    expect(read).toHaveBeenCalledTimes(4);
    expect(pending[2].input.signal?.aborted).toBe(true);
    first.updatedAt++;
    view.update();
    expect(read).toHaveBeenCalledTimes(4);
    // A window of a longer thread adds to what earlier windows found: shorthand keeps the Delta routing.
    await act(async () => {
      pending[3].resolve({ ...timeline("acme/widgets#42"), timelinePage: { olderCursor: { anchorId: "anchor", anchorSeq: 9 } } } as Timeline);
    });
    await resolve(2, third);
    fireEvent.click(screen.getByRole("button", { name: "PR #42" }));
    expect(view.inspection.navigateCalls).toEqual([{ method: "openUrl", url: explicitDelta }]);

    view.update({ threadIds: [first.id] });
    expect(pending[1].input.signal?.aborted).toBe(true);
    view.update({ threadIds });
    expect(read).toHaveBeenCalledTimes(5);
    expect(pending[4].input.threadId).toBe(second.id);
    view.lifecycle.unmount();
    expect(pending[4].input.signal?.aborted).toBe(true);
    await resolve(4, third);
  });
});

const css = readFileSync("app.css", "utf8");
const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.[\]="]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";

describe("PR Link menu", () => {
  async function openMenu(options: RenderSlotOptions = {}, header: Partial<HeaderProps> = {}, read = vi.fn(async () => timeline(third, github, delta))) {
    const view = mount(read, options, header);
    const button = await screen.findByRole("button", { name: "PRs (3)" });
    setHeaderGeometry(button);
    fireEvent.click(button);
    return { view, button, read, menu: screen.getByRole("menu"), items: screen.getAllByRole("menuitem") };
  }

  it("anchors in the thread's own pane, not in another focused pane or the side panel", async () => {
    const panes = [
      { paneId: "pane-a", isFocused: false, threadId: target.id, rect: { x: 0, y: 0, width: 1, height: 1 } },
      { paneId: "other-pane", isFocused: true, threadId: "thread-b", rect: { x: 0, y: 0, width: 1, height: 1 } },
    ];
    mount(async () => timeline(github, delta), { sidebarSplitLayout: { panes } }, { paneId: "pane-a" });
    const button = (await screen.findAllByRole("button", { name: "PRs (2)" })).find((element) => !("decoy" in element.dataset))!;
    stubRect(button.closest("header")!, 0, 0, 500, 46);
    stubRect(button, 400, 6, 72, 28);
    const decoy = document.querySelector<HTMLElement>("[data-decoy]")!;
    stubRect(decoy.closest("header")!, 500, 0, 524, 46);
    stubRect(decoy, 900, 6, 72, 28);

    fireEvent.click(button);
    expect(screen.getByRole("menu").style.left).toBe("172px");
  });

  it("hangs from the popup trigger of a split button and closes on a press of either half", async () => {
    mount(async () => timeline(third, github, delta), {}, { secondary: true });
    const button = await screen.findByRole("button", { name: "PRs (3)" });
    const commit = screen.getByRole("button", { name: "Commit" });
    const chevron = screen.getByRole("button", { name: "More actions" });
    stubRect(commit.closest("header")!, 0, 0, 1_024, 46);
    stubRect(chevron, 980, 8, 20, 28);
    fireEvent.click(button);
    const menu = screen.getByRole("menu");
    expect(menu.parentElement?.dataset.anchored).toBe("true");
    expect(menu.style.left).toBe("700px");
    expect(menu.style.getPropertyValue("--pr-link-caret-left")).toBe("286px");

    fireEvent.pointerDown(commit);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(button);
    fireEvent.pointerDown(chevron);
    expect(screen.queryByRole("menu")).toBeNull();

    // BB's popup gives focus back to its trigger as it closes. That must not dismiss the menu.
    fireEvent.click(button);
    act(() => { chevron.focus(); });
    expect(document.activeElement).toBe(screen.getAllByRole("menuitem")[0]);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(chevron);
  });

  it("stays below the host's dialogs and command palette", () => {
    expect(rule(".pr-link-overlay")).toContain("z-index: 50;");
    expect(css).not.toContain("z-index: 60");
  });

  it("gives way when focus moves to another control or the window loses focus", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
    const { button, items } = await openMenu();
    // Focus is in the menu in the same task as the click, before a frame runs.
    expect(frames).toHaveLength(1);
    expect(document.activeElement).toBe(items[0]);

    const outside = screen.getByRole("button", { name: "Outside" });
    act(() => { outside.focus(); });
    expect(screen.queryByRole("menu")).toBeNull();
    act(() => { frames[0]!(0); });
    expect(document.activeElement).toBe(outside);

    fireEvent.click(button);
    fireEvent(window, new Event("blur"));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("takes focus back in the next frame only from the page itself", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
    const { items } = await openMenu();
    act(() => { items[0].blur(); });
    expect(document.activeElement).toBe(document.body);
    act(() => { frames[0]!(0); });
    expect(document.activeElement).toBe(items[0]);
  });

  it("leaves app shortcuts and keys typed elsewhere alone", async () => {
    const { items, button } = await openMenu();
    for (const modifier of ["metaKey", "ctrlKey", "altKey"] as const) {
      for (const key of ["ArrowDown", "k", "Escape", " "]) {
        expect(fireEvent.keyDown(items[0], { key, [modifier]: true })).toBe(true);
      }
    }
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(document.activeElement).toBe(items[0]);

    // The direct trigger keeps the menu open when it has focus, and its keys are its own.
    act(() => { button.focus(); });
    expect(document.activeElement).toBe(button);
    expect(fireEvent.keyDown(button, { key: "ArrowDown" })).toBe(true);
    expect(document.activeElement).toBe(button);
    vi.spyOn(document, "activeElement", "get").mockReturnValue(screen.getByRole("button", { name: "Outside" }));
    expect(fireEvent.keyDown(document.body, { key: "ArrowDown" })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("activates the focused item with Space", async () => {
    const { view, items } = await openMenu();
    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(fireEvent.keyDown(items[1], { key: " " })).toBe(false);
    expect(view.inspection.navigateCalls).toEqual([{ method: "openUrl", url: github }]);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("follows the anchor when the layout moves it, and closes when the anchor goes away", async () => {
    const observers: { callback: () => void; targets: Element[]; disconnected: boolean }[] = [];
    vi.stubGlobal("ResizeObserver", class {
      private readonly record: (typeof observers)[number];
      constructor(callback: () => void) {
        this.record = { callback, targets: [], disconnected: false };
        observers.push(this.record);
      }
      observe(element: Element) { this.record.targets.push(element); }
      disconnect() { this.record.disconnected = true; }
    });
    const viewport = new EventTarget();
    vi.stubGlobal("visualViewport", viewport);
    const { button, menu, items } = await openMenu();
    expect(observers).toHaveLength(1);
    expect(observers[0]!.targets).toEqual([button, button.closest("header")]);
    expect(menu.style.left).toBe("626px");
    fireEvent.keyDown(items[0], { key: "ArrowDown" });

    // The side panel opens: the button moves left with no window resize.
    stubRect(button, 554, 6, 72, 28);
    act(() => { observers[0]!.callback(); });
    expect(menu.style.left).toBe("326px");
    expect(menu.style.getPropertyValue("--pr-link-caret-left")).toBe("264px");
    // The menu was not rebuilt: same observer, and focus stays where the user put it.
    expect(observers).toHaveLength(1);
    expect(document.activeElement).toBe(items[1]);

    stubRect(button, 654, 6, 72, 28);
    act(() => { viewport.dispatchEvent(new Event("resize")); });
    expect(menu.style.left).toBe("426px");

    stubRect(button, 754, 6, 72, 28);
    fireEvent.scroll(menu.querySelector(".pr-link-menu-items")!);
    expect(menu.style.left).toBe("426px");
    fireEvent.scroll(document.body);
    expect(menu.style.left).toBe("526px");

    // Too little room below the header: no place to hang the menu.
    stubRect(button, 754, 740, 72, 28);
    act(() => { observers[0]!.callback(); });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(observers[0]!.disconnected).toBe(true);

    stubRect(button, 754, 6, 72, 28);
    fireEvent.click(button);
    expect(observers).toHaveLength(2);
    vi.spyOn(button, "isConnected", "get").mockReturnValue(false);
    fireEvent.scroll(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes when the header replaces the anchor with no change of size", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
    const { button } = await openMenu();
    expect(frames).toHaveLength(1);

    // Commit appears: a split button takes the action's place, and the header keeps its size.
    const split = document.createElement("span");
    split.innerHTML = '<button>Commit</button><button aria-haspopup="menu" aria-label="More actions"></button>';
    await act(async () => {
      button.replaceWith(split);
      await Promise.resolve();
    });
    expect(button.isConnected).toBe(false);
    // Many mutations, one frame.
    expect(frames).toHaveLength(2);
    expect(screen.getByRole("menu")).toBeTruthy();
    act(() => { frames[1]!(0); });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("follows the anchor when header siblings move it, once a frame, and drops a pending frame on close", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
    const cancel = vi.spyOn(window, "cancelAnimationFrame");
    const { button, menu } = await openMenu();
    const header = button.closest("header")!;
    expect(menu.style.left).toBe("626px");

    // A sibling arrives and its label changes: the button shifts left.
    const sibling = document.createElement("button");
    sibling.textContent = "Commit";
    stubRect(button, 754, 6, 72, 28);
    await act(async () => {
      header.append(sibling);
      sibling.setAttribute("data-state", "open");
      sibling.firstChild!.nodeValue = "Commit (2)";
      await Promise.resolve();
    });
    expect(frames).toHaveLength(2);
    expect(menu.style.left).toBe("626px");
    act(() => { frames[1]!(0); });
    expect(menu.style.left).toBe("526px");

    // A transition that ends with the button somewhere else.
    stubRect(button, 654, 6, 72, 28);
    fireEvent(header, new Event("transitionend", { bubbles: true }));
    fireEvent(header, new Event("transitionend", { bubbles: true }));
    expect(frames).toHaveLength(3);
    act(() => { frames[2]!(0); });
    expect(menu.style.left).toBe("426px");

    // Closed with a frame pending: the frame is cancelled and the header is no longer observed.
    fireEvent(header, new Event("transitionend", { bubbles: true }));
    expect(frames).toHaveLength(4);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(cancel).toHaveBeenCalledWith(4);
    sibling.remove();
    fireEvent(header, new Event("transitionend", { bubbles: true }));
    await act(async () => { await Promise.resolve(); });
    expect(frames).toHaveLength(4);
  });

  it("uses the new anchor's place, not a moved one, when the menu opens again", async () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { observers.push(callback); }
      observe() {}
      disconnect() {}
    });
    const { button, menu } = await openMenu();
    stubRect(button, 554, 6, 72, 28);
    act(() => { observers[0]!(); });
    expect(menu.style.left).toBe("326px");

    // Close, then open with the button somewhere else: nothing of the closed menu's moved place is left.
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    stubRect(button, 754, 6, 72, 28);
    fireEvent.click(button);
    expect(screen.getByRole("menu").style.left).toBe("526px");
    fireEvent.click(button);
    stubRect(button, 854, 6, 72, 28);
    fireEvent.click(button);
    expect(screen.getByRole("menu").style.left).toBe("626px");
  });

  it("leaves focus on the header button when a press on it closes the menu", async () => {
    const { button, items } = await openMenu();
    expect(document.activeElement).toBe(items[0]);

    // A real press: pointerdown, mousedown (which moves focus to the button), click.
    fireEvent.pointerDown(button);
    act(() => { button.focus(); });
    expect(document.activeElement).toBe(button);
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.click(button);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);

    // Activated from the keyboard, focus is on a menu item, which goes away with the menu.
    fireEvent.click(button);
    expect(document.activeElement).toBe(screen.getAllByRole("menuitem")[0]);
    fireEvent.click(button);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("opens a row through the host's opener, once, and leaves modified clicks to the link", async () => {
    const { view, button, items } = await openMenu();
    fireEvent.click(items[1]);
    expect(view.inspection.navigateCalls).toEqual([{ method: "openUrl", url: github }]);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);

    // A modified click is the browser's: no opener call, and the menu still closes.
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      fireEvent.click(button);
      expect(fireEvent.click(screen.getAllByRole("menuitem")[0], modifier)).toBe(true);
      expect(screen.queryByRole("menu")).toBeNull();
    }
    expect(view.inspection.navigateCalls).toHaveLength(1);
  });

  it("leaves the link to its own handling when the host's opener declines it", async () => {
    const { view, items } = await openMenu({ openUrl: () => false });
    // Not prevented: the menu asked the opener, then the link went on to its own handling, which asks again here.
    expect(fireEvent.click(items[0])).toBe(true);
    expect(view.inspection.navigateCalls).toEqual([{ method: "openUrl", url: delta }, { method: "openUrl", url: delta }]);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("renders in the body, after the host's drawer and popups at the same level", async () => {
    const drawer = document.createElement("div");
    drawer.className = "fixed inset-0 z-50";
    document.body.append(drawer);
    try {
      const { menu } = await openMenu();
      const overlay = menu.parentElement!;
      expect(overlay.className).toBe("pr-link-overlay");
      expect(overlay.parentElement).toBe(document.body);
      expect(document.body.lastElementChild).toBe(overlay);
      expect(drawer.compareDocumentPosition(overlay) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(document.querySelector(".pr-link-overlay")).toBeNull();
    } finally { drawer.remove(); }
  });

  it("uses the centered overlay at the host's compact width", async () => {
    vi.stubGlobal("innerWidth", 767);
    mount(async () => timeline(github, delta));
    const button = await screen.findByRole("button", { name: "PRs (2)" });
    setHeaderGeometry(button);
    fireEvent.click(button);
    expect(screen.getByRole("menu").parentElement?.dataset.anchored).toBe("false");
  });

  it("keeps the PR number whole and shortens only the repo name", async () => {
    const urls = [1, 2, 3].map((number) => `https://github.com/steveafrost/bb-plugin-pr-link/pull/${number}`);
    const { items } = await openMenu({}, {}, vi.fn(async () => timeline(...urls)));
    expect(items.map((item) => [
      item.title,
      item.textContent,
      item.querySelector(".pr-link-item-label > .pr-link-item-repo")?.textContent,
      item.querySelector(".pr-link-item-label > .pr-link-item-number")?.textContent,
    ])).toEqual([3, 2, 1].map((number) => [
      `steveafrost/bb-plugin-pr-link#${number}`, `steveafrost/bb-plugin-pr-link#${number}GitHub`, "steveafrost/bb-plugin-pr-link", `#${number}`,
    ]));
    expect(rule(".pr-link-item-label")).toBe(" display: flex; flex: 1; min-width: 0; align-items: baseline; ");
    expect(rule(".pr-link-item-repo")).toBe(" min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; ");
    expect(rule(".pr-link-item-number")).toBe(" flex: none; white-space: nowrap; ");
  });

  it("shows the thread's PRs as they change, and closes when its PRs go away", async () => {
    const fourth = "https://github.com/acme/docs/pull/9";
    const { view, read, items } = await openMenu();
    read.mockResolvedValue(timeline(third, github, delta, fourth));
    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "active" }] }); });

    expect(screen.getByRole("button", { name: "PRs (4)" })).toBeTruthy();
    const live = screen.getAllByRole("menuitem");
    expect(live.map((item) => item.getAttribute("href"))).toEqual([fourth, delta, github, third]);
    // Keys use the rows on screen, not the rows the menu opened with.
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: "Home" });
    expect(document.activeElement).toBe(live[0]);
    fireEvent.keyDown(live[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(live[3]);

    // A new SDK starts a new store, which has no PRs for the thread yet.
    const sdkHook = vi.mocked(useSdk);
    const original = sdkHook.mock.results.at(-1)?.value as PluginBrowserBbSdk;
    sdkHook.mockReturnValue({ ...original, threads: { ...original.threads, timeline: () => new Promise<Timeline>(() => {}) } });
    view.update();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("lists a PR linked on both hosts as two rows", async () => {
    const onGitHub = "https://github.com/shopify-playground/bb-marketplace/pull/139";
    const onDelta = "https://delta.shopify.io/shopify-playground/bb-marketplace/pull/139";
    const errors = vi.spyOn(console, "error");
    mount(async () => timeline(onGitHub, onDelta));
    fireEvent.click(await screen.findByRole("button", { name: "PRs (2)" }));
    expect(screen.getAllByRole("menuitem").map((item) => [item.textContent, item.getAttribute("href")])).toEqual([
      ["shopify-playground/bb-marketplace#139Delta", onDelta],
      ["shopify-playground/bb-marketplace#139GitHub", onGitHub],
    ]);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("PR Link timeline reads", () => {
  const page = (cursor: number | null, ...texts: string[]) => ({
    ...timeline(...texts),
    timelinePage: { olderCursor: cursor === null ? null : { anchorId: `anchor-${cursor}`, anchorSeq: cursor } },
  }) as Timeline;
  const pr = (number: number) => `https://github.com/acme/app/pull/${number}`;
  const flush = () => act(async () => { await Promise.resolve(); });

  it("defers content and pages back through older turns on the first read only", async () => {
    const read = vi.fn(async ({ beforeAnchorSeq }: TimelineInput) => {
      if (beforeAnchorSeq === undefined) return page(300, pr(5), "https://delta.shopify.io/acme/app/pull/1");
      if (beforeAnchorSeq === "300") return page(200, "acme/app#1", pr(3));
      return page(null, pr(2), pr(3));
    });
    const view = mount(read);
    const button = await screen.findByRole("button", { name: "PRs (4)" });
    const latest = { threadId: target.id, includeNestedRows: "true", segmentLimit: "100", deferContent: "true", signal: expect.any(AbortSignal) };
    expect(read.mock.calls.map(([input]) => input)).toEqual([
      latest,
      { ...latest, beforeAnchorSeq: "300", beforeAnchorId: "anchor-300" },
      { ...latest, beforeAnchorSeq: "200", beforeAnchorId: "anchor-200" },
    ]);
    // Newest mention first across pages, and the Delta link in the newest page outranks older shorthand.
    fireEvent.click(button);
    expect(screen.getAllByRole("menuitem").map((item) => item.getAttribute("href"))).toEqual([
      "https://delta.shopify.io/acme/app/pull/1", pr(5), pr(3), pr(2),
    ]);

    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "active" }] }); });
    expect(read).toHaveBeenCalledTimes(4);
    expect(read.mock.calls[3]![0]).toEqual(latest);
  });

  it("reads five pages at most and stops when the thread goes away", async () => {
    let seq = 1_000;
    const read = vi.fn(async (_input: TimelineInput) => page(--seq, pr(seq)));
    const view = mount(read);
    expect(await screen.findByRole("button", { name: "PRs (5)" })).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(5);

    view.update({ threadIds: [], experimental_threads: [] });
    read.mockClear();
    const pending: ((result: Timeline) => void)[] = [];
    read.mockImplementation(() => new Promise<Timeline>((resolve) => { pending.push(resolve); }));
    view.update({ threadIds: [target.id], experimental_threads: [target] });
    expect(read).toHaveBeenCalledTimes(1);
    view.update({ threadIds: [], experimental_threads: [] });
    await act(async () => { pending[0]!(page(1, pr(1))); });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("retries a failed read twice with backoff, then reads again on the next change", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async (_input: TimelineInput): Promise<Timeline> => { throw new Error("offline"); });
    const view = mount(read, {}, { showOverlay: false });
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_999); });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
    expect(read).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(read).toHaveBeenCalledTimes(3);

    // It never loaded, so the same target is reason enough to read again.
    read.mockResolvedValue(timeline(github));
    await act(async () => { view.update({ experimental_threads: [{ ...target }] }); });
    expect(read).toHaveBeenCalledTimes(4);
    expect(screen.getByRole("button", { name: "PR #42" })).toBeTruthy();
    await act(async () => { view.update({ experimental_threads: [{ ...target }] }); });
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("recovers on a retry, and a failed refresh does not use up its trigger", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async (_input: TimelineInput) => timeline(github));
    const view = mount(read, {}, { showOverlay: false });
    await flush();
    expect(screen.getByRole("button", { name: "PR #42" })).toBeTruthy();

    read.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(timeline(github, delta));
    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "active" }] }); });
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "PR #42" })).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(read).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("button", { name: "PRs (2)" })).toBeTruthy();
    // The retry stands for the change that failed: the same status is not a new one.
    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "active" }] }); });
    expect(read).toHaveBeenCalledTimes(3);

    // With the retries spent, the status that failed still counts as a change the next time it is seen.
    read.mockRejectedValue(new Error("offline"));
    await act(async () => { view.update({ experimental_threads: [target] }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(read).toHaveBeenCalledTimes(6);
    read.mockResolvedValue(timeline(github, delta, third));
    await act(async () => { view.update({ experimental_threads: [{ ...target }] }); });
    expect(read).toHaveBeenCalledTimes(7);
    expect(screen.getByRole("button", { name: "PRs (3)" })).toBeTruthy();
  });

  it("drops a pending retry when a newer read starts", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async (_input: TimelineInput) => timeline(github));
    const view = mount(read, {}, { showOverlay: false });
    await flush();
    read.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "active" }] }); });
    expect(read).toHaveBeenCalledTimes(2);
    await view.behavior.setRealtimeConnectionState("reconnecting");
    await view.behavior.setRealtimeConnectionState("connected");
    expect(read).toHaveBeenCalledTimes(3);
    // Past both retry delays, and short of the next read of a running thread.
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("drops a pending retry when the thread leaves or the plugin unmounts", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async (_input: TimelineInput): Promise<Timeline> => { throw new Error("offline"); });
    const view = mount(read, {}, { showOverlay: false });
    await flush();
    view.update({ threadIds: [], experimental_threads: [] });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(read).toHaveBeenCalledTimes(1);

    view.update({ threadIds: [target.id], experimental_threads: [target] });
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
    view.lifecycle.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("reads shown threads again when the connection comes back", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async (_input: TimelineInput): Promise<Timeline> => { throw new Error("offline"); });
    const view = mount(read, {}, { showOverlay: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(read).toHaveBeenCalledTimes(3);

    await view.behavior.setRealtimeConnectionState("reconnecting");
    expect(read).toHaveBeenCalledTimes(3);
    read.mockRejectedValueOnce(new Error("still offline")).mockResolvedValue(timeline(github));
    await view.behavior.setRealtimeConnectionState("connected");
    expect(read).toHaveBeenCalledTimes(4);
    // The retry count started over.
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(read).toHaveBeenCalledTimes(5);
    expect(screen.getByRole("button", { name: "PR #42" })).toBeTruthy();
  });

  it("does not broadcast an unchanged or empty result", async () => {
    const read = vi.fn(async () => timeline("no pull requests here"));
    const view = mount(read, {}, { showOverlay: false });
    await flush();
    expect(dataSnapshots.at(-1)?.size).toBe(0);
    expect(new Set(dataSnapshots).size).toBe(1);

    read.mockResolvedValue(timeline(github));
    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "active" }] }); });
    const loaded = dataSnapshots.at(-1)!;
    expect(loaded.get(target.id)).toHaveLength(1);
    await act(async () => { view.update({ experimental_threads: [target] }); });
    expect(read).toHaveBeenCalledTimes(3);
    expect(dataSnapshots.at(-1)).toBe(loaded);
  });

  it("keeps the PRs of at most 64 threads that are no longer shown", async () => {
    const ids = Array.from({ length: 70 }, (_, index) => `thread-${index}`);
    const read = vi.fn(async ({ threadId }: TimelineInput) => (threadId === "thread-3" ? timeline("nothing") : timeline(github)));
    const view = mount(read, {}, { threadIds: ids, experimental_threads: [], showOverlay: false });
    await flush();
    expect(dataSnapshots.at(-1)?.size).toBe(69);

    // thread-0 was shown most recently, so it outlives threads that left earlier.
    await act(async () => { view.update({ threadIds: ["thread-0", target.id] }); });
    await act(async () => { view.update({ threadIds: [target.id] }); });
    const kept = [...dataSnapshots.at(-1)!.keys()];
    expect(kept).toHaveLength(65);
    expect(kept).toContain(target.id);
    expect(kept).toContain("thread-0");
    expect(kept).not.toContain("thread-1");
    expect(kept).toContain("thread-69");
  });

  it("reads again when an archived thread updated after its first read started", async () => {
    const thread = watchedThread(target.id, 1);
    const state: ExperimentalThreadState = { status: "loading", thread: null };
    const read = vi.fn(async () => timeline(github));
    const view = mount(read, { threads: { [target.id]: state } }, { experimental_threads: [] });
    expect(await screen.findByRole("button", { name: "PR #42" })).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(1);

    // A turn ended between the read and the lookup: the read can have missed it.
    thread.updatedAt = Date.now() + 60_000;
    Object.assign(state, { status: "ready", thread });
    read.mockResolvedValue(timeline(github, delta));
    view.update();
    expect(await screen.findByRole("button", { name: "PRs (2)" })).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
    view.update();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("reads again when a listed thread updated between its first read and its watcher", async () => {
    const thread = watchedThread(target.id);
    const state: ExperimentalThreadState = { status: "loading", thread: null };
    const read = vi.fn(async () => timeline(github));
    // The target gives the trigger a status and no timestamp before the watcher resolves.
    const view = mount(read, { threads: { [target.id]: state } }, { experimental_threads: [target] });
    expect(await screen.findByRole("button", { name: "PR #42" })).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(1);

    thread.updatedAt = Date.now() + 60_000;
    Object.assign(state, { status: "ready", thread });
    read.mockResolvedValue(timeline(github, delta));
    view.update();
    expect(await screen.findByRole("button", { name: "PRs (2)" })).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
    view.update();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("does not read twice when the watcher reports a thread that was idle before the read", async () => {
    const thread = { ...watchedThread(target.id), updatedAt: Date.now() - 60_000 } as ExperimentalThread;
    const state: ExperimentalThreadState = { status: "loading", thread: null };
    const read = vi.fn(async () => timeline(github));
    const view = mount(read, { threads: { [target.id]: state } }, { experimental_threads: [target] });
    expect(await screen.findByRole("button", { name: "PR #42" })).toBeTruthy();
    Object.assign(state, { status: "ready", thread });
    view.update();
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("drops a mention that was edited or deleted once one page holds the whole thread", async () => {
    const read = vi.fn(async () => page(null, github, third));
    const view = mount(read);
    const button = await screen.findByRole("button", { name: "PRs (2)" });
    fireEvent.click(button);
    expect(screen.getByRole("menu")).toBeTruthy();

    read.mockResolvedValue(page(null, delta));
    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "active" }] }); });
    expect(screen.getByRole("button", { name: "PR #2500000" })).toBeTruthy();
    expect(dataSnapshots.at(-1)?.get(target.id)).toHaveLength(1);

    // The same PRs again: no new snapshot.
    const single = dataSnapshots.at(-1);
    await act(async () => { view.update({ experimental_threads: [target] }); });
    expect(dataSnapshots.at(-1)).toBe(single);

    // Every mention is gone: so are the button, the menu and the thread's entry.
    fireEvent.click(screen.getByRole("button", { name: "PR #2500000" }));
    read.mockResolvedValue(page(null, "no links left"));
    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "active" }] }); });
    expect(screen.queryByRole("button", { name: /PR/ })).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(dataSnapshots.at(-1)?.has(target.id)).toBe(false);
  });

  it("keeps earlier PRs when the latest page is only a window of the thread", async () => {
    let older = true;
    const read = vi.fn(async ({ beforeAnchorSeq }: TimelineInput) => {
      if (beforeAnchorSeq !== undefined) return page(null, pr(1));
      return older ? page(300, pr(2)) : page(300, pr(3));
    });
    const view = mount(read, {}, { showOverlay: false });
    expect(await screen.findByRole("button", { name: "PRs (2)" })).toBeTruthy();
    older = false;
    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "active" }] }); });
    expect(read).toHaveBeenCalledTimes(3);
    expect(dataSnapshots.at(-1)?.get(target.id)?.map(({ number }) => number)).toEqual([3, 2, 1]);
  });

  it("shows the latest page's PRs before the older pages arrive, and keeps them when an older page fails", async () => {
    vi.useFakeTimers();
    const olderPages: { resolve: (result: Timeline) => void; reject: (error: Error) => void }[] = [];
    const read = vi.fn(({ beforeAnchorSeq }: TimelineInput) => {
      if (beforeAnchorSeq === undefined) return Promise.resolve(page(300, pr(5)));
      return new Promise<Timeline>((resolve, reject) => { olderPages.push({ resolve, reject }); });
    });
    mount(read, {}, { showOverlay: false });
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "PR #5" })).toBeTruthy();

    await act(async () => { olderPages[0]!.reject(new Error("offline")); });
    expect(screen.getByRole("button", { name: "PR #5" })).toBeTruthy();
    // The retry reads the latest page again, then finishes the older pages.
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(read).toHaveBeenCalledTimes(4);
    await act(async () => { olderPages[1]!.resolve(page(200, pr(4))); });
    expect(screen.getByRole("button", { name: "PRs (2)" })).toBeTruthy();
    await act(async () => { olderPages[2]!.resolve(page(null, pr(3))); });
    expect(screen.getByRole("button", { name: "PRs (3)" })).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(5);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("reads one page when a thread whose older pages were read is shown again", async () => {
    const read = vi.fn(async ({ beforeAnchorSeq }: TimelineInput) => (
      beforeAnchorSeq === undefined ? page(300, pr(5)) : page(null, pr(4))
    ));
    const view = mount(read, {}, { showOverlay: false });
    expect(await screen.findByRole("button", { name: "PRs (2)" })).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);

    for (let visit = 1; visit <= 2; visit++) {
      view.update({ threadIds: [], experimental_threads: [] });
      await act(async () => { view.update({ threadIds: [target.id], experimental_threads: [target] }); });
      expect(read).toHaveBeenCalledTimes(2 + visit);
      expect(read.mock.calls.at(-1)![0].beforeAnchorSeq).toBeUndefined();
      expect(screen.getByRole("button", { name: "PRs (2)" })).toBeTruthy();
    }
  });

  it("pages back again for a thread whose PRs were dropped while it was hidden", async () => {
    const read = vi.fn(async ({ beforeAnchorSeq }: TimelineInput) => (
      beforeAnchorSeq === undefined ? page(300, "nothing") : page(null, "nothing older")
    ));
    const view = mount(read, {}, { showOverlay: false });
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
    view.update({ threadIds: [], experimental_threads: [] });
    await act(async () => { view.update({ threadIds: [target.id], experimental_threads: [target] }); });
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("does not read again on the first connection", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const pending: ((result: Timeline) => void)[] = [];
    const read = vi.fn(({ signal }: TimelineInput) => new Promise<Timeline>((resolve) => {
      signals.push(signal);
      pending.push(resolve);
    }));
    const view = mount(read, { realtimeConnectionState: "connecting" }, { showOverlay: false });
    expect(read).toHaveBeenCalledTimes(1);
    await view.behavior.setRealtimeConnectionState("connected");
    expect(read).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);
    await act(async () => { pending[0]!(timeline(github)); });
    expect(screen.getByRole("button", { name: "PR #42" })).toBeTruthy();

    // A real return still reads again.
    await view.behavior.setRealtimeConnectionState("reconnecting");
    await view.behavior.setRealtimeConnectionState("connected");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keeps the backoff of a failed refresh when an unrelated update arrives", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async (_input: TimelineInput) => timeline(github));
    const view = mount(read, {}, { showOverlay: false });
    await flush();
    read.mockRejectedValue(new Error("500"));
    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "active" }] }); });
    expect(read).toHaveBeenCalledTimes(2);

    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "active", isUnread: true }] }); });
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_900); });
    expect(read).toHaveBeenCalledTimes(3);
    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "active" }] }); });
    expect(read).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
    expect(read).toHaveBeenCalledTimes(4);

    // Out of retries: the status that failed counts as a change again.
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(read).toHaveBeenCalledTimes(4);
    read.mockResolvedValue(timeline(github, delta));
    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "active", isUnread: false }] }); });
    expect(read).toHaveBeenCalledTimes(5);
    expect(screen.getByRole("button", { name: "PRs (2)" })).toBeTruthy();
  });

  it("reads a watched thread again after its retries ran out", async () => {
    vi.useFakeTimers();
    const thread = watchedThread(target.id);
    const read = vi.fn(async (_input: TimelineInput): Promise<Timeline> => { throw new Error("offline"); });
    const view = mount(read, { threads: { [target.id]: { status: "ready", thread } } });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(read).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole("button", { name: /PR/ })).toBeNull();

    // The watcher has nothing new to report. The next reconcile starts the read.
    read.mockResolvedValue(timeline(github));
    await act(async () => { view.update({ experimental_threads: [{ ...target }] }); });
    expect(read).toHaveBeenCalledTimes(4);
    expect(screen.getByRole("button", { name: "PR #42" })).toBeTruthy();
    await act(async () => { view.update({ experimental_threads: [{ ...target }] }); });
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("reads a shown thread every 30 seconds while its turn runs", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async (_input: TimelineInput) => timeline(github));
    const view = mount(read, {}, { experimental_threads: [{ ...target, status: "active" }], showOverlay: false });
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
    expect(read).toHaveBeenCalledTimes(1);
    // A PR opened in the middle of the turn shows up with no status change.
    read.mockResolvedValue(timeline(github, delta));
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]![0].beforeAnchorSeq).toBeUndefined();
    expect(screen.getByRole("button", { name: "PRs (2)" })).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(read).toHaveBeenCalledTimes(3);

    // Idle: the status change reads once, and the timer stops.
    await act(async () => { view.update({ experimental_threads: [target] }); });
    expect(read).toHaveBeenCalledTimes(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(read).toHaveBeenCalledTimes(4);

    // An error is a resting state too.
    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "error" }] }); });
    expect(read).toHaveBeenCalledTimes(5);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(read).toHaveBeenCalledTimes(5);

    // Hidden, then unmounted, with a timer pending.
    await act(async () => { view.update({ experimental_threads: [{ ...target, status: "starting" }] }); });
    expect(read).toHaveBeenCalledTimes(6);
    view.update({ threadIds: [], experimental_threads: [] });
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(read).toHaveBeenCalledTimes(6);
    await act(async () => { view.update({ threadIds: [target.id], experimental_threads: [{ ...target, status: "active" }] }); });
    expect(read).toHaveBeenCalledTimes(7);
    view.lifecycle.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(read).toHaveBeenCalledTimes(7);
  });

  it("does not poll an idle thread, and a watched thread polls by its own status", async () => {
    vi.useFakeTimers();
    const thread = { ...watchedThread(target.id), status: "active" } as ExperimentalThread;
    const read = vi.fn(async (_input: TimelineInput) => timeline(github));
    // The target is stale: the watcher knows the thread is running.
    const view = mount(read, { threads: { [target.id]: { status: "ready", thread } } });
    await flush();
    const first = read.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(read).toHaveBeenCalledTimes(first + 1);

    Object.assign(thread, { status: "idle", updatedAt: 2 });
    await act(async () => { view.update(); });
    expect(read).toHaveBeenCalledTimes(first + 2);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(read).toHaveBeenCalledTimes(first + 2);
  });

  it("routes bb-marketplace shorthand by when the message was sent", async () => {
    const rows = [
      { kind: "conversation", text: "shopify-playground/bb-marketplace#132", createdAt: Date.UTC(2026, 11, 6) },
      { kind: "turn", children: [{ kind: "conversation", text: "shopify-playground/bb-marketplace#139", createdAt: Date.UTC(2026, 11, 8) }] },
    ];
    mount(async () => ({ rows }) as unknown as Timeline);
    fireEvent.click(await screen.findByRole("button", { name: "PRs (2)" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.getAttribute("href"))).toEqual([
      "https://delta.shopify.io/shopify-playground/bb-marketplace/pull/139",
      "https://github.com/shopify-playground/bb-marketplace/pull/132",
    ]);
  });
});

describe("menu anchoring", () => {
  function fixture(html: string) {
    const root = document.createElement("div");
    root.innerHTML = html;
    document.body.append(root);
    return root;
  }

  it("anchors below the whole header and under the active sole button", () => {
    const root = fixture('<header><button>PRs (2)</button></header>');
    try {
      const button = root.querySelector("button")!;
      setHeaderGeometry(button);
      const anchor = findMenuAnchor(document, "PRs (2)");
      expect(anchor).toBe(button);
      expect(menuPlacement(anchor, 1024, 768)).toEqual({ top: 59, left: 626, width: 300, caretLeft: 264 });
    } finally { root.remove(); }
  });

  it("finds a matching header button or the split-button container in the focused pane", () => {
    const root = fixture(`
      <div data-split-pane-id="one"><header><span data-thread-header-responsive-action><button>PRs (2)</button></span></header></div>
      <div data-split-pane-id="two" data-focused="true"><header><span data-thread-header-responsive-action>
        <button>Commit</button><button aria-label="PRs (2)"></button>
      </span></header></div>`);
    try {
      root.querySelector("button")!.focus();
      const split = root.querySelector('[data-focused] span')!;
      const button = split.querySelector('[aria-label="PRs (2)"]')!;
      expect(findMenuAnchor(document, "PRs (2)")).toBe(button);
      button.remove();
      stubRect(split, 997, 8, 54, 28);
      expect(findMenuAnchor(document, "PRs (2)")).toBe(split);
      expect(menuPlacement(findMenuAnchor(document, "PRs (2)"), 1024, 768))
        .toEqual({ top: 49, left: 716, width: 300, caretLeft: 286 });
    } finally { root.remove(); }
  });

  it("skips a focused side panel, which is a split pane with no thread header", () => {
    const root = fixture(`
      <div data-split-pane-id="thread"><header><span data-thread-header-responsive-action><button>PRs (2)</button></span></header></div>
      <div data-split-pane-id="side" data-focused="true"><div>Files</div></div>`);
    try {
      const button = root.querySelector("button")!;
      expect(findMenuAnchor(document, "PRs (2)")).toBe(button);
      expect(findMenuAnchor(document, "PRs (2)", "side")).toBe(button);
      expect(findMenuAnchor(document, "PRs (2)", "thread")).toBe(button);
      expect(resolveMenuAnchor(document, "PRs (2)", null)).toEqual({ anchor: button, toggleTarget: button });
    } finally { root.remove(); }
  });

  it("skips a focused side panel whose tab has a header with buttons of its own", () => {
    const root = fixture(`
      <header><span data-thread-header-responsive-action><button>PRs (2)</button></span></header>
      <div data-split-pane-id="side" data-focused="true"><section><header><button>Filter</button></header></section></div>`);
    try {
      const button = root.querySelector("button")!;
      expect(resolveMenuAnchor(document, "PRs (2)", null)).toEqual({ anchor: button, toggleTarget: button });
      expect(resolveMenuAnchor(document, "PRs (2)", "side")).toEqual({ anchor: button, toggleTarget: button });
      stubRect(button.closest("header")!, 0, 0, 1_024, 46);
      stubRect(button, 854, 6, 72, 28);
      expect(menuPlacement(findMenuAnchor(document, "PRs (2)"), 1024, 768)).toEqual({ top: 59, left: 626, width: 300, caretLeft: 264 });
    } finally { root.remove(); }
  });

  it("skips an inert pane, named or focused", () => {
    const root = fixture(`
      <div data-split-pane-id="a" data-focused="true" inert><header><span data-thread-header-responsive-action><button>PRs (2)</button></span></header></div>
      <div data-split-pane-id="b"><header><span data-thread-header-responsive-action><button>PRs (2)</button></span></header></div>
      <div data-split-pane-id="c" data-focused="true"><header><span data-thread-header-responsive-action><button>PRs (2)</button></span></header></div>`);
    try {
      const [, second, third] = Array.from(root.querySelectorAll("button"));
      expect(findMenuAnchor(document, "PRs (2)", "a")).toBe(third);
      expect(findMenuAnchor(document, "PRs (2)")).toBe(third);
      expect(findMenuAnchor(document, "PRs (2)", "b")).toBe(second);
    } finally { root.remove(); }
  });

  it("uses the named pane over the focused one, unless it is hidden or has no header", () => {
    const root = fixture(`
      <div data-split-pane-id='a"]'><header><span data-thread-header-responsive-action><button>PRs (2)</button></span></header></div>
      <div data-split-pane-id="b" data-focused="true"><header><span data-thread-header-responsive-action><button>PRs (2)</button></span></header></div>
      <div data-split-pane-id="c" aria-hidden="true"><header><span data-thread-header-responsive-action><button>PRs (2)</button></span></header></div>`);
    try {
      const [first, second] = Array.from(root.querySelectorAll("button"));
      expect(findMenuAnchor(document, "PRs (2)", 'a"]')).toBe(first);
      expect(findMenuAnchor(document, "PRs (2)", "b")).toBe(second);
      expect(findMenuAnchor(document, "PRs (2)", "c")).toBe(second);
      expect(findMenuAnchor(document, "PRs (2)", "missing")).toBe(second);
      expect(findMenuAnchor(document, "PRs (2)")).toBe(second);
    } finally { root.remove(); }
  });

  it("does not anchor to a focused header button that is not the action", () => {
    const root = fixture(`<header><span data-thread-header-responsive-action>
      <button>Open</button><button>PRs (2)</button>
    </span><button aria-label="Thread actions"></button></header>`);
    try {
      const [open, action, threadActions] = Array.from(root.querySelectorAll("button"));
      for (const focused of [open!, threadActions!]) {
        focused.focus();
        expect(resolveMenuAnchor(document, "PRs (2)")).toEqual({ anchor: action, toggleTarget: action });
      }
      action!.setAttribute("aria-label", "PRs (2)");
      action!.textContent = "";
      action!.focus();
      expect(resolveMenuAnchor(document, "PRs (2)")).toEqual({ anchor: action, toggleTarget: action });
    } finally { root.remove(); }
  });

  it("anchors a popup item to the split button's menu trigger, with no toggle target", () => {
    const root = fixture(`<header><span data-thread-header-responsive-action>
      <button>Commit</button><button aria-haspopup="menu" aria-label="More actions"></button>
    </span><button aria-label="Thread actions"></button></header>`);
    try {
      const [commit, chevron, threadActions] = Array.from(root.querySelectorAll("button"));
      commit!.focus();
      expect(resolveMenuAnchor(document, "PRs (2)")).toEqual({ anchor: chevron, toggleTarget: null });
      chevron!.remove();
      expect(resolveMenuAnchor(document, "PRs (2)")).toEqual({ anchor: root.querySelector("span"), toggleTarget: null });
      root.querySelector("span")!.remove();
      threadActions!.focus();
      expect(resolveMenuAnchor(document, "PRs (2)")).toEqual({ anchor: threadActions, toggleTarget: null });
      threadActions!.remove();
      expect(resolveMenuAnchor(document, "PRs (2)")).toEqual({ anchor: null, toggleTarget: null });
    } finally { root.remove(); }
  });

  it("uses Thread actions on narrow split panes and falls back at the host's compact width", () => {
    const root = fixture('<div data-split-pane-id="one" data-focused="true"><header><button aria-label="Thread actions"></button></header></div>');
    try {
      const button = root.querySelector("button")!;
      stubRect(button, 15, 7, 28, 28);
      const anchor = findMenuAnchor(document, "PRs (2)");
      expect(anchor).toBe(button);
      expect(menuPlacement(anchor, 1024, 768)).toEqual({ top: 48, left: 8, width: 300, caretLeft: 21 });
      expect(menuPlacement(anchor, 768, 768)).toEqual({ top: 48, left: 8, width: 300, caretLeft: 21 });
      expect(menuPlacement(anchor, 767, 768)).toBeNull();
      expect(menuPlacement(anchor, 520, 768)).toBeNull();
      expect(menuPlacement(null, 1024, 768)).toBeNull();
    } finally { root.remove(); }
  });
});
