(function () {
    const APP_VERSION = '1.0.0'; // 필요시 배포할 때마다 숫자를 올려주세요
    const EXTENSION_NAME = 'st_asmr';
    const REMOTE_INDEX_URL = 'https://raw.githubusercontent.com/mangolov3r/st_asmr/main/index.js';

    const STORAGE_KEY = 'strawberry_settings_v1';
    const SFX_BASE_URL = new URL('./sounds/', import.meta.url).href;

    // 테마별 타건(key)과 클릭(tap) 음원 파일 매핑
    const SOUND_MAP = {
        pebble: { key: 'pebble.mp3',      tap: 'mouse_click.mp3' },
        wood:   { key: 'wood_type.mp3',   tap: 'wood.mp3' },
        water:  { key: 'water_type.mp3',  tap: 'waterdrop.mp3' },
        pencil: { key: 'pencil.mp3',      tap: 'page_flip.mp3' },
        honey:  { key: 'honey_click.mp3', tap: 'honey_click.mp3' },
        ice:    { key: 'ice.mp3',         tap: 'ice_click.mp3' },
    };
    const VALID_STYLES = ['pebble', 'wood', 'water', 'pencil', 'honey', 'ice'];

    // 음색 및 동작(key/tap)별 재생 길이(초), 볼륨 보정 배율, 에너지 임계치
    const STYLE_CONFIG = {
        pebble_key: { dur: 0.08,  gainBoost: 1.0,  energyRatio: 0.30 },
        pebble_tap: { dur: 0.40,  gainBoost: 1.1,  energyRatio: 0.18, onlyFirst: true },

        wood_key:   { dur: 0.22,  gainBoost: 1.0,  energyRatio: 0.35, onlyFirst: true, rawPlay: true },
        wood_tap:   { dur: 0.25,  gainBoost: 1.0,  energyRatio: 0.35, onlyFirst: true, rawPlay: true },

        water_key:  { dur: 0.38,  gainBoost: 1.15, energyRatio: 0.18 },
        water_tap:  { dur: 0.25,  gainBoost: 1.0,  energyRatio: 0.22 },

        pencil_key: { dur: 0.35,  gainBoost: 1.25, energyRatio: 0.22 },
        pencil_tap: { dur: 0.55,  gainBoost: 1.2,  energyRatio: 0.22, onlyFirst: true },

        honey_key:  { dur: 0.45,  gainBoost: 1.0,  energyRatio: 0.20, rawPlay: true },
        honey_tap:  { dur: 0.35,  gainBoost: 0.85, energyRatio: 0.22 },

        ice_key:    { dur: 0.45,  gainBoost: 0.32, energyRatio: 0.22 },
        ice_tap:    { dur: 0.45,  gainBoost: 1.1,  energyRatio: 0.18, onlyIndex: 1 },
    };

    const defaults = {
        audio: {
            mode: 'asmr', // asmr | vibrate | silent
            keySound: true,
            tapSound: true,
            volume: 0.75,
            style: 'pebble',
        },
    };

    function deepMerge(target, source) {
        const out = Object.assign({}, target);
        if (!source || typeof source !== 'object') return out;
        out.audio = Object.assign({}, target.audio, source.audio || {});
        // 기존 설정값('waterdrop') 호환 처리
        if (out.audio.style === 'waterdrop') out.audio.style = 'water';
        if (!VALID_STYLES.includes(out.audio.style)) out.audio.style = 'pebble';
        return out;
    }

    function loadSettings() {
        try {
            return deepMerge(defaults, JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'));
        } catch (e) {
            return deepMerge(defaults, {});
        }
    }

    function saveSettings() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
        } catch (e) {}
    }

    let settings = loadSettings();
    let audioCtx = null;
    let sfxLimiterNode = null;
    let sfxPreloadedAll = false;
    const sfxSampleCache = new Map();
    const sfxLoadingMap = new Map();
    const lastStartMap = new Map();

    function getAudioCtx() {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        if (!audioCtx) {
            try {
                audioCtx = new AC({ latencyHint: 'interactive' });
            } catch (e) {
                audioCtx = new AC();
            }
        }
        if (audioCtx.state === 'suspended') {
            audioCtx.resume().catch(() => {});
        }
        return audioCtx;
    }

    function getSfxDestination() {
        const ctx = getAudioCtx();
        if (!ctx) return null;
        if (!sfxLimiterNode || sfxLimiterNode.context !== ctx) {
            sfxLimiterNode = ctx.createDynamicsCompressor();
            sfxLimiterNode.threshold.setValueAtTime(-12, ctx.currentTime);
            sfxLimiterNode.knee.setValueAtTime(10, ctx.currentTime);
            sfxLimiterNode.ratio.setValueAtTime(6, ctx.currentTime);
            sfxLimiterNode.attack.setValueAtTime(0.003, ctx.currentTime);
            sfxLimiterNode.release.setValueAtTime(0.12, ctx.currentTime);
            sfxLimiterNode.connect(ctx.destination);
        }
        return sfxLimiterNode;
    }

    // MP3 전체를 50ms 단위로 훑어 실제로 소리가 나는 구간들만 목록으로 추출
    function analyzeAudioSample(buffer, cacheKey) {
        const cfg = STYLE_CONFIG[cacheKey] || STYLE_CONFIG.pebble_key;
        const data = buffer.getChannelData(0);
        const sr = buffer.sampleRate;
        const totalDur = buffer.duration;
        const winSec = 0.05;
        const winSamples = Math.max(1, Math.floor(sr * winSec));

        const windows = [];
        let maxRms = 0;
        let peak = 0;

        for (let i = 0; i < data.length; i += winSamples) {
            const end = Math.min(data.length, i + winSamples);
            let sumSq = 0;
            for (let j = i; j < end; j++) {
                const v = data[j];
                const a = Math.abs(v);
                if (a > peak) peak = a;
                sumSq += v * v;
            }
            const rms = Math.sqrt(sumSq / Math.max(1, end - i));
            if (rms > maxRms) maxRms = rms;
            windows.push({ startSec: i / sr, rms });
        }

        const minRms = Math.max(0.004, maxRms * cfg.energyRatio);
        const maxStartAllowed = Math.max(0, totalDur - cfg.dur);

        let validStarts = windows
            .filter((w) => w.rms >= minRms && w.startSec <= maxStartAllowed)
            .map((w) => w.startSec);

        if (validStarts.length === 0) {
            const loudest = windows.reduce((best, cur) => (cur.rms > best.rms ? cur : best), windows[0]);
            validStarts = [Math.min(maxStartAllowed, loudest ? loudest.startSec : 0)];
        }

        const activeRmsList = windows.filter((w) => w.rms >= minRms).map((w) => w.rms);
        const avgActiveRms = activeRmsList.length
            ? activeRmsList.reduce((a, b) => a + b, 0) / activeRmsList.length
            : (maxRms || 0.04);

        const targetRms = 0.11;
        const maxSafeGain = peak > 0 ? 1.15 / peak : 1.8;
        const baseGain = Math.min(2.2, Math.min(maxSafeGain, Math.max(0.25, targetRms / avgActiveRms)));

        return {
            buffer,
            totalDur,
            validStarts,
            gainVal: baseGain * cfg.gainBoost,
        };
    }

    async function loadSfxSample(styleKey, actionType) {
        const themeFiles = SOUND_MAP[styleKey];
        const fileName = themeFiles ? themeFiles[actionType] : null;
        if (!fileName) return null;

        const cacheKey = `${styleKey}_${actionType}`;
        if (sfxSampleCache.has(cacheKey)) return sfxSampleCache.get(cacheKey);
        if (sfxLoadingMap.has(cacheKey)) return sfxLoadingMap.get(cacheKey);

        const p = (async () => {
            try {
                const ctx = getAudioCtx();
                if (!ctx) return null;
                const url = `${SFX_BASE_URL}${fileName}`;
                const res = await fetch(url);
                if (!res.ok) {
                    console.warn('[ASMR] 음원 로드 실패:', url, res.status);
                    return null;
                }
                const arr = await res.arrayBuffer();
                const decoded = await ctx.decodeAudioData(arr);
                const analyzed = analyzeAudioSample(decoded, cacheKey);
                sfxSampleCache.set(cacheKey, analyzed);
                return analyzed;
            } catch (err) {
                console.warn('[ASMR] 음원 디코딩 실패:', fileName, err);
                return null;
            } finally {
                sfxLoadingMap.delete(cacheKey);
            }
        })();
        sfxLoadingMap.set(cacheKey, p);
        return p;
    }

    function pickRandomStart(sample, cacheKey) {
        const list = sample.validStarts;
        if (!list || list.length <= 1) return list && list[0] ? list[0] : 0;

        const prev = lastStartMap.get(cacheKey);
        let picked = list[Math.floor(Math.random() * list.length)];
        for (let i = 0; i < 4 && prev !== undefined && Math.abs(picked - prev) < 0.09; i++) {
            picked = list[Math.floor(Math.random() * list.length)];
        }
        lastStartMap.set(cacheKey, picked);
        return picked;
    }

    function playDecodedSample(sample, cacheKey, isKey, userVol) {
        const ctx = getAudioCtx();
        if (!sample || !ctx) return;

        const cfg = STYLE_CONFIG[cacheKey] || STYLE_CONFIG.pebble_key;
        const now = ctx.currentTime;

        // onlyFirst면 첫 번째(0), onlyIndex가 있으면 해당 순서의 소리 시작점 사용
        let startSec;
        if (cfg.onlyFirst) {
            startSec = (sample.validStarts && sample.validStarts[0] !== undefined) ? sample.validStarts[0] : 0;
        } else if (typeof cfg.onlyIndex === 'number') {
            const idx = Math.min(cfg.onlyIndex, Math.max(0, (sample.validStarts?.length || 1) - 1));
            startSec = (sample.validStarts && sample.validStarts[idx] !== undefined) ? sample.validStarts[idx] : 0;
        } else {
            startSec = pickRandomStart(sample, cacheKey);
        }

        const targetDur = cfg.dur;
        const remain = Math.max(0.04, sample.totalDur - startSec);
        const playDur = Math.min(remain, targetDur);

        const src = ctx.createBufferSource();
        src.buffer = sample.buffer;
        // 우드 테마는 1.0 고정, 꿀 타건은 0.85~0.95, 얼음 타건은 0.90~0.96으로 차분한 투명감 유지
        if (cacheKey === 'wood_key' || cacheKey === 'wood_tap') {
            src.playbackRate.value = 1.0;
        } else if (cacheKey === 'honey_key') {
            src.playbackRate.value = 0.85 + Math.random() * 0.10;
        } else if (cacheKey === 'ice_key') {
            src.playbackRate.value = 0.90 + Math.random() * 0.06;
        } else {
            src.playbackRate.value = isKey
                ? 0.95 + Math.random() * 0.10
                : 0.98 + Math.random() * 0.04;
        }

        const gain = ctx.createGain();
        // rawPlay일 때도 honey_key는 sample.gainVal을 곱해 적절한 음량 유지
        const peakGain = (cfg.rawPlay && cacheKey !== 'honey_key')
            ? userVol * cfg.gainBoost
            : Math.min(5.0, sample.gainVal * userVol);

        const fadeIn = Math.min(0.008, playDur * 0.12);
        // honey_key는 72%, ice_key는 65% 지점부터 페이드아웃하여 여운을 자연스럽게 유지
        const fadeOutStart = (cacheKey === 'honey_key')
            ? Math.max(fadeIn + 0.02, playDur * 0.72)
            : (cacheKey === 'ice_key')
                ? Math.max(fadeIn + 0.02, playDur * 0.65)
                : Math.max(fadeIn + 0.01, playDur - Math.min(0.03, playDur * 0.3));

        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(peakGain, now + fadeIn);
        gain.gain.setValueAtTime(peakGain, now + fadeOutStart);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + playDur);

        // 얼음 타건(ice_key)은 6500Hz 로우패스 필터로 투명감을 살리면서 귀에 쏘는 초고음만 부드럽게 완화
        if (cacheKey === 'ice_key') {
            const filter = ctx.createBiquadFilter();
            filter.type = 'lowpass';
            filter.frequency.value = 6500;
            src.connect(filter);
            filter.connect(gain);
        } else {
            src.connect(gain);
        }

        // rawPlay가 true면 컴프레서를 거치지 않고 원본 그대로 출력
        gain.connect(cfg.rawPlay ? ctx.destination : (getSfxDestination() || ctx.destination));
        src.start(now, startSec, playDur + 0.01);
        src.stop(now + playDur + 0.02);
    }

    function doVibrate(ms) {
        if (navigator.vibrate) {
            navigator.vibrate(ms);
        }
    }

    function playFeedback(type = 'tap', notifyIfMissing = false) {
        const a = settings.audio;
        const actionType = type === 'key' ? 'key' : 'tap';
        if (actionType === 'key' && !a.keySound) return;
        if (actionType === 'tap' && !a.tapSound) return;
        if (a.mode === 'silent') return;

        if (a.mode === 'vibrate') {
            doVibrate(actionType === 'key' ? 12 : 16);
            return;
        }

        if (!getAudioCtx()) return;
        if (!sfxPreloadedAll) {
            sfxPreloadedAll = true;
            VALID_STYLES.forEach((k) => {
                loadSfxSample(k, 'key');
                loadSfxSample(k, 'tap');
            });
        }

        const isKey = actionType === 'key';
        const styleKey = VALID_STYLES.includes(a.style) ? a.style : 'pebble';
        const cacheKey = `${styleKey}_${actionType}`;
        const userVol = Math.max(0.05, Math.min(1.5, Number(a.volume) || 0.75));

        const cached = sfxSampleCache.get(cacheKey);
        if (cached) {
            playDecodedSample(cached, cacheKey, isKey, userVol);
        } else if (notifyIfMissing) {
            loadSfxSample(styleKey, actionType).then((sample) => {
                if (sample) {
                    playDecodedSample(sample, cacheKey, isKey, userVol);
                } else if (window.toastr && toastr.warning) {
                    const fileName = SOUND_MAP[styleKey][actionType];
                    toastr.warning(`sounds/${fileName} 파일을 불러오지 못했습니다.`, '🔊ASMR');
                }
            });
        } else {
            loadSfxSample(styleKey, actionType);
        }
    }

    // 업데이트 확인 및 캐시 삭제 + 자동 업데이트/새로고침
    async function checkAndApplyUpdate(statusEl, btnEl) {
        if (!statusEl || !btnEl) return;
        btnEl.disabled = true;
        statusEl.textContent = '업데이트 확인 중...';

        try {
            const bust = Date.now();
            const [remoteRes, localRes] = await Promise.all([
                fetch(`${REMOTE_INDEX_URL}?t=${bust}`, { cache: 'no-store' }),
                fetch(new URL('./index.js', import.meta.url).href + `?t=${bust}`, { cache: 'no-store' }),
            ]);

            if (!remoteRes.ok) {
                throw new Error('원격 저장소 응답 오류');
            }

            const remoteText = await remoteRes.text();
            const localText = localRes.ok ? await localRes.text() : '';

            const versionMatch = remoteText.match(/const\s+APP_VERSION\s*=\s*['"]([^'"]+)['"]/);
            const remoteVersion = versionMatch ? versionMatch[1] : null;

            const hasVersionDiff = remoteVersion && remoteVersion !== APP_VERSION;
            const hasContentDiff = localText && remoteText.trim() !== localText.trim();

            if (!hasVersionDiff && !hasContentDiff) {
                statusEl.textContent = '현재 최신 버전입니다';
                btnEl.disabled = false;
                return;
            }

            statusEl.textContent = '업데이트 발견! 캐시 삭제 및 업데이트 중...';

            // 1) 내부 오디오 캐시 비우기
            sfxSampleCache.clear();
            sfxLoadingMap.clear();
            lastStartMap.clear();
            sfxPreloadedAll = false;

            // 2) 브라우저 Cache Storage 비우기
            if (window.caches && typeof caches.keys === 'function') {
                const keys = await caches.keys();
                await Promise.all(keys.map((k) => caches.delete(k)));
            }

            // 3) SillyTavern 확장 업데이트 API 호출 시도
            try {
                const ctx = getContextSafe();
                const headers = (ctx && typeof ctx.getRequestHeaders === 'function')
                    ? ctx.getRequestHeaders()
                    : { 'Content-Type': 'application/json' };

                await fetch('/api/extensions/update', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ extensionName: EXTENSION_NAME, global: false }),
                });
            } catch (e) {
                console.warn('[ASMR] 확장 업데이트 API 호출 실패, 새로고침으로 진행합니다:', e);
            }

            statusEl.textContent = '업데이트 완료! 새로고침합니다...';
            setTimeout(() => {
                window.location.reload();
            }, 800);
        } catch (err) {
            console.warn('[ASMR] 업데이트 확인 실패:', err);
            statusEl.textContent = '업데이트 확인에 실패했습니다.';
            btnEl.disabled = false;
        }
    }

    window.STrawberry = {
        getSettings: () => settings,
        toggleSettings: toggleSettingsPanel,
        setMode: (mode) => {
            if (!['asmr', 'vibrate', 'silent'].includes(mode)) return;
            settings.audio.mode = mode;
            saveSettings();
            const el = document.getElementById('sb_asmr_mode');
            if (el) el.value = mode;
        },
        play: (type = 'tap') => playFeedback(type),
        toast: (msg) => {
            if (window.toastr && toastr.info) toastr.info(msg, '🔊ASMR');
            else console.log('[ASMR]', msg);
        },
    };

    function getContextSafe() {
        try {
            if (window.SillyTavern && typeof window.SillyTavern.getContext === 'function') {
                return window.SillyTavern.getContext();
            }
        } catch (e) {}
        return null;
    }

    function toggleSettingsPanel() {
        addSettingsUI();
        const panel = document.getElementById('strawberry_settings_panel');
        if (!panel) return;

        const extDrawer = document.getElementById('rm_extensions_block');
        const extButton = document.getElementById('extensions-settings-button');
        const extToggle = extButton ? extButton.querySelector('.drawer-toggle') : null;
        const extIsOpen = extDrawer && extDrawer.classList.contains('openDrawer');

        const header = panel.querySelector('.inline-drawer-toggle');
        const content = panel.querySelector('.inline-drawer-content');
        const isPanelOpen = content && content.style.display !== 'none' && content.offsetParent !== null;

        if (!extIsOpen && extToggle) extToggle.click();

        setTimeout(() => {
            if (!isPanelOpen && header && content && content.style.display === 'none') {
                header.click();
            } else if (extIsOpen && isPanelOpen && header) {
                header.click();
            }
            if (!isPanelOpen) {
                panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
        }, extIsOpen ? 0 : 120);
    }

    function registerSlashCommands() {
        const ctx = getContextSafe();
        if (!ctx || typeof ctx.registerSlashCommand !== 'function') return;
        try {
            ctx.registerSlashCommand('sb-settings', () => { toggleSettingsPanel(); return ''; }, ['asmr', 'strawberry'], '🔊ASMR 설정 창을 열거나 닫습니다.', true, true);
            ctx.registerSlashCommand('sb-mode', (args, value) => {
                const mode = String(value || args || '').trim().toLowerCase();
                if (!['asmr', 'vibrate', 'silent'].includes(mode)) return '사용법: /sb-mode asmr | vibrate | silent';
                window.STrawberry.setMode(mode);
                return `🔊ASMR 모드 → ${mode}`;
            }, [], '🔊ASMR 오디오/진동 모드를 변경합니다.', true, true);
            ctx.registerSlashCommand('sb-play', (args, value) => {
                window.STrawberry.play(String(value || args || 'tap').trim() === 'key' ? 'key' : 'tap');
                return '';
            }, [], '🔊ASMR 효과음을 재생합니다.', true, true);
        } catch (e) {}
    }

    function bindEvents() {
        if (window.__strawberryAsmrBound) return;
        window.__strawberryAsmrBound = true;

        const TEXT_INPUT_TYPES = new Set(['text', 'search', 'password', 'email', 'url', 'tel', 'number']);
        let lastTypeTs = 0;

        const handleTyping = (e) => {
            if (!e.isTrusted) return;
            const t = e.target;
            if (!t) return;
            const isTextarea = t.tagName === 'TEXTAREA';
            const isTextInput = t.tagName === 'INPUT' && TEXT_INPUT_TYPES.has((t.type || 'text').toLowerCase());
            if (!isTextarea && !isTextInput) return;

            const now = Date.now();
            const minGap = settings.audio.style === 'honey' ? 90 : 45;
            if (now - lastTypeTs < minGap) return;
            lastTypeTs = now;
            playFeedback('key');
        };

        // 모바일 딜레이 최소화를 위해 beforeinput 우선 감지 + 일부 키보드 호환용 input 백업
        document.addEventListener('beforeinput', handleTyping, { passive: true });
        document.addEventListener('input', handleTyping, { passive: true });

        document.addEventListener('click', (e) => {
            if (!e.isTrusted) return;
            if (e.target && e.target.closest('button, a, .menu_button, .fa-solid, .interactable, .inline-drawer-toggle')) {
                if (e.target.closest('#sb_test_key, #sb_test_tap, #sb_check_update')) return;
                playFeedback('tap');
            }
        }, true);
    }

    function addSettingsUI() {
        const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!container || document.getElementById('strawberry_settings_panel')) return;

        const a = settings.audio;
        const html = `
        <div id="strawberry_settings_panel" class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>🔊ASMR</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content" style="padding: 8px 0;">
                <div class="st-section" data-module="audio">
                    <div class="st-section-title">🎧 오디오 &amp; 진동</div>
                    <label class="st-field">
                        동작 모드
                        <select id="sb_asmr_mode" class="text_pole">
                            <option value="asmr">ASMR 사운드</option>
                            <option value="vibrate">진동 모드</option>
                            <option value="silent">무음</option>
                        </select>
                    </label>
                    <label class="st-field">
                        ASMR 음색
                        <select id="sb_asmr_style" class="text_pole">
                            <option value="pebble">🪨 조약돌</option>
                            <option value="wood">🪵 우드</option>
                            <option value="water">💧 물</option>
                            <option value="pencil">✏️ 연필</option>
                            <option value="honey">🍯 꿀</option>
                            <option value="ice">🧊 얼음</option>
                        </select>
                    </label>
                    <label class="st-field">
                        볼륨: <span id="sb_asmr_vol_text">${Math.round(a.volume * 100)}%</span>
                        <input id="sb_asmr_volume" type="range" min="0.1" max="1" step="0.05" value="${a.volume}">
                    </label>
                    <label class="checkbox_label">
                        <input id="sb_asmr_key" type="checkbox" ${a.keySound ? 'checked' : ''}>
                        <span>타자 칠 때 소리/진동</span>
                    </label>
                    <label class="checkbox_label">
                        <input id="sb_asmr_tap" type="checkbox" ${a.tapSound ? 'checked' : ''}>
                        <span>버튼·아이콘 누를 때 소리/진동</span>
                    </label>
                    <div class="st-btn-row">
                        <button id="sb_test_key" class="menu_button" type="button">⌨️ 타건 테스트</button>
                        <button id="sb_test_tap" class="menu_button" type="button">🖱️ 클릭 테스트</button>
                    </div>
                    <div style="margin-top: 10px;">
                        <button id="sb_check_update" class="menu_button" type="button" style="width: 100%;">🔄업데이트 확인</button>
                        <div id="sb_update_status" style="margin-top: 6px; font-size: 0.9em; opacity: 0.85;"></div>
                    </div>
                </div>
            </div>
        </div>`;

        container.insertAdjacentHTML('beforeend', html);

        const modeEl = document.getElementById('sb_asmr_mode');
        const styleEl = document.getElementById('sb_asmr_style');
        const volEl = document.getElementById('sb_asmr_volume');
        const volText = document.getElementById('sb_asmr_vol_text');
        const keyEl = document.getElementById('sb_asmr_key');
        const tapEl = document.getElementById('sb_asmr_tap');
        const updateBtn = document.getElementById('sb_check_update');
        const updateStatus = document.getElementById('sb_update_status');

        modeEl.value = a.mode;
        styleEl.value = VALID_STYLES.includes(a.style) ? a.style : 'pebble';

        modeEl.addEventListener('change', () => { settings.audio.mode = modeEl.value; saveSettings(); playFeedback('tap', true); });
        styleEl.addEventListener('change', () => { settings.audio.style = styleEl.value; saveSettings(); playFeedback('key', true); });
        volEl.addEventListener('input', () => {
            settings.audio.volume = parseFloat(volEl.value);
            volText.textContent = Math.round(settings.audio.volume * 100) + '%';
            saveSettings();
        });
        keyEl.addEventListener('change', () => { settings.audio.keySound = keyEl.checked; saveSettings(); });
        tapEl.addEventListener('change', () => { settings.audio.tapSound = tapEl.checked; saveSettings(); });

        document.getElementById('sb_test_key').addEventListener('click', (e) => {
            e.stopPropagation();
            playFeedback('key', true);
        });
        document.getElementById('sb_test_tap').addEventListener('click', (e) => {
            e.stopPropagation();
            playFeedback('tap', true);
        });
        updateBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            checkAndApplyUpdate(updateStatus, updateBtn);
        });
    }

    jQuery(() => {
        bindEvents();
        registerSlashCommands();
        addSettingsUI();
        setTimeout(() => {
            registerSlashCommands();
            addSettingsUI();
        }, 1500);
    });
})();
