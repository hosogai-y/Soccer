import type { Player } from '../components/PlayerRegistry';
import { FormationLayout, Role, resolvePositions, roleMap, toSidePosition } from './formationLayout';
import { TeamColorSet, teamColorKeys } from './teamColor';

/**
 * スタメン・控えの登録データとフォーメーション／控え選手テロップのペイロード生成。
 * 登録データは学校名ごとに synced state `team_lineups` に保存する（サイド反転・対戦校変更でも崩れない）。
 */

// フォーメーションテロップ（フォーメーション左／右）の枠。id は登録データ (team_lineups) の保存キー、
// ps はテロップのグループ名・KeyExp `<ps>_氏名` 等と一致させる
export const FORMATION_SLOTS = [
    { id: 'GK', ps: 'PS1', label: 'GK', posPrefix: 'GK' },
    { id: 'DF1', ps: 'PS2', label: 'DF (1)', posPrefix: 'DF' },
    { id: 'DF2', ps: 'PS3', label: 'DF (2)', posPrefix: 'DF' },
    { id: 'DF3', ps: 'PS4', label: 'DF (3)', posPrefix: 'DF' },
    { id: 'DF4', ps: 'PS5', label: 'DF (4)', posPrefix: 'DF' },
    { id: 'MF1', ps: 'PS6', label: 'MF (1)', posPrefix: 'MF' },
    { id: 'MF2', ps: 'PS7', label: 'MF (2)', posPrefix: 'MF' },
    { id: 'MF3', ps: 'PS8', label: 'MF (3)', posPrefix: 'MF' },
    { id: 'MF4', ps: 'PS9', label: 'MF (4)', posPrefix: 'MF' },
    { id: 'MF5', ps: 'PS10', label: 'MF (5)', posPrefix: 'MF' },
    { id: 'FW', ps: 'PS11', label: 'FW', posPrefix: 'FW' }
];

// サブ下位置左テロップの控え枠数（KeyExp 選手名1〜9）
export const SUB_SLOT_COUNT = 9;

export type TeamLineup = {
    starters: Record<string, string>; // slotId -> player.id
    subs: string[]; // 控え枠順の player.id（空枠は ''）
    formation?: FormationLayout; // 陣形（未設定ならチーム設定の基本フォーメーションの標準配置）
    subbedOut?: string[]; // 交代反映でスタメンから控えに下がった player.id（控え一覧でグレー表示・控え選手CGに出さない・再出場の候補から外す）
    updatedAt?: number;
};

export type SubstitutionPair = { outId: string, inId: string };

/**
 * 交代済みの印を外した subbedOut。SDK の状態マージは空配列で既存の配列を上書きしないので、
 * 空にするときは [''] を書く（'' はどの選手 id とも一致しない）
 */
export const CLEARED_SUBBED_OUT = [''];

/**
 * 交代反映: OUT 選手（スタメン）と IN 選手（控え）の枠を入れ替え、OUT 選手を交代済みにする。
 * 反映できなかった組は理由を返す（すでに反映済み・スタメンにいない など）
 */
export function applySubstitutions(lineup: TeamLineup, pairs: SubstitutionPair[], nameOf: (id: string) => string) {
    const starters = { ...(lineup.starters || {}) };
    const subs = Array.from({ length: SUB_SLOT_COUNT }, (_, i) => lineup.subs?.[i] || '');
    const subbedOut = (lineup.subbedOut || []).filter(Boolean);
    const applied: SubstitutionPair[] = [];
    const skipped: string[] = [];

    pairs.forEach(({ outId, inId }) => {
        const slotId = Object.keys(starters).find(k => starters[k] === outId);
        if (!slotId) {
            const inIsStarter = Object.values(starters).includes(inId);
            skipped.push(inIsStarter
                ? `${nameOf(outId)} → ${nameOf(inId)} はすでに反映済みです`
                : `${nameOf(outId)} はスタメンにいません`);
            return;
        }
        if (subbedOut.includes(inId)) {
            skipped.push(`${nameOf(inId)} は交代済みのため出場できません`);
            return;
        }
        starters[slotId] = inId;
        // IN 選手がいた控え枠に OUT 選手を入れる（控えに登録されていなければ空き枠へ）
        const inIdx = subs.indexOf(inId);
        const idx = inIdx >= 0 ? inIdx : subs.indexOf('');
        if (idx >= 0) subs[idx] = outId;
        if (!subbedOut.includes(outId)) subbedOut.push(outId);
        applied.push({ outId, inId });
    });

    return { lineup: { ...lineup, starters, subs, subbedOut, updatedAt: Date.now() }, applied, skipped };
}

export const TEAM_LINEUPS_KEY = 'team_lineups';
// 「Lineups を初期状態にする」を実行した時刻（CGOperation が 1Shot の選択を外す合図）
export const LINEUP_RESET_AT_KEY = 'lineup_reset_at';

export const emptyLineup = (): TeamLineup => ({ starters: {}, subs: Array(SUB_SLOT_COUNT).fill('') });

/** 旧形式 (left_lineup / right_lineup, 4-4-2 の FW1/FW2) を新しい枠に読み替える */
export function migrateStarters(old: Record<string, string> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!old) return out;
    FORMATION_SLOTS.forEach(slot => {
        if (old[slot.id]) out[slot.id] = old[slot.id];
    });
    if (!out.FW && old.FW1) out.FW = old.FW1;
    return out;
}

/** 登録済みかどうか（スタメンか控えが1人でもいる） */
export function hasRegistered(lineup?: TeamLineup | null): boolean {
    if (!lineup) return false;
    return Object.values(lineup.starters || {}).some(Boolean) || (lineup.subs || []).some(Boolean);
}

const findPlayer = (players: Player[], id?: string) => (id ? players.find(p => p.id === id) : undefined);

/** 登録順のスタメン選手（フォーメーション枠順） */
export function registeredStarters(lineup: TeamLineup | undefined, players: Player[]): Player[] {
    return FORMATION_SLOTS
        .map(slot => findPlayer(players, lineup?.starters?.[slot.id]))
        .filter((p): p is Player => !!p);
}

/** 登録順の控え選手 */
export function registeredSubs(lineup: TeamLineup | undefined, players: Player[]): Player[] {
    return (lineup?.subs || [])
        .map(id => findPlayer(players, id))
        .filter((p): p is Player => !!p);
}

export const formatGrade = (grade?: string) => {
    if (!grade) return '';
    return grade.includes('年') ? `(${grade})` : `(${grade}年)`;
};

const SUB_POSITION_IMAGES: Record<string, string> = {
    GK: 'img/HD2D_F01_new_BaseGK_FIX.png',
    DF: 'img/HD2D_F01_new_BaseDF_FIX.png',
    MF: 'img/HD2D_F01_new_BaseMF_FIX.png',
    FW: 'img/HD2D_F01_new_BaseFW.png'
};

const POSITION_ALIASES: [RegExp, string][] = [
    [/^(GK|G\.K\.?|GOALKEEPER|ゴールキーパー|キーパー)/, 'GK'],
    [/^(DF|D\.F\.?|DEFENDER|ディフェンダー|ディフェンス)/, 'DF'],
    [/^(MF|M\.F\.?|MIDFIELDER|ミッドフィルダー|ミッドフィールダー)/, 'MF'],
    [/^(FW|F\.W\.?|FORWARD|フォワード)/, 'FW']
];

/**
 * ポジションの表記ゆれ（全角「ＧＫ」・小文字・空白・「キーパー」など）を GK/DF/MF/FW に揃える。
 * どれにも当てはまらなければ空白を詰めた元の値を返す
 */
export function normalizePosition(position?: string): string {
    const v = (position || '')
        .replace(/[Ａ-Ｚａ-ｚ．]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
        .replace(/[\s　]+/g, '')
        .toUpperCase();
    const hit = POSITION_ALIASES.find(([re]) => re.test(v));
    return hit ? hit[1] : v;
}

/** 選手交代1枚／2枚の OUT/IN ベース画像（ポジション帯）。ポジション不明時は MF */
export function subChangeBaseImage(kind: 'OUT' | 'IN', position?: string) {
    const pos = normalizePosition(position);
    return `img/HD2D_S04_Base${kind}_${['GK', 'DF', 'MF', 'FW'].includes(pos) ? pos : 'MF'}.png`;
}

/**
 * フォーメーション左／右のプレート画像（PSn_ポジション）。
 * 選手登録のポジション（GK/DF/MF/FW）を優先し、未登録・不明なら陣形の枠の役割で選ぶ
 */
export function formationPositionImage(registered: string | undefined, slotRole: Role = 'MF') {
    const pos = normalizePosition(registered);
    const role = (['GK', 'DF', 'MF', 'FW'] as const).find(r => r === pos) || slotRole;
    return `img/HD2D_F01_new_Base${role}.png`;
}

/**
 * フォーメーション左／右のペイロード（空枠は '' を送り、テロップ側で非表示になる）。
 * <ps>_X / <ps>_Y はプレート左上の座標で、テロップの customJs がグループ位置に反映する。
 * ColorRect / ColorRect2 / ColorEdge はチームカラー一式（チームカラーザブトンに反映）。
 */
export function buildFormationPayload(
    lineup: TeamLineup | undefined, players: Player[], schoolLabel: string,
    side: 'left' | 'right', fallbackSystem: string, colors: TeamColorSet
) {
    const data: Record<string, string> = { '学校名': schoolLabel, ...teamColorKeys(colors) };
    const positions = resolvePositions(lineup?.formation, fallbackSystem);
    const roles = roleMap(lineup?.formation?.system || fallbackSystem);
    FORMATION_SLOTS.forEach(slot => {
        const p = findPlayer(players, lineup?.starters?.[slot.id]);
        const pos = toSidePosition(positions[slot.ps], side);
        data[`${slot.ps}_ポジション`] = formationPositionImage(p?.position, roles[slot.ps]);
        data[`${slot.ps}_氏名`] = p?.name || '';
        data[`${slot.ps}_背番号`] = p?.number || '';
        data[`${slot.ps}_学年`] = formatGrade(p?.grade);
        data[`${slot.ps}_X`] = String(pos.x);
        data[`${slot.ps}_Y`] = String(pos.y);
    });
    return data;
}

const SUB_POSITION_ORDER = ['GK', 'DF', 'MF', 'FW'];

// 背番号を数値で比べる（全角数字も可）。背番号なしは同じポジションの最後
const numberRank = (number?: string) => {
    const n = parseInt((number || '').replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)), 10);
    return Number.isNaN(n) ? Infinity : n;
};

/** 控え選手CGの並び: GK > DF > MF > FW（ポジション不明は最後）、同じポジションは背番号の昇順 */
export function sortSubsForCg(subs: Player[]): Player[] {
    const posRank = (p: Player) => {
        const i = SUB_POSITION_ORDER.indexOf(normalizePosition(p.position));
        return i >= 0 ? i : SUB_POSITION_ORDER.length;
    };
    return [...subs].sort((a, b) => posRank(a) - posRank(b) || numberRank(a.number) - numberRank(b.number));
}

/**
 * サブ下位置左のペイロード（ポジション帯の画像は選手のポジションから選ぶ。ColorRect など はチームカラー一式）。
 * 控えは sortSubsForCg の順に 選手名1 から詰めて入れ、残りの枠は空にする。
 * 交代でスタメンから下がった選手（subbedOut）は出さない
 */
export function buildSubsPayload(lineup: TeamLineup | undefined, players: Player[], schoolLabel: string, colors: TeamColorSet) {
    const data: Record<string, string> = { '学校名': schoolLabel, ...teamColorKeys(colors) };
    const subs = sortSubsForCg(registeredSubs(lineup, players).filter(p => !lineup?.subbedOut?.includes(p.id)));
    for (let i = 0; i < SUB_SLOT_COUNT; i++) {
        const p = subs[i];
        const n = i + 1;
        const pos = normalizePosition(p?.position);
        data[`選手名${n}`] = p?.name || '';
        data[`背番号${n}`] = p?.number || '';
        data[`学年${n}`] = formatGrade(p?.grade);
        data[`ポジション${n}`] = p ? (SUB_POSITION_IMAGES[pos] || '') : '';
    }
    return data;
}
