import { Editor, MarkdownView, Notice, Plugin, TFile, TFolder, Vault, WorkspaceLeaf, moment, normalizePath } from "obsidian";
import {
  DEFAULT_SETTINGS,
  DayTimelineSettingTab,
  DayTimelineSettings,
  memberFolder,
  migrateSettings,
} from "./settings";
import { BlockTaskStore, INBOX_DATE, InboxStore, MemberStore, migrateNote } from "./store";
import { mergeRecurringInstances, RecurringModal } from "./recurring";
import { RecurringManagerView, VIEW_TYPE_RECURRING } from "./recurring-view";
import { TaskModal } from "./modal";
import { ReminderService, requestNotificationPermission } from "./notify";
import type { Task } from "./model";
import { normalizeBlockOptions, parseMetaLine, renderMetaLine } from "./markdown/blocks";
import { renderFormatSpec, type SpecContext } from "./spec";
import { dateKey, minutesToHHMM, nowMinutes, stripTags } from "./util";
import { ProjectStore } from "./project";
import { newBlockId } from "./markdown/id";
import { DayTimelineView, PROJECT_HOVER_SOURCE, VIEW_TYPE_DAY_TIMELINE } from "./view";
import { TODAY_BLOCK_LANG, TodayTasksBlock } from "./today-block";

export default class DayTimelinePlugin extends Plugin {
  settings: DayTimelineSettings = { ...DEFAULT_SETTINGS };
  store!: BlockTaskStore;
  /** Inbox（日付を決めていないタスクのノート） */
  inbox!: InboxStore;
  /** プロジェクト（大きなタスク） */
  projects!: ProjectStore;
  /** メンバー ID → その人の予定のストア */
  memberStores = new Map<string, MemberStore>();
  reminders!: ReminderService;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.createStore();
    this.reminders = new ReminderService(this);
    this.reminders.start();
    if (this.settings.notifyStyle !== "banner") requestNotificationPermission();

    this.registerView(VIEW_TYPE_DAY_TIMELINE, (leaf) => new DayTimelineView(leaf, this));
    this.registerView(VIEW_TYPE_RECURRING, (leaf) => new RecurringManagerView(leaf, this));

    // プロジェクト名の Ctrl/Cmd + クリックでノートをページプレビュー表示するための登録。
    // ビュー側が Ctrl/Cmd + クリックのときだけ hover-link を投げる（ホバーでは投げない）ので、
    // defaultMod: true にしておけばページプレビュー側の修飾キー判定もそのまま通る
    this.registerHoverLinkSource(PROJECT_HOVER_SOURCE, {
      display: "タイムスケジュール: プロジェクト名",
      defaultMod: true,
    });

    // ```dtp-today``` … 今日のタスクの一覧をノート（ホームなど）に埋め込む
    this.registerMarkdownCodeBlockProcessor(TODAY_BLOCK_LANG, (_src, el, ctx) => {
      ctx.addChild(new TodayTasksBlock(el, this));
    });

    this.addRibbonIcon("calendar-clock", "タイムスケジュールを開く", () => {
      void this.activateView();
    });

    this.addCommand({
      id: "open-timeline",
      name: "タイムスケジュールを開く",
      callback: () => void this.activateView(),
    });

    this.addCommand({
      id: "open-today-note",
      name: "今日のスケジュールノートを開く",
      callback: async () => {
        const file = await this.store.ensureFile(new Date());
        await this.app.workspace.getLeaf("tab").openFile(file);
      },
    });

    // タイムラインが開いているときだけ使える日付移動コマンド
    const viewCommand = (id: string, name: string, fn: (v: DayTimelineView) => void) =>
      this.addCommand({
        id,
        name,
        checkCallback: (checking) => {
          const view = this.getTimelineView();
          if (!view) return false;
          if (!checking) fn(view);
          return true;
        },
      });
    viewCommand("timeline-prev-day", "タイムスケジュール: 前へ（前の日 / 前の週）", (v) => v.goToPrev());
    viewCommand("timeline-next-day", "タイムスケジュール: 次へ（次の日 / 次の週）", (v) => v.goToNext());
    viewCommand("timeline-today", "タイムスケジュール: 今日へ", (v) => v.goToToday());
    viewCommand("timeline-toggle-mode", "タイムスケジュール: 日表示 / 週表示を切り替える", (v) =>
      v.toggleViewMode()
    );
    viewCommand(
      "timeline-cycle-plan-actual",
      "タイムスケジュール: 表示を切り替える（予定だけ → 予定と実績 → 実績だけ）",
      (v) => v.cyclePlanActualMode()
    );
    viewCommand(
      "timeline-toggle-pane",
      "タイムスケジュール: タイムライン / パネルを切り替える（狭い画面）",
      (v) => v.toggleNarrowPane()
    );

    // 旧形式 → タスクブロックへの変換（開いているノート）
    this.addCommand({
      id: "migrate-note",
      name: "このノートの予定をタスクブロックに変換",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) void this.migrateFile(file);
        return true;
      },
    });

    // タスクを時刻順に並べ替える（タイムラインで表示中の日）
    this.addCommand({
      id: "sort-by-time",
      name: "タイムスケジュール: タスクを時刻順に並べ替える",
      checkCallback: (checking) => {
        const view = this.getTimelineView();
        const store = this.blockStore();
        if (!view || !store) return false;
        if (!checking) {
          void store.sortByTime(view.getDate()).then((changed) => {
            if (!changed) new Notice("並べ替えるタスクがありません");
          });
        }
        return true;
      },
    });

    // カーソルがある見出しをタスクにする
    this.addCommand({
      id: "make-heading-task",
      name: "カーソル位置の見出しをタスクにする",
      editorCheckCallback: (checking, editor, view) => {
        if (!(view instanceof MarkdownView)) return false;
        const pos = this.findHeadingForCursor(editor);
        if (pos === null) return false;
        if (!checking) this.insertMetaLine(editor, pos);
        return true;
      },
    });

    // Inbox
    this.addCommand({
      id: "inbox-add",
      name: "Inbox にタスクを追加（日付を決めずに登録）",
      checkCallback: (checking) => {
        if (!this.inbox) return false;
        if (!checking) this.openInboxAddModal();
        return true;
      },
    });
    this.addCommand({
      id: "inbox-open-note",
      name: "Inbox のノートを開く",
      checkCallback: (checking) => {
        const inbox = this.inbox;
        if (!inbox) return false;
        if (!checking) {
          void inbox.ensureFile(INBOX_DATE).then((f) => this.app.workspace.getLeaf("tab").openFile(f));
        }
        return true;
      },
    });

    // 定期タスク
    this.addCommand({
      id: "recurring-manage",
      name: "定期タスクを管理",
      callback: () => void this.activateRecurringView(),
    });
    this.addCommand({
      id: "recurring-add",
      name: "定期タスクを追加",
      callback: () => {
        new RecurringModal(this.app, {
          tagChoices: this.settings.tagColors,
          projects: this.projects?.list(),
          onSubmit: async (rule) => {
            this.settings.recurring.push(rule);
            await this.saveSettings();
            new Notice(`定期タスク「${rule.title}」を追加しました`);
          },
        }).open();
      },
    });

    this.addCommand({
      id: "daily-report",
      name: "日報ノートを開く（表示中の日）",
      checkCallback: (checking) => {
        if (!this.blockStore()) return false;
        if (!checking) void this.openDailyReport(this.getTimelineView()?.getDate() ?? new Date());
        return true;
      },
    });
    // 保存形式の仕様書（AI の指示書から参照させる）
    this.addCommand({
      id: "export-format-spec",
      name: "保存形式の仕様をノートに書き出す（AI 向け）",
      checkCallback: (checking) => {
        // 仕様書はタスクブロック形式のもの。旧リスト形式のときは出さない
        if (!this.blockStore()) return false;
        if (!checking) void this.exportFormatSpec();
        return true;
      },
    });

    this.addSettingTab(new DayTimelineSettingTab(this.app, this));
  }

  /**
   * 日報ノートのフォルダ（設定「日報のフォルダ」。既定 daily）
   */
  dailyReportFolder(): string {
    return normalizePath(this.settings.dailyReportFolder.trim().replace(/^\/+|\/+$/g, "") || "daily");
  }

  /**
   * その日の日報ノート（AI などが書いたもの）を探す。
   * 日報のフォルダ（下の階層も含む）で、ファイル名に YYYY-MM-DD（またはノートの日付形式）を
   * 含む .md を候補にし、日付そのものがファイル名のものを優先。無ければ null
   */
  findDailyNote(date: Date): TFile | null {
    const dir = this.app.vault.getAbstractFileByPath(this.dailyReportFolder());
    if (!(dir instanceof TFolder)) return null;
    const keys = [dateKey(date), moment(date).format(this.settings.dateFormat)];
    const found: TFile[] = [];
    Vault.recurseChildren(dir, (f) => {
      if (f instanceof TFile && f.extension === "md" && keys.some((k) => f.basename.includes(k))) found.push(f);
    });
    found.sort(
      (a, b) =>
        Number(!keys.includes(a.basename)) - Number(!keys.includes(b.basename)) ||
        a.path.localeCompare(b.path)
    );
    return found[0] ?? null;
  }

  /**
   * その日の日報ノート（設定「日報のフォルダ」にあるもの）を開く（日付ヘッダーの日付のクリック / コマンド）。
   * 無い日は案内だけ出す
   */
  async openDailyReport(date: Date): Promise<void> {
    const file = this.findDailyNote(date);
    if (!file) {
      new Notice(
        `${moment(date).format("M月D日")} の日報ノートは「${this.dailyReportFolder()}」にありません`
      );
      return;
    }
    await this.app.workspace.getLeaf("tab").openFile(file);
  }

  /**
   * 保存形式の仕様書を <フォルダ>/_spec/format.md に書いて開く（既にあれば中身を差し替える）。
   * この保管庫の設定（フォルダ・見出し・Inbox・チケット管理ツール・メンバー）を埋めた形で書き出すので、
   * ノートを読む AI の指示書からはこのノートを参照させればよい
   */
  async exportFormatSpec(): Promise<void> {
    try {
      const path = await this.writeNote("_spec", "format.md", renderFormatSpec(this.specContext()));
      new Notice(`保存形式の仕様を書き出しました: ${path}`);
    } catch (e) {
      console.error(e);
      new Notice("保存形式の仕様を書き出せませんでした: " + String(e));
    }
  }

  /** 仕様書に埋める、この保管庫の設定 */
  specContext(): SpecContext {
    const s = this.settings;
    // 実際の書き込みと同じ設定（親見出しとの繰り下げも込み）で実例を出す
    const opts = normalizeBlockOptions({
      headingLevel: s.taskHeadingLevel,
      rootHeading: s.taskRootHeading,
      useCheckbox: s.useCheckbox,
      mirrorTitle: s.mirrorTitleInMeta,
    });
    return {
      pluginVersion: this.manifest.version,
      folder: s.folder,
      dateFormat: s.dateFormat,
      headingLevel: opts.headingLevel,
      rootHeading: opts.rootHeading,
      useCheckbox: opts.useCheckbox,
      mirrorTitle: opts.mirrorTitle,
      inboxPath: s.inboxPath.replace(/\.md$/, ""),
      projectsFolder: s.projectsFolder,
      dailyReportFolder: this.dailyReportFolder(),
      trackers: s.trackers.map((t) => t.name).filter((n) => n.trim()),
      members: s.members
        .filter((m) => m.name.trim())
        .map((m) => ({ name: m.name.trim(), folder: normalizePath(memberFolder(s, m)) })),
      deletionLog: s.deletionLog,
      generatedAt: moment().format("YYYY-MM-DD HH:mm"),
    };
  }

  /**
   * <フォルダ>/<sub>/<name> にノートを書いて開く（無ければフォルダごと作る。既にあれば中身を差し替える）。
   * 書いたノートのパスを返す
   */
  private async writeNote(sub: string, name: string, content: string): Promise<string> {
    const dir = normalizePath((this.settings.folder ? this.settings.folder + "/" : "") + sub);
    let cur = "";
    for (const part of dir.split("/")) {
      cur = cur ? `${cur}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(cur)) {
        try {
          await this.app.vault.createFolder(cur);
        } catch (_e) {
          // 既にある場合など
        }
      }
    }
    const path = normalizePath(`${dir}/${name}`);
    const existing = this.app.vault.getAbstractFileByPath(path);
    let file: TFile;
    if (existing instanceof TFile) {
      await this.app.vault.process(existing, () => content);
      file = existing;
    } else {
      file = await this.app.vault.create(path, content);
    }
    await this.app.workspace.getLeaf("tab").openFile(file);
    return path;
  }

  /** Inbox にタスクを追加するダイアログ */
  openInboxAddModal(): void {
    const inbox = this.inbox;
    if (!inbox) {
      new Notice("Inbox はタスクブロック形式のときだけ使えます");
      return;
    }
    new TaskModal(this.app, {
      mode: "create",
      initial: { title: "", start: null, end: null, done: false },
      snapMinutes: this.settings.snapMinutes,
      allowUnscheduled: true,
      dateLabel: "Inbox",
      tagChoices: this.settings.tagColors,
      trackers: this.settings.trackers,
      projects: this.projects?.list(),
      onOpenProject: (link) => this.openProject(link),
      onSubmit: async (data) => {
        try {
          await inbox.create(INBOX_DATE, { ...data, start: null, end: null });
          new Notice("Inbox に追加しました");
        } catch (e) {
          console.error(e);
          new Notice("Inbox に追加できませんでした: " + String(e));
        }
        for (const v of this.timelineViews()) v.reloadInbox();
      },
    }).open();
  }

  /** 開いているタイムラインビューすべて */
  timelineViews(): DayTimelineView[] {
    return this.app.workspace
      .getLeavesOfType(VIEW_TYPE_DAY_TIMELINE)
      .map((l) => l.view)
      .filter((v): v is DayTimelineView => v instanceof DayTimelineView);
  }

  /** 設定に合わせて読み書きの実装を作り直す */
  createStore(): void {
    this.store = new BlockTaskStore(this.app, () => this.settings);
    this.inbox = new InboxStore(this.app, () => this.settings);
    this.projects = new ProjectStore(this.app, () => this.settings);
    this.memberStores = new Map();
    for (const m of this.settings.members) {
      const id = m.id;
      this.memberStores.set(
        id,
        new MemberStore(this.app, () => this.settings, () => this.settings.members.find((x) => x.id === id) ?? m)
      );
    }
  }

  /** タスクの持ち主に応じたストア（自分 / メンバー） */
  storeFor(owner: string | null | undefined): BlockTaskStore {
    if (!owner) return this.store;
    return this.memberStores.get(owner) ?? this.store;
  }

  /** storeFor と同じ（旧リスト形式を廃止する前は「ブロック形式なら」の絞り込みだった） */
  blockStoreFor(owner: string | null | undefined): BlockTaskStore {
    return this.storeFor(owner);
  }

  memberOf(owner: string | null | undefined) {
    return owner ? this.settings.members.find((m) => m.id === owner) ?? null : null;
  }

  /** 自分のストア（旧リスト形式を廃止する前は「ブロック形式なら」の絞り込みだった） */
  blockStore(): BlockTaskStore {
    return this.store;
  }

  /** 開いているタイムラインビュー（無ければ null） */
  getTimelineView(): DayTimelineView | null {
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_DAY_TIMELINE)[0];
    const view = leaf?.view;
    return view instanceof DayTimelineView ? view : null;
  }

  /** その日のノートを旧形式から変換する（ビューのバナーから呼ばれる） */
  async migrateNoteFor(date: Date): Promise<void> {
    const file = this.store.getFile(date);
    if (!file) return;
    await this.migrateFile(file);
  }

  private async migrateFile(file: TFile): Promise<void> {
    try {
      const count = await migrateNote(this.app, file, this.settings);
      new Notice(
        count > 0 ? `${count} 件の予定をタスクブロックに変換しました` : "変換する予定がありません"
      );
    } catch (e) {
      console.error(e);
      new Notice("変換できませんでした: " + String(e));
    }
  }

  /** カーソル行から上に向かって、タスクにできる見出しを探す */
  private findHeadingForCursor(editor: Editor): number | null {
    const level = this.settings.taskHeadingLevel;
    const re = new RegExp(`^#{${level}}\\s+\\S`);
    for (let l = editor.getCursor().line; l >= 0; l--) {
      const text = editor.getLine(l);
      if (re.test(text)) return l;
      // より上位の見出しに出会ったら、その外にいる
      const m = /^(#{1,6})\s/.exec(text);
      if (m && m[1].length < level) return null;
    }
    return null;
  }

  /** 見出しの直下にメタ行を入れてタスクにする */
  private insertMetaLine(editor: Editor, headingLine: number): void {
    const hasNext = headingLine + 1 < editor.lineCount();
    const next = hasNext ? editor.getLine(headingLine + 1) : "";
    if (parseMetaLine(next)) {
      new Notice("この見出しはすでにタスクです");
      return;
    }
    const s = this.settings;
    const meta = renderMetaLine(
      { id: newBlockId(), title: "", start: null, end: null, done: false, note: "" },
      {
        headingLevel: s.taskHeadingLevel,
        rootHeading: s.taskRootHeading,
        useCheckbox: s.useCheckbox,
        mirrorTitle: false,
      }
    );
    if (hasNext) {
      editor.replaceRange(meta + "\n", { line: headingLine + 1, ch: 0 });
    } else {
      const ch = editor.getLine(headingLine).length;
      editor.replaceRange("\n" + meta, { line: headingLine, ch });
    }
    new Notice("タスクにしました（時刻はタイムラインから設定できます）");
  }

  onunload(): void {
    // ビューは Obsidian 側で復元できるよう、ここでは detach しない
    document.body.querySelector(".dt-alert-host")?.remove();
  }

  /** タイムラインビューを開く（既にあればそれを前面に） */
  async activateView(): Promise<void> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_DAY_TIMELINE)[0] ?? null;
    if (!leaf) {
      const loc = this.settings.viewLocation;
      leaf =
        loc === "right"
          ? workspace.getRightLeaf(false)
          : loc === "left"
            ? workspace.getLeftLeaf(false)
            : workspace.getLeaf("tab");
      if (!leaf) {
        new Notice("タイムスケジュールのビューを開けませんでした");
        return;
      }
      await leaf.setViewState({ type: VIEW_TYPE_DAY_TIMELINE, active: true });
    }
    void workspace.revealLeaf(leaf);
  }

  /** 定期タスクの管理画面を開く（既にあればそれを前面に） */
  async activateRecurringView(): Promise<void> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_RECURRING)[0] ?? null;
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: VIEW_TYPE_RECURRING, active: true });
    }
    void workspace.revealLeaf(leaf);
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<DayTimelineSettings> | null;
    const before = loaded?.settingsVersion ?? 0;
    this.settings = migrateSettings(loaded ?? {});
    // 旧版から移行したときは、移行後の値を書き戻しておく
    if (loaded && before !== this.settings.settingsVersion) await this.saveData(this.settings);
  }

  /**
   * 設定ファイルが外部（同期）で書き換えられたとき（Obsidian 1.5.7 以降が呼ぶ）。
   * 読み直して、定期タスクの帳簿だけはこの端末の記録と合わせる（片方の記録が消えて同じ回を二重に入れないように）
   */
  async onExternalSettingsChange(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<DayTimelineSettings> | null;
    if (!loaded) return;
    const local = this.settings.recurringInstances;
    const next = migrateSettings(loaded);
    const changed = mergeRecurringInstances(next.recurringInstances, local) > 0;
    this.settings = next;
    // こちらにしか無い記録があれば書き戻す（相手の端末にも届くように）
    if (changed) await this.saveData(this.settings);
    this.createStore();
    for (const v of this.timelineViews()) v.rebuild();
  }

  /** 設定ファイルにある定期タスクの帳簿を、メモリ上の帳簿に取り込む（同期の通知が来ていない場合の保険） */
  async mergeRecurringLedgerFromDisk(): Promise<void> {
    try {
      const loaded = (await this.loadData()) as Partial<DayTimelineSettings> | null;
      if (!loaded) return;
      const disk = migrateSettings(loaded).recurringInstances;
      mergeRecurringInstances(this.settings.recurringInstances, disk);
    } catch (e) {
      console.error(e);
    }
  }

  /** 設定を保存するだけ（ビューは作り直さない）。ビュー側の表示切替などに使う */
  async persistSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  // ---------- プロジェクト（大きなタスク） ----------

  /** プロジェクトノートを開く */
  async openProject(linktext: string): Promise<void> {
    await this.projects?.open(linktext);
  }

  // ---------- 実績の計測（ストップウォッチ） ----------

  /** タスクの実績の計測を開始する。別のタスクを計測中なら、それを記録してから始める */
  async startTaskTracking(date: Date, task: Task): Promise<void> {
    const store = this.blockStoreFor(task.owner);
    if (!store) {
      new Notice("実績の計測はタスクブロック形式のときだけ使えます");
      return;
    }
    if (this.settings.tracking) await this.stopTaskTracking(true);
    // ブロックID が無いタスクにはこのタイミングで付ける（計測中に編集されても追えるように）
    const link = await store.linkTo(date, task);
    const blockId = link?.split("#^")[1];
    if (!blockId) {
      new Notice("計測を開始できませんでした（タスクが見つかりません）");
      return;
    }
    this.settings.tracking = {
      date: dateKey(date),
      owner: task.owner ?? null,
      blockId,
      title: stripTags(task.title) || "(無題)",
      startMin: nowMinutes(),
    };
    await this.persistSettings();
    new Notice(`計測開始: ${this.settings.tracking.title}`);
    for (const v of this.timelineViews()) v.renderTracking();
  }

  /** 計測を終える。record = true なら経過時間をタスクの実績に追記する */
  async stopTaskTracking(record: boolean): Promise<void> {
    const tr = this.settings.tracking;
    if (!tr) return;
    this.settings.tracking = null;
    await this.persistSettings();
    for (const v of this.timelineViews()) v.renderTracking();
    if (!record) {
      new Notice("計測をやめました（実績には記録していません）");
      return;
    }
    try {
      const store = this.blockStoreFor(tr.owner);
      if (!store) return;
      const [y, m, d] = tr.date.split("-").map(Number);
      const date = new Date(y, (m ?? 1) - 1, d ?? 1);
      // 日をまたいだ場合は、開始した日の終わり（24:00）までを実績にする
      const sameDay = dateKey(new Date()) === tr.date;
      let start = tr.startMin;
      let end = sameDay ? nowMinutes() : 1440;
      if (end <= start) end = Math.min(start + 1, 1440);
      if (end <= start) start = end - 1;
      const day = await store.load(date);
      const task = day.tasks.find((t) => t.blockId === tr.blockId);
      if (!task) {
        new Notice("計測していたタスクが見つからず、実績を記録できませんでした");
        return;
      }
      const ok = await store.update(date, task, {
        title: task.title,
        start: task.start,
        end: task.end,
        done: task.done,
        actual: [...task.actual, { start, end }],
      });
      if (ok) {
        new Notice(`実績 ${minutesToHHMM(start)} - ${minutesToHHMM(end)} を記録しました: ${tr.title}`);
      } else {
        new Notice("実績を記録できませんでした。ノートが変更された可能性があります。");
      }
    } catch (e) {
      console.error(e);
      new Notice("実績を記録できませんでした: " + String(e));
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.createStore();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_DAY_TIMELINE)) {
      const view = leaf.view;
      if (view instanceof DayTimelineView) view.rebuild();
    }
  }
}
