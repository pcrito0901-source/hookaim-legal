/**
 * みんなの台の集計の芯（CT2 ・ C9 ・ C10）。純粋な関数だけ（通信 ・ ファイル ・ 時計を触らない）。
 * 公開の置き場にこのフォルダごと置いて動かすので、このフォルダの外を読み込まない（依存なし ・ Node だけで動く）。
 *
 * 流れ: 問い合わせ（`totalsQuery` ・ `peopleQuery`）の行 → `countStats` で数えて順位を付ける → `checkStats` で点検 → `statsFileText` で字にする。
 * 分析の側（SQL）がするのは「台 ・ 版 ・ 日（・ 人）ごとに足す」だけ。ビルドの選び分け ・ 7日間 ・ 床 ・ 1人の上限 ・ 直した日は、全部ここで見る。
 *
 * 作るファイルは2つ（Sprint PB7）。`posts`（載っている利用者の台）を渡さなければ `stats.json`（名簿の台だけ）、渡せば `stats-all.json`（両方の台と、混ぜた順位）。
 * 利用者の台の記録は、`stats.json` の数にも点検にも影響しない。
 */

/** 数える記録の名 */
export const EVENT = "practice_session_summarized";
/** 台の ID の形（アプリの `COMMUNITY_ID_FORMAT` と同じ） */
export const BOARD_ID = /^c-\d{3,6}$/;
/** 利用者の台の ID の形（`c-1000` から ・ 運営の台は3桁 ・ サーバーの `POST_ID_FORMAT` と同じ） */
export const POST_ID = /^c-[1-9]\d{3,5}$/;
/** `stats-all.json` に入れる利用者の台（新しい方から ・ 順位に入った台は、これより古くても入れる） */
export const ALL_POSTS_MAX = 3_000;
/** `stats-all.json` の順位の台（消えた台 ・ 隠した台を飛ばしても20台が残るように、`stats.json` の20台より多い） */
export const ALL_RANK_MAX = 40;
/** `stats-all.json` の字の上限（アプリはこれを超えたら読まない） */
export const ALL_MAX_CHARS = 200_000;
/** 1回の問い合わせで受け取る行の上限（分析の側の上限と同じ ・ いっぱいなら日の範囲を割って読み直す） */
export const PAGE_ROWS = 50_000;
/**
 * 前の回にこの回数以上だった台だけ、増え方を見る
 * （50 だと、載せた翌日に本当に人気が出た台で毎日止まった ・ 2026-12-30 に 209回 → 3,495回 など3台）
 */
export const JUMP_MIN_PLAYS = 500;
/** 前の回からこの倍を超えて増えたら止める */
export const JUMP_MAX_TIMES = 10;

const DAY_S = 86_400;
const JST_S = 9 * 3_600;

/**
 * @typedef {{ board: string, version: string, day: number, plays: number, wins: number }} TotalRow 台 ・ 版 ・ 日ごとの合計
 * @typedef {{ board: string, version: string, day: number, person: string, plays: number }} PersonRow 台 ・ 版 ・ 日 ・ 人ごとの回数（最後の7日間だけ）
 * @typedef {{ id: string, plays: number, wins: number, week: number }} StatsRow
 * @typedef {{ v: 1, date: string, rows: StatsRow[], rank: { weekly: string[], hard: string[], hooked: string[] } }} StatsFile
 * @typedef {{ builds: number[], removed: string[], resets: Record<string, string>, changed_on: string | null,
 *   floors: { weekly_min_plays: number, hard_min_plays: number, hard_min_wins: number, hooked_min_people: number, hooked_person_cap: number, rank_max: number } }} StatsConfig
 * @typedef {{ event?: unknown, timestamp?: unknown, distinct_id?: unknown, properties?: Record<string, unknown> }} RawRecord 分析の記録1件（作り物で確かめる時の形）
 * @typedef {ReadonlyMap<string, number>} LivePosts 載っている利用者の台の ID → 載った日（日本時間の通し番号）
 */

/** @type {LivePosts} */
const NO_POSTS = new Map();

/** 止める理由（字は台本が決めた物だけ ・ 公開の記録に出してよい） */
export class StatsStop extends Error {}

// ---- 日（日本時間の日の通し番号 ・ 1970-01-01 が 0） ----

/** @param {number} ms */
export function jstDayOf(ms) {
  return Math.floor((Math.floor(ms / 1000) + JST_S) / DAY_S);
}

/** @param {number} day */
export function dayText(day) {
  return new Date(day * DAY_S * 1000).toISOString().slice(0, 10);
}

/**
 * 「2027-01-10」→ 通し番号（形の外 ・ 無い日は null）
 * @param {unknown} text
 * @returns {number | null}
 */
export function dayOfText(text) {
  if (typeof text !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const ms = Date.parse(`${text}T00:00:00Z`);
  if (Number.isNaN(ms)) return null;
  const day = ms / 1000 / DAY_S;
  return dayText(day) === text ? day : null;
}

// ---- 問い合わせの字 ----

const DAY_SQL = `intDiv(toUnixTimestamp(timestamp) + ${JST_S}, ${DAY_S})`;

/** @param {number} day その日の始まり（日本時間）の時刻（秒） */
const startOf = (day) => day * DAY_S - JST_S;

/** 数え始めの日（アプリの公開より前 ・ 日本時間の 2026-11-01） */
export const FIRST_DAY = Date.UTC(2026, 10, 1) / 1000 / DAY_S;

// 分析は、個人の鍵の問い合わせで行を飛ばす読み方を断る（400）。続きは、日の範囲を分けて読む（`run.mjs` の `rowsOfDays`）

/** @param {number} from @param {number} to 両端の日を含む */
const daysSql = (from, to) => `AND toUnixTimestamp(timestamp) >= ${startOf(from)} AND toUnixTimestamp(timestamp) < ${startOf(to + 1)}`;

/**
 * 合計の元（台 ・ 版 ・ 日ごと ・ `from` の日の始まりから `to` の日の終わりまで）
 * @param {number} from
 * @param {number} to
 */
export function totalsQuery(from, to) {
  return [
    `SELECT properties.community_id AS board, properties.app_version AS version, ${DAY_SQL} AS day,`,
    "sum(toInt(properties.attempt_count)) AS plays, sum(toInt(properties.success_attempt_count)) AS wins",
    `FROM events WHERE event = '${EVENT}' AND properties.community_id IS NOT NULL`,
    daysSql(from, to),
    `GROUP BY board, version, day ORDER BY board, version, day LIMIT ${PAGE_ROWS}`,
  ].join(" ");
}

/**
 * 人ごとの回数（`from` の日の始まりから `to` の日の終わりまで ・ はまる台だけが使う ・ 人の印は数える間だけ持ち、ファイルにも記録の字にも出さない）
 * @param {number} from
 * @param {number} to
 */
export function peopleQuery(from, to) {
  return [
    `SELECT properties.community_id AS board, properties.app_version AS version, ${DAY_SQL} AS day, distinct_id AS person,`,
    "sum(toInt(properties.attempt_count)) AS plays",
    `FROM events WHERE event = '${EVENT}' AND properties.community_id IS NOT NULL`,
    daysSql(from, to),
    `GROUP BY board, version, day, person ORDER BY board, version, day, person LIMIT ${PAGE_ROWS}`,
  ].join(" ");
}

/** 0以上の整数（足す物が無い時の null は 0 ・ 字の数も読む ・ それ以外は止める）
 * @param {unknown} v */
function countOf(v) {
  if (v == null) return 0;
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new StatsStop("分析の返事に、回数として読めない値がありました");
  return n;
}

/** @param {unknown} row @param {number} length @returns {unknown[]} */
function cells(row, length) {
  if (!Array.isArray(row) || row.length !== length) throw new StatsStop("分析の返事の形が違います");
  return row;
}

/** 分析の返事の行 → 合計の行 @param {readonly unknown[]} rows @returns {TotalRow[]} */
export function totalRowsOf(rows) {
  return rows.map((row) => {
    const [board, version, day, plays, wins] = cells(row, 5);
    return { board: String(board), version: String(version), day: countOf(day), plays: countOf(plays), wins: countOf(wins) };
  });
}

/** 分析の返事の行 → 人ごとの行 @param {readonly unknown[]} rows @returns {PersonRow[]} */
export function personRowsOf(rows) {
  return rows.map((row) => {
    const [board, version, day, person, plays] = cells(row, 5);
    return { board: String(board), version: String(version), day: countOf(day), person: String(person), plays: countOf(plays) };
  });
}

/**
 * 作り物の記録（1件ずつ）を、問い合わせの返事と同じ行にする（問い合わせの代わり ・ 選び方は上の SQL と同じ）
 * @param {readonly RawRecord[]} records
 * @param {number} lastDay
 * @returns {{ totals: TotalRow[], people: PersonRow[] }}
 */
export function groupRecords(records, lastDay) {
  /** @type {Map<string, TotalRow>} */
  const totals = new Map();
  /** @type {Map<string, PersonRow>} */
  const people = new Map();
  for (const r of records) {
    const p = r?.properties;
    if (r?.event !== EVENT || p?.community_id == null) continue;
    const ms = Date.parse(String(r.timestamp));
    if (Number.isNaN(ms)) throw new StatsStop("記録の時刻が読めません");
    const day = jstDayOf(ms);
    if (day > lastDay) continue;
    const board = String(p.community_id);
    const version = String(p.app_version);
    const person = String(r.distinct_id);
    const plays = countOf(p.attempt_count);
    const key = JSON.stringify([board, version, day]);
    const t = totals.get(key) ?? { board, version, day, plays: 0, wins: 0 };
    t.plays += plays;
    t.wins += countOf(p.success_attempt_count);
    totals.set(key, t);
    if (day < lastDay - 6) continue;
    const personKey = JSON.stringify([board, version, day, person]);
    const q = people.get(personKey) ?? { board, version, day, person, plays: 0 };
    q.plays += plays;
    people.set(personKey, q);
  }
  return { totals: [...totals.values()], people: [...people.values()] };
}

/**
 * 手で渡された、分析から読んだ行のファイル（`{ date, totals, people }` ・ 行の形は2つの問い合わせの返事と同じ ・ Sprint PB7）。
 * 人の印は通し番号だけを受ける（匿名の ID を手元のファイルに残さないため）
 * @param {string} text
 * @param {number} lastDay
 * @returns {{ totals: TotalRow[], people: PersonRow[] }}
 */
export function parseRows(text, lastDay) {
  const o = jsonOf(text, "行のファイル");
  if (!isRecord(o) || !Array.isArray(o.totals) || !Array.isArray(o.people)) throw new StatsStop("行のファイルの形が違います");
  // 古い行に、今日の日付を付けない
  if (o.date !== dayText(lastDay)) throw new StatsStop(`行のファイルの date が、集計の日（${dayText(lastDay)}）ではありません`);
  const people = personRowsOf(o.people);
  if (!people.every((r) => /^\d{1,9}$/.test(r.person))) throw new StatsStop("行のファイルの人の印が、通し番号ではありません");
  return { totals: totalRowsOf(o.totals), people };
}

// ---- 載っている利用者の台の一覧（サーバーの `communityPosts:list` の返事 ・ Sprint PB7） ----

/**
 * 一覧の返事を1回分、台の控えに当てる（載った → 足す ・ 消えた → 抜く ・ 読んでいる間に消えた台も、後の返事で抜ける）
 * @param {Map<string, number>} posts
 * @param {unknown} page
 * @returns {{ open: boolean, cursor: string | null, more: boolean }}
 */
export function applyPostsPage(posts, page) {
  const bad = () => new StatsStop("台の一覧の形が違います");
  if (!isRecord(page) || typeof page.open !== "boolean") throw bad();
  if (!page.open) return { open: false, cursor: null, more: false };
  if (!Array.isArray(page.machines) || !Array.isArray(page.removed)) throw bad();
  for (const m of page.machines) {
    if (!isRecord(m) || typeof m.id !== "string" || !POST_ID.test(m.id) || typeof m.postedAt !== "number" || !Number.isFinite(m.postedAt)) throw bad();
    posts.set(m.id, jstDayOf(m.postedAt));
  }
  for (const id of page.removed) posts.delete(String(id));
  return { open: true, cursor: typeof page.cursor === "string" ? page.cursor : null, more: page.more === true };
}

// ---- 決まりのファイル ・ 名簿 ・ 前の回のファイル ----

/** @param {unknown} v @returns {v is Record<string, unknown>} */
function isRecord(v) {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

/** @param {string} text @param {string} what */
function jsonOf(text, what) {
  try {
    return /** @type {unknown} */ (JSON.parse(text));
  } catch {
    throw new StatsStop(`${what}が JSON として読めません`);
  }
}

const FLOOR_KEYS = /** @type {const} */ (["weekly_min_plays", "hard_min_plays", "hard_min_wins", "hooked_min_people", "hooked_person_cap", "rank_max"]);

/**
 * 決まりのファイル（stats-config.json）を読む。書き間違いは数える前に止める
 * @param {string} text
 * @param {number} today 走らせた日（日本時間の通し番号）
 * @returns {StatsConfig}
 */
export function parseConfig(text, today) {
  const o = jsonOf(text, "決まりのファイル");
  if (!isRecord(o)) throw new StatsStop("決まりのファイルの形が違います");
  const { builds, removed, resets, changed_on: changedOn, floors } = o;
  if (!Array.isArray(builds) || builds.length === 0 || !builds.every((b) => Number.isSafeInteger(b) && b > 0)) throw new StatsStop("決まりのファイルの builds が、番号の並びではありません");
  if (!Array.isArray(removed) || !removed.every((id) => typeof id === "string" && BOARD_ID.test(id))) throw new StatsStop("決まりのファイルの removed が、台の ID の並びではありません");
  /** @param {unknown} v */
  const pastDay = (v) => {
    const day = dayOfText(v);
    return day != null && day <= today;
  };
  if (!isRecord(resets) || !Object.entries(resets).every(([id, day]) => BOARD_ID.test(id) && pastDay(day))) throw new StatsStop("決まりのファイルの resets が、台の ID と今日までの日付の組ではありません");
  if (changedOn !== null && !pastDay(changedOn)) throw new StatsStop("決まりのファイルの changed_on が、今日までの日付か null ではありません");
  if (!isRecord(floors) || !FLOOR_KEYS.every((k) => Number.isSafeInteger(floors[k]) && Number(floors[k]) > 0)) throw new StatsStop("決まりのファイルの floors が、6つの正の整数ではありません");
  return /** @type {StatsConfig} */ (/** @type {unknown} */ ({ builds, removed, resets, changed_on: changedOn, floors }));
}

/**
 * 名簿（2つ）の台の ID を、名簿の順で返す
 * @param {readonly string[]} texts
 * @returns {string[]}
 */
export function rosterIds(texts) {
  /** @type {string[]} */
  const ids = [];
  for (const text of texts) {
    const o = jsonOf(text, "名簿");
    if (!isRecord(o) || o.v !== 1 || !Array.isArray(o.machines)) throw new StatsStop("名簿の形が違います");
    for (const m of o.machines) {
      const id = isRecord(m) ? m.id : null;
      if (typeof id !== "string" || !BOARD_ID.test(id)) throw new StatsStop("名簿に、台の ID が読めない行があります");
      if (ids.includes(id)) throw new StatsStop(`名簿に同じ台が2つあります（${id}）`);
      ids.push(id);
    }
  }
  if (ids.length === 0) throw new StatsStop("名簿に台がありません");
  return ids;
}

/**
 * 前の回のファイル（無い時だけ null を渡す ・ 在るのに読めない時は、はじめの1回とみなさずに止める）
 * @param {string | null} text
 * @param {string} [name] ファイルの名
 * @returns {{ date: string, rows: { id: string, plays: number }[] } | null}
 */
export function parsePrevious(text, name = "stats.json") {
  if (text == null) return null;
  const o = jsonOf(text, `前の回の ${name} `);
  if (!isRecord(o) || o.v !== 1 || dayOfText(o.date) == null || !Array.isArray(o.rows)) throw new StatsStop(`前の回の ${name} の形が違います`);
  const rows = o.rows.map((r) => {
    if (!isRecord(r) || typeof r.id !== "string" || !BOARD_ID.test(r.id) || !Number.isSafeInteger(r.plays)) throw new StatsStop(`前の回の ${name} に、読めない行があります`);
    return { id: r.id, plays: Number(r.plays) };
  });
  return { date: String(o.date), rows };
}

// ---- 数える ----

/** 版の字（`1.6.0+38`）のビルドの番号（無ければ null ・ 版の字では選ばない） @param {string} version */
export function buildOf(version) {
  const m = /\+(\d+)$/.exec(version);
  return m ? Number(m[1]) : null;
}

/** @param {string} a @param {string} b */
const byId = (a, b) => Number(a.slice(2)) - Number(b.slice(2)) || (a < b ? -1 : a > b ? 1 : 0);

/**
 * 数えて、順位を付ける。返りの `unknown` は、記録があるのに名簿に無い運営の台（点検で止める）。
 * `posts` に無い利用者の台（消えた台 ・ `stats.json` を作る時の全部）の記録は、数えずに通す
 * @param {{ roster: readonly string[], posts?: LivePosts, totals: readonly TotalRow[], people: readonly PersonRow[], config: StatsConfig, lastDay: number, rankMax?: number }} input
 * @returns {{ file: StatsFile, unknown: string[] }}
 */
export function countStats({ roster, posts = NO_POSTS, totals, people, config, lastDay, rankMax = config.floors.rank_max }) {
  const builds = new Set(config.builds);
  const removed = new Set(config.removed);
  const firstWeekDay = lastDay - 6;
  /** @type {Map<string, StatsRow>} */
  const rows = new Map([...roster, ...[...posts.keys()].sort(byId)].map((id) => [id, { id, plays: 0, wins: 0, week: 0 }]));
  /** @type {Set<string>} */
  const unknown = new Set();
  /** 数える行か（形の外の印 ・ 数えないビルド ・ 直す前の日 ・ まだ来ていない日は数えない） @param {TotalRow | PersonRow} r */
  const counts = (r) => {
    const build = buildOf(r.version);
    if (!BOARD_ID.test(r.board) || build == null || !builds.has(build) || r.day > lastDay) return false;
    const from = Object.hasOwn(config.resets, r.board) ? dayOfText(config.resets[r.board]) : null;
    return from == null || r.day >= from;
  };

  for (const r of totals) {
    if (!counts(r)) continue;
    const row = rows.get(r.board);
    if (row == null) {
      if (!removed.has(r.board) && !POST_ID.test(r.board)) unknown.add(r.board);
      continue;
    }
    row.plays += r.plays;
    row.wins += r.wins;
    if (r.day >= firstWeekDay) row.week += r.plays;
  }

  /** 台 → 人 → 7日間の回数 @type {Map<string, Map<string, number>>} */
  const byBoard = new Map();
  for (const r of people) {
    // 1回も試していない練習だけの人は、遊んだ人に数えない
    if (r.plays === 0 || r.day < firstWeekDay || !counts(r) || !rows.has(r.board)) continue;
    const m = byBoard.get(r.board) ?? new Map();
    m.set(r.person, (m.get(r.person) ?? 0) + r.plays);
    byBoard.set(r.board, m);
  }

  const f = config.floors;
  const all = [...rows.values()];
  /** 同じ数の時: 回数（これまでの合計）の多い方、次に ID の順 @param {StatsRow} a @param {StatsRow} b */
  const tie = (a, b) => b.plays - a.plays || byId(a.id, b.id);
  /** @param {StatsRow[]} list */
  const top = (list) => list.slice(0, rankMax).map((r) => r.id);

  const weekly = all.filter((r) => r.week >= f.weekly_min_plays).sort((a, b) => b.week - a.week || tie(a, b));
  // 率の大小は割らずに掛けて比べる（同じ率を同じと見るため）
  const hard = all.filter((r) => r.plays >= f.hard_min_plays && r.wins >= f.hard_min_wins).sort((a, b) => a.wins * b.plays - b.wins * a.plays || tie(a, b));
  const hooked = all
    .map((row) => {
      const each = [...(byBoard.get(row.id)?.values() ?? [])];
      return { row, people: each.length, capped: each.reduce((sum, n) => sum + Math.min(n, f.hooked_person_cap), 0) };
    })
    .filter((x) => x.people >= f.hooked_min_people)
    .sort((a, b) => b.capped * a.people - a.capped * b.people || tie(a.row, b.row))
    .map((x) => x.row);

  const rank = { weekly: top(weekly), hard: top(hard), hooked: top(hooked) };
  const ranked = new Set(Object.values(rank).flat());
  const newest = new Set([...posts.keys()].sort((a, b) => byId(b, a)).slice(0, ALL_POSTS_MAX));
  /** ファイルに書く行か（運営の台は全部） @param {StatsRow} r */
  const written = (r) => {
    const postedOn = posts.get(r.id);
    if (postedOn == null) return true;
    // 丸1日載っていた日がまだ無い台の0回は「まだ遊ばれていない」と言えないので書かない（アプリは「集計中」と出す）。
    // 集計の日（今日）は途中なので、きのうが丸1日載っていた日になる台 ＝ おとといまでに載った台から書く
    return (newest.has(r.id) || ranked.has(r.id)) && (r.plays > 0 || postedOn <= lastDay - 2);
  };
  return {
    file: { v: 1, date: dayText(lastDay), rows: all.filter(written), rank },
    unknown: [...unknown].sort(byId),
  };
}

// ---- 点検 ----

/** @param {readonly string[]} ids */
const some = (ids) => `${ids.slice(0, 5).join(" ")}${ids.length > 5 ? " ほか" : ""}`;

/**
 * 上げる前の点検。外れた決まりを1行ずつ返す（空なら上げてよい）。字に出すのは決まりの名と台の ID だけ
 * @param {{ file: StatsFile, unknown: readonly string[], roster: readonly string[], posts?: LivePosts, previous: ReturnType<typeof parsePrevious>, config: StatsConfig }} input
 * @returns {string[]}
 */
export function checkStats({ file, unknown, roster, posts = NO_POSTS, previous, config }) {
  /** @type {string[]} */
  const problems = [];
  /** @param {string} rule @param {readonly string[]} ids */
  const add = (rule, ids) => {
    if (ids.length > 0) problems.push(`${rule}（${some(ids)}）`);
  };
  const written = new Set(file.rows.map((r) => r.id));
  const listed = new Set(roster);
  add("記録はあるのに名簿に無い台があります", [...unknown, ...file.rows.filter((r) => !listed.has(r.id) && !posts.has(r.id)).map((r) => r.id)]);
  add("名簿にあるのに集計に無い台があります", roster.filter((id) => !written.has(id)));
  add("成功が回数を超えた台があります", file.rows.filter((r) => r.wins > r.plays).map((r) => r.id));
  add("7日間の回数が合計を超えた台があります", file.rows.filter((r) => r.week > r.plays).map((r) => r.id));
  if (file.rows.every((r) => r.plays === 0)) problems.push("全部の台の合計が0です");

  if (previous != null) {
    const before = new Map(previous.rows.map((r) => [r.id, r.plays]));
    // 人が決まりを変えた日までのファイルと比べる時は、減っていても通す（変えた日は前の回のファイルも同じ日なので、その日を含む）
    const changedOn = config.changed_on == null ? null : dayOfText(config.changed_on);
    const changed = changedOn != null && Number(dayOfText(previous.date)) <= changedOn;
    if (!changed) add("合計が前の回より減った台があります", file.rows.filter((r) => !Object.hasOwn(config.resets, r.id) && r.plays < (before.get(r.id) ?? 0)).map((r) => r.id));
    // 載せたばかりの利用者の台は、ふつうに10倍を超えるので見ない
    add(
      `合計が前の回の${JUMP_MAX_TIMES}倍を超えた台があります`,
      file.rows.filter((r) => listed.has(r.id) && (before.get(r.id) ?? 0) >= JUMP_MIN_PLAYS && r.plays > (before.get(r.id) ?? 0) * JUMP_MAX_TIMES).map((r) => r.id),
    );
    // 別のサーバーの一覧を読んだ時に、利用者の台を全部落とさないため
    const postsBefore = previous.rows.filter((r) => !listed.has(r.id) && POST_ID.test(r.id));
    if (postsBefore.length > 0 && postsBefore.every((r) => !posts.has(r.id))) problems.push("前の回に在った利用者の台が、全部消えています");
  }
  return problems;
}

/** @param {StatsFile} file */
export function statsFileText(file) {
  return `${JSON.stringify(file)}\n`;
}
