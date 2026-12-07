(function (global) {
    'use strict';

    /**
     * 3D Constraint-Graph & Animated Letter-Cube (Three.js r128)
     * - No THREE.OrbitControls or THREE.CapsuleGeometry (r128 compatible)
     * - Custom pointer drag orbit + wheel/pinch zoom + raycast hover/click
     * - Respects prefers-reduced-motion & supports manual toggle
     */
    class CryptarithmeticScene3D {
        constructor(container, options) {
            this.container = container;
            this.onNodeInspect = (options && options.onNodeInspect) || function () {};
            this.onMotionChange = (options && options.onMotionChange) || function () {};

            this.motionQuery = window.matchMedia
                ? window.matchMedia('(prefers-reduced-motion: reduce)')
                : null;
            this.reducedMotion = this.motionQuery ? this.motionQuery.matches : false;
            this.userMotionOverride = null;

            this.state = {
                expression: 'SEND + MORE = MONEY',
                operands: ['SEND', 'MORE'],
                result: 'MONEY',
                letters: ['D', 'E', 'M', 'N', 'O', 'R', 'S', 'Y'],
                leadingLetters: ['M', 'S'],
                columnEquations: [
                    'D + E = Y + 10 * c1',
                    'N + R + c1 = E + 10 * c2',
                    'E + O + c2 = N + 10 * c3',
                    'S + M + c3 = O + 10 * c4',
                    'c4 = M + 10 * c5',
                ],
                mapping: null,
                solved: false,
                activeColumnIndex: -1,
            };

            // Spherical camera state
            this.camState = {
                theta: 0.45,
                phi: 1.18,
                radius: 8.6,
                targetTheta: 0.45,
                targetPhi: 1.18,
                targetRadius: 8.6,
            };

            this.pointer = {
                isDragging: false,
                lastX: 0,
                lastY: 0,
                downX: 0,
                downY: 0,
                ndcX: 99,
                ndcY: 99,
                pinchDist: 0,
            };

            this.hoveredObj = null;
            this.selectedLetter = null;
            this.solvePulse = 0;
            this.carryWaveActive = false;
            this.carryWaveProgress = 0;
            this.animFrameId = null;
            this.disposables = [];

            this.clickableNodes = [];
            this.nodeMetaMap = new Map();
            this.edgeEntries = [];
            this.carryPulseMeshes = [];
            this.cubeFaceTextures = [];

            this.fallbackMode = false;
            this._init();
        }

        _init() {
            if (typeof global.THREE === 'undefined') {
                this._initCanvas2DFallback();
                return;
            }

            const THREE = global.THREE;
            try {
                const rect = this._getContainerSize();
                this.scene = new THREE.Scene();
                this.camera = new THREE.PerspectiveCamera(48, rect.width / rect.height, 0.1, 100);
                this._applyCameraSpherical();

                this.renderer = new THREE.WebGLRenderer({
                    antialias: true,
                    alpha: true,
                    powerPreference: 'high-performance',
                });
                this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
                this.renderer.setSize(rect.width, rect.height);
                this.renderer.domElement.setAttribute('aria-label', '3D Cryptarithmetic Constraint Graph and Letter Cube');

                this.container.innerHTML = '';
                this.container.appendChild(this.renderer.domElement);

                this.raycaster = new THREE.Raycaster();
                this.mouseVec = new THREE.Vector2(99, 99);

                this._setupLights();
                this._setupStarfield();
                this._buildLetterCube();
                this.graphGroup = new THREE.Group();
                this.scene.add(this.graphGroup);

                this.rebuildGraph();
                this._bindEvents();
                this._startLoop();
            } catch (_err) {
                this._initCanvas2DFallback();
            }
        }

        _getContainerSize() {
            const w = Math.max(this.container.clientWidth || 0, 280);
            const h = Math.max(this.container.clientHeight || 0, 260);
            return { width: w, height: h };
        }

        _initCanvas2DFallback() {
            this.fallbackMode = true;
            const rect = this._getContainerSize();
            const canvas = document.createElement('canvas');
            canvas.width = rect.width;
            canvas.height = rect.height;
            canvas.style.width = '100%';
            canvas.height = rect.height;
            this.container.innerHTML = '';
            this.container.appendChild(canvas);
            this.fallbackCanvas = canvas;
            this._drawFallback2D();
        }

        _drawFallback2D() {
            if (!this.fallbackCanvas) return;
            const rect = this._getContainerSize();
            this.fallbackCanvas.width = rect.width;
            this.fallbackCanvas.height = rect.height;
            const ctx = this.fallbackCanvas.getContext('2d');
            if (!ctx) return;

            const w = rect.width;
            const h = rect.height;
            ctx.clearRect(0, 0, w, h);

            const cx = w / 2;
            const cy = h / 2;
            const r = Math.min(w, h) * 0.34;
            const letters = this.state.letters;

            // Central cube representation
            ctx.strokeStyle = '#6366f1';
            ctx.lineWidth = 2;
            ctx.fillStyle = 'rgba(99, 102, 241, 0.18)';
            ctx.fillRect(cx - 28, cy - 28, 56, 56);
            ctx.strokeRect(cx - 28, cy - 28, 56, 56);
            ctx.fillStyle = '#e2e8f0';
            ctx.font = '700 13px JetBrains Mono, monospace';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(this.state.solved ? 'SOLVED' : 'CSP', cx, cy);

            letters.forEach((ltr, idx) => {
                const angle = (idx / Math.max(letters.length, 1)) * Math.PI * 2 - Math.PI / 2;
                const nx = cx + Math.cos(angle) * r;
                const ny = cy + Math.sin(angle) * r;

                ctx.beginPath();
                ctx.moveTo(cx, cy);
                ctx.lineTo(nx, ny);
                ctx.strokeStyle = 'rgba(6, 182, 212, 0.35)';
                ctx.lineWidth = 1.2;
                ctx.stroke();

                const isLeading = this.state.leadingLetters.includes(ltr);
                const digit = this.state.mapping && this.state.mapping[ltr] !== undefined
                    ? String(this.state.mapping[ltr])
                    : '?';

                ctx.beginPath();
                ctx.arc(nx, ny, 20, 0, Math.PI * 2);
                ctx.fillStyle = this.state.solved ? '#065f46' : (isLeading ? '#78350f' : '#1e293b');
                ctx.fill();
                ctx.strokeStyle = this.state.solved ? '#10b981' : (isLeading ? '#f59e0b' : '#6366f1');
                ctx.lineWidth = 2;
                ctx.stroke();

                ctx.fillStyle = '#f8fafc';
                ctx.font = '700 12px JetBrains Mono, monospace';
                ctx.fillText(`${ltr}=${digit}`, nx, ny);
            });
        }

        _setupLights() {
            const THREE = global.THREE;
            const ambient = new THREE.AmbientLight(0xdbeafe, 0.72);
            this.scene.add(ambient);

            const keyLight = new THREE.DirectionalLight(0xffffff, 1.05);
            keyLight.position.set(6, 8, 7);
            this.scene.add(keyLight);

            const indigoLight = new THREE.PointLight(0x6366f1, 1.5, 24);
            indigoLight.position.set(-5, 3, 4);
            this.scene.add(indigoLight);

            const cyanLight = new THREE.PointLight(0x06b6d4, 1.3, 24);
            cyanLight.position.set(5, -3, -4);
            this.scene.add(cyanLight);
        }

        _setupStarfield() {
            const THREE = global.THREE;
            const count = 140;
            const positions = new Float32Array(count * 3);
            for (let i = 0; i < count; i++) {
                const rad = 8 + Math.random() * 10;
                const theta = Math.random() * Math.PI * 2;
                const phi = Math.acos(2 * Math.random() - 1);
                positions[i * 3] = rad * Math.sin(phi) * Math.cos(theta);
                positions[i * 3 + 1] = rad * Math.sin(phi) * Math.sin(theta);
                positions[i * 3 + 2] = rad * Math.cos(phi);
            }
            const geo = new THREE.BufferGeometry();
            geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
            const mat = new THREE.PointsMaterial({
                color: 0x818cf8,
                size: 0.06,
                transparent: true,
                opacity: 0.55,
            });
            this.starfield = new THREE.Points(geo, mat);
            this.scene.add(this.starfield);
        }

        _createCubeFaceTexture(title, subtitle, accentColor) {
            const THREE = global.THREE;
            const canvas = document.createElement('canvas');
            canvas.width = 256;
            canvas.height = 256;
            const ctx = canvas.getContext('2d');

            ctx.fillStyle = '#0c1528';
            ctx.fillRect(0, 0, 256, 256);

            const grad = ctx.createLinearGradient(0, 0, 256, 256);
            grad.addColorStop(0, 'rgba(99, 102, 241, 0.28)');
            grad.addColorStop(1, 'rgba(6, 182, 212, 0.16)');
            ctx.fillStyle = grad;
            ctx.fillRect(10, 10, 236, 236);

            ctx.strokeStyle = accentColor;
            ctx.lineWidth = 5;
            ctx.strokeRect(12, 12, 232, 232);

            ctx.fillStyle = '#f8fafc';
            ctx.font = '800 54px JetBrains Mono, monospace';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(title, 128, 108);

            ctx.fillStyle = accentColor;
            ctx.font = '700 24px JetBrains Mono, monospace';
            ctx.fillText(subtitle, 128, 174);

            const tex = new THREE.CanvasTexture(canvas);
            tex.needsUpdate = true;
            return tex;
        }

        _buildLetterCube() {
            const THREE = global.THREE;
            this.cubeGroup = new THREE.Group();

            const boxGeo = new THREE.BoxGeometry(1.42, 1.42, 1.42);
            const materials = this._buildCubeMaterials();
            this.letterCubeMesh = new THREE.Mesh(boxGeo, materials);
            this.letterCubeMesh.userData = { kind: 'cube' };
            this.cubeGroup.add(this.letterCubeMesh);

            const edgesGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(1.48, 1.48, 1.48));
            const edgesMat = new THREE.LineBasicMaterial({
                color: 0x38bdf8,
                transparent: true,
                opacity: 0.75,
            });
            this.cubeEdges = new THREE.LineSegments(edgesGeo, edgesMat);
            this.cubeGroup.add(this.cubeEdges);

            const haloGeo = new THREE.TorusGeometry(1.22, 0.02, 12, 64);
            const haloMat = new THREE.MeshStandardMaterial({
                color: 0x8b5cf6,
                emissive: 0x4f46e5,
                emissiveIntensity: 0.65,
                metalness: 0.7,
                roughness: 0.25,
            });
            this.cubeHalo = new THREE.Mesh(haloGeo, haloMat);
            this.cubeHalo.rotation.x = Math.PI / 2.6;
            this.cubeGroup.add(this.cubeHalo);

            this.scene.add(this.cubeGroup);
        }

        _buildCubeMaterials() {
            const THREE = global.THREE;
            this.cubeFaceTextures.forEach((t) => t.dispose());
            this.cubeFaceTextures = [];

            const letters = this.state.letters;
            const mapping = this.state.mapping || {};
            const solved = this.state.solved;
            const accent = solved ? '#34d399' : '#38bdf8';

            const faces = [];
            for (let i = 0; i < 6; i++) {
                let title = 'CSP';
                let sub = 'MRV+LCV';
                if (i < letters.length) {
                    const ltr = letters[i];
                    const hasVal = mapping[ltr] !== undefined;
                    title = hasVal ? `${ltr}=${mapping[ltr]}` : ltr;
                    sub = this.state.leadingLetters.includes(ltr) ? 'LEAD != 0' : 'DIGIT 0..9';
                } else if (i === 5) {
                    title = solved ? 'VALID' : 'SOLVE';
                    sub = `${letters.length} VARS`;
                }
                const tex = this._createCubeFaceTexture(title, sub, accent);
                this.cubeFaceTextures.push(tex);
                faces.push(new THREE.MeshStandardMaterial({
                    map: tex,
                    roughness: 0.3,
                    metalness: 0.25,
                }));
            }
            return faces;
        }

        _refreshCubeMaterials() {
            if (!this.letterCubeMesh) return;
            const oldMats = Array.isArray(this.letterCubeMesh.material)
                ? this.letterCubeMesh.material
                : [this.letterCubeMesh.material];
            this.letterCubeMesh.material = this._buildCubeMaterials();
            oldMats.forEach((m) => m.dispose());
        }

        _createNodeLabelSprite(letter, digit, isLeading, isSolved) {
            const THREE = global.THREE;
            const canvas = document.createElement('canvas');
            canvas.width = 192;
            canvas.height = 84;
            const ctx = canvas.getContext('2d');

            ctx.fillStyle = 'rgba(8, 13, 26, 0.88)';
            ctx.strokeStyle = isSolved ? '#10b981' : (isLeading ? '#f59e0b' : '#6366f1');
            ctx.lineWidth = 4;
            ctx.fillRect(6, 6, 180, 72);
            ctx.strokeRect(6, 6, 180, 72);

            ctx.fillStyle = '#f8fafc';
            ctx.font = '700 32px JetBrains Mono, monospace';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            const text = digit !== null && digit !== undefined ? `${letter} = ${digit}` : `${letter} : ?`;
            ctx.fillText(text, 96, 42);

            const tex = new THREE.CanvasTexture(canvas);
            tex.needsUpdate = true;
            const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
            const sprite = new THREE.Sprite(mat);
            sprite.scale.set(1.18, 0.52, 1);
            this.disposables.push(tex, mat);
            return sprite;
        }

        _clearGraph() {
            if (!this.graphGroup) return;
            while (this.graphGroup.children.length > 0) {
                this.graphGroup.remove(this.graphGroup.children[0]);
            }
            this.disposables.forEach((item) => {
                if (item && typeof item.dispose === 'function') {
                    item.dispose();
                }
            });
            this.disposables = [];
            this.clickableNodes = [];
            this.nodeMetaMap.clear();
            this.edgeEntries = [];
            this.carryPulseMeshes = [];
        }

        _computeNodePositions(letters) {
            const THREE = global.THREE;
            const positions = new Map();
            const count = Math.max(letters.length, 1);
            const radius = count > 8 ? 3.45 : 3.05;

            letters.forEach((ltr, idx) => {
                const angle = (idx / count) * Math.PI * 2 - Math.PI / 2;
                const yWave = Math.sin(idx * 1.45) * 0.95;
                const x = Math.cos(angle) * radius;
                const z = Math.sin(angle) * radius;
                positions.set(ltr, new THREE.Vector3(x, yWave, z));
            });
            return positions;
        }

        _getColumnsForLetter(letter) {
            const cols = [];
            this.state.columnEquations.forEach((eq, idx) => {
                if (eq.indexOf(letter) !== -1) {
                    cols.push(`C${idx + 1}: ${eq}`);
                }
            });
            return cols;
        }

        rebuildGraph() {
            if (this.fallbackMode) {
                this._drawFallback2D();
                return;
            }

            const THREE = global.THREE;
            this._clearGraph();
            this._refreshCubeMaterials();

            const letters = this.state.letters;
            const positions = this._computeNodePositions(letters);
            const mapping = this.state.mapping || {};
            const solved = this.state.solved;

            // 1. Build letter/digit nodes
            letters.forEach((ltr, idx) => {
                const pos = positions.get(ltr);
                const isLeading = this.state.leadingLetters.includes(ltr);
                const digit = mapping[ltr] !== undefined ? mapping[ltr] : null;
                const baseColor = solved ? 0x10b981 : (isLeading ? 0xf59e0b : 0x6366f1);

                const sphereGeo = new THREE.SphereGeometry(0.32, 24, 24);
                const sphereMat = new THREE.MeshStandardMaterial({
                    color: baseColor,
                    emissive: baseColor,
                    emissiveIntensity: 0.35,
                    metalness: 0.35,
                    roughness: 0.25,
                });
                this.disposables.push(sphereGeo, sphereMat);

                const mesh = new THREE.Mesh(sphereGeo, sphereMat);
                mesh.position.copy(pos);
                mesh.userData = {
                    kind: 'node',
                    letter: ltr,
                    baseY: pos.y,
                    phase: idx * 0.7,
                    baseColor: baseColor,
                };
                this.graphGroup.add(mesh);
                this.clickableNodes.push(mesh);

                // Leading non-zero constraint ring (TorusGeometry, r128 safe)
                if (isLeading) {
                    const ringGeo = new THREE.TorusGeometry(0.45, 0.026, 12, 36);
                    const ringMat = new THREE.MeshStandardMaterial({
                        color: 0xfbbf24,
                        emissive: 0xd97706,
                        emissiveIntensity: 0.55,
                    });
                    this.disposables.push(ringGeo, ringMat);
                    const ring = new THREE.Mesh(ringGeo, ringMat);
                    ring.rotation.x = Math.PI / 2.2;
                    mesh.add(ring);
                }

                // Floating Sprite badge
                const sprite = this._createNodeLabelSprite(ltr, digit, isLeading, solved);
                sprite.position.set(0, 0.62, 0);
                mesh.add(sprite);

                this.nodeMetaMap.set(ltr, {
                    letter: ltr,
                    digit: digit,
                    isLeading: isLeading,
                    domain: digit !== null ? `{${digit}}` : (isLeading ? '{1..9}' : '{0..9}'),
                    columns: this._getColumnsForLetter(ltr),
                    mesh: mesh,
                });
            });

            // 2. Build word constraint edges (AllDifferent / word adjacency)
            const words = [...this.state.operands, this.state.result];
            const addedPairs = new Set();
            words.forEach((word) => {
                for (let i = 0; i < word.length - 1; i++) {
                    const a = word[i];
                    const b = word[i + 1];
                    if (a === b) continue;
                    const pairKey = [a, b].sort().join('-');
                    if (addedPairs.has(pairKey)) continue;
                    addedPairs.add(pairKey);

                    const pA = positions.get(a);
                    const pB = positions.get(b);
                    if (!pA || !pB) continue;

                    const edgeGeo = new THREE.BufferGeometry().setFromPoints([pA, pB]);
                    const edgeMat = new THREE.LineBasicMaterial({
                        color: 0x475569,
                        transparent: true,
                        opacity: 0.48,
                    });
                    this.disposables.push(edgeGeo, edgeMat);
                    const line = new THREE.Line(edgeGeo, edgeMat);
                    this.graphGroup.add(line);
                    this.edgeEntries.push({ letters: [a, b], line: line, isCarry: false });
                }
            });

            // 3. Build curved column carry links & signal pulses
            const maxLen = Math.max(
                this.state.result.length,
                ...this.state.operands.map((o) => o.length)
            );
            for (let c = 0; c < maxLen; c++) {
                const resChar = c < this.state.result.length
                    ? this.state.result[this.state.result.length - 1 - c]
                    : null;
                const opChars = this.state.operands
                    .filter((op) => c < op.length)
                    .map((op) => op[op.length - 1 - c]);

                if (!resChar) continue;
                const pTarget = positions.get(resChar);
                if (!pTarget) continue;

                opChars.forEach((opChar) => {
                    if (opChar === resChar) return;
                    const pSrc = positions.get(opChar);
                    if (!pSrc) return;

                    const mid = pSrc.clone().add(pTarget).multiplyScalar(0.5);
                    mid.y += 0.75 + c * 0.12;
                    const curve = new THREE.QuadraticBezierCurve3(pSrc, mid, pTarget);
                    const pts = curve.getPoints(20);
                    const arcGeo = new THREE.BufferGeometry().setFromPoints(pts);
                    const arcMat = new THREE.LineBasicMaterial({
                        color: 0x06b6d4,
                        transparent: true,
                        opacity: 0.55,
                    });
                    this.disposables.push(arcGeo, arcMat);
                    const arcLine = new THREE.Line(arcGeo, arcMat);
                    this.graphGroup.add(arcLine);
                    this.edgeEntries.push({
                        letters: [opChar, resChar],
                        colIndex: c,
                        line: arcLine,
                        isCarry: true,
                    });

                    // Carry pulse particle
                    const pulseGeo = new THREE.SphereGeometry(0.065, 10, 10);
                    const pulseMat = new THREE.MeshBasicMaterial({
                        color: solved ? 0x34d399 : 0x38bdf8,
                        transparent: true,
                        opacity: 0.9,
                    });
                    this.disposables.push(pulseGeo, pulseMat);
                    const pulseMesh = new THREE.Mesh(pulseGeo, pulseMat);
                    pulseMesh.position.copy(pSrc);
                    this.graphGroup.add(pulseMesh);
                    this.carryPulseMeshes.push({
                        mesh: pulseMesh,
                        curve: curve,
                        colIndex: c,
                        offset: (c * 0.21) % 1,
                    });
                });
            }

            this._applyHighlightState();
        }

        setPuzzleState(puzzleData) {
            if (!puzzleData) return;
            this.state.expression = puzzleData.expression || this.state.expression;
            this.state.operands = puzzleData.operands || this.state.operands;
            this.state.result = puzzleData.result || this.state.result;
            this.state.letters = puzzleData.letters || this.state.letters;
            this.state.leadingLetters = puzzleData.leading_letters || [];
            this.state.columnEquations = puzzleData.column_equations || [];
            this.state.mapping = puzzleData.mapping || null;
            this.state.solved = Boolean(puzzleData.solved && puzzleData.mapping);
            this.selectedLetter = null;

            if (this.state.solved && !this.reducedMotion) {
                this.solvePulse = 1.0;
            }
            this.rebuildGraph();
        }

        highlightColumn(colIndex) {
            this.state.activeColumnIndex = colIndex;
            this.selectedLetter = null;
            this._applyHighlightState();
        }

        triggerCarryWave() {
            if (this.fallbackMode) return;
            this.carryWaveActive = true;
            this.carryWaveProgress = 0;
        }

        resetCamera() {
            this.camState.targetTheta = 0.45;
            this.camState.targetPhi = 1.18;
            this.camState.targetRadius = 8.6;
            if (this.reducedMotion) {
                this.camState.theta = this.camState.targetTheta;
                this.camState.phi = this.camState.targetPhi;
                this.camState.radius = this.camState.targetRadius;
                this._applyCameraSpherical();
            }
        }

        setReducedMotion(flag) {
            this.userMotionOverride = Boolean(flag);
            this.reducedMotion = this.userMotionOverride;
            this.onMotionChange(this.reducedMotion);
        }

        toggleReducedMotion() {
            this.setReducedMotion(!this.reducedMotion);
            return this.reducedMotion;
        }

        _applyHighlightState() {
            const activeCol = this.state.activeColumnIndex;
            const selected = this.selectedLetter;

            this.clickableNodes.forEach((mesh) => {
                const ltr = mesh.userData.letter;
                const mat = mesh.material;
                let active = true;

                if (selected) {
                    active = ltr === selected;
                } else if (activeCol >= 0 && activeCol < this.state.columnEquations.length) {
                    active = this.state.columnEquations[activeCol].indexOf(ltr) !== -1;
                }

                mat.emissiveIntensity = active ? 0.65 : 0.14;
                mat.opacity = active ? 1.0 : 0.42;
                mat.transparent = !active;
            });

            this.edgeEntries.forEach((edge) => {
                let highlighted = false;
                if (selected && edge.letters.includes(selected)) {
                    highlighted = true;
                } else if (activeCol >= 0 && edge.colIndex === activeCol) {
                    highlighted = true;
                }

                if (edge.isCarry) {
                    edge.line.material.color.setHex(highlighted ? 0xf59e0b : 0x06b6d4);
                    edge.line.material.opacity = highlighted ? 0.95 : 0.38;
                } else {
                    edge.line.material.color.setHex(highlighted ? 0xa5b4fc : 0x475569);
                    edge.line.material.opacity = highlighted ? 0.85 : 0.35;
                }
            });
        }

        _applyCameraSpherical() {
            if (!this.camera) return;
            const { theta, phi, radius } = this.camState;
            const sinPhi = Math.sin(phi);
            this.camera.position.set(
                radius * sinPhi * Math.sin(theta),
                radius * Math.cos(phi),
                radius * sinPhi * Math.cos(theta)
            );
            this.camera.lookAt(0, 0, 0);
        }

        _bindEvents() {
            const dom = this.renderer.domElement;

            const updateNDC = (clientX, clientY) => {
                const rect = dom.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return;
                this.pointer.ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
                this.pointer.ndcY = -((clientY - rect.top) / rect.height) * 2 + 1;
                this.mouseVec.set(this.pointer.ndcX, this.pointer.ndcY);
            };

            dom.addEventListener('pointerdown', (e) => {
                this.pointer.isDragging = true;
                this.pointer.lastX = e.clientX;
                this.pointer.lastY = e.clientY;
                this.pointer.downX = e.clientX;
                this.pointer.downY = e.clientY;
                updateNDC(e.clientX, e.clientY);
            });

            window.addEventListener('pointermove', (e) => {
                updateNDC(e.clientX, e.clientY);
                if (!this.pointer.isDragging) return;

                const dx = e.clientX - this.pointer.lastX;
                const dy = e.clientY - this.pointer.lastY;
                this.pointer.lastX = e.clientX;
                this.pointer.lastY = e.clientY;

                this.camState.targetTheta -= dx * 0.008;
                this.camState.targetPhi = Math.max(
                    0.32,
                    Math.min(Math.PI - 0.32, this.camState.targetPhi - dy * 0.007)
                );

                if (this.reducedMotion) {
                    this.camState.theta = this.camState.targetTheta;
                    this.camState.phi = this.camState.targetPhi;
                    this._applyCameraSpherical();
                }
            });

            window.addEventListener('pointerup', (e) => {
                if (!this.pointer.isDragging) return;
                this.pointer.isDragging = false;

                const moved = Math.hypot(
                    e.clientX - this.pointer.downX,
                    e.clientY - this.pointer.downY
                );
                if (moved < 6) {
                    this._handleRaycastClick(e.clientX, e.clientY);
                }
            });

            dom.addEventListener('pointerleave', () => {
                this.pointer.ndcX = 99;
                this.pointer.ndcY = 99;
                this.mouseVec.set(99, 99);
            });

            dom.addEventListener('wheel', (e) => {
                e.preventDefault();
                this.camState.targetRadius = Math.max(
                    4.4,
                    Math.min(14.5, this.camState.targetRadius + e.deltaY * 0.0055)
                );
                if (this.reducedMotion) {
                    this.camState.radius = this.camState.targetRadius;
                    this._applyCameraSpherical();
                }
            }, { passive: false });

            // Touch pinch zoom
            dom.addEventListener('touchstart', (e) => {
                if (e.touches.length === 2) {
                    this.pointer.pinchDist = Math.hypot(
                        e.touches[0].clientX - e.touches[1].clientX,
                        e.touches[0].clientY - e.touches[1].clientY
                    );
                }
            }, { passive: true });

            dom.addEventListener('touchmove', (e) => {
                if (e.touches.length === 2) {
                    const dist = Math.hypot(
                        e.touches[0].clientX - e.touches[1].clientX,
                        e.touches[0].clientY - e.touches[1].clientY
                    );
                    const delta = this.pointer.pinchDist - dist;
                    this.pointer.pinchDist = dist;
                    this.camState.targetRadius = Math.max(
                        4.4,
                        Math.min(14.5, this.camState.targetRadius + delta * 0.02)
                    );
                }
            }, { passive: true });

            this._handleResize = () => {
                if (this.fallbackMode) {
                    this._drawFallback2D();
                    return;
                }
                const rect = this._getContainerSize();
                this.camera.aspect = rect.width / rect.height;
                this.camera.updateProjectionMatrix();
                this.renderer.setSize(rect.width, rect.height);
            };

            window.addEventListener('resize', this._handleResize);
            if (typeof global.ResizeObserver !== 'undefined') {
                this.resizeObserver = new global.ResizeObserver(this._handleResize);
                this.resizeObserver.observe(this.container);
            }

            if (this.motionQuery && typeof this.motionQuery.addEventListener === 'function') {
                this.motionQuery.addEventListener('change', (ev) => {
                    if (this.userMotionOverride === null) {
                        this.reducedMotion = ev.matches;
                        this.onMotionChange(this.reducedMotion);
                    }
                });
            }
        }

        _handleRaycastClick(clientX, clientY) {
            if (!this.raycaster || !this.camera) return;
            const rect = this.renderer.domElement.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return;

            this.mouseVec.set(
                ((clientX - rect.left) / rect.width) * 2 - 1,
                -((clientY - rect.top) / rect.height) * 2 + 1
            );
            this.raycaster.setFromCamera(this.mouseVec, this.camera);
            const hits = this.raycaster.intersectObjects(this.clickableNodes, false);

            if (hits.length > 0) {
                const ltr = hits[0].object.userData.letter;
                this.selectedLetter = this.selectedLetter === ltr ? null : ltr;
                this.state.activeColumnIndex = -1;
                this._applyHighlightState();
                this.onNodeInspect(this.selectedLetter ? this.nodeMetaMap.get(this.selectedLetter) : null);
            } else if (this.selectedLetter) {
                this.selectedLetter = null;
                this._applyHighlightState();
                this.onNodeInspect(null);
            }
        }

        _startLoop() {
            const clock = new global.THREE.Clock();

            const tick = () => {
                this.animFrameId = window.requestAnimationFrame(tick);
                const dt = Math.min(clock.getDelta(), 0.05);
                const elapsed = clock.elapsedTime;

                if (!this.reducedMotion) {
                    // Smooth camera damping
                    this.camState.theta += (this.camState.targetTheta - this.camState.theta) * 0.12;
                    this.camState.phi += (this.camState.targetPhi - this.camState.phi) * 0.12;
                    this.camState.radius += (this.camState.targetRadius - this.camState.radius) * 0.12;

                    if (!this.pointer.isDragging) {
                        this.camState.targetTheta += dt * 0.12;
                    }
                    this._applyCameraSpherical();

                    // Letter-cube animation & solve pulse
                    if (this.cubeGroup) {
                        const spinBoost = this.solvePulse > 0 ? this.solvePulse * 4.2 : 0;
                        this.cubeGroup.rotation.y += dt * (0.45 + spinBoost);
                        this.cubeGroup.rotation.x = Math.sin(elapsed * 0.7) * 0.22;
                        const s = 1 + this.solvePulse * 0.18;
                        this.cubeGroup.scale.set(s, s, s);
                        if (this.cubeHalo) {
                            this.cubeHalo.rotation.z += dt * 0.75;
                        }
                    }

                    if (this.solvePulse > 0) {
                        this.solvePulse = Math.max(0, this.solvePulse - dt * 1.1);
                    }

                    // Subtle float on letter nodes
                    this.clickableNodes.forEach((mesh) => {
                        mesh.position.y = mesh.userData.baseY + Math.sin(elapsed * 1.5 + mesh.userData.phase) * 0.08;
                    });

                    // Carry signal particles along Bezier arcs
                    if (this.carryWaveActive) {
                        this.carryWaveProgress += dt * 0.65;
                        if (this.carryWaveProgress >= 1.2) {
                            this.carryWaveActive = false;
                        }
                    }

                    this.carryPulseMeshes.forEach((item) => {
                        const t = this.carryWaveActive
                            ? Math.max(0, Math.min(1, this.carryWaveProgress - item.colIndex * 0.15))
                            : (elapsed * 0.28 + item.offset) % 1;
                        item.mesh.position.copy(item.curve.getPoint(t));
                    });

                    if (this.starfield) {
                        this.starfield.rotation.y = elapsed * 0.025;
                    }
                }

                // Hover raycast
                if (this.raycaster && Math.abs(this.pointer.ndcX) <= 1 && Math.abs(this.pointer.ndcY) <= 1) {
                    this.raycaster.setFromCamera(this.mouseVec, this.camera);
                    const hits = this.raycaster.intersectObjects(this.clickableNodes, false);
                    const hitObj = hits.length > 0 ? hits[0].object : null;

                    if (this.hoveredObj && this.hoveredObj !== hitObj) {
                        this.hoveredObj.scale.set(1, 1, 1);
                    }
                    this.hoveredObj = hitObj;

                    if (hitObj) {
                        hitObj.scale.set(1.22, 1.22, 1.22);
                        this.renderer.domElement.style.cursor = 'pointer';
                        if (!this.selectedLetter) {
                            this.onNodeInspect(this.nodeMetaMap.get(hitObj.userData.letter));
                        }
                    } else {
                        this.renderer.domElement.style.cursor = this.pointer.isDragging ? 'grabbing' : 'grab';
                        if (!this.selectedLetter) {
                            this.onNodeInspect(null);
                        }
                    }
                }

                this.renderer.render(this.scene, this.camera);
            };

            tick();
        }
    }

    global.CryptarithmeticScene3D = CryptarithmeticScene3D;
})(window);
