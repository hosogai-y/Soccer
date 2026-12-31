import React, { useEffect, useState } from 'react';
import { useSyncedState } from '@sdk/TelopHubSDK';
import { useTelop } from '../utils/telop';
import { Player } from './PlayerRegistry';
import { TeamConfig, DEFAULT_TEAM_CONFIGS, FORMATION_OPTIONS } from './TeamSettings';
import FormationBoard, { BoardPlate } from './FormationBoard';
import MatchLog, { useMatchReset, resetSummary } from './MatchLog';
import {
    FORMATION_SLOTS, SUB_SLOT_COUNT, TEAM_LINEUPS_KEY, LINEUP_RESET_AT_KEY, TeamLineup, CLEARED_SUBBED_OUT,
    emptyLineup, migrateStarters, buildFormationPayload
} from '../utils/lineup';
import { Point, defaultPositions, resolvePositions, roleMap } from '../utils/formationLayout';
import { useCgQueue, useCgQueueOnAir } from '../utils/cgQueue';
import MatchupCardSettings from './MatchupCardSettings';
import MatchLengthSettings from './MatchLengthSettings';
import MatchSchedule from './MatchSchedule';
import { teamColorSet } from '../utils/teamColor';

// Mirror map for horizontally flipping left formation onto right formation
const MIRROR_SLOT_MAP: Record<string, string> = {
    'GK': 'GK',
    'DF1': 'DF4',
    'DF2': 'DF3',
    'DF3': 'DF2',
    'DF4': 'DF1',
    'MF1': 'MF5',
    'MF2': 'MF4',
    'MF3': 'MF3',
    'MF4': 'MF2',
    'MF5': 'MF1',
    'FW': 'FW'
};

type AssignTarget = { kind: 'starter'; slotId: string } | { kind: 'sub'; index: number };

// 控え⇔スタメンの移動で、移動先を選んでいる選手
type MovingPlayer = { from: AssignTarget['kind']; playerId: string };

// useSyncedState の既定値。描画のたびに新しい {} を渡すと、これを見ている useEffect が毎回動いて
// 画面が描画され続け、選手の選択が元に戻されてしまうので、同じオブジェクトを使い回す
const NO_LEGACY_LINEUP: Record<string, string> = {};

const BLANK_STARTERS: Record<string, string> = Object.fromEntries(FORMATION_SLOTS.map(slot => [slot.id, '']));

const normalizeLineup = (l?: TeamLineup | null): TeamLineup => ({
    // 共有ステートはオブジェクトを深くマージするので、空の枠も '' で持つ（キーが無いと、登録しても前の選手が残る）
    starters: { ...BLANK_STARTERS, ...(l?.starters || {}) },
    subs: Array.from({ length: SUB_SLOT_COUNT }, (_, i) => l?.subs?.[i] || ''),
    ...(l?.formation ? { formation: { system: l.formation.system, positions: { ...l.formation.positions } } } : {}),
    // 交代反映で下がった選手は、Lineups で登録し直しても交代済みのまま
    ...(l?.subbedOut?.length ? { subbedOut: [...l.subbedOut] } : {})
});

export default function LineupEditor() {
    const [players] = useSyncedState<Player[]>('roster', []);
    const [schools] = useSyncedState<string[]>('school_list', ['札幌創成', '札幌大谷', '帯広北', '北海']);
    const [oaLeftTeam, setOaLeftTeam] = useSyncedState<string>('oa_left_team', '札幌創成');
    const [oaRightTeam, setOaRightTeam] = useSyncedState<string>('oa_right_team', '帯広北');
    const [teamConfigs] = useSyncedState<TeamConfig[]>('team_configs', DEFAULT_TEAM_CONFIGS);
    const [teamMode, setTeamMode] = useState<'left' | 'right'>('left');
    // 登録/更新時に ON AIR 中なら配置をそのまま CG へ反映する（CGOperation の TAKE と同じペイロード）
    const formationLeftTelop = useTelop('フォーメーション左');
    const formationRightTelop = useTelop('フォーメーション右');

    // 登録済みメンバー（学校名ごと）。CGOperation の Starters / Subs とフォーメーション・控え選手CGはこれを使う
    const [teamLineups, setTeamLineups] = useSyncedState<Record<string, TeamLineup>>(TEAM_LINEUPS_KEY, {});
    // 旧形式のスタメン配置（未登録の学校の初期値として読み込むだけ）
    const [legacyLeftLineup] = useSyncedState<Record<string, string>>('left_lineup', NO_LEGACY_LINEUP);
    const [legacyRightLineup] = useSyncedState<Record<string, string>>('right_lineup', NO_LEGACY_LINEUP);

    const teams = teamConfigs && teamConfigs.length > 0 ? teamConfigs : DEFAULT_TEAM_CONFIGS;
    const currentTargetTeam = teamMode === 'left' ? oaLeftTeam : oaRightTeam;
    const currentTeamConfig = teams.find(t => t.name === currentTargetTeam);
    const formationSchoolName = currentTeamConfig?.formationTelopName || currentTargetTeam;

    const activeSchools = Array.from(new Set([...(schools || ['札幌創成', '札幌大谷', '帯広北', '北海'])]));

    const targetSchool = teamMode === 'left' ? oaLeftTeam : oaRightTeam;
    const registered = teamLineups?.[targetSchool];
    const availablePlayers = (players || []).filter(p => {
        const school = p.schoolName || (p.teamId === 'right' ? oaRightTeam : oaLeftTeam);
        return school === targetSchool;
    }).sort((a, b) => (parseInt(a.number) || 0) - (parseInt(b.number) || 0));

    // 編集中のメンバー（「メンバー登録/更新」を押すまで CGOperation には反映しない）
    const [draft, setDraft] = useState<TeamLineup>(emptyLineup());
    const [draftSchool, setDraftSchool] = useState<string>('');
    const [isDirty, setIsDirty] = useState(false);
    const [movingState, setMoving] = useState<MovingPlayer | null>(null);
    // 移動中の選手が元の側にいなくなったら（チーム切り替え・他端末での更新など）移動をやめたものとして扱う
    const moving = movingState && (movingState.from === 'starter' ? Object.values(draft.starters) : draft.subs).includes(movingState.playerId)
        ? movingState : null;

    // 対象校が変わったら、または未編集なら登録内容を読み込み直す
    useEffect(() => {
        if (isDirty && draftSchool === targetSchool) return;
        const legacy = teamMode === 'left' ? legacyLeftLineup : legacyRightLineup;
        setDraft(registered ? normalizeLineup(registered) : (targetSchool ? { ...emptyLineup(), starters: migrateStarters(legacy) } : emptyLineup()));
        setDraftSchool(targetSchool);
        setIsDirty(false);
    }, [targetSchool, registered, isDirty, draftSchool, teamMode, legacyLeftLineup, legacyRightLineup]);

    const switchTeam = (mode: 'left' | 'right') => {
        if (mode === teamMode) return;
        if (isDirty && !window.confirm('未登録の変更があります。破棄して切り替えますか？')) return;
        setIsDirty(false);
        setTeamMode(mode);
    };

    // 同じ選手は1か所にだけ置く。別の枠（スタメン・控えのどちらでも）にいた選手を選んだら、
    // その枠には今この枠にいる選手を入れる（入れ替え。この枠が空なら元の枠は空になる）
    const handleAssign = (target: AssignTarget, playerId: string) => {
        setDraft(prev => {
            const starters = { ...prev.starters };
            const subs = [...prev.subs];
            const current = target.kind === 'starter' ? (starters[target.slotId] || '') : (subs[target.index] || '');
            if (playerId && playerId !== current) {
                Object.keys(starters).forEach(k => {
                    if (starters[k] !== playerId) return;
                    if (current) starters[k] = current;
                    else delete starters[k];
                });
                subs.forEach((id, i) => { if (id === playerId) subs[i] = current; });
            }
            if (target.kind === 'starter') {
                if (playerId) starters[target.slotId] = playerId;
                else delete starters[target.slotId];
            } else {
                subs[target.index] = playerId;
            }
            return { ...prev, starters, subs };
        });
        setIsDirty(true);
        setMoving(null);
    };

    // 陣形フォーメーション（未設定ならチーム設定の基本フォーメーションの標準配置）
    const fallbackSystem = currentTeamConfig?.formationSystem || '4-4-2';
    const formationSystem = draft.formation?.system || fallbackSystem;
    const formationPositions = resolvePositions(draft.formation, fallbackSystem);
    const roles = roleMap(formationSystem);
    const slotLabel = (slot: typeof FORMATION_SLOTS[number]) => `${slot.ps} ${roles[slot.ps] || ''}`;

    const setFormation = (system: string, positions: Record<string, Point>) => {
        setDraft(prev => ({ ...prev, formation: { system, positions } }));
        setIsDirty(true);
    };
    const handleSystemChange = (system: string) => setFormation(system, defaultPositions(system));
    const handlePositionsChange = (positions: Record<string, Point>) => setFormation(formationSystem, positions);
    const handleResetPositions = () => setFormation(formationSystem, defaultPositions(formationSystem));

    // メンバー登録/更新: CGOperation の Starters / Subs とCG送出データに反映。
    // フォーメーションCGが ON AIR 中なら、選手名と陣形の座標をその場で UPDATE する
    const handleRegister = () => {
        if (!targetSchool) {
            alert(`OA${teamMode === 'left' ? '左' : '右'}チームが未選択です。当日OAチーム設定でチームを選んでください。`);
            return;
        }
        const saved: TeamLineup = { ...normalizeLineup(draft), updatedAt: Date.now() };
        setTeamLineups(prev => ({ ...(prev || {}), [targetSchool]: saved }));
        setIsDirty(false);

        const telop = teamMode === 'left' ? formationLeftTelop : formationRightTelop;
        if (telop.isVisible) {
            // TeamSettings のチームカラー一式（未設定時は画面の左右カラー）
            const payload = buildFormationPayload(saved, players || [], formationSchoolName, teamMode, fallbackSystem, teamColorSet(currentTeamConfig, teamMode));
            telop.setData(payload);
            telop.update(payload);
        }
    };

    // Lineups を初期状態にする: 左右チームを未選択、当日操作ログ・得点・タイマー・前後半を初期化し、
    // 全学校のスタメン・控えを空（Select Player）にする。陣形の配置はそのまま
    const { resetMatch, logCount } = useMatchReset();
    const [, setLineupResetAt] = useSyncedState<number>(LINEUP_RESET_AT_KEY, 0);
    // CG Queue List（待機キュー）と、キューから送出中の記録も空にする
    const [cgQueue, setCgQueue] = useCgQueue();
    const [, setQueueOnAir] = useCgQueueOnAir();
    const handleResetAll = () => {
        const left = oaLeftTeam || '左チーム';
        const right = oaRightTeam || '右チーム';
        if (!window.confirm(
            `Lineups を初期状態にしますか？\n` +
            `・OA左チーム・OA右チームを未選択にします\n` +
            `・全学校のスタメン・控えを空（Select Player）にし、交代済みの印も外します\n` +
            `・CGOperation の 1Shot の選択を外します\n` +
            `・CG Queue List を空にします${cgQueue.length > 0 ? `（${cgQueue.length}件）` : ''}\n` +
            resetSummary(left, right, logCount) + '\n\n' +
            `※登録した選手・陣形の配置・チーム設定は消えません。`
        )) return;
        resetMatch(left, right);
        // 共有ステートはオブジェクトを深くマージするので、空にする枠は '' を明示して上書きする
        setTeamLineups(prev => {
            const next = { ...(prev || {}) };
            Object.keys(next).forEach(school => {
                next[school] = {
                    ...next[school],
                    starters: BLANK_STARTERS,
                    subs: Array(SUB_SLOT_COUNT).fill(''),
                    subbedOut: CLEARED_SUBBED_OUT,
                    updatedAt: Date.now()
                };
            });
            return next;
        });
        setOaLeftTeam('');
        setOaRightTeam('');
        // CGOperation の 1Shot の選択も外す
        setLineupResetAt(Date.now());
        // CG Queue List を空にする（送出中の CG 自体は消さず、キューの HIDE 対象の記録だけ外す）
        setCgQueue([]);
        setQueueOnAir(null);
        setDraft(emptyLineup());
        setIsDirty(false);
        setTeamMode('left');
    };

    // 試合リストから選んだ組み合わせを OA 左右チームにする（上の OA左/右チームの選択と同じ）
    const selectMatch = (left: string, right: string) => {
        if (isDirty && !window.confirm('スタメン・控えに未登録の変更があります。破棄して試合を切り替えますか？')) return;
        setIsDirty(false);
        setOaLeftTeam(left);
        setOaRightTeam(right);
    };

    const handleResetDraft = () => {
        setDraft(registered ? normalizeLineup(registered) : emptyLineup());
        setIsDirty(false);
        setMoving(null);
    };

    // Mirror Left lineup & formation onto Right team
    const mirrorLeftToRight = () => {
        const leftStarters = teamLineups?.[oaLeftTeam]?.starters || {};
        const rightPlayers = availablePlayers;
        const newStarters: Record<string, string> = {};
        const used = new Set<string>();

        // Assign right team players into mirrored slots based on position matching
        FORMATION_SLOTS.forEach(slot => {
            const mirroredSlotId = MIRROR_SLOT_MAP[slot.id] || slot.id;
            const leftP = players?.find(p => p.id === leftStarters[mirroredSlotId]);
            if (leftP) {
                const matchingRightP = rightPlayers.find(p => p.position === leftP.position && !used.has(p.id));
                if (matchingRightP) {
                    newStarters[slot.id] = matchingRightP.id;
                    used.add(matchingRightP.id);
                }
            }
        });

        // Fallback: fill remaining unassigned right slots with available right team players
        FORMATION_SLOTS.forEach(slot => {
            if (newStarters[slot.id]) return;
            const next = rightPlayers.find(p => !used.has(p.id));
            if (next) {
                newStarters[slot.id] = next.id;
                used.add(next.id);
            }
        });

        // 陣形も左チームのものを引き継ぐ（座標は左右共通の向きで保存しているので、そのまま右テロップでは反転される）
        const leftFormation = teamLineups?.[oaLeftTeam]?.formation;
        setDraft(prev => ({
            starters: newStarters,
            subs: prev.subs.map(id => (used.has(id) ? '' : id)),
            formation: leftFormation ? { system: leftFormation.system, positions: { ...leftFormation.positions } } : prev.formation
        }));
        setIsDirty(true);
        alert(`左チーム（${oaLeftTeam}）の陣形配置を右チーム（${oaRightTeam}）に反転適用しました。「メンバー登録/更新」で確定してください。`);
    };

    const usedLabel = (playerId: string): string => {
        const slot = FORMATION_SLOTS.find(s => draft.starters[s.id] === playerId);
        if (slot) return ` [${slotLabel(slot)}]`;
        const subIdx = draft.subs.indexOf(playerId);
        return subIdx >= 0 ? ` [控え${subIdx + 1}]` : '';
    };

    const renderPlayerSelect = (value: string, target: AssignTarget) => (
        <select
            className="form-select"
            value={value || ''}
            onChange={e => handleAssign(target, e.target.value)}
        >
            <option value="">-- Select Player --</option>
            {availablePlayers.map(p => (
                <option key={p.id} value={p.id}>
                    #{p.number} - {p.name} ({p.position}){p.id === value ? '' : usedLabel(p.id)}{p.id !== value && value && usedLabel(p.id) ? ' ⇄ 入れ替え' : ''}
                </option>
            ))}
        </select>
    );

    // 控え⇔スタメンの移動: 「控えへ」「スタメンへ」を押す → 反対側の枠で移動先を選ぶ。
    // 移動先に選手がいれば入れ替わる（handleAssign と同じ動き）
    const renderMoveButton = (value: string, target: AssignTarget) => {
        if (moving && moving.from !== target.kind) {
            return (
                <button className="btn btn-warning" style={moveButtonStyle} onClick={() => handleAssign(target, moving.playerId)}>
                    {value ? '⇄ 入れ替え' : 'ここへ移動'}
                </button>
            );
        }
        if (!value) return null;
        if (moving?.playerId === value) {
            return <button className="btn btn-warning" style={moveButtonStyle} onClick={() => setMoving(null)}>移動をやめる</button>;
        }
        return (
            <button className="btn btn-secondary" style={moveButtonStyle} onClick={() => setMoving({ from: target.kind, playerId: value })}
                title={`押したあと、${target.kind === 'starter' ? '控え' : 'スタメン'}側の枠で移動先を選びます（選手がいる枠なら入れ替え）`}>
                {target.kind === 'starter' ? '控えへ' : 'スタメンへ'}
            </button>
        );
    };
    const movingPlayer = moving ? players?.find(p => p.id === moving.playerId) : undefined;

    const teamColor = teamMode === 'left' ? '#198754' : '#0dcaf0';
    const starterCount = FORMATION_SLOTS.filter(s => draft.starters[s.id]).length;
    const subCount = draft.subs.filter(Boolean).length;
    const registeredAt = registered?.updatedAt ? new Date(registered.updatedAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : '';

    return (
        <div>
            <h2>Starting Lineups & Formation Layout</h2>

            {/* 当日OAチーム選択設定パネル */}
            <div className="glass-panel" style={{ marginTop: 16, marginBottom: 20, padding: '16px 20px', border: '1px solid rgba(255, 202, 40, 0.4)', background: 'rgba(255, 202, 40, 0.05)' }}>
                <div className="flex-between" style={{ marginBottom: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ fontSize: '1.2rem' }}>⚽</span>
                        <h3 style={{ margin: 0, fontSize: '1.1rem', color: '#ffca28' }}>
                            当日OAチーム設定 (Today's Broadcast Match)
                        </h3>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <span style={{ fontSize: '0.8rem', color: '#aaa' }}>
                            ※ここでの選択がPlayerRegistry・CGOperation（選手一覧・スコア名・テロップ）に反映されます
                        </span>
                        <button className="btn btn-danger" style={{ padding: '4px 10px', fontSize: '0.8rem', whiteSpace: 'nowrap' }} onClick={handleResetAll}
                            title="左右チームを未選択にし、当日操作ログ・得点・タイマーと全学校のスタメン・控えを初期状態に戻します">
                            🔄 Lineups を初期状態にする
                        </button>
                    </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
                    <div style={{ flex: 1, minWidth: '200px' }}>
                        <label className="form-label" style={{ color: '#198754', fontWeight: 'bold' }}>
                            ⬅️ OA左チーム (HOME)
                        </label>
                        <select
                            className="form-select"
                            style={{ fontWeight: 'bold', borderColor: '#198754' }}
                            value={oaLeftTeam}
                            onChange={e => setOaLeftTeam(e.target.value)}
                        >
                            <option value="">-- 未選択 --</option>
                            {activeSchools.map(sch => (
                                <option key={sch} value={sch}>{sch}</option>
                            ))}
                        </select>
                    </div>

                    <div style={{ fontSize: '1.5rem', fontWeight: 'bold', color: '#888', marginTop: 18 }}>
                        VS
                    </div>

                    <div style={{ flex: 1, minWidth: '200px' }}>
                        <label className="form-label" style={{ color: '#0dcaf0', fontWeight: 'bold' }}>
                            ➡️ OA右チーム (AWAY)
                        </label>
                        <select
                            className="form-select"
                            style={{ fontWeight: 'bold', borderColor: '#0dcaf0' }}
                            value={oaRightTeam}
                            onChange={e => setOaRightTeam(e.target.value)}
                        >
                            <option value="">-- 未選択 --</option>
                            {activeSchools.map(sch => (
                                <option key={sch} value={sch}>{sch}</option>
                            ))}
                        </select>
                    </div>
                </div>

                {/* 試合リスト: 試合日を選んで、その日の組み合わせから OA 左右チームを選ぶ */}
                <MatchSchedule schools={activeSchools} oaLeftTeam={oaLeftTeam} oaRightTeam={oaRightTeam} onSelect={selectMatch} />
            </div>

            {/* 対戦カード（某対某）のタイトル・試合時間 */}
            <MatchupCardSettings />

            {/* 試合時間（前後半・延長の長さと得点時間の表記） */}
            <MatchLengthSettings />

            <MatchLog oaLeftTeam={oaLeftTeam} oaRightTeam={oaRightTeam} />

            <div className="flex-between" style={{ marginBottom: 16, flexWrap: 'wrap', gap: 12 }}>
                <div style={{ display: 'flex', gap: 8 }}>
                    <button className={`btn ${teamMode === 'left' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => switchTeam('left')} style={{ padding: '8px 16px', fontWeight: 'bold' }}>
                        ⬅️ 左チーム ({oaLeftTeam})
                    </button>
                    <button className={`btn ${teamMode === 'right' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => switchTeam('right')} style={{ padding: '8px 16px', fontWeight: 'bold' }}>
                        ➡️ 右チーム ({oaRightTeam})
                    </button>
                </div>

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    {teamMode === 'right' && (
                        <button className="btn btn-warning" onClick={mirrorLeftToRight} title="左チームの陣形配置をベースに反転設定します">
                            ⚡ 左ベースで反転適用 (Mirror Left)
                        </button>
                    )}
                    <span style={{ fontSize: '0.8rem', color: isDirty ? '#ff9800' : '#aaa' }}>
                        {isDirty ? '● 未登録の変更あり' : (registered ? `登録済み ${registeredAt}` : '未登録')}
                    </span>
                    {isDirty && (
                        <button className="btn btn-secondary" onClick={handleResetDraft}>
                            変更を破棄
                        </button>
                    )}
                    <button className="btn btn-success" onClick={handleRegister} style={{ fontWeight: 'bold' }}>
                        ✅ {targetSchool} メンバー登録/更新
                    </button>
                </div>
            </div>

            {moving && (
                <div style={{ marginBottom: 12, padding: '8px 14px', borderRadius: 8, border: '1px solid #f59e0b', background: 'rgba(245,158,11,0.15)' }}>
                    <strong>{movingPlayer ? `#${movingPlayer.number} ${movingPlayer.name}` : '選手'}</strong> の移動先を、{moving.from === 'starter' ? '控え選手' : 'スターティングメンバー'}の枠から選んでください
                </div>
            )}

            {/* スタメン（2/3）と控え（1/3）を横並びにし、それぞれ見出しクリックで畳める */}
            <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                <CollapsiblePanel
                    flex="2 1 520px"
                    forceOpen={moving?.from === 'sub'}
                    color={teamColor}
                    title={`${targetSchool} スターティングメンバー (${starterCount}/${FORMATION_SLOTS.length})`}
                    badges={<>
                        <span style={badgeStyle}>
                            送出CG: <strong style={{ color: '#0dcaf0' }}>{teamMode === 'left' ? 'フォーメーション左' : 'フォーメーション右'}</strong>
                        </span>
                        <span style={badgeStyle}>
                            送出表記: <strong style={{ color: '#ffca28' }}>{formationSchoolName}</strong>
                        </span>
                    </>}
                >
                    <div style={{ ...compactGrid, gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' }}>
                        {FORMATION_SLOTS.map(slot => (
                            <div key={slot.id} style={slotCardStyle}>
                                <div className="flex-between" style={slotHeadStyle}>
                                    <span className="form-label" style={{ fontWeight: 'bold', margin: 0 }}>{slotLabel(slot)}</span>
                                    {renderMoveButton(draft.starters[slot.id] || '', { kind: 'starter', slotId: slot.id })}
                                </div>
                                {renderPlayerSelect(draft.starters[slot.id], { kind: 'starter', slotId: slot.id })}
                            </div>
                        ))}
                    </div>
                </CollapsiblePanel>

                <CollapsiblePanel
                    flex="1 1 260px"
                    forceOpen={moving?.from === 'starter'}
                    color={teamColor}
                    title={`${targetSchool} 控え選手 (${subCount}/${SUB_SLOT_COUNT})`}
                    badges={
                        <span style={badgeStyle}>
                            送出CG: <strong style={{ color: '#0dcaf0' }}>サブ下位置左</strong>
                        </span>
                    }
                >
                    <div style={{ ...compactGrid, gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))' }}>
                        {draft.subs.map((playerId, idx) => (
                            <div key={idx} style={slotCardStyle}>
                                <div className="flex-between" style={slotHeadStyle}>
                                    <span className="form-label" style={{ fontWeight: 'bold', margin: 0 }}>控え {idx + 1}</span>
                                    {renderMoveButton(playerId, { kind: 'sub', index: idx })}
                                </div>
                                {renderPlayerSelect(playerId, { kind: 'sub', index: idx })}
                            </div>
                        ))}
                    </div>
                </CollapsiblePanel>
            </div>

            <div className="glass-panel" style={{ marginTop: 16 }}>
                <div className="flex-between" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <span style={{ fontSize: '1.2rem' }}>🧭</span>
                        <h3 style={{ margin: 0, color: teamColor }}>
                            {targetSchool} 陣形フォーメーション ({formationSystem})
                        </h3>
                        <span style={{ fontSize: '0.8rem', background: 'rgba(255,255,255,0.1)', padding: '2px 8px', borderRadius: 4 }}>
                            反映先: <strong style={{ color: '#0dcaf0' }}>{teamMode === 'left' ? 'フォーメーション左' : 'フォーメーション右'}</strong>
                        </span>
                    </div>
                    <span style={{ fontSize: '0.8rem', color: '#aaa' }}>
                        ※配置は「メンバー登録/更新」で保存され、ON AIR 中ならその場で、未送出なら次の TAKE から反映されます
                    </span>
                </div>
                <FormationBoard
                    side={teamMode}
                    system={formationSystem}
                    systemOptions={FORMATION_OPTIONS.includes(formationSystem) ? FORMATION_OPTIONS : [formationSystem, ...FORMATION_OPTIONS]}
                    positions={formationPositions}
                    roles={roles}
                    plates={Object.fromEntries(FORMATION_SLOTS.map(slot => {
                        const p = players?.find(pl => pl.id === draft.starters[slot.id]);
                        return [slot.ps, { number: p?.number, name: p?.name } as BoardPlate];
                    }))}
                    schoolLabel={formationSchoolName}
                    teamColor={currentTeamConfig?.color || teamColor}
                    onSystemChange={handleSystemChange}
                    onPositionsChange={handlePositionsChange}
                    onResetPositions={handleResetPositions}
                />
            </div>
        </div>
    );
}

const badgeStyle: React.CSSProperties = { fontSize: '0.8rem', background: 'rgba(255,255,255,0.1)', padding: '2px 8px', borderRadius: 4 };
const compactGrid: React.CSSProperties = { display: 'grid', gap: 10 };
const slotCardStyle: React.CSSProperties = { background: 'rgba(0,0,0,0.2)', padding: 8, borderRadius: 8, borderLeft: '3px solid rgba(255,255,255,0.1)' };
const slotHeadStyle: React.CSSProperties = { minHeight: 26, marginBottom: 4, gap: 6 };
const moveButtonStyle: React.CSSProperties = { padding: '2px 8px', fontSize: '0.75rem', whiteSpace: 'nowrap' };

// 見出しクリックで開閉するパネル（CGOperation の Subs と同じ ▼/▶ 操作）
function CollapsiblePanel({ flex, color, title, badges, forceOpen, children }: {
    flex: string,
    forceOpen?: boolean, // 畳んでいても開いて見せる（移動先を選ぶ間）
    color: string,
    title: string,
    badges?: React.ReactNode,
    children: React.ReactNode
}) {
    const [openState, setIsOpen] = useState(true);
    const isOpen = openState || !!forceOpen;
    return (
        <div className="glass-panel" style={{ flex, minWidth: 0 }}>
            <div
                style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: isOpen ? 12 : 0, cursor: 'pointer', userSelect: 'none' }}
                onClick={() => setIsOpen(o => !o)}
                title={isOpen ? 'クリックで畳む' : 'クリックで開く'}
            >
                <h3 style={{ margin: 0, color }}>{isOpen ? '▼' : '▶'} {title}</h3>
                {badges}
            </div>
            {isOpen && children}
        </div>
    );
}
