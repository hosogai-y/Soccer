import React, { useState, useEffect, useRef } from 'react';
import { useClearAll, useSyncedState, useTelopHub } from '@sdk/TelopHubSDK';
import { useTelop } from '../utils/telop';
import { Player, toHalfWidthNum } from './PlayerRegistry';
import { useTeamStaff, registeredStaff, staffComments, StaffMember } from '../utils/staff';
import { TimerState, useShowTimerAtCurrentTime, nextTimerState, getTimerMs } from './GlobalTimerManager';
import { buildTimerPeriodPayload } from '../utils/timerHelper';
import PKControl from './PKControl';
import VoiceCgPanel from './VoiceCgPanel';
import WeatherStatsSubControl, { WeatherControl, Sub1Control, Sub2Control } from './WeatherStatsSubControl';
import { useScoreSideChange, useOaTeamSettings, scoreColorKeys, sameScoreColors } from '../utils/useScoreSideChange';
import { TeamColorSet, teamColorSet, teamColorKeys, teamColorCss } from '../utils/teamColor';
import { useScorerCg, usePeriodMinutes } from '../utils/useScorerCg';
import { useMatchupPayload, MATCHUP_TEXT_TELOP, MATCHUP_IMAGE_TELOP } from '../utils/matchup';
import { SCORER_TELOP, SCORER_ROWS } from '../utils/scorers';
import { CgQueueItem, useCgQueue, useCgQueueOnAir, useCgQueueRegister, QUEUE_VOICE_SELECT, QUEUE_VOICE_TAKE } from '../utils/cgQueue';
import { TeamConfig, DEFAULT_TEAM_CONFIGS } from './TeamSettings';
import { toPhotoAssetUrl, encodePhotoUrl } from '../utils/photoMatcher';
import { TEAM_LINEUPS_KEY, LINEUP_RESET_AT_KEY, TeamLineup, hasRegistered, registeredStarters, registeredSubs, sortSubsForCg, buildFormationPayload, buildSubsPayload, normalizePosition } from '../utils/lineup';
import { MatchLogDraft } from '../utils/matchLog';
import { useMatchLog, playerFields } from '../utils/useMatchLog';
import { useClearForTake, useClearButtons, KEEP_ON_TAKE, takeOrUpdate } from '../utils/cgExclusive';
import { useApplySubstitution } from '../utils/useSubstitution';
import { OneShotMode, playerComments, playerPhotoUrl, buildPlayerOneShotPayload, buildStaffOneShotPayload } from '../utils/oneShotPayload';
import { isPvMode, pvClear, pvOnSend, runOnAir } from '../utils/pv';
import { BIG_PK_TELOP, SCORER_PK_TELOP } from '../utils/useBigScorePk';
import { useBigScoreStatus, useResetBigScoreStatus, BIG_SCORE_STATUS_KEY } from '../utils/bigScoreStatus';
import { useVoiceActions } from '../utils/voice/voiceActions';

// Profile 2 (プロ２) はユーザー要望により削除
const ALL_TELOPS = [
    { name: '大得点', label: 'Big Score (大得点)' },
    { name: '大得点得点者', label: 'Big Score + Scorers' },
    { name: BIG_PK_TELOP, label: 'Big Score + PK (大得点PK)' },
    { name: SCORER_PK_TELOP, label: 'Big Score + Scorers + PK (大得点得点者PK)' },
    { name: '対戦カード', label: 'Matchup (Text)' },
    { name: '対戦カード画像', label: 'Matchup (Image)' },
    { name: '小得点', label: 'Small Score (小得点)' },
    { name: 'タイマー', label: 'Timer (タイマー)' },
    { name: 'アディショナルタイム', label: 'Loss Time (AT)' },
    { name: '1Shot', label: '1Shot' },
    { name: '1Shotカード', label: '1Shot Card (カード)' },
    { name: '前所属', label: 'Prev Team' },
    { name: 'フォーメーション左', label: 'Formation (Left)' },
    { name: 'フォーメーション右', label: 'Formation (Right)' },
    { name: '左下ミニフォーメーション', label: 'Mini Formation (Left)' },
    { name: 'サブ下位置左', label: 'Substitutes (Left)' },
    { name: 'PK', label: 'PK (Center)' },
    { name: '左上PK', label: 'PK (Top-Left)' },
    { name: 'スタッツ', label: 'Stats (スタッツ)' },
    { name: '気象', label: 'Weather (気象)' },
    { name: '選手交代1枚', label: 'Sub (1 Player)' },
    { name: '選手交代2枚', label: 'Sub (2 Players)' }
];

export default function CGOperator() {
    const { clearOnAir: sdkClearOnAir, clearPreview, clearAll: sdkClearAll } = useClearAll();
    // SDK の一括クリアは送出中フラグを戻さない。TAKE は送出中なら UPDATE になるので、
    // フラグが残って TAKE で出なくならないよう各テロップの HIDE も送ってフラグを戻す
    const { clearAll: hideAllTelops, clearCg } = useClearButtons();
    // F4 = 🧹 CGクリア（CGOperation 画面のどのタブでも。PV モード中は CGクリアと同じく PV モニターの CG を消す）
    // ONAIR を消す F3（PV モニター）とは別のキー。押しっぱなしの連続入力は無視
    const clearCgRef = useRef(clearCg);
    clearCgRef.current = clearCg;
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== 'F4') return;
            e.preventDefault();
            if (!e.repeat) clearCgRef.current();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, []);
    // キューの ON AIR の印も外す（CG が全部消えるので）
    const clearOnAir = () => { if (isPvMode()) { pvClear(); return; } sdkClearOnAir(); hideAllTelops(); setQueueOnAir(null); };
    const clearAll = () => { if (isPvMode()) { pvClear(); return; } sdkClearAll(); hideAllTelops(); setQueueOnAir(null); };
    const [players, setPlayers] = useSyncedState<Player[]>('roster', []);
    const [globalPhotoEnabled, setGlobalPhotoEnabled] = useSyncedState<boolean>('global_photo_enabled', true);
    const [oaLeftTeam] = useSyncedState<string>('oa_left_team', '札幌創成');
    const [oaRightTeam] = useSyncedState<string>('oa_right_team', '帯広北');
    const [teamLineups] = useSyncedState<Record<string, TeamLineup>>(TEAM_LINEUPS_KEY, {});

    // Lineups タブで登録したメンバーを Starters / Subs に出す。
    // Lineups に一度も登録していない学校だけ、従来どおり全選手を交代フラグで振り分けて出す。
    // 「Lineups を初期状態にする」で空にした学校は空のまま（前の登録や全選手を出さない）
    const teamPlayersOf = (side: 'left' | 'right') => {
        const school = side === 'left' ? oaLeftTeam : oaRightTeam;
        if (!school) return [];
        return (players || []).filter(p => (p.schoolName ? p.schoolName === school : (side === 'right' ? p.teamId === 'right' : p.teamId !== 'right')));
    };
    const lineupOf = (side: 'left' | 'right') => teamLineups?.[side === 'left' ? oaLeftTeam : oaRightTeam];
    const startersOf = (side: 'left' | 'right') => {
        const lineup = lineupOf(side);
        return lineup ? registeredStarters(lineup, players || []) : teamPlayersOf(side).filter(p => !p.isSubbed);
    };
    // 交代反映でスタメンから控えに下がった選手（Subs 一覧でグレー表示）
    const subbedOutOf = (side: 'left' | 'right') => teamLineups?.[side === 'left' ? oaLeftTeam : oaRightTeam]?.subbedOut || [];
    const hasRegisteredSide = (side: 'left' | 'right') => hasRegistered(teamLineups?.[side === 'left' ? oaLeftTeam : oaRightTeam]);
    const subsOf = (side: 'left' | 'right') => {
        const lineup = lineupOf(side);
        return lineup ? sortSubsForCg(registeredSubs(lineup, players || [])) : teamPlayersOf(side).filter(p => p.isSubbed);
    };
    
    // Active Tab in Dashboard
    const [activeTab, setActiveTab] = useState<'match' | 'pk' | 'extras'>('match');

    // Selected Player for 1Shot / 1Shotカード Operation
    const [selectedPlayerId, setSelectedPlayerId] = useState<string | null>(null);
    // Lineups の「Lineups を初期状態にする」で 1Shot の選択も外す（別タブ・別端末の操作でも外れるよう共有ステートで受け取る）
    const [lineupResetAt] = useSyncedState<number>(LINEUP_RESET_AT_KEY, 0);
    useEffect(() => {
        if (lineupResetAt) setSelectedPlayerId(null);
    }, [lineupResetAt]);

    // CG Controls の最小化（デフォルト: false = 閉じた状態）
    const [isCgControlsOpen, setIsCgControlsOpen] = useState(false);

    // CG Queue State
    const [cgQueue, setCgQueue] = useCgQueue();
    const { record: recordLog } = useMatchLog();
    const clearForTake = useClearForTake();
    const applySubstitution = useApplySubstitution();
    const [queueMode, setQueueMode] = useState(false);
    // マウスクリックで選択したキュー項目（TAKE NEXT はこれを優先して送出）
    const [selectedQueueId, setSelectedQueueId] = useState<string | null>(null);

    // payload 付きキュー項目（選手交代・1Shot・1Shotカード）の送出先。互いに排他で出す
    const sub1Telop = useTelop('選手交代1枚');
    const sub2Telop = useTelop('選手交代2枚');
    const oneShotTelop = useTelop('1Shot');
    const oneShotCardTelop = useTelop('1Shotカード');
    const weatherTelop = useTelop('気象'); // 音声送出の気象を Q登録したもの
    const payloadTelops: Record<string, ReturnType<typeof useTelop>> = {
        '選手交代1枚': sub1Telop, '選手交代2枚': sub2Telop, '1Shot': oneShotTelop, '1Shotカード': oneShotCardTelop, '気象': weatherTelop
    };

    // Queue logic
    const addToQueue = (telopName: string, label: string) => {
        setCgQueue(prev => [...prev, { id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, telopName, label, skipped: false }]);
    };

    const toggleSkipQueueItem = (id: string) => {
        setCgQueue(prev => (prev || []).map(item => item.id === id ? { ...item, skipped: !item.skipped } : item));
    };

    const deleteQueueItem = (id: string) => {
        setCgQueue(prev => (prev || []).filter(item => item.id !== id));
    };

    // ドラッグ＆ドロップで並び替え。dropAt は「この番号の前に入れる」位置（末尾は length）
    const [dragQueueId, setDragQueueId] = useState<string | null>(null);
    const [dropAt, setDropAt] = useState<number | null>(null);
    const moveQueueItem = (id: string, to: number) => {
        setCgQueue(prev => {
            const list = [...(prev || [])];
            const from = list.findIndex(item => item.id === id);
            if (from < 0) return list;
            const [moved] = list.splice(from, 1);
            list.splice(from < to ? to - 1 : to, 0, moved);
            return list;
        });
    };
    const endQueueDrag = () => { setDragQueueId(null); setDropAt(null); };

    const clearQueue = () => {
        if (!cgQueue || cgQueue.length === 0) return;
        if (!confirm(`CG Queue List の ${cgQueue.length} 件をすべて削除しますか？`)) return;
        setCgQueue([]);
        setSelectedQueueId(null);
    };

    // キューから送出中のCG（HIDE ボタンで消す対象）
    // id: 送出した項目（キューの一覧で ON AIR の印を付ける）
    const [queueOnAir, setQueueOnAir] = useCgQueueOnAir();

    // キュー以外の操作（各パネルの HIDE・CLEAR CG・別の CG の TAKE で消えたとき）でも印を外す。
    // TAKE 直後は表示フラグが立つ前なので、「表示中 → 非表示」に変わったときだけ外す
    const [queueOnAirVisible] = useSyncedState<boolean>(`${queueOnAir?.telopName ?? ''}_visible`, false);
    const lastOnAirVisibleRef = useRef<{ id?: string, telopName: string, visible: boolean } | null>(null);
    useEffect(() => {
        if (!queueOnAir) { lastOnAirVisibleRef.current = null; return; }
        const last = lastOnAirVisibleRef.current;
        const sameItem = last && last.id === queueOnAir.id && last.telopName === queueOnAir.telopName;
        if (sameItem && last.visible && !queueOnAirVisible) {
            lastOnAirVisibleRef.current = null;
            setQueueOnAir(null);
            return;
        }
        lastOnAirVisibleRef.current = { id: queueOnAir.id, telopName: queueOnAir.telopName, visible: !!queueOnAirVisible };
    }, [queueOnAir?.id, queueOnAir?.telopName, queueOnAirVisible]);

    const hideQueueOnAir = () => {
        if (!queueOnAir) return;
        window.dispatchEvent(new CustomEvent('TRIGGER_QUEUE_HIDE', { detail: queueOnAir.telopName }));
        setQueueOnAir(null);
    };

    // 送出済みの項目も選べる（選んで TAKE NEXT で再送出／「送出済み 選択OFF」で未送出に戻す）
    const selectedQueueItem = (cgQueue || []).find(item => item.id === selectedQueueId);
    const playedCount = (cgQueue || []).filter(item => item.played).length;

    // 送出済みフラグを戻す（ids を省くと全部）。戻した項目は TAKE NEXT の順番に入る
    const resetPlayed = (ids?: string[]) => {
        setCgQueue(prev => (prev || []).map(item => (item.played && (!ids || ids.includes(item.id)) ? { ...item, played: false } : item)));
        // ON AIR の印も外す（一括OFF は常に、選択OFF はその項目が ON AIR のとき）。CG 自体は OA に残る
        if (queueOnAir && (!ids || (queueOnAir.id && ids.includes(queueOnAir.id)))) setQueueOnAir(null);
    };
    const resetSelectedPlayed = () => {
        if (selectedQueueItem?.played) resetPlayed([selectedQueueItem.id]);
    };
    const resetAllPlayed = () => {
        if (playedCount === 0) return;
        if (!confirm(`送出済みの ${playedCount} 件を未送出に戻しますか？`)) return;
        resetPlayed();
    };

    // 交代反映の対象: 選択中の交代項目、なければ直前に送出した未反映の交代項目
    const subEntriesOf = (item?: CgQueueItem) => (item?.logEntries || []).filter(e => e.type === 'sub' && e.team && e.playerId && e.inPlayerId);
    const reflectTarget = subEntriesOf(selectedQueueItem).length > 0
        ? selectedQueueItem
        : [...(cgQueue || [])].reverse().find(item => item.played && !item.reflected && subEntriesOf(item).length > 0);

    const reflectQueueSubstitution = () => {
        if (!reflectTarget) return;
        const entries = subEntriesOf(reflectTarget);
        const ok = applySubstitution(entries[0].team!, entries.map(e => ({ outId: e.playerId!, inId: e.inPlayerId! })));
        if (ok) setCgQueue(prev => (prev || []).map(q => q.id === reflectTarget.id ? { ...q, reflected: true } : q));
    };

    const takeNextQueue = () => {
        if (!cgQueue || cgQueue.length === 0) {
            alert('キューに待機中のテロップがありません。');
            return;
        }
        const item = selectedQueueItem || cgQueue.find(item => !item.skipped && !item.played);
        if (!item) {
            alert('キューに待機中のテロップがありません。');
            return;
        }
        takeQueueItem(item);
    };

    // 音声キーワード（Voice Keywords タブ）: CGクリア・Allクリア・キューの TAKE NEXT
    useVoiceActions(['cmd.cg_clear', 'cmd.all_clear', 'cmd.queue_take_next'], id =>
        id === 'cmd.cg_clear' ? clearCg : id === 'cmd.all_clear' ? hideAllTelops : id === 'cmd.queue_take_next' ? takeNextQueue : undefined);

    // 音声の「リストをスタンバイして」（項目を選択）と、そのあとの「テイク」（その項目を送出）
    const voiceQueueRef = useRef({ cgQueue, takeQueueItem: (_item: CgQueueItem) => {} });
    useEffect(() => {
        const onSelect = (e: Event) => setSelectedQueueId((e as CustomEvent<string | null>).detail ?? null);
        const onTake = (e: Event) => {
            const { cgQueue, takeQueueItem } = voiceQueueRef.current;
            const item = (cgQueue || []).find(q => q.id === (e as CustomEvent<string>).detail);
            if (item) takeQueueItem(item);
        };
        window.addEventListener(QUEUE_VOICE_SELECT, onSelect);
        window.addEventListener(QUEUE_VOICE_TAKE, onTake);
        return () => {
            window.removeEventListener(QUEUE_VOICE_SELECT, onSelect);
            window.removeEventListener(QUEUE_VOICE_TAKE, onTake);
        };
    }, []);

    // キュー項目を送出（TAKE NEXT と、ダブルクリックでの再送出で共用）
    const takeQueueItem = (item: CgQueueItem) => {
        const payloadTelop = item.payload ? payloadTelops[item.telopName] : undefined;
        // PV モード: PV モニターに出すだけ。送出済み・ON AIR・当日操作ログは、PV の「ONAIRへ送出」で OA に出したときに変える
        if (isPvMode()) {
            clearForTake(item.telopName);
            if (payloadTelop && item.payload) payloadTelop.show(item.payload);
            else window.dispatchEvent(new CustomEvent('TRIGGER_TAKE', { detail: item.telopName }));
            setSelectedQueueId(null);
            pvOnSend(item.telopName, () => {
                setCgQueue(prev => (prev || []).map(q => q.id === item.id ? { ...q, played: true } : q));
                setQueueOnAir({ telopName: item.telopName, label: item.label, id: item.id });
                if (item.logEntries && item.logEntries.length > 0) recordLog(item.logEntries);
            });
            return;
        }
        // 同じ CG が送出中なら消さずに UPDATE する（TelopControl 側も送出中なら UPDATE で受ける）
        const alreadyOnAir = payloadTelop ? payloadTelop.isVisible : false;
        // 小得点・タイマー・アディショナルタイム以外の CG を消してから出す
        if (!alreadyOnAir) clearForTake(item.telopName);

        setCgQueue(prev => (prev || []).map(q => q.id === item.id ? { ...q, played: true } : q));
        setSelectedQueueId(null);
        setQueueOnAir({ telopName: item.telopName, label: item.label, id: item.id });
        // 交代・カードは送出時に当日操作ログへ（再送出では同じ内容を重ねない）
        if (item.logEntries && item.logEntries.length > 0) recordLog(item.logEntries);

        if (payloadTelop && item.payload) {
            const payload = item.payload;
            payloadTelop.setData(payload);
            if (alreadyOnAir) {
                payloadTelop.update(payload);
                return;
            }
            setTimeout(() => payloadTelop.show(payload), 200);
            return;
        }

        setTimeout(() => {
            window.dispatchEvent(new CustomEvent('TRIGGER_TAKE', { detail: item.telopName }));
        }, 200);
    };
    voiceQueueRef.current = { cgQueue, takeQueueItem };

    // 未選択のときは今の左右チームのスタメン先頭（チーム未選択・スタメンが空なら選択なし）
    // 音声送出の候補（出場 2 校の Starters + Subs）。毎回の再計算で照合の準備をやり直さないよう memo する
    const voiceLeftPlayers = React.useMemo(() => [...startersOf('left'), ...subsOf('left')], [players, teamLineups, oaLeftTeam]);
    const voiceRightPlayers = React.useMemo(() => [...startersOf('right'), ...subsOf('right')], [players, teamLineups, oaRightTeam]);
    const selectedPlayer = (players || []).find(p => p.id === selectedPlayerId) || startersOf('left')[0] || startersOf('right')[0] || null;

    return (
        <div style={{ display: 'grid', gridTemplateColumns: '320px 1fr 320px', gap: '20px', minHeight: '80vh' }}>
            {ALL_TELOPS.map(t => <QueueHideBridge key={t.name} telopName={t.name} />)}

            {/* LEFT COLUMN: Left Team Players */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                <div className="glass-panel" style={{ flex: 1, borderColor: '#198754' }}>
                    <div className="flex-between" style={{ marginBottom: 10 }}>
                        <h3 style={{ color: '#198754', margin: 0 }}>{oaLeftTeam} - Starters</h3>
                        <span style={{ fontSize: '0.75rem', color: '#aaa' }}>クリックで1Shot選択</span>
                    </div>
                    <StaffOneShotList school={oaLeftTeam} side="left" />
                    <LineupTelopButtons side="left" kind="formation" />
                    <PlayerGrid 
                        players={startersOf('left')}
                        sortBy={hasRegisteredSide('left') ? 'none' : 'number'} // Lineups 登録済みなら PS1〜11 の順
                        selectedId={selectedPlayer?.id}
                        onSelect={p => setSelectedPlayerId(p.id)}
                    />
                </div>
                <SubsPanel
                    side="left"
                    title={`${oaLeftTeam} - Subs`}
                    color="#8bc34a"
                    players={subsOf('left')}
                    grayedIds={subbedOutOf('left')}
                    sortBy={hasRegisteredSide('left') ? 'none' : 'number'}
                    selectedId={selectedPlayer?.id}
                    onSelect={p => setSelectedPlayerId(p.id)}
                />
            </div>

            {/* CENTER COLUMN: Dashboards & CG Controls */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>

                {/* 音声送出（音声で選手と CG を選び、確認してから TAKE。手動操作モードではマイクを使わない） */}
                <VoiceCgPanel
                    leftSchool={oaLeftTeam}
                    rightSchool={oaRightTeam}
                    leftPlayers={voiceLeftPlayers}
                    rightPlayers={voiceRightPlayers}
                    onSelectPlayer={id => { setActiveTab('match'); setSelectedPlayerId(id); }}
                />
                
                {/* Center Sub-Nav Tabs */}
                <div style={{ display: 'flex', gap: '8px', borderBottom: '1px solid rgba(255,255,255,0.1)', paddingBottom: '8px' }}>
                    <button 
                        className={`btn ${activeTab === 'match' ? 'btn-primary' : 'btn-secondary'}`} 
                        onClick={() => setActiveTab('match')}
                        style={{ padding: '8px 16px', fontWeight: 'bold' }}
                    >
                        ⚽ 試合スコア & タイマー & 1Shot
                    </button>
                    <button 
                        className={`btn ${activeTab === 'pk' ? 'btn-warning' : 'btn-secondary'}`} 
                        onClick={() => setActiveTab('pk')}
                        style={{ padding: '8px 16px', fontWeight: 'bold' }}
                    >
                        🥅 PK戦 入力 & CG
                    </button>
                    <button 
                        className={`btn ${activeTab === 'extras' ? 'btn-primary' : 'btn-secondary'}`} 
                        onClick={() => setActiveTab('extras')}
                        style={{ padding: '8px 16px', fontWeight: 'bold' }}
                    >
                        📊 スタッツ
                    </button>
                </div>

                {/* TAB CONTENT */}
                {activeTab === 'match' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                        
                        {/* Row 1: Score Panel & Timer Panel */}
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
                            <MatchScorePanel />
                            <MatchTimerPanel />
                        </div>

                        {/* Row 2: 1Shot & 1Shotカード 専用送出パネル (後出し優先排他送出) */}
                        <OneShotPlayerControl 
                            player={selectedPlayer} 
                            allPlayers={players || []} 
                            setPlayers={setPlayers}
                            globalPhotoEnabled={globalPhotoEnabled !== false}
                            setGlobalPhotoEnabled={setGlobalPhotoEnabled}
                        />

                        {/* Row 3: 気象情報 & 選手交代 1枚 / 2枚 */}
                        {/* 気象は他の2パネルより20%スリム (0.8fr) */}
                        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 0.8fr) minmax(0, 1fr) minmax(0, 1fr)', gap: '16px' }}>
                            <WeatherControl />
                            <Sub1Control />
                            <Sub2Control />
                        </div>

                        {/* CG Queue List */}
                        <div className="glass-panel" style={{ padding: '16px', minWidth: 0 }}>
                            <div className="flex-between" style={{ marginBottom: '12px' }}>
                                <h3 style={{ margin: 0, fontSize: '1.1rem' }}>CG Queue List (待機キュー)</h3>
                                <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                                        <input type="checkbox" checked={queueMode} onChange={e => setQueueMode(e.target.checked)} />
                                        <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: queueMode ? 'var(--accent-warning)' : '#aaa' }}>QUEUE MODE</span>
                                    </label>
                                    <button className="btn btn-success" style={{ padding: '4px 16px', fontSize: '0.9rem', fontWeight: 'bold' }} onClick={takeNextQueue} disabled={!selectedQueueItem && (cgQueue || []).filter(i => !i.skipped && !i.played).length === 0}>
                                        TAKE NEXT (w/ Clear){selectedQueueItem ? ` #${(cgQueue || []).indexOf(selectedQueueItem) + 1}` : ''}
                                    </button>
                                    <button className="btn btn-danger" style={{ padding: '4px 16px', fontSize: '0.9rem', fontWeight: 'bold' }} onClick={hideQueueOnAir} disabled={!queueOnAir} title={queueOnAir ? `${queueOnAir.label} を消す` : 'キューから送出中のCGはありません'}>
                                        HIDE
                                    </button>
                                    <button className="btn btn-primary" style={{ padding: '4px 10px', fontSize: '0.8rem', fontWeight: 'bold' }} onClick={reflectQueueSubstitution} disabled={!reflectTarget}
                                        title={reflectTarget ? `#${(cgQueue || []).indexOf(reflectTarget) + 1} ${reflectTarget.label} を Lineups に反映（スタメンと控えを入れ替え）` : '反映する交代がありません（交代の項目を選択するか、送出してください）'}>
                                        交代反映{reflectTarget ? ` #${(cgQueue || []).indexOf(reflectTarget) + 1}` : ''}
                                    </button>
                                    <button className="btn btn-secondary" style={{ padding: '4px 10px', fontSize: '0.8rem', borderColor: 'var(--accent-danger)' }} onClick={clearQueue} disabled={(cgQueue || []).length === 0} title="キューの項目をすべて削除">
                                        一括削除
                                    </button>
                                </div>
                            </div>
                            {/* 送出済みフラグを戻す（戻すと TAKE NEXT の順番に入る） */}
                            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
                                <span style={{ fontSize: '0.75rem', color: '#aaa' }}>送出済み {playedCount} 件</span>
                                <button className="btn btn-secondary" style={{ padding: '3px 10px', fontSize: '0.75rem' }} onClick={resetSelectedPlayed} disabled={!selectedQueueItem?.played}
                                    title={selectedQueueItem?.played ? `#${(cgQueue || []).indexOf(selectedQueueItem) + 1} ${selectedQueueItem.label} を未送出に戻す` : '送出済みの項目をクリックで選んでください'}>
                                    送出済み 選択OFF{selectedQueueItem?.played ? ` #${(cgQueue || []).indexOf(selectedQueueItem) + 1}` : ''}
                                </button>
                                <button className="btn btn-secondary" style={{ padding: '3px 10px', fontSize: '0.75rem' }} onClick={resetAllPlayed} disabled={playedCount === 0} title="送出済みの項目をすべて未送出に戻す">
                                    送出済み 一括OFF
                                </button>
                            </div>
                            {queueOnAir && (
                                <div style={{ fontSize: '0.8rem', color: '#4caf50', marginBottom: 8, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={queueOnAir.label}>
                                    ● ON AIR: {queueOnAir.label}
                                </div>
                            )}

                            {/* 登録順に下へ追加。幅は固定のまま、はみ出した分は縦スクロール */}
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '240px', overflowY: 'auto', overflowX: 'hidden', padding: '4px 0' }}
                                onDragOver={e => {
                                    // 項目の下の余白に落としたら末尾へ
                                    if (!dragQueueId || e.target !== e.currentTarget) return;
                                    e.preventDefault();
                                    setDropAt((cgQueue || []).length);
                                }}
                                onDrop={e => {
                                    if (!dragQueueId || e.target !== e.currentTarget) return;
                                    e.preventDefault();
                                    moveQueueItem(dragQueueId, (cgQueue || []).length);
                                    endQueueDrag();
                                }}>
                                {(cgQueue || []).length === 0 && <div style={{ color: '#aaa', padding: '8px' }}>キューは空です</div>}
                                {(cgQueue || []).map((item, idx) => {
                                    const isSelected = item.id === selectedQueueItem?.id;
                                    const isDragging = dragQueueId === item.id;
                                    // 挿入位置の線（この項目の上／最後の項目の下）
                                    const lineAbove = dragQueueId !== null && dropAt === idx;
                                    const lineBelow = dragQueueId !== null && dropAt === (cgQueue || []).length && idx === (cgQueue || []).length - 1;
                                    return (
                                        <div
                                            key={item.id}
                                            draggable
                                            onDragStart={e => {
                                                setDragQueueId(item.id);
                                                e.dataTransfer.effectAllowed = 'move';
                                                e.dataTransfer.setData('text/plain', item.id);
                                            }}
                                            onDragOver={e => {
                                                if (!dragQueueId) return;
                                                e.preventDefault();
                                                e.dataTransfer.dropEffect = 'move';
                                                const r = e.currentTarget.getBoundingClientRect();
                                                setDropAt(e.clientY < r.top + r.height / 2 ? idx : idx + 1);
                                            }}
                                            onDrop={e => {
                                                e.preventDefault();
                                                if (dragQueueId && dropAt !== null) moveQueueItem(dragQueueId, dropAt);
                                                endQueueDrag();
                                            }}
                                            onDragEnd={endQueueDrag}
                                            onClick={() => setSelectedQueueId(isSelected ? null : item.id)}
                                            onDoubleClick={() => takeQueueItem(item)}
                                            title={(item.played ? '送出済み（クリックで選択 → TAKE NEXT で再送出／「送出済み 選択OFF」で未送出に戻す／ダブルクリックで即送出）' : 'クリックで選択 → TAKE NEXT で送出／ダブルクリックで即送出') + '／ドラッグで並び替え'}
                                            style={{ boxShadow: lineAbove ? '0 -3px 0 0 #0dcaf0' : lineBelow ? '0 3px 0 0 #0dcaf0' : undefined, display: 'flex', alignItems: 'center', gap: 6, background: isSelected ? 'rgba(255, 202, 40, 0.25)' : (item.played ? 'rgba(255,255,255,0.03)' : (item.skipped ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.12)')), border: isSelected ? '1px solid #ffca28' : '1px solid transparent', cursor: isDragging ? 'grabbing' : 'pointer', userSelect: 'none', padding: '6px 10px', borderRadius: '6px', whiteSpace: 'nowrap', flexShrink: 0, opacity: isDragging ? 0.35 : (item.skipped || item.played) && !isSelected ? 0.5 : 1 }}
                                        >
                                            <span style={{ color: '#888', cursor: 'grab', fontSize: '0.9rem', lineHeight: 1 }} title="ドラッグで並び替え">⋮⋮</span>
                                            <span style={{ fontWeight: 'bold', color: '#ffca28' }}>#{idx + 1}</span>
                                            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', fontWeight: 'bold', textDecoration: item.played ? 'line-through' : 'none' }} title={item.label}>{item.label}</span>
                                            {queueOnAir?.id === item.id && <span style={{ fontSize: '0.65rem', color: '#fff', background: '#4caf50', padding: '1px 5px', borderRadius: 3, fontWeight: 'bold' }}>ON AIR</span>}
                                            {item.played && <span style={{ fontSize: '0.65rem', color: '#bbb', border: '1px solid #666', padding: '0 4px', borderRadius: 3 }}>送出済</span>}
                                            {item.reflected && <span style={{ fontSize: '0.65rem', color: '#0dcaf0' }}>反映済</span>}
                                            {!item.played && (
                                                <button className="btn btn-secondary" style={{ padding: '1px 5px', fontSize: '0.65rem' }} onClick={e => { e.stopPropagation(); toggleSkipQueueItem(item.id); }}>SKIP</button>
                                            )}
                                            <button className="btn btn-danger" style={{ padding: '1px 5px', fontSize: '0.65rem' }} onClick={e => { e.stopPropagation(); deleteQueueItem(item.id); }}>X</button>
                                        </div>
                                    );
                                })}
                            </div>
                        </div>

                    </div>
                )}

                {activeTab === 'pk' && (
                    <PKControl />
                )}

                {activeTab === 'extras' && (
                    <WeatherStatsSubControl />
                )}

                {/* CG Operations Buttons Grid (デフォルト最小化) */}
                <div className="glass-panel" style={{ padding: '12px 16px' }}>
                    <div 
                        className="flex-between" 
                        onClick={() => setIsCgControlsOpen(!isCgControlsOpen)}
                        style={{ cursor: 'pointer', userSelect: 'none' }}
                    >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <span style={{ fontSize: '0.9rem', color: '#ffca28' }}>{isCgControlsOpen ? '▼' : '▶'}</span>
                            <h3 style={{ margin: 0, fontSize: '0.95rem', color: '#bbb' }}>
                                🛠️ CG Controls (開発・デバッグ用 全テロップ直接操作) {isCgControlsOpen ? '(クリックで折りたたむ)' : '(クリックで展開)'}
                            </h3>
                        </div>
                        <div style={{ display: 'flex', gap: 8 }} onClick={e => e.stopPropagation()}>
                            <button className="btn btn-warning" style={{ padding: '3px 8px', fontSize: '0.7rem' }} onClick={clearPreview}>Clear Preview</button>
                            <button className="btn btn-danger" style={{ padding: '3px 8px', fontSize: '0.7rem' }} onClick={clearOnAir}>Clear On Air</button>
                            <button className="btn btn-secondary" style={{ padding: '3px 8px', fontSize: '0.7rem', borderColor: 'var(--accent-danger)' }} onClick={clearAll}>Clear All</button>
                        </div>
                    </div>

                    {isCgControlsOpen && (
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(130px, 1fr))', gap: '8px', marginTop: 12, borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: 12 }}>
                            {ALL_TELOPS.map(t => (
                                <TelopControl key={t.name} telopName={t.name} label={t.label} queueMode={queueMode} onAddToQueue={() => addToQueue(t.name, t.label)} clearForTake={clearForTake} />
                            ))}
                        </div>
                    )}
                </div>

            </div>

            {/* RIGHT COLUMN: Right Team Players */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                <div className="glass-panel" style={{ flex: 1, borderColor: '#0dcaf0' }}>
                    <div className="flex-between" style={{ marginBottom: 10 }}>
                        <h3 style={{ color: '#0dcaf0', margin: 0 }}>{oaRightTeam} - Starters</h3>
                        <span style={{ fontSize: '0.75rem', color: '#aaa' }}>クリックで1Shot選択</span>
                    </div>
                    <StaffOneShotList school={oaRightTeam} side="right" />
                    <LineupTelopButtons side="right" kind="formation" />
                    <PlayerGrid 
                        players={startersOf('right')} 
                        sortBy={hasRegisteredSide('right') ? 'none' : 'number'} // Lineups 登録済みなら PS1〜11 の順
                        selectedId={selectedPlayer?.id}
                        onSelect={p => setSelectedPlayerId(p.id)}
                    />
                </div>
                <SubsPanel
                    side="right"
                    title={`${oaRightTeam} - Subs`}
                    color="#0d6efd"
                    players={subsOf('right')}
                    grayedIds={subbedOutOf('right')}
                    sortBy={hasRegisteredSide('right') ? 'none' : 'number'}
                    selectedId={selectedPlayer?.id}
                    onSelect={p => setSelectedPlayerId(p.id)}
                />
            </div>

        </div>
    );
}

// --------------------------------------------------------
// 1Shot & 1Shotカード Dedicated Control Panel (後出し優先排他送出)
const ONE_SHOT_VOICE_ACTIONS = [
    'cmd.oneshot_comment_1', 'cmd.oneshot_comment_2', 'cmd.oneshot_comment_3', 'cmd.oneshot_comment_4', 'cmd.oneshot_comment_5',
    'cmd.oneshot_comment_next', 'cmd.oneshot_pro2', 'cmd.oneshot_today', 'cmd.oneshot_total'
];
// --------------------------------------------------------

type CardType = 'yellow1' | 'yellow2' | 'red';
const ONE_SHOT_MODE_LABELS: Record<OneShotMode, string> = { pro2: 'プロ2表示', today: "Today'sゴール", total: 'Totalゴール' };
const CARD_LABELS: Record<CardType, string> = { yellow1: 'イエロー1枚', yellow2: 'イエロー2枚', red: 'レッドカード' };

function OneShotPlayerControl({ 
    player, 
    allPlayers, 
    setPlayers, 
    globalPhotoEnabled, 
    setGlobalPhotoEnabled
}: { 
    player: Player | null, 
    allPlayers: Player[], 
    setPlayers: React.Dispatch<React.SetStateAction<Player[]>>,
    globalPhotoEnabled: boolean,
    setGlobalPhotoEnabled: (val: boolean) => void
}) {
    const oneShot = useTelop('1Shot');
    const oneShotCard = useTelop('1Shotカード');
    const registerQueue = useCgQueueRegister();
    const [teamConfigs] = useSyncedState<TeamConfig[]>('team_configs', DEFAULT_TEAM_CONFIGS);
    const [oaLeftTeam] = useSyncedState<string>('oa_left_team', '札幌創成');
    const [oaRightTeam] = useSyncedState<string>('oa_right_team', '帯広北');
    const { record: recordLog } = useMatchLog();
    const clearForTake = useClearForTake();
    const [goalBusy, setGoalBusy] = useState(false);

    // 選手ごとの登録コメント配列を取得
    const comments = player ? playerComments(player) : [];

    // 選択中のプロ2コメント番号（0〜4）
    const [selectedCommentIdx, setSelectedCommentIdx] = useState<number>(0);
    
    // 【ユーザー要件】黄色フラグ: ONならプロ2にあるコメント全部が黄色に変化
    // ONの場合: プロ2コメント黄色が表示、プロ2コメントが非表示
    // OFFの場合: プロ2コメントが表示、プロ2コメント黄色が非表示
    const [isYellowFlag, setIsYellowFlag] = useState<boolean>(false);

    // 【最重要要件】選手が変わったら、プロ２コメントが表示、プロ２コメント黄色が非表示のデフォルトに戻す！
    useEffect(() => {
        setSelectedCommentIdx(0);
        setIsYellowFlag(false); // 選手交代時は白（通常）表示、黄色非表示のデフォルトに戻す
    }, [player?.id]);

    // 音声キーワード（Voice Keywords タブ）: 選択中の選手の 1Shot を切り替えて送出（選手を選んでいないときは使えない）
    const voiceHandlers = useRef<Record<string, () => void>>({});
    useVoiceActions(ONE_SHOT_VOICE_ACTIONS, id => voiceHandlers.current[id]);

    if (!player) {
        voiceHandlers.current = {};
        return (
            <div className="glass-panel" style={{ padding: '16px', color: '#aaa' }}>
                <CgClearBar />
                <div style={{ textAlign: 'center' }}>左右のプレイヤー一覧から選手を選択すると、1Shot / 1Shotカードの送出操作が行えます。</div>
            </div>
        );
    }

    // チーム設定（Team Settings）からチームカラーと１SHOT表記を取得
    const teams = teamConfigs && teamConfigs.length > 0 ? teamConfigs : DEFAULT_TEAM_CONFIGS;
    const rawSchool = player.schoolName || (player.teamId === 'right' ? oaRightTeam : oaLeftTeam);
    const teamConfig = teams.find(t => t.name === rawSchool) ||
                       teams.find(t => player.teamId === 'right' ? t.name === oaRightTeam : t.name === oaLeftTeam);
    
    // チームカラー一式（カラー1・カラー2・エッジ）。teamColor はカラー1
    const colorSet = teamColorSet(teamConfig, player.teamId === 'right' ? 'right' : 'left');
    const teamColor = colorSet.color;
    // ４）１SHOTの上段部分のチーム名表記
    const oneShotSchoolName = teamConfig?.oneShotName || rawSchool;

    // 顔写真は選手登録でアップロードした URL（以前の /Photo/ 形式は assets/face に読み替え）
    const effectivePhotoUrl = toPhotoAssetUrl(player.photoUrl);

    const isPhotoActive = !!playerPhotoUrl(player, globalPhotoEnabled);

    // 現在選択されているプロ2コメント
    const currentComment = comments[selectedCommentIdx] || { text: player.pro2Comment || '', isYellow: false };
    const commentText = currentComment.text || '';

    // ゴール数連動更新
    const handleTodayGoalsUpdate = (newTodayStr: string) => {
        const cleanToday = toHalfWidthNum(newTodayStr);
        const todayNum = parseInt(cleanToday || '0', 10) || 0;
        const baseNum = parseInt(player.baseTotalGoals || '0', 10) || 0;
        const newTotal = String(baseNum + todayNum);

        setPlayers(prev => (prev || []).map(p => {
            if (p.id === player.id) {
                return { ...p, todayGoals: cleanToday, totalGoals: newTotal };
            }
            return p;
        }));
    };

    const toggleIndividualPhoto = () => {
        setPlayers(prev => (prev || []).map(p => {
            if (p.id === player.id) {
                return { ...p, photoEnabled: !(p.photoEnabled !== false) };
            }
            return p;
        }));
    };

    // 共通ペイロード生成（黄色フラグONでプロ2コメント黄色が表示・プロ2コメント非表示、OFFでプロ2コメント表示・黄色非表示）
    // commentOverride: 音声でコメントを切り替えたとき（選択の state はまだ変わっていないので、そのコメントで作る）
    const buildBasePayload = (mode: OneShotMode, commentOverride?: string) => buildPlayerOneShotPayload({
        player,
        teamConfig,
        side: player.teamId === 'right' ? 'right' : 'left',
        school: rawSchool,
        mode,
        commentText: commentOverride ?? commentText,
        isYellow: isYellowFlag,
        photoUrl: isPhotoActive ? effectivePhotoUrl : ''
    });

    // 1Shot 送出 (後出し優先: 1Shotカードが出ている場合は即座に非表示！)
    const handleSend1Shot = (mode: OneShotMode, commentOverride?: string) => {
        const payload = buildBasePayload(mode, commentOverride);
        oneShot.setData(payload);
        // 1Shot 送出中なら UPDATE。出ていなければ 1Shotカードなど他の CG を消してから出す（小得点・タイマー・ATは残す）
        takeOrUpdate(oneShot, payload, () => clearForTake('1Shot'));
    };

    // 音声: プロ2 のコメントを N 項目目（0 始まり）に切り替えて送出
    const sendComment = (idx: number) => {
        if (idx < 0 || idx >= comments.length) {
            alert(`${player.name} のプロ2コメント ${idx + 1} 項目目は登録されていません（${comments.length} 件）`);
            return;
        }
        setSelectedCommentIdx(idx);
        handleSend1Shot('pro2', comments[idx].text || '');
    };
    voiceHandlers.current = {
        'cmd.oneshot_comment_1': () => sendComment(0),
        'cmd.oneshot_comment_2': () => sendComment(1),
        'cmd.oneshot_comment_3': () => sendComment(2),
        'cmd.oneshot_comment_4': () => sendComment(3),
        'cmd.oneshot_comment_5': () => sendComment(4),
        'cmd.oneshot_comment_next': () => sendComment(comments.length > 0 ? (selectedCommentIdx + 1) % comments.length : 0),
        'cmd.oneshot_pro2': () => handleSend1Shot('pro2'),
        'cmd.oneshot_today': () => handleSend1Shot('today'),
        'cmd.oneshot_total': () => handleSend1Shot('total')
    };

    const buildCardPayload = (cardType: CardType) => {
        const cardImgMap = {
            'yellow1': 'img/Yellow1_15.png',
            'yellow2': 'img/Yellow2_15.png',
            'red': 'img/Red_15.png'
        };
        return {
            ...buildBasePayload('pro2'),
            'カード': cardImgMap[cardType],
            'cardType': cardType
        };
    };

    // 1Shotカード 送出 (後出し優先: 1Shotが出ている場合は即座に非表示！)
    const handleSend1ShotCard = (cardType: CardType) => {
        const payload = buildCardPayload(cardType);
        oneShotCard.setData(payload);
        // 1Shotカード送出中なら UPDATE。出ていなければ 1Shot など他の CG を消してから出す
        takeOrUpdate(oneShotCard, payload, () => clearForTake('1Shotカード'));
        // PV モードでは、PV の「ONAIRへ送出」で OA に出したときに記録する
        const draft = cardLogDraft(cardType);
        runOnAir('1Shotカード', () => recordLog(draft));
    };

    // 当日操作ログ: カード送出は自動で記録（同じ選手・同じカードは1回だけ）
    const cardLogDraft = (cardType: CardType): MatchLogDraft => ({
        type: cardType === 'red' ? 'red' : 'yellow',
        team: rawSchool,
        ...playerFields(player),
        ...(cardType === 'yellow2' ? { note: '2枚目' } : {})
    });

    // ゴール記録: ログに追加すると、チーム得点と Today/Total ゴールがログから数え直される（連打で二重にならないよう少し止める）
    // pk: PK で決めたゴール（大得点得点者に "(P)" を付ける）
    const handleRecordGoal = (pk = false) => {
        setGoalBusy(true);
        recordLog({ type: 'goal', team: rawSchool, ...playerFields(player), ...(pk ? { pk: true } : {}) });
        setTimeout(() => setGoalBusy(false), 1000);
    };

    // CG Queue List にストック（送出時は登録時点のデータで出す）
    const playerTag = `#${player.number} ${player.name}`;
    const registerOneShot = (mode: OneShotMode) => {
        registerQueue('1Shot', `1Shot ${ONE_SHOT_MODE_LABELS[mode]} ${playerTag}`, buildBasePayload(mode));
    };
    const registerCard = (cardType: CardType) => {
        registerQueue('1Shotカード', `${CARD_LABELS[cardType]} ${playerTag}`, buildCardPayload(cardType), [cardLogDraft(cardType)]);
    };

    return (
        <div className="glass-panel" style={{ padding: '16px', border: '1px solid rgba(255, 202, 40, 0.3)', background: 'rgba(255, 202, 40, 0.03)' }}>
            <CgClearBar />
            <div className="flex-between" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <div style={{ width: 44, height: 44, borderRadius: '50%', overflow: 'hidden', background: '#333', display: 'flex', alignItems: 'center', justifyContent: 'center', border: `2px solid ${teamColor}` }}>
                        {effectivePhotoUrl ? (
                            <img src={encodePhotoUrl(effectivePhotoUrl)} alt={player.name} style={{ width: '100%', height: '100%', objectFit: 'cover' }} onError={(e: any) => { e.target.style.opacity = '0.3'; }} />
                        ) : (
                            <span style={{ fontSize: '1.4rem' }}>👤</span>
                        )}
                    </div>
                    <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <span style={{ fontSize: '1.2rem', fontWeight: 'bold' }}>#{player.number} {player.name}</span>
                            <span className="status-badge" style={{ padding: '2px 6px', fontSize: '0.75rem', background: 'rgba(255,255,255,0.1)' }}>{player.position}</span>
                            <span style={{ fontSize: '0.85rem', color: '#ffca28', fontWeight: 'bold' }}>{oneShotSchoolName} ({player.grade || '-'})</span>
                        </div>
                    </div>
                </div>

                {/* Photo Toggles */}
                <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                    <button 
                        className={`btn ${player.photoEnabled !== false ? 'btn-success' : 'btn-secondary'}`}
                        style={{ padding: '4px 10px', fontSize: '0.75rem' }}
                        onClick={toggleIndividualPhoto}
                    >
                        選手写真: {player.photoEnabled !== false ? 'ON' : 'OFF'}
                    </button>
                    <button 
                        className={`btn ${globalPhotoEnabled ? 'btn-primary' : 'btn-danger'}`}
                        style={{ padding: '4px 10px', fontSize: '0.75rem' }}
                        onClick={() => setGlobalPhotoEnabled(!globalPhotoEnabled)}
                    >
                        一括写真: {globalPhotoEnabled ? 'ON' : 'OFF'}
                    </button>
                    {effectivePhotoUrl ? (
                        <span style={{ fontSize: '0.75rem', color: isPhotoActive ? '#4caf50' : '#888', fontWeight: 'bold' }}>
                            {isPhotoActive ? '📷 顔写真流し込み中' : '📷 顔写真OFF'}
                        </span>
                    ) : (
                        <span style={{ fontSize: '0.75rem', color: '#ff9800' }}>
                            ※顔写真未検出
                        </span>
                    )}
                </div>
            </div>

            {/* プロ2コメント選択 & 黄色フラグON/OFF切替UI */}
            <div style={{ background: 'rgba(0,0,0,0.3)', padding: '10px 12px', borderRadius: 8, marginBottom: 12, border: '1px solid rgba(255,255,255,0.08)' }}>
                <div className="flex-between" style={{ marginBottom: 8, flexWrap: 'wrap', gap: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontSize: '0.82rem', fontWeight: 'bold', color: '#ffca28' }}>
                            💬 プロ2コメント選択
                        </span>
                        <span style={{ fontSize: '0.72rem', color: '#aaa' }}>
                            ({comments.length > 0 ? `${selectedCommentIdx + 1} / ${comments.length}件` : '未登録'})
                        </span>
                    </div>

                    {/* 【重要要件】黄色フラグON/OFFトグル */}
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <span style={{ fontSize: '0.72rem', color: '#bbb' }}>黄色フラグ:</span>
                        <button 
                            type="button"
                            className={`btn ${!isYellowFlag ? 'btn-primary' : 'btn-secondary'}`}
                            style={{ padding: '3px 8px', fontSize: '0.72rem', fontWeight: !isYellowFlag ? 'bold' : 'normal' }}
                            onClick={() => setIsYellowFlag(false)}
                        >
                            ⚪ OFF (白表示 / 黄非表示)
                        </button>
                        <button 
                            type="button"
                            className={`btn ${isYellowFlag ? 'btn-warning' : 'btn-secondary'}`}
                            style={{ 
                                padding: '3px 8px', 
                                fontSize: '0.72rem', 
                                fontWeight: isYellowFlag ? 'bold' : 'normal',
                                color: isYellowFlag ? '#000' : '#ffca28',
                                border: isYellowFlag ? '2px solid #ffca28' : '1px solid rgba(255,255,255,0.2)'
                            }}
                            onClick={() => setIsYellowFlag(true)}
                        >
                            🟨 ON (黄表示 / 白非表示)
                        </button>
                    </div>
                </div>

                {/* 複数コメント選択ボタン群 (選択しても黄色フラグの状態が維持され全コメントに適用される) */}
                {comments.length > 0 ? (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {comments.map((c, idx) => {
                            const isSelected = idx === selectedCommentIdx;
                            return (
                                <button
                                    key={idx}
                                    type="button"
                                    className={`btn ${isSelected ? (isYellowFlag ? 'btn-warning' : 'btn-primary') : 'btn-secondary'}`}
                                    style={{ 
                                        padding: '4px 10px', 
                                        fontSize: '0.78rem', 
                                        fontWeight: isSelected ? 'bold' : 'normal',
                                        display: 'flex', 
                                        alignItems: 'center', 
                                        gap: 4,
                                        borderColor: isSelected ? '#ffca28' : 'rgba(255,255,255,0.15)',
                                        color: isSelected && isYellowFlag ? '#000' : 'inherit'
                                    }}
                                    onClick={() => setSelectedCommentIdx(idx)}
                                >
                                    <span>#{idx + 1}</span>
                                    {isYellowFlag && <span>🟨</span>}
                                    <span style={{ maxWidth: '180px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                        {c.text}
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                ) : (
                    <div style={{ fontSize: '0.8rem', color: '#888' }}>
                        ※選手にプロ2コメントが登録されていません。（Player Registryで登録可能）
                    </div>
                )}

                {/* プレビュー表示 */}
                {commentText && (
                    <div style={{ marginTop: 8, padding: '6px 10px', background: isYellowFlag ? 'rgba(255,241,0,0.15)' : 'rgba(255,255,255,0.05)', borderRadius: 4, fontSize: '0.82rem', color: isYellowFlag ? '#fff100' : '#ffffff', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: 6, borderLeft: `3px solid ${isYellowFlag ? '#fff100' : '#ffffff'}` }}>
                        <span>送出プレビュー:</span>
                        <span>{isYellowFlag ? '🟨 [プロ2コメント黄色 表示 / 白 非表示]' : '⚪ [プロ2コメント(白) 表示 / 黄色 非表示]'}</span>
                        <span style={{ marginLeft: 6, color: '#fff' }}>"{commentText}"</span>
                    </div>
                )}
            </div>

            {/* Goals & Yellow Cards Quick Editor */}
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', background: 'rgba(0,0,0,0.3)', padding: '8px 12px', borderRadius: 8, marginBottom: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ fontSize: '0.8rem', color: '#ffca28', fontWeight: 'bold' }}>Today'sゴール:</span>
                    <input 
                        type="number" 
                        min="0"
                        className="form-input" 
                        style={{ width: '50px', textAlign: 'center', padding: '2px', fontWeight: 'bold', color: '#ffca28' }} 
                        value={player.todayGoals || '0'} 
                        onChange={e => handleTodayGoalsUpdate(e.target.value)}
                    />
                    <button
                        className="btn btn-success"
                        style={{ padding: '2px 10px', fontSize: '0.8rem', fontWeight: 'bold' }}
                        onClick={() => handleRecordGoal(false)}
                        disabled={goalBusy}
                        title="当日操作ログにゴールを記録し、チーム得点と Today/Total ゴールを +1 します"
                    >
                        ⚽ ゴール記録
                    </button>
                    <button
                        className="btn btn-success"
                        style={{ padding: '2px 8px', fontSize: '0.8rem', fontWeight: 'bold', opacity: 0.9 }}
                        onClick={() => handleRecordGoal(true)}
                        disabled={goalBusy}
                        title="PK で決めたゴールとして記録します（大得点得点者に (P) を付けます）"
                    >
                        PKゴール
                    </button>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ fontSize: '0.8rem', color: '#4caf50', fontWeight: 'bold' }}>今大会通算(Total):</span>
                    <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#4caf50', minWidth: 24, textAlign: 'center' }}>
                        {player.totalGoals || '0'}
                    </span>
                    <span style={{ fontSize: '0.7rem', color: '#888' }}>(自動連動)</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto' }}>
                    <span style={{ fontSize: '0.8rem', color: '#ffeb3b' }}>累積イエロー:</span>
                    <span style={{ fontSize: '1rem', fontWeight: 'bold', color: '#ffeb3b' }}>{player.yellowCards || '0'}</span>
                </div>
            </div>

            {/* 送出ボタン群 (後出し優先) */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 8 }}>
                {/* 1Shot Buttons */}
                <button 
                    className="btn btn-primary" 
                    style={{ padding: '8px 4px', fontSize: '0.85rem', fontWeight: 'bold', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}
                    onClick={() => handleSend1Shot('pro2')}
                >
                    <span>🎴 1Shot</span>
                    <span style={{ fontSize: '0.65rem', opacity: 0.8 }}>(プロ2表示)</span>
                </button>
                <button 
                    className="btn btn-warning" 
                    style={{ padding: '8px 4px', fontSize: '0.85rem', fontWeight: 'bold', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}
                    onClick={() => handleSend1Shot('today')}
                >
                    <span>⚽ Today'sゴール</span>
                    <span style={{ fontSize: '0.65rem', opacity: 0.8 }}>({player.todayGoals || '0'}G)</span>
                </button>
                <button 
                    className="btn btn-success" 
                    style={{ padding: '8px 4px', fontSize: '0.85rem', fontWeight: 'bold', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}
                    onClick={() => handleSend1Shot('total')}
                >
                    <span>🏆 Totalゴール</span>
                    <span style={{ fontSize: '0.65rem', opacity: 0.8 }}>({player.totalGoals || '0'}G)</span>
                </button>

                {/* 1Shotカード Buttons */}
                <button 
                    className="btn btn-secondary" 
                    style={{ padding: '8px 4px', fontSize: '0.85rem', fontWeight: 'bold', borderColor: '#ffeb3b', color: '#ffeb3b', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}
                    onClick={() => handleSend1ShotCard('yellow1')}
                >
                    <span>🟨 イエロー 1枚</span>
                    <span style={{ fontSize: '0.65rem', opacity: 0.8 }}>カード送出</span>
                </button>
                <button 
                    className="btn btn-secondary" 
                    style={{ padding: '8px 4px', fontSize: '0.85rem', fontWeight: 'bold', borderColor: '#ff9800', color: '#ff9800', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}
                    onClick={() => handleSend1ShotCard('yellow2')}
                    title="2枚表示後、スライドアウトしてレッドカードがスライドイン！"
                >
                    <span>🟨🟨 イエロー 2枚</span>
                    <span style={{ fontSize: '0.65rem', opacity: 0.8 }}>退場アニメ付き</span>
                </button>
                <button 
                    className="btn btn-danger" 
                    style={{ padding: '8px 4px', fontSize: '0.85rem', fontWeight: 'bold', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}
                    onClick={() => handleSend1ShotCard('red')}
                >
                    <span>🟥 レッドカード</span>
                    <span style={{ fontSize: '0.65rem', opacity: 0.8 }}>一発退場</span>
                </button>
            </div>

            {/* Q登録（CG Queue List にストック） */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                <span style={{ fontSize: '0.75rem', color: '#aaa' }}>Q登録:</span>
                {(Object.keys(ONE_SHOT_MODE_LABELS) as OneShotMode[]).map(mode => (
                    <button key={mode} className="btn btn-warning" style={{ padding: '3px 8px', fontSize: '0.72rem' }} onClick={() => registerOneShot(mode)} title="CG Queue List にストック">
                        {ONE_SHOT_MODE_LABELS[mode]}
                    </button>
                ))}
                {(Object.keys(CARD_LABELS) as CardType[]).map(cardType => (
                    <button key={cardType} className="btn btn-warning" style={{ padding: '3px 8px', fontSize: '0.72rem' }} onClick={() => registerCard(cardType)} title="CG Queue List にストック">
                        {CARD_LABELS[cardType]}
                    </button>
                ))}
            </div>
        </div>
    );
}

// --------------------------------------------------------
// CG クリア（1Shot エリアの先頭）
// --------------------------------------------------------

function CgClearBar() {
    const { clearCg, clearAll } = useClearButtons();
    return (
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
            <button className="btn btn-warning" style={{ flex: 1, padding: '6px', fontSize: '0.85rem', fontWeight: 'bold' }} onClick={clearCg}
                title="小得点・タイマー・アディショナルタイム以外の CG を消します（F4 キーでも実行）">
                🧹 CGクリア [F4]
            </button>
            <button className="btn btn-danger" style={{ flex: 1, padding: '6px', fontSize: '0.85rem', fontWeight: 'bold' }} onClick={clearAll}
                title="小得点・タイマー・アディショナルタイムも含めて、すべての CG を消します">
                ⛔ Allクリア
            </button>
        </div>
    );
}

// --------------------------------------------------------
// Lineup Telop Buttons (Starters: フォーメーション左/右, Subs: 控え選手 = サブ下位置左)
// --------------------------------------------------------

function LineupTelopButtons({ side, kind }: { side: 'left' | 'right', kind: 'formation' | 'subs' }) {
    const [players] = useSyncedState<Player[]>('roster', []);
    const [oaLeftTeam] = useSyncedState<string>('oa_left_team', '札幌創成');
    const [oaRightTeam] = useSyncedState<string>('oa_right_team', '帯広北');
    const [teamConfigs] = useSyncedState<TeamConfig[]>('team_configs', DEFAULT_TEAM_CONFIGS);
    const [teamLineups] = useSyncedState<Record<string, TeamLineup>>(TEAM_LINEUPS_KEY, {});
    // サブ下位置左は左右チーム共用なので、どちらのチームを送出中かを記録する
    const [subsOnAirSide, setSubsOnAirSide] = useSyncedState<string>('subs_telop_side', '');

    // 左チーム → フォーメーション左、右チーム → フォーメーション右。控え選手は左右ともサブ下位置左
    const telopName = kind === 'subs' ? 'サブ下位置左' : (side === 'left' ? 'フォーメーション左' : 'フォーメーション右');
    const telop = useTelop(telopName);
    const clearForTake = useClearForTake();

    const school = side === 'left' ? oaLeftTeam : oaRightTeam;
    const teams = teamConfigs && teamConfigs.length > 0 ? teamConfigs : DEFAULT_TEAM_CONFIGS;
    const teamConfig = teams.find(t => t.name === school);
    const schoolLabel = teamConfig?.formationTelopName || school;
    // TeamSettings のチームカラー（未設定時は画面の左右カラー）
    const colorSet = teamColorSet(teamConfig, side);
    const lineup = teamLineups?.[school];
    const isOnAir = telop.isVisible && (kind === 'formation' || subsOnAirSide === side);
    const label = kind === 'subs' ? '控え選手' : 'フォーメーション';

    const handleTake = () => {
        if (!hasRegistered(lineup)) {
            alert(`${school} のメンバーが未登録です。Lineups タブで「メンバー登録/更新」を押してください。`);
            return;
        }
        const payload = kind === 'subs'
            ? buildSubsPayload(lineup, players || [], schoolLabel, colorSet)
            : buildFormationPayload(lineup, players || [], schoolLabel, side, teamConfig?.formationSystem || '4-4-2', colorSet);
        telop.setData(payload);
        if (isOnAir) {
            // このボタンの CG が送出中なら UPDATE（控え選手は同じチームの送出中のときだけ）
            telop.update(payload);
            return;
        }
        clearForTake(telopName); // 他の CG を消してから出す（小得点・タイマー・ATは残す）
        telop.show(payload);
        if (kind === 'subs') setSubsOnAirSide(side);
    };

    // 音声キーワード: フォーメーション左/右・控え選手（左/右チーム）
    const voiceId = `cg.${kind === 'subs' ? 'subs' : 'formation'}_${side}`;
    useVoiceActions([voiceId], id => (id === voiceId ? handleTake : undefined));

    // HIDE ボタンは置かない（消すときは 1Shot エリアの CGクリア / Allクリア、または次の CG の TAKE で消える）
    return (
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8 }}>
            <button className="btn btn-success" style={{ flex: 1, padding: '4px 8px', fontSize: '0.75rem', fontWeight: 'bold' }} onClick={handleTake}>
                {kind === 'subs' ? '👥' : '📋'} {label} TAKE
            </button>
            {isOnAir && <span className="status-badge status-connected" style={{ padding: '1px 4px', fontSize: '0.6rem' }}>ON AIR</span>}
        </div>
    );
}

// --------------------------------------------------------
// Player Grid Subcomponent
// --------------------------------------------------------

const byNumber = (a: Player, b: Player) => (parseInt(a.number) || 0) - (parseInt(b.number) || 0);

function PlayerGrid({
    players,
    selectedId,
    onSelect,
    sortBy = 'number',
    grayedIds = []
}: {
    players: Player[],
    selectedId?: string,
    onSelect: (p: Player) => void,
    sortBy?: 'number' | 'none', // none: 渡された順のまま（Subs は控え選手CGの並び = GK>DF>MF>FW・背番号順）
    grayedIds?: string[] // 交代済みでグレー表示する選手
}) {
    const sortedPlayers = sortBy === 'none' ? players : [...players].sort(byNumber);
    return (
        <div style={{ overflowX: 'auto', maxHeight: '420px', overflowY: 'auto' }}>
            {/* compact: 1行を詰めてスタメン11人がスクロールなしで並ぶ高さにする */}
            <table className="modern-table compact" style={{ fontSize: '0.78rem' }}>
                <thead>
                    <tr>
                        <th>No.</th>
                        <th>Name</th>
                        <th>Pos</th>
                        <th title="Todays / 通算">G(T/通)</th>
                        <th title="累積イエロー">Yel</th>
                        <th>写真</th>
                    </tr>
                </thead>
                <tbody>
                    {players.length === 0 && <tr><td colSpan={6} style={{ textAlign: 'center', opacity: 0.5 }}>選手なし</td></tr>}
                    {sortedPlayers.map(p => {
                        const isSelected = p.id === selectedId;
                        const hasPhoto = !!p.photoUrl;
                        const isGrayed = grayedIds.includes(p.id);
                        return (
                            <tr 
                                key={p.id} 
                                onClick={() => onSelect(p)}
                                style={{ 
                                    cursor: 'pointer', 
                                    background: isSelected ? 'rgba(255, 202, 40, 0.2)' : 'transparent',
                                    borderLeft: isSelected ? '3px solid #ffca28' : '3px solid transparent',
                                    opacity: isGrayed ? 0.4 : 1,
                                    color: isGrayed ? '#999' : undefined
                                }}
                                title={isGrayed ? '交代済み（スタメンから下がった選手）' : undefined}
                            >
                                <td style={{ fontWeight: 'bold' }}>{p.number}</td>
                                <td style={{ whiteSpace: 'nowrap', fontWeight: isSelected ? 'bold' : 'normal' }}>{p.name}{isGrayed ? '（交代済）' : ''}</td>
                                <td>{p.position}</td>
                                <td>
                                    <span style={{ color: '#ffca28', fontWeight: 'bold' }}>{p.todayGoals || '0'}</span>
                                    {'/'}
                                    <span style={{ color: '#4caf50' }}>{p.totalGoals || '0'}</span>
                                </td>
                                <td>{p.yellowCards || '0'}</td>
                                <td title={hasPhoto ? '写真あり' : '写真未登録'}>{hasPhoto ? '📷' : '—'}</td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
}

// --------------------------------------------------------
// スタッフ（監督・コーチ等。PlayerRegistry で学校ごとに登録）→ 1Shot プロ2表示で送出
// 身長・体重は空（テロップ側で単位ごと非表示）、学年オブジェクトに年齢・単位「歳」を流し込む
// --------------------------------------------------------

function StaffOneShotList({ school, side }: { school: string, side: 'left' | 'right' }) {
    const { staffOf } = useTeamStaff();
    const staff = registeredStaff(staffOf(school));
    const manager = staffOf(school)[0];

    if (staff.length === 0) {
        return (
            <div style={{ fontSize: '0.8rem', marginBottom: 8, color: '#777' }}>
                🧑‍💼 監督: 未登録（Player Registry で登録）
            </div>
        );
    }
    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 8 }}>
            {/* 監督が未登録でも他のスタッフは出す */}
            {!manager.name.trim() && <div style={{ fontSize: '0.8rem', color: '#777' }}>🧑‍💼 監督: 未登録</div>}
            {staff.map(m => <StaffOneShotRow key={`${m.role}_${m.name}`} school={school} side={side} member={m} />)}
        </div>
    );
}

function StaffOneShotRow({ school, side, member }: { school: string, side: 'left' | 'right', member: StaffMember }) {
    const oneShot = useTelop('1Shot');
    const clearForTake = useClearForTake();
    const registerQueue = useCgQueueRegister();
    const [teamConfigs] = useSyncedState<TeamConfig[]>('team_configs', DEFAULT_TEAM_CONFIGS);
    const [commentIdx, setCommentIdx] = useState(0);

    const teams = teamConfigs && teamConfigs.length > 0 ? teamConfigs : DEFAULT_TEAM_CONFIGS;
    const teamConfig = teams.find(t => t.name === school);
    const colorSet = teamColorSet(teamConfig, side);
    const teamColor = colorSet.color;
    const comments = staffComments(member);
    const comment = comments[Math.min(commentIdx, comments.length - 1)] || { text: '', isYellow: false };

    const buildPayload = () => buildStaffOneShotPayload({ member, teamConfig, side, school, comment });

    const handleTake = () => {
        const payload = buildPayload();
        oneShot.setData(payload);
        // 1Shot 送出中なら UPDATE。出ていなければ 1Shotカードなど他の CG を消してから出す
        takeOrUpdate(oneShot, payload, () => clearForTake('1Shot'));
    };

    // CG Queue List にストック（送出時は登録時点のデータで出す）
    const registerStaff = () => {
        registerQueue('1Shot', `1Shot ${member.role} ${member.name}`, buildPayload());
    };

    return (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.8rem' }}>
            <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0, flex: 1 }} title={`${member.role}: ${member.name}`}>
                🧑‍💼 {member.role}: <b>{member.name}</b>{member.age && ` (${member.age}歳)`}
            </span>
            {comments.length > 1 && (
                <select className="form-select" value={commentIdx} onChange={e => setCommentIdx(Number(e.target.value))} style={{ padding: '1px 4px', fontSize: '0.7rem', width: 'auto', maxWidth: 90 }} title={comment.text}>
                    {comments.map((c, i) => <option key={i} value={i}>{`#${i + 1} ${c.text}`}</option>)}
                </select>
            )}
            <button className="btn btn-success" style={{ padding: '2px 8px', fontSize: '0.7rem', fontWeight: 'bold' }} onClick={handleTake} title={comment.text ? `プロ2: ${comment.text}` : 'プロ2コメント未登録'}>
                TAKE
            </button>
            <button className="btn btn-warning" style={{ padding: '2px 6px', fontSize: '0.7rem' }} onClick={registerStaff} title="CG Queue List にストック">
                Q登録
            </button>
        </div>
    );
}

// --------------------------------------------------------
// Subs パネル（見出しクリックで開閉。デフォルトは畳んで控え選手 TAKE/HIDE のみ表示）
// --------------------------------------------------------

function SubsPanel({ side, title, color, ...gridProps }: {
    side: 'left' | 'right',
    title: string,
    color: string
} & React.ComponentProps<typeof PlayerGrid>) {
    const [isOpen, setIsOpen] = useState(false);
    return (
        <div className="glass-panel" style={{ flex: isOpen ? 1 : 'none', borderColor: color }}>
            <div
                className="flex-between"
                style={{ marginBottom: 10, cursor: 'pointer', userSelect: 'none' }}
                onClick={() => setIsOpen(o => !o)}
                title={isOpen ? 'クリックで畳む' : 'クリックで選手一覧を開く'}
            >
                <h3 style={{ color, margin: 0 }}>{isOpen ? '▼' : '▶'} {title}</h3>
                <span style={{ fontSize: '0.75rem', color: '#aaa' }}>{isOpen ? 'クリックで1Shot選択' : `${gridProps.players.length}人`}</span>
            </div>
            <LineupTelopButtons side={side} kind="subs" />
            {isOpen && <PlayerGrid {...gridProps} />}
        </div>
    );
}

// --------------------------------------------------------
// CG Queue List の HIDE 受け口（CG Controls を閉じていても常にマウントしておく）
// --------------------------------------------------------

function QueueHideBridge({ telopName }: { telopName: string }) {
    const { hide } = useTelop(telopName);

    useEffect(() => {
        const handleHide = (e: any) => {
            if (e.detail === telopName) hide();
        };
        window.addEventListener('TRIGGER_QUEUE_HIDE', handleHide);
        return () => window.removeEventListener('TRIGGER_QUEUE_HIDE', handleHide);
    }, [telopName, hide]);

    return null;
}

// --------------------------------------------------------
// Telop Control Button Subcomponent
// --------------------------------------------------------

function TelopControl({ telopName, label, queueMode, onAddToQueue, clearForTake }: { telopName: string, label: string, queueMode: boolean, onAddToQueue: () => void, clearForTake: (keep: string) => void }) {
    const { show, hide, update, isVisible } = useTelop(telopName);
    const [showUpdate, setShowUpdate] = useState(false);

    // キューの TAKE NEXT（payload なしの項目）。他の CG はキュー側で消してある
    useEffect(() => {
        const handleTake = (e: any) => {
            if (e.detail === telopName) {
                // 送出中なら UPDATE（一瞬消えないように）
                if (isVisible) update();
                else show();
            }
        };
        window.addEventListener('TRIGGER_TAKE', handleTake);
        return () => {
            window.removeEventListener('TRIGGER_TAKE', handleTake);
        };
    }, [telopName, show, update, isVisible]);

    // 送出中なら UPDATE。小得点・タイマー・AT はそのまま出し、それ以外は他の CG を消してから出す
    const handleTake = () => {
        if (isVisible) {
            update();
            return;
        }
        if (KEEP_ON_TAKE.includes(telopName)) {
            show();
            return;
        }
        clearForTake(telopName);
        setTimeout(() => show(), 100);
    };

    return (
        <div className="glass-panel" style={{ padding: '8px', borderLeft: isVisible ? '4px solid var(--accent-success)' : '4px solid transparent' }}>
            <div className="flex-between" style={{ marginBottom: '6px' }}>
                <h4 style={{ fontSize: '0.8rem', margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</h4>
                {isVisible && <span className="status-badge status-connected" style={{ padding: '1px 4px', fontSize: '0.55rem' }}>ON AIR</span>}
            </div>
            
            <div style={{ display: 'flex', gap: 4 }}>
                {queueMode ? (
                    <button className="btn btn-warning" style={{ flex: 1, padding: '4px', fontSize: '0.75rem' }} onClick={onAddToQueue}>Q-ADD</button>
                ) : (
                    <button className="btn btn-success" style={{ flex: 1, padding: '4px', fontSize: '0.75rem' }} onClick={handleTake}>TAKE</button>
                )}
                <button className="btn btn-danger" style={{ flex: 1, padding: '4px', fontSize: '0.75rem' }} onClick={hide}>HIDE</button>
            </div>
            <div style={{ display: 'flex', gap: 4, marginTop: 4 }}>
                {showUpdate ? (
                    <>
                        <button className="btn btn-primary" style={{ flex: 1, padding: '2px', fontSize: '0.7rem' }} onClick={() => update()}>UPDATE</button>
                        <button className="btn btn-secondary" style={{ padding: '2px 6px', fontSize: '0.7rem' }} onClick={() => setShowUpdate(false)}>-</button>
                    </>
                ) : (
                    <button className="btn btn-secondary" style={{ width: '100%', padding: '2px', fontSize: '0.65rem' }} onClick={() => setShowUpdate(true)}>+ Update</button>
                )}
            </div>
        </div>
    );
}

// --------------------------------------------------------
// Match Score Panel (独立TAKE/HIDE・タイマーと1SHOTを消さない)
// --------------------------------------------------------

// 小得点 HIDE で一緒に消した AT があるか（MatchScorePanel と MatchTimerPanel で共有）
const AT_HIDDEN_BY_SMALL_SCORE_KEY = 'at_hidden_by_small_score';

// 小得点・大得点の TAKE/HIDE（ヘッダーの他のボタン 26px の 1.5 倍の高さ）
const TALL_BUTTON: React.CSSProperties = { height: 39, padding: '0 12px', fontSize: '0.8rem' };

function MatchScorePanel() {
    const bigScore = useTelop('大得点');
    const smallScore = useTelop('小得点');
    const timer = useTelop('タイマー');
    const additionalTime = useTelop('アディショナルタイム');
    // 小得点 HIDE で一緒に消した AT（次の小得点 TAKE で AT も再度 TAKE する）
    const [atHiddenBySmallScore, setAtHiddenBySmallScore] = useSyncedState<boolean>(AT_HIDDEN_BY_SMALL_SCORE_KEY, false);
    const showTimerAtCurrentTime = useShowTimerAtCurrentTime();
    const clearForTake = useClearForTake();
    const { sdk, isConnected, isSyncingSnapshot } = useTelopHub();
    // 大得点の得点者込み送出（大得点得点者テロップ）
    const scorer = useScorerCg();
    const bigScorePk = useTelop(BIG_PK_TELOP);
    const scorerPk = useTelop(SCORER_PK_TELOP);
    // 大得点のステータス（得点の上の「前半終了」など。自動 or 手動）
    const bigStatus = useBigScoreStatus();

    // OA 左右チームの TeamSettings（チームカラー・小得点/大得点の表記）。スタッツタブ・サイド反転と同じ求め方
    const oa = useOaTeamSettings();
    const { oaLeftTeam, oaRightTeam } = oa;
    const defaultLeftSmallName = oa.leftSmallName;
    const defaultRightSmallName = oa.rightSmallName;
    const defaultLeftBigName = oa.leftBigName;
    const defaultRightBigName = oa.rightBigName;
    const defaultLeftColor = oa.leftColor;
    const defaultRightColor = oa.rightColor;

    // smallOnly / bigOnly は片方のテロップだけに入れる値（チーム名表記など）
    // チームカラーは scoreColorKeys（カラー1・カラー2・エッジ一式）で渡す
    const syncScores = (data: any, smallOnly: any = {}, bigOnly: any = {}) => {
        bigScore.setData((prev: any) => ({ ...prev, ...data, ...bigOnly }));
        smallScore.setData((prev: any) => ({ ...prev, ...data, ...smallOnly }));
    };

    // チームカラーは TeamSettings の OA 左チーム・右チームの色そのまま（このパネルでは変更不可）。
    // 以前は CG に残った色から「サイド反転中か」を推測して左右を入れ替えていたが、
    // 一度 CG の色が逆になると推測が逆のまま固定され、左右がテレコになっていた。
    // サイド反転は OA 左右チーム自体を入れ替えるので、推測は不要
    const leftTeamColor = defaultLeftColor;
    const rightTeamColor = defaultRightColor;

    // TeamSettings のチームカラー変更（またはCGに残った古い・逆の色）をスコアCGへ連動。送出中ならその場で UPDATE
    // （カラー1・カラー2・エッジのどれかが違えば入れ直す）
    const bsColorData = bigScore.data || {};
    const ssColorData = smallScore.data || {};
    const scoreColors = scoreColorKeys(oa.leftSet, oa.rightSet);
    const bigColorsOk = sameScoreColors(bsColorData, oa.leftSet, oa.rightSet);
    const smallColorsOk = sameScoreColors(ssColorData, oa.leftSet, oa.rightSet);
    useEffect(() => {
        if (bigColorsOk && smallColorsOk) return;
        syncScores(scoreColors);
        if (!smallColorsOk && smallScore.isVisible) smallScore.update({ ...ssColorData, ...scoreColors });
        if (!bigColorsOk && bigScore.isVisible) bigScore.update({ ...bsColorData, ...scoreColors });
    }, [JSON.stringify(scoreColors), bigColorsOk, smallColorsOk]);

    // チーム名もチームカラーと同じく、Lineups の OA 左右チームの TeamSettings 表記（小得点表記・大得点表記）に常に揃える。
    // 以前は OA チーム・表記が変わったときだけ入れ直し、それ以外は CG に残った名前（手入力）を残していたため、
    // 一度ずれると Lineups などと食い違ったままになり、スタッツや得点者・PK の CG にも食い違いが広がっていた。
    // 送出中なら、その場で UPDATE する
    const smallNames = { '左チーム名': defaultLeftSmallName, '右チーム名': defaultRightSmallName };
    const bigNames = { '左チーム名': defaultLeftBigName, '右チーム名': defaultRightBigName };
    const smallNamesOk = ssColorData['左チーム名'] === smallNames['左チーム名'] && ssColorData['右チーム名'] === smallNames['右チーム名'];
    const bigNamesOk = bsColorData['左チーム名'] === bigNames['左チーム名'] && bsColorData['右チーム名'] === bigNames['右チーム名'];
    useEffect(() => {
        if (!sdk || !isConnected || isSyncingSnapshot) return;
        if (smallNamesOk && bigNamesOk) return;
        if (!smallNamesOk) {
            smallScore.setData((prev: any) => ({ ...prev, ...smallNames }));
            if (smallScore.isVisible) smallScore.update({ ...ssColorData, ...smallNames });
        }
        if (!bigNamesOk) {
            bigScore.setData((prev: any) => ({ ...prev, ...bigNames }));
            if (bigScore.isVisible) bigScore.update({ ...bsColorData, ...bigNames });
        }
    }, [sdk, isConnected, isSyncingSnapshot, smallNamesOk, bigNamesOk, JSON.stringify(smallNames), JSON.stringify(bigNames)]);

    const updateScores = () => {
        bigScore.update();
        smallScore.update();
    };

    // 🔄 サイドチェンジ（スタッツタブと共通）: OA 左右チーム・スコア・チーム名・カラー・スタッツを左右反転。
    // OA 左右チームを入れ替えるので、Starters/Subs の表示とフォーメーション TAKE の送出先も追従する
    const handleScoreSideChange = useScoreSideChange();

    // 【重要要件】小得点をTAKEする場合は、小得点表記・カラーをセットし、タイマーもONにする
    const handleTakeSmallScore = () => {
        const cur = smallScore.data || {};
        const payload = {
            ...smallNames, // OA 左右チームの小得点表記
            '左チーム得点': cur['左チーム得点'] || '0',
            '右チーム得点': cur['右チーム得点'] || '0',
            ...scoreColors
        };
        smallScore.setData((prev: any) => ({ ...prev, ...payload }));
        const wasVisible = smallScore.isVisible;
        // 小得点が送出中なら UPDATE（一瞬消えないように）
        takeOrUpdate(smallScore, payload);

        // タイマーをGUIの通し時間でON(show)にする
        // 小得点とタイマーがどちらも表示中のときだけ再showしない（タイマーはそのまま進み続ける）。
        // Clear On Air などで消えても表示中フラグ(タイマー_visible)は残るため、小得点が未表示なら必ず出す
        if (!timer.isVisible || !wasVisible) {
            showTimerAtCurrentTime();
        }

        // 小得点 HIDE のときに AT が TAKE 中だったら、AT も前回の内容で再度 TAKE する
        if (atHiddenBySmallScore) {
            if (!additionalTime.isVisible) additionalTime.show(additionalTime.data);
            setAtHiddenBySmallScore(false);
        }
    };

    // 小得点をOFFする際、タイマーとアディショナルタイムも非表示にする。
    // AT が TAKE 中だったかを覚えておき、次の小得点 TAKE で AT も出し直す
    const handleHideSmallScore = () => {
        smallScore.hide();
        timer.hide();
        setAtHiddenBySmallScore(additionalTime.isVisible);
        additionalTime.hide();
    };

    // 大得点 TAKE (大得点のチーム名表記を適用)
    const handleTakeBigScore = () => {
        const cur = bigScore.data || {};
        const payload = {
            ...bigNames, // OA 左右チームの大得点表記
            '左チーム得点': cur['左チーム得点'] || '0',
            '右チーム得点': cur['右チーム得点'] || '0',
            ...scoreColors,
            [BIG_SCORE_STATUS_KEY]: bigStatus.status
        };
        bigScore.setData((prev: any) => ({ ...prev, ...payload }));
        if (scorer.enabled) {
            // 得点者込み: 大得点得点者テロップを出す（1 ページ目 = 最新の 4 件から）。送出中なら今のページのまま UPDATE
            const page = scorer.scorerTelop.isVisible ? scorer.page : 0;
            if (!scorer.scorerTelop.isVisible) scorer.setPage(0);
            const scorerPayload = { ...scorer.buildPayload(page), ...payload };
            scorer.scorerTelop.setData(scorerPayload);
            takeOrUpdate(scorer.scorerTelop, scorerPayload, () => clearForTake(SCORER_TELOP));
            return;
        }
        // 大得点が送出中なら UPDATE。出ていなければ他の CG（得点者込みの大得点も）を消してから出す（小得点・タイマー・ATは残す）
        takeOrUpdate(bigScore, payload, () => clearForTake('大得点'));
    };

    // 大得点 HIDE（得点者込みの大得点も消す）
    const handleHideBigScore = () => {
        bigScore.hide();
        scorer.scorerTelop.hide();
        bigScorePk.hide();
        scorerPk.hide();
    };

    // カットチェンジ: 得点者の次の 4 件へ（最後のページの次は 1 ページ目）。送出中ならその場で UPDATE
    const handleScorerCutChange = () => {
        const next = (scorer.page + 1) % scorer.pageCount;
        scorer.setPage(next);
        if (scorer.scorerTelop.isVisible) {
            const scorerPayload = scorer.buildPayload(next);
            scorer.scorerTelop.setData(scorerPayload);
            scorer.scorerTelop.update(scorerPayload);
        }
    };

    // 音声キーワード: 大得点・小得点の TAKE / HIDE、得点者カットチェンジ
    useVoiceActions(['cg.big_score', 'cg.small_score', 'cmd.big_score_hide', 'cmd.small_score_hide', 'cmd.scorer_cut_change'], id => ({
        'cg.big_score': handleTakeBigScore,
        'cg.small_score': handleTakeSmallScore,
        'cmd.big_score_hide': handleHideBigScore,
        'cmd.small_score_hide': handleHideSmallScore,
        'cmd.scorer_cut_change': scorer.enabled && scorer.pageCount > 1 ? handleScorerCutChange : undefined
    } as Record<string, (() => void) | undefined>)[id]);

    const bsData = bigScore.data || {};

    // チーム名は表示のみ（OA 左右チームの TeamSettings 表記。変更は Lineups の OA チーム / Team Settings の表記で行う）
    const renderTeamScore = (colorSet: TeamColorSet, scoreKey: string, smallName: string, bigName: string) => {
        return (
            <div style={{ flex: 1, padding: '12px', background: 'rgba(0,0,0,0.2)', borderRadius: '10px', border: '1px solid rgba(255,255,255,0.05)' }}>
                <div
                    title="チーム名は Lineups の OA チームと Team Settings の表記（小得点表記・大得点表記）で変更してください"
                    style={{ marginBottom: '6px', padding: '6px 10px', fontSize: '0.95rem', fontWeight: 'bold', background: 'rgba(255,255,255,0.05)', borderRadius: 6, border: '1px solid rgba(255,255,255,0.1)', cursor: 'default', userSelect: 'none' }}
                >
                    {smallName || '-'}
                    {bigName && bigName !== smallName && <span style={{ fontSize: '0.75rem', color: '#aaa', fontWeight: 'normal', marginLeft: 8 }}>大得点: {bigName}</span>}
                </div>
                {/* チームカラー表示のみ（変更は Team Settings で行う） */}
                <div
                    title="チームカラーは Team Settings で変更してください"
                    style={{ height: '22px', width: '100%', borderRadius: '4px', marginBottom: '12px', background: teamColorCss(colorSet), border: '1px solid rgba(255,255,255,0.2)', borderLeft: colorSet.edge ? `4px solid ${colorSet.edge}` : undefined, borderRight: colorSet.edge ? `4px solid ${colorSet.edge}` : undefined, boxSizing: 'border-box', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.7rem', fontFamily: 'monospace', color: '#fff', textShadow: '0 0 3px #000', cursor: 'default', userSelect: 'none' }}
                >
                    {colorSet.color}{colorSet.color2 !== colorSet.color ? ` / ${colorSet.color2}` : ''}{colorSet.edge ? ` (エッジ ${colorSet.edge})` : ''}
                </div>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', justifyContent: 'center' }}>
                    <button className="btn btn-secondary" style={{ width: '32px', height: '32px', borderRadius: '6px', fontSize: '1.1rem', padding: 0 }} onClick={() => syncScores({ [scoreKey]: String(Math.max(0, parseInt(bsData[scoreKey] || '0') - 1)) })}>-</button>
                    <input 
                        type="text" 
                        className="form-input" 
                        style={{ width: '60px', height: '48px', textAlign: 'center', fontSize: '2rem', fontWeight: 'bold', background: 'rgba(0,0,0,0.4)', borderRadius: '8px' }} 
                        value={bsData[scoreKey] || '0'} 
                        onChange={e => syncScores({ [scoreKey]: e.target.value })} 
                    />
                    <button className="btn btn-secondary" style={{ width: '32px', height: '32px', borderRadius: '6px', fontSize: '1.1rem', padding: 0 }} onClick={() => syncScores({ [scoreKey]: String(parseInt(bsData[scoreKey] || '0') + 1) })}>+</button>
                </div>
            </div>
        );
    };

    return (
        <div className="glass-panel" style={{ padding: '16px' }}>
            <div className="flex-between" style={{ marginBottom: '12px', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <h3 style={{ margin: 0, fontSize: '1.1rem' }}>Match Score (スコア)</h3>
                    {smallScore.isVisible && <span className="status-badge status-connected" style={{ padding: '2px 6px', fontSize: '0.65rem' }}>小得点 ON AIR</span>}
                    {bigScore.isVisible && <span className="status-badge status-connected" style={{ padding: '2px 6px', fontSize: '0.65rem', background: '#ff9800' }}>大得点 ON AIR</span>}
                    {scorer.scorerTelop.isVisible && <span className="status-badge status-connected" style={{ padding: '2px 6px', fontSize: '0.65rem', background: '#ff9800' }}>大得点(得点者) ON AIR</span>}
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button className="btn btn-warning" style={{ padding: '4px 8px', fontSize: '0.75rem', fontWeight: 'bold' }} onClick={handleScoreSideChange}>
                        🔄 サイド反転
                    </button>
                    <button className="btn btn-primary" style={{ padding: '4px 8px', fontSize: '0.75rem' }} onClick={updateScores}>
                        Update
                    </button>
                    {/* 小得点 TAKE/HIDE（他のボタンの 1.5 倍の高さ） */}
                    <button className="btn btn-success" style={{ ...TALL_BUTTON, fontWeight: 'bold' }} onClick={handleTakeSmallScore}>
                        小得点 TAKE
                    </button>
                    <button className="btn btn-danger" style={TALL_BUTTON} onClick={handleHideSmallScore}>
                        小得点 HIDE
                    </button>
                </div>
            </div>

            <div style={{ display: 'flex', gap: '12px' }}>
                {renderTeamScore(oa.leftSet, '左チーム得点', defaultLeftSmallName, defaultLeftBigName)}
                {renderTeamScore(oa.rightSet, '右チーム得点', defaultRightSmallName, defaultRightBigName)}
            </div>

            {/* 大得点 TAKE/HIDE（スコア表示の下・1.5 倍の高さ） */}
            <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
                <button className="btn btn-primary" style={{ ...TALL_BUTTON, flex: 1, fontWeight: 'bold', background: '#e65100', borderColor: '#ff9800' }} onClick={handleTakeBigScore}>
                    大得点 TAKE
                </button>
                <button className="btn btn-secondary" style={{ ...TALL_BUTTON, flex: 1, borderColor: '#e65100' }} onClick={handleHideBigScore}>
                    大得点 HIDE
                </button>
            </div>

            {/* 大得点のステータス（得点の上に表示）。表示なし（既定）／終了表示。終了表示の文言はタイマーの前後半と得点から決まる */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: '#bbb' }}>ステータス</span>
                <select
                    className="form-select"
                    value={bigStatus.show ? 'end' : 'none'}
                    onChange={e => bigStatus.setShow(e.target.value === 'end')}
                    style={{ width: 'auto', padding: '2px 6px', fontSize: '0.85rem' }}
                    title="終了表示: 前半→前半終了／後半→同点なら後半終了・どちらかが勝っていれば試合終了／延長前半→延長前半終了／延長後半→同点なら延長後半終了・どちらかが勝っていれば試合終了"
                >
                    <option value="none">表示なし</option>
                    <option value="end">終了表示（{bigStatus.endLabel}）</option>
                </select>
                <span style={{ background: '#0b0b0b', color: '#fff', padding: '2px 10px', borderRadius: 4, fontSize: '0.85rem', fontWeight: 'bold', opacity: bigStatus.status ? 1 : 0.4 }}>
                    {bigStatus.status || '（表示なし）'}
                </span>
            </div>

            {/* 大得点の得点者込み送出 */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8, flexWrap: 'wrap' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: '0.85rem', fontWeight: 'bold', color: scorer.enabled ? '#ffca28' : '#bbb' }}>
                    <input type="checkbox" checked={scorer.enabled} onChange={e => scorer.setEnabled(e.target.checked)} />
                    大得点を得点者込みで送出
                </label>
                {scorer.enabled && (
                    <>
                        <span style={{ fontSize: '0.75rem', color: '#aaa', display: 'flex', alignItems: 'center', gap: 4 }}
                            title="得点時間を「前後半の何分か」と「アディショナル（+）」に分けるのに使います。タイマーは前半 0:00 からの通し時間として扱います">
                            前後半
                            <select className="form-select" value={scorer.lengths.half} onChange={e => scorer.setLengths({ ...scorer.lengths, half: Number(e.target.value) })} style={{ width: 'auto', padding: '1px 4px', fontSize: '0.75rem' }}>
                                {[35, 40, 45].map(n => <option key={n} value={n}>{n}分</option>)}
                            </select>
                            延長
                            <select className="form-select" value={scorer.lengths.extra} onChange={e => scorer.setLengths({ ...scorer.lengths, extra: Number(e.target.value) })} style={{ width: 'auto', padding: '1px 4px', fontSize: '0.75rem' }}>
                                {[10, 15].map(n => <option key={n} value={n}>{n}分</option>)}
                            </select>
                        </span>
                        {scorer.pageCount > 1 && (
                            <button className="btn btn-warning" style={{ padding: '3px 10px', fontSize: '0.78rem', fontWeight: 'bold', marginLeft: 'auto' }} onClick={handleScorerCutChange}
                                title="得点者の次の 4 件を表示します（送出中ならその場で切り替え）">
                                ▶ カットチェンジ ({scorer.page + 1}/{scorer.pageCount})
                            </button>
                        )}
                    </>
                )}
            </div>

            {/* 得点者込みのとき: 左右チームの得点者（新しい順。今のページを強調） */}
            {scorer.enabled && (
                <div style={{ display: 'flex', gap: 12, marginTop: 8 }}>
                    {([[oaLeftTeam, scorer.left, leftTeamColor], [oaRightTeam, scorer.right, rightTeamColor]] as const).map(([team, lines, color], side) => (
                        <div key={side} style={{ flex: 1, minWidth: 0, background: 'rgba(0,0,0,0.25)', borderRadius: 8, padding: '6px 10px', borderLeft: side === 0 ? `4px solid ${color}` : undefined, borderRight: side === 1 ? `4px solid ${color}` : undefined, textAlign: side === 0 ? 'left' : 'right' }}>
                            <div style={{ fontSize: '0.75rem', color: '#aaa', marginBottom: 4 }}>{team || '-'} 得点者</div>
                            {lines.length === 0 && <div style={{ fontSize: '0.8rem', color: '#666' }}>なし</div>}
                            {lines.map((line, i) => {
                                const onPage = Math.floor(i / SCORER_ROWS) === scorer.page;
                                return (
                                    <div key={line.key} style={{ fontSize: '0.82rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', opacity: onPage ? 1 : 0.4, borderTop: i > 0 && i % SCORER_ROWS === 0 ? '1px dashed rgba(255,255,255,0.25)' : undefined }}
                                        title={`${line.name} ${line.times}`}>
                                        <b>{line.name}</b> <span style={{ color: '#ffca28' }}>{line.times}</span>
                                    </div>
                                );
                            })}
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

// --------------------------------------------------------
// Match Timer Panel (0:00 - 100:00 & LossSlide 1-9 AT & UpdateLIVE)
// --------------------------------------------------------

function MatchTimerPanel() {
    const timer = useTelop('タイマー');
    const additionalTime = useTelop('アディショナルタイム');
    const [, setAtHiddenBySmallScore] = useSyncedState<boolean>(AT_HIDDEN_BY_SMALL_SCORE_KEY, false);
    const showTimerAtCurrentTime = useShowTimerAtCurrentTime();
    const { syncedStateRef } = useTelopHub();

    const [timerState, setTimerState] = useSyncedState<TimerState>('match_timer_state', {
        isRunning: false,
        lastTick: Date.now(),
        accumulatedMs: 0
    });

    // 前後半の選択ステート (GlobalTimerManagerと完全連動！)
    const [timerPeriod, setTimerPeriod] = useSyncedState<string>('match_timer_period', '前半');
    const resetBigScoreStatus = useResetBigScoreStatus();
    const { record: recordLog } = useMatchLog();

    const [presetVal, setPresetVal] = useState("0");
    // プリセットの後半・延長の開始は Lineups の試合時間（40分 / 45分ハーフ）に合わせる
    const [periodLen] = usePeriodMinutes();
    const [displayMs, setDisplayMs] = useState(0);
    const [showAdjustments, setShowAdjustments] = useState(false);

    // Selected Additional Time number (1 to 9)
    const [selectedLossTime, setSelectedLossTime] = useState<string>("3");

    // GUI の時刻表示（100ms ごと。秒の変わり目の遅れを小さくして CG と揃える）
    useEffect(() => {
        const tick = () => setDisplayMs(getTimerMs(timerState));
        tick();
        const interval = setInterval(tick, 100);
        return () => clearInterval(interval);
    }, [timerState]);

    const isRunning = timerState?.isRunning || false;

    // displayMs からリアルタイム時刻文字列（例: 0:00, 45:12, 100:00）を生成
    const totalSec = Math.floor(displayMs / 1000);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    const liveTimeString = `${m}:${s < 10 ? '0' : ''}${s}`;

    // 前後半セレクト変更時（ON AIR 中なら前後半の画像だけ即時 UPDATE。時計には触れない）
    const handlePeriodChange = (newPeriod: string) => {
        setTimerPeriod(newPeriod);
        // 大得点のステータスは「表示なし」に戻す
        resetBigScoreStatus();
        // 当日操作ログに「後半開始」などを記録（同じ前後半の開始は1回だけ）
        recordLog({ type: 'period', event: `${newPeriod}開始`, period: newPeriod });
        if (timer.isVisible) {
            timer.update(buildTimerPeriodPayload(newPeriod));
        }
    };

    // 時計の操作は「今この瞬間の経過時間」から次の状態を作り、版(rev)を上げて保存する。
    // テロップへの送信は GlobalTimerManager がまとめて行う（版が新しいときだけテロップが合わせ直す）
    const latestTimerState = (): TimerState => (syncedStateRef.current?.match_timer_state as TimerState) || timerState;

    // タイマースタート／ストップ（CG表示は「タイマーON」ボタンで行う）
    const toggleTimer = () => {
        const prev = latestTimerState();
        const now = Date.now();
        setTimerState(prev?.isRunning
            ? nextTimerState(prev, { isRunning: false, accumulatedMs: getTimerMs(prev), lastTick: now })
            : nextTimerState(prev, { isRunning: true, lastTick: now }));
    };

    // 微調整（±1秒 / ±1分）: 進行中でも今の経過時間に足し引きするので、秒の刻み（端数）はそのまま保つ
    const adjustTime = (ms: number) => {
        const prev = latestTimerState();
        setTimerState(nextTimerState(prev, { accumulatedMs: Math.max(0, getTimerMs(prev) + ms), lastTick: Date.now() }));
    };

    const applyPreset = () => {
        const presetMs = parseInt(presetVal, 10);
        setTimerState(nextTimerState(latestTimerState(), { isRunning: false, lastTick: Date.now(), accumulatedMs: presetMs }));
    };

    // Update: 今の GUI の時刻で CG の時計を合わせ直す（値は変えずに版だけ上げる）
    const resyncTimer = () => {
        const prev = latestTimerState();
        setTimerState(nextTimerState(prev, { accumulatedMs: getTimerMs(prev), lastTick: Date.now() }));
    };

    // アディショナルタイム送出 (LossSlide_1～9.png を切り替えて送出)
    // AT を手動で HIDE したら、小得点 TAKE での AT 再送出はしない
    const handleHideAdditionalTime = () => {
        additionalTime.hide();
        setAtHiddenBySmallScore(false);
    };

    // 音声キーワード: タイマー・アディショナルタイムの TAKE
    useVoiceActions(['cg.timer', 'cg.additional_time'], id =>
        id === 'cg.timer' ? showTimerAtCurrentTime : id === 'cg.additional_time' ? () => handleSendAdditionalTime() : undefined);

    const handleSendAdditionalTime = (numStr?: string) => {
        setAtHiddenBySmallScore(false);
        const targetNum = numStr || selectedLossTime || "3";
        const payload = {
            'アディショナルタイム': targetNum,
            'lossTime': targetNum,
            'アディショナル表示': `img/LossSlide_${targetNum}.png`
        };
        additionalTime.setData(payload);
        // AT が送出中なら UPDATE（一瞬消えないように）
        takeOrUpdate(additionalTime, payload);
    };

    return (
        <div className="glass-panel" style={{ padding: '16px' }}>
            {/* 1 行目: 項目名 */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                <h3 style={{ margin: 0, fontSize: '1.1rem' }}>Match Timer (タイマー & AT)</h3>
                {timer.isVisible && <span className="status-badge status-connected" style={{ padding: '2px 6px', fontSize: '0.65rem' }}>ON AIR</span>}
            </div>

            {/* 2 行目: START / UPDATE / タイマー ON・OFF */}
            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                <button className={`btn ${isRunning ? 'btn-danger' : 'btn-success'}`} onClick={toggleTimer} style={{ flex: 1, padding: '4px 8px', fontSize: '0.8rem', fontWeight: 'bold' }}>
                    {isRunning ? '⏹️ STOP' : '▶️ START'}
                </button>
                <button className="btn btn-primary" onClick={resyncTimer} title="今の GUI の時刻で CG の時計を合わせ直します" style={{ flex: 1, padding: '4px 8px', fontSize: '0.8rem' }}>
                    Update
                </button>
                {!timer.isVisible ? (
                    <button className="btn btn-success" style={{ flex: 1, padding: '4px 8px', fontSize: '0.8rem', fontWeight: 'bold' }} onClick={showTimerAtCurrentTime}>
                        ⏱️ タイマーON
                    </button>
                ) : (
                    <button className="btn btn-secondary" style={{ flex: 1, padding: '4px 8px', fontSize: '0.8rem' }} onClick={timer.hide}>
                        ⏱️ タイマーOFF
                    </button>
                )}
            </div>

            {/* 3 行目: 前後半・タイマー表示（以前の半分の幅・余白少なめ）と、空いた右側にプリセット・微調整 */}
            <div style={{ display: 'flex', gap: 6, marginBottom: 8, alignItems: 'stretch' }}>
                <select 
                    className="form-select" 
                    value={timerPeriod || '前半'} 
                    onChange={e => handlePeriodChange(e.target.value)} 
                    style={{ flex: 1, minWidth: 0, padding: '2px 4px', fontSize: '0.8rem' }}
                >
                    <option value="前半">前半 (1st)</option>
                    <option value="後半">後半 (2nd)</option>
                    <option value="延長前半">延前 (Ex1)</option>
                    <option value="延長後半">延後 (Ex2)</option>
                </select>
                <input 
                    type="text" 
                    className="form-input" 
                    value={liveTimeString} 
                    readOnly 
                    style={{ flex: 1, minWidth: 0, fontSize: '1.2rem', textAlign: 'center', fontWeight: 'bold', fontFamily: 'monospace', padding: '0 2px', color: '#ffca28' }} 
                />
                <button
                    className={`btn ${showAdjustments ? 'btn-primary' : 'btn-secondary'}`}
                    style={{ flex: 1, minWidth: 0, padding: '2px 4px', fontSize: '0.7rem', lineHeight: 1.2, whiteSpace: 'normal' }}
                    onClick={() => setShowAdjustments(!showAdjustments)}
                >
                    プリセット<br />微調整 {showAdjustments ? '▲' : '▼'}
                </button>
            </div>

            {showAdjustments && (
                <div style={{ background: 'rgba(255, 193, 7, 0.1)', padding: 8, borderRadius: 6, marginBottom: 10, border: '1px solid rgba(255, 193, 7, 0.3)' }}>
                    <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                        <select className="form-select" value={presetVal} onChange={e => setPresetVal(e.target.value)} style={{ flex: 1, padding: '2px 4px', fontSize: '0.8rem' }}>
                            <option value="0">0:00 (キックオフ)</option>
                            <option value={String(periodLen.half * 60000)}>{periodLen.half}:00 (後半スタート)</option>
                            <option value={String(periodLen.half * 2 * 60000)}>{periodLen.half * 2}:00 (延長前半スタート)</option>
                            <option value={String((periodLen.half * 2 + periodLen.extra) * 60000)}>{periodLen.half * 2 + periodLen.extra}:00 (延長後半スタート)</option>
                            <option value="6000000">100:00 (3桁テスト)</option>
                        </select>
                        <button className="btn btn-warning" onClick={applyPreset} style={{ padding: '2px 8px', fontSize: '0.8rem' }}>Set</button>
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                        <button className="btn btn-secondary" style={{ flex: 1, padding: '1px', fontSize: '0.75rem' }} onClick={() => adjustTime(-60000)}>-1m</button>
                        <button className="btn btn-secondary" style={{ flex: 1, padding: '1px', fontSize: '0.75rem' }} onClick={() => adjustTime(-1000)}>-1s</button>
                        <button className="btn btn-secondary" style={{ flex: 1, padding: '1px', fontSize: '0.75rem' }} onClick={() => adjustTime(1000)}>+1s</button>
                        <button className="btn btn-secondary" style={{ flex: 1, padding: '1px', fontSize: '0.75rem' }} onClick={() => adjustTime(60000)}>+1m</button>
                    </div>
                </div>
            )}

            <div style={{ height: 1, background: 'var(--border-color)', margin: '10px 0' }}></div>
            
            {/* アディショナルタイム送出 (LossSlide_1～9.png) */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: '#f44336', whiteSpace: 'nowrap' }}>
                    ⏱️ AT
                </span>
                <select
                    className="form-select"
                    value={selectedLossTime}
                    onChange={e => setSelectedLossTime(e.target.value)}
                    style={{ width: 'auto', minWidth: 64, padding: '4px 6px', fontSize: '0.85rem', fontWeight: 'bold' }}
                >
                    {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(n => (
                        <option key={n} value={n}>+{n}分</option>
                    ))}
                </select>
                <button
                    className="btn btn-danger"
                    style={{ padding: '2px 8px', fontSize: '0.75rem', fontWeight: 'bold', whiteSpace: 'nowrap' }}
                    onClick={() => handleSendAdditionalTime()}
                >
                    TAKE AT
                </button>
                <button
                    className="btn btn-secondary"
                    style={{ padding: '4px 10px', fontSize: '0.85rem' }}
                    onClick={handleHideAdditionalTime}
                >
                    HIDE
                </button>
                {additionalTime.isVisible && <span className="status-badge status-connected" style={{ padding: '1px 4px', fontSize: '0.6rem' }}>ON AIR</span>}
            </div>

            <div style={{ height: 1, background: 'var(--border-color)', margin: '10px 0' }}></div>

            {/* 対戦カード（某対某）。タイトル・試合時間は Lineups で入力 */}
            <MatchupCardButtons />

        </div>
    );
}

// --------------------------------------------------------
// 対戦カード（某対某）送出ボタン: 文字版 / 画像版（タイトルが画像）
// --------------------------------------------------------

function MatchupCardButtons() {
    const textTelop = useTelop(MATCHUP_TEXT_TELOP);
    const imageTelop = useTelop(MATCHUP_IMAGE_TELOP);
    const clearForTake = useClearForTake();
    const { card, text, image } = useMatchupPayload();

    const take = (telop: ReturnType<typeof useTelop>, name: string, payload: Record<string, string>) => {
        telop.setData(payload);
        // 送出中なら UPDATE。出ていなければ他の CG（もう一方の対戦カードも）を消してから出す（小得点・タイマー・ATは残す）
        takeOrUpdate(telop, payload, () => clearForTake(name));
    };
    const takeImage = () => {
        if (!card.titleImage && !confirm('タイトル画像が未設定です（Lineups の対戦カードで画像を選べます）。\nタイトルなしで送出しますか？')) return;
        take(imageTelop, MATCHUP_IMAGE_TELOP, image);
    };
    const hide = () => {
        textTelop.hide();
        imageTelop.hide();
    };
    // 音声キーワード: 対戦カード（文字版・画像版）
    useVoiceActions(['cg.matchup_text', 'cg.matchup_image'], id =>
        id === 'cg.matchup_text' ? () => take(textTelop, MATCHUP_TEXT_TELOP, text) : id === 'cg.matchup_image' ? takeImage : undefined);
    const onAir = textTelop.isVisible || imageTelop.isVisible;

    // 文字は従来の 1.75 倍（0.85→1.49 / 0.72→1.26 / 0.78→1.37rem）。ボタンは 2 行
    const btnLabel = (kind: string) => (
        <>
            <span style={{ display: 'block', fontSize: '1.37rem', lineHeight: 1.15 }}>{kind}TAKE</span>
            <span style={{ display: 'block', fontSize: '1.05rem', lineHeight: 1.15 }}>（対戦カード）</span>
        </>
    );
    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 2 }}>
                <span style={{ fontSize: '1.49rem', fontWeight: 'bold', color: '#ffd400', whiteSpace: 'nowrap' }}>🆚 対戦カード</span>
                {onAir && <span className="status-badge status-connected" style={{ padding: '2px 8px', fontSize: '0.9rem', marginLeft: 'auto' }}>ON AIR</span>}
            </div>
            <div style={{ fontSize: '1.26rem', fontWeight: 'bold', color: '#ddd', marginBottom: 8, lineHeight: 1.3, overflowWrap: 'anywhere' }}
                title={`${text['左チーム名']} 対 ${text['右チーム名']} / ${text['試合時間']}${card.title ? ` / ${card.title}` : ''}`}>
                {text['左チーム名'] || '-'} 対 {text['右チーム名'] || '-'}・{text['試合時間']}
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
                <button className="btn btn-success" style={{ flex: 1, minWidth: 0, padding: '8px 4px', fontWeight: 'bold', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', whiteSpace: 'nowrap' }}
                    onClick={() => take(textTelop, MATCHUP_TEXT_TELOP, text)} title={card.title ? `タイトル: ${card.title}` : 'タイトルなし（Lineups で入力できます）'}>
                    {btnLabel('文字')}
                </button>
                <button className="btn btn-success" style={{ flex: 1, minWidth: 0, padding: '8px 4px', fontWeight: 'bold', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', whiteSpace: 'nowrap' }}
                    onClick={takeImage} title={card.titleImage ? 'タイトル画像で送出' : 'タイトル画像が未設定です'}>
                    {btnLabel('画像')}
                </button>
                <button className="btn btn-secondary" style={{ padding: '8px 10px', fontSize: '1.2rem', flexShrink: 0 }} onClick={hide}>
                    HIDE
                </button>
            </div>
        </div>
    );
}
