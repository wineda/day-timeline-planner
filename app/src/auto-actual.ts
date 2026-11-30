/**
 * 完了にしたときの実績の自動記録（タイムラインのチェックとホームの「今日のタスク」で共通）。
 * Obsidian に依存しない
 */
import type { Task, TaskDraft } from "./model";
import { subtractActualRanges, type ActualRange } from "./markdown/blocks";

/**
 * 未完了 → 完了にしたときに記録する実績。記録しないときは null。
 * 今日のタスクを作業の前後で完了にしたときは「予定の開始 〜 今」、
 * それ以外（後からまとめてチェックした・別の日のタスク）は「予定どおり」。
 * 同じ日の他タスクの実績と重なる時間帯は除く
 * @param now 今日のタスクなら現在時刻（0:00 からの分）。今日でなければ null
 * @param dayTasks 同じ日のタスク（重なりの除外に使う）
 */
export function computeAutoActual(
  task: Task,
  data: TaskDraft,
  wasDone: boolean,
  now: number | null,
  dayTasks: Task[]
): ActualRange[] | null {
  if (!data.done || wasDone) return null;
  const existing = data.actual !== undefined ? data.actual : task.actual;
  if (existing.length) return null;
  const start = data.start ?? task.start;
  const end = data.end ?? task.end;
  if (start === null || end === null) return null;
  let candidate: ActualRange[] = [{ start, end }];
  if (now !== null && now > start && now <= end + 60) candidate = [{ start, end: Math.min(now, 1440) }];
  const others = dayTasks
    .filter((t) => t.key !== task.key && (t.owner ?? null) === (task.owner ?? null))
    .flatMap((t) => t.actual);
  const clipped = subtractActualRanges(candidate, others);
  // すべて他タスクの実績と重なっていたら、記録しないよりは元の候補を残す（ポップアップで直せる）
  return clipped.length ? clipped : candidate;
}
