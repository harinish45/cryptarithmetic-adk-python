(function () {
    'use strict';

    const BYOK_STORAGE_KEY = 'cryptarithmetic_byok_gemini_key';

    let sessionId = null;
    let isThinking = false;
    let scene3d = null;
    let carryTimer = null;
    let serverGeminiReady = false;

    function getByokKey() {
        try {
            return (window.localStorage.getItem(BYOK_STORAGE_KEY) || '').trim();
        } catch (_e) {
            return '';
        }
    }

    function setByokKey(key) {
        try {
            if (key) {
                window.localStorage.setItem(BYOK_STORAGE_KEY, key);
            } else {
                window.localStorage.removeItem(BYOK_STORAGE_KEY);
            }
        } catch (_e) {
            // Ignore storage restrictions
        }
        updateModeBadge();
    }

    function updateModeBadge() {
        const badge = document.getElementById('modeBadge');
        const label = document.getElementById('modeLabel');
        if (!badge || !label) return;

        const hasByok = Boolean(getByokKey());
        if (hasByok) {
            badge.classList.add('adk-active');
            label.textContent = 'Gemini ADK (BYOK)';
        } else if (serverGeminiReady) {
            badge.classList.add('adk-active');
            label.textContent = 'Gemini ADK Online';
        } else {
            badge.classList.remove('adk-active');
            label.textContent = 'Local CSP Engine';
        }
    }

    function formatMarkdown(text) {
        return String(text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/```([\s\S]*?)```/g, '<pre>$1</pre>')
            .replace(/`([^`]+)`/g, '<code>$1</code>')
            .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
            .replace(/_([^_]+)_/g, '<em>$1</em>')
            .replace(/\n/g, '<br/>');
    }

    function removeWelcome() {
        const w = document.getElementById('welcome');
        if (w) w.remove();
    }

    function appendMsg(role, html, tools, modeLabel) {
        removeWelcome();
        const msgs = document.getElementById('messages');
        const div = document.createElement('div');
        div.className = `msg ${role}`;

        const pills = [];
        if (modeLabel && role === 'ai') {
            pills.push(`<span class="tool-pill">${modeLabel === 'gemini-adk' ? 'ADK' : 'CSP'}</span>`);
        }
        if (Array.isArray(tools) && tools.length) {
            tools.forEach((t) => {
                pills.push(`<span class="tool-pill">⚡ ${t}</span>`);
            });
        }
        const toolsHtml = pills.length ? `<div class="tool-pills">${pills.join('')}</div>` : '';

        div.innerHTML = `
            <div class="avatar ${role}">${role === 'ai' ? 'AI' : 'U'}</div>
            <div class="bubble">${toolsHtml}${html}</div>
        `;
        msgs.appendChild(div);
        msgs.scrollTop = msgs.scrollHeight;
        return div;
    }

    function showTyping() {
        removeWelcome();
        const msgs = document.getElementById('messages');
        const div = document.createElement('div');
        div.className = 'msg ai';
        div.id = 'typing-indicator';
        div.innerHTML = `
            <div class="avatar ai">AI</div>
            <div class="bubble"><div class="typing"><span></span><span></span><span></span></div></div>
        `;
        msgs.appendChild(div);
        msgs.scrollTop = msgs.scrollHeight;
    }

    function removeTyping() {
        const t = document.getElementById('typing-indicator');
        if (t) t.remove();
    }

    function renderColumnPills(columnEquations) {
        const container = document.getElementById('colPills');
        if (!container) return;
        container.innerHTML = '';

        (columnEquations || []).forEach((eq, idx) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'col-pill';
            btn.textContent = `C${idx + 1}: ${eq}`;
            btn.title = `Highlight Column ${idx + 1}`;
            btn.addEventListener('click', () => {
                const already = btn.classList.contains('active');
                Array.from(container.querySelectorAll('.col-pill')).forEach((el) => el.classList.remove('active'));
                if (already) {
                    if (scene3d) scene3d.highlightColumn(-1);
                } else {
                    btn.classList.add('active');
                    if (scene3d) scene3d.highlightColumn(idx);
                }
            });
            container.appendChild(btn);
        });
    }

    function updateHudFromContext(ctx) {
        if (!ctx) return;
        const exprInput = document.getElementById('puzzleExprInput');
        if (exprInput && ctx.expression) {
            exprInput.value = ctx.expression;
        }

        const hudExpr = document.getElementById('hudExpr');
        const hudSub = document.getElementById('hudSub');
        const hudStats = document.getElementById('hudStats');

        if (hudExpr) hudExpr.textContent = ctx.expression || '';
        if (hudSub) {
            if (ctx.solved && ctx.substituted) {
                hudSub.textContent = `✓ ${ctx.substituted}`;
                hudSub.style.color = '#34d399';
            } else {
                hudSub.textContent = `${(ctx.letters || []).length} variables · Unassigned graph`;
                hudSub.style.color = '#94a3b8';
            }
        }
        if (hudStats) {
            if (ctx.stats) {
                hudStats.textContent = `${ctx.stats.solve_time_ms} ms · ${ctx.stats.nodes_explored} nodes · ${ctx.stats.backtracks} backtracks`;
            } else {
                hudStats.textContent = `Leading ≠ 0: ${(ctx.leading_letters || []).join(', ') || 'None'}`;
            }
        }

        renderColumnPills(ctx.column_equations || []);
        if (scene3d) {
            scene3d.setPuzzleState(ctx);
        }
    }

    function handleNodeInspect(meta) {
        const el = document.getElementById('nodeInspector');
        if (!el) return;
        if (!meta) {
            el.innerHTML = 'Drag to orbit · Scroll to zoom · Click any 3D letter node';
            return;
        }
        const digitText = meta.digit !== null && meta.digit !== undefined ? meta.digit : 'unassigned';
        const leadText = meta.isLeading ? 'Leading (≠ 0)' : 'Standard';
        const cols = meta.columns && meta.columns.length ? meta.columns.slice(0, 2).join(' | ') : 'Constraint node';
        el.innerHTML = `<strong>Node ${meta.letter}</strong> · ${leadText} · Domain ${meta.domain} · Val: <strong>${digitText}</strong><br/><span>${cols}</span>`;
    }

    async function solveCurrentPuzzle(expressionOverride) {
        const input = document.getElementById('puzzleExprInput');
        const expression = (expressionOverride || (input ? input.value : '') || 'SEND + MORE = MONEY').trim();
        if (!expression) return;

        try {
            const res = await fetch('/api/solve', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ expression, max_solutions: 1 }),
            });
            if (!res.ok) throw new Error(`Solve API error: ${res.status}`);
            const data = await res.json();

            if (!data.success && data.error) {
                const hudSub = document.getElementById('hudSub');
                if (hudSub) {
                    hudSub.textContent = `⚠ ${data.error}`;
                    hudSub.style.color = '#f87171';
                }
                return;
            }

            const meta = data.metadata || {};
            const firstSol = (data.solutions && data.solutions[0]) || null;
            updateHudFromContext({
                expression: expression.toUpperCase(),
                operands: meta.operands || [],
                result: meta.result || '',
                letters: meta.unique_letters || [],
                leading_letters: meta.leading_letters || [],
                column_equations: data.column_equations || [],
                solved: Boolean(data.success && firstSol),
                mapping: firstSol ? firstSol.mapping : null,
                substituted: firstSol ? firstSol.substituted : null,
                stats: data.stats || null,
            });
            if (scene3d) scene3d.triggerCarryWave();
        } catch (err) {
            const hudSub = document.getElementById('hudSub');
            if (hudSub) {
                hudSub.textContent = `⚠ ${err.message}`;
                hudSub.style.color = '#f87171';
            }
        }
    }

    function stepCarryAnimation() {
        if (carryTimer) {
            clearInterval(carryTimer);
            carryTimer = null;
        }
        const pills = Array.from(document.querySelectorAll('#colPills .col-pill'));
        if (!pills.length || !scene3d) return;

        let idx = 0;
        scene3d.triggerCarryWave();
        const activateNext = () => {
            pills.forEach((p) => p.classList.remove('active'));
            if (idx >= pills.length) {
                scene3d.highlightColumn(-1);
                clearInterval(carryTimer);
                carryTimer = null;
                return;
            }
            pills[idx].classList.add('active');
            scene3d.highlightColumn(idx);
            idx += 1;
        };
        activateNext();
        carryTimer = setInterval(activateNext, 950);
    }

    async function sendMessage(overrideText) {
        if (isThinking) return;
        const input = document.getElementById('userInput');
        const text = (typeof overrideText === 'string' ? overrideText : input.value).trim();
        if (!text) return;

        if (typeof overrideText !== 'string') {
            input.value = '';
            input.style.height = 'auto';
        }

        isThinking = true;
        document.getElementById('sendBtn').disabled = true;

        appendMsg('user', formatMarkdown(text));
        showTyping();

        try {
            const payload = { message: text, session_id: sessionId };
            const byok = getByokKey();
            if (byok) {
                payload.api_key = byok;
            }

            const res = await fetch('/api/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });

            if (!res.ok) throw new Error(`API error: ${res.status}`);
            const data = await res.json();

            sessionId = data.session_id;
            removeTyping();
            appendMsg('ai', formatMarkdown(data.reply), data.tool_calls || [], data.mode);

            if (data.puzzle_context) {
                updateHudFromContext(data.puzzle_context);
                if (scene3d && data.puzzle_context.solved) {
                    scene3d.triggerCarryWave();
                }
            }
        } catch (err) {
            removeTyping();
            appendMsg('ai', `<span style="color:var(--red)">❌ ${formatMarkdown(err.message)}</span>`);
        } finally {
            isThinking = false;
            document.getElementById('sendBtn').disabled = false;
            input.focus();
        }
    }

    function renderWelcome() {
        const msgs = document.getElementById('messages');
        msgs.innerHTML = `
            <div class="welcome" id="welcome">
                <div class="welcome-icon">🔢</div>
                <h2>Cryptarithmetic AI &amp; 3D CSP Stage</h2>
                <p>Solve, validate, or generate alphametic puzzles via the Local CSP Engine (zero keys required) or connect your own Gemini API key for Google ADK conversation.</p>
                <div class="quick-prompts">
                    <button class="qp" data-prompt="Solve SEND + MORE = MONEY">Solve SEND + MORE = MONEY</button>
                    <button class="qp" data-prompt="Generate a hard puzzle">Generate a hard puzzle</button>
                    <button class="qp" data-prompt="Give me a hint for CROSS + ROADS = DANGER at level 2">Hints for CROSS + ROADS</button>
                    <button class="qp" data-prompt="Is BASE + BALL = GAMES valid?">Validate BASE + BALL = GAMES</button>
                    <button class="qp" data-prompt="How does the algorithm work?">How does the algorithm work?</button>
                    <button class="qp" data-prompt="Solve FORTY + TEN + TEN = SIXTY">Solve FORTY + TEN + TEN = SIXTY</button>
                </div>
            </div>
        `;
        msgs.querySelectorAll('.qp').forEach((btn) => {
            btn.addEventListener('click', () => {
                sendMessage(btn.getAttribute('data-prompt'));
            });
        });
    }

    function initByokModal() {
        const modal = document.getElementById('byokModal');
        const openBtn = document.getElementById('byokBtn');
        const closeBtn = document.getElementById('byokCancelBtn');
        const saveBtn = document.getElementById('byokSaveBtn');
        const clearBtn = document.getElementById('byokClearBtn');
        const keyInput = document.getElementById('byokInput');

        if (!modal || !openBtn) return;

        openBtn.addEventListener('click', () => {
            if (keyInput) keyInput.value = getByokKey();
            modal.classList.add('open');
        });

        closeBtn.addEventListener('click', () => modal.classList.remove('open'));
        modal.addEventListener('click', (e) => {
            if (e.target === modal) modal.classList.remove('open');
        });

        saveBtn.addEventListener('click', () => {
            setByokKey(keyInput ? keyInput.value.trim() : '');
            modal.classList.remove('open');
        });

        clearBtn.addEventListener('click', () => {
            if (keyInput) keyInput.value = '';
            setByokKey('');
            modal.classList.remove('open');
        });
    }

    async function checkBackendHealth() {
        try {
            const res = await fetch('/api/health');
            if (!res.ok) return;
            const data = await res.json();
            serverGeminiReady = Boolean(data.gemini_configured);
            updateModeBadge();
        } catch (_err) {
            // Keep default local badge if health request is unavailable
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        const stageEl = document.getElementById('three-stage');
        const motionBtn = document.getElementById('motionToggleBtn');

        scene3d = new window.CryptarithmeticScene3D(stageEl, {
            onNodeInspect: handleNodeInspect,
            onMotionChange: (reduced) => {
                if (motionBtn) {
                    motionBtn.textContent = reduced ? 'Motion: Off' : 'Motion: On';
                    motionBtn.classList.toggle('active', !reduced);
                }
            },
        });

        if (motionBtn) {
            motionBtn.textContent = scene3d.reducedMotion ? 'Motion: Off' : 'Motion: On';
            motionBtn.classList.toggle('active', !scene3d.reducedMotion);
            motionBtn.addEventListener('click', () => {
                const reduced = scene3d.toggleReducedMotion();
                motionBtn.textContent = reduced ? 'Motion: Off' : 'Motion: On';
                motionBtn.classList.toggle('active', !reduced);
            });
        }

        const puzzleForm = document.getElementById('puzzleForm');
        if (puzzleForm) {
            puzzleForm.addEventListener('submit', (e) => {
                e.preventDefault();
                solveCurrentPuzzle();
            });
        }

        const stepCarryBtn = document.getElementById('stepCarryBtn');
        if (stepCarryBtn) {
            stepCarryBtn.addEventListener('click', stepCarryAnimation);
        }

        const resetCamBtn = document.getElementById('resetCamBtn');
        if (resetCamBtn) {
            resetCamBtn.addEventListener('click', () => scene3d && scene3d.resetCamera());
        }

        const newChatBtn = document.getElementById('newChatBtn');
        if (newChatBtn) {
            newChatBtn.addEventListener('click', () => {
                sessionId = null;
                renderWelcome();
            });
        }

        const userInput = document.getElementById('userInput');
        if (userInput) {
            userInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    sendMessage();
                }
            });
            userInput.addEventListener('input', () => {
                userInput.style.height = 'auto';
                userInput.style.height = Math.min(userInput.scrollHeight, 120) + 'px';
            });
        }

        const sendBtn = document.getElementById('sendBtn');
        if (sendBtn) {
            sendBtn.addEventListener('click', () => sendMessage());
        }

        renderWelcome();
        initByokModal();
        updateModeBadge();
        checkBackendHealth();

        // Populate initial SEND + MORE = MONEY column pills and solve live on load
        renderColumnPills([
            'D + E = Y + 10 * c1',
            'N + R + c1 = E + 10 * c2',
            'E + O + c2 = N + 10 * c3',
            'S + M + c3 = O + 10 * c4',
            'c4 = M + 10 * c5',
        ]);
        solveCurrentPuzzle('SEND + MORE = MONEY');
    });
})();
