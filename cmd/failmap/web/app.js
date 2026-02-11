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
    let simulation, svg, linkGroup, nodeGroup, width, height;

    // --- Init ---
    function init() {
        setupGraph();
        fetchInitialState();
        connectWebSocket();
        document.getElementById('panel-close').addEventListener('click', closePanel);
        window.addEventListener('resize', onResize);
    }

    // --- Graph setup ---
    function setupGraph() {
        const container = document.getElementById('graph');
        width = container.clientWidth;
        height = container.clientHeight;

        svg = d3.select('#graph')
            .append('svg')
            .attr('width', width)
            .attr('height', height);

        // Arrow marker
        svg.append('defs').append('marker')
            .attr('id', 'arrow')
            .attr('viewBox', '0 -5 10 10')
            .attr('refX', 35)
            .attr('refY', 0)
            .attr('markerWidth', 6)
            .attr('markerHeight', 6)
            .attr('orient', 'auto')
            .append('path')
            .attr('d', 'M0,-5L10,0L0,5')
            .attr('fill', '#2a2a2a');

        linkGroup = svg.append('g').attr('class', 'links');
        nodeGroup = svg.append('g').attr('class', 'nodes');

        simulation = d3.forceSimulation()
            .force('link', d3.forceLink().id(d => d.id).distance(160))
            .force('charge', d3.forceManyBody().strength(-400))
            .force('center', d3.forceCenter(width / 2, height / 2))
            .force('collision', d3.forceCollide().radius(50))
            .on('tick', ticked);
    }

    function onResize() {
        const container = document.getElementById('graph');
        width = container.clientWidth;
        height = container.clientHeight;
        svg.attr('width', width).attr('height', height);
        simulation.force('center', d3.forceCenter(width / 2, height / 2));
        simulation.alpha(0.3).restart();
    }

    // --- Data transformation ---
    function buildGraph(svcMap) {
        const nodes = [];
        const links = [];
        const names = new Set(Object.keys(svcMap));

        for (const [name, svc] of Object.entries(svcMap)) {
            nodes.push({
                id: name,
                status: svc.status,
                type: svc.type,
                latencyMs: svc.latency_ms,
                uptimePct: svc.uptime_pct,
                lastCheck: svc.last_check,
                dependencies: svc.dependencies || [],
            });

            if (svc.dependencies) {
                for (const dep of svc.dependencies) {
                    if (names.has(dep)) {
                        links.push({ source: name, target: dep });
                    }
                }
            }
        }

        return { nodes, links };
    }

    // --- Render ---
    function render(svcMap) {
        services = svcMap;
        const { nodes, links } = buildGraph(svcMap);

        // Links
        const link = linkGroup.selectAll('.link')
            .data(links, d => d.source.id ? `${d.source.id}-${d.target.id}` : `${d.source}-${d.target}`);

        link.exit().remove();

        const linkEnter = link.enter()
            .append('line')
            .attr('class', 'link active')
            .attr('marker-end', 'url(#arrow)');

        const linkMerge = linkEnter.merge(link);

        // Nodes
        const node = nodeGroup.selectAll('.node')
            .data(nodes, d => d.id);

        node.exit().remove();

        const nodeEnter = node.enter()
            .append('g')
            .attr('class', d => `node ${d.status}`)
            .call(d3.drag()
                .on('start', dragStart)
                .on('drag', dragging)
                .on('end', dragEnd))
            .on('click', (event, d) => openPanel(d));

        // Outer glow
        nodeEnter.append('circle')
            .attr('class', 'glow')
            .attr('r', 32)
            .attr('fill', 'none')
            .attr('stroke', d => COLORS[d.status])
            .attr('stroke-opacity', 0.15)
            .attr('stroke-width', 8);

        // Main circle
        nodeEnter.append('circle')
            .attr('r', 22)
            .attr('fill', d => COLORS[d.status] + '20')
            .attr('stroke', d => COLORS[d.status]);

        // Icon
        nodeEnter.append('text')
            .attr('class', 'icon')
            .attr('text-anchor', 'middle')
            .attr('dy', '-2')
            .attr('font-size', '14px')
            .text(d => d.type === 'http' ? '⬡' : '⬢');

        // Label
        nodeEnter.append('text')
            .attr('class', 'label')
            .attr('text-anchor', 'middle')
            .attr('dy', '40')
            .text(d => d.id);

        // Update existing nodes
        const nodeMerge = nodeEnter.merge(node);

        nodeMerge.attr('class', d => `node ${d.status}`);

        nodeMerge.select('circle.glow')
            .transition().duration(500)
            .attr('stroke', d => COLORS[d.status]);

        nodeMerge.select('circle:not(.glow)')
            .transition().duration(500)
            .attr('fill', d => COLORS[d.status] + '20')
            .attr('stroke', d => COLORS[d.status]);

        // Update simulation
        simulation.nodes(nodes);
        simulation.force('link').links(links);
        simulation.alpha(0.3).restart();

        // Store references for tick
        simulation._links = linkMerge;
        simulation._nodes = nodeMerge;

        updateStats(svcMap);
        updatePanel();
    }

    function ticked() {
        if (simulation._links) {
            simulation._links
                .attr('x1', d => d.source.x)
                .attr('y1', d => d.source.y)
                .attr('x2', d => d.target.x)
                .attr('y2', d => d.target.y);
        }
        if (simulation._nodes) {
            simulation._nodes.attr('transform', d => `translate(${d.x},${d.y})`);
        }
    }

    // --- Drag ---
    function dragStart(event, d) {
        if (!event.active) simulation.alphaTarget(0.3).restart();
        d.fx = d.x;
        d.fy = d.y;
    }

    function dragging(event, d) {
        d.fx = event.x;
        d.fy = event.y;
    }

    function dragEnd(event, d) {
        if (!event.active) simulation.alphaTarget(0);
        d.fx = null;
        d.fy = null;
    }

    // --- Stats ---
    function updateStats(svcMap) {
        let healthy = 0, degraded = 0, unhealthy = 0;
        for (const svc of Object.values(svcMap)) {
            if (svc.status === 'healthy') healthy++;
            else if (svc.status === 'degraded') degraded++;
            else if (svc.status === 'unhealthy') unhealthy++;
        }
        document.getElementById('stat-healthy').textContent = `${healthy} healthy`;
        document.getElementById('stat-degraded').textContent = `${degraded} degraded`;
        document.getElementById('stat-unhealthy').textContent = `${unhealthy} unhealthy`;
    }

    // --- Panel ---
    function openPanel(d) {
        selectedNode = d.id;
        const panel = document.getElementById('panel');
        panel.classList.remove('hidden');
        updatePanel();
    }

    function closePanel() {
        selectedNode = null;
        document.getElementById('panel').classList.add('hidden');
    }

    function updatePanel() {
        if (!selectedNode || !services[selectedNode]) return;
        const svc = services[selectedNode];
        document.getElementById('panel-name').textContent = selectedNode;

        const statusEl = document.getElementById('panel-status');
        statusEl.textContent = svc.status;
        statusEl.className = 'panel-value ' + svc.status;

        document.getElementById('panel-type').textContent = svc.type.toUpperCase();
        document.getElementById('panel-latency').textContent = svc.latency_ms.toFixed(1) + ' ms';
        document.getElementById('panel-uptime').textContent = svc.uptime_pct.toFixed(1) + '%';

        const lastCheck = svc.last_check ? new Date(svc.last_check).toLocaleTimeString() : '—';
        document.getElementById('panel-lastcheck').textContent = lastCheck;

        const deps = svc.dependencies && svc.dependencies.length > 0
            ? svc.dependencies.join(', ')
            : 'none';
        document.getElementById('panel-deps').textContent = deps;
    }

    // --- API ---
    function fetchInitialState() {
        fetch('/api/services')
            .then(r => r.json())
            .then(data => render(data.services))
            .catch(err => console.error('[failmap] fetch error:', err));
    }

    // --- WebSocket ---
    function connectWebSocket() {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(`${proto}//${location.host}/ws`);
        const connEl = document.getElementById('connection');

        ws.onopen = () => {
            connEl.textContent = 'connected';
            connEl.className = 'connection connected';
        };

        ws.onclose = () => {
            connEl.textContent = 'disconnected';
            connEl.className = 'connection disconnected';
            setTimeout(connectWebSocket, 3000);
        };

        ws.onerror = () => {
            ws.close();
        };

        ws.onmessage = (event) => {
            try {
                const data = JSON.parse(event.data);
                if (data.type === 'update' && data.services) {
                    render(data.services);
                }
            } catch (e) {
                console.error('[failmap] parse error:', e);
            }
        };
    }

    // --- Boot ---
    document.addEventListener('DOMContentLoaded', init);
})();
