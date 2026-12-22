import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSetAtom } from 'jotai';
import { vxCabinFocusAtom } from './state';

export type CabinNodeId =
  | 'nostromo' | 'librechat' | 'agent' | 'hub' | 'tasks'
  | 'conversation' | 'phone' | 'connectors' | 'alerts'
  | 'manojos' | 'vx13' | 'oracle' | 'technical';

export type CabinRouteRequest = { node: CabinNodeId; key: string };

type CabinNode = {
  id: CabinNodeId;
  label: string;
  status: string;
  description: string;
  branch?: boolean;
};

type CabinStatuses = {
  manojos: string;
  vx13: string;
  agent: string;
  conversation: string;
  tasks: string;
  hub: string;
};

type Props = {
  conversationId: string | null;
  statuses: CabinStatuses;
  routeRequest?: CabinRouteRequest | null;
  onOpenNode: (node: CabinNodeId) => void;
  renderPanel: (node: CabinNodeId) => ReactNode;
};

const nodes: CabinNode[] = [
  { id: 'nostromo', label: 'NOSTROMO', status: 'CABINA', description: 'Director y entrada operativa de la cabina.' },
  { id: 'librechat', label: 'LibreChat', status: 'FLUJO ACTIVO', description: 'Conversación, agente y módulos conectados.' },
  { id: 'agent', label: 'Agente', status: '', description: 'Agente de LibreChat leído desde el catálogo autenticado.' },
  { id: 'hub', label: 'Tentáculo Hub', status: '', description: 'Estado, alertas, conexiones y sistemas enlazados.' },
  { id: 'tasks', label: 'Tareas', status: '', description: 'Objetivos, ejecución y receipts de la conversación.' },
  { id: 'conversation', label: 'Chat', status: '', description: 'Actividad y llamadas observadas en los mensajes cargados.' },
  { id: 'phone', label: 'Teléfono', status: 'MÓVIL', description: 'Módulo móvil existente.' },
  { id: 'connectors', label: 'Conectores', status: '', description: 'Conexiones expuestas por LibreChat y Tentáculo Hub.' },
  { id: 'alerts', label: 'Avisos', status: 'TENTÁCULO HUD', description: 'Alertas y observaciones expuestas por Tentáculo HUD.' , branch: true },
  { id: 'manojos', label: 'MANOJOS VX', status: '', description: 'Estado externo: requiere lectura autenticada.', branch: true },
  { id: 'vx13', label: 'VX13', status: '', description: 'Binding externo de LibreChat VX.', branch: true },
  { id: 'oracle', label: 'ORÁCULO', status: 'ADVISORY', description: 'Consulta advisory no enlazada desde LibreChat.', branch: true },
  { id: 'technical', label: 'Estado técnico', status: 'READBACK', description: 'Lecturas recientes, binding y límites operativos.', branch: true },
];

const positions: Partial<Record<CabinNodeId, [number, number]>> = {
  nostromo: [50, 10],
  librechat: [18, 34], manojos: [50, 34], vx13: [82, 34],
  agent: [8, 61], hub: [25, 61], tasks: [42, 61],
  conversation: [59, 61], phone: [76, 61], connectors: [93, 61],
  alerts: [25, 87], oracle: [50, 87], technical: [75, 87],
};

const childrenByNode: Partial<Record<CabinNodeId, CabinNodeId[]>> = {
  nostromo: ['librechat', 'manojos', 'vx13'],
  librechat: ['agent', 'hub', 'tasks', 'conversation', 'phone', 'connectors'],
  hub: ['alerts', 'oracle', 'technical'],
};

export default function NostromoCabinMap({
  conversationId, statuses, routeRequest, onOpenNode, renderPanel,
}: Props) {
  const setFocus = useSetAtom(vxCabinFocusAtom);
  const [selected, setSelected] = useState<CabinNodeId>('nostromo');
  const [showRootInspector, setShowRootInspector] = useState(false);
  const [selectedEdge, setSelectedEdge] = useState<[CabinNodeId, CabinNodeId] | null>(null);
  const lastRouteKeyRef = useRef<string | null>(null);
  const [expandedNodes, setExpandedNodes] = useState<Set<CabinNodeId>>(() => new Set(['nostromo']));
  const byId = (id: CabinNodeId) => nodes.find((node) => node.id === id);
  const labelFor = (id: CabinNodeId) => byId(id)?.label ?? id;
  const visibleIds = new Set<CabinNodeId>(['nostromo']);
  const pending: CabinNodeId[] = ['nostromo'];
  while (pending.length) {
    const parent = pending.shift()!;
    if (!expandedNodes.has(parent)) continue;
    for (const child of childrenByNode[parent] ?? []) {
      visibleIds.add(child);
      pending.push(child);
    }
  }
  const visibleNodes = nodes.filter((node) => visibleIds.has(node.id));
  const visibleLinks = visibleNodes.flatMap((node) =>
    (childrenByNode[node.id] ?? [])
      .filter((child) => visibleIds.has(child))
      .map((child): [CabinNodeId, CabinNodeId] => [node.id, child]),
  );
  const expanded = expandedNodes.size > 1;
  const canvasHeight = expandedNodes.has('hub') ? 430 : expandedNodes.has('librechat') ? 350 : 260;
  const ancestorsByNode: Partial<Record<CabinNodeId, CabinNodeId[]>> = {
    librechat: ['nostromo'], manojos: ['nostromo'], vx13: ['nostromo'],
    agent: ['nostromo', 'librechat'], hub: ['nostromo', 'librechat'],
    tasks: ['nostromo', 'librechat'], conversation: ['nostromo', 'librechat'],
    phone: ['nostromo', 'librechat'], connectors: ['nostromo', 'librechat'],
    alerts: ['nostromo', 'librechat', 'hub'], oracle: ['nostromo', 'librechat', 'hub'],
    technical: ['nostromo', 'librechat', 'hub'],
  };

  useEffect(() => {
    if (!routeRequest || lastRouteKeyRef.current === routeRequest.key) return;
    lastRouteKeyRef.current = routeRequest.key;
    setSelected(routeRequest.node);
    setShowRootInspector(routeRequest.node === 'nostromo');
    setSelectedEdge(null);
    setExpandedNodes(new Set([
      'nostromo',
      ...(ancestorsByNode[routeRequest.node] ?? []),
      ...(childrenByNode[routeRequest.node] ? [routeRequest.node] : []),
    ]));
    const target = byId(routeRequest.node);
    if (target) {
      setFocus({ conversationId, nodeId: target.id, label: target.label, kind: 'NODE', selectedAt: Date.now() });
      onOpenNode(target.id);
    }
  }, [routeRequest, conversationId, onOpenNode]);

  const statusFor = (node: CabinNode) => {
    if (node.id === 'agent') return statuses.agent;
    if (node.id === 'hub' || node.id === 'connectors') return statuses.hub;
    if (node.id === 'tasks') return statuses.tasks;
    if (node.id === 'conversation') return statuses.conversation;
    if (node.id === 'manojos') return statuses.manojos;
    if (node.id === 'vx13') return statuses.vx13;
    return node.status;
  };

  const selectNode = (node: CabinNode) => {
    setSelected(node.id);
    setShowRootInspector(node.id === 'nostromo');
    setSelectedEdge(null);
    if (childrenByNode[node.id]) {
      setExpandedNodes((current) => {
        const next = new Set(current);
        if (next.has(node.id)) {
          const descendants = new Set<CabinNodeId>();
          const pending = [...(childrenByNode[node.id] ?? [])];
          while (pending.length) {
            const child = pending.pop()!;
            descendants.add(child);
            pending.push(...(childrenByNode[child] ?? []));
          }
          descendants.forEach((child) => next.delete(child));
          next.delete(node.id);
        } else {
          next.add(node.id);
        }
        return next;
      });
    }
    setFocus({ conversationId, nodeId: node.id, label: node.label, kind: 'NODE', selectedAt: Date.now() });
    onOpenNode(node.id);
  };

  const selectEdge = (from: CabinNodeId, to: CabinNodeId) => {
    const label = `${labelFor(from)} ↔ ${labelFor(to)}`;
    setSelectedEdge([from, to]);
    setSelected(from);
    setShowRootInspector(false);
    setFocus({ conversationId, nodeId: `${from}:${to}`, label, kind: 'EDGE', selectedAt: Date.now() });
  };

  const active = selectedEdge
    ? null
    : nodes.find((node) => node.id === selected) ?? nodes[0];

  return (
    <section className={`vx-cabin-map ${expanded ? 'is-expanded' : ''}`} aria-label="Diagrama operativo de LibreChat NOSTROMO" data-testid="nostromo-cabin-map">
      <div className="vx-cabin-toolbar">
        <div className="vx-cabin-brand">
          <span className="vx-cabin-beacon" aria-hidden="true" />
          <span>NOSTROMO</span>
          <span className="vx-cabin-divider">/</span>
          <span>FLUJO OPERATIVO</span>
        </div>
        <span className="vx-cabin-live-indicator"><i aria-hidden="true" /> {statuses.conversation}</span>
      </div>

      <div className={`vx-cabin-canvas ${expanded ? 'is-expanded' : ''}`} style={{ height: canvasHeight }} role="group" aria-label="Diagrama interactivo de módulos y conexiones">
        <svg className="vx-cabin-links" viewBox="0 0 360 500" preserveAspectRatio="none" aria-label="Conexiones seleccionables">
          {visibleLinks.map(([from, to]) => {
            const a = positions[from], b = positions[to];
            if (!a || !b) return null;
            const key = `${from}:${to}`;
            const selectedLine = selectedEdge?.[0] === from && selectedEdge?.[1] === to;
            const x1 = a[0] * 3.6, y1 = a[1] * 5;
            const x2 = b[0] * 3.6, y2 = b[1] * 5;
            return (
              <g key={key}>
                <line x1={x1} y1={y1} x2={x2} y2={y2} className={selectedLine ? 'vx-cabin-edge is-selected' : 'vx-cabin-edge'} />
                <line x1={x1} y1={y1} x2={x2} y2={y2} className="vx-cabin-edge-hit"
                  tabIndex={0} role="button"
                  aria-label={`Seleccionar conexión ${labelFor(from)} con ${labelFor(to)}`}
                  onClick={() => selectEdge(from, to)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      selectEdge(from, to);
                    }
                  }} />
              </g>
            );
          })}
        </svg>

        {visibleNodes.map((node) => {
          const point = positions[node.id];
          if (!point) return null;
          return (
            <button key={node.id} type="button"
              className={`vx-cabin-node ${node.id === 'nostromo' ? 'is-root' : ''} ${childrenByNode[node.id] ? 'is-branch' : ''} ${node.id === 'manojos' || node.id === 'vx13' || node.id === 'oracle' ? 'is-external' : ''}`}
              style={{ left: `${point[0]}%`, top: `${point[1]}%`, transform: 'translate(-50%, -50%)' }}
              aria-pressed={!selectedEdge && selected === node.id}
              aria-expanded={childrenByNode[node.id] ? expandedNodes.has(node.id) : undefined}
              aria-label={`${node.label}, ${statusFor(node)}`}
              onClick={() => selectNode(node)}>
              <span className="vx-cabin-node-label">{node.label}</span>
              <span className="vx-cabin-node-status">{statusFor(node)}</span>
            </button>
          );
        })}


      </div>

        {selectedEdge ? (
          <aside className="vx-cabin-inspector is-edge" role="dialog" aria-label="Conexión seleccionada">
            <button type="button" className="vx-cabin-inspector-close" aria-label="Cerrar detalle de conexión" onClick={() => setSelectedEdge(null)}>×</button>
            <span className="vx-cabin-inspector-kicker">CONEXIÓN SELECCIONADA</span>
            <strong>{labelFor(selectedEdge[0])} ↔ {labelFor(selectedEdge[1])}</strong>
            <p>La línea queda como contexto para el chat. Seleccionarla no concede permisos ni ejecuta cambios.</p>
          </aside>
        ) : active && (active.id !== 'nostromo' || showRootInspector) ? (
          <aside className="vx-cabin-inspector" role="dialog" aria-label={`Acciones de ${active.label}`}>
            <button type="button" className="vx-cabin-inspector-close" aria-label="Cerrar acciones del módulo" onClick={() => { setSelected('nostromo'); setShowRootInspector(false); }}>×</button>
            <span className="vx-cabin-inspector-kicker">{statusFor(active)}</span>
            <strong>{active.label}</strong>
            <p className="vx-cabin-inspector-description">{active.description}</p>
            <div className="vx-cabin-inspector-content">{renderPanel(active.id)}</div>
          </aside>
        ) : null}

      <p className="vx-cabin-hint">Pulsa un nodo para desplegar su función y controles. Pulsa una línea para llevar esa conexión al chat.</p>
    </section>
  );
}
