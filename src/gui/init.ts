// The window half of the desktop part. `bun run build` bundles this and the core modules it uses into gui/init.js,
// because the host loads CommonJS and has no module resolution for ../core.
import { checklistShown, toggleChecklist } from "../../core/checklist";
import { IGNORED_KEY, readIgnored, toggleIgnored } from "../../core/ignored";
import { PRS_TAB } from "../../core/panel-tab";
import type { MyPr, MyPrSort, PrSize } from "../../core/my-prs";
import type { Topic } from "../../core/topics";
import { activities as trackActivities, errorText, panelOperations, type LoadedPrs, type PanelPort, type PanelSession } from "../../core/panel-operations";
import { DEMO_KEY, demoPort } from "../../core/demo";
import { emptyStore, sessionRows, update, type Change, type Store } from "../../core/store";
import { copyItems, lineDetail, pillView, prOfRow, sizeText } from "../../core/panel-text";
import {
  ALL_STATUSES,
  choiceWrites,
  prsView,
  readSessionChoices,
  SOURCE_LABELS,
  SOURCES,
  STATUS_LABELS,
  statusSummary,
  toggleStatus,
  WATCHED_LABELS,
  type Grouping,
  type PrsChoices,
  type Source,
  type Status,
  type WatchedBy,
} from "../../core/prs-view";
import { STAGE_MARKS, type Stage, type StageState } from "../../core/progress";
import { COLLAPSED_GROUPS_KEY, groupKey, pruneCollapsed, readCollapsed, setAllCollapsed, toggleCollapsed, topicGroupNames, type ExistingGroups } from "../../core/collapsed-groups";
import { HIDDEN_BUTTONS_KEY, ROW_BUTTONS, readHiddenButtons, toggleButton, type RowButton } from "../../core/row-buttons";

declare const require: (id: string) => any;
declare const module: { exports: unknown };
declare const task: { spawn(fn: () => unknown): unknown; defer(fn: () => unknown): unknown; delay(seconds: number, fn: () => unknown): unknown };

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const RPC_ID = "pr-watch";
const TITLE = "Watched pull requests";

interface Row {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly detail: string;
  readonly tone: "pending" | "waiting" | "failed" | "done";
  readonly track?: readonly Stage[];
  readonly attention?: true;
  readonly updating?: true;
  readonly size?: PrSize;
  readonly unresolvedComments?: number;
  readonly commentsUrl?: string;
  readonly runUrl?: string;
  readonly waitingFor?: "code-review" | "run-approval";
  readonly runLinks?: readonly { readonly label: string; readonly url: string }[];
  readonly sessionID?: string;
  readonly sessionTitle?: string;
}

type PrGroupView = { readonly name: string; readonly kind: "repo" | "topic" | "all"; readonly prs: readonly MyPr[] };

const LOOK: Record<Row["tone"], { icon: string; tone?: string }> = {
  pending: { icon: "status-active" },
  waiting: { icon: "circle-exclamation", tone: "warning" },
  failed: { icon: "circle-x", tone: "danger" },
  done: { icon: "circle-check", tone: "success" },
};

const BUTTON_ICONS: Record<RowButton, string> = {
  session: "speech-bubble",
  run: "settings-gear",
  watch: "eye",
  "new-session": "new-session",
  github: "github",
};

const STAGE_COLOR: Record<StageState, string | undefined> = {
  done: "status-success",
  running: undefined,
  waiting: "status-warning",
  failed: "status-danger",
  upcoming: "text-weaker",
};

const SOURCE_HINTS: Record<Source, string> = {
  mine: "PRs you opened",
  requested: "PRs where your review is requested, directly or through a team",
  involved: "PRs you've commented on, reviewed, been mentioned or assigned in",
  watched: "PRs a session watches that are none of the above (bots, colleagues)",
};

const SORTS: readonly { value: MyPrSort; label: string }[] = [
  { value: "name", label: "Sort by: Name" },
  { value: "newest", label: "Sort by: Newest PR" },
  { value: "oldest", label: "Sort by: Oldest PR" },
  { value: "size", label: "Sort by: Largest PR" },
];

const MUTED = Object.freeze({ size: 12, color: "text-weak" });
const BOLD = Object.freeze({ weight: "semibold", color: "text-strong" });

const sourceTooltip = (sources: readonly Source[]) =>
  ["The list is made of the ticked sources:", ...SOURCES.map((s) => `${sources.includes(s) ? "☑" : "☐"} ${SOURCE_LABELS[s]}: ${SOURCE_HINTS[s]}`)].join("\n");
const repoSummary = (filter: readonly string[], repos: readonly string[]) => {
  const { all, ticked } = checklistShown(filter, repos);
  return all ? "Repo: All" : ticked.length === 0 ? "Repo: None" : ticked.length === 1 ? `Repo: ${ticked[0]}` : `Repos: ${ticked.length}`;
};
const sourceSummary = (sources: readonly Source[]) =>
  sources.length === SOURCES.length ? "Show: All" : sources.length === 0 ? "Show: None" : sources.length === 1 ? `Show: ${SOURCE_LABELS[sources[0]!]}` : `Show: ${SOURCE_LABELS[sources[0]!]} + ${sources.length - 1}`;

interface LineSpec {
  readonly key: string;
  readonly text: unknown[];
  readonly detail: string;
  readonly after?: string;
  readonly url: string;
  readonly row?: Row;
  readonly onWatch?: () => void;
  readonly onStop?: () => void;
  readonly onNewSession?: () => void;
  readonly onOpenSession?: () => void;
  readonly ignored?: boolean;
  /** Buttons in a row of their own under the text, for a narrow place such as the pill's popover. */
  readonly stackButtons?: boolean;
  readonly onIgnore?: () => void;
}

module.exports = plugin.defineWindow((ctx: any) => {
  const { Server, Store, Sessions, Tabs, System, Menu, I18n, Dialog, Popover } = ctx.services;
  const changed = ctx.CreateSignal();
  const now = () => System.Now();

  // The app keeps this plugin's values as plain data under named stores, not as localStorage; one record of strings
  // stands in for it, so the core modules' storage keys stay as they were.
  const kv = Store.Value("kv", {} as Record<string, string>);
  const storage = {
    getItem: (key: string): string | null => kv.Get()[key] ?? null,
    setItem: (key: string, text: string) => kv.Set({ ...kv.Get(), [key]: text }),
  };

  const hiddenButtons = () => readHiddenButtons(storage.getItem(HIDDEN_BUTTONS_KEY));
  const collapsed = () => readCollapsed(storage.getItem(COLLAPSED_GROUPS_KEY));
  const ignored = () => readIgnored(storage.getItem(IGNORED_KEY));
  const shown = (button: RowButton) => !hiddenButtons().includes(button);
  const setCollapsed = (next: readonly string[]) => storage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify(next));

  const demo = storage.getItem(DEMO_KEY) === "true";
  let store: Store<Row> = emptyStore<Row>();
  const apply = (change: Change) => {
    store = update(store, change as Change<Row>);
    changed.Fire();
  };

  const rpc = async (method: string, input: unknown) => {
    const res = await Server.RpcAsync(RPC_ID, method, input);
    if (!res.ok) throw new Error(res.error ?? (res.text || `HTTP ${res.status}`));
    return res.json?.output;
  };
  const request = async (method: string, path: string, body?: unknown) => {
    const res = await Server.RequestAsync(method, path, body);
    if (!res.ok) throw new Error(res.error ?? (res.text || `HTTP ${res.status}`));
    return res.json?.data;
  };

  const appPort: PanelPort = {
    myPrs: async (merged, sources) => (await rpc("myPrs", { merged, ...(sources ? { sources: [...sources] } : {}) })) as LoadedPrs,
    watches: async () => (await rpc("watches", {})) as { rows: Row[]; me?: string; paused?: string },
    myPrTopics: async (sessionID, merged) => ((await rpc("myPrTopics", { sessionID, merged })) as { topics: Topic[] }).topics,
    watch: async (sessionID, pr) => ((await rpc("watch", { sessionID, pr })) as { message: string }).message,
    unwatch: async (id) => void (await rpc("unwatch", { id })),
    checkNow: async () => ((await rpc("checkNow", {})) as { checking: boolean }).checking,
    session: async (sessionID) => {
      const current = await request("GET", `/api/session/${sessionID}`);
      return { model: current.model, agent: current.agent };
    },
    createSession: async (input) => (await request("POST", "/api/session", { title: input.title, location: { directory: input.directory }, model: input.model, agent: input.agent })).id,
    prompt: async (sessionID, text) => void (await request("POST", `/api/session/${sessionID}/prompt`, { text })),
    openSession: (server, sessionID) => void Tabs.Open({ server, sessionId: sessionID, focus: true }),
    copy: async (text) => System.CopyText(text),
  };
  const port = demo ? demoPort(() => Sessions.Routed()?.id ?? "", now) : appPort;

  // Work in progress, shown together on the PRs tab's top line, and the latest result after it.
  let running: readonly string[] = [];
  const tracker = trackActivities((next) => {
    running = next;
    changed.Fire();
  });
  let status: string | undefined;
  const say = (text: string) => {
    status = text;
    changed.Fire();
    task.delay(6, () => {
      if (status !== text) return;
      status = undefined;
      changed.Fire();
    });
  };
  const ops = panelOperations(port, apply, { track: (text, work) => tracker.track(text, work), say });
  const refreshWatches = () => void ops.refreshWatches().catch(() => undefined);

  const every = (seconds: number, work: () => void) => {
    const loop = () =>
      task.delay(seconds, () => {
        work();
        loop();
      });
    loop();
  };
  refreshWatches();
  Server.OnEvent(`rpc.${RPC_ID}.changed`).Connect((event: any) => {
    const data = (event.data ?? {}) as { id?: string; row?: Row };
    if (data.id) apply({ kind: "row", id: data.id, ...(data.row ? { row: data.row } : {}) });
    else refreshWatches();
  });
  // The event can go quiet when the server part reloads, so everything is also read again now and then.
  every(30, refreshWatches);

  let myPrsError: string | undefined;
  let myPrsLoading = 0;
  let loadedAt: number | undefined;
  let showMerged = false;
  let moreFilters = false;
  let shownSources: readonly string[] | undefined;
  let topics: readonly Topic[] | undefined;
  let topicsError: string | undefined;
  const choiceStore: Record<string, PrsChoices> = {};

  const choicesFor = (sessionID: string): PrsChoices => choiceStore[sessionID] ?? readSessionChoices(storage.getItem, sessionID);
  const chooseFor = <K extends keyof PrsChoices>(sessionID: string, key: K, value: PrsChoices[K]) => {
    choiceStore[sessionID] = { ...choicesFor(sessionID), [key]: value };
    for (const [storageKey, text] of choiceWrites(key, value, sessionID)) storage.setItem(storageKey, text);
    changed.Fire();
  };

  const busy = (delta: number) => {
    myPrsLoading += delta;
    changed.Fire();
  };

  // A collapsed group that no longer exists (renamed, or its PRs gone) is forgotten, so it comes back expanded.
  const forgetGoneGroups = () => {
    const { open, merged } = store;
    const repos = (prs: readonly { readonly repo: string }[]) => [...new Set(prs.map((pr) => pr.repo))];
    const topicNames = topics && topicGroupNames(topics);
    const existing: ExistingGroups[] = [
      ...(open ? [{ list: "open" as const, kind: "repo", names: repos(open) }] : []),
      ...(merged ? [{ list: "merged" as const, kind: "repo", names: repos(merged) }] : []),
      ...(topicNames ? (["open", "merged"] as const).map((list) => ({ list, kind: "topic", names: topicNames })) : []),
    ];
    const kept = pruneCollapsed(collapsed(), existing);
    if (kept.length !== collapsed().length) setCollapsed(kept);
  };

  const loadMyPrs = () => {
    busy(1);
    void ops
      .refreshPrs(showMerged, shownSources)
      .then(() => {
        myPrsError = undefined;
        loadedAt = now();
        forgetGoneGroups();
      })
      .catch((err: unknown) => (myPrsError = errorText(err)))
      .finally(() => busy(-1));
  };

  // Topics come from a light model on the server, for the PRs listed; like the lists they stay while new ones load.
  const loadTopics = (sessionID: string) => {
    if (choicesFor(sessionID).grouping !== "topic") return;
    busy(1);
    void ops
      .loadTopics(sessionID, showMerged, topics !== undefined)
      .then((result: readonly Topic[]) => {
        topics = result;
        topicsError = undefined;
        forgetGoneGroups();
      })
      .catch((err: unknown) => (topicsError = errorText(err)))
      .finally(() => busy(-1));
  };

  const loadAll = (sessionID: string) => {
    shownSources = choicesFor(sessionID).sources;
    loadMyPrs();
    loadTopics(sessionID);
  };
  const refresh = (sessionID: string) => (ok: boolean) => {
    if (!ok) return;
    refreshWatches();
    loadAll(sessionID);
  };

  // The PR search is refreshed on a timer once a PRs tab has been drawn; watches update the store as they change.
  let tabSession: string | undefined;
  let tabTimer = false;
  const tabDrawn = (sessionID: string) => {
    if (tabSession === sessionID) return;
    const first = tabSession === undefined;
    tabSession = sessionID;
    task.defer(() => loadAll(sessionID));
    if (!first || tabTimer) return;
    tabTimer = true;
    every(3 * 60, () => tabSession && loadAll(tabSession));
  };

  const search = ctx.CreateEditor("");
  search.Changed.Connect((text: string) => {
    const sessionID = tabSession;
    if (sessionID && choicesFor(sessionID).search !== text) chooseFor(sessionID, "search", text);
  });
  Sessions.RoutedChanged.Connect((session: any) => {
    if (session) search.SetText(choicesFor(session.id).search);
  });

  const sessionOf = (sessionID: string, directory: string): PanelSession => ({ id: sessionID, directory, server: { id: Sessions.Get(sessionID)?.serverId ?? "local" } });

  const iconButton = (key: string, icon: string, label: string, onPress: () => void, extra: Record<string, unknown> = {}) =>
    ui.iconButton({ key, icon, label, help: label, size: "small", onPress, ...extra });

  const openMenu = async (items: { id?: string; title: string; icon?: string; detail?: string; checked?: boolean }[], at: { x: number; y: number }) =>
    Menu.OpenAsync({ x: at.x, y: at.y, items });

  // A menu of ticks stays open between picks: it reopens until it is dismissed.
  const checklist = async (anchorKey: string, label: string, entries: () => { id: string; title: string; icon?: string; detail?: string; checked: boolean }[], toggle: (id: string) => void) => {
    for (;;) {
      const picked = await Menu.OpenAsync({ anchorKey, label, items: entries() });
      if (!picked) return;
      toggle(picked);
    }
  };

  const trackNode = (stages: readonly Stage[], after: string | undefined) => {
    const items: unknown[] = [];
    stages.forEach((stage, index) => {
      if (index > 0) items.push({ text: " · ", color: "text-weaker" });
      const mark = STAGE_MARKS[stage.state] ? ` ${STAGE_MARKS[stage.state]}` : "";
      items.push({ text: `${stage.name}${mark}`, ...(STAGE_COLOR[stage.state] ? { color: STAGE_COLOR[stage.state] } : {}) });
    });
    if (after) items.push({ text: ` · ${after}`, color: "text-weak" });
    const help = stages.filter((s) => s.detail).map((s) => `${s.name}: ${s.detail}`).join("\n");
    return ui.rich(items, { size: 12, wrap: true, shrink: true, minW: 0, ...(help ? { help } : {}) });
  };

  // The one line every list shows for a PR: its watch status icon (when watched), text, then the buttons. Those that
  // only sometimes show (the run or runs) come first, so the ones always there (watch or stop, new session, the PR on
  // GitHub) stay in the same columns down the list.
  const prLine = (line: LineSpec) => {
    const row = line.row;
    const runLinks = row?.runLinks ?? (row?.runUrl ? [{ label: "Open the run", url: row.runUrl }] : []);
    const k = line.key;
    const actions: { icon: string; label: string; run: () => void }[] = [
      ...runLinks.map((link) => ({ icon: "settings-gear", label: link.label, run: () => System.OpenExternal(link.url) })),
      ...(line.onOpenSession ? [{ icon: "speech-bubble", label: `Open the watching session${row?.sessionTitle ? `: ${row.sessionTitle}` : ""}`, run: line.onOpenSession }] : []),
      ...(line.onStop ? [{ icon: "outline-eye-slash", label: "Stop watching", run: line.onStop }] : line.onWatch ? [{ icon: "eye", label: "Watch in this session", run: line.onWatch }] : []),
      ...(line.onNewSession ? [{ icon: "new-session", label: "New session about this PR", run: line.onNewSession }] : []),
      ...(row?.commentsUrl ? [{ icon: "speech-bubble", label: "Open the unresolved comments", run: () => System.OpenExternal(row.commentsUrl!) }] : []),
      { icon: "github", label: "Open on GitHub", run: () => System.OpenExternal(line.url) },
      { icon: "copy", label: "Copy link", run: () => System.CopyText(line.url) },
      ...(line.onIgnore ? [{ icon: line.ignored ? "eye" : "outline-eye-slash", label: line.ignored ? "Stop ignoring this PR" : "Ignore this PR", run: line.onIgnore }] : []),
    ];

    // Every line has an icon here so the titles line up: the watch's state, or a dimmed ? when not watched.
    const statusIcon = row
      ? row.tone === "waiting" && !row.attention
        ? ui.icon("pause", { help: row.detail, size: 16 })
        : ui.icon(LOOK[row.tone].icon, { help: row.detail, size: 16, ...(LOOK[row.tone].tone ? { tone: LOOK[row.tone].tone } : {}) })
      : ui.icon("help", { help: "Not watched", size: 16, opacity: 0.4 });

    const comments = row?.unresolvedComments
      ? ui.row({ key: `${k}-comments`, gap: 3, align: "center", focusable: true, help: `${row.unresolvedComments} review comment thread${row.unresolvedComments === 1 ? "" : "s"} nobody has resolved yet; open on GitHub`, onPress: () => row.commentsUrl && System.OpenExternal(row.commentsUrl) }, [
          ui.icon("speech-bubble", { size: 14, color: "status-warning" }),
          ui.text(String(row.unresolvedComments), { size: 12, color: "status-warning" }),
        ])
      : null;

    const buttons: unknown[] = [];
    if (shown("run")) {
      runLinks.forEach((link, index) => {
        const spinning = row?.tone === "pending" && !row.runLinks;
        buttons.push(ui.box({ key: `${k}-run-${index}`, ...(spinning ? { loop: "spin:0.9" } : {}) }, [iconButton(`${k}-run-btn-${index}`, "settings-gear", link.label, () => System.OpenExternal(link.url))]));
      });
    }
    if (shown("session") && line.onOpenSession) buttons.push(iconButton(`${k}-session`, "speech-bubble", `Open the watching session: ${row?.sessionTitle ?? ""}`, line.onOpenSession));
    if (shown("watch") && line.onStop) buttons.push(iconButton(`${k}-stop`, "outline-eye-slash", "Stop watching", line.onStop));
    if (shown("watch") && !line.onStop && line.onWatch) buttons.push(iconButton(`${k}-watch`, "eye", "Watch in this session", line.onWatch));
    if (shown("new-session") && line.onNewSession) buttons.push(iconButton(`${k}-new`, "new-session", "New session about this PR", line.onNewSession));
    if (shown("github")) buttons.push(iconButton(`${k}-github`, "github", "Open the PR", () => System.OpenExternal(line.url)));

    const textColumn = ui.col({ grow: 1, shrink: true, minW: 0 }, [
      ui.rich(line.text, { selectable: true, wrap: true }),
      row?.track ? ui.row({ gap: 8, align: "center", wrap: true, minW: 0, w: "full" }, [trackNode(row.track, line.after), comments]) : ui.text(line.detail, { ...MUTED, wrap: true }),
    ]);
    const content = line.stackButtons
      ? [
          ui.row({ gap: 8, align: "start", minW: 0 }, [ui.box({ pt: 2 }, [statusIcon]), textColumn]),
          ui.row({ gap: 4, align: "center", pl: 24 }, buttons),
        ]
      : [ui.box({ pt: 2 }, [statusIcon]), textColumn, ...buttons];

    return ui.frame(
      {
        key: k,
        direction: line.stackButtons ? "col" : "row",
        gap: line.stackButtons ? 4 : 8,
        align: line.stackButtons ? "stretch" : "start",
        minW: 0,
        ...(line.ignored ? { opacity: 0.45 } : {}),
        onContextMenu: async (event: any) => {
          const picked = await openMenu(actions.map((a, i) => ({ id: String(i), title: a.label, icon: a.icon })), { x: event.x ?? 0, y: event.y ?? 0 });
          if (picked != null) actions[Number(picked)]?.run();
        },
      },
      content,
    );
  };

  const watchLine = (row: Row, session: PanelSession, stackButtons = true) => {
    const pr = prOfRow(row);
    return prLine({
      key: `watch-${row.id}`,
      stackButtons,
      text: [row.label],
      detail: row.detail,
      ...(row.size ? { after: sizeText(row.size) } : {}),
      url: row.url,
      row,
      onStop: () => void ops.stop(row.id).then(refresh(session.id)),
      ...(pr ? { onNewSession: () => void ops.startSession(session, pr) } : {}),
    });
  };

  const prsPanel = (sessionID: string, directory: string) => {
    tabDrawn(sessionID);
    const session = sessionOf(sessionID, directory);
    const choices = choicesFor(sessionID);
    const view = prsView(store as never, choices, sessionID, topics, ignored());
    const choose = <K extends keyof PrsChoices>(key: K, value: PrsChoices[K]) => chooseFor(sessionID, key, value);
    const reload = () => loadAll(sessionID);
    const hiddenFilters = (choices.organisation ? 1 : 0) + (!checklistShown(view.repoFilter, view.repos).all ? 1 : 0) + (choices.statuses.length < ALL_STATUSES.length ? 1 : 0);

    const prRow = (pr: MyPr, merged: boolean) => {
      const row = view.watchOf(pr) as Row | undefined;
      const id = `${pr.repo}#${pr.number}`;
      return prLine({
        key: `pr-${merged ? "m" : "o"}-${id}`,
        text: [view.repoOnLine || merged ? { text: `${pr.repo.slice(pr.repo.indexOf("/") + 1)} `, color: "text-weak" } : "", `#${pr.number} ${pr.title}`],
        detail: lineDetail(pr, merged, row?.detail, now()),
        after: lineDetail(pr, merged, undefined, now()),
        url: pr.url,
        ...(row ? { row, onStop: () => void ops.stop(row.id).then(refresh(sessionID)) } : {}),
        ...(!row && !merged ? { onWatch: () => void ops.watch(sessionID, pr).then((ok) => ok && reload()) } : {}),
        ...(row?.sessionID ? { onOpenSession: () => port.openSession(session.server.id, row.sessionID!) } : {}),
        onNewSession: () => void ops.startSession(session, pr),
        ignored: view.isIgnored(pr),
        onIgnore: () => {
          storage.setItem(IGNORED_KEY, JSON.stringify(toggleIgnored(ignored(), id, !view.isIgnored(pr))));
        },
      });
    };

    const groups = (list: readonly PrGroupView[], merged: boolean) =>
      list.map((group, index) => {
        const key = groupKey(group.kind, group.name, merged);
        const open = !collapsed().includes(key);
        const slash = group.kind === "repo" ? group.name.indexOf("/") : -1;
        return ui.col({ key: `group-${key}`, gap: 6, ...(index > 0 ? { pt: 12 } : {}) }, [
          index > 0 ? ui.divider({ my: 0 }) : null,
          ui.row({ gap: 6, align: "center", minW: 0 }, [
            ui.row(
              { key: `toggle-${key}`, grow: 1, minW: 0, gap: 6, align: "center", focusable: true, help: open ? "Collapse this group" : "Expand this group", onPress: () => setCollapsed(toggleCollapsed(collapsed(), key)) },
              [
                ui.text(open ? "▾" : "▸", MUTED),
                ui.icon(group.kind === "repo" ? "folder" : group.kind === "topic" ? "bullet-list" : "checklist", { size: 16 }),
                ui.rich([{ text: group.name.slice(0, slash + 1), color: "text-weak" }, { text: group.name.slice(slash + 1), weight: "semibold" }], { grow: 1, minW: 0 }),
              ],
            ),
            ui.text(String(group.prs.length), MUTED),
            iconButton(`copy-${key}`, "copy", `Copy these ${group.prs.length} PRs as a list`, () => void ops.copy(group.name, group.prs)),
          ]),
          ...(open ? [ui.col({ gap: 6, pl: 38 }, group.prs.map((pr) => prRow(pr, merged)))] : []),
        ]);
      });

    const setAll = (collapse: boolean) => setCollapsed(setAllCollapsed(collapsed(), view.open.map((g) => groupKey(g.kind, g.name, false)), collapse));

    const select = (key: string, value: string, options: { value: string; label: string }[], onChange: (value: string) => void, help?: string) =>
      ui.select({ key, value, options, minW: 150, grow: 1, ...(help ? { help } : {}), onChange: (event: any) => onChange(event.value) });
    const menuButton = (key: string, text: string, onPress: () => void, help?: string) =>
      ui.button({ key, text: `${text} ▾`, variant: "outline", size: "small", minW: 150, grow: 1, ...(help ? { help } : {}), onPress });

    const sourcesMenu = () =>
      void checklist(
        "sources",
        "Show",
        () => [
          { id: "all", title: "All", checked: choicesFor(sessionID).sources.length === SOURCES.length },
          ...SOURCES.map((source) => ({
            id: source,
            title: SOURCE_LABELS[source],
            detail: view.sourceCounts[source] !== undefined ? String(view.sourceCounts[source]) : choicesFor(sessionID).sources.includes(source) ? "⟳" : "–",
            checked: choicesFor(sessionID).sources.includes(source),
          })),
        ],
        (id) => {
          const now = choicesFor(sessionID).sources;
          if (id === "all") choose("sources", now.length === SOURCES.length ? [] : SOURCES);
          else choose("sources", SOURCES.filter((s) => (s === id ? !now.includes(s) : now.includes(s))));
          reload();
        },
      );
    const reposMenu = () =>
      void checklist(
        "repos",
        "Repos",
        () => {
          const { all, ticked } = checklistShown(view.repoFilter, view.repos);
          return [{ id: "all", title: "All", checked: all }, ...view.repos.map((repo) => ({ id: repo, title: repo, checked: ticked.includes(repo) }))];
        },
        (id) => {
          const { all, ticked } = checklistShown(view.repoFilter, view.repos);
          choose("repos", toggleChecklist(view.repoFilter, view.repos, id, id === "all" ? !all : !ticked.includes(id)));
        },
      );
    const statusMenu = () =>
      void checklist(
        "statuses",
        "Status",
        () => [{ id: "all", title: "All", checked: choicesFor(sessionID).statuses.length === ALL_STATUSES.length }, ...ALL_STATUSES.map((s) => ({ id: s, title: STATUS_LABELS[s], checked: choicesFor(sessionID).statuses.includes(s) }))],
        (id) => {
          const chosen = choicesFor(sessionID).statuses;
          const on = id === "all" ? chosen.length !== ALL_STATUSES.length : !chosen.includes(id as Status);
          choose("statuses", toggleStatus(chosen, id as Status | "all", on));
        },
      );
    const buttonsMenu = () =>
      void checklist(
        "line-buttons",
        "Buttons on each PR line",
        () => ROW_BUTTONS.map((b) => ({ id: b.id, title: b.label, icon: BUTTON_ICONS[b.id], checked: shown(b.id) })),
        (id) => storage.setItem(HIDDEN_BUTTONS_KEY, toggleButton(hiddenButtons(), id as RowButton, !shown(id as RowButton)).join(",")),
      );

    const busyNow = running.length > 0;
    const topLine = ui.row(
      { gap: 8, align: "center", minH: 28, px: 10, py: 4, radius: 6, fill: "surface-1", border: "border-weak" },
      busyNow
        ? [ui.loader({ size: 14 }), ui.text(running.join(" · "), { size: 12, grow: 1, minW: 0 })]
        : [ui.icon(status ? "circle-check" : "check", { size: 14 }), ui.text(status ?? (loadedAt ? `Up to date · ${I18n.Date(loadedAt, "monthDayTime")}` : "Up to date"), { size: 12, color: "text-weak" })],
    );

    const body: unknown[] = [];
    if (view.runs.length > 0) {
      body.push(
        ui.col({ gap: 6 }, [
          ui.row({ gap: 6, align: "center" }, [ui.icon("settings-gear", { size: 16 }), ui.text("Workflow runs", { ...BOLD, grow: 1 }), ui.text(String(view.runs.length), MUTED)]),
          ui.col({ gap: 6, pl: 22 }, (view.runs as readonly Row[]).map((row) =>
            prLine({
              key: `run-${row.id}`,
              text: [row.label],
              detail: row.detail,
              url: row.url,
              row,
              onStop: () => void ops.stop(row.id).then(refresh(sessionID)),
              ...(row.sessionID ? { onOpenSession: () => port.openSession(session.server.id, row.sessionID!) } : {}),
            }),
          )),
        ]),
      );
    }
    if (view.openCount) {
      const count = view.openCount;
      body.push(
        ui.row({ gap: 8, align: "center", wrap: true }, [
          ui.text(
            `${count.shown === count.total ? `Showing all ${count.total} PRs` : `Showing ${count.shown} of ${count.total} PRs`}${count.groupKind ? ` in ${count.groups} ${count.groupKind}${count.groups === 1 ? "" : "s"}` : ""}${view.unsearched.length > 0 ? ` (${view.unsearched.map((u: Source) => SOURCE_LABELS[u]).join(" and ")} not searched)` : ""}`,
            MUTED,
          ),
          ...(count.groupKind && count.groups > 1
            ? [ui.button({ key: "collapse-all", text: "Collapse all", variant: "ghost", size: "small", onPress: () => setAll(true) }), ui.button({ key: "expand-all", text: "Expand all", variant: "ghost", size: "small", onPress: () => setAll(false) })]
            : []),
        ]),
      );
    }
    body.push(view.openEmpty === undefined ? ui.col({ gap: 16 }, groups(view.open, false)) : ui.text(view.openEmpty, { color: "text-weak" }));
    body.push(
      ui.divider({ mt: 12 }),
      ui.button({
        key: "merged-toggle",
        text: `${showMerged ? "▾" : "▸"} Recently merged (7 days)`,
        variant: "ghost",
        size: "small",
        onPress: () => {
          showMerged = !showMerged;
          reload();
        },
      }),
    );
    if (showMerged) {
      if (!view.merged) body.push(ui.text("Loading…", { color: "text-weak" }));
      else if (view.mergedEmpty !== undefined) body.push(ui.text(view.mergedEmpty, { color: "text-weak" }));
      else body.push(ui.col({ gap: 6 }, (view.merged[0]?.prs ?? []).map((pr: MyPr) => prRow(pr, true))));
    }

    return ui.col({ w: "full", h: "full", scrollY: true, pad: 12, gap: 16, align: "stretch" }, [
      topLine,
      store.paused ? ui.text(store.paused, { color: "status-warning" }) : null,
      ui.row({ gap: 8, align: "center" }, [
        ui.field({ key: "search", editor: search, placeholder: "Search title, repo or #number", icon: "magnifying-glass", clearable: choices.search !== "", grow: 1, minW: 0 }),
        iconButton("buttons-menu", "sliders", "Buttons on each PR line", buttonsMenu),
        iconButton("reload", "refresh", "Reload, and make every watch check GitHub now", () => {
          if (myPrsLoading === 0) reload();
          void ops.checkNow();
        }),
      ]),
      ui.row({ gap: 8, align: "center", wrap: true }, [
        menuButton("sources", sourceSummary(choices.sources), sourcesMenu, sourceTooltip(choices.sources)),
        select("watched", choices.watched, (Object.keys(WATCHED_LABELS) as WatchedBy[]).map((w) => ({ value: w, label: WATCHED_LABELS[w] })), (v) => choose("watched", v as WatchedBy), "Only PRs a session watches, or this session"),
        select(
          "grouping",
          choices.grouping,
          [
            { value: "repo", label: "Group by: Repo" },
            { value: "topic", label: "Group by: Topic" },
            { value: "none", label: "Group by: None" },
          ],
          (v) => {
            choose("grouping", v as Grouping);
            loadTopics(sessionID);
          },
        ),
        select("sort", view.effectiveSort, SORTS.filter((s) => !(s.value === "name" && view.sortByNameDisabled && s.value !== view.effectiveSort)), (v) => choose("sort", v as MyPrSort)),
      ]),
      ui.row({ gap: 16, align: "center", wrap: true }, [
        ui.checkbox({ key: "drafts", text: "Show drafts", checked: choices.drafts, onChange: (e: any) => choose("drafts", e.checked) }),
        ui.checkbox({ key: "ignored", text: "Show ignored", checked: choices.showIgnored, help: "PRs you ignored (right-click a PR), dimmed", onChange: (e: any) => choose("showIgnored", e.checked) }),
        ui.spacer({}),
        ui.button({
          key: "more-filters",
          text: `${moreFilters ? "▾" : "▸"} More filters${hiddenFilters > 0 ? ` (${hiddenFilters} set)` : ""}`,
          variant: "ghost",
          size: "small",
          onPress: () => {
            moreFilters = !moreFilters;
            changed.Fire();
          },
        }),
      ]),
      moreFilters
        ? ui.row({ gap: 8, align: "center", wrap: true }, [
            select("org", choices.organisation, [{ value: "", label: "Org: All" }, ...view.organisations.map((org: string) => ({ value: org, label: `Org: ${org}` }))], (v) => choose("organisation", v)),
            menuButton("repos", repoSummary(view.repoFilter, view.repos), reposMenu),
            menuButton("statuses", statusSummary(choices.statuses), statusMenu),
          ])
        : null,
      !store.paused && myPrsError ? ui.text(`Could not load your PRs: ${myPrsError}`, { color: "status-danger" }) : null,
      choices.grouping === "topic" && topicsError ? ui.text(`Grouped by repo: ${topicsError}`, MUTED) : null,
      ...(store.open !== undefined || store.rowsLoaded ? body : [ui.text("Loading…", { color: "text-weak" })]),
    ]);
  };

  ctx.AddPanel({
    id: "watches",
    title: PRS_TAB.title,
    icon: "github",
    first: true,
    fallback: true,
    list: () => [{ instance: PRS_TAB.id, title: PRS_TAB.title, pinned: PRS_TAB.pinned, fallback: PRS_TAB.fallback, icon: "github" }],
    render: (view: any, props: any) =>
      view.Memo("prs", `${changed.Version()}:${search.Version()}:${kv.Version()}:${props.sessionId}:${props.width}`, () => prsPanel(props.sessionId, props.directory)),
  });

  ctx.AddComposerPill({
    id: "watches",
    show: (props: any) => {
      changed.Version();
      const pill = pillView(sessionRows(store.rows, props.sessionId));
      if (!pill) return undefined;
      return { icon: "github", label: pill.label, ...(LOOK[pill.worst].tone ? { tone: LOOK[pill.worst].tone } : {}), title: TITLE };
    },
    // The host draws a pill's own popover 320 points wide with no way to change it. A popover of this plugin's own has a
    // width, but opens beside an element by key, and the docs don't name the pill's key: these are guesses, tried in
    // turn, and the dialog is the fallback when none opens.
    run: (props: any) => openList(props),
  });

  const ANCHOR_GUESSES = [`composer-pill:${"pr-watch"}:watches`, "composer-pill:pr-watch.watches", "pr-watch:watches", "pr-watch.watches", "pr-watch/watches"];
  const openList = (props: any) => {
    const data = { sessionId: props.sessionId, directory: props.directory };
    try {
      if (Popover.IsOpen("watches-popover")) return Popover.Close();
    } catch (err) {
      console.warn("pr-watch: popover state unavailable, using the dialog:", String(err));
      return Dialog.Open("watches", data);
    }
    const attempt = (index: number) => {
      if (index >= ANCHOR_GUESSES.length) {
        console.warn("pr-watch: no anchor key opened the popover; using the dialog");
        return Dialog.Open("watches", data);
      }
      try {
        Popover.Open({ id: "watches-popover", anchorKey: ANCHOR_GUESSES[index], side: "top", align: "start", data });
      } catch (err) {
        console.warn("pr-watch: popover failed, using the dialog:", String(err));
        return Dialog.Open("watches", data);
      }
      task.delay(0.25, () => {
        if (Popover.IsOpen("watches-popover")) console.log("pr-watch: popover anchored at", ANCHOR_GUESSES[index]);
        else attempt(index + 1);
      });
    };
    attempt(0);
  };

  // One line per PR: where it is, with buttons that open the PR and the run it's waiting on in the browser.
  const listBody = (data: any) => {
    const { sessionId, directory } = data ?? {};
    if (!sessionId) return null;
    const rows = sessionRows(store.rows, sessionId);
    const session = sessionOf(sessionId, directory);
    return ui.col({ w: "full", gap: 8, pad: 4 }, [
      ui.row({ gap: 6, align: "center" }, [
        ui.text(`${rows.length} watched in this session`, { ...MUTED, grow: 1 }),
        iconButton("copy-all", "copy", "Copy all as a list", () => void ops.copy("this session", copyItems(rows))),
      ]),
      ...rows.map((row) => watchLine(row, session, false)),
    ]);
  };
  ctx.AddPopover({ id: "watches-popover", title: TITLE, width: 720, render: (view: any, props: any) => listBody(props.data) });
  ctx.AddDialog({ id: "watches", title: TITLE, size: "large", render: (view: any, props: any) => listBody(props.data) });
});
