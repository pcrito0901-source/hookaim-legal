#!/usr/bin/env node
/**
 * みんなの台の集計の台本（CT2 ・ PB7）。手順は docs/runbook.md の「Sprint CT2（集計の側）」と「Sprint PB7（サーバーの側…）」。
 *
 *   node tools/community/stats/make-stats.mjs --dir <名簿と stats.json のフォルダ>
 *       分析に問い合わせて、フォルダの stats.json と stats-all.json だけを書き換える
 *       （鍵は環境の変数 POSTHOG_STATS_KEY ・ POSTHOG_PROJECT_ID ／ 利用者の台を読むサーバーの場所は COMMUNITY_SERVER_URL ・ 無ければ stats.json だけ）
 *   … --config <道>                                      決まりのファイルを替える（既定はこのフォルダの stats-config.json）
 *   … --rows <道>                                        問い合わせずに、手で読んだ分析の行（人の印は通し番号）を使う
 *   … --records <道> [--now <時刻>] [--posts <道>]       問い合わせずに、作り物の記録（JSON の並び）と、作り物の台の一覧で確かめる
 *
 * できたら終わりの値 0。どちらかのファイルを止めたら 1（止めた方は前のまま ・ もう片方は新しくなる）。
 */
import { runStats } from "./run.mjs";

process.exitCode = await runStats({ argv: process.argv.slice(2), env: process.env, log: (line) => console.log(line), error: (line) => console.error(line) });
