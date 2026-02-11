(function () {
    'use strict';

    const COLORS = {
        healthy: '#22c55e',
        degraded: '#eab308',
        unhealthy: '#ef4444',
        pending: '#6b7280',
    };

    let services = {};
    let selectedNode = null;
    let events = [];
    let svg, linkGroup, nodeGroup, width, height;
    let nodePositions = {};     // { id: { x, y } } — frozen positions
    let layoutDone = false;
    let currentNodeKeys = '';

    // =========================================================================
    //  GRAPH THEORY
    // =========================================================================

    // Build adjacency: who does `name` depend on?
    function depsOf(name) {
        const svc = services[name];
        return (svc && svc.dependencies) ? svc.dependencies.filter(d => services[d]) : [];
    }

    // Reverse: who depends on `name`? (upstream / consumers)
    function dependentsOf(name) {
        const out = [];
        for (const [n, svc] of Object.entries(services)) {
            if (svc.dependencies && svc.dependencies.includes(name)) out.push(n);
        }
        return out;
    }

    // Transitive blast radius: if `name` goes down, how many services are impacted?
    // Walks UP the dependency graph (to dependents of dependents)
    function blastRadius(name) {
        const visited = new Set();
        const queue = [name];
        while (queue.length > 0) {
            const n = queue.shift();
            for (const dep of dependentsOf(n)) {
                if (!visited.has(dep)) {
                    visited.add(dep);
                    queue.push(dep);
                }
            }
        }
        return visited; // set of all impacted service names (excluding self)
    }

    // Dependency depth: longest chain from this node down to a leaf
    function depthOf(name, memo = {}) {
        if (memo[name] !== undefined) return memo[name];
        const deps = depsOf(name);
        if (deps.length === 0) { memo[name] = 0; return 0; }
        let max = 0;
        for (const d of deps) max = Math.max(max, depthOf(d, memo) + 1);
        memo[name] = max;
        return max;
    }

    // Is this node a single point of failure?
    // True if removing it would disconnect at least one dependent from ALL its deps
    function isCritical(name) {
        const up = dependentsOf(name);
        for (const consumer of up) {
            const otherDeps = depsOf(consumer).filter(d => d !== name);
            // If this consumer has no other deps, `name` is critical for it
            if (otherDeps.length === 0) return true;
        }
        return false;
    }

    // Cascade: which services are actually DOWN because of a down dependency?
    function cascadeImpacted() {
        const down = new Set();
        for (const [n, svc] of Object.entries(services)) {
            if (svc.status === 'unhealthy') down.add(n);
        }
        // A service is cascade-impacted if ALL its deps are down
        // (simplified: if ANY critical dep is down)
        const impacted = new Set();
        for (const [n, svc] of Object.entries(services)) {
            if (down.has(n)) continue;
            const deps = depsOf(n);
            for (const d of deps) {
                if (down.has(d)) { impacted.add(n); break; }
            }
        }
        return impacted;
    }

    // =========================================================================
    //  INIT
    // =========================================================================
    function init() {
        setupGraph();
        fetchInitialState();
        connectWebSocket();
        document.getElementById('panel-close').addEventListener('click', closePanel);
        window.addEventListener('resize', onResize);
    }

    // =========================================================================
    //  LAYOUT — compute once, freeze forever
    // =========================================================================
    function computeLayout(svcMap) {
        const names = Object.keys(svcMap);
        const margin = 70;

        // Compute layers (hierarchical depth)
        const depBy = {};
        const depsMap = {};
        names.forEach(n => {
            depBy[n] = [];
            depsMap[n] = (svcMap[n].dependencies || []).filter(d => svcMap[d]);
        });
        names.forEach(n => depsMap[n].forEach(d => depBy[d].push(n)));

        const layer = {};
        const roots = names.filter(n => depBy[n].length === 0);
        const queue = roots.length > 0 ? roots : [...names];
        queue.forEach(n => layer[n] = 0);

        let q = [...queue];
        while (q.length > 0) {
            const next = [];
            for (const n of q) {
                for (const dep of depsMap[n]) {
                    const nl = layer[n] + 1;
                    if (layer[dep] === undefined || nl > layer[dep]) {
                        layer[dep] = nl;
                        next.push(dep);
                    }
                }
            }
            q = next;
        }
        names.forEach(n => { if (layer[n] === undefined) layer[n] = 0; });

        const maxLayer = Math.max(...Object.values(layer), 1);

        // Group by layer
        const groups = {};
        names.forEach(n => {
            const l = layer[n];
            if (!groups[l]) groups[l] = [];
            groups[l].push(n);
        });

        // Position: Y by layer, X evenly spaced within layer
        const positions = {};
        for (const [l, members] of Object.entries(groups)) {
            const layerNum = parseInt(l);
            const y = margin + (layerNum / maxLayer) * (height - margin * 2);
            const xStep = (width - margin * 2) / (members.length + 1);
            members.forEach((n, i) => {
                positions[n] = {
                    x: margin + xStep * (i + 1),
                    y: y,
                };
            });
        }

        return positions;
    }

    // =========================================================================
    //  GRAPH SETUP
    // =========================================================================
    function setupGraph() {
        const container = document.getElementById('graph');
        width = container.clientWidth;
        height = container.clientHeight;

        svg = d3.select('#graph')
            .append('svg')
            .attr('width', width)
            .attr('height', height);

        const defs = svg.append('defs');

        ['healthy', 'degraded', 'unhealthy', 'pending'].forEach(status => {
            defs.append('marker')
                .attr('id', 'arrow-' + status)
                .attr('viewBox', '0 -4 8 8')
                .attr('refX', 32)
                .attr('refY', 0)
                .attr('markerWidth', 5)
                .attr('markerHeight', 5)
                .attr('orient', 'auto')
                .append('path')
                .attr('d', 'M0,-4L8,0L0,4')
                .attr('fill', COLORS[status] + '80');
        });

        // Layer labels group
        svg.append('g').attr('class', 'layer-labels');

        linkGroup = svg.append('g').attr('class', 'links');
        nodeGroup = svg.append('g').attr('class', 'nodes');
    }

    function onResize() {
        const container = document.getElementById('graph');
        width = container.clientWidth;
        height = container.clientHeight;
        svg.attr('width', width).attr('height', height);
        // Recompute layout on resize
        if (Object.keys(services).length > 0) {
            nodePositions = computeLayout(services);
            renderPositions();
        }
    }

    // =========================================================================
    //  RENDER — no simulation, just place things
    // =========================================================================
    function render(svcMap) {
        services = svcMap;

        // Check topology change
        const nodeKeys = Object.keys(svcMap).sort().join(',');
        const topologyChanged = nodeKeys !== currentNodeKeys;
        currentNodeKeys = nodeKeys;

        // Recompute layout only on topology change
        if (topologyChanged || !layoutDone) {
            nodePositions = computeLayout(svcMap);
            layoutDone = true;
        }

        const cascaded = cascadeImpacted();

        // Build links + nodes data
        const names = new Set(Object.keys(svcMap));
        const links = [];
        const nodes = [];

        for (const [name, svc] of Object.entries(svcMap)) {
            const br = blastRadius(name);
            const crit = isCritical(name);
            const pos = nodePositions[name] || { x: width / 2, y: height / 2 };
            const nDependents = dependentsOf(name).length;

            nodes.push({
                id: name,
                status: svc.status,
                type: svc.type,
                latencyMs: svc.latency_ms || 0,
                uptimePct: svc.uptime_pct || 0,
                totalChecks: svc.total_checks || 0,
                dependencies: svc.dependencies || [],
                radius: Math.min(30, 18 + nDependents * 3),
                x: pos.x,
                y: pos.y,
                blastRadius: br.size,
                isCritical: crit,
                isCascaded: cascaded.has(name),
            });

            if (svc.dependencies) {
                for (const dep of svc.dependencies) {
                    if (names.has(dep)) {
                        links.push({
                            source: name,
                            target: dep,
                            targetStatus: svcMap[dep].status,
                        });
                    }
                }
            }
        }

        // --- LINKS ---
        const link = linkGroup.selectAll('.link')
            .data(links, d => (d.source.id || d.source) + '-' + (d.target.id || d.target));

        link.exit().remove();

        const linkEnter = link.enter()
            .append('line')
            .attr('class', 'link');

        const linkMerge = linkEnter.merge(link);
        linkMerge.each(function (d) {
            const ts = d.targetStatus || 'pending';
            const srcPos = nodePositions[d.source.id || d.source] || nodePositions[d.source];
            const tgtPos = nodePositions[d.target.id || d.target] || nodePositions[d.target];

            d3.select(this)
                .attr('class', 'link active link-' + ts)
                .attr('marker-end', 'url(#arrow-' + ts + ')')
                .attr('x1', srcPos ? srcPos.x : 0)
                .attr('y1', srcPos ? srcPos.y : 0)
                .attr('x2', tgtPos ? tgtPos.x : 0)
                .attr('y2', tgtPos ? tgtPos.y : 0);
        });

        // --- NODES ---
        const node = nodeGroup.selectAll('.node')
            .data(nodes, d => d.id);

        node.exit().remove();

        const nodeEnter = node.enter()
            .append('g')
            .attr('class', d => 'node ' + d.status)
            .attr('transform', d => 'translate(' + d.x + ',' + d.y + ')')
            .on('click', (event, d) => openPanel(d))
            .call(d3.drag()
                .on('start', function () {})
                .on('drag', function (event, d) {
                    d.x = event.x;
                    d.y = event.y;
                    nodePositions[d.id] = { x: d.x, y: d.y };
                    d3.select(this).attr('transform', 'translate(' + d.x + ',' + d.y + ')');
                    renderPositions();
                })
                .on('end', function () {}));

        // Glow
        nodeEnter.append('circle')
            .attr('class', 'glow')
            .attr('fill', 'none')
            .attr('stroke-opacity', 0.15)
            .attr('stroke-width', 8);

        // Main circle
        nodeEnter.append('circle')
            .attr('class', 'main-circle')
            .attr('stroke-width', 2);

        // Uptime arc track
        nodeEnter.append('path')
            .attr('class', 'uptime-track')
            .attr('fill', 'none')
            .attr('stroke', '#ffffff08')
            .attr('stroke-width', 3);

        // Uptime arc
        nodeEnter.append('path')
            .attr('class', 'uptime-arc')
            .attr('fill', 'none')
            .attr('stroke-width', 3)
            .attr('stroke-linecap', 'round');

        // Type badge
        nodeEnter.append('text')
            .attr('class', 'type-icon')
            .attr('dy', '1');

        // Name label
        nodeEnter.append('text')
            .attr('class', 'label');

        // Latency label
        nodeEnter.append('text')
            .attr('class', 'latency-label');

        // Blast radius badge
        nodeEnter.append('g')
            .attr('class', 'blast-badge');

        // Critical indicator
        nodeEnter.append('text')
            .attr('class', 'critical-icon');

        // --- UPDATE ALL ---
        const nodeMerge = nodeEnter.merge(node);

        nodeMerge.attr('class', d => {
            let cls = 'node ' + d.status;
            if (selectedNode === d.id) cls += ' selected';
            if (d.isCascaded && d.status !== 'unhealthy') cls += ' cascaded';
            return cls;
        });

        // Position (no transition — instant / already placed)
        nodeMerge.attr('transform', d => 'translate(' + d.x + ',' + d.y + ')');

        nodeMerge.select('circle.glow')
            .attr('r', d => d.radius + 10)
            .transition().duration(400)
            .attr('stroke', d => COLORS[d.status]);

        nodeMerge.select('circle.main-circle')
            .attr('r', d => d.radius)
            .transition().duration(400)
            .attr('fill', d => COLORS[d.status] + '18')
            .attr('stroke', d => COLORS[d.status]);

        nodeMerge.select('.uptime-track')
            .attr('d', d => arcPath(d.radius + 6, 1));

        nodeMerge.select('.uptime-arc')
            .transition().duration(400)
            .attr('d', d => arcPath(d.radius + 6, d.totalChecks > 0 ? d.uptimePct / 100 : 0))
            .attr('stroke', d => COLORS[d.status]);

        nodeMerge.select('.type-icon')
            .text(d => d.type === 'http' ? 'H' : 'T');

        nodeMerge.select('.label')
            .attr('dy', d => d.radius + 14)
            .text(d => d.id);

        nodeMerge.select('.latency-label')
            .attr('dy', d => d.radius + 25)
            .text(d => {
                if (d.status === 'healthy' || d.status === 'degraded') return d.latencyMs.toFixed(0) + 'ms';
                return d.status === 'pending' ? '...' : 'down';
            });

        // Blast radius badge (top-right of node)
        nodeMerge.select('.blast-badge').each(function (d) {
            const g = d3.select(this);
            g.selectAll('*').remove();
            if (d.blastRadius > 0) {
                g.attr('transform', 'translate(' + (d.radius - 2) + ',' + (-d.radius + 2) + ')');
                g.append('circle')
                    .attr('r', 8)
                    .attr('fill', d.blastRadius >= 3 ? '#ef4444' : '#f97316')
                    .attr('opacity', 0.9);
                g.append('text')
                    .attr('text-anchor', 'middle')
                    .attr('dy', '3.5')
                    .attr('fill', '#fff')
                    .attr('font-size', '9px')
                    .attr('font-weight', '700')
                    .text(d.blastRadius);
            }
        });

        // Critical node indicator
        nodeMerge.select('.critical-icon')
            .attr('dy', d => -(d.radius + 14))
            .attr('text-anchor', 'middle')
            .attr('font-size', '10px')
            .attr('fill', '#f97316')
            .attr('font-weight', '700')
            .attr('letter-spacing', '0.05em')
            .text(d => d.isCritical ? 'SPOF' : '');

        updateStats(svcMap);
        updatePanel();
    }

    // Re-render just positions (for drag)
    function renderPositions() {
        linkGroup.selectAll('.link').each(function (d) {
            const srcPos = nodePositions[d.source.id || d.source] || nodePositions[d.source];
            const tgtPos = nodePositions[d.target.id || d.target] || nodePositions[d.target];
            if (srcPos && tgtPos) {
                d3.select(this)
                    .attr('x1', srcPos.x).attr('y1', srcPos.y)
                    .attr('x2', tgtPos.x).attr('y2', tgtPos.y);
            }
        });
    }

    // Arc path for uptime ring
    function arcPath(radius, pct) {
        if (pct <= 0) return 'M0,0';
        const startAngle = -Math.PI * 0.75;
        const totalAngle = Math.PI * 1.5;
        const endAngle = startAngle + totalAngle * Math.min(pct, 0.999);
        const x1 = Math.cos(startAngle) * radius;
        const y1 = Math.sin(startAngle) * radius;
        const x2 = Math.cos(endAngle) * radius;
        const y2 = Math.sin(endAngle) * radius;
        const largeArc = (endAngle - startAngle) > Math.PI ? 1 : 0;
        return 'M' + x1 + ',' + y1 + 'A' + radius + ',' + radius + ',0,' + largeArc + ',1,' + x2 + ',' + y2;
    }

    // =========================================================================
    //  STATS
    // =========================================================================
    function updateStats(svcMap) {
        let healthy = 0, degraded = 0, unhealthy = 0;
        for (const svc of Object.values(svcMap)) {
            if (svc.status === 'healthy') healthy++;
            else if (svc.status === 'degraded') degraded++;
            else unhealthy++;
        }
        document.getElementById('stat-healthy').textContent = healthy + ' healthy';
        document.getElementById('stat-degraded').textContent = degraded + ' degraded';
        document.getElementById('stat-unhealthy').textContent = unhealthy + ' unhealthy';

        updateInsights(svcMap, healthy, degraded, unhealthy);
    }

    // =========================================================================
    //  INSIGHTS — actionable recommendations from graph theory
    // =========================================================================
    function updateInsights(svcMap, healthy, degraded, unhealthy) {
        const total = healthy + degraded + unhealthy;
        const healthPct = total > 0 ? Math.round((healthy / total) * 100) : 0;

        // Health score
        const pctEl = document.getElementById('health-pct');
        pctEl.textContent = healthPct + '%';
        if (healthPct >= 80) {
            pctEl.style.color = 'var(--healthy)';
        } else if (healthPct >= 50) {
            pctEl.style.color = 'var(--degraded)';
        } else {
            pctEl.style.color = 'var(--unhealthy)';
        }

        const insights = [];
        const names = Object.keys(svcMap);

        // 1. Find down services sorted by blast radius (fix priority)
        const downServices = names
            .filter(n => svcMap[n].status === 'unhealthy')
            .map(n => ({ name: n, br: blastRadius(n), spof: isCritical(n), depth: depthOf(n) }))
            .sort((a, b) => b.br.size - a.br.size);

        downServices.forEach((svc, i) => {
            const impactNames = [...svc.br].slice(0, 4);
            const moreCount = svc.br.size - impactNames.length;
            let detail = svc.br.size > 0
                ? 'Impacts <strong>' + impactNames.join(', ') + (moreCount > 0 ? ' +' + moreCount + ' more' : '') + '</strong>'
                : 'Leaf node — no cascading impact';
            if (svc.spof) detail += ' &middot; Single Point of Failure';

            insights.push({
                severity: 'critical',
                tag: 'Fix #' + (i + 1),
                title: 'Restore ' + svc.name,
                detail: detail,
                node: svc.name,
            });
        });

        // 2. Cascade warnings — healthy services at risk
        const cascaded = cascadeImpacted();
        if (cascaded.size > 0) {
            const atRisk = [...cascaded];
            insights.push({
                severity: 'warning',
                tag: 'Cascade Risk',
                title: atRisk.length + ' service' + (atRisk.length > 1 ? 's' : '') + ' at risk',
                detail: '<strong>' + atRisk.slice(0, 5).join(', ') + '</strong>' +
                    (atRisk.length > 5 ? ' +' + (atRisk.length - 5) + ' more' : '') +
                    ' depend on a down service',
                node: atRisk[0],
            });
        }

        // 3. SPOF warnings for healthy critical nodes
        const healthySpofs = names
            .filter(n => svcMap[n].status === 'healthy' && isCritical(n))
            .map(n => ({ name: n, br: blastRadius(n) }))
            .sort((a, b) => b.br.size - a.br.size);

        if (healthySpofs.length > 0) {
            insights.push({
                severity: 'warning',
                tag: 'SPOF Alert',
                title: healthySpofs.length + ' single point' + (healthySpofs.length > 1 ? 's' : '') + ' of failure',
                detail: '<strong>' + healthySpofs.map(s => s.name).slice(0, 4).join(', ') + '</strong>' +
                    ' — add redundancy to reduce risk',
                node: healthySpofs[0].name,
            });
        }

        // 4. Deepest dependency chain
        const depthMemo = {};
        let maxDepthName = names[0];
        let maxDepth = 0;
        names.forEach(n => {
            const d = depthOf(n, depthMemo);
            if (d > maxDepth) { maxDepth = d; maxDepthName = n; }
        });
        if (maxDepth >= 3) {
            insights.push({
                severity: 'info',
                tag: 'Deep Chain',
                title: maxDepth + '-level dependency chain',
                detail: '<strong>' + maxDepthName + '</strong> has the deepest chain — failures here take longest to diagnose',
                node: maxDepthName,
            });
        }

        // 5. Highest blast radius (overall, even if healthy)
        const highestBR = names
            .map(n => ({ name: n, br: blastRadius(n).size }))
            .sort((a, b) => b.br - a.br)[0];
        if (highestBR && highestBR.br >= 3 && svcMap[highestBR.name].status === 'healthy') {
            insights.push({
                severity: 'info',
                tag: 'Highest Impact',
                title: highestBR.name + ' affects ' + highestBR.br + ' services',
                detail: 'Highest blast radius in the system — prioritize monitoring',
                node: highestBR.name,
            });
        }

        // 6. All clear
        if (unhealthy === 0 && degraded === 0) {
            insights.push({
                severity: 'ok',
                tag: 'All Systems',
                title: 'All ' + total + ' services operational',
                detail: 'No action required',
                node: null,
            });
        }

        // Render
        const body = document.getElementById('insights-body');
        body.innerHTML = insights.map(ins =>
            '<div class="insight-card severity-' + ins.severity + '"' +
            (ins.node ? ' data-node="' + ins.node + '"' : '') + '>' +
            '<div class="insight-tag ' + ins.severity + '">' + ins.tag + '</div>' +
            '<div class="insight-title">' + ins.title + '</div>' +
            '<div class="insight-detail">' + ins.detail + '</div>' +
            '</div>'
        ).join('');

        // Click insight → highlight node on graph
        body.querySelectorAll('.insight-card[data-node]').forEach(card => {
            card.addEventListener('click', () => {
                const nodeName = card.getAttribute('data-node');
                highlightNode(nodeName);
            });
        });
    }

    function highlightNode(name) {
        selectedNode = name;
        document.getElementById('panel').classList.remove('hidden');
        updatePanel();
        // Flash the node
        nodeGroup.selectAll('.node').each(function (d) {
            if (d.id === name) {
                d3.select(this).select('circle.main-circle')
                    .transition().duration(150).attr('stroke-width', 5)
                    .transition().duration(300).attr('stroke-width', 2);
            }
        });
    }

    // =========================================================================
    //  PANEL
    // =========================================================================
    function openPanel(d) {
        selectedNode = d.id;
        document.getElementById('panel').classList.remove('hidden');
        updatePanel();
    }

    function closePanel() {
        selectedNode = null;
        document.getElementById('panel').classList.add('hidden');
    }

    function updatePanel() {
        if (!selectedNode || !services[selectedNode]) return;
        const svc = services[selectedNode];
        const name = selectedNode;

        document.getElementById('panel-name').textContent = name;

        const statusEl = document.getElementById('panel-status');
        statusEl.textContent = svc.status;
        statusEl.className = 'panel-value ' + svc.status;

        document.getElementById('panel-latency').textContent =
            svc.status !== 'pending' ? (svc.latency_ms || 0).toFixed(1) + ' ms' : '—';

        document.getElementById('panel-uptime').textContent =
            svc.total_checks > 0 ? svc.uptime_pct.toFixed(1) + '%' : '—';

        document.getElementById('panel-checks').textContent =
            svc.total_checks + ' / ' + svc.failed_checks + ' failed';

        document.getElementById('panel-type').textContent =
            svc.type.toUpperCase() + (svc.type === 'http' ? ' GET' : ' DIAL');

        document.getElementById('panel-lastcheck').textContent =
            svc.last_check ? new Date(svc.last_check).toLocaleTimeString() : '—';

        // Graph theory metrics
        const br = blastRadius(name);
        const depth = depthOf(name);
        const crit = isCritical(name);
        const nDependents = dependentsOf(name).length;

        document.getElementById('panel-blast').textContent = br.size + ' services';
        document.getElementById('panel-blast').className =
            'panel-value small' + (br.size >= 3 ? ' unhealthy' : br.size > 0 ? ' degraded' : '');

        document.getElementById('panel-depth').textContent = depth;

        const critEl = document.getElementById('panel-critical');
        if (crit) {
            critEl.textContent = 'Yes — Single Point of Failure';
            critEl.className = 'panel-value small unhealthy';
        } else {
            critEl.textContent = 'No';
            critEl.className = 'panel-value small healthy';
        }

        document.getElementById('panel-dependents').textContent = nDependents;

        // Sparkline
        renderSparkline(svc.latency_history || []);

        // Error box
        const errorBox = document.getElementById('error-box');
        if (svc.last_error) {
            errorBox.classList.add('visible');
            document.getElementById('panel-error').textContent = svc.last_error;
        } else {
            errorBox.classList.remove('visible');
        }

        // Impact list (blast radius details)
        const impactEl = document.getElementById('panel-impact');
        if (br.size > 0) {
            document.getElementById('impact-list').style.display = 'block';
            impactEl.innerHTML = [...br].map(n => {
                const s = services[n];
                const st = s ? s.status : 'pending';
                return '<div class="dep-item">' +
                    '<span class="dep-dot ' + st + '"></span>' +
                    '<span>' + n + '</span></div>';
            }).join('');
        } else {
            document.getElementById('impact-list').style.display = 'none';
        }

        // Dependencies
        const depsEl = document.getElementById('panel-deps');
        const deps = svc.dependencies || [];
        if (deps.length === 0) {
            depsEl.innerHTML = '<div style="color:#737373;font-size:12px;">No dependencies</div>';
        } else {
            depsEl.innerHTML = deps.map(dep => {
                const depSvc = services[dep];
                const status = depSvc ? depSvc.status : 'pending';
                const lat = depSvc && depSvc.latency_ms ? depSvc.latency_ms.toFixed(0) + 'ms' : '—';
                return '<div class="dep-item">' +
                    '<span class="dep-dot ' + status + '"></span>' +
                    '<span>' + dep + '</span>' +
                    '<span style="margin-left:auto;color:#737373;font-size:10px;">' + lat + '</span></div>';
            }).join('');
        }
    }

    // =========================================================================
    //  SPARKLINE
    // =========================================================================
    function renderSparkline(data) {
        const container = document.getElementById('sparkline');
        container.innerHTML = '';

        if (!data || data.length < 2) {
            container.innerHTML = '<div style="color:#737373;font-size:11px;padding:10px 0;">Collecting data...</div>';
            return;
        }

        const w = container.clientWidth || 260;
        const h = 50;
        const p = 2;

        const svgEl = d3.select(container).append('svg').attr('width', w).attr('height', h);
        const defs = svgEl.append('defs');
        const grad = defs.append('linearGradient')
            .attr('id', 'sparkG').attr('x1', '0').attr('y1', '0').attr('x2', '0').attr('y2', '1');
        grad.append('stop').attr('offset', '0%').attr('stop-color', '#f97316').attr('stop-opacity', 0.3);
        grad.append('stop').attr('offset', '100%').attr('stop-color', '#f97316').attr('stop-opacity', 0.02);

        const x = d3.scaleLinear().domain([0, data.length - 1]).range([p, w - p]);
        const maxY = Math.max(d3.max(data), 1);
        const y = d3.scaleLinear().domain([0, maxY * 1.2]).range([h - p, p]);

        svgEl.append('path').datum(data).attr('fill', 'url(#sparkG)')
            .attr('d', d3.area().x((d, i) => x(i)).y0(h).y1(d => y(d)).curve(d3.curveMonotoneX));
        svgEl.append('path').datum(data).attr('class', 'sparkline-line')
            .attr('d', d3.line().x((d, i) => x(i)).y(d => y(d)).curve(d3.curveMonotoneX));
        svgEl.append('circle').attr('class', 'sparkline-dot')
            .attr('cx', x(data.length - 1)).attr('cy', y(data[data.length - 1])).attr('r', 3);
    }

    // =========================================================================
    //  EVENT LOG
    // =========================================================================
    function addEvent(event) {
        if (!event) return;
        events.unshift(event);
        if (events.length > 50) events.pop();

        const body = document.getElementById('event-log-body');
        const time = new Date(event.timestamp).toLocaleTimeString();

        const entry = document.createElement('div');
        entry.className = 'event-entry';
        entry.innerHTML =
            '<span class="event-time">' + time + '</span>' +
            '<span class="event-service">' + event.service + '</span>' +
            '<span class="event-status ' + event.from + '">' + event.from + '</span>' +
            '<span class="event-arrow">&#8594;</span>' +
            '<span class="event-status ' + event.to + '">' + event.to + '</span>' +
            '<span class="event-latency">' + event.latency_ms.toFixed(0) + ' ms</span>';

        body.insertBefore(entry, body.firstChild);
        while (body.children.length > 50) body.removeChild(body.lastChild);
        document.getElementById('event-count').textContent = events.length + ' events';
    }

    // =========================================================================
    //  API + WS
    // =========================================================================
    function fetchInitialState() {
        fetch('/api/services')
            .then(r => r.json())
            .then(data => render(data.services))
            .catch(err => console.error('[failmap] fetch error:', err));
    }

    function connectWebSocket() {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(proto + '//' + location.host + '/ws');
        const connEl = document.getElementById('connection');

        ws.onopen = () => {
            connEl.textContent = 'connected';
            connEl.className = 'connection connected';
        };
        ws.onclose = () => {
            connEl.textContent = 'reconnecting...';
            connEl.className = 'connection disconnected';
            setTimeout(connectWebSocket, 3000);
        };
        ws.onerror = () => ws.close();

        ws.onmessage = (msg) => {
            try {
                const data = JSON.parse(msg.data);
                if (data.type === 'update' && data.services) {
                    render(data.services);
                    if (data.event) addEvent(data.event);
                }
            } catch (e) {
                console.error('[failmap] parse error:', e);
            }
        };
    }

    document.addEventListener('DOMContentLoaded', init);
})();
