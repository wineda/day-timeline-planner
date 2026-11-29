/**
 * タイムラインビューの左サイドバー（パネル）: 「Inbox・時刻なし」の一覧と本日のサマリー。
 * DayTimelineView のミックスイン（view.ts の末尾で合成）。this はビュー自身
 */
import { Notice, moment, setIcon } from "obsidian";
import { Task, isScheduled } from "./model";
import { TaskModal } from "./modal";
import { projectDisplayName } from "./project";
import { iconName } from "./icons";
import { INBOX_DATE } from "./store";
import {
  addDays,
  clamp,
  dateKey,
  errorText,
  minutesToHHMM,
  nowMinutes,
  startOfDay,
} from "./util";
import type { DayTimelineView } from "./view";
import {
  MAX_SUMMARY_SEGMENTS,
  RESCHEDULE_LOOKBACK_DAYS,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  WEEKDAY_JA,
  countedSteps,
  dayStats,
  hmm,
  stepStats,
  summaryMessage,
} from "./view-shared";

export class SidebarMixin {
  /** Inbox パネルに出すタスク: 未完了のもの（完了してもノートには残る） */
  inboxVisible(this: DayTimelineView, tasks: Task[]): Task[] {
    return tasks.filter((t) => !t.done);
  }

  /** Inbox だけ読み直す（コマンドから追加したときなど） */
  async reloadInbox(this: DayTimelineView): Promise<void> {
    const inbox = this.plugin.inbox;
    if (!inbox || !this.inboxEl) return;
    this.inboxTasks = this.plugin.settings.showInbox
      ? this.inboxVisible((await inbox.load(INBOX_DATE)).tasks)
      : [];
    this.renderInbox();
  }

  /**
   * 左サイドバーのパネル。上から「Inbox・時刻なし」の一覧、本日のサマリー。
   * タブは無く、セクションごとに見出しのクリックで畳める（記憶される）
   */
  renderInbox(this: DayTimelineView): void {
    const s = this.plugin.settings;
    const inbox = this.plugin.inbox;
    this.inboxEl.empty();
    const showInbox = !!inbox && s.showInbox;
    const reschedule = this.rescheduleGroups(); // 設定「時刻なしのタスクを一覧に出す」がオフなら空
    const showTasks = showInbox || s.showUnscheduledTray;
    // 本日のサマリーは一番下に常に出す（他が無くても、これだけでパネルを出す）
    const showSummary = s.showTodaySummary && !!this.plugin.blockStore();
    const visible = showTasks || showSummary;
    this.summaryEl = null;
    this.inboxEl.toggleClass("is-visible", visible);
    // 狭い画面の切替ボタンは、パネルに出すものがあるときだけ出す
    this.paneEl.toggleClass("is-available", visible);
    if (!visible && this.narrowPane === "panel") {
      // パネルに出すものが無くなったら、真っ白にならないようタイムラインへ戻す
      this.narrowPane = "timeline";
      this.applyNarrowClasses();
    }
    if (!visible) return;

    const today = startOfDay(new Date());
    const inboxTasks = showInbox ? this.inboxTasks : [];
    const waiting = reschedule.reduce((n, g) => n + g.tasks.length, 0) + inboxTasks.length;
    const overdue = reschedule.some((g) => g.date < today);

    // 狭い画面でパネルを全面表示しているときは、畳まず幅も固定しない
    const narrowPanel = this.isNarrow && this.narrowPane === "panel";
    const collapsed = s.inboxCollapsed && !narrowPanel;
    this.inboxEl.toggleClass("is-collapsed", collapsed);
    this.applySidebarWidth(collapsed || narrowPanel ? null : s.sidebarWidth);
    if (!collapsed && !narrowPanel) this.attachSidebarResize();

    const doToggle = () => {
      s.inboxCollapsed = !s.inboxCollapsed;
      void this.plugin.persistSettings();
      this.renderInbox();
    };
    const toggleButton = (parent: HTMLElement) => {
      const b = this.iconButton(
        parent,
        collapsed ? "panel-left-open" : "panel-left-close",
        collapsed ? "パネルを開く" : "パネルを畳む",
        doToggle
      );
      b.addClass("dt-inbox-toggle");
    };

    if (collapsed) {
      // 細い帯: 開くボタンと縦書きの見出し、待っているタスクの件数
      const head = this.inboxEl.createDiv("dt-inbox-head");
      toggleButton(head);
      const label = head.createSpan({ cls: "dt-inbox-label", text: "パネル" });
      label.onclick = doToggle;
      if (showTasks) {
        const count = head.createSpan({ cls: "dt-inbox-count", text: String(waiting) });
        count.toggleClass("has-overdue", overdue);
        count.setAttr(
          "aria-label",
          overdue ? "過去に取り残された時刻なしタスクがあります" : "Inbox・時刻なしのタスクの件数"
        );
      }
      return;
    }
    if (narrowPanel) {
      // パネルを全面表示中はツールバー（タイムライン⇄パネルの切替ごと）が隠れているので、
      // 同じ切替セグメントをツールバーと同じ左端に出す（パネル側がアクティブ）。
      // 位置・大きさをそろえておくと、面を行き来しても指を動かさずに押せる
      const head = this.inboxEl.createDiv("dt-inbox-head");
      const seg = head.createDiv("dt-pane");
      seg.addClass("is-available", "dt-inbox-toggle");
      const btns = this.buildPaneSegmentButtons(seg);
      btns.panel.addClass("is-active");
      btns.timeline.setAttr("aria-pressed", "false");
      btns.panel.setAttr("aria-pressed", "true");
      head.createSpan({ cls: "dt-inbox-label", text: "パネル" });
    }

    const body = this.inboxEl.createDiv("dt-inbox-body");
    // 最初のセクションの見出しに「畳む」ボタンを置く（全面表示中は切替セグメントが代わり）
    let lead: ((host: HTMLElement) => void) | undefined = narrowPanel ? undefined : toggleButton;
    if (showTasks) {
      const sec = this.renderSection(body, {
        title: "Inbox・時刻なし",
        count: waiting,
        overdue,
        collapsed: s.sidebarTasksCollapsed,
        tip: "日付や時刻を決めていないタスク。タイムラインへドラッグで予定に",
        onToggle: () => {
          s.sidebarTasksCollapsed = !s.sidebarTasksCollapsed;
          void this.plugin.persistSettings();
          this.renderInbox();
        },
        lead,
        actions: (host) => {
          this.iconButton(host, "plus", "タスクを追加（日付未定 / 時刻なし）", () => this.openWaitingAddModal());
          if (showInbox) {
            this.iconButton(host, "file-text", "Inbox のノートを開く", () =>
              void inbox?.ensureFile(INBOX_DATE).then((f) => this.app.workspace.getLeaf("tab").openFile(f))
            );
          }
        },
      });
      if (sec) this.renderTaskList(sec, reschedule, inboxTasks);
      lead = undefined;
    }
    if (lead) {
      // サマリーだけのとき: 畳むボタンと「今日のノートを開く」だけの見出し
      const head = body.createDiv("dt-section-head is-plain");
      const leadEl = head.createSpan("dt-section-lead");
      lead(leadEl);
      head.createSpan({ cls: "dt-section-title", text: "本日のサマリー" });
      const actions = head.createDiv("dt-section-actions");
      this.iconButton(actions, "file-text", "今日のノートを開く", () => void this.openNote(today));
    }
    if (showSummary) {
      this.summaryEl = this.inboxEl.createDiv("dt-summary");
      this.renderSummary();
    }
  }

  /** パネルのセクション（見出し + 中身）。見出しのクリックで畳む。中身の器を返す（畳んでいれば null） */
  renderSection(
    this: DayTimelineView,
    parent: HTMLElement,
    o: {
      title: string;
      count: number;
      /** 過去に取り残しがある（件数に赤い点を付ける） */
      overdue?: boolean;
      collapsed: boolean;
      tip: string;
      onToggle: () => void;
      /** 見出しの左端に置くもの（パネルを畳むボタン） */
      lead?: (host: HTMLElement) => void;
      /** 見出しの右端の操作ボタン */
      actions?: (host: HTMLElement) => void;
    }
  ): HTMLElement | null {
    const sec = parent.createDiv("dt-section");
    sec.toggleClass("is-collapsed", o.collapsed);
    const head = sec.createDiv({
      cls: "dt-section-head",
      attr: { role: "button", tabindex: "0", "aria-expanded": String(!o.collapsed) },
    });
    head.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        o.onToggle();
      }
    });
    // 見出しの中のボタンのクリックは開閉に使わない
    const stop = (el: HTMLElement) => {
      el.addEventListener("click", (e) => e.stopPropagation());
      el.addEventListener("pointerdown", (e) => e.stopPropagation());
    };
    if (o.lead) {
      const leadEl = head.createSpan("dt-section-lead");
      stop(leadEl);
      o.lead(leadEl);
    }
    const chevron = head.createSpan("dt-section-chevron");
    setIcon(chevron, o.collapsed ? "chevron-right" : "chevron-down");
    head.createSpan({ cls: "dt-section-title", text: o.title });
    const count = head.createSpan({ cls: "dt-inbox-count", text: String(o.count) });
    count.toggleClass("has-overdue", !!o.overdue);
    head.setAttr(
      "aria-label",
      [
        `${o.title}: ${o.count} 件`,
        o.overdue ? "過去に取り残された時刻なしタスクがあります" : "",
        o.tip,
        o.collapsed ? "クリックで開く" : "クリックで畳む",
      ]
        .filter(Boolean)
        .join("\n")
    );
    head.addEventListener("click", () => o.onToggle());
    if (o.actions) {
      const actions = head.createDiv("dt-section-actions");
      stop(actions);
      o.actions(actions);
    }
    if (o.collapsed) return null;
    return sec.createDiv("dt-section-body");
  }

  /**
   * 「Inbox・時刻なし」の一覧。過去に取り残した時刻なし（赤い日付）→ 表示中の日の時刻なし（日付）→
   * 日付未定（Inbox。「未定」）の順に 1 行 1 タスクで並べる。
   * 旧・タイムライン上部の「未スケジュール」トレイと、Inbox / 再スケジュールのタブの置き換え
   */
  renderTaskList(
    this: DayTimelineView,
    parent: HTMLElement,
    groups: { date: Date; tasks: Task[] }[],
    inboxTasks: Task[]
  ): void {
    const list = parent.createDiv("dt-inbox-list");
    const today = startOfDay(new Date());
    if (!groups.length && !inboxTasks.length) {
      list.createSpan({
        cls: "dt-tray-empty",
        text: "日付や時刻を決めていないタスクがここに並びます。＋ で追加、タイムラインへドラッグで予定に。",
      });
      return;
    }
    const chipBase = (t: Task, undated: boolean) => {
      const chip = list.createDiv("dt-tray-chip dt-inbox-chip");
      chip.toggleClass("is-undated", undated);
      chip.toggleClass("is-done", t.done);
      const color = this.taskColor(t);
      if (color) {
        const dot = chip.createSpan("dt-tray-color");
        dot.style.background = color;
      }
      const box = chip.createDiv("dt-tray-check");
      setIcon(box, iconName(t.done ? "check-square" : "square"));
      return { chip, box };
    };
    for (const g of groups) {
      for (const t of g.tasks) {
        const { chip, box } = chipBase(t, false);
        box.addEventListener("click", (e) => {
          e.stopPropagation();
          void this.commitUpdate(g.date, t, { ...this.draftOf(t), done: !t.done });
        });
        const dateEl = chip.createSpan({
          cls: "dt-project-child-date is-unscheduled",
          text: `${g.date.getMonth() + 1}/${g.date.getDate()}`,
        });
        // 過去の取り残しは赤系で目立たせる
        if (g.date < today) dateEl.addClass("is-overdue");
        const owner = this.ownerName(t);
        if (owner) chip.createSpan({ cls: "dt-owner-label", text: owner });
        chip.createSpan({ cls: "dt-tray-title", text: this.displayTitle(t) });
        chip.setAttr(
          "aria-label",
          [
            t.title || "(無題)",
            `${moment(g.date).format("M月D日 (ddd)")}（時刻は未定）`,
            t.doneCondition ? `完了条件: ${t.doneCondition}` : "",
            t.preview,
            "タイムラインへドラッグで時刻を割り当て。クリックで編集、右クリックでメニュー",
          ]
            .filter(Boolean)
            .join("\n")
        );
        this.attachTrayInteractions(chip, g.date, t);
      }
    }
    for (const t of inboxTasks) {
      const { chip, box } = chipBase(t, true);
      box.addEventListener("click", (e) => {
        e.stopPropagation();
        void this.commitInboxUpdate(t, { ...this.draftOf(t), done: !t.done });
      });
      chip.createSpan({ cls: "dt-project-child-date is-undated", text: "未定" });
      chip.createSpan({ cls: "dt-tray-title", text: this.displayTitle(t) });
      if (t.project) {
        // プロジェクトへのリンク
        const link = t.project;
        const badge = chip.createSpan({ cls: "dt-inbox-project", text: projectDisplayName(link) });
        // クリックでノートを開く。Ctrl/Cmd + クリックならポップアップでプレビュー
        badge.addEventListener("pointerdown", (ev) => ev.stopPropagation());
        badge.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (ev.ctrlKey || ev.metaKey) this.showProjectPreview(badge, link, ev);
          else void this.plugin.openProject(link);
        });
      }
      chip.setAttr(
        "aria-label",
        [
          t.title || "(無題)",
          "日付未定（Inbox）",
          t.doneCondition ? `完了条件: ${t.doneCondition}` : "",
          t.preview,
          "タイムラインへドラッグでその日の予定に。クリックで編集、右クリックでメニュー",
        ]
          .filter(Boolean)
          .join("\n")
      );
      this.attachInboxInteractions(chip, t);
    }
  }

  /**
   * 「Inbox・時刻なし」の ＋ からのタスク追加。日付を空のまま保存すると日付未定（Inbox）、
   * 日付を選ぶとその日へ（時刻を空にすれば時刻なしのまま）。日付を選ばずに時刻だけ入れたら表示中の日へ
   */
  openWaitingAddModal(this: DayTimelineView): void {
    const inbox = this.plugin.inbox;
    if (!inbox) {
      this.openCreateModal(this.date, null, null);
      return;
    }
    const s = this.plugin.settings;
    const dayLabel = moment(this.date).format("M月D日");
    new TaskModal(this.app, {
      mode: "create",
      initial: { title: "", start: null, end: null, done: false },
      snapMinutes: s.snapMinutes,
      allowUnscheduled: true,
      dateLabel: "日付未定",
      dateField: {
        value: null,
        allowEmpty: true,
        hint: "空のままなら日付を決めずに Inbox に登録します",
      },
      unscheduledHint: `時刻なし — 日付を選べばその日の時刻なしのタスクに、空なら Inbox に入ります（時刻を入れると ${dayLabel} に登録）`,
      tagChoices: s.tagColors,
      reminderDefault: s.reminderDefaultMinutes,
      trackers: s.trackers,
      ...this.projectOptions(),
      onSubmit: async (data, dateSel) => {
        // 日付を選んだらその日へ。選ばずに時刻だけ入れたら表示中の日へ
        const to = dateSel ?? (data.start !== null && data.end !== null ? this.date : null);
        if (to) {
          await this.commitCreate(to, data);
          return;
        }
        try {
          await inbox.create(INBOX_DATE, { ...data, start: null, end: null });
          new Notice("Inbox に追加しました");
        } catch (e) {
          console.error(e);
          new Notice("Inbox に追加できませんでした: " + errorText(e));
        }
        await this.reloadInbox();
      },
    }).open();
  }

  /**
   * サイドバーの幅の上限。タイムラインが潰れないようビュー幅の6割までとしつつ、
   * デスクトップなど広い画面では最大 800px まで広げられる（狭い画面でも従来の 480px は保証）
   */
  maxSidebarWidth(this: DayTimelineView): number {
    const w = this.contentEl.clientWidth;
    if (!w) return SIDEBAR_MAX_WIDTH;
    return clamp(Math.round(w * 0.6), 480, SIDEBAR_MAX_WIDTH);
  }

  /** サイドバーの幅を反映する（null なら CSS の既定 = 畳んだ状態に任せる） */
  applySidebarWidth(this: DayTimelineView, width: number | null): void {
    if (width === null) {
      this.inboxEl.style.width = "";
      this.inboxEl.style.flexBasis = "";
      return;
    }
    const w = clamp(width, SIDEBAR_MIN_WIDTH, this.maxSidebarWidth());
    this.inboxEl.style.width = w + "px";
    this.inboxEl.style.flexBasis = w + "px";
  }

  /** サイドバーの右端をドラッグして幅を変えるハンドル */
  attachSidebarResize(this: DayTimelineView): void {
    const grip = this.inboxEl.createDiv({
      cls: "dt-sidebar-resize",
      attr: { "aria-label": "ドラッグで幅を変更" },
    });
    grip.addEventListener("pointerdown", (e: PointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const startW = this.inboxEl.getBoundingClientRect().width;
      const startX = e.clientX;
      const maxW = this.maxSidebarWidth();
      let w = startW;
      this.startDrag(grip, e, {
        onMove: (_dy, ev) => {
          w = clamp(startW + (ev.clientX - startX), SIDEBAR_MIN_WIDTH, maxW);
          this.applySidebarWidth(w);
        },
        onEnd: (moved) => {
          if (!moved) return;
          this.plugin.settings.sidebarWidth = Math.round(w);
          void this.plugin.persistSettings();
        },
        onCancel: () => this.applySidebarWidth(this.plugin.settings.sidebarWidth),
      });
    });
  }

  /** 「Inbox・時刻なし」の一覧に出す時刻なしタスク: 表示中の日の時刻を決めていないタスクに加えて、
   * 表示範囲の外（過去 RESCHEDULE_LOOKBACK_DAYS 日以内）に取り残された時刻なしタスク。
   * 週をまたいでも取り残しが消えないようにする。いずれも日付順 */
  rescheduleGroups(this: DayTimelineView): { date: Date; tasks: Task[] }[] {
    const s = this.plugin.settings;
    if (!s.showUnscheduledTray) return [];
    const visible = this.columns
      .map((c) => ({ date: c.date, tasks: this.dataFor(c.date).tasks.filter((t) => !isScheduled(t)) }))
      .filter((g) => g.tasks.length > 0);
    // 過去の取り残しを先頭に（古い日付から）。表示中の日は visible 側にだけ出る
    return [...this.pastUnscheduled, ...visible];
  }

  /** 表示範囲の外の過去のノートを読む必要があるか（「Inbox・時刻なし」の一覧の取り残し・本日のサマリー） */
  needsPastDays(this: DayTimelineView): boolean {
    const s = this.plugin.settings;
    if (!this.plugin.blockStore()) return false;
    return s.showUnscheduledTray || s.showTodaySummary;
  }

  /**
   * 表示範囲の外のノートを読む（「Inbox・時刻なし」の一覧の取り残し・本日のサマリー用）。
   * 今日から過去 RESCHEDULE_LOOKBACK_DAYS 日のノートを見る。表示中の日は通常の
   * 読み込みが拾うので除外。古い日付から順に入る
   */
  async loadPastDays(this: DayTimelineView): Promise<Map<string, { date: Date; tasks: Task[] }>> {
    const out = new Map<string, { date: Date; tasks: Task[] }>();
    const store = this.plugin.blockStore();
    if (!store || !this.needsPastDays()) return out;
    const visible = new Set(this.visibleDays().map(dateKey));
    const today = startOfDay(new Date());
    for (let i = RESCHEDULE_LOOKBACK_DAYS; i >= 0; i--) {
      const date = addDays(today, -i);
      const key = dateKey(date);
      if (visible.has(key)) continue;
      if (!store.getFile(date)) continue; // ノートの無い日は読まない
      try {
        out.set(key, { date, tasks: (await store.load(date)).tasks });
      } catch (e) {
        console.error(e);
      }
    }
    return out;
  }

  /** 表示範囲の外に取り残された時刻なしタスク（「Inbox・時刻なし」の一覧用）。
   * 完了・持ち越し済み [>] は「片付いた」ものなので出さない */
  pastUnscheduledFrom(
    this: DayTimelineView,
    past: Map<string, { date: Date; tasks: Task[] }>
  ): { date: Date; tasks: Task[] }[] {
    const s = this.plugin.settings;
    if (!s.showUnscheduledTray) return [];
    const out: { date: Date; tasks: Task[] }[] = [];
    for (const { date, tasks: all } of past.values()) {
      const tasks = all.filter((t) => !isScheduled(t) && !t.done && !t.forwarded);
      if (tasks.length) out.push({ date, tasks });
    }
    return out;
  }

  // ---------- 本日のサマリー（サイドバーの下） ----------

  /** その日のタスク。表示範囲内なら読み込み済みのデータ、範囲外なら過去のノートのキャッシュから。
   * どちらにも無い（ノートが無い・過去 30 日より前で読んでいない）なら null */
  tasksOn(this: DayTimelineView, date: Date): Task[] | null {
    const key = dateKey(date);
    const d = this.data.get(key);
    if (d) return d.tasks;
    return this.pastDays.get(key)?.tasks ?? null;
  }

  /**
   * サイドバーの下の「本日のサマリー」。renderInbox で器（summaryEl）を作り、
   * 30 秒ごとの更新と計測の開始・終了（renderTracking）でも描き直す。
   * 見出しのクリックで1行に畳める（記憶される）
   */
  renderSummary(this: DayTimelineView): void {
    const el = this.summaryEl;
    if (!el) return;
    el.empty();
    const s = this.plugin.settings;
    const today = startOfDay(new Date());
    const all = this.tasksOn(today) ?? [];
    const st = dayStats(all);
    // ステップの消化（今日の自分のタスクに書かれた「- [ ] …」の合計）。タスク数だけだと
    // 「1タスクの中でどこまで進んだか」が見えないので、タスクと並べて出す
    const steps = stepStats(all);
    const collapsed = s.summaryCollapsed;
    const complete = st.total > 0 && st.done === st.total;
    el.toggleClass("is-collapsed", collapsed);
    el.toggleClass("is-complete", complete);

    // 見出し: 「本日 9/2 (水)」。右端は達成の一言（畳んだときは数字だけ）
    const head = el.createDiv("dt-summary-head");
    head.setAttr("aria-label", collapsed ? "クリックで開く" : "クリックで畳む");
    head.createSpan({ cls: "dt-summary-title", text: "本日" });
    head.createSpan({
      cls: "dt-summary-date",
      text: `${today.getMonth() + 1}/${today.getDate()} (${WEEKDAY_JA[today.getDay()]})`,
    });
    const pct = st.ratio === null ? 0 : Math.round(st.ratio * 100);
    head.createSpan({
      cls: "dt-summary-brief",
      text: collapsed
        ? st.total
          ? `タスク ${st.done}/${st.total}` +
            (steps.total ? ` · ステップ ${steps.done}/${steps.total}` : "") +
            `・${pct}%`
          : "タスクなし"
        : summaryMessage(st),
    });
    const chevron = head.createSpan("dt-summary-chevron");
    setIcon(chevron, collapsed ? "chevron-up" : "chevron-down");
    head.addEventListener("click", () => {
      s.summaryCollapsed = !s.summaryCollapsed;
      void this.plugin.persistSettings();
      this.renderSummary();
    });
    if (collapsed) return;

    const body = el.createDiv("dt-summary-body");
    if (!st.total) {
      body.createDiv({
        cls: "dt-summary-empty",
        text: "今日のタスクはまだありません。タイムラインの空き時間をクリックすると追加できます",
      });
    } else {
      // 件数（とステップ）のメーター。バーはタスクごとに区切る
      const mine = all.filter((t) => !t.owner).sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity));
      const own = mine.filter((t) => !t.forwarded);
      const segTip = (t: Task) =>
        [
          this.displayTitle(t),
          (isScheduled(t) ? `${minutesToHHMM(t.start)} - ${minutesToHHMM(t.end)}（${hmm(t.end - t.start)}）` : "時刻未定") +
            (t.done ? " · 完了" : ""),
        ].join("\n");
      this.summaryMeter(
        body,
        "タスク",
        own.map((t) => ({ weight: 1, done: t.done, tip: segTip(t) })),
        `${st.done}/${st.total}`,
        `完了 ${st.done} タスク / 全 ${st.total} タスク（持ち越し済み [>] のタスクは数えません）`
      );
      if (steps.total > 0) {
        // ステップ: タスクをまたいで1ステップ = 1区切り。区切りにマウスを乗せると「タスク名 / ステップ」
        //（持ち越し済み [>] のタスクはチェック済みのステップだけ。stepStats と同じ数え方）
        this.summaryMeter(
          body,
          "ステップ",
          mine.flatMap((t) =>
            countedSteps(t).map((sp) => ({
              weight: 1,
              done: sp.done,
              tip: `${this.displayTitle(t)}\n${sp.text}${sp.done ? " · 完了" : ""}`,
            }))
          ),
          `${steps.done}/${steps.total}`,
          `チェック済み ${steps.done} ステップ / 全 ${steps.total} ステップ（今日のタスクに書いた「- [ ] …」の合計。持ち越し済み [>] はチェック済みだけ）`
        );
      }
      // 残量（件数）。「%」より「あと 3 件」のほうが見通しが立つ
      const remain = st.total - st.done;
      const parts: string[] = [];
      const remainSteps = steps.total - steps.done;
      if (remain > 0) parts.push(`あと ${remain} タスク`);
      if (remainSteps > 0) parts.push(`ステップ あと ${remainSteps}`);
      if (parts.length) body.createDiv({ cls: "dt-summary-line", text: parts.join("　") });
    }
    this.renderSummaryNext(body, today, all);
  }

  /**
   * サマリーのメーター1本（ラベル・バー・値・%）。
   * バーはタスクごとの区切り（縦線）入りで、幅は weight に比例（件数なら 1、時間なら予定の分）。
   * 完了したタスクを左に寄せて塗るので、塗りの境目が完了 / 未完了の境目と一致し、
   * 残りの区切りで「大きいタスクがいくつ残っているか」も見える。区切りにマウスを乗せるとそのタスク名
   */
  summaryMeter(
    this: DayTimelineView,
    parent: HTMLElement,
    label: string,
    segments: { weight: number; done: boolean; tip: string }[],
    value: string,
    tip: string
  ): void {
    const total = segments.reduce((n, sg) => n + sg.weight, 0);
    const done = segments.reduce((n, sg) => n + (sg.done ? sg.weight : 0), 0);
    const pct = total > 0 ? Math.round(clamp(done / total, 0, 1) * 100) : 0;
    const row = parent.createDiv("dt-summary-meter");
    row.setAttr("aria-label", tip);
    row.toggleClass("is-complete", total > 0 && pct >= 100);
    row.createSpan({ cls: "dt-summary-meter-label", text: label });
    const bar = row.createDiv("dt-summary-bar");
    const ordered = [...segments.filter((sg) => sg.done), ...segments.filter((sg) => !sg.done)];
    if (ordered.length <= MAX_SUMMARY_SEGMENTS) {
      for (const sg of ordered) {
        const seg = bar.createDiv("dt-summary-seg");
        seg.style.flexGrow = String(sg.weight);
        seg.toggleClass("is-done", sg.done);
        seg.setAttr("aria-label", sg.tip);
      }
    } else {
      // 区切りが多すぎると線だけになるので、1本の棒として塗る
      const fill = bar.createDiv("dt-summary-seg is-done is-plain");
      fill.style.flex = `0 0 ${pct}%`;
    }
    row.createSpan({ cls: "dt-summary-meter-value", text: value });
    row.createSpan({ cls: "dt-summary-meter-pct", text: `${pct}%` });
  }

  /**
   * 今日の未完了タスクから「いま取り組む1件」を選ぶ: 現在時刻にかかっているもの → これから始まるもの →
   * 時刻を過ぎて残っているもの → 時刻未定、の順
   */
  pickFocusTask(this: DayTimelineView, undone: Task[]): { task: Task; label: string; kind: string } | null {
    if (!undone.length) return null;
    const now = nowMinutes();
    const scheduled = undone.filter(isScheduled).sort((a, b) => a.start - b.start || a.end - b.end);
    const current = scheduled.find((t) => t.start <= now && now < t.end);
    const upcoming = scheduled.find((t) => t.start > now);
    if (current) return { task: current, label: "いま", kind: "now" };
    if (upcoming) return { task: upcoming, label: "次", kind: "next" };
    if (scheduled.length) return { task: scheduled[0], label: "未了", kind: "overdue" };
    return { task: undone[0], label: "未定", kind: "unscheduled" };
  }

  /**
   * 「いま / 次にやる1件」の行。現在時刻にかかっている未完了タスク → これから始まるタスク →
   * 予定の時刻を過ぎて残っているタスク → 時刻未定のタスク、の順で1件だけ出す。
   * チェックで完了、▶ で実績の計測を開始、クリックで編集、右クリックでメニュー
   */
  renderSummaryNext(this: DayTimelineView, parent: HTMLElement, today: Date, all: Task[]): void {
    const undone = all.filter((t) => !t.owner && !t.done && !t.forwarded);
    const pick = this.pickFocusTask(undone);
    if (!pick) return;
    const { task, label, kind } = pick;
    const t = task;
    const row = parent.createDiv("dt-summary-next");
    row.addClass(`is-${kind}`);
    const box = row.createDiv("dt-tray-check");
    setIcon(box, iconName("square"));
    box.setAttr("aria-label", "完了にする");
    box.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.commitUpdate(today, t, { ...this.draftOf(t), done: true });
    });
    row.createSpan({ cls: "dt-summary-next-label", text: label });
    if (isScheduled(t)) row.createSpan({ cls: "dt-summary-next-time", text: minutesToHHMM(t.start) });
    row.createSpan({ cls: "dt-summary-next-title", text: this.displayTitle(t) });
    if (isScheduled(t)) row.createSpan({ cls: "dt-summary-next-dur", text: hmm(t.end - t.start) });
    // ステップ: 「2/4」の小さなバーと、次にやる（最初の未チェックの）ステップ。タスク名だけだと
    // いま何をすればいいかが分からないので、タスクとステップの両方を出す
    const stepsOf = t.steps.filter((sp) => sp.text.trim());
    if (stepsOf.length) {
      const doneSteps = stepsOf.filter((sp) => sp.done).length;
      const nextStep = stepsOf.find((sp) => !sp.done);
      const line = row.createDiv("dt-summary-next-steps");
      const bar = line.createDiv("dt-summary-bar");
      const fill = bar.createDiv("dt-summary-seg is-done is-plain");
      fill.style.flex = `0 0 ${Math.round((doneSteps / stepsOf.length) * 100)}%`;
      line.createSpan({ cls: "dt-summary-next-steps-count", text: `ステップ ${doneSteps}/${stepsOf.length}` });
      if (nextStep) {
        line.createSpan({ cls: "dt-summary-next-steps-sep", text: "·" });
        line.createSpan({ cls: "dt-summary-next-steps-next", text: `次: ${nextStep.text}`, attr: { title: nextStep.text } });
      }
    }
    // 実績の計測（ストップウォッチ）の開始 / 終了。右クリックメニューと同じ操作
    if (this.plugin.blockStoreFor(t.owner)) {
      const tr = this.plugin.settings.tracking;
      const isTracking =
        !!tr && !!t.blockId && tr.blockId === t.blockId && (tr.owner ?? null) === (t.owner ?? null);
      const btn = this.iconButton(
        row,
        isTracking ? "stop-circle" : "play",
        isTracking ? "計測を終了して実績に記録" : "実績の計測を開始",
        () => {
          if (isTracking) void this.plugin.stopTaskTracking(true);
          else void this.plugin.startTaskTracking(today, t);
        }
      );
      btn.addClass("dt-summary-next-play");
      btn.toggleClass("is-tracking", isTracking);
      btn.addEventListener("click", (e) => e.stopPropagation());
    }
    const kindTip = {
      now: "いま取りかかる時間のタスク",
      next: "次に始まるタスク",
      overdue: "予定の時刻を過ぎて残っているタスク",
      unscheduled: "時刻を決めていないタスク",
    }[kind];
    row.setAttr(
      "aria-label",
      [
        t.title || "(無題)",
        isScheduled(t) ? `${minutesToHHMM(t.start)} - ${minutesToHHMM(t.end)}` : "",
        kindTip,
        stepsOf.length ? `ステップ ${stepsOf.filter((sp) => sp.done).length}/${stepsOf.length}` : "",
        t.doneCondition ? `完了条件: ${t.doneCondition}` : "",
        "クリックで編集、右クリックでメニュー",
      ]
        .filter(Boolean)
        .join("\n")
    );
    row.addEventListener("click", () => this.openEditModal(today, t));
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.showTaskMenu(today, t, e);
    });
  }
}
