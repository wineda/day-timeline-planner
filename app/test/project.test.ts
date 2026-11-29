/**
 * プロジェクトノートの frontmatter（状態 status の読み取り）。
 * 状態の正は frontmatter の `status`（人が書く。完了 = `status: 完了`）。プラグインはプロジェクトノートに何も書かない
 */
import { beforeEach, describe, expect, it } from "vitest";
import { TFile, TFolder, type App } from "obsidian";
import { FakeVault } from "./fake-vault";
import { DEFAULT_SETTINGS, type DayTimelineSettings } from "../src/settings";
import {
  ProjectStore,
  extractProjectFields,
  frontmatterText,
  frontmatterValueOf,
  isStatusDone,
  readFrontmatterDone,
} from "../src/project";

// ---------- 純関数 ----------

describe("frontmatter の status から完了を読む", () => {
  it("status: 完了 だけを完了とみなす（空白・引用符は除いて比べる）", () => {
    expect(isStatusDone("完了")).toBe(true);
    expect(isStatusDone(" 完了 ")).toBe(true);
    expect(isStatusDone('"完了"')).toBe(true);
    expect(isStatusDone(["完了"])).toBe(true);
    expect(isStatusDone("着手")).toBe(false);
    expect(isStatusDone("未着手")).toBe(false);
    expect(isStatusDone("done")).toBe(false);
    expect(isStatusDone(true)).toBe(false);
    expect(isStatusDone(undefined)).toBe(false);
    expect(frontmatterText(" 着手 ")).toBe("着手");
    expect(frontmatterText("")).toBeNull();
    expect(frontmatterText(3)).toBeNull();
  });

  it("ノートの内容から読む（別の値・未設定・frontmatter の外は進行中）", () => {
    expect(readFrontmatterDone("---\nstatus: 完了\n---\n# A\n")).toBe(true);
    expect(readFrontmatterDone("---\ngroup: 仕事\nstatus: '完了'\n---\n")).toBe(true);
    expect(readFrontmatterDone("---\nstatus: 着手\n---\n")).toBe(false);
    expect(readFrontmatterDone("---\ndone: true\n---\n")).toBe(false); // 旧キーは読まない
    expect(readFrontmatterDone("---\ngroup: 仕事\n---\n")).toBe(false);
    expect(readFrontmatterDone("# A\nstatus: 完了\n")).toBe(false);
    expect(readFrontmatterDone("# A\n- [x] ^dtp-1\n")).toBe(false);
  });

  it("frontmatterValueOf は 1 行の値を返し、無ければ null", () => {
    const c = "---\nstatus: 完了\ntasks_total: 3\n---\n";
    expect(frontmatterValueOf(c, "status")).toBe("完了");
    expect(frontmatterValueOf(c, "tasks_total")).toBe("3");
    expect(frontmatterValueOf(c, "done")).toBeNull();
    expect(frontmatterValueOf("# no fm\n", "status")).toBeNull();
  });
});

describe("プロジェクト自身の期日・チケット・ドキュメント", () => {
  it("期日は frontmatter の due から読み、本文の「- 期日:」行は無視する", () => {
    const f = extractProjectFields("---\nstatus: 着手\ndue: 2026-09-30\n---\n# A\n- 期日: 2026/01/01\n- チケット: redmine#65130\n- ドキュメント: [[設計書]]\n");
    expect(f.due).toBe("2026-09-30");
    expect(f.dueDate).toEqual(new Date(2026, 8, 30));
    expect(f.ticket).toEqual({ tracker: "redmine", id: "65130" });
    expect(f.docs.map((d) => d.target)).toEqual(["設計書"]);
    // due が無ければ空（本文に期日があっても使わない）
    expect(extractProjectFields("# A\n- 期日: 2026-09-30\n").due).toBe("");
    // 引用符付き・日付として読めない値
    expect(extractProjectFields('---\ndue: "2026-10-01"\n---\n').dueDate).toEqual(new Date(2026, 9, 1));
    expect(extractProjectFields("---\ndue: 来月\n---\n")).toMatchObject({ due: "来月", dueDate: null });
  });

  it("frontmatter だけの空ノートも読める", () => {
    expect(extractProjectFields("---\nstatus: 未着手\n---\n")).toEqual({ due: "", dueDate: null, ticket: null, docs: [] });
  });
});

// ---------- ProjectStore（読み取りだけ） ----------

type FM = Record<string, unknown>;

/** frontmatter を「1 行 = 1 キー」で読む簡易 YAML（テスト用） */
function parseFm(content: string): { fm: FM } {
  const lines = content.split("\n");
  if (lines[0] !== "---") return { fm: {} };
  const close = lines.findIndex((l, i) => i > 0 && l === "---");
  const fm: FM = {};
  for (const l of lines.slice(1, close)) {
    const m = /^([^:]+):\s*(.*)$/.exec(l);
    if (!m) continue;
    const v = m[2];
    fm[m[1]] = v === "true" ? true : v === "false" ? false : /^\d+$/.test(v) ? Number(v) : v;
  }
  return { fm };
}

/** vault + metadataCache（frontmatter）の代わり */
function projectApp(vault: FakeVault, folder: string): App {
  const cache = (file: TFile) => {
    const content = vault.files.get(file.path) ?? "";
    const { fm } = parseFm(content);
    return { frontmatter: Object.keys(fm).length ? fm : undefined };
  };
  const base = vault.getAbstractFileByPath.bind(vault);
  vault.getAbstractFileByPath = (path: string) => {
    const f = base(path);
    if (f instanceof TFolder && path === folder) {
      f.children = [...vault.files.keys()]
        .filter((p) => p.startsWith(folder + "/") && !p.slice(folder.length + 1).includes("/"))
        .map((p) => {
          const tf = base(p) as TFile;
          tf.parent = f;
          return tf;
        });
    }
    return f;
  };
  return {
    vault,
    metadataCache: {
      getFileCache: cache,
      getFirstLinkpathDest: () => null,
    },
  } as unknown as App;
}

describe("ProjectStore と frontmatter", () => {
  const FOLDER = "Timeline/Projects";
  let vault: FakeVault;
  let settings: DayTimelineSettings;
  let store: ProjectStore;

  beforeEach(() => {
    vault = new FakeVault();
    vault.folders.add("Timeline");
    vault.folders.add(FOLDER);
    settings = { ...DEFAULT_SETTINGS, folder: "Timeline", projectsFolder: "" };
    store = new ProjectStore(projectApp(vault, FOLDER), () => settings);
  });

  it("一覧の完了は frontmatter の status で決まり、先頭のチェックや旧キー done は見ない", async () => {
    vault.files.set(`${FOLDER}/A.md`, "---\nstatus: 完了\n---\n# A\n- [ ] ^dtp-a\n");
    vault.files.set(`${FOLDER}/B.md`, "# B\n- [x] ^dtp-b\n");
    vault.files.set(`${FOLDER}/C.md`, "---\nstatus: 着手\ngroup: 仕事\n---\n# C\n- [x] ^dtp-c\n");
    vault.files.set(`${FOLDER}/D.md`, "---\ndone: true\nstatus: 未着手\n---\n");
    const list = store.list();
    expect(list.map((r) => [r.name, r.done])).toEqual([
      ["A", true],
      ["B", false],
      ["C", false],
      ["D", false],
    ]);
    expect((await store.selfState(`${FOLDER}/A`))?.done).toBe(true);
    expect((await store.selfState(`${FOLDER}/C`))?.done).toBe(false);
    expect((await store.selfState(`${FOLDER}/D`))?.done).toBe(false);
    expect(await store.selfState(`${FOLDER}/なし`)).toBeNull();
    // 読むだけでノートは書き換えない
    expect(vault.ops).toEqual([]);
  });
});
