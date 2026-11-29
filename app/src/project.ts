/**
 * プロジェクト（大きなタスク）= 1つのノート。
 * 日々のタスクブロックが「- プロジェクト: [[...]]」行でここへリンクし、
 * メモや工程（ステップ）の置き場を1箇所にまとめる。
 */
import { App, Notice, TFile, TFolder, moment, normalizePath } from "obsidian";
import type { DayTimelineSettings } from "./settings";
import type { TicketRef } from "./markdown/blocks";

export interface ProjectRef {
  /** リンクに書く文字列（フォルダ付き・拡張子なし） */
  linktext: string;
  /** 表示名（ファイル名） */
  name: string;
  /** ノート自身が完了か（frontmatter の `status: 完了`。選択肢の絞り込み用。書き込み直後は少し遅れることがある） */
  done?: boolean;
}

// ---------- プロジェクト自身の項目（期日・チケット・ドキュメント） ----------
// 期日は frontmatter の `due`（人が Bases などで書く）。チケット・ドキュメントは子タスクと同じ
// 「- ラベル: 値」の行で、プロジェクトノートの本文に持たせられる。
// 本文先頭のメタ行（`- [ ] ^id`）は要らない。Bases の「New item」で作った frontmatter だけの空ノートも
// そのままプロジェクトノートとして扱う

/** ドキュメント行の1項目（プロジェクトに結びつけた資料へのリンク） */
export interface ProjectDoc {
  /** 開く先（Wikilink のリンク先、または URL） */
  target: string;
  /** 表示名（別名があればそれ、無ければファイル名 / URL） */
  label: string;
  /** http(s) の外部リンクか（ブラウザで開く） */
  external: boolean;
}

/** プロジェクトノート自身が持つ項目 */
export interface ProjectFields {
  /** 期日（frontmatter の `due` に書かれたままの文字列。無ければ ""） */
  due: string;
  /** 期日を日付として読めたもの（読めなければ null） */
  dueDate: Date | null;
  /** チケット（「- チケット: redmine#65130」行）。無ければ null */
  ticket: TicketRef | null;
  /** ドキュメント（「- ドキュメント: [[設計書]] …」行。複数行・複数リンク可） */
  docs: ProjectDoc[];
}

/** 期日のキー（frontmatter。`YYYY-MM-DD`。人が書く） */
export const DUE_KEY = "due";

const TICKET_LINE_RE = /^\s*(?:[-*+]\s+)?(?:\*\*)?チケット(?:\*\*)?\s*[:：]\s*(.*?)\s*$/;
const DOC_LINE_RE = /^\s*(?:[-*+]\s+)?(?:\*\*)?(?:ドキュメント|資料)(?:\*\*)?\s*[:：]\s*(.*?)\s*$/;

/** 期日の値として受け付ける書き方（正は YYYY-MM-DD。手書きの別表記も読む） */
const DUE_FORMATS = [
  "YYYY-MM-DD",
  "YYYY-M-D",
  "YYYY/M/D",
  "YYYY.M.D",
  "YYYY年M月D日",
  "M/D",
  "M月D日",
];

/** 期日の値を日付にする（[[2026-09-15]] のようなリンクも可）。読めなければ null */
export function parseDueDate(v: string): Date | null {
  let t = v.trim();
  const link = /^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/.exec(t);
  if (link) t = (link[1].split("/").pop() ?? link[1]).trim();
  const m = moment(t, DUE_FORMATS, true);
  return m.isValid() ? m.startOf("day").toDate() : null;
}

/** チケットの行なら中身を返す（空でも ""）。違えば null */
export function parseTicketLine(line: string): string | null {
  const m = TICKET_LINE_RE.exec(line);
  return m ? m[1] : null;
}

/** チケットの値（"redmine#65130" / "#65130" / "65130" / "🎫redmine#65130"）を読む */
export function parseTicketValue(v: string): TicketRef | null {
  const t = v.replace(/^🎫/, "").trim();
  if (!t) return null;
  const m = /^([\p{L}\p{N}_.-]*)#(\S+)$/u.exec(t);
  if (m) return { tracker: m[1], id: m[2] };
  if (/^[\p{L}\p{N}_.-]+$/u.test(t)) return { tracker: "", id: t };
  return null;
}

/** ドキュメントの行なら中身を返す（空でも ""）。違えば null */
export function parseDocLine(line: string): string | null {
  const m = DOC_LINE_RE.exec(line);
  return m ? m[1] : null;
}

/** リンク先文字列からドキュメントの表示名（#見出しを除いたファイル名）を作る */
function docLabel(target: string): string {
  const path = target.split("#")[0] || target;
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.md$/, "") || target;
}

/** ドキュメントの値から [[Wikilink]]・[名前](URL)・裸の URL を拾う。どれも無ければ値ごと1件にする */
export function parseDocValue(v: string): ProjectDoc[] {
  const out: ProjectDoc[] = [];
  let rest = v;
  rest = rest.replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_a, target: string, alias?: string) => {
    const t = target.trim();
    if (t) out.push({ target: t, label: (alias ?? "").trim() || docLabel(t), external: false });
    return " ";
  });
  rest = rest.replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (_a, label: string, url: string) => {
    out.push({ target: url, label: label.trim() || url, external: true });
    return " ";
  });
  rest = rest.replace(/https?:\/\/\S+/g, (url) => {
    out.push({ target: url, label: url, external: true });
    return " ";
  });
  // リンクを1つも拾えなかったときだけ、値そのものを1件として扱う（パスの / は触らない）
  if (!out.length) {
    const leftover = rest.replace(/\s+/g, " ").trim();
    if (leftover) out.push({ target: leftover, label: docLabel(leftover), external: false });
  }
  return out;
}

const FENCE_RE = /^\s*(?:```|~~~)/;

/**
 * プロジェクトノートから期日・チケット・ドキュメントを読む。
 * 期日は frontmatter の `due`。チケット・ドキュメントは本文（frontmatter とコードブロックの外なら
 * どこに書いてもよい。チケットは最初の行、ドキュメントは全行分を集める）。
 * 本文の「- 期日:」行は読まない（残っていても無視する）
 */
export function extractProjectFields(content: string): ProjectFields {
  const lines = content.split(/\r?\n/);
  const range = frontmatterRange(lines);
  const start = range ? range.close + 1 : 0;
  const due = frontmatterText(frontmatterValueOf(content, DUE_KEY)) ?? "";
  const dueDate = due ? parseDueDate(due) : null;
  let ticket: TicketRef | null = null;
  const docs: ProjectDoc[] = [];
  let fence = false;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE_RE.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    if (!ticket) {
      const t = parseTicketLine(line);
      if (t !== null) {
        ticket = parseTicketValue(t);
        continue;
      }
    }
    const dv = parseDocLine(line);
    if (dv !== null) docs.push(...parseDocValue(dv));
  }
  return { due, dueDate, ticket, docs };
}

// ---------- frontmatter（状態・進捗） ----------
// プロジェクトの状態は frontmatter の `status`（文字列。Bases のカンバンの列名と同じ）が正。
// 書くのは人（Bases / Task Manager Bases View）で、プラグインは読むだけ（プロジェクトノートには何も書かない）。
// 完了 = `status: 完了`。それ以外の値や未設定は進行中として扱う（着手 / 未着手 の区別はしない）

/** 状態のキー。人が書く */
export const STATUS_KEY = "status";
/** 完了を表す `status` の値 */
export const STATUS_DONE = "完了";
/**
 * frontmatter の値を文字列にする（純関数）。前後の空白と、囲んでいる引用符（`"完了"`）を除く。
 * 配列なら先頭、文字列でなければ null。空も null
 */
export function frontmatterText(v: unknown): string | null {
  if (Array.isArray(v)) v = v[0];
  if (typeof v !== "string") return null;
  let t = v.trim();
  const quoted = /^(["'])(.*)\1$/.exec(t);
  if (quoted) t = quoted[2].trim();
  return t || null;
}

/** frontmatter の `status` の値が「完了」か（空白と引用符を除いて比べる。別の値・未設定は進行中） */
export function isStatusDone(v: unknown): boolean {
  return frontmatterText(v) === STATUS_DONE;
}

/** ノート先頭の frontmatter ブロックの行範囲（開始行と終了行）。無ければ null */
function frontmatterRange(lines: string[]): { open: number; close: number } | null {
  if (lines[0]?.trim() !== "---") return null;
  const close = lines.findIndex((l, i) => i > 0 && (l.trim() === "---" || l.trim() === "..."));
  return close > 0 ? { open: 0, close } : null;
}

/**
 * ノートの内容から frontmatter の 1 行の値（`key: 値` の値の部分）を読む（純関数）。
 * キーが無ければ null。入れ子や複数行の値は扱わない（このプラグインが書くキーは 1 行だけ）
 */
export function frontmatterValueOf(content: string, key: string): string | null {
  const lines = content.split(/\r?\n/);
  const range = frontmatterRange(lines);
  if (!range) return null;
  const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:\\s*(.*?)\\s*$`);
  for (let i = 1; i < range.close; i++) {
    const m = re.exec(lines[i]);
    if (m) return m[1];
  }
  return null;
}

/**
 * ノートの内容から frontmatter の `status` が「完了」かを読む（純関数）。
 * `status: 完了` なら true、それ以外（別の値・未設定・frontmatter なし）は false。
 * メタデータキャッシュの更新を待たずに、書き込み直後のノートでも同じ判定ができるようにするためのもの
 */
export function readFrontmatterDone(content: string): boolean {
  return isStatusDone(frontmatterValueOf(content, STATUS_KEY));
}

/** リンク先文字列から表示名（ファイル名部分）を取り出す */
export function projectDisplayName(linktext: string): string {
  const base = linktext.split("/").pop() ?? linktext;
  return base.replace(/\.md$/, "");
}

/**
 * プロジェクトノートの読み取り。
 * ノートの状態（完了・期間・所属）は人が Bases などで書くもので、プラグインは読むだけ（何も書かない）
 */
export class ProjectStore {
  constructor(
    private app: App,
    private getSettings: () => DayTimelineSettings
  ) {}

  /** プロジェクトノートを置くフォルダ（既定: <フォルダ>/Projects） */
  folder(): string {
    const s = this.getSettings();
    const custom = s.projectsFolder.trim();
    if (custom) return normalizePath(custom);
    return normalizePath((s.folder ? s.folder + "/" : "") + "Projects");
  }

  /** プロジェクトの一覧（フォルダ直下の .md ファイル）。名前順 */
  list(): ProjectRef[] {
    const folder = this.app.vault.getAbstractFileByPath(this.folder());
    if (!(folder instanceof TFolder)) return [];
    const out: ProjectRef[] = [];
    for (const f of folder.children) {
      if (f instanceof TFile && f.extension === "md") {
        out.push({
          linktext: f.path.replace(/\.md$/, ""),
          name: f.basename,
          done: isStatusDone(this.frontmatterOf(f)[STATUS_KEY]),
        });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, "ja"));
  }

  /** メタデータキャッシュにある frontmatter（無ければ空のオブジェクト） */
  private frontmatterOf(file: TFile): Record<string, unknown> {
    return (this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}) as Record<string, unknown>;
  }

  /** リンク先のノートを探す（フルパスでなければ Obsidian のリンク解決に任せる） */
  private resolveFile(linktext: string): TFile | null {
    const byPath = this.app.vault.getAbstractFileByPath(linktext + ".md");
    if (byPath instanceof TFile) return byPath;
    return this.app.metadataCache.getFirstLinkpathDest(linktext, "");
  }

  /**
   * プロジェクト自身の状態（完了 + 期日・チケット・ドキュメント）を1回の読み込みで取る。
   * 完了はノートの内容から読む（書き込み直後のメタデータキャッシュの遅れを避ける）
   */
  async selfState(linktext: string): Promise<{ done: boolean; fields: ProjectFields } | null> {
    const file = this.resolveFile(linktext);
    if (!(file instanceof TFile)) return null;
    const content = await this.app.vault.cachedRead(file);
    return { done: readFrontmatterDone(content), fields: extractProjectFields(content) };
  }

  /** 開いているノートなどがプロジェクトノート（プロジェクトのフォルダ直下の .md）か */
  isProjectFile(file: TFile | null | undefined): file is TFile {
    if (!(file instanceof TFile) || file.extension !== "md") return false;
    return file.parent?.path === this.folder();
  }

  /** プロジェクトノートを開く */
  async open(linktext: string): Promise<void> {
    try {
      await this.app.workspace.openLinkText(linktext, "", false);
    } catch (e) {
      console.error(e);
      new Notice("プロジェクトノートを開けませんでした: " + String(e));
    }
  }
}
