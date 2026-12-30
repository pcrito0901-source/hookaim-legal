/**
 * みんなの台の集計の1回分（CT2 ・ C10 ／ PB7 ・ C2 ・ C3）: 名簿を読む → 問い合わせる → ファイルごとに「数える → 前の回と比べて点検 → 置き換える」。
 * 1時間ごとに走らせる。集計の日は今日（日本時間 ・ 途中まで）で、7日間は今日を入れて7日。
 *
 * - 作るのは `stats.json`（運営の台だけ）と `stats-all.json`（運営の台と、載っている利用者の台）。問い合わせは1回で、同じ行から作る
 * - **片方が止まっても、もう片方は作る。** 止まった方は、前の回のファイルが1字も変わらない（別名に全部書いてから置き換える）。1つでも止まれば、終わりの値は 1
 * - **記録の字は、公開の置き場では誰でも読める。** 出すのは、決めた字 ・ 集計の日 ・ 台の数 ・ 台の ID ・ 失敗の番号と `code`（英小文字と _ だけ）・ 分析から読んだ量（MB）だけ。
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
  FIRST_DAY,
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
/** 429 の時に待つ秒の上限（これより長く待てと言われたら、やり直さずに止める） */
const RETRY_AFTER_MAX_S = 60;
const POSTS_TIMEOUT_MS = 30_000;
const BYTES_PER_MB = 1_000_000;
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

/** 失敗の返事の `code`（英小文字と _ だけ ・ 40字まで ・ それ以外は出さないので null） @param {Response} res @returns {Promise<string | null>} */
async function codeOf(res) {
  try {
    const code = /** @type {{ code?: unknown } | null} */ (await res.json())?.code;
    return typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

/** 429 の返事が待てと言う秒（書いていない ・ 読めない ・ 長すぎる時は null ＝ やり直さない） @param {Response} res @returns {number | null} */
function retryAfterOf(res) {
  const text = res.headers.get("retry-after")?.trim() ?? "";
  return /^\d{1,4}$/.test(text) && Number(text) <= RETRY_AFTER_MAX_S ? Number(text) : null;
}

/** @typedef {{ read: number | null, left: number | null }} Usage 分析から読んだ量の合計と、最後の返事が言う残り（バイト ・ 頭が無ければ null） */

/** 返事の頭の量（数字だけの時だけ読む） @param {Response} res @param {string} name @returns {number | null} */
function bytesOf(res, name) {
  const text = res.headers.get(name)?.trim() ?? "";
  return /^\d{1,15}$/.test(text) ? Number(text) : null;
}

/** 断られた返事の頭も足す（残りが足りずに断られた時こそ見たい） @param {Usage} usage @param {Response} res */
function addUsage(usage, res) {
  const read = bytesOf(res, "x-posthog-query-bytes-read");
  if (read != null) usage.read = (usage.read ?? 0) + read;
  usage.left = bytesOf(res, "x-posthog-query-budget-remaining-bytes") ?? usage.left;
}

/** 記録に出す1行（読んだ量は切り上げ ・ 残りは切り捨て ・ 頭が1つも無ければ null） @param {Usage} usage @returns {string | null} */
function usageLine({ read, left }) {
  const parts = [];
  if (read != null) parts.push(`分析から読んだ量 ${Math.ceil(read / BYTES_PER_MB)} MB`);
  if (left != null) parts.push(`この1時間の残り ${Math.floor(left / BYTES_PER_MB)} MB`);
  return parts.length > 0 ? parts.join(" ・ ") : null;
}

/**
 * JSON を送って、JSON の返事を受け取る（失敗の時に出すのは番号だけ ・ 返事の本文は読んでも出さない）。
 * `wait` を渡した時だけ（分析）: 429 は言われた秒だけ待って1回だけやり直し、失敗の番号に返事の `code` を添える
 * @param {{ url: string, headers?: Record<string, string>, body: unknown, timeoutMs: number, fetchImpl: typeof fetch, wait?: (ms: number) => Promise<void>, usage?: Usage, says: { lost: string, refused: string, unreadable: string } }} q
 * @returns {Promise<unknown>}
 */
async function post({ url, headers = {}, body, timeoutMs, fetchImpl, wait, usage, says }) {
  const send = async () => {
    try {
      const got = await fetchImpl(url, {
        method: "POST",
        // 鍵を別の行き先へ持って行かせない
        redirect: "error",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (usage != null) addUsage(usage, got);
      return got;
    } catch {
      throw new StatsStop(`${says.lost}（通信の失敗か時間切れ）`);
    }
  };
  let res = await send();
  if (wait != null && res.status === 429) {
    const seconds = retryAfterOf(res);
    if (seconds != null) {
      await wait(seconds * 1000);
      res = await send();
    }
  }
  if (!res.ok) {
    const code = wait != null ? await codeOf(res) : null;
    throw new StatsStop(`${says.refused}（${res.status}${code != null ? ` ・ ${code}` : ""}）`);
  }
  try {
    return /** @type {unknown} */ (await res.json());
  } catch {
    throw new StatsStop(says.unreadable);
  }
}

/**
 * 分析に1回問い合わせる（`name` は、分析の側の記録で見分けるための名）
 * @param {{ url: string, key: string, name: string, sql: string, fetchImpl: typeof fetch, wait: (ms: number) => Promise<void>, usage: Usage }} q
 * @returns {Promise<unknown[]>}
 */
async function ask({ url, key, name, sql, fetchImpl, wait, usage }) {
  const body = /** @type {{ results?: unknown } | null} */ (
    await post({
      url,
      headers: { authorization: `Bearer ${key}` },
      body: { query: { kind: "HogQLQuery", query: sql }, refresh: "force_blocking", name },
      timeoutMs: QUERY_TIMEOUT_MS,
      fetchImpl,
      wait,
      usage,
      says: { lost: "分析に問い合わせられませんでした", refused: "分析の問い合わせが失敗しました", unreadable: "分析の返事が読めません" },
    })
  );
  if (!Array.isArray(body?.results)) throw new StatsStop("分析の返事の形が違います");
  return body.results;
}

/**
 * 日の範囲（両端を含む）の行を全部取る。1回の上限に届いたら欠けているかもしれないので、その返事は捨て、範囲を半分に割って読み直す
 * @param {(from: number, to: number) => Promise<unknown[]>} read
 * @param {number} from
 * @param {number} to
 * @returns {Promise<unknown[]>}
 */
async function rowsOfDays(read, from, to) {
  const got = await read(from, to);
  if (got.length < PAGE_ROWS) return got;
  if (from >= to) throw new StatsStop("分析の返事の行が多すぎます");
  const middle = Math.floor((from + to) / 2);
  const early = await rowsOfDays(read, from, middle);
  return early.concat(await rowsOfDays(read, middle + 1, to));
}

/** 同じ行を2回受け取っても1回だけ数える @param {readonly unknown[]} rows @param {number} keyCells 行の頭から何個が行の名か */
function uniqueRows(rows, keyCells) {
  return [...new Map(rows.map((row) => [JSON.stringify(Array.isArray(row) ? row.slice(0, keyCells) : row), row])).values()];
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {typeof fetch} fetchImpl
 * @param {(ms: number) => Promise<void>} wait
 * @param {number} lastDay
 * @param {(line: string) => void} log
 */
async function askAnalytics(env, fetchImpl, wait, lastDay, log) {
  const key = env.POSTHOG_STATS_KEY?.trim();
  const project = env.POSTHOG_PROJECT_ID?.trim();
  if (!key || !project) throw new StatsStop("環境の変数 POSTHOG_STATS_KEY と POSTHOG_PROJECT_ID が要ります");
  if (!/^\d+$/.test(project)) throw new StatsStop("環境の変数 POSTHOG_PROJECT_ID が番号ではありません");
  const host = (env.POSTHOG_HOST?.trim() || DEFAULT_HOST).replace(/\/+$/, "");
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(host)) throw new StatsStop("環境の変数 POSTHOG_HOST が https の行き先ではありません");
  const url = `${host}/api/projects/${project}/query/`;
  /** @type {Usage} */
  const usage = { read: null, left: null };
  try {
    const totals = await rowsOfDays((from, to) => ask({ url, key, name: "community_stats_totals", sql: totalsQuery(from, to), fetchImpl, wait, usage }), FIRST_DAY, lastDay);
    // 人ごとの行は多い（1日で1万行ほど）ので、はじめから1日ずつ読む
    /** @type {unknown[][]} */
    const people = [];
    for (let day = lastDay - 6; day <= lastDay; day += 1) {
      people.push(await rowsOfDays((from, to) => ask({ url, key, name: "community_stats_people", sql: peopleQuery(from, to), fetchImpl, wait, usage }), day, day));
    }
    return { totals: totalRowsOf(uniqueRows(totals, 3)), people: personRowsOf(uniqueRows(people.flat(), 4)) };
  } finally {
    // 1時間ごとに読むので、分析の側の1時間の枠に収まっているかを記録で見る（途中で止まった時も出す）
    const line = usageLine(usage);
    if (line != null) log(line);
  }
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
      // 消せなくても、前の回のファイルはそのまま
    }
    throw new StatsStop(`${name} を書けませんでした`);
  }
}

/**
 * 1回走らせる。返りは終わりの値（0 できた ／ 1 どちらか1つでも止めた）。例外を投げない
 * @param {{ argv: readonly string[], env: Record<string, string | undefined>, now?: () => number, fetchImpl?: typeof fetch, wait?: (ms: number) => Promise<void>, log: (line: string) => void, error: (line: string) => void }} o
 * @returns {Promise<0 | 1>}
 */
export async function runStats({ argv, env, now = Date.now, fetchImpl = fetch, wait = (ms) => new Promise((done) => setTimeout(done, ms)), log, error }) {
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
    // 今日の分も、途中まで数える（次の回で足される）
    const lastDay = today;

    const dir = resolve(dirOption);
    const config = parseConfig(readText(resolve(options.get("--config") ?? join(HERE, "stats-config.json")), "決まりのファイル"), today);
    const roster = rosterIds(ROSTER_FILES.map((name) => readText(join(dir, name), `名簿（${name}）`)));

    const recordsPath = options.get("--records");
    const rowsPath = options.get("--rows");
    const { totals, people } =
      recordsPath != null ? readRecords(recordsPath, lastDay) : rowsPath != null ? parseRows(readText(resolve(rowsPath), "行のファイル"), lastDay) : await askAnalytics(env, fetchImpl, wait, lastDay, log);

    /** @param {string} name @param {import("./stats-lib.mjs").LivePosts} [posts] */
    const make = (name, posts) => {
      const path = join(dir, name);
      const previous = parsePrevious(existsSync(path) ? readText(path, `前の回の ${name} `) : null, name);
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
