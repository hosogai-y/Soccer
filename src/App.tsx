import React from 'react';
import { HashRouter, Routes, Route, NavLink } from 'react-router-dom';
import { TelopHubProvider, useConnectionStatus } from '@sdk/TelopHubSDK';

import CGOperator from './components/CGOperator';
import PlayerRegistry from './components/PlayerRegistry';
import LineupEditor from './components/LineupEditor';
import TeamSettings from './components/TeamSettings';
import GlobalTimerManager from './components/GlobalTimerManager';
import { ScorerCgSync } from './utils/useScorerCg';
import { MatchupCgSync } from './utils/matchup';
import { TodaysMatchAutoSelect } from './utils/matchSchedule';
import DataManager from './components/DataManager';
import VoiceKeywordSettingsPage from './components/VoiceKeywordSettings';
import PvMonitor, { PvModeToggle, PvModeBanner } from './components/PvMonitor';
import { BigScorePkSync } from './utils/useBigScorePk';
import { BigScoreStatusSync } from './utils/bigScoreStatus';
import hubConfig from '../.telopkit/hub.json';

const PROJECT_NAME = "Telops/soccer";

// 接続する TelopHub。
// 1. ?hub=... があればそれ（TelopHub がダッシュボードを開くときに付ける）
// 2. ビルド版は、このダッシュボードを配信しているハブ（TelopHub の 🎨 ボタンから開いたページのオリジン）
// 3. 開発サーバー（npm run dev）やファイルから開いたときは、前回のハブ → TelopHub が .telopkit/hub.json に書いたハブ
// ハブの URL を固定で書くと、TelopHub の接続先が変わったとき（onrender ⇔ duckdns など）につながらなくなる
const servedFromHub = !import.meta.env.DEV && /^https?:$/.test(window.location.protocol);
const HUB_URL =
    new URLSearchParams(window.location.search).get('hub') ||
    (servedFromHub ? window.location.origin : '') ||
    localStorage.getItem('telop-hub-url') ||
    hubConfig.origin ||
    'https://telophub.duckdns.org';

export default function App() {
    return (
        <TelopHubProvider projectName={PROJECT_NAME} config={{ socketUrl: HUB_URL }}>
            <GlobalTimerManager />
            <ScorerCgSync />
            <MatchupCgSync />
            <TodaysMatchAutoSelect />
            <BigScorePkSync />
            <BigScoreStatusSync />
            <HashRouter>
                <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100vh' }}>
                    <nav className="modern-nav flex-between">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '32px' }}>
                            <div style={{ fontFamily: 'Outfit', fontSize: '1.5rem', fontWeight: 700, color: 'white', letterSpacing: '-0.5px' }}>
                                ⚽ SoccerCast
                            </div>
                            <div style={{ display: 'flex', gap: '8px' }}>
                                <NavLink to="/" className={({isActive}) => isActive ? "nav-link active" : "nav-link"}>CG Operation</NavLink>
                                <NavLink to="/players" className={({isActive}) => isActive ? "nav-link active" : "nav-link"}>Player Registry</NavLink>
                                <NavLink to="/lineup" className={({isActive}) => isActive ? "nav-link active" : "nav-link"}>Lineups</NavLink>
                                <NavLink to="/teams" className={({isActive}) => isActive ? "nav-link active" : "nav-link"}>Team Settings</NavLink>
                                <NavLink to="/data" className={({isActive}) => isActive ? "nav-link active" : "nav-link"}>Data</NavLink>
                                <NavLink to="/voice" className={({isActive}) => isActive ? "nav-link active" : "nav-link"}>Voice Keywords</NavLink>
                            </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                            <PvModeToggle />
                            <ConnectionBadge />
                        </div>
                    </nav>
                    <PvModeBanner />
                    <main style={{ padding: '32px', flex: 1, maxWidth: '1600px', margin: '0 auto', width: '100%' }}>
                        <Routes>
                            <Route path="/" element={<CGOperator />} />
                            <Route path="/players" element={<PlayerRegistry />} />
                            <Route path="/lineup" element={<LineupEditor />} />
                            <Route path="/teams" element={<TeamSettings />} />
                            <Route path="/data" element={<DataManager />} />
                            <Route path="/voice" element={<VoiceKeywordSettingsPage />} />
                            <Route path="*" element={<CGOperator />} />
                        </Routes>
                    </main>
                </div>
            </HashRouter>
            <PvMonitor />
        </TelopHubProvider>
    );
}

function ConnectionBadge() {
    const isConnected = useConnectionStatus();
    return (
        <div className={`status-badge ${isConnected ? 'status-connected' : 'status-disconnected'}`}>
            <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: 'currentColor', marginRight: 6, verticalAlign: 'middle', marginTop: -2, boxShadow: isConnected ? '0 0 8px currentColor' : 'none' }}></span>
            {isConnected ? 'Connected' : 'Disconnected'}
        </div>
    );
}
