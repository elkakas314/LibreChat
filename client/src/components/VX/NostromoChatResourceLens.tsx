import React, {useMemo, useState} from 'react';
import type {TMessage} from 'librechat-data-provider';
import {detectResourceChatLens, projectConversationMapNodes, chooseConversationMapFocus, type ResourceChatLensProjection} from '@librechat/vx';
import {useGetAgentByIdQuery} from '~/data-provider';
import NostromoObjectiveStatus from './NostromoObjectiveStatus';

/** Native chat-body lens; no independent assistant, authority, provider HTTP or token.
 * The view reads only the last user message and authenticated VIEW agent metadata.
 * It is lazily mounted by native MessagesView when explicitly requested.
 */
export default function NostromoChatResourceLens({
  conversationId,agentId,messages,
}:{
  conversationId:string|null;
  agentId:string|null;
  messages:readonly TMessage[]|null|undefined;
}){
  const [localView,setLocalView]=useState<'MAP'|'TREE'>();
  const [selectedMessageId,setSelectedMessageId]=useState<string>();
  const request:ResourceChatLensProjection=useMemo(()=>detectResourceChatLens(
    messages?.map(m=>({isCreatedByUser:m.isCreatedByUser,text:m.text}))??[],
  ),[messages]);
  const mapNodes=useMemo(()=>projectConversationMapNodes(conversationId,
    messages?.map(m=>({
      messageId:m.messageId,conversationId:m.conversationId,
      isCreatedByUser:m.isCreatedByUser,text:m.text,
    }))??[]),[conversationId,messages]);
  const userCommandedFocus=useMemo(()=>chooseConversationMapFocus(
    messages?.map(m=>({isCreatedByUser:m.isCreatedByUser,text:m.text}))??[],mapNodes
  ),[messages,mapNodes]);
  const selectedNode=mapNodes.find(m=>m.id===userCommandedFocus) ??
    mapNodes.find(m=>m.id===selectedMessageId);
  const query=useGetAgentByIdQuery(agentId);
  const agentRecord=query.data;
  const selected=agentRecord?.id===agentId &&
    typeof agentRecord.name==='string' &&
    agentRecord.name.trim().toLowerCase()==='nostromo';
  if(!conversationId||!agentId||!selected||request.state==='HIDDEN')return null;
  const view=localView??request.view;
  const sources=[
    {id:'onedrive',label:'OneDrive',sub:'NO ENLAZADO EN LIBRECHAT'},
    {id:'gdrive',label:'Google Drive',sub:'NO ENLAZADO EN LIBRECHAT'},
    {id:'chat',label:'Conversación',sub:'CONTEXTO DE LIBRECHAT'},
    {id:'mcp',label:'MCP local',sub:'EJECUCIÓN NO VERIFICADA'},
  ];
  return (
    <section className="mx-auto my-3 w-full max-w-3xl rounded-xl border border-border-medium
      bg-surface-secondary px-3 py-4 text-text-primary sm:px-4"
      aria-label="Mapa de recursos dentro del chat NOSTROMO"
      data-testid="nostromo-chat-resource-lens"
      data-conversation-id={conversationId}>
      <header className="mb-3">
        <span className="text-xs font-semibold text-text-secondary">◇ TENTÁCULO COMPANION · VISTA DEL CHAT</span>
        <h3 className="my-1 text-base font-semibold">Explorador conversacional de recursos</h3>
        <p className="text-sm text-text-secondary">El mapa reutiliza esta conversación. No inicia
          otra sesión ni concede acceso a archivos.</p>
      </header>
      <div role="group" aria-label="Formato del explorador" className="mb-3 flex flex-wrap gap-2">
        {(['MAP','TREE'] as const).map(mode=><button key={mode} type="button"
          aria-pressed={mode===view} className={'rounded-md border px-4 py-2 text-sm font-semibold '+
            (mode===view?'border-text-primary bg-surface-tertiary':'border-border-medium')}
          onClick={()=>setLocalView(mode)}>{mode==='MAP'?'Mapa':'Árbol'}</button>)}
      </div>
      {request.state==='NEEDS_CLARIFICATION'
        ? <p role="status">Has mencionado varias fuentes. Indica una sola: OneDrive o Google Drive.</p>
        : <p role="status" className="mb-3 text-xs text-text-secondary">
            {request.sourceId
              ? (request.sourceId==='gdrive'?'Google Drive':'OneDrive')+
                ': necesita un readback autenticado dentro de LibreChat. No existe conexión verificada.'
              : 'Mapa de rutas SOURCE, no árbol real de archivos. Pide una fuente concreta.'}
          </p>}
      <div className={view==='MAP'?'grid grid-cols-2 gap-2 sm:grid-cols-4':'flex flex-col gap-2'}
        aria-label="Destinos del mapa">
        {sources.map(source=><div key={source.id}
          data-source-id={source.id}
          className={'rounded-lg border p-3 '+(request.sourceId===source.id?
            'border-text-primary bg-surface-tertiary':'border-border-medium bg-surface-primary')}>
          <strong className="block text-sm">{source.label}</strong>
          <span className="block text-xs text-text-secondary">{source.sub}</span>
        </div>)}
      </div>
      <section className="mt-4 rounded-lg border border-border-medium p-3"
        aria-label="Mapa de mensajes cargados en esta conversación">
        <h4 className="text-sm font-semibold">Esta conversación · {mapNodes.length} mensajes con ID visible</h4>
        <p className="my-2 text-xs text-text-secondary">Solo mensajes que LibreChat ha cargado
          para esta conversación. Pulsa un nodo para explorar su resumen, sin reenviar nada.</p>
        {mapNodes.length===0 ? <p role="status" className="text-xs">
          Todavía no hay mensajes identificados para mostrar en el mapa.
        </p> : (
          <div className={view==='MAP'?
            'grid grid-cols-2 gap-2 sm:grid-cols-3':'flex flex-col gap-2'}
            role="group" aria-label="Navegación por mensajes del chat">
            {mapNodes.map((node)=><button key={node.id} type="button"
              aria-pressed={selectedNode?.id===node.id}
              onClick={()=>setSelectedMessageId(node.id)}
              className="min-h-11 rounded-lg border border-border-medium bg-surface-primary
                p-2 text-left text-xs focus-visible:outline-2"
              data-message-ref={node.id}>
              <strong className="block">{node.title}</strong>
              <span className="block text-text-secondary">
                {node.role==='USER'?'Tu intervención':'Respuesta o evento'}
              </span>
            </button>)}
          </div>
        )}
        {selectedNode ? <div role="region" aria-label="Vista previa del mensaje seleccionado"
          className="mt-3 rounded-md border border-border-medium p-3">
          <strong className="block text-xs">{selectedNode.title}</strong>
          <p className="mt-2 whitespace-pre-wrap break-words text-sm">{selectedNode.preview}</p>
          <button type="button" className="mt-2 rounded-md border border-border-medium px-3 py-2 text-xs"
            onClick={()=>setSelectedMessageId(undefined)}>Cerrar vista previa</button>
        </div>:null}
      </section>
      <section className="mt-4 rounded-lg border border-border-medium p-3"
        aria-label="Consulta MCP y receipts vinculados a esta conversación">
        <p className="mb-2 text-xs text-text-secondary">
          El control E5 reutiliza la sesión LibreChat y el MCP ya instalados. La
          lectura de receipts no reenvía tareas, no requiere ChatGPT OAuth y
          no concede permisos de ejecución.
        </p>
        <NostromoObjectiveStatus conversationId={conversationId} messages={messages} />
      </section>
      <p className="mt-3 text-xs text-text-secondary">
        No se muestran carpetas hasta recibir ACL y nodos de una fuente autenticada.
        Para cambiar, mover o eliminar archivos se necesita DecisionInbox y autorización del propietario.
      </p>
    </section>
  );
}
