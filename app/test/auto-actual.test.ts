/**
 * 完了にしたときの実績の自動記録（タイムラインと「今日のタスク」の埋め込みで共通）
 */
import { describe, expect, it } from "vitest";
import { computeAutoActual } from "../src/auto-actual";
import type { Task } from "../src/model";

function task(key: string, start: number | null, end: number | null, actual: Task["actual"] = []): Task {
  return { key, title: key, start, end, done: false, actual, owner: null } as unknown as Task;
}

describe("computeAutoActual", () => {
  const t = task("a", 540, 600);
  const draft = { title: "a", start: 540, end: 600, done: true };

  it("今日・作業中に完了したら「開始 〜 今」", () => {
    expect(computeAutoActual(t, draft, false, 570, [t])).toEqual([{ start: 540, end: 570 }]);
  });

  it("今日でなければ予定どおり", () => {
    expect(computeAutoActual(t, draft, false, null, [t])).toEqual([{ start: 540, end: 600 }]);
  });

  it("他タスクの実績と重なる分は除く", () => {
    const other = task("b", 570, 600, [{ start: 570, end: 600 }]);
    expect(computeAutoActual(t, draft, false, null, [t, other])).toEqual([{ start: 540, end: 570 }]);
  });

  it("未完了に戻す・もともと完了・実績あり・時刻なしは記録しない", () => {
    expect(computeAutoActual(t, { ...draft, done: false }, false, null, [t])).toBeNull();
    expect(computeAutoActual(t, draft, true, null, [t])).toBeNull();
    expect(computeAutoActual(task("c", 540, 600, [{ start: 540, end: 550 }]), draft, false, null, [])).toBeNull();
    expect(computeAutoActual(task("d", null, null), { ...draft, start: null, end: null }, false, null, [])).toBeNull();
  });
});
