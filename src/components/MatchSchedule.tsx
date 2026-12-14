import React, { useEffect, useMemo, useState } from 'react';
import { useSyncedState } from '@sdk/TelopHubSDK';

/**
 * 試合の組み合わせリスト（Lineups の「当日OAチーム設定」）。
 * 試合日を指定して組み合わせを登録しておき、試合日を選ぶ → その日の試合リストから 1 試合を選ぶと、
 * OA 左右チーム（oa_left_team / oa_right_team）がその組み合わせになる。
 * リストは全端末で共有（JSON 文字列で保存: SDK の状態マージは配列の削除を反映しないため）。
 */
export type ScheduledMatch = { id: string, date: string, left: string, right: string, note?: string };

const MATCH_SCHEDULE_KEY = 'match_schedule_json';

const parseSchedule = (json: string | null | undefined): ScheduledMatch[] => {
    if (typeof json !== 'string') return [];
    try {
        const v = JSON.parse(json);
        return Array.isArray(v) ? v.filter(m => m && typeof m.date === 'string' && typeof m.left === 'string' && typeof m.right === 'string') : [];
    } catch {
        return [];
    }
};

/** 今日の日付（YYYY-MM-DD・端末の時刻） */
const today = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
const dateLabel = (date: string) => {
    const d = new Date(`${date}T00:00:00`);
    if (isNaN(d.getTime())) return date;
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}（${WEEKDAYS[d.getDay()]}）`;
};

export default function MatchSchedule({ schools, oaLeftTeam, oaRightTeam, onSelect }: {
    schools: string[],
    oaLeftTeam: string,
    oaRightTeam: string,
    onSelect: (left: string, right: string) => void
}) {
    const [json, setJson] = useSyncedState<string | null>(MATCH_SCHEDULE_KEY, null);
    const matches = useMemo(() => parseSchedule(json), [json]);
    const update = (fn: (prev: ScheduledMatch[]) => ScheduledMatch[]) => setJson(prev => JSON.stringify(fn(parseSchedule(prev))));

    // 登録フォーム
    const [newDate, setNewDate] = useState(today());
    const [newLeft, setNewLeft] = useState('');
    const [newRight, setNewRight] = useState('');
    const [newNote, setNewNote] = useState('');

    // 試合日（登録済みの日付から選ぶ。端末ごと）
    const dates = useMemo(() => Array.from(new Set(matches.map(m => m.date))).sort(), [matches]);
    const [selectedDate, setSelectedDate] = useState('');
    // 選んだ日がなくなったとき・最初: 今日があれば今日、なければ今日以降でいちばん近い日、なければ最後の日
    useEffect(() => {
        if (selectedDate && dates.includes(selectedDate)) return;
        const t = today();
        setSelectedDate(dates.includes(t) ? t : (dates.find(d => d > t) || dates[dates.length - 1] || ''));
    }, [dates, selectedDate]);
    const dayMatches = matches.filter(m => m.date === selectedDate);

    const canAdd = !!newDate && !!newLeft && !!newRight && newLeft !== newRight;
    const add = () => {
        if (!canAdd) return;
        const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const note = newNote.trim();
        update(prev => [...prev, { id, date: newDate, left: newLeft, right: newRight, ...(note ? { note } : {}) }]);
        setSelectedDate(newDate);
        setNewLeft('');
        setNewRight('');
        setNewNote('');
    };
    const remove = (m: ScheduledMatch) => {
        if (!window.confirm(`${dateLabel(m.date)} ${m.left} vs ${m.right} を試合リストから削除しますか？`)) return;
        update(prev => prev.filter(x => x.id !== m.id));
    };
    const move = (m: ScheduledMatch, dir: -1 | 1) => update(prev => {
        // 同じ日の中で前後の試合と入れ替える
        const list = [...prev];
        const sameDay = list.filter(x => x.date === m.date);
        const other = sameDay[sameDay.findIndex(x => x.id === m.id) + dir];
        if (!other) return list;
        const a = list.findIndex(x => x.id === m.id);
        const b = list.findIndex(x => x.id === other.id);
        [list[a], list[b]] = [list[b], list[a]];
        return list;
    });

    const schoolSelect = (value: string, set: (v: string) => void, color: string, placeholder: string) => (
        <select className="form-select" style={{ flex: '1 1 140px', padding: '4px 6px', borderColor: color }} value={value} onChange={e => set(e.target.value)}>
            <option value="">{placeholder}</option>
            {schools.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
    );

    return (
        <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid rgba(255,202,40,0.25)' }}>
            <div style={{ fontWeight: 'bold', color: '#ffca28', marginBottom: 8 }}>📅 試合リスト（組み合わせを登録して選ぶ）</div>

            {/* 1. 試合日を指定して組み合わせを登録 */}
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
                <input type="date" className="form-input" style={{ width: 'auto', padding: '4px 6px' }} value={newDate} onChange={e => setNewDate(e.target.value)} title="試合日" />
                {schoolSelect(newLeft, setNewLeft, '#198754', '-- 左チーム --')}
                <span style={{ color: '#888', fontWeight: 'bold' }}>VS</span>
                {schoolSelect(newRight, setNewRight, '#0dcaf0', '-- 右チーム --')}
                <input className="form-input" style={{ flex: '1 1 140px', padding: '4px 8px' }} placeholder="メモ（任意: 第1試合 10:00 など）"
                    value={newNote} onChange={e => setNewNote(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') add(); }} />
                <button className="btn btn-success" style={{ padding: '4px 14px', fontWeight: 'bold' }} onClick={add} disabled={!canAdd}
                    title={canAdd ? '試合リストに登録' : newLeft && newLeft === newRight ? '左右に同じチームは登録できません' : '試合日と左右のチームを選んでください'}>
                    ＋ 試合を登録
                </button>
            </div>

            {/* 2. 試合日を選ぶ → 3. その日の試合リストから 1 試合を選ぶ */}
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                <span style={{ fontSize: '0.85rem', color: '#aaa' }}>試合日</span>
                <select className="form-select" style={{ width: 'auto', padding: '4px 6px', fontWeight: 'bold' }} value={selectedDate} onChange={e => setSelectedDate(e.target.value)} disabled={dates.length === 0}>
                    {dates.length === 0 && <option value="">登録された試合がありません</option>}
                    {dates.map(d => <option key={d} value={d}>{dateLabel(d)}{d === today() ? ' 今日' : ''}（{matches.filter(m => m.date === d).length}試合）</option>)}
                </select>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {dayMatches.map((m, i) => {
                    const active = m.left === oaLeftTeam && m.right === oaRightTeam;
                    return (
                        <div key={m.id} style={{
                            display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderRadius: 6,
                            background: active ? 'rgba(255,202,40,0.18)' : 'rgba(255,255,255,0.06)', border: `1px solid ${active ? '#ffca28' : 'transparent'}`
                        }}>
                            <span style={{ color: '#aaa', fontSize: '0.8rem', width: 26 }}>#{i + 1}</span>
                            <span style={{ fontWeight: 'bold', flex: 1, minWidth: 0 }}>
                                <span style={{ color: '#4caf50' }}>{m.left}</span>
                                <span style={{ color: '#888', margin: '0 8px' }}>vs</span>
                                <span style={{ color: '#0dcaf0' }}>{m.right}</span>
                                {m.note && <span style={{ color: '#aaa', fontSize: '0.8rem', fontWeight: 'normal', marginLeft: 10 }}>{m.note}</span>}
                            </span>
                            {active ? (
                                <span style={{ color: '#ffca28', fontSize: '0.8rem', fontWeight: 'bold', padding: '0 8px' }}>● 選択中</span>
                            ) : (
                                <button className="btn btn-primary" style={{ padding: '3px 12px', fontSize: '0.8rem', fontWeight: 'bold' }} onClick={() => onSelect(m.left, m.right)}
                                    title="この組み合わせを OA 左右チームにする">
                                    この試合を選択
                                </button>
                            )}
                            <button className="btn btn-secondary" style={{ padding: '2px 6px', fontSize: '0.7rem' }} onClick={() => move(m, -1)} disabled={i === 0} title="上へ">▲</button>
                            <button className="btn btn-secondary" style={{ padding: '2px 6px', fontSize: '0.7rem' }} onClick={() => move(m, 1)} disabled={i === dayMatches.length - 1} title="下へ">▼</button>
                            <button className="btn btn-secondary" style={{ padding: '2px 8px', fontSize: '0.7rem', borderColor: 'var(--accent-danger)' }} onClick={() => remove(m)} title="試合リストから削除">削除</button>
                        </div>
                    );
                })}
                {dates.length > 0 && dayMatches.length === 0 && <div style={{ color: '#888', fontSize: '0.85rem' }}>この日の試合はありません</div>}
            </div>
        </div>
    );
}
