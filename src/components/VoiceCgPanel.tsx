import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSyncedState } from '@sdk/TelopHubSDK';
import { useTelop } from '../utils/telop';
import type { Player } from './PlayerRegistry';
import { TeamConfig, DEFAULT_TEAM_CONFIGS } from './TeamSettings';
import { useTeamStaff, registeredStaff, staffComments } from '../utils/staff';
import { useClearForTake, takeOrUpdate } from '../utils/cgExclusive';
import { useMatchLog, playerFields } from '../utils/useMatchLog';
import { playerComments, playerPhotoUrl, buildPlayerOneShotPayload, buildStaffOneShotPayload } from '../utils/oneShotPayload';
import { teamColorSet } from '../utils/teamColor';
import { loadReadingTokenizer, readingOf } from '../utils/voice/reading';
import { kanaKey } from '../utils/voice/kana';
import { colorNameOf } from '../utils/voice/colorWords';
import {
    VOICE_CGS, DEFAULT_VOICE_CG, voiceCgDef, VoiceCgId, VoiceCgAliases, VoiceTarget, VoiceParse,
    prepareTargets, parseAlternatives, findSide, SideWords
} from '../utils/voice/voiceMatch';
import {
    EngineKind, EngineState, SpeechEngine, createOnlineEngine, createOfflineEngine, onlineEngineAvailable, pickEngine
} from '../utils/voice/speechEngines';
import { parseCommand, VoiceCommand, SideRoster } from '../utils/voice/voiceCommands';
import { useCgQueueRegister, useCgQueue, nextQueueItem, QUEUE_VOICE_SELECT, QUEUE_VOICE_TAKE } from '../utils/cgQueue';
import { MatchLogDraft } from '../utils/matchLog';
import { useSubTeams } from './WeatherStatsSubControl';
import VoiceCommandCard, { VoiceCardActions } from './VoiceCommandCard';
import { isPvMode, pvOnSend, usePv } from '../utils/pv';
import { KEEP_ON_TAKE, usePvSendToOnAir, useOnAirCgClear } from '../utils/cgExclusive';
import { useBigScorePk } from '../utils/useBigScorePk';
import { runVoiceAction } from '../utils/voice/voiceActions';
import {
    VOICE_KEYWORDS_KEY, VOICE_KEYWORD_CGS, KeywordHit, matchKeyword, parseKeywordSettings,
    TEAM_KEYWORD_ITEMS, STANDBY_WORDS, TAKE_WORDS, voiceKeywordItem, keywordHitLength
} from '../utils/voice/voiceKeywords';

/**
 * 音声で選手・スタッフと CG を選び、確認してから TAKE（または Q登録）する。
 * 選手交代（「13番アウト 20番イン」）・気象（「気温22.3度 湿度81」）・得点者（「前半39分 創成 10番」）も聞き取り、
 * それぞれの確認カード（VoiceCommandCard）で TAKE / Q登録 / ログに記録 する。
 * Voice Keywords タブで登録したキーワード（CG 名・操作コマンド）を言うと、その CG の TAKE・操作を確認カードの「実行」で行う
 * （「確認なしで実行」にした項目はすぐ実行する）。
 * - 手動モード: マイクを使わない（今までどおりの操作だけ）
 * - 音声優先モード: 聞き取った内容で選択を置き換える（下の 1Shot パネルの選手も合わせる）。送出は TAKE ボタン
 *   （⚡ 自動送出 ON のときは、選んだ 1Shot / 1Shotカードをすぐ TAKE。2 番目の候補が近いときは確認カードで待つ）
 * モードは開くたびに手動操作から（読み込み直せば必ず操作できる状態に戻す）。認識エンジンは端末ごとの設定。CG のふりがなは共有。
 * 音声優先で待ち受けるのは同じブラウザの 1 タブだけ（マイクの奪い合いで認識が止まり続けないように）。
 */

type Mode = 'manual' | 'voice';
type EnginePref = 'auto' | EngineKind;
type Pending = { target: VoiceTarget, cg: VoiceCgId, parse: VoiceParse | null, at: number };
/** 「リストをスタンバイして」で選んだ CG Queue List の項目（「テイク」か TAKE ボタンで送出） */
type QueueStandby = { id: string, label: string, no: number };

// 確認カードを操作するコマンド（出ている確認カードは消さずに、そのカードに対して実行する）
const CARD_COMMANDS = ['cmd.take', 'cmd.queue_register', 'cmd.queue_standby', 'cmd.onair_clear'];

// 音声優先で待ち受けるタブを 1 つにするためのロック名
const MIC_LOCK = 'telops-soccer-voice-mic';

declare const __BUILD_TIME__: string;
const ENGINE_KEY = 'voice_cg_engine';
export const ALIASES_KEY = 'voice_cg_aliases_json';
// 学校ごとに足したチームカラーの呼び方 { 学校名: ['えんじ', ...] }（全端末で共有）
export const TEAM_COLOR_WORDS_KEY = 'voice_team_color_words_json';
// キーワードで TAKE する CG のテロップ（その CG のパネルが画面に無いとき、今のデータのまま送出する）
const KEYWORD_TELOPS = Array.from(new Set(VOICE_KEYWORD_CGS.map(c => c.telop!).filter(Boolean)));

const readLocal = <T extends string>(key: string, fallback: T, allowed: T[]): T => {
    try {
        const v = localStorage.getItem(key) as T | null;
        return v && allowed.includes(v) ? v : fallback;
    } catch {
        return fallback;
    }
};
const writeLocal = (key: string, v: string) => {
    try { localStorage.setItem(key, v); } catch { /* 保存できなくても動く */ }
};

/** 学校のチームカラーの呼び方（色コードから自動で作ったもの + 設定で足したもの） */
export type TeamColorWords = { school: string, side: 'left' | 'right', colors: string[], auto: { label: string, words: string[] }[], extra: string[], words: string[] };
const parseColorWords = (json: string | null | undefined): Record<string, string[]> => {
    if (typeof json !== 'string') return {};
    try {
        const v = JSON.parse(json);
        return v && typeof v === 'object' ? v : {};
    } catch {
        return {};
    }
};

const parseAliases = (json: string | null | undefined): VoiceCgAliases => {
    if (typeof json !== 'string') return {};
    try {
        const v = JSON.parse(json);
        return v && typeof v === 'object' ? v : {};
    } catch {
        return {};
    }
};

/** チーム名で指定したキーワードの表示名（「フォーメーション（札幌創成・左）」） */
const teamHitLabel = (hit: KeywordHit) =>
    `${hit.item.label.replace('（チーム名で指定）', '')}（${hit.team || '?'}・${hit.side === 'right' ? '右' : '左'}）`;

const CARD_IMAGES: Record<'card_yellow1' | 'card_yellow2' | 'card_red', { img: string, cardType: string }> = {
    card_yellow1: { img: 'img/Yellow1_15.png', cardType: 'yellow1' },
    card_yellow2: { img: 'img/Yellow2_15.png', cardType: 'yellow2' },
    card_red: { img: 'img/Red_15.png', cardType: 'red' }
};
const ONE_SHOT_MODES: Partial<Record<VoiceCgId, 'pro2' | 'today' | 'total'>> = { '1shot_pro2': 'pro2', '1shot_today': 'today', '1shot_total': 'total' };

export default function VoiceCgPanel({ leftSchool, rightSchool, leftPlayers, rightPlayers, onSelectPlayer }: {
    leftSchool: string,
    rightSchool: string,
    leftPlayers: Player[], // Starters + Subs
    rightPlayers: Player[],
    onSelectPlayer: (playerId: string) => void
}) {
    // 開いたときは必ず手動操作から（音声優先で不具合が出ても、読み込み直せば操作できる状態に戻る）
    const [mode, setModeState] = useState<Mode>('manual');
    const [enginePref, setEnginePrefState] = useState<EnginePref>(() => readLocal<EnginePref>(ENGINE_KEY, 'auto', ['auto', 'online', 'offline']));
    const [engineKind, setEngineKind] = useState<EngineKind | null>(null);
    const [engineState, setEngineState] = useState<EngineState>('idle');
    const [engineMessage, setEngineMessage] = useState('');
    const [partial, setPartial] = useState('');
    const [pending, setPending] = useState<Pending | null>(null);
    // 1Shot 以外の指示（選手交代・気象・得点者）の確認カード。pending とどちらか一方だけ出す
    const [command, setCommand] = useState<VoiceCommand | null>(null);
    // キーワード（CG 名・操作コマンド）の確認カード
    const [keywordHit, setKeywordHit] = useState<KeywordHit | null>(null);
    // 「リストをスタンバイして」で選んだキューの項目の確認カード
    const [queueStandby, setQueueStandbyState] = useState<QueueStandby | null>(null);
    const queueStandbyRef = useRef(queueStandby);
    queueStandbyRef.current = queueStandby;
    // 選手交代・気象の確認カードの TAKE / Q登録（音声の「テイク」「リストに保存して」で押す）
    const cardActionsRef = useRef<VoiceCardActions>({});
    // チームを言わなかった交代で使うチーム（直前に選んだ選手・交代のチーム）
    const lastSideRef = useRef<'left' | 'right'>('left');
    const [log, setLog] = useState<{ text: string, result: string, at: number }[]>([]);
    // 自動送出: 音声優先で選んだ 1Shot / 1Shotカード を確認カードを待たずに TAKE する。開くたびに OFF から（意図しない送出を防ぐ）
    const [autoTake, setAutoTake] = useState(false);
    const [showSettings, setShowSettings] = useState(false);
    const [lockBusy, setLockBusy] = useState(false); // 別のタブが音声優先を使っている
    const [stealNonce, setStealNonce] = useState(0); // 「このタブで使う」を押した回数（押すとほかのタブから引き取る）
    const [tokenizer, setTokenizer] = useState<Awaited<ReturnType<typeof loadReadingTokenizer>>>(null);
    const [aliasesJson, setAliasesJson] = useSyncedState<string | null>(ALIASES_KEY, null);
    const aliases = useMemo(() => parseAliases(aliasesJson), [aliasesJson]);
    const [colorWordsJson, setColorWordsJson] = useSyncedState<string | null>(TEAM_COLOR_WORDS_KEY, null);
    const extraColorWords = useMemo(() => parseColorWords(colorWordsJson), [colorWordsJson]);
    const [keywordsJson] = useSyncedState<string | null>(VOICE_KEYWORDS_KEY, null);
    const keywordSettings = useMemo(() => parseKeywordSettings(keywordsJson), [keywordsJson]);
    const keywordTelops = KEYWORD_TELOPS.map(name => ({ name, telop: useTelop(name) }));
    const bigScorePk = useBigScorePk();

    const oneShot = useTelop('1Shot');
    const oneShotCard = useTelop('1Shotカード');
    const clearForTake = useClearForTake();
    const { record: recordLog } = useMatchLog();
    const registerQueue = useCgQueueRegister();
    const [cgQueue] = useCgQueue();
    const subTeams = useSubTeams();
    const [teamConfigs] = useSyncedState<TeamConfig[]>('team_configs', DEFAULT_TEAM_CONFIGS);
    const [globalPhotoEnabled] = useSyncedState<boolean>('global_photo_enabled', true);
    const [oaLeftTeam] = useSyncedState<string>('oa_left_team', '札幌創成');
    const [oaRightTeam] = useSyncedState<string>('oa_right_team', '帯広北');
    const { staffOf } = useTeamStaff();
    const teams = teamConfigs && teamConfigs.length > 0 ? teamConfigs : DEFAULT_TEAM_CONFIGS;

    // ---------------------------------------------------------------- 候補（出場 2 校の選手・スタッフ）
    const targets = useMemo<VoiceTarget[]>(() => {
        const list: VoiceTarget[] = [];
        const addSide = (side: 'left' | 'right', school: string, players: Player[]) => {
            players.forEach(p => list.push({
                key: `p_${p.id}`, kind: 'player', side, school, name: p.name, number: p.number || '',
                label: `#${p.number} ${p.name}`, player: p, kanaMissing: !p.kana
            }));
            if (school) registeredStaff(staffOf(school)).forEach((m, i) => list.push({
                key: `s_${school}_${i}_${m.name}`, kind: 'staff', side, school, name: m.name, number: '',
                label: `${m.role} ${m.name}`, staff: m, kanaMissing: !m.kana
            }));
        };
        addSide('left', leftSchool, leftPlayers);
        addSide('right', rightSchool, rightPlayers);
        return list;
    }, [leftSchool, rightSchool, leftPlayers, rightPlayers, staffOf]);

    const prepared = useMemo(
        () => prepareTargets(targets, t => (t.player?.kana || t.staff?.kana || ''), tokenizer),
        [targets, tokenizer]
    );
    // チームカラーの呼び方（「赤の13番」）。カラー1 と、2 色のチームはカラー2 も
    const teamColorWords = useMemo<TeamColorWords[]>(() => (['left', 'right'] as const).map(side => {
        const school = side === 'left' ? leftSchool : rightSchool;
        const set = teamColorSet(teams.find(t => t.name === school), side);
        const colors = set.color2 && set.color2 !== set.color ? [set.color, set.color2] : [set.color];
        const auto = colors.map(colorNameOf).filter((c): c is { label: string, words: string[] } => !!c);
        const extra = extraColorWords[school] || [];
        return { school, side, colors, auto, extra, words: [...auto.flatMap(c => c.words), ...extra] };
    }), [teams, leftSchool, rightSchool, extraColorWords]);

    const sideWords = useMemo(() => {
        const schoolWords = (side: 'left' | 'right', school: string) => {
            const cfg = teams.find(t => t.name === school);
            return [school, cfg?.oneShotName || '', side === 'left' ? '左' : '右', side === 'left' ? 'ひだり' : 'みぎ'].filter(Boolean);
        };
        // 両チームが同じ色の呼び方を持つとき（青と水色の「あお」など）は、その呼び方ではチームを決めない
        const [l, r] = teamColorWords;
        const shared = new Set(l.words.filter(w => r.words.includes(w)));
        return {
            left: schoolWords('left', leftSchool), right: schoolWords('right', rightSchool),
            leftColors: l.words.filter(w => !shared.has(w)), rightColors: r.words.filter(w => !shared.has(w))
        };
    }, [teams, leftSchool, rightSchool, teamColorWords]);

    // チーム名で指定するキーワード（「創成フォーメーション」）の、左右チームの呼び方。
    // 1Shot と同じ呼び方（学校名・1Shot 表記・左右・チームカラー）に、小得点・大得点・フォーメーションの表記とその読みを足す。
    // 左右は OA 左右チーム（leftSchool / rightSchool）なので、サイドチェンジ後は自動で入れ替わる
    const teamSideWords = useMemo<SideWords>(() => {
        const names = (school: string) => {
            const cfg = teams.find(t => t.name === school);
            const list = [school, cfg?.oneShotName, cfg?.smallScoreName, cfg?.bigScoreName, cfg?.formationTelopName]
                .filter((w): w is string => !!w && !!w.trim()).map(w => w.replace(/[\s　]/g, ''));
            const readings = tokenizer ? list.map(w => kanaKey(readingOf(tokenizer, w))).filter(k => k.length >= 2) : [];
            return Array.from(new Set([...list, ...readings]));
        };
        return {
            left: Array.from(new Set([...sideWords.left, ...names(leftSchool)])),
            right: Array.from(new Set([...sideWords.right, ...names(rightSchool)])),
            leftColors: sideWords.leftColors, rightColors: sideWords.rightColors
        };
    }, [teams, leftSchool, rightSchool, sideWords, tokenizer]);

    // 交代の背番号を選手にするための、チームごとのスタメン・控え（Lineups）
    const rosterOf = (side: 'left' | 'right'): SideRoster => ({
        starters: subTeams.startersOf(side),
        subs: subTeams.subsOf(side),
        subbedOut: subTeams.subsOf(side).filter(p => subTeams.isSubbedOut(side, p.id)).map(p => p.id)
    });
    const rosters = { left: rosterOf('left'), right: rosterOf('right') };

    // 最新の値をエンジンのコールバックから読む
    /**
     * キーワードの項目を実行する。そのパネルが登録した処理（ボタンと同じ）を使い、無ければ CG は今のデータのまま送出する。
     * 戻り値は結果の説明（ログ用）
     */
    const runKeyword = (hit: KeywordHit): string => {
        if (CARD_COMMANDS.includes(hit.item.id)) return runCardCommand(hit.item.id);
        // チーム名で指定する項目（フォーメーション・控え選手）は、言ったチームが今いる側の項目（左/右）で実行する
        const pair = TEAM_KEYWORD_ITEMS[hit.item.id];
        const item = pair && hit.side ? (voiceKeywordItem(pair[hit.side]) || hit.item) : hit.item;
        const label = pair && hit.side ? teamHitLabel(hit) : item.label;
        if (pair && !hit.side) return `⚠ ${label}: チーム名が分かりません`;
        if (runVoiceAction(item.id)) return `${label} を実行`;
        if (item.id === 'cg.big_score_pk') {
            bigScorePk.take();
            return `${label} を実行`;
        }
        const entry = item.telop ? keywordTelops.find(t => t.name === item.telop) : undefined;
        if (entry) {
            const { telop, name } = entry;
            takeOrUpdate(telop, telop.data, KEEP_ON_TAKE.includes(name) ? undefined : () => clearForTake(name));
            return `${label} を送出（今のデータのまま）`;
        }
        const why = item.id.startsWith('cmd.oneshot') ? '1Shot の選手を選んでください'
            : item.id === 'cmd.scorer_cut_change' ? '得点者込み・2 ページ以上のときだけ使えます'
            : '今の画面では使えません';
        return `⚠ ${label}: ${why}`;
    };

    // 自動送出の ON/OFF と TAKE 処理（TAKE 処理は下で定義するので、定義したあとに入れる）
    const autoTakeRef = useRef<{ on: boolean, take: (p: Pending) => void }>({ on: false, take: () => {} });
    const latest = useRef({ prepared, tokenizer, aliases, sideWords, onSelectPlayer, rosters, keywordSettings, runKeyword, teamSideWords, leftSchool, rightSchool });
    latest.current = { prepared, tokenizer, aliases, sideWords, onSelectPlayer, rosters, keywordSettings, runKeyword, teamSideWords, leftSchool, rightSchool };

    // ---------------------------------------------------------------- 認識結果 → 選択
    const handleFinal = useCallback((alternatives: string[]) => {
        setPartial('');
        const { prepared, tokenizer, aliases, sideWords, onSelectPlayer, rosters, keywordSettings, runKeyword, teamSideWords, leftSchool, rightSchool } = latest.current;
        const text = alternatives[0] || '';
        const addLog = (result: string) => setLog(prev => [{ text, result, at: Date.now() }, ...prev].slice(0, 8));

        // 選手交代・気象・得点者の言い方なら、その確認カードを出す
        const cmd = parseCommand(alternatives, { targets: prepared, tokenizer, sideWords, rosters, lastSide: lastSideRef.current });
        if (cmd) {
            setPending(null);
            setKeywordHit(null);
            setQueueStandby(null);
            setCommand(cmd);
            if (cmd.kind === 'sub') lastSideRef.current = cmd.side;
            if (cmd.kind === 'goal' && cmd.side) lastSideRef.current = cmd.side;
            addLog(cmd.kind === 'sub' ? `選手交代 ${cmd.pairs.length >= 2 ? '2枚' : '1枚'}（${cmd.pairs.map(p => `${p.outNo || '?'}→${p.inNo || '?'}`).join('・')}）`
                : cmd.kind === 'weather' ? `気象（気温 ${cmd.temp ?? '?'} / 湿度 ${cmd.humidity ?? '?'}）`
                    : `得点者（${cmd.period || ''}${cmd.minute}分${cmd.plus ? `+${cmd.plus}` : ''} ${cmd.candidates[0]?.target.label || '選手不明'}）`);
            return;
        }

        // Voice Keywords タブのキーワード（CG 名・操作コマンド）
        let hit = matchKeyword(alternatives, keywordSettings, tokenizer);
        if (hit && TEAM_KEYWORD_ITEMS[hit.item.id]) {
            // チーム名で指定する項目: 言ったチームが今 OA の左右どちらにいるか（サイドチェンジ後もその時点の左右で決まる）
            let side: 'left' | 'right' | null = null;
            for (const alt of alternatives) {
                const raw = (alt || '').normalize('NFKC').replace(/[\s　]/g, '').slice(-40);
                if (!raw) continue;
                side = findSide(raw, kanaKey(readingOf(tokenizer, raw)), teamSideWords).side;
                if (side) break;
            }
            if (!side) {
                setPending(null);
                setCommand(null);
                setKeywordHit(null);
                addLog(`⚠ ${hit.item.label}: チーム名が聞き取れません（例: 「創成フォーメーション」「左控え」）`);
                return;
            }
            // 「スタンバイ」→ 確認カードで待つ / 「テイク」→ すぐ TAKE / どちらもなければ項目の「確認なしで実行」の設定
            const said = (words: string[]) => alternatives.some(alt => !!alt && words.some(w => keywordHitLength(alt, w, tokenizer) > 0));
            const immediate = said(STANDBY_WORDS) ? false : said(TAKE_WORDS) ? true : hit.immediate;
            hit = { ...hit, side, team: side === 'left' ? leftSchool : rightSchool, immediate };
        }
        // TAKE・リスト操作は、今出ている確認カードに対して実行する（カードは消さない）
        if (hit && CARD_COMMANDS.includes(hit.item.id)) {
            addLog(`${runKeyword(hit)}（「${hit.keyword}」）`);
            return;
        }
        if (hit) {
            setPending(null);
            setCommand(null);
            setQueueStandby(null);
            if (hit.immediate) {
                setKeywordHit(null);
                addLog(`${runKeyword(hit)}（確認なし・「${hit.keyword}」）`);
            } else {
                setKeywordHit(hit);
                addLog(`${hit.side ? teamHitLabel(hit) : hit.item.label}（「${hit.keyword}」）→ 実行ボタンで実行`);
            }
            return;
        }

        const parse = parseAlternatives(alternatives, prepared, tokenizer, aliases, sideWords);
        if (!parse || parse.candidates.length === 0) {
            setLog(prev => [{ text, result: '該当なし', at: Date.now() }, ...prev].slice(0, 8));
            return;
        }
        const target = parse.candidates[0].target;
        let cg = parse.cg || DEFAULT_VOICE_CG;
        if (target.kind === 'staff' && !voiceCgDef(cg).staffOk) cg = DEFAULT_VOICE_CG;
        setCommand(null);
        setKeywordHit(null);
        setQueueStandby(null);
        const next: Pending = { target, cg, parse, at: Date.now() };
        setPending(next);
        lastSideRef.current = target.side;
        if (target.player) onSelectPlayer(target.player.id);

        // 自動送出 ON: 確認カードを待たずに TAKE。ただし 2 番目の候補が同じくらい近いときは取り違えを防ぐため確認カードで待つ
        let suffix = '';
        const auto = autoTakeRef.current;
        if (auto.on) {
            const cands = parse.candidates;
            const close = cands.length >= 2 && cands[0].score - cands[1].score < 0.05;
            if (close) suffix = ' → 候補が近いので確認待ち（自動送出しない）';
            else {
                auto.take(next);
                suffix = ' → 自動送出';
            }
        }
        setLog(prev => [{ text, result: `${target.label} / ${voiceCgDef(cg).label}${suffix}`, at: Date.now() }, ...prev].slice(0, 8));
    }, []);

    // ---------------------------------------------------------------- エンジン
    const engineRef = useRef<SpeechEngine | null>(null);
    const stopEngine = useCallback(() => {
        engineRef.current?.stop();
        engineRef.current = null;
        setEngineKind(null);
        setPartial('');
    }, []);

    const startEngine = useCallback(async (kind: EngineKind, allowFallback: boolean) => {
        stopEngine();
        setEngineMessage('');
        const callbacks = {
            onFinal: handleFinal,
            onPartial: setPartial,
            onState: (state: EngineState, message?: string) => {
                setEngineState(state);
                if (message) setEngineMessage(message);
                // auto でオンライン認識がネット切れで止まったら、オフラインに切り替えて続ける
                if (state === 'error' && kind === 'online' && allowFallback) {
                    setEngineMessage(`${message || 'オンライン認識が止まりました'} → オフライン認識に切り替えます`);
                    startEngine('offline', false);
                }
            }
        };
        const engine = kind === 'online' ? createOnlineEngine(callbacks) : createOfflineEngine(callbacks);
        engineRef.current = engine;
        setEngineKind(kind);
        try {
            await engine.start();
        } catch (err: any) {
            if (engineRef.current !== engine) return;
            setEngineState('error');
            setEngineMessage(err?.message || String(err));
            engineRef.current = null;
            setEngineKind(null);
        }
    }, [handleFinal, stopEngine]);

    // 音声優先モードの間だけマイクを使う。
    // 同じブラウザの複数タブで同時に待ち受けるとマイクを奪い合って認識が止まり続けるので、1 タブだけにする（Web Locks）
    useEffect(() => {
        if (mode !== 'voice') {
            stopEngine();
            setEngineState('idle');
            return;
        }
        let cancelled = false;
        let release: (() => void) | null = null;
        const begin = () => {
            if (cancelled) return;
            loadReadingTokenizer().then(t => { if (!cancelled) setTokenizer(t); });
            startEngine(pickEngine(enginePref), enginePref === 'auto');
        };
        const locks = (navigator as any).locks;
        let holding = false;
        const onLock = (lock: unknown, retries: number) => {
            if (cancelled) return undefined;
            if (!lock) {
                if (retries > 0) setTimeout(() => tryLock(retries - 1), 300);
                else {
                    setEngineState('error');
                    setLockBusy(true);
                    setEngineMessage('別のタブ（または TelopHub の画面に埋め込まれたダッシュボード）で音声優先が動いています。');
                }
                return undefined;
            }
            holding = true;
            setLockBusy(false);
            begin();
            // モードを切り替える・タブを閉じるまでロックを持ち続ける
            return new Promise<void>(resolve => { release = resolve; });
        };
        // 認識方式を変えたときなど、直前の待ち受けのロックが外れるのは少し後なので、何回か取り直す。
        // 「このタブで使う」を押したときは、ほかのタブのロックを奪う
        const tryLock = (retries: number, steal = false) => {
            locks.request(MIC_LOCK, steal ? { steal: true } : { ifAvailable: true }, (lock: unknown) => onLock(lock, retries))
                .catch(() => {
                    if (cancelled) return;
                    if (holding) {
                        // ほかのタブに奪われた → このタブは手動操作に戻る
                        setModeState('manual');
                        setPending(null);
                        setEngineMessage('別のタブで音声優先を使い始めたので、このタブは手動操作に戻しました');
                    } else begin(); // Web Locks が使えない環境
                });
        };
        if (locks?.request) tryLock(5, stealNonce > 0);
        else begin();
        return () => {
            cancelled = true;
            stopEngine();
            release?.();
        };
    }, [mode, enginePref, startEngine, stopEngine, stealNonce]);

    // 設定画面でふりがなを確かめるときも辞書を使う
    useEffect(() => {
        if (showSettings) loadReadingTokenizer().then(setTokenizer);
    }, [showSettings]);

    const setMode = (m: Mode) => { setModeState(m); setStealNonce(0); setLockBusy(false); if (m === 'manual') { setPending(null); setCommand(null); setKeywordHit(null); setQueueStandby(null); setEngineMessage(''); } };

    // キーワードの確認カードの「実行」
    const runKeywordHit = () => {
        if (!keywordHit) return;
        const result = runKeyword(keywordHit);
        setLog(prev => [{ text: keywordHit.transcript, result, at: Date.now() }, ...prev].slice(0, 8));
        setKeywordHit(null);
    };
    const setEnginePref = (p: EnginePref) => { setEnginePrefState(p); writeLocal(ENGINE_KEY, p); };

    // ---------------------------------------------------------------- TAKE / Q登録（確認後）
    /** 確認中の 1Shot の送出内容（テロップ・データ・キューの名前・当日操作ログ） */
    const pendingCg = (p: Pending | null = pending): { telopName: '1Shot' | '1Shotカード', payload: Record<string, any>, label: string, logEntries?: MatchLogDraft[] } | null => {
        if (!p) return null;
        const { target, cg } = p;
        const def = voiceCgDef(cg);
        if (target.player) {
            const player = target.player;
            const rawSchool = player.schoolName || (player.teamId === 'right' ? oaRightTeam : oaLeftTeam);
            const teamConfig = teams.find(t => t.name === rawSchool) ||
                teams.find(t => (player.teamId === 'right' ? t.name === oaRightTeam : t.name === oaLeftTeam));
            const comment = playerComments(player)[0] || { text: player.pro2Comment || '', isYellow: false };
            const base = (m: 'pro2' | 'today' | 'total') => buildPlayerOneShotPayload({
                player, teamConfig, side: player.teamId === 'right' ? 'right' : 'left', school: rawSchool, mode: m,
                commentText: comment.text || '', isYellow: false, photoUrl: playerPhotoUrl(player, globalPhotoEnabled !== false)
            });
            const tag = `#${player.number} ${player.name}`;
            const oneShotMode = ONE_SHOT_MODES[cg];
            if (oneShotMode) return { telopName: '1Shot', payload: base(oneShotMode), label: `${def.label} ${tag}` };
            const card = CARD_IMAGES[cg as keyof typeof CARD_IMAGES];
            return {
                telopName: '1Shotカード',
                payload: { ...base('pro2'), 'カード': card.img, 'cardType': card.cardType },
                label: `${def.label.replace('（1Shotカード）', '')} ${tag}`,
                logEntries: [{
                    type: cg === 'card_red' ? 'red' : 'yellow', team: rawSchool, ...playerFields(player),
                    ...(cg === 'card_yellow2' ? { note: '2枚目' } : {})
                }]
            };
        }
        if (target.staff && def.staffOk) {
            const teamConfig = teams.find(t => t.name === target.school);
            const comment = staffComments(target.staff)[0] || { text: '', isYellow: false };
            const payload = buildStaffOneShotPayload({ member: target.staff, teamConfig, side: target.side, school: target.school, comment });
            return { telopName: '1Shot', payload, label: `1Shot ${target.staff.role} ${target.staff.name}` };
        }
        return null;
    };

    // p: 自動送出のときは、聞き取った直後の確認カードの中身（state の pending はまだ変わっていない）
    const takePending = (p: Pending | null = pending) => {
        const cg = pendingCg(p);
        if (cg) {
            const telop = cg.telopName === '1Shot' ? oneShot : oneShotCard;
            telop.setData(cg.payload);
            takeOrUpdate(telop, cg.payload, () => clearForTake(cg.telopName));
            // PV モードでは、PV の「ONAIRへ送出」で OA に出したときに記録する。確認カードも残す（PV モードを終えてそのまま TAKE できる）
            const logEntries = cg.logEntries;
            if (isPvMode()) {
                if (logEntries) pvOnSend(cg.telopName, () => recordLog(logEntries));
                return;
            }
            if (logEntries) recordLog(logEntries);
        }
        setPending(null);
    };

    autoTakeRef.current = { on: mode === 'voice' && autoTake, take: p => takePending(p) };

    // CG Queue List にストック（送出は TAKE NEXT。カードは送出したときに当日操作ログへ記録される）
    const registerPending = () => {
        const cg = pendingCg();
        if (cg) registerQueue(cg.telopName, cg.label, cg.payload, cg.logEntries);
        setPending(null);
    };

    // ---------------------------------------------------------------- CG Queue List のスタンバイ（音声）
    /** スタンバイ中の項目を変える。一覧でもその項目を選択する（TAKE NEXT の対象）。null で選択も外す */
    // 聞き取りのコールバック（最初の描画の関数のまま）からも呼ぶので、今のスタンバイは ref で見る
    const setQueueStandby = (next: QueueStandby | null) => {
        if (queueStandbyRef.current || next) window.dispatchEvent(new CustomEvent(QUEUE_VOICE_SELECT, { detail: next?.id ?? null }));
        setQueueStandbyState(next);
    };
    // スタンバイ中の項目を一覧の TAKE NEXT・ダブルクリック・削除で送出／消したら、確認カードも閉じる
    const standbyItem = queueStandby ? (cgQueue || []).find(item => item.id === queueStandby.id) : undefined;
    const standbyGone = !!queueStandby && (!standbyItem || !!standbyItem.played);
    useEffect(() => {
        if (standbyGone) setQueueStandbyState(null);
    }, [standbyGone]);
    // PV モード: 「テイク」で PV モニターの CG を ONAIR へ送出（F1 と同じ）。「OAクリア」で ONAIR の CG を消す（F3 と同じ）
    const { layers: pvLayers } = usePv();
    const pvSendToOnAir = usePvSendToOnAir();
    const onAirCgClear = useOnAirCgClear();
    const takeQueueStandby = (s: QueueStandby | null = queueStandby) => {
        if (!s) return;
        window.dispatchEvent(new CustomEvent(QUEUE_VOICE_TAKE, { detail: s.id }));
        setQueueStandbyState(null);
    };

    /** 確認カードを操作するコマンド（テイク・リストに保存・リストをスタンバイ）。戻り値は結果の説明（ログ用） */
    const runCardCommand = (id: string): string => {
        if (id === 'cmd.queue_standby') {
            const item = nextQueueItem(cgQueue || [], queueStandby?.id);
            if (!item) return '⚠ リストをスタンバイ: CG Queue List に送出待ちの項目がありません';
            setPending(null);
            setCommand(null);
            setKeywordHit(null);
            setQueueStandby({ id: item.id, label: item.label, no: (cgQueue || []).indexOf(item) + 1 });
            return `リスト #${(cgQueue || []).indexOf(item) + 1} ${item.label} をスタンバイ →「テイク」で送出`;
        }
        if (id === 'cmd.onair_clear') {
            onAirCgClear();
            return 'OAクリア: ONAIR の CG を消しました（小得点・タイマー・AT は残す）';
        }
        if (id === 'cmd.take') {
            // PV モードで PV モニターに CG が出ていれば、それを ONAIR へ送出（F1 と同じ）。出ていなければ確認カードを PV に TAKE
            if (isPvMode() && pvLayers.length > 0) {
                pvSendToOnAir(pvLayers);
                return `ONAIRへ送出（PV）: ${pvLayers.map(l => l.name).join('・')}`;
            }
            if (command) {
                const take = cardActionsRef.current.take;
                if (!take) return command.kind === 'goal' ? '⚠ TAKE: 得点者は「ログに記録」ボタンで記録してください' : '⚠ TAKE: OUT と IN の選手をすべて選んでください';
                take();
                return `TAKE: ${command.kind === 'sub' ? '選手交代' : '気象'}`;
            }
            if (keywordHit) {
                const result = runKeyword(keywordHit);
                setKeywordHit(null);
                return `TAKE: ${result}`;
            }
            if (pending) {
                const label = pendingCg()?.label || pending.target.label;
                takePending();
                return `TAKE: ${label}`;
            }
            if (queueStandby) {
                takeQueueStandby();
                return `TAKE: リスト #${queueStandby.no} ${queueStandby.label}`;
            }
            return '⚠ TAKE: TAKE する確認カードがありません';
        }
        // cmd.queue_register
        if (command) {
            const register = cardActionsRef.current.register;
            if (!register) return command.kind === 'goal' ? '⚠ リストに保存: 得点者はリストに保存できません' : '⚠ リストに保存: OUT と IN の選手をすべて選んでください';
            register();
            return `リストに保存: ${command.kind === 'sub' ? '選手交代' : '気象'}`;
        }
        if (pending) {
            const label = pendingCg()?.label || pending.target.label;
            registerPending();
            return `リストに保存: ${label}`;
        }
        if (keywordHit) return `⚠ リストに保存: ${keywordHit.item.label} はリストに保存できません（1Shot・選手交代・気象の確認カードで使えます）`;
        return '⚠ リストに保存: 保存する確認カードがありません';
    };

    // ---------------------------------------------------------------- 表示
    const stateBadge = mode === 'manual' ? { text: '手動操作', color: '#888' }
        : engineState === 'listening' ? { text: `🎤 待ち受け中（${engineKind === 'online' ? 'オンライン' : 'オフライン'}）`, color: '#4caf50' }
        : engineState === 'loading' ? { text: '⏳ 準備中…', color: '#ffca28' }
        : engineState === 'error' ? { text: '⚠ 停止', color: '#f44336' }
        : { text: '停止中', color: '#888' };

    const pendingColor = pending ? teamColorSet(teams.find(t => t.name === pending.target.school), pending.target.side).color : '#666';
    const otherCandidates = (pending?.parse?.candidates || []).filter(c => c.target.key !== pending?.target.key).slice(0, 3);
    const cands = pending?.parse?.candidates || [];
    // 最初の候補のまま、2 番目が同じくらい近いとき
    const ambiguous = !!pending && cands.length >= 2 && cands[0].target.key === pending.target.key && cands[0].score - cands[1].score < 0.05;
    const missingKana = targets.filter(t => t.kanaMissing);

    return (
        <div className="glass-panel" style={{ padding: '12px 16px', border: `1px solid ${mode === 'voice' ? 'rgba(76,175,80,0.5)' : 'rgba(255,255,255,0.1)'}` }}>
            <div className="flex-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 'bold' }}>🎙 音声送出</span>
                    <div style={{ display: 'flex', borderRadius: 6, overflow: 'hidden', border: '1px solid rgba(255,255,255,0.15)' }}>
                        <button className={`btn ${mode === 'manual' ? 'btn-primary' : 'btn-secondary'}`} style={{ padding: '4px 12px', borderRadius: 0, fontSize: '0.8rem' }} onClick={() => setMode('manual')} title="マイクを使わない（今までどおりの操作）">
                            手動操作
                        </button>
                        <button className={`btn ${mode === 'voice' ? 'btn-success' : 'btn-secondary'}`} style={{ padding: '4px 12px', borderRadius: 0, fontSize: '0.8rem' }} onClick={() => setMode('voice')} title="聞き取った内容で選手と CG を選ぶ（送出は TAKE ボタン。⚡ 自動送出 ON ならすぐ TAKE）">
                            音声優先
                        </button>
                    </div>
                    <label
                        style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: '0.8rem', fontWeight: 'bold', cursor: mode === 'voice' ? 'pointer' : 'default',
                            padding: '3px 8px', borderRadius: 6, border: `1px solid ${autoTake && mode === 'voice' ? '#ff5252' : 'rgba(255,255,255,0.15)'}`,
                            background: autoTake && mode === 'voice' ? 'rgba(255,82,82,0.18)' : 'transparent', color: mode === 'voice' ? (autoTake ? '#ff8a80' : '#ccc') : '#666' }}
                        title="ON: 音声優先で選んだ 1Shot / 1Shotカードを、確認カードを待たずに TAKE する（候補が近いときは確認カードで待つ）。音声優先のときだけ使え、開くたびに OFF に戻る">
                        <input type="checkbox" checked={autoTake} disabled={mode !== 'voice'} onChange={e => setAutoTake(e.target.checked)} />
                        ⚡ 自動送出{autoTake && mode === 'voice' ? ' ON' : ''}
                    </label>
                    <select className="form-select" value={enginePref} onChange={e => setEnginePref(e.target.value as EnginePref)} style={{ width: 'auto', padding: '3px 6px', fontSize: '0.75rem' }} title="音声認識の方式（この端末だけの設定）">
                        <option value="auto">自動（ネットがあればオンライン）</option>
                        <option value="online" disabled={!onlineEngineAvailable()}>オンライン（ブラウザ）</option>
                        <option value="offline">オフライン（端末内）</option>
                    </select>
                    <span style={{ fontSize: '0.78rem', color: stateBadge.color, fontWeight: 'bold' }}>{stateBadge.text}</span>
                </div>
                <button className={`btn ${showSettings ? 'btn-primary' : 'btn-secondary'}`} style={{ padding: '3px 10px', fontSize: '0.75rem' }} onClick={() => setShowSettings(!showSettings)}>
                    🔤 ふりがな設定
                </button>
                <span style={{ fontSize: '0.65rem', color: '#666' }} title="この画面のビルド日時">build {__BUILD_TIME__}</span>
            </div>

            {engineMessage && <div style={{ fontSize: '0.75rem', color: engineState === 'error' ? '#ff8a80' : '#ffca28', marginTop: 6 }}>{engineMessage}</div>}
            {mode === 'voice' && lockBusy && (
                <button className="btn btn-warning" style={{ marginTop: 6, padding: '4px 12px', fontSize: '0.8rem', fontWeight: 'bold' }}
                    onClick={() => { setLockBusy(false); setEngineMessage(''); setStealNonce(n => n + 1); }}
                    title="ほかのタブの音声優先を止めて（手動操作に戻して）、このタブで待ち受けます">
                    🎤 このタブで音声優先を使う
                </button>
            )}

            {mode === 'voice' && (
                <div style={{ marginTop: 10 }}>
                    <div style={{ fontSize: '0.75rem', color: '#aaa', minHeight: '1.2em' }}>
                        {partial ? <>聞き取り中: <span style={{ color: '#fff' }}>{partial}</span></> : '例:「13番 浅田」「赤の13番」「浅田 イエロー」「札幌創成の総監督」「創成 13番アウト 20番イン」「気温22.3度 湿度81」「前半39分 創成 10番」'}
                    </div>

                    {command ? (
                        <VoiceCommandCard command={command} onChange={setCommand} onDone={() => setCommand(null)} actionsRef={cardActionsRef} />
                    ) : keywordHit ? (
                        <div style={{ marginTop: 8, padding: '10px 12px', borderRadius: 8, background: 'rgba(0,0,0,0.35)', border: `2px solid ${keywordHit.item.group === 'cg' ? '#4caf50' : '#ff9800'}` }}>
                            <div className="flex-between" style={{ gap: 8, flexWrap: 'wrap' }}>
                                <div>
                                    <div style={{ fontSize: '1.15rem', fontWeight: 'bold' }}>
                                        {keywordHit.item.group === 'cg' ? '🎬 ' : '⚙ '}{keywordHit.side ? teamHitLabel(keywordHit) : keywordHit.item.label}
                                        <span style={{ fontSize: '0.8rem', color: '#ffca28', marginLeft: 8 }}>{keywordHit.item.group === 'cg' ? 'CG TAKE' : '操作コマンド'}</span>
                                    </div>
                                    <div style={{ fontSize: '0.72rem', color: '#aaa' }}>「{keywordHit.transcript}」（キーワード「{keywordHit.keyword}」）</div>
                                </div>
                                <div style={{ display: 'flex', gap: 8 }}>
                                    <button className="btn btn-success" style={{ padding: '8px 22px', fontWeight: 'bold', fontSize: '1rem' }} onClick={runKeywordHit}>
                                        {keywordHit.item.group === 'cg' ? 'TAKE' : '実行'}
                                    </button>
                                    <button className="btn btn-secondary" style={{ padding: '8px 12px' }} onClick={() => setKeywordHit(null)}>
                                        取消
                                    </button>
                                </div>
                            </div>
                        </div>
                    ) : queueStandby ? (
                        <div style={{ marginTop: 8, padding: '10px 12px', borderRadius: 8, background: 'rgba(0,0,0,0.35)', border: '2px solid #ffca28' }}>
                            <div className="flex-between" style={{ gap: 8, flexWrap: 'wrap' }}>
                                <div>
                                    <div style={{ fontSize: '1.15rem', fontWeight: 'bold' }}>
                                        📋 #{queueStandby.no} {queueStandby.label}
                                        <span style={{ fontSize: '0.8rem', color: '#ffca28', marginLeft: 8 }}>CG Queue List スタンバイ</span>
                                    </div>
                                    <div style={{ fontSize: '0.72rem', color: '#aaa' }}>「テイク」で送出／「リストをスタンバイして」でその次の項目</div>
                                </div>
                                <div style={{ display: 'flex', gap: 8 }}>
                                    <button className="btn btn-success" style={{ padding: '8px 22px', fontWeight: 'bold', fontSize: '1rem' }} onClick={() => takeQueueStandby()}>
                                        TAKE
                                    </button>
                                    <button className="btn btn-secondary" style={{ padding: '8px 12px' }} onClick={() => setQueueStandby(null)}>
                                        取消
                                    </button>
                                </div>
                            </div>
                        </div>
                    ) : pending ? (
                        <div style={{ marginTop: 8, padding: '10px 12px', borderRadius: 8, background: 'rgba(0,0,0,0.35)', border: `2px solid ${pendingColor}` }}>
                            <div className="flex-between" style={{ gap: 8, flexWrap: 'wrap' }}>
                                <div>
                                    <div style={{ fontSize: '1.15rem', fontWeight: 'bold' }}>
                                        {pending.target.label}
                                        <span style={{ fontSize: '0.8rem', color: '#ffca28', marginLeft: 8 }}>{pending.target.school}</span>
                                    </div>
                                    {pending.parse && <div style={{ fontSize: '0.72rem', color: '#aaa' }}>「{pending.parse.transcript}」{pending.parse.candidates[0] && `（${pending.parse.candidates[0].why}）`}</div>}
                                    {ambiguous && <div style={{ fontSize: '0.75rem', color: '#ff9800', fontWeight: 'bold' }}>⚠ 同じくらい近い候補があります。ほかの候補も確認してください</div>}
                                </div>
                                <div style={{ display: 'flex', gap: 8 }}>
                                    <button className="btn btn-success" style={{ padding: '8px 22px', fontWeight: 'bold', fontSize: '1rem' }} onClick={() => takePending()}>
                                        TAKE
                                    </button>
                                    <button className="btn btn-warning" style={{ padding: '8px 12px' }} onClick={registerPending} title="CG Queue List にストック（TAKE NEXT で送出）">
                                        Q登録
                                    </button>
                                    <button className="btn btn-secondary" style={{ padding: '8px 12px' }} onClick={() => setPending(null)}>
                                        取消
                                    </button>
                                </div>
                            </div>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                                {VOICE_CGS.filter(c => pending.target.kind === 'player' || c.staffOk).slice().reverse().map(c => (
                                    <button key={c.id}
                                        className={`btn ${pending.cg === c.id ? 'btn-warning' : 'btn-secondary'}`}
                                        style={{ padding: '3px 8px', fontSize: '0.75rem', fontWeight: pending.cg === c.id ? 'bold' : 'normal' }}
                                        onClick={() => setPending({ ...pending, cg: c.id })}>
                                        {c.label}
                                    </button>
                                ))}
                            </div>
                            {otherCandidates.length > 0 && (
                                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6, alignItems: 'center' }}>
                                    <span style={{ fontSize: '0.72rem', color: '#aaa' }}>ほかの候補:</span>
                                    {otherCandidates.map(c => (
                                        <button key={c.target.key} className="btn btn-secondary" style={{ padding: '2px 8px', fontSize: '0.72rem' }}
                                            onClick={() => {
                                                const cg = c.target.kind === 'staff' && !voiceCgDef(pending.cg).staffOk ? DEFAULT_VOICE_CG : pending.cg;
                                                setPending({ ...pending, target: c.target, cg });
                                                if (c.target.player) onSelectPlayer(c.target.player.id);
                                            }}>
                                            {c.target.label}（{c.target.school}）
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                    ) : (
                        <div style={{ marginTop: 8, padding: '10px 12px', borderRadius: 8, background: 'rgba(0,0,0,0.2)', color: '#888', fontSize: '0.85rem', textAlign: 'center' }}>
                            選手名・背番号・CG 名、選手交代・気温/湿度・得点（前半〇分）を話すと、ここに確認カードが出ます（送出は TAKE / Q登録 ボタンで）
                        </div>
                    )}

                    <input className="form-input" style={{ marginTop: 6, padding: '3px 8px', fontSize: '0.75rem' }}
                        placeholder="🧪 文字で試す（話す代わりに入力して Enter。聞き取りの確認用）"
                        onKeyDown={e => {
                            const el = e.currentTarget;
                            if (e.key === 'Enter' && el.value.trim()) { handleFinal([el.value.trim()]); el.value = ''; }
                        }} />

                    {log.length > 0 && (
                        <div style={{ marginTop: 6, fontSize: '0.7rem', color: '#888', display: 'flex', flexDirection: 'column', gap: 1 }}>
                            {log.slice(0, 3).map(l => <div key={l.at}>「{l.text}」→ {l.result}</div>)}
                        </div>
                    )}
                </div>
            )}

            {showSettings && (
                <VoiceAliasSettings
                    aliases={aliases}
                    onChange={next => setAliasesJson(JSON.stringify(next))}
                    missingKana={missingKana}
                    teamColorWords={teamColorWords}
                    onChangeColorWords={(school, words) => setColorWordsJson(JSON.stringify({ ...extraColorWords, [school]: words }))}
                />
            )}
        </div>
    );
}

/** CG のふりがな（言い方）を足す。ふりがな未登録の選手・スタッフも一覧で知らせる */
function VoiceAliasSettings({ aliases, onChange, missingKana, teamColorWords, onChangeColorWords }: {
    aliases: VoiceCgAliases,
    onChange: (next: VoiceCgAliases) => void,
    missingKana: VoiceTarget[],
    teamColorWords: TeamColorWords[],
    onChangeColorWords: (school: string, words: string[]) => void
}) {
    const [drafts, setDrafts] = useState<Partial<Record<VoiceCgId, string>>>({});
    const [colorDrafts, setColorDrafts] = useState<Record<string, string>>({});
    const [l, r] = teamColorWords;
    const shared = l.words.filter(w => r.words.includes(w));
    const cgWords = new Set(VOICE_CGS.flatMap(c => [...c.defaultAliases, ...(aliases[c.id] || [])]));
    return (
        <div style={{ marginTop: 10, padding: '10px 12px', borderRadius: 8, background: 'rgba(0,0,0,0.25)', fontSize: '0.8rem' }}>
            <div style={{ fontWeight: 'bold', marginBottom: 6 }}>チームカラーの呼び方（「赤の13番」のように使う）</div>
            <div style={{ color: '#aaa', fontSize: '0.72rem', marginBottom: 8 }}>
                Team Settings のチームカラーから自動で決まります。ほかの呼び方（例: えんじ、すかいぶるー）は読点「、」区切りで足せます。全端末で共有されます。
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 }}>
                {teamColorWords.map(t => {
                    const draft = colorDrafts[t.school] ?? t.extra.join('、');
                    const clash = t.extra.filter(w => cgWords.has(w));
                    return (
                        <div key={t.side} style={{ display: 'grid', gridTemplateColumns: '170px 1fr', gap: 8, alignItems: 'center' }}>
                            <span style={{ fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: 6 }}>
                                {t.colors.map(c => <span key={c} style={{ width: 14, height: 14, borderRadius: 3, background: c, border: '1px solid rgba(255,255,255,0.3)' }} />)}
                                {t.school || (t.side === 'left' ? '左チーム' : '右チーム')}
                            </span>
                            <div>
                                <div style={{ color: '#aaa', fontSize: '0.7rem', marginBottom: 2 }}>
                                    自動: {t.auto.length > 0 ? t.auto.map(a => `${a.label}（${a.words.join('、')}）`).join(' / ') : '色を判定できません'}
                                </div>
                                <input className="form-input" style={{ padding: '3px 8px', fontSize: '0.8rem' }} placeholder="追加の呼び方（例: えんじ）"
                                    value={draft}
                                    onChange={e => setColorDrafts({ ...colorDrafts, [t.school]: e.target.value })}
                                    onBlur={() => {
                                        onChangeColorWords(t.school, draft.split(/[、,，\s]+/).map(w => w.trim()).filter(Boolean));
                                        setColorDrafts(d => { const n = { ...d }; delete n[t.school]; return n; });
                                    }} />
                                {clash.length > 0 && <div style={{ color: '#ff9800', fontSize: '0.7rem' }}>⚠ {clash.join('、')} は CG の呼び方と同じです（カードなどと取り違えます）</div>}
                            </div>
                        </div>
                    );
                })}
                {shared.length > 0 && (
                    <div style={{ color: '#ff9800', fontSize: '0.72rem' }}>
                        ⚠ 両チーム共通の呼び方（{shared.join('、')}）ではチームを決められません。学校名か、片方だけの呼び方を使ってください。
                    </div>
                )}
            </div>

            <div style={{ fontWeight: 'bold', marginBottom: 6 }}>CG のふりがな（呼び方）</div>
            <div style={{ color: '#aaa', fontSize: '0.72rem', marginBottom: 8 }}>
                標準の呼び方に加えて、追加の呼び方をひらがな・カタカナで登録できます（読点「、」区切り）。全端末で共有されます。
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {VOICE_CGS.slice().reverse().map(c => {
                    const extra = aliases[c.id] || [];
                    const draft = drafts[c.id] ?? extra.join('、');
                    return (
                        <div key={c.id} style={{ display: 'grid', gridTemplateColumns: '170px 1fr', gap: 8, alignItems: 'center' }}>
                            <span style={{ fontWeight: 'bold' }}>{c.label}</span>
                            <div>
                                <div style={{ color: '#aaa', fontSize: '0.7rem', marginBottom: 2 }}>標準: {c.defaultAliases.join('、')}</div>
                                <input className="form-input" style={{ padding: '3px 8px', fontSize: '0.8rem' }} placeholder="追加の呼び方（例: ぷろふ、しょうかいかーど）"
                                    value={draft}
                                    onChange={e => setDrafts({ ...drafts, [c.id]: e.target.value })}
                                    onBlur={() => {
                                        const words = draft.split(/[、,，\s]+/).map(w => w.trim()).filter(Boolean);
                                        onChange({ ...aliases, [c.id]: words });
                                        setDrafts(d => { const n = { ...d }; delete n[c.id]; return n; });
                                    }} />
                            </div>
                        </div>
                    );
                })}
            </div>
            <div style={{ marginTop: 10, fontWeight: 'bold' }}>ふりがな未登録（出場 2 校）: {missingKana.length} 名</div>
            <div style={{ color: '#aaa', fontSize: '0.72rem' }}>
                未登録の人は名前の漢字から読みを推測するので、読み違えることがあります。Players タブ・スタッフ欄で登録してください。
            </div>
            {missingKana.length > 0 && (
                <div style={{ marginTop: 4, color: '#ffca28', fontSize: '0.72rem' }}>
                    {missingKana.map(t => `${t.label}（${t.school}）`).join('、')}
                </div>
            )}
        </div>
    );
}
