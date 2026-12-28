/**
 * みんなの台の集計の1回分（CT2 ・ C10 ／ PB7 ・ C2 ・ C3）: 名簿を読む → 問い合わせる → ファイルごとに「数える → 前の日と比べて点検 → 置き換える」。
 *
 * - 作るのは `stats.json`（運営の台だけ）と `stats-all.json`（運営の台と、載っている利用者の台）。問い合わせは1回で、同じ行から作る
 * - **片方が止まっても、もう片方は作る。** 止まった方は、前の日のファイルが1字も変わらない（別名に全部書いてから置き換える）。1つでも止まれば、終わりの値は 1
 * - **記録の字は、公開の置き場では誰でも読める。** 出すのは、決めた字 ・ 集計の日 ・ 台の数 ・ 台の ID ・ 失敗の番号だけ。
 *   鍵 ・ サーバーの場所 ・ 人数 ・ 1人あたりの回数 ・ 匿名の ID ・ 返事の本文 ・ 例外の字は出さない
 */
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALL_MAX_CHARS,
  ALL_RANK_MAX,
  applyPostsPage,
  checkStats,
  countStats,
  groupRecords,
  jstDayOf,
  PAGE_ROWS,
  parseConfig,
  parsePrevious,
  parseRows,
  peopleQuery,
  personRowsOf,
  rosterIds,
  statsFileText,
  StatsStop,
  totalRowsOf,
  totalsQuery,
} from "./stats-lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_HOST = "https://us.posthog.com";
const QUERY_TIMEOUT_MS = 120_000;
/** 続きを取る回数の上限（終わらない返事で回り続けないため） */
const MAX_PAGES = 40;
const POSTS_TIMEOUT_MS = 30_000;
/** 台の一覧の続きを取る回数の上限（1回に100台 ・ 消えた台も届く） */
const MAX_POSTS_PAGES = 2_000;
const ROSTER_FILES = ["machines.json", "machines-plus.json"];
const STATS_FILE = "stats.json";
const ALL_FILE = "stats-all.json";
const OPTIONS = ["--dir", "--config", "--records", "--now", "--rows", "--posts"];

/** @param {readonly string[]} argv @returns {Map<string, string>} */
function optionsOf(argv) {
  /** @type {Map<string, string>} */
  const options = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (!OPTIONS.includes(argv[i]) || value == null || value.startsWith("--")) throw new StatsStop(`使い方が違います（使えるのは ${OPTIONS.join(" ・ ")} と、その後の値）`);
    options.set(argv[i], value);
  }
  const has = (/** @type {string} */ name) => options.has(name);
  if (has("--records") && has("--rows")) throw new StatsStop("--records と --rows は、どちらか1つだけ使えます");
  // 時計と台の一覧を替えられるのは作り物の記録の時だけ（本物の集計に、違う日付や作り物の台を入れない）
  for (const name of ["--now", "--posts"]) if (has(name) && !has("--records")) throw new StatsStop(`${name} は --records と一緒の時だけ使えます`);
  return options;
}

/** @param {string} path @param {string} what */
function readText(path, what) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new StatsStop(`${what}を読めません`);
  }
}

/** @param {string} path @param {string} what */
function readJson(path, what) {
  const text = readText(resolve(path), what);
  try {
    return /** @type {unknown} */ (JSON.parse(text));
  } catch {
    throw new StatsStop(`${what}が JSON として読めません`);
  }
}

/**
 * JSON を送って、JSON の返事を受け取る（失敗の時に出すのは番号だけ ・ 返事の本文は読んでも出さない）
 * @param {{ url: string, headers?: Record<string, string>, body: unknown, timeoutMs: number, fetchImpl: typeof fetch, says: { lost: string, refused: string, unreadable: string } }} q
 * @returns {Promise<unknown>}
 */
async function post({ url, headers = {}, body, timeoutMs, fetchImpl, says }) {
  let res;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      // 鍵を別の行き先へ持って行かせない
      redirect: "error",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new StatsStop(`${says.lost}（通信の失敗か時間切れ）`);
  }
  if (!res.ok) throw new StatsStop(`${says.refused}（${res.status}）`);
  try {
    return /** @type {unknown} */ (await res.json());
  } catch {
    throw new StatsStop(says.unreadable);
  }
}

/**
 * 分析に1ページ問い合わせる
 * @param {{ url: string, key: string, sql: string, fetchImpl: typeof fetch }} q
 * @returns {Promise<unknown[]>}
 */
async function ask({ url, key, sql, fetchImpl }) {
  const body = /** @type {{ results?: unknown } | null} */ (
    await post({
      url,
      headers: { authorization: `Bearer ${key}` },
      body: { query: { kind: "HogQLQuery", query: sql }, refresh: "force_blocking" },
      timeoutMs: QUERY_TIMEOUT_MS,
      fetchImpl,
      says: { lost: "分析に問い合わせられませんでした", refused: "分析の問い合わせが失敗しました", unreadable: "分析の返事が読めません" },
    })
  );
  if (!Array.isArray(body?.results)) throw new StatsStop("分析の返事の形が違います");
  return body.results;
}

/**
 * 全部の行を取る（1回の上限に当たったら続きを取る ・ 同じ行を2回受け取っても1回だけ数える）
 * @param {(offset: number) => Promise<unknown[]>} page
 * @param {number} keyCells 行の頭から何個が行の名か
 */
async function allRows(page, keyCells) {
  /** @type {Map<string, unknown>} */
  const rows = new Map();
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const got = await page(i * PAGE_ROWS);
    for (const row of got) rows.set(JSON.stringify(Array.isArray(row) ? row.slice(0, keyCells) : row), row);
    if (got.length < PAGE_ROWS) return [...rows.values()];
  }
  throw new StatsStop("分析の返事の行が多すぎます");
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {typeof fetch} fetchImpl
 * @param {number} lastDay
 */
async function askAnalytics(env, fetchImpl, lastDay) {
  const key = env.POSTHOG_STATS_KEY?.trim();
  const project = env.POSTHOG_PROJECT_ID?.trim();
  if (!key || !project) throw new StatsStop("環境の変数 POSTHOG_STATS_KEY と POSTHOG_PROJECT_ID が要ります");
  if (!/^\d+$/.test(project)) throw new StatsStop("環境の変数 POSTHOG_PROJECT_ID が番号ではありません");
  const host = (env.POSTHOG_HOST?.trim() || DEFAULT_HOST).replace(/\/+$/, "");
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(host)) throw new StatsStop("環境の変数 POSTHOG_HOST が https の行き先ではありません");
  const url = `${host}/api/projects/${project}/query/`;
  const totals = await allRows((offset) => ask({ url, key, sql: totalsQuery(lastDay, offset), fetchImpl }), 3);
  const people = await allRows((offset) => ask({ url, key, sql: peopleQuery(lastDay, offset), fetchImpl }), 4);
  return { totals: totalRowsOf(totals), people: personRowsOf(people) };
}

/** 作り物の記録のファイル @param {string} path @param {number} lastDay */
function readRecords(path, lastDay) {
  const records = readJson(path, "記録のファイル");
  if (!Array.isArray(records)) throw new StatsStop("記録のファイルが、記録の並びではありません");
  return groupRecords(records, lastDay);
}

/**
 * 載っている利用者の台を全部読む（受付が「切」なら null）。`c.0` から読むので、これまでの「載った ・ 消えた」が全部届く
 * @param {string} server
 * @param {typeof fetch} fetchImpl
 */
async function readPosts(server, fetchImpl) {
  const base = server.replace(/\/+$/, "");
  // 暗号なしで話してよいのは、この PC の中のサーバーだけ
  if (!/^(?:https:\/\/[a-z0-9.-]+|http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?)$/i.test(base)) throw new StatsStop("環境の変数 COMMUNITY_SERVER_URL が https の行き先ではありません");
  /** @type {Map<string, number>} */
  const posts = new Map();
  let cursor = "c.0";
  for (let i = 0; i < MAX_POSTS_PAGES; i += 1) {
    const body = /** @type {{ status?: unknown, value?: unknown } | null} */ (
      await post({
        url: `${base}/api/query`,
        body: { path: "communityPosts:list", args: { cursor }, format: "json" },
        timeoutMs: POSTS_TIMEOUT_MS,
        fetchImpl,
        says: { lost: "台の一覧を読めませんでした", refused: "台の一覧の読みが失敗しました", unreadable: "台の一覧の返事が読めません" },
      })
    );
    if (body?.status !== "success") throw new StatsStop("台の一覧の読みを、サーバーが断りました");
    const page = applyPostsPage(posts, body.value);
    if (!page.open) return null;
    if (!page.more) return posts;
    if (page.cursor == null || page.cursor === cursor) throw new StatsStop("台の一覧の続きが進みません");
    cursor = page.cursor;
  }
  throw new StatsStop("台の一覧が長すぎます");
}

/** 作り物の台の一覧のファイル（サーバーの返事1回分と同じ形） @param {string} path */
function readPostsFile(path) {
  /** @type {Map<string, number>} */
  const posts = new Map();
  return applyPostsPage(posts, readJson(path, "台の一覧のファイル")).open ? posts : null;
}

/** 別名に全部書いてから置き換える @param {string} dir @param {string} name @param {string} text */
function replaceFile(dir, name, text) {
  const path = join(dir, name);
  const temp = `${path}.tmp`;
  try {
    writeFileSync(temp, text, "utf8");
    renameSync(temp, path);
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      // 消せなくても、前の日のファイルはそのまま
    }
    throw new StatsStop(`${name} を書けませんでした`);
  }
}

/**
 * 1回走らせる。返りは終わりの値（0 できた ／ 1 どちらか1つでも止めた）。例外を投げない
 * @param {{ argv: readonly string[], env: Record<string, string | undefined>, now?: () => number, fetchImpl?: typeof fetch, log: (line: string) => void, error: (line: string) => void }} o
 * @returns {Promise<0 | 1>}
 */
export async function runStats({ argv, env, now = Date.now, fetchImpl = fetch, log, error }) {
  let failed = false;
  /** 止まっても、次の仕事へ進む @param {() => void | Promise<void>} job */
  const attempt = async (job) => {
    try {
      await job();
    } catch (e) {
      failed = true;
      // 思わぬ例外の字には、行き先や返事の中身が入りうるので出さない
      error(`止めました: ${e instanceof StatsStop ? e.message : "思わぬ失敗です（手元で --records を付けて確かめてください）"}`);
    }
  };

  await attempt(async () => {
    const options = optionsOf(argv);
    const dirOption = options.get("--dir");
    if (dirOption == null) throw new StatsStop("名簿と stats.json のフォルダを --dir で渡してください");
    const nowText = options.get("--now");
    const nowMs = nowText == null ? now() : Date.parse(nowText);
    if (Number.isNaN(nowMs)) throw new StatsStop("--now の時刻が読めません");
    const today = jstDayOf(nowMs);
    const lastDay = today - 1;

    const dir = resolve(dirOption);
    const config = parseConfig(readText(resolve(options.get("--config") ?? join(HERE, "stats-config.json")), "決まりのファイル"), today);
    const roster = rosterIds(ROSTER_FILES.map((name) => readText(join(dir, name), `名簿（${name}）`)));

    const recordsPath = options.get("--records");
    const rowsPath = options.get("--rows");
    const { totals, people } =
      recordsPath != null ? readRecords(recordsPath, lastDay) : rowsPath != null ? parseRows(readText(resolve(rowsPath), "行のファイル"), lastDay) : await askAnalytics(env, fetchImpl, lastDay);

    /** @param {string} name @param {import("./stats-lib.mjs").LivePosts} [posts] */
    const make = (name, posts) => {
      const path = join(dir, name);
      const previous = parsePrevious(existsSync(path) ? readText(path, `前の日の ${name} `) : null, name);
      const { file, unknown } = countStats({ roster, posts, totals, people, config, lastDay, ...(posts != null ? { rankMax: ALL_RANK_MAX } : {}) });
      const problems = checkStats({ file, unknown, roster, posts, previous, config });
      const text = statsFileText(file);
      if (posts != null && text.length > ALL_MAX_CHARS) problems.push(`字の数が上限（${ALL_MAX_CHARS}）を超えています`);
      if (problems.length > 0) {
        for (const p of problems) error(`${name} が点検で外れました: ${p}`);
        throw new StatsStop(`点検を通らなかったので、${name} を書き換えていません`);
      }
      replaceFile(dir, name, text);
      log(`${name} を書きました（${file.date} までの集計 ・ ${file.rows.length}台${previous == null ? " ・ はじめの1回" : ""}）`);
    };

    await attempt(() => make(STATS_FILE));
    await attempt(async () => {
      const postsPath = options.get("--posts");
      const server = env.COMMUNITY_SERVER_URL?.trim();
      if (postsPath == null && !server) {
        // 1度作った後に場所の設定が消えたら、古いまま気づかれないので失敗にする
        if (existsSync(join(dir, ALL_FILE))) throw new StatsStop(`環境の変数 COMMUNITY_SERVER_URL が無いので、${ALL_FILE} を新しくできません`);
        if (server != null) log(`環境の変数 COMMUNITY_SERVER_URL が空なので、${ALL_FILE} は作っていません`);
        return;
      }
      const posts = postsPath != null ? readPostsFile(postsPath) : await readPosts(server ?? "", fetchImpl);
      if (posts == null) log(`受付が「切」なので、${ALL_FILE} は作っていません`);
      else make(ALL_FILE, posts);
    });
  });
  return failed ? 1 : 0;
}
