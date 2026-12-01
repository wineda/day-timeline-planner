/**
 * 「今日のタスク」の埋め込み（```dtp-today``` コードブロック）。
 * ホームなど任意のノートに、今日の日付ノートのタスクを時刻順に一覧で出す。
 * チェックで完了／未完了を切り替え（タイムラインと同じく実績の自動記録あり）、
 * タイトルでタイムラインのそのタスクへ移動する。日付ノートの書き換えは store を通す
 */
import { MarkdownRenderChild, Notice, TAbstractFile, debounce } from "obsidian";
import type DayTimelinePlugin from "./main";
import type { Task, TaskDraft } from "./model";
import { computeAutoActual } from "./auto-actual";
import { colorForTags } from "./settings";
import { projectDisplayName } from "./project";
import { contrastTextColor, dateKey, errorText, minutesToHHMM, nowMinutes, startOfDay, stripTags } from "./util";

export const TODAY_BLOCK_LANG = "dtp-today";

/** 時刻順（時刻なしは後ろ、元の並びを保つ） */
function byTime(a: Task, b: Task): number {
  const sa = a.start ?? Number.POSITIVE_INFINITY;
  const sb = b.start ?? Number.POSITIVE_INFINITY;
  return sa - sb;
}

export class TodayTasksBlock extends MarkdownRenderChild {
  private date = startOfDay(new Date());
  private tasks: Task[] = [];
  private busy = false;
  private readonly reloadDebounced = debounce(() => void this.reload(), 300, true);

  constructor(
    containerEl: HTMLElement,
    private plugin: DayTimelinePlugin
  ) {
    super(containerEl);
  }

  onload(): void {
    this.containerEl.addClass("dtp-today");
    const onFile = (f: TAbstractFile) => {
      if (f.path === this.plugin.store.pathFor(this.date)) this.reloadDebounced();
    };
    this.registerEvent(this.plugin.app.vault.on("modify", onFile));
    this.registerEvent(this.plugin.app.vault.on("create", onFile));
    this.registerEvent(this.plugin.app.vault.on("delete", onFile));
    // 日付の切り替わりと「今」の強調の更新
    this.registerInterval(
      window.setInterval(() => {
        if (dateKey(startOfDay(new Date())) !== dateKey(this.date)) void this.reload();
        else this.render();
      }, 60_000)
    );
    void this.reload();
  }

  private async reload(): Promise<void> {
    this.date = startOfDay(new Date());
    try {
      const day = await this.plugin.store.load(this.date);
      this.tasks = [...day.tasks].sort(byTime);
    } catch (e) {
      console.error(e);
      this.tasks = [];
    }
    this.render();
  }

  private render(): void {
    const el = this.containerEl;
    el.empty();
    const today = isTodayKey(this.date);
    const now = nowMinutes();

    const head = el.createDiv({ cls: "dtp-today-head" });
    head.createSpan({
      cls: "dtp-today-title",
      text: `今日 ${this.date.getMonth() + 1}/${this.date.getDate()}（${"日月火水木金土"[this.date.getDay()]}）`,
    });
    const meta = head.createSpan({ cls: "dtp-today-meta" });
    const open = this.tasks.filter((t) => !t.done && !t.forwarded);
    meta.appendText(`残り ${open.length}`);
    const link = meta.createEl("a", { cls: "dtp-today-open", text: "開く ›", href: "#" });
    link.setAttr("aria-label", "タイムラインで開く");
    link.addEventListener("click", (ev) => {
      ev.preventDefault();
      void this.openTimeline(null);
    });

    if (!this.tasks.length) {
      el.createDiv({ cls: "dtp-today-empty", text: "今日のタスクはありません" });
      return;
    }

    for (const task of this.tasks) {
      const isNow =
        today && !task.done && task.start !== null && task.end !== null && task.start <= now && now < task.end;
      const row = el.createDiv({ cls: "dtp-today-item" });
      row.toggleClass("is-done", task.done);
      row.toggleClass("is-forwarded", task.forwarded);
      row.toggleClass("is-now", isNow);

      const cb = row.createEl("input", { type: "checkbox", cls: "task-list-item-checkbox dtp-today-check" });
      cb.checked = task.done;
      cb.disabled = task.forwarded;
      cb.addEventListener("click", (ev) => {
        ev.preventDefault();
        void this.toggleDone(task);
      });

      const body = row.createDiv({ cls: "dtp-today-body" });
      const line = body.createDiv({ cls: "dtp-today-line" });
      const title = line.createEl("a", {
        cls: "dtp-today-name",
        text: (task.forwarded ? "▶ " : "") + (stripTags(task.title) || "(無題)"),
        href: "#",
      });
      title.addEventListener("click", (ev) => {
        ev.preventDefault();
        void this.openTimeline(task);
      });
      if (isNow) line.createSpan({ cls: "dtp-today-now", text: "● 今" });
      for (const tag of task.tags) {
        // 色は CSS 変数で渡す。PC は札を塗り、スマホは TickTick と同じく灰色の札 + 色の点（styles.css）
        const chip = line.createSpan({ cls: "dtp-today-tag" });
        chip.createSpan("dtp-today-tag-dot");
        chip.createSpan({ cls: "dtp-today-tag-name", text: tag });
        const color = colorForTags([tag], this.plugin.settings.tagColors);
        if (color) {
          chip.addClass("has-color");
          chip.style.setProperty("--dtp-tag-color", color);
          const fg = contrastTextColor(color);
          if (fg) chip.style.setProperty("--dtp-tag-fg", fg);
        }
      }
      if (task.start !== null) line.createSpan({ cls: "dtp-today-time", text: minutesToHHMM(task.start) });
      if (task.project) {
        const pj = body.createEl("a", { cls: "dtp-today-project", text: projectDisplayName(task.project), href: "#" });
        pj.addEventListener("click", (ev) => {
          ev.preventDefault();
          void this.plugin.openProject(task.project as string);
        });
      }

      // ステップ = 子のチェックボックス（字下げ）
      task.steps.forEach((step, i) => {
        if (!step.text.trim()) return;
        const child = el.createDiv({ cls: "dtp-today-item is-child" });
        child.toggleClass("is-done", step.done);
        const scb = child.createEl("input", { type: "checkbox", cls: "task-list-item-checkbox dtp-today-check" });
        scb.checked = step.done;
        scb.disabled = task.forwarded;
        scb.addEventListener("click", (ev) => {
          ev.preventDefault();
          void this.toggleStep(task, i);
        });
        child.createDiv({ cls: "dtp-today-body" }).createSpan({ cls: "dtp-today-name", text: step.text });
      });
    }
  }

  /** ステップの完了 ⇄ 未完了 */
  private async toggleStep(task: Task, index: number): Promise<void> {
    if (this.busy || task.forwarded) return;
    const steps = task.steps.map((st, i) => (i === index ? { ...st, done: !st.done } : st));
    await this.save(task, { title: task.title, start: task.start, end: task.end, done: task.done, steps });
  }

  /** 完了 ⇄ 未完了。完了にしたときはタイムラインと同じく実績を自動で入れる */
  private async toggleDone(task: Task): Promise<void> {
    if (this.busy || task.forwarded) return;
    let data: TaskDraft = { title: task.title, start: task.start, end: task.end, done: !task.done };
    if (this.plugin.settings.autoRecordActual) {
      const auto = computeAutoActual(task, data, task.done, isTodayKey(this.date) ? nowMinutes() : null, this.tasks);
      if (auto) data = { ...data, actual: auto };
    }
    await this.save(task, data);
  }

  private async save(task: Task, data: TaskDraft): Promise<void> {
    this.busy = true;
    try {
      const ok = await this.plugin.store.update(this.date, task, data);
      if (!ok) new Notice("タスクが見つかりませんでした。ノートが変更された可能性があります。");
    } catch (e) {
      console.error(e);
      new Notice("タスクを保存できませんでした: " + errorText(e));
    } finally {
      this.busy = false;
    }
    await this.reload();
  }

  /** タイムラインを開き、指定があればそのタスクを見せる */
  private async openTimeline(task: Task | null): Promise<void> {
    await this.plugin.activateView();
    const view = this.plugin.getTimelineView();
    if (!view) return;
    if (task) view.revealTask(this.date, task);
    else view.showDate(this.date);
  }
}

function isTodayKey(d: Date): boolean {
  return dateKey(d) === dateKey(startOfDay(new Date()));
}
