import React, { useEffect, useRef, useState } from 'react';
import axios from 'axios';
import {
  VX13_LIBRECHAT_INTEGRATION,
  TentaculoHud,
  TentaculoHub,
  projectTentaculoHud,
  nostromoHubSourceSnapshot,
  PhoneModuleView,
  createPhoneModuleSnapshot,
  summarizeVxConversation,
  selectedAgentReadback,
  projectMcpConnectionReadback,
  openNativeAgentSelector,
  resolveNostromoAgentSelection,
} from '@librechat/vx';
import type { HudObservation, HudSystem, ManojosReadbackDisplay, PhoneModuleSnapshot, VxConversationActivityInput } from '@librechat/vx';
import { PermissionBits } from 'librechat-data-provider';
import { useGetAgentByIdQuery, useListAgentsQuery, useMCPConnectionStatusQuery } from '~/data-provider';
import { useAuthContext } from '~/hooks/AuthContext';
import useSelectAgent from '~/hooks/Agents/useSelectAgent';
import './VXCockpit.css';
import NostromoObjectiveStatus, { ReceiptHistory } from './NostromoObjectiveStatus';
import { findNostromoProposalReply } from './state';
import NostromoCabinMap, { type CabinNodeId, type CabinRouteRequest } from './NostromoCabinMap';

export interface VXCockpitBridgeProps {
  onClose?: () => void;
  conversationSpec?: string | null;
  publicEndpoint?: string | null;
  activity: VxConversationActivityInput;
  /** Authenticated device readback from the native host; never inferred in the browser. */
  phone?: PhoneModuleSnapshot;
}

/** One requested contextual view inside LibreChat's own panel. No target authority. */
export default function VXCockpitBridge({ onClose, activity: activityInput, phone, conversationSpec, publicEndpoint }: VXCockpitBridgeProps) {
  const [showTechnical, setShowTechnical] = useState(false);
  const [showHub, setShowHub] = useState(false);
  const [cabinRouteRequest, setCabinRouteRequest] = useState<CabinRouteRequest | null>(null);
  const cabinRouteMessageRef = useRef<string | null>(null);
  const [selectorUnavailable, setSelectorUnavailable] = useState(false);
  const [agentSelectionMessage, setAgentSelectionMessage] = useState('');
  const [manojosReadback, setManojosReadback] = useState<ManojosReadbackDisplay|null>(null);
  const [readbackNow, setReadbackNow] = useState(() => Date.now());
  const [activeMode, setActiveMode] = useState<'AUTONOMO'|HudSystem>('AUTONOMO');
  const { token: authToken } = useAuthContext();
  const activeSystem:HudSystem|null = activeMode==='AUTONOMO'?null:activeMode;
  const manojosObservations:HudObservation[]=manojosReadback?[{
    system:'MANOJOS',reportedProject:'MANOJOS',status:'UNKNOWN',observedAt:manojosReadback.observedAt,
    peerVerified:false,evidenceRefs:[],description:manojosReadback.reason,
  }]:[];
  const returnButtonRef = useRef<HTMLButtonElement>(null);
  const activity = summarizeVxConversation(activityInput);
  const lunaProfile=conversationSpec==='nostromo-luna'&&publicEndpoint==='ChatGPT';
  const inlineProposal=Boolean(findNostromoProposalReply(activity.conversationId,conversationSpec,publicEndpoint,activityInput.messages,activity.isSubmitting));
  const agentListQuery = useListAgentsQuery({requiredPermission:PermissionBits.VIEW});
  const { onSelect: selectAgent } = useSelectAgent();
  // LibreChat's VIEW-scoped query returns safe agent metadata for the
  // authenticated user. A configured model is not proof of an inference run.
  const agentQuery = useGetAgentByIdQuery(
    activity.endpoint === 'agents' ? activity.agentId : null,
  );
  const mcpQuery = useMCPConnectionStatusQuery({enabled:showHub});
  useEffect(() => {
    const now=Date.now();
    setReadbackNow(now);
    const timers=[agentQuery.dataUpdatedAt,mcpQuery.dataUpdatedAt]
      .filter(value=>value>0 && value<=now && now-value<=300_000)
      .map(value=>window.setTimeout(()=>setReadbackNow(Date.now()),value+300_001-now));
    return () => timers.forEach(timer=>window.clearTimeout(timer));
  }, [agentQuery.dataUpdatedAt,mcpQuery.dataUpdatedAt]);
  useEffect(()=>{
    if(!showHub&&activeMode!=='MANOJOS'){setManojosReadback(null);return;}
    let current=true;
    setManojosReadback({status:'UNKNOWN',reason:'READBACK_PENDING',peerAuthenticated:false});
    axios.get('/api/nostromo/targets/manojos/readback',{timeout:20000}).then(({data})=>{
      if(!current)return;
      const allowed=new Set(['PEER_AUTHENTICATION_NOT_CONFIGURED','PEER_IDENTITY_OR_RESPONSE_UNVERIFIED',
        'APP_MCP_ACCESS_UNAVAILABLE','MCP_READBACK_FAILED','INVALID_TIMEOUT','READBACK_UNAVAILABLE']);
      setManojosReadback({status:'UNKNOWN',reason:allowed.has(data?.reason)?data.reason:'READBACK_UNAVAILABLE',
        ...(typeof data?.observedAt==='string'&&Number.isFinite(Date.parse(data.observedAt))?{observedAt:data.observedAt}:{}),
        peerAuthenticated:false});
    }).catch(()=>{if(current)setManojosReadback({status:'UNKNOWN',reason:'READBACK_ENDPOINT_UNAVAILABLE',peerAuthenticated:false});});
    return()=>{current=false;};
  },[showHub,activeMode]);
  const selectedAgent = selectedAgentReadback({endpoint:activity.endpoint,agentId:activity.agentId,
    fetching:agentQuery.isFetching,error:agentQuery.isError,data:agentQuery.data,
    receivedAtMs:agentQuery.dataUpdatedAt,nowMs:readbackNow});
  const mcpConnections = projectMcpConnectionReadback({data:mcpQuery.data,
    fetching:mcpQuery.isFetching,error:mcpQuery.isError,receivedAtMs:mcpQuery.dataUpdatedAt,nowMs:readbackNow});
  const storedToolOutputs = activity.storedOutputCount;
  const nostromoAgent = resolveNostromoAgentSelection({
    agents: agentListQuery.data?.data,
    activeAgentId: selectedAgent ? activity.agentId : null,
  });
  const nostromoAgentId = nostromoAgent.status==='ACTIVE'||nostromoAgent.status==='AVAILABLE'
    ? nostromoAgent.agentId : null;

  useEffect(()=>{
    if(nostromoAgent.status==='ACTIVE')setAgentSelectionMessage('');
  },[nostromoAgent.status,nostromoAgentId]);

  async function activateNostromoAgent() {
    setActiveMode('AUTONOMO');setShowHub(false);
    setAgentSelectionMessage('');setSelectorUnavailable(false);
    if(lunaProfile||nostromoAgent.status==='ACTIVE')return;
    let visibleAgents=agentListQuery.data?.data;
    if(agentListQuery.isLoading||agentListQuery.isFetching||agentListQuery.isStale||!visibleAgents) {
      setAgentSelectionMessage('Actualizando la lectura de agentes de LibreChat.');
      try {
        const readback=await agentListQuery.refetch();
        if(readback.isError||!readback.data) {
          setAgentSelectionMessage('No se pudo verificar el catálogo de agentes; el selector seguirá sin confirmar.');
          return;
        }
        visibleAgents=readback.data.data;
      } catch {
        setAgentSelectionMessage('No se pudo verificar el catálogo de agentes; el selector seguirá sin confirmar.');
        return;
      }
    }
    const selection=resolveNostromoAgentSelection({
      agents:visibleAgents,
      activeAgentId:selectedAgent ? activity.agentId : null,
    });
    if(selection.status==='ACTIVE')return;
    if(selection.status==='AVAILABLE') {
      try {
        await selectAgent(selection.agentId);
        setAgentSelectionMessage('Solicitud de selección enviada; esperando confirmación del agente activo.');
      } catch {
        setAgentSelectionMessage('No se pudo seleccionar el agente. El estado seguirá sin verificar.');
      }
      return;
    }
    const selectors=document.querySelectorAll<HTMLButtonElement>('[data-testid="model-selector-button"]');
    const selector=selectors.length===1&&selectors[0] instanceof HTMLButtonElement?selectors[0]:null;
    if(!selector||selector.disabled||selector.getClientRects().length===0){
      setSelectorUnavailable(true);
      setAgentSelectionMessage('No hay una lectura única del agente NOSTROMO y el selector nativo no está disponible.');
      return;
    }
    setSelectorUnavailable(false);
    setAgentSelectionMessage('Elige NOSTROMO en el selector nativo; la cabina confirmará el cambio con una lectura del backend.');
    onClose?.();
    window.requestAnimationFrame(()=>{
      const current=document.querySelectorAll<HTMLButtonElement>('[data-testid="model-selector-button"]');
      openNativeAgentSelector(current.length===1&&current[0] instanceof HTMLButtonElement?current[0]:null);
    });
  }

  const openCabinNode = (node: CabinNodeId) => {
    if (node === 'manojos' || node === 'alerts') {
      setActiveMode('MANOJOS');
      setShowHub(true);
      return;
    }
    if (node === 'vx13') {
      setActiveMode('VX13');
      setShowHub(false);
      return;
    }
    if (node === 'oracle') {
      setActiveMode('ORACULO');
      setShowHub(false);
      return;
    }
    if (node === 'hub' || node === 'connectors' || node === 'technical') {
      setActiveMode('AUTONOMO');
      setShowHub(true);
      return;
    }
    setActiveMode('AUTONOMO');
    setShowHub(false);
  };

  useEffect(() => {
    const rows = (activityInput.messages ?? []) as unknown as Array<{
      isCreatedByUser?: unknown;
      messageId?: unknown;
      id?: unknown;
      text?: unknown;
    }>;
    const latestUser = [...rows].reverse().find((message) => message.isCreatedByUser === true);
    if (!latestUser || typeof latestUser.text !== 'string') return;
    const messageId = typeof latestUser.messageId === 'string'
      ? latestUser.messageId
      : typeof latestUser.id === 'string' ? latestUser.id : latestUser.text;
    if (cabinRouteMessageRef.current === messageId) return;
    cabinRouteMessageRef.current = messageId;
    const text = latestUser.text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (/\bno\s+(?:abras?|muestres?|muestre|vayas?|hables?)\b/.test(text)) return;
    const mentions: Array<[RegExp, CabinNodeId]> = [
      [/\b(?:tentaculo\s+)?hud\b|\b(?:avisos?|alertas?|notificaciones?)\b/, 'alerts'],
      [/\b(?:tentaculo\s+)?hub\b/, 'hub'],
      [/\b(?:tareas?|gestor|recibos|receipts)\b/, 'tasks'],
      [/\b(?:telefono|movil)\b/, 'phone'],
      [/\b(?:onedrive|google drive|drive|conectores?|visor|archivos?)\b/, 'connectors'],
      [/\b(?:agente|modelo)\b/, 'agent'],
      [/\bmanojos(?:\s+vx)?\b/, 'manojos'],
      [/\b(?:estado tecnico|detalles tecnicos)\b/, 'technical'],
      [/\b(?:oraculo)\b/, 'oracle'],
      [/\bvx13\b/, 'vx13'],
      [/\b(?:mapa|sistemas|cabina|nostromo)\b/, 'nostromo'],
      [/\blibrechat\b/, 'librechat'],
    ];
    const routes = new Set(mentions.filter(([pattern]) => pattern.test(text)).map(([, node]) => node));
    if (routes.size === 1) {
      setCabinRouteRequest({ node: [...routes][0], key: messageId });
    }
  }, [activityInput.messages]);

  useEffect(() => { returnButtonRef.current?.focus(); }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target=event.target;
      if (target instanceof Element && target.closest('[role="menu"], [role="dialog"]')) return;
      if (document.querySelector('[data-testid="model-selector-button"][aria-expanded="true"]')) return;
      onClose?.();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <section id="vx-context-panel" className="vx-context-root" data-testid="vx-context-surface" aria-labelledby="vx-context-title">
      <header className="vx-context-header">
        <div className="vx-context-heading">
          <span className="vx-context-kicker">DIAGRAMA OPERATIVO</span>
          <h2 id="vx-context-title">NOSTROMO · LibreChat</h2>
        </div>
        <button ref={returnButtonRef} type="button" className="vx-context-close" aria-label="Volver al chat" onClick={onClose}>
          <span aria-hidden="true">←</span><span>Chat</span>
        </button>
      </header>

      <NostromoCabinMap
        conversationId={activity.conversationId ?? null}
        statuses={{
          manojos: manojosReadback?.status ?? 'UNKNOWN',
          vx13: VX13_LIBRECHAT_INTEGRATION.bindingState,
          agent: selectedAgent?.name ?? nostromoAgent.status,
          conversation: activity.conversationId ? 'CARGADA' : 'NUEVA',
          tasks: inlineProposal ? 'PROPUESTA' : activity.isSubmitting ? 'EN CURSO' : 'DISPONIBLE',
          hub: showHub ? 'READBACK' : 'BAJO DEMANDA',
        }}
        routeRequest={cabinRouteRequest}
        onOpenNode={openCabinNode}
        renderPanel={(node) => {
          if (node === 'agent') return (
            <section className="vx-cabin-panel-content" data-testid="nostromo-agent-controls">
              <div className="vx-cabin-readbacks">
                <div><span>Agente activo</span><strong>{selectedAgent?.name ?? nostromoAgent.status}</strong></div>
                <div><span>Estado</span><strong>{lunaProfile ? 'BAJO DEMANDA' : nostromoAgent.status}</strong></div>
                <div><span>Modelo leído</span><strong>{selectedAgent?.model ?? 'NO VERIFICADO'}</strong></div>
              </div>
              <p>{lunaProfile
                ? 'Luna conversa; NOSTROMO se activa para tareas compatibles.'
                : 'La selección usa el catálogo autenticado y el selector nativo. La cabina espera el readback para confirmar.'}</p>
              {!lunaProfile ? (
                <button type="button" className="vx-cabin-action" onClick={() => void activateNostromoAgent()}
                  disabled={nostromoAgent.status === 'ACTIVE' || agentListQuery.isLoading}>
                  {nostromoAgent.status === 'ACTIVE' ? 'NOSTROMO activo' : 'Seleccionar agente NOSTROMO'}
                </button>
              ) : null}
              {agentSelectionMessage ? <p role="status">{agentSelectionMessage}</p> : null}
              {selectorUnavailable ? <p role="status">El selector nativo no está disponible en esta vista.</p> : null}
              <p className="vx-cabin-boundary">Seleccionar el agente no envía mensajes ni inicia una tarea.</p>
            </section>
          );

          if (node === 'tasks') return (
            <section className="vx-cabin-panel-content" data-testid="nostromo-task-controls">
              <div className="vx-cabin-readbacks">
                <div><span>Conversación</span><strong>{activity.conversationId ? 'CARGADA' : 'NUEVA'}</strong></div>
                <div><span>Generación</span><strong>{activity.isSubmitting ? 'EN CURSO' : 'EN ESPERA'}</strong></div>
                <div><span>Propuesta</span><strong>{inlineProposal ? 'DISPONIBLE' : 'NINGUNA DETECTADA'}</strong></div>
              </div>
              {inlineProposal && activity.conversationId
                ? <ReceiptHistory key={activity.conversationId} conversationId={activity.conversationId} autoLoad />
                : <NostromoObjectiveStatus conversationId={activity.conversationId} messages={activityInput.messages} isSubmitting={activity.isSubmitting} />}
              <p className="vx-cabin-boundary">Los controles que aparezcan pertenecen a los objetivos y receipts leídos; no se inventan porcentajes ni acciones de pausa/cancelación.</p>
            </section>
          );

          if (node === 'conversation' || node === 'librechat') return (
            <section className="vx-cabin-panel-content" data-testid="vx-live-activity">
              <div className="vx-cabin-readbacks">
                <div><span>Conversación</span><strong>{activity.conversationId ? 'CARGADA' : 'CHAT NUEVO'}</strong></div>
                <div><span>Agente</span><strong>{selectedAgent?.name ?? 'NO VERIFICADO'}</strong></div>
                <div><span>Generación</span><strong>{activity.isSubmitting ? 'EN CURSO' : 'EN ESPERA'}</strong></div>
                <div><span>Mensajes visibles</span><strong>{activity.messageCount}</strong></div>
                <div><span>Llamadas observadas</span><strong>{activity.toolCallCount ?? 'UNKNOWN'}</strong></div>
                <div><span>Salidas guardadas</span><strong>{storedToolOutputs ?? 'UNKNOWN'}</strong></div>
              </div>
              {activity.toolCalls.length ? (
                <ul className="vx-live-tool-list">
                  {activity.toolCalls.map((call, index) => <li key={`${call.name}-${index}`}><code>{call.name}</code><span>{call.hasStoredOutput ? 'Salida guardada' : 'Sin salida guardada'}</span></li>)}
                </ul>
              ) : <p className="vx-cabin-boundary">No hay llamadas visibles en los mensajes cargados. Esto no demuestra ausencia de actividad histórica.</p>}
            </section>
          );

          if (node === 'hub' || node === 'connectors') return (
            <section className="vx-cabin-panel-content" data-testid="nostromo-hub-panel">
              <p>{node === 'connectors'
                ? 'Vista de las conexiones que LibreChat y Tentáculo Hub exponen ahora.'
                : 'Tentáculo Hub concentra inventario, lecturas y avisos. Los permisos siguen en cada sistema.'}</p>
              <TentaculoHud cards={projectTentaculoHud(manojosObservations)} activeSystem={activeSystem}
                onClose={() => setActiveMode('AUTONOMO')} />
              <TentaculoHub snapshot={nostromoHubSourceSnapshot()} mcpConnections={mcpConnections}
                authToken={authToken} agentReadback={selectedAgent} manojosReadback={manojosReadback} />
              <p className="vx-cabin-boundary">No se simulan árboles de Drive ni sincronizaciones que esta integración no expone.</p>
            </section>
          );

          if (node === 'alerts') return (
            <section className="vx-cabin-panel-content" data-testid="nostromo-alerts-panel">
              <TentaculoHud cards={projectTentaculoHud(manojosObservations)} activeSystem={activeSystem}
                onClose={() => setActiveMode('AUTONOMO')} />
              {manojosObservations.length === 0
                ? <p className="vx-cabin-boundary">No hay alertas verificadas en la lectura actual.</p>
                : null}
            </section>
          );

          if (node === 'phone') return (
            <section className="vx-cabin-panel-content" data-testid="nostromo-phone-panel">
              <PhoneModuleView snapshot={phone ?? createPhoneModuleSnapshot(undefined, [], activity.conversationId ?? undefined)} />
            </section>
          );

          if (node === 'manojos') return (
            <section className="vx-cabin-panel-content" data-testid="nostromo-manojos-panel">
              <TentaculoHud cards={projectTentaculoHud(manojosObservations)} activeSystem={activeSystem}
                onClose={() => setActiveMode('AUTONOMO')} />
              <TentaculoHub snapshot={nostromoHubSourceSnapshot()} mcpConnections={mcpConnections}
                authToken={authToken} agentReadback={selectedAgent} manojosReadback={manojosReadback} />
            </section>
          );

          if (node === 'vx13') return (
            <section className="vx-cabin-panel-content" data-testid="nostromo-vx13-panel">
              <div className="vx-cabin-readbacks"><div><span>Binding LibreChat</span><strong>{VX13_LIBRECHAT_INTEGRATION.bindingState}</strong></div></div>
              <p>El diagrama conserva la conexión declarada. No presenta el sistema externo como verificado en vivo.</p>
              <TentaculoHud cards={projectTentaculoHud(manojosObservations)} activeSystem={activeSystem}
                onClose={() => setActiveMode('AUTONOMO')} />
            </section>
          );

          if (node === 'oracle') return (
            <section className="vx-cabin-panel-content" data-testid="nostromo-oraculo-panel">
              <div className="vx-cabin-readbacks"><div><span>Integración</span><strong>NO ENLAZADA</strong></div><div><span>Tipo</span><strong>ADVISORY</strong></div></div>
              <p>ORÁCULO no tiene una consulta operativa enlazada desde esta cabina.</p>
            </section>
          );

          if (node === 'technical') return (
            <section className="vx-cabin-panel-content" data-testid="nostromo-technical-panel">
              <div className="vx-cabin-readbacks">
                <div><span>MANOJOS</span><strong>{manojosReadback?.status ?? 'UNKNOWN'}</strong></div>
                <div><span>Autenticación peer</span><strong>{manojosReadback?.peerAuthenticated ? 'VERIFICADA' : 'NO VERIFICADA'}</strong></div>
                <div><span>VX13 binding</span><strong>{VX13_LIBRECHAT_INTEGRATION.bindingState}</strong></div>
                <div><span>Agente</span><strong>{selectedAgent?.name ?? 'NO VERIFICADO'}</strong></div>
                <div><span>Conectores MCP</span><strong>{mcpConnections.status}</strong></div>
                <div><span>Consulta</span><strong>{new Date(readbackNow).toLocaleString()}</strong></div>
              </div>
              <button type="button" className="vx-cabin-action" onClick={() => setShowTechnical((value) => !value)} aria-expanded={showTechnical}>
                {showTechnical ? 'Ocultar límites' : 'Ver límites del cableado'}
              </button>
              {showTechnical ? <p className="vx-cabin-boundary">La cabina lee el estado que LibreChat expone. No concede permisos, no afirma salud externa y no inicia procesos.</p> : null}
            </section>
          );

          if (node === 'nostromo') return (
            <section className="vx-cabin-panel-content">
              <p>Flujo: chat → agente → herramientas/MCP → salida → receipt/readback. Selecciona un nodo para ver su estado o acción.</p>
            </section>
          );

          return null;
        }}
      />
    </section>
  );

}