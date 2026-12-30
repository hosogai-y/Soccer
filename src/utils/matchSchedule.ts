import { useEffect } from 'react';
import { useTelopHub } from '@sdk/TelopHubSDK';

/** 試合の組み合わせリスト（Lineups の「試合リスト」）の 1 試合 */
export type ScheduledMatch = { id: string, date: string, left: string, right: string, note?: string };

export const MATCH_SCHEDULE_KEY = 'match_schedule_json';
/** 起動時の自動選択をした日（YYYY-MM-DD）。全端末で共有し、同じ日に 2 回は選び直さない */
export const AUTO_SELECTED_DATE_KEY = 'match_auto_selected_date';

// 接続しても共有データが届かないとき（ハブにまだデータが無いなど）、手元のデータで判断するまでの時間
const STATE_WAIT_MS = 5000;

export const parseSchedule = (json: string | null | undefined): ScheduledMatch[] => {
    if (typeof json !== 'string') return [];
    try {
        const v = JSON.parse(json);
        return Array.isArray(v) ? v.filter(m => m && typeof m.date === 'string' && typeof m.left === 'string' && typeof m.right === 'string') : [];
    } catch {
        return [];
    }
};

/** 今日の日付（YYYY-MM-DD・端末の時刻） */
export const today = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * 起動時に共有ステートへ書く変更。変えなくてよければ null。
 * - 今日の試合が無ければ何もしない
 * - 今の OA 左右チームが今日の試合のどれかなら、そのまま（サイド反転で左右が逆でも同じ試合とみなす）
 * - 今日すでに自動選択していれば、そのあと手で変えたチームを優先する（左右とも未選択のときだけ選び直す）
 * - 今日の試合が複数あれば、試合リストのいちばん上
 */
export function todaysMatchChanges(state: Record<string, any>, date: string): Record<string, string> | null {
    const matches = parseSchedule(state[MATCH_SCHEDULE_KEY]).filter(m => m.date === date);
    if (matches.length === 0) return null;
    const left = state.oa_left_team;
    const right = state.oa_right_team;
    const done = state[AUTO_SELECTED_DATE_KEY] === date;
    if (matches.some(m => (m.left === left && m.right === right) || (m.left === right && m.right === left))) {
        return done ? null : { [AUTO_SELECTED_DATE_KEY]: date };
    }
    if (done && (left || right)) return null;
    return { oa_left_team: matches[0].left, oa_right_team: matches[0].right, [AUTO_SELECTED_DATE_KEY]: date };
}

/**
 * 起動時に、試合日が PC の日付と同じ組み合わせを OA 左右チームに選ぶ（画面には何も出さない）。
 * 前回この端末に保存された古いデータで判断しないよう、ハブから共有データが届いてから 1 回だけ行う。
 * App に常に置く
 */
export function TodaysMatchAutoSelect() {
    const { sdk, syncedStateRef, isConnected, isSyncingSnapshot } = useTelopHub();

    useEffect(() => {
        if (!sdk) return;
        let done = false;
        const run = () => {
            if (done) return;
            done = true;
            const changes = todaysMatchChanges(syncedStateRef.current || {}, today());
            if (changes) sdk.patchSyncedState(changes);
        };
        // Provider の受信処理が先に登録されているので、ここでは syncedStateRef は受信後の内容になっている
        const offs = [sdk.onSyncedStateChange(run), sdk.onAction('project:state-response', run), sdk.onAction(FALLBACK_ACTION, run)];
        return () => offs.forEach(off => off());
    }, [sdk, syncedStateRef]);

    // 共有データが届かないとき。大きなデータの受信中は待つ
    useEffect(() => {
        if (!sdk || !isConnected || isSyncingSnapshot) return;
        const timer = setTimeout(() => sdk.dispatchActionLocally(FALLBACK_ACTION), STATE_WAIT_MS);
        return () => clearTimeout(timer);
    }, [sdk, isConnected, isSyncingSnapshot]);

    return null;
}

/** この端末の中だけで使う合図（ハブには送らない） */
const FALLBACK_ACTION = 'local:auto-select-todays-match';
