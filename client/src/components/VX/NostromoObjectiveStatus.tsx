import React, { useEffect, useRef, useState } from 'react';
import axios from 'axios';

type Plan = { risk?:string; capability_refs?:string[]; objective_ref?:string; plan_version: number; plan_hash: string; objective: string; expected_result: string; context_refs?: string[] };
type ReceiptReadback =
  | {state:'IDLE'|'CHECKING'|'NONE'|'PENDING'|'UNKNOWN'; ref?:never}
  | {state:'VERIFIED'; ref:string};
const receiptPattern=/^nostromo-receipt:[a-f0-9]{64}$/;
const planHashPattern=/^[a-f0-9]{64}$/;
const messagePattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const messagePrefix='nostromo.message:';
/** A browser-visible candidate, never an authorization or persistence proof. */
export function latestUserTurn(conversationId:string|null|undefined,messages:readonly unknown[]|null|undefined):string|null {
  if(!conversationId||!messagePattern.test(conversationId))return null;
  for(let i=(messages?.length??0)-1;i>=0;i--){
    const value=messages?.[i];
    if(!value||typeof value!=='object'||Array.isArray(value))continue;
    const m=value as Record<string,unknown>;
    if(m.conversationId===conversationId&&m.isCreatedByUser===true)
      return typeof m.messageId==='string'&&messagePattern.test(m.messageId)?m.messageId:null;
  }
  return null;
}
export function latestAssistantReply(conversationId:string|null|undefined,messages:readonly unknown[]|null|undefined,userId:string|null):string|null{
  if(!conversationId||!userId)return null;
  for(let i=(messages?.length??0)-1;i>=0;i--){
    const m=messages?.[i] as Record<string,unknown>|undefined;
    if(!m||m.conversationId!==conversationId)continue;
    if(m.isCreatedByUser===true)return null;
    if(m.isCreatedByUser===false&&m.parentMessageId===userId&&m.unfinished!==true&&m.error!==true&&
       typeof m.messageId==='string'&&messagePattern.test(m.messageId))return m.messageId;
  }
  return null;
}
function boundMessage(plan:Plan|null):string|null{
  const refs=plan?.context_refs?.filter(ref=>typeof ref==='string'&&ref.startsWith(messagePrefix))??[];
  return refs.length===1&&messagePattern.test(refs[0].slice(messagePrefix.length))?refs[0].slice(messagePrefix.length):null;
}


const objective='Consultar el estado del MCP NOSTROMO';
const expected='Comprobar si el MCP NOSTROMO responde';
const actionButtonClass='inline-flex min-h-11 items-center justify-start rounded-lg border border-border-medium bg-transparent px-3 py-2 text-left text-sm font-medium transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-primary disabled:cursor-not-allowed disabled:opacity-50';
const confirmButtonClass='inline-flex min-h-11 w-full items-center justify-center rounded-lg border border-transparent bg-green-700 px-3 py-2 text-center text-sm font-semibold text-white transition-colors hover:bg-green-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-primary disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto';
function safeFailureCode(error:unknown):string|null{
 const value=error as {response?:{data?:{error?:unknown;reason?:unknown}};message?:unknown}|null;
 const code=value?.response?.data?.error??value?.response?.data?.reason??value?.message;
 return typeof code==='string'&&/^[A-Z][A-Z0-9_]{0,79}$/.test(code)?code:null;
}
const METRICS_CWD='/home/elkakas314/librechat/vx';
const metricsObjective=`Consultar métricas de NOSTROMO en ${METRICS_CWD}`;
const legacyMetricsObjective='Consultar métricas de NOSTROMO en /home/elkakas314';
const metricsExpected='Obtener lectura R0 de carga, memoria y disco';
const directoryObjective='Listar directorio del proyecto NOSTROMO';
const directoryExpected='Obtener hasta 20 nombres sin leer archivos';
const directoryArgsFor=(maxEntries=20)=>({directory:METRICS_CWD,maxEntries});
type Sequence={ref:string;steps:Mode[];completed:number;objectiveRef?:string;existing?:boolean};
type Candidate={capabilityRef:string;toolId:string;risk:'R0';sourceRevision:string;predicate:string;argumentRef:string;abiRef:string};
const validCandidate=(x:Candidate)=>!!x&&x.risk==='R0'&&/^nostromo_[a-z0-9_]{1,80}$/.test(x.toolId)&&x.capabilityRef===x.toolId&&/^[a-f0-9]{64}$/.test(x.sourceRevision)&&/^nostromo\.[a-z.]{1,100}$/.test(x.predicate)&&/^nostromo\.args\.sha256:[a-f0-9]{64}$/.test(x.argumentRef)&&x.abiRef==='nostromo.abi.sha256:'+x.sourceRevision;
function canonicalArgs(x:unknown):string{if(x===null||typeof x==='string'||typeof x==='boolean'||typeof x==='number'&&Number.isFinite(x))return JSON.stringify(x);if(Array.isArray(x))return '['+x.map(canonicalArgs).join(',')+']';if(x&&typeof x==='object')return '{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonicalArgs((x as Record<string,unknown>)[k])).join(',')+'}';throw Error('ARGUMENT_INVALID');}
type Mode='discovered'|'r2-directory'|'status'|'metrics'|'directory'|'directory-agent'|'git'|'git-agent';
const isGit=(mode:Mode)=>mode==='git'||mode==='git-agent';
const isAgent=(mode:Mode)=>mode==='directory-agent'||mode==='git-agent';
const agentRef='nostromo.execution:agent';
const isDirectory=(mode:Mode)=>mode==='directory'||mode==='directory-agent';
const isR2=(mode:Mode)=>mode==='r2-directory';
const needsArguments=(mode:Mode)=>isR2(mode)||isDirectory(mode)||isGit(mode)||mode==='discovered';
const modeMatches=(plan:Plan|null,mode:Mode)=>{
 const refs=plan?.context_refs?.filter(ref=>ref.startsWith('nostromo.execution:'))??[];
 if(isR2(mode))return plan?.risk==='R2'&&plan.capability_refs?.length===1&&plan.capability_refs[0]==='nostromo_tarea_iniciar'&&
   /^nostromo-r2:[a-f0-9]{64}$/.test(plan.objective_ref??'')&&refs.length===0;
 if(mode==='discovered')return plan?.risk==='R0'&&plan.capability_refs?.length===1&&refs.length===0&&plan.context_refs?.filter(r=>/^nostromo\.abi\.sha256:[a-f0-9]{64}$/.test(r)).length===1&&plan.context_refs?.filter(r=>/^nostromo\.proposal:[a-f0-9-]{36}$/i.test(r)).length===1;
 if(plan?.risk==='R2')return false;
 return isAgent(mode)?refs.length===1&&refs[0]===agentRef:refs.length===0;
};
type R2Args={argv:string[];cwd:string;timeout_s:number;max_output:number};
type Presentation={args?:R2Args|Record<string,unknown>;phase:'PREVIEWED'|'CONFIRMED';presentationRef:string;argsHash:string;expiresAtMs:number};
const objectiveFor=(mode:Mode,maxEntries=20)=>isGit(mode)?'Inspeccionar Git del proyecto NOSTROMO':isDirectory(mode)?directoryObjective:mode==='metrics'?metricsObjective:objective;
const expectedFor=(mode:Mode,maxEntries=20)=>isGit(mode)?'Obtener HEAD, rama y estado de cambios sin modificar el repositorio':isDirectory(mode)?maxEntries===20?directoryExpected:`Obtener hasta ${maxEntries} nombres sin leer archivos`:mode==='metrics'?metricsExpected:expected;
async function directoryCommitment(maxEntries=20):Promise<string>{
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(directoryArgsFor(maxEntries))));
  return 'nostromo.args.sha256:'+Array.from(new Uint8Array(digest)).map(x=>x.toString(16).padStart(2,'0')).join('');
}

async function metricsArgumentCommitment():Promise<string> {
  const bytes=new TextEncoder().encode(JSON.stringify({cwd:METRICS_CWD}));
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  return 'nostromo.args.sha256:'+Array.from(new Uint8Array(digest)).map(x=>x.toString(16).padStart(2,'0')).join('');
}

type HistoryItem={receiptRef:string;planVersion:number;capability:string;outcome:string;risk:string;finishedAtMs:number};
const historyLabels:Record<string,string>={VERIFIED:'Verificado',EXECUTED_UNVERIFIED:'Ejecutado sin verificar',FAILED:'Fallido',UNKNOWN_OUTCOME:'Resultado incierto'};
function HistoricalResult({conversationId,item}:{conversationId:string;item:HistoryItem}){
  const [state,setState]=useState<'IDLE'|'LOADING'|'READY'|'UNKNOWN'>('IDLE');
  const [result,setResult]=useState('');
  const controller=useRef<AbortController|null>(null);
  useEffect(()=>()=>controller.current?.abort(),[]);
  async function recover(){
    controller.current?.abort();const c=new AbortController();controller.current=c;
    setState('LOADING');setResult('');
    try{
      const {data}=await axios.get('/api/nostromo/objectives/'+conversationId+'/receipts/'+encodeURIComponent(item.receiptRef),{signal:c.signal,timeout:8000});
      if(c.signal.aborted)return;
      if(data?.status!=='READ_OK'||data.authority!==false||data.conversationId!==conversationId||data.receiptRef!==item.receiptRef||data.planVersion!==item.planVersion||data.capability!==item.capability||data.observedAtMs!==item.finishedAtMs||data.currentState!=='NOT_RECHECKED'||!data.projection||typeof data.projection!=='object'||Array.isArray(data.projection))throw Error('HISTORY_PROJECTION_INVALID');
      const value=JSON.stringify(data.projection,null,2);if(value.length>8192)throw Error('HISTORY_PROJECTION_LIMIT');
      setResult(value);setState('READY');
    }catch{if(!c.signal.aborted)setState('UNKNOWN');}
  }
  if(item.outcome!=='VERIFIED'||item.risk!=='R0'||item.capability==='nostromo_estado')return null;
  return <div className="text-text-primary">
    {state==='IDLE'||state==='UNKNOWN'?<button className={actionButtonClass} type="button" onClick={recover}>Recuperar resultado del Plan {item.planVersion}</button>:null}
    {state==='LOADING'?<p role="status">Recuperando datos guardados…</p>:null}
    {state==='UNKNOWN'?<p role="status">Proyección no disponible o no verificable. No se ha repetido la ejecución.</p>:null}
    {state==='READY'?<div aria-label="Resultado histórico verificado"><p>Observación guardada; no se ha vuelto a consultar el sistema.</p><pre className="whitespace-pre-wrap break-all">{result}</pre></div>:null}
  </div>;
}
export function ReceiptHistory({conversationId,autoLoad=false}:{conversationId:string;autoLoad?:boolean}){
  const [state,setState]=useState<'IDLE'|'LOADING'|'READY'|'UNKNOWN'>('IDLE');
  const [items,setItems]=useState<HistoryItem[]>([]);
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  async function load(){
    request.current?.abort();
    const controller=new AbortController();request.current=controller;
    setState('LOADING');setItems([]);
    try{
      const {data}=await axios.get('/api/nostromo/objectives/'+conversationId+'/receipts',{signal:controller.signal,timeout:8000});
      if(controller.signal.aborted)return;
      if(data?.status!=='READ_OK'||data.authority!==false||data.conversationId!==conversationId||
         !Array.isArray(data.items)||data.items.length>64||data.total!==data.items.length||
         data.items.some((x:HistoryItem)=>!x||!receiptPattern.test(x.receiptRef)||
           !Number.isSafeInteger(x.planVersion)||x.planVersion<1||!/^nostromo_[a-z0-9_]{1,80}$/.test(x.capability)||
           !Object.hasOwn(historyLabels,x.outcome)||!['R0','R1','R2','R3'].includes(x.risk)||
           !Number.isSafeInteger(x.finishedAtMs)||x.finishedAtMs<0||x.finishedAtMs>8640000000000000)||
         new Set(data.items.map((x:HistoryItem)=>x.receiptRef)).size!==data.items.length)throw Error('HISTORY_INVALID');
      setItems(data.items);setState('READY');
    }catch{if(!controller.signal.aborted)setState('UNKNOWN');}
  }
  useEffect(()=>{if(autoLoad)void load();},[conversationId,autoLoad]);
  return <section aria-label="Historial persistente de receipts NOSTROMO" className="mt-3 min-w-0">
    <button className={actionButtonClass} type="button" disabled={state==='LOADING'} onClick={load}>{state==='IDLE'?'Consultar historial de receipts':'Actualizar historial de receipts'}</button>
    {state==='LOADING'?<p role="status">Leyendo historial guardado…</p>:null}
    {state==='UNKNOWN'?<p role="status">Historial no verificado. No se ha repetido ninguna ejecución.</p>:null}
    {state==='READY'?<div>
      <p role="status">{items.length} receipts E5 guardados en esta conversación. No es todo el histórico del MCP.</p>
      <ul className="space-y-2">{items.map(item=><li key={item.receiptRef} className="break-words rounded border border-border-medium p-2">
        <strong>{historyLabels[item.outcome]} · {item.risk}</strong>
        <p>{item.capability} · Plan {item.planVersion}</p>
        <time dateTime={new Date(item.finishedAtMs).toISOString()}>{new Date(item.finishedAtMs).toLocaleString()}</time>
        <details><summary>Referencia del receipt</summary><code className="break-all">{item.receiptRef}</code></details>
        <HistoricalResult conversationId={conversationId} item={item}/>
      </li>)}</ul>
    </div>:null}
  </section>;
}

/** Uses LibreChat's authenticated axios session. The host owns agreement bindings. */
export default function NostromoObjectiveStatus({conversationId,messages,isSubmitting=false,autoPrepareReplyId,onExplainResult}:{
  conversationId?:string|null;messages?:readonly unknown[]|null;isSubmitting?:boolean;autoPrepareReplyId?:string|null;onExplainResult?:(sourceId:string,replyId:string,receiptRef:string)=>boolean;
}) {
  const [phase,setPhase]=useState<'IDLE'|'BUSY'|'PREVIEWED'|'AGREED'|'ARGUMENTS'|'VERIFIED'|'UNKNOWN'|'BLOCKED'>('IDLE');
  const [discovered,setDiscovered]=useState<{source:string;reply:string;candidates:Candidate[]}|null>(null);
  const [genericResult,setGenericResult]=useState<string|null>(null);
  const [sequence,setSequence]=useState<Sequence|null>(null);
  const [mode,setMode]=useState<Mode>('status');
  const [directoryMaxEntries,setDirectoryMaxEntries]=useState(20);
  const [plan,setPlan]=useState<Plan|null>(null);
  const [revision,setRevision]=useState(0);
  const [message,setMessage]=useState('');
  const [receipt,setReceipt]=useState('');
  const [recovered,setRecovered]=useState(false);
  const [returnRequested,setReturnRequested]=useState(false);
  const [presentation,setPresentation]=useState<Presentation|null>(null);
  const [gitResult,setGitResult]=useState<{head:string;branch:string;dirty:boolean;truncated:boolean}|null>(null);
  const [directoryResult,setDirectoryResult]=useState<{entries:string[];truncated:boolean}|null>(null);
  // This is an authenticated READ from the existing E5 Mongo-backed endpoint,
  // not another MCP call, an execution retry, or a new receipt store.
  const [storedReceipt,setStoredReceipt]=useState<ReceiptReadback>({state:'IDLE'});
  const activeConversation=useRef(conversationId);
  activeConversation.current=conversationId;
  const latestTurn=isSubmitting?null:latestUserTurn(conversationId,messages);
  const latestReply=latestAssistantReply(conversationId,messages,latestTurn);
  const inline=Boolean(autoPrepareReplyId);
  const replyMatches=!inline||autoPrepareReplyId===latestReply;
  const activeReply=useRef(latestReply);activeReply.current=latestReply;
  const activeTurn=useRef(latestTurn);
  const verifiedTurn=useRef<string|null>(null);
  activeTurn.current=latestTurn;
  const busyRef=useRef(false);
  const mounted=useRef(false);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  const autoPrepared=useRef<string|null>(null);

  const valid=typeof conversationId==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(conversationId);
  const url=valid?`/api/nostromo/objectives/${conversationId}`:'';
  useEffect(()=>{verifiedTurn.current=null;setSequence(null);setPhase('IDLE');setPlan(null);setRevision(0);setMessage('');setReceipt('');setMode('status');setPresentation(null);setDirectoryResult(null);setGitResult(null);},[conversationId]);
  useEffect(()=>{
    setStoredReceipt({state:valid?'CHECKING':'IDLE'});
    if(!valid)return;
    const controller=new AbortController();
    const currentConversation=conversationId;
    const sourceTurn=latestTurn;
    const live=()=>!controller.signal.aborted && activeConversation.current===currentConversation&&(!inline||activeTurn.current===sourceTurn);
    void (async()=>{
      try{
        const state=(await axios.get(url,{signal:controller.signal,timeout:8000})).data;
        if(!live())return;
        if(state?.ok!==true || state?.authority!==false){
          setStoredReceipt({state:'UNKNOWN'});return;
        }
        if(state.phase==='PREVIEWED'&&state.scopeBlocked===true&&boundMessage(state.plan)===sourceTurn){
          setPlan(null);setPhase('BLOCKED');setMessage('Alcance no admitido: la propuesta anterior no puede ejecutarse.');
          setStoredReceipt({state:'PENDING'});return;
        }
        if(state.phase==='NONE'||state.phase==='PREVIEWED'){
          setStoredReceipt({state:state.phase==='NONE'?'NONE':'PENDING'});return;
        }
        const plan=state.plan;
        if(inline&&boundMessage(plan)!==sourceTurn){setStoredReceipt({state:'NONE'});return;}
        if(state.phase!=='AGREED'||!Number.isSafeInteger(plan?.plan_version)||
            plan.plan_version<1||typeof plan?.plan_hash!=='string'||
            !planHashPattern.test(plan.plan_hash)){
          setStoredReceipt({state:'UNKNOWN'});return;
        }
        const stored=(await axios.get(url+'/execution',{
          params:{plan_version:plan.plan_version,plan_hash:plan.plan_hash},
          signal:controller.signal,timeout:8000,
        })).data;
        if(!live())return;
        if(stored?.authority===false&&stored?.status==='VERIFIED'&&
            typeof stored.receiptRef==='string'&&receiptPattern.test(stored.receiptRef)){
          setStoredReceipt({state:'VERIFIED',ref:stored.receiptRef});
        }else{
          setStoredReceipt({state:stored?.status==='UNKNOWN'?'PENDING':'UNKNOWN'});
        }
      }catch{
        if(live())setStoredReceipt({state:'UNKNOWN'});
      }
    })();
    return ()=>controller.abort();
  },[conversationId,url,valid,inline?latestTurn:null]);
  useEffect(()=>{setSequence(null);setDirectoryMaxEntries(20);},[latestTurn,latestReply]);
  const inlineKey=inline?conversationId+':'+autoPrepareReplyId:null;
  const previousInlineKey=useRef(inlineKey);
  useEffect(()=>{
    if(previousInlineKey.current===inlineKey)return;
    previousInlineKey.current=inlineKey;
    verifiedTurn.current=null;autoPrepared.current=null;
    setPlan(null);setReceipt('');setRecovered(false);setReturnRequested(false);setPresentation(null);
    setDirectoryResult(null);setGitResult(null);setMessage('');setSequence(null);setPhase('IDLE');
  },[inlineKey]);
  useEffect(()=>{
    if(phase==='PREVIEWED'||phase==='AGREED'||phase==='ARGUMENTS'){
      if(!latestTurn||boundMessage(plan)!==latestTurn){
        setPlan(null);setPresentation(null);setPhase('IDLE');
      }
    }
    if(phase==='VERIFIED'&&latestTurn&&verifiedTurn.current!==null&&verifiedTurn.current!==latestTurn){
      setPlan(null);setPhase('IDLE');setReceipt('');setDirectoryResult(null);setGitResult(null);
    }
  },[latestTurn,phase,plan]);
  async function prepare(selected?:Mode,choice?:Candidate) {
    if(!url||!latestTurn||!replyMatches||busyRef.current)return;
    setPresentation(null);setDirectoryResult(null);setGitResult(null);setGenericResult(null);setRecovered(false);
    if(selected!=='discovered')setDiscovered(null);
    if(selected==='discovered'&&(!choice||!validCandidate(choice)||discovered?.source!==latestTurn||discovered.reply!==latestReply||!discovered.candidates.some(c=>JSON.stringify(c)===JSON.stringify(choice))))return;
    const sourceTurn=latestTurn;
    let requestedMaxEntries=20;
    let proposalMessageId:string|null=null;
    let interpretedProposal=false;
    let sequenceStep:Sequence|null=null;
    setSequence(null);
    busyRef.current=true;
    setPhase('BUSY');setMessage('');
    try {
      if(selected===undefined){
        const sourceReply=activeReply.current;
        const interpreted=(await axios.post(`${url}/interpret-turn`,{source_user_message_id:sourceTurn,...(sourceReply?{assistant_message_id:sourceReply}:{})})).data;
        if(activeConversation.current!==conversationId)return;
        if(activeTurn.current!==sourceTurn||activeReply.current!==sourceReply){setPhase('IDLE');return;}
        if(interpreted?.assistantMessageId!==undefined&&interpreted.assistantMessageId!==sourceReply)throw Error('ASSISTANT_PROPOSAL_MISMATCH');
        if(interpreted?.authority!==false||interpreted.sourceUserMessageId!==sourceTurn)
          throw Error('TURN_INTERPRETATION_MISMATCH');
        if(interpreted.status==='SCOPE_UNSUPPORTED'){
          setPlan(null);setPresentation(null);setDiscovered(null);setPhase('BLOCKED');
          setMessage('Alcance no admitido: las lecturas disponibles no cubren la auditoría solicitada. No se ejecutará esta propuesta.');return;
        }
        if(interpreted.status==='CANDIDATES'){
          if(!sourceReply||interpreted.assistantMessageId!==sourceReply||!Array.isArray(interpreted.candidates)||interpreted.candidates.length<1||interpreted.candidates.length>5||!interpreted.candidates.every(validCandidate)||new Set(interpreted.candidates.map((x:Candidate)=>x.toolId)).size!==interpreted.candidates.length)throw Error('DISCOVERY_INVALID');
          const current=(await axios.get(url)).data;
          if(activeConversation.current!==conversationId||activeTurn.current!==sourceTurn||activeReply.current!==sourceReply)return;
          const candidates=interpreted.candidates as Candidate[];
          setDiscovered({source:sourceTurn,reply:sourceReply,candidates});
          // Recovery is read-only; a completed plan must not be recreated.
          if(current?.ok===true&&current.authority===false&&current.phase!=='NONE'&&boundMessage(current.plan)===sourceTurn&&modeMatches(current.plan,'discovered')){
            const saved=candidates.find(c=>current.plan.capability_refs[0]===c.toolId&&current.plan.context_refs.includes(c.argumentRef)&&current.plan.context_refs.includes(c.abiRef)&&current.plan.context_refs.includes('nostromo.proposal:'+sourceReply));
            if(saved){
              setMode('discovered');setPlan(current.plan);setRevision(current.revision);
              if(current.phase==='AGREED'){
                const result=(await axios.get(url+'/execution',{params:{plan_version:current.plan.plan_version,plan_hash:current.plan.plan_hash}})).data;
                if(activeConversation.current!==conversationId||activeTurn.current!==sourceTurn)return;
                if(result.authority===false&&result.status==='VERIFIED'&&receiptPattern.test(result.receiptRef??'')){
                  verifiedTurn.current=sourceTurn;setReceipt(result.receiptRef);setStoredReceipt({state:'VERIFIED',ref:result.receiptRef});setRecovered(true);setPhase('VERIFIED');return;
                }
                setPhase('AGREED');return;
              }
              if(current.phase==='PREVIEWED'){setPhase('PREVIEWED');return;}
            }
          }
          setPhase('IDLE');return;
        }
        if(interpreted.sequence){
          const q=interpreted.sequence;
          if(!sourceReply||interpreted.assistantMessageId!==sourceReply||typeof q.ref!=='string'||
             !new RegExp('^nostromo-seq:'+sourceReply+':[a-f0-9]{64}:$').test(q.ref)||
             !Array.isArray(q.steps)||q.steps.length<2||q.steps.length>4||new Set(q.steps).size!==q.steps.length||
             q.steps.some((x:unknown)=>!['status','metrics','directory','git'].includes(String(x)))||
             !Number.isSafeInteger(q.completed)||q.completed<0||q.completed>q.steps.length)
            throw Error('SEQUENCE_INVALID');
          if(interpreted.status==='SEQUENCE_COMPLETE'&&q.completed===q.steps.length){
            setSequence(q);setPhase('IDLE');setMessage('Todos los pasos tienen receipts verificados.');return;
          }
          if(interpreted.status==='SEQUENCE_BLOCKED'){
            setSequence(q);setPhase('BLOCKED');setMessage('Hay un acuerdo sin resultado verificado. No se avanza.');return;
          }
          if(q.completed>=q.steps.length||q.steps[q.completed]!==interpreted.mode||
             q.objectiveRef!==q.ref+q.completed||typeof q.existing!=='boolean')throw Error('SEQUENCE_STEP_INVALID');
          sequenceStep=q;setSequence(q);
        }
        if(interpreted.status==='UNSUPPORTED'){
          setMessage('No se ha reconocido un objetivo de lectura admitido. No se ha ejecutado nada.');setPhase('IDLE');return;
        }
        if(interpreted.status!=='PROPOSAL_AVAILABLE'||!['status','metrics','directory','directory-agent','git','git-agent'].includes(interpreted.mode))
          throw Error('TURN_INTERPRETATION_MISMATCH');
        selected=interpreted.mode as Mode;
        // Auto-R0 (2026-12-22): una propuesta status/direct inequívoca se
        // ejecuta sola mediante execute-metadata-turn (consent = request
        // autenticada). Si el host la deniega (409 u otro), continuamos el
        // flujo manual gobernado sin alterar el acuerdo existente.
        if(selected==='status'&&sourceReply&&!interpreted.sequence&&interpreted.metadataAuto!==false){
          try{
            const autoResponse=await axios.post(`${url}/execute-metadata-turn`,{source_user_message_id:sourceTurn,assistant_message_id:sourceReply});
            const auto=autoResponse?.data;
            if(auto?.authority===false&&auto?.status==='VERIFIED'&&receiptPattern.test(auto?.receiptRef??'')){
              if(!mounted.current||activeConversation.current!==conversationId||activeTurn.current!==sourceTurn||activeReply.current!==sourceReply)return;
              verifiedTurn.current=sourceTurn;
              setReceipt(auto.receiptRef);
              setStoredReceipt({state:'VERIFIED',ref:auto.receiptRef});
              setRecovered(auto.recovered===true);
              setPhase('VERIFIED');
              // El retorno automatico a la conversacion exige el indicador fresh
              // del host; sin el, el receipt queda visible pero no se reenvia solo.
              if(autoResponse?.headers?.['x-nostromo-dispatch-fresh']==='1')onExplainResult?.(sourceTurn,sourceReply,auto.receiptRef);
              return;
            }
          }catch{ /* denial u outcome incierto: flujo manual governado */ }
        }
        if(isDirectory(selected)){
          if(!Number.isSafeInteger(interpreted.maxEntries)||interpreted.maxEntries<1||interpreted.maxEntries>20)
            throw Error('DIRECTORY_LIMIT_INVALID');
          requestedMaxEntries=interpreted.maxEntries;
          proposalMessageId=sourceReply??null;
        }
        interpretedProposal=true;
      }
      if(isDirectory(selected)&&!interpretedProposal){
        const interpreted=(await axios.post(`${url}/interpret-turn`,{source_user_message_id:sourceTurn})).data;
        if(activeConversation.current!==conversationId||activeTurn.current!==sourceTurn)return;
        if(interpreted?.status!=='PROPOSAL_AVAILABLE'||interpreted.authority!==false||
           interpreted.sourceUserMessageId!==sourceTurn||interpreted.mode!==selected||
           !Number.isSafeInteger(interpreted.maxEntries)||interpreted.maxEntries<1||interpreted.maxEntries>20){
          setPhase('BLOCKED');setMessage('El mensaje guardado no contiene una solicitud de listado admitida. No se ejecutó nada.');return;
        }
        requestedMaxEntries=interpreted.maxEntries;
      }
      if(!isDirectory(selected))requestedMaxEntries=20;
      setDirectoryMaxEntries(requestedMaxEntries);
      setMode(selected);
      const current=(await axios.get(url)).data;
      if(isR2(selected)){
        if(activeConversation.current!==conversationId||activeTurn.current!==sourceTurn)return;
        if(current?.ok!==true||current.authority!==false)throw Error('R2_CURRENT_INVALID');
        if(current.phase!=='NONE'){
          const same=modeMatches(current.plan,selected)&&boundMessage(current.plan)===sourceTurn;
          if(current.phase==='AGREED'){
            const result=(await axios.get(url+'/execution',{params:{plan_version:current.plan.plan_version,plan_hash:current.plan.plan_hash}})).data;
            if(activeConversation.current!==conversationId||activeTurn.current!==sourceTurn)return;
            if(result.authority===false&&result.status==='VERIFIED'&&receiptPattern.test(result.receiptRef??'')){
              if(same){setPlan(current.plan);verifiedTurn.current=sourceTurn;setReceipt(result.receiptRef);setStoredReceipt({state:'VERIFIED',ref:result.receiptRef});setRecovered(true);setPhase('VERIFIED');return;}
            }else{
              if(!same){setMessage('Existe un acuerdo anterior sin resultado verificado. No se ha sustituido.');setPhase('BLOCKED');return;}
              setPlan(current.plan);setRevision(current.revision);setPhase('AGREED');return;
            }
          }else if(current.phase==='PREVIEWED'&&same){setPlan(current.plan);setRevision(current.revision);setPhase('PREVIEWED');return;}
          else{setMessage('Existe un acuerdo anterior sin resolver. No se ha sustituido.');setPhase('BLOCKED');return;}
        }
        const r=(await axios.post(url+'/r2/preview',{source_user_message_id:sourceTurn,revision:current.revision})).data;
        if(activeConversation.current!==conversationId||activeTurn.current!==sourceTurn)return;
        if(r?.ok!==true||r.authority!==false||r.phase!=='PREVIEWED'||!modeMatches(r.preview,selected)||
          boundMessage(r.preview)!==sourceTurn||!planHashPattern.test(r.preview?.plan_hash??''))throw Error('R2_PREVIEW_INVALID');
        setPlan(r.preview);setRevision(r.revision);setPhase('PREVIEWED');return;
      }

      if(activeConversation.current!==conversationId)return;
      if(activeTurn.current!==sourceTurn){setPhase('IDLE');return;}
      if(current.phase!=='NONE') {
        // Legacy scope is not silently rebound to a new cwd. Preserve read-only receipt recovery.
        if(selected==='metrics' && current.plan?.objective===legacyMetricsObjective && current.plan?.expected_result===metricsExpected) {
          setPlan(null);
          if(current.phase==='AGREED') {
            const result=(await axios.get(`${url}/execution`,{params:{plan_version:current.plan.plan_version,plan_hash:current.plan.plan_hash}})).data;
            if(activeConversation.current!==conversationId)return;
            if(result.status==='VERIFIED' && typeof result.receiptRef==='string'){setReceipt(result.receiptRef);setStoredReceipt({state:'VERIFIED',ref:result.receiptRef});setRecovered(true);setPhase('VERIFIED');return;}
          }
          setMessage('El acuerdo anterior conserva su alcance original. Abre otra conversación para confirmar la ruta nueva.');setPhase('BLOCKED');return;
        }
        const sameGoal=(selected==='discovered'&&choice?current.plan?.capability_refs?.[0]===choice.toolId&&current.plan?.context_refs?.includes(choice.argumentRef)&&current.plan?.context_refs?.includes(choice.abiRef)&&current.plan?.context_refs?.includes('nostromo.proposal:'+latestReply):current.plan?.objective===objectiveFor(selected,requestedMaxEntries)&&current.plan?.expected_result===expectedFor(selected,requestedMaxEntries)) &&
          boundMessage(current.plan)===sourceTurn&&modeMatches(current.plan,selected)&&
          (!sequenceStep||current.plan.objective_ref===sequenceStep.objectiveRef);
        if(current.phase==='AGREED') {
          const result=(await axios.get(`${url}/execution`,{params:{plan_version:current.plan.plan_version,plan_hash:current.plan.plan_hash}})).data;
          if(activeConversation.current!==conversationId)return;
          if(activeTurn.current!==sourceTurn){setPhase('IDLE');return;}
          if(result.authority===false&&result.status==='VERIFIED'&&receiptPattern.test(result.receiptRef??'')){
            if(sameGoal){
              verifiedTurn.current=sourceTurn;setPlan(current.plan);setReceipt(result.receiptRef);setStoredReceipt({state:'VERIFIED',ref:result.receiptRef});setRecovered(true);setPhase('VERIFIED');return;
            }
            // Only a completed previous agreement may be superseded by the user's
            // new explicit selection. The backend retains the previous receipts.
          }else{
            if(!sameGoal){setMessage('Existe un acuerdo anterior sin resultado verificado. No se ha sustituido.');setPhase('BLOCKED');return;}
            setPlan(current.plan);setRevision(current.revision);setPhase('AGREED');return;
          }
        }else if(current.phase==='PREVIEWED'&&current.scopeBlocked===true){
          if(boundMessage(current.plan)===sourceTurn){
            setPlan(null);setPhase('BLOCKED');setMessage('Alcance no admitido: la propuesta anterior no puede ejecutarse.');return;
          }
          // A new turn may supersede an unconfirmed, server-blocked draft.
          // Its historical plan and all existing receipts remain unchanged.
        }else if(current.phase==='PREVIEWED'&&sameGoal){
          setPlan(current.plan);setRevision(current.revision);setPhase('PREVIEWED');return;
        }else{
          setMessage('Existe un acuerdo anterior sin resolver. No se ha sustituido.');setPhase('BLOCKED');return;
        }
      }
      const nextVersion=current.phase==='NONE'?1:current.plan?.plan_version+1;
      if(!Number.isSafeInteger(nextVersion)||nextVersion<1)throw Error('INVALID_NEXT_PLAN_VERSION');
      const proposal={schema:'nostromo.objective.handoff.v1',objective_ref:sequenceStep?.objectiveRef??crypto.randomUUID(),conversation_ref:conversationId,
        agreement_ref:'UNCONFIRMED',plan_hash:'0'.repeat(64),plan_version:nextVersion,execution_lane:'NOSTROMO_LOCAL',target_id:'NOSTROMO_LOCAL',
        objective:selected==='discovered'&&choice?'Consultar '+choice.toolId:objectiveFor(selected,requestedMaxEntries),
        expected_result:selected==='discovered'&&choice?'Resultado R0 verificado de '+choice.toolId:expectedFor(selected,requestedMaxEntries),
        acceptance_criteria:selected==='discovered'&&choice?[{criterion_id:'discovered-read',predicate_ref:choice.predicate}]:isGit(selected)?[{criterion_id:'git',predicate_ref:'nostromo.git.read'}]:isDirectory(selected)?[{criterion_id:'directory',predicate_ref:'nostromo.directory.read'}]:selected==='metrics'?[{criterion_id:'metrics',predicate_ref:'nostromo.metrics.read'}]:
          [{criterion_id:'mcp-live',predicate_ref:'nostromo.mcp.live'}],
        capability_refs:[selected==='discovered'&&choice?choice.capabilityRef:isGit(selected)?'nostromo_git_inspeccionar':isDirectory(selected)?'nostromo_directorio_listar':selected==='metrics'?'nostromo_metricas':'nostromo_estado'],
        context_refs:selected==='discovered'&&choice?[choice.argumentRef,choice.abiRef,messagePrefix+sourceTurn,'nostromo.proposal:'+latestReply]:isGit(selected)?[await metricsArgumentCommitment(),messagePrefix+sourceTurn,...(isAgent(selected)?[agentRef]:[])]:isDirectory(selected)?[await directoryCommitment(requestedMaxEntries),messagePrefix+sourceTurn,...(selected==='directory-agent'?[agentRef]:[]),...(proposalMessageId?['nostromo.proposal:'+proposalMessageId]:[])]:selected==='metrics'?[await metricsArgumentCommitment(),messagePrefix+sourceTurn]:[messagePrefix+sourceTurn],constraints:{no_paid_fallback:true,max_execution_seconds:isAgent(selected)?65:20},risk:'R0',
        idempotency_key:'0'.repeat(64),readback_required:true,status:'AGREED',authority:false};
      if(activeConversation.current!==conversationId)return;
      if(activeTurn.current!==sourceTurn){setPhase('IDLE');return;}
      const result=(await axios.post(`${url}/preview`,{proposal,revision:current.revision})).data;
      if(activeConversation.current!==conversationId)return;
      if(activeTurn.current!==sourceTurn){setPhase('IDLE');return;}
      if(result?.phase!=='PREVIEWED'||result?.authority!==false||boundMessage(result.preview)!==sourceTurn||
          !modeMatches(result.preview,selected)||(selected==='discovered'&&choice&&(result.preview?.capability_refs?.[0]!==choice.toolId||!result.preview?.context_refs?.includes(choice.argumentRef)||!result.preview?.context_refs?.includes(choice.abiRef)||!result.preview?.context_refs?.includes('nostromo.proposal:'+latestReply)))||(sequenceStep&&result.preview?.objective_ref!==sequenceStep.objectiveRef)||!planHashPattern.test(result.preview?.plan_hash??''))throw Error('AGREEMENT_PREVIEW_MISMATCH');
      setPlan(result.preview);setRevision(result.revision);setPhase('PREVIEWED');
    } catch (error) {if(activeConversation.current===conversationId){const code=safeFailureCode(error);setMessage(code?`No se pudo recuperar o preparar el acuerdo (${code}).`:'No se pudo recuperar o preparar el acuerdo.');setPhase('UNKNOWN');}} finally {busyRef.current=false;}
  }
  // One draft preparation per completed proposal; never confirm or dispatch
  // automatically and never poll. Existing server admission is unchanged.
  useEffect(()=>{
    if(!url||!latestTurn||!latestReply||autoPrepareReplyId!==latestReply||phase!=='IDLE'||busyRef.current)return;
    const key=url+':'+latestTurn+':'+latestReply;
    if(autoPrepared.current===key)return;
    autoPrepared.current=key;
    void prepare();
  },[url,latestTurn,latestReply,autoPrepareReplyId,phase]);
  const batchReady=phase==='PREVIEWED'&&!!sequence&&sequence.completed===0&&sequence.steps.length>=2&&sequence.steps.length<=4&&
    new Set(sequence.steps).size===sequence.steps.length&&sequence.steps.every(x=>['status','metrics','directory','git'].includes(x))&&plan?.objective_ref===sequence.ref+'0'&&
    !!latestReply&&sequence.ref.startsWith('nostromo-seq:'+latestReply+':')&&boundMessage(plan)===latestTurn;
  async function executeBatch(){
    if(!batchReady||!url||!sequence||!plan||!latestTurn||!latestReply||busyRef.current)return;
    const sourceTurn=latestTurn,sourceReply=latestReply,seq=sequence;
    busyRef.current=true;setPhase('BUSY');setMessage('');
    try{
      const {data}=await axios.post(url+'/execute-sequence',{source_user_message_id:sourceTurn,assistant_message_id:sourceReply,
        sequence_ref:seq.ref,plan_version:plan.plan_version,plan_hash:plan.plan_hash,revision},{timeout:seq.steps.length*25000+10000});
      if(activeConversation.current!==conversationId)return;
      if(activeTurn.current!==sourceTurn||activeReply.current!==sourceReply){setPhase('UNKNOWN');setMessage('Cambió el turno. Consulta los receipts guardados.');return;}
      if(data?.authority!==false||data.status!=='SEQUENCE_VERIFIED'||data.sequenceRef!==seq.ref||
         !Array.isArray(data.completed)||data.completed.length!==seq.steps.length||data.completed.some((x:{mode:Mode;receiptRef:string},i:number)=>x.mode!==seq.steps[i]||!receiptPattern.test(x.receiptRef))||
         new Set(data.completed.map((x:{receiptRef:string})=>x.receiptRef)).size!==seq.steps.length)throw Error('BATCH_RESULT_INVALID');
      setSequence({...seq,completed:seq.steps.length});setPlan(null);setPhase('IDLE');setMessage('Secuencia completa verificada. Receipts: '+data.completed.map((x:{receiptRef:string})=>x.receiptRef).join(' · '));
    }catch{if(activeConversation.current===conversationId){setPhase('UNKNOWN');setMessage('Secuencia detenida o resultado incierto. Consulta el historial antes de continuar. No se reintenta automáticamente.');}}
    finally{busyRef.current=false;}
  }
  async function execute() {
    const sourceTurn=boundMessage(plan),sourceReply=latestReply;
    if(!url||!plan||!sourceTurn||sourceTurn!==latestTurn||!replyMatches||!modeMatches(plan,mode)||busyRef.current)return;
    if(mode==='discovered'&&!plan.context_refs?.includes('nostromo.proposal:'+sourceReply)){setPhase('IDLE');setPlan(null);return;}
    if(plan.objective_ref?.startsWith('nostromo-seq:')&&(!activeReply.current||!plan.objective_ref.startsWith('nostromo-seq:'+activeReply.current+':'))){setPhase('IDLE');setPlan(null);setMessage('Cambió la respuesta que propuso la secuencia.');return;}
    busyRef.current=true;
    setPhase('BUSY');setMessage('');
    try {
      if(phase==='PREVIEWED'){
        const confirmed=(await axios.post(`${url}/confirm`,{plan_version:plan.plan_version,plan_hash:plan.plan_hash,revision})).data;
        if(confirmed?.phase!=='AGREED'||confirmed?.authority!==false||
            confirmed.plan?.plan_hash!==plan.plan_hash||boundMessage(confirmed.plan)!==sourceTurn||!modeMatches(confirmed.plan,mode))
          throw Error('AGREEMENT_CONFIRMATION_MISMATCH');
      }
      if(activeConversation.current!==conversationId)return;
      if(activeTurn.current!==sourceTurn){setPhase('UNKNOWN');setMessage('Cambió el mensaje activo. No se envió la ejecución.');return;}
      const body={plan_version:plan.plan_version,plan_hash:plan.plan_hash,source_user_message_id:sourceTurn};
      if(needsArguments(mode)){
        if(phase!=='ARGUMENTS'){
          const preview=(await axios.post(url+(isR2(mode)?'/r2/prepare':'/arguments/prepare'),body)).data;
          if(activeConversation.current!==conversationId||activeTurn.current!==sourceTurn){setPhase('IDLE');return;}
          if(isR2(mode)){
            const args=preview?.args as R2Args;
            if(preview?.ok!==true||preview.authority!==false||!['PREVIEWED','CONFIRMED'].includes(preview.phase)||
              !/^nostromo-argument:[a-f0-9-]{36}$/.test(preview.presentationRef??'')||preview.toolId!=='nostromo_tarea_iniciar'||
              !planHashPattern.test(preview.argsHash??'')||!args||Object.keys(args).sort().join(',')!=='argv,cwd,max_output,timeout_s'||
              !Array.isArray(args.argv)||args.argv.length!==2||args.argv[0]!=='mkdir'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(args.argv[1])||
              typeof args.cwd!=='string'||!args.cwd.startsWith('/')||args.timeout_s!==10||args.max_output!==256||
              !Number.isSafeInteger(preview.expiresAtMs)||preview.expiresAtMs<=Date.now())throw Error('R2_ARGUMENTS_INVALID');
            const canonical={argv:args.argv,cwd:args.cwd,max_output:args.max_output,timeout_s:args.timeout_s};
            const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(canonical)));
            const actual=Array.from(new Uint8Array(digest)).map(x=>x.toString(16).padStart(2,'0')).join('');
            if(actual!==preview.argsHash||!plan.context_refs?.includes('nostromo.args.sha256:'+actual))throw Error('R2_ARGUMENT_HASH_MISMATCH');
            if(activeConversation.current!==conversationId||activeTurn.current!==sourceTurn)return;
            setPresentation({phase:preview.phase,presentationRef:preview.presentationRef,argsHash:preview.argsHash,expiresAtMs:preview.expiresAtMs,args:canonical});
            setPhase('ARGUMENTS');return;
          }
          if(mode==='discovered'){
            const args=preview?.args;
            if(preview?.ok!==true||preview.authority!==false||!['PREVIEWED','CONFIRMED'].includes(preview.phase)||
              !/^nostromo-argument:[a-f0-9-]{36}$/.test(preview.presentationRef??'')||preview.toolId!==plan.capability_refs?.[0]||
              !planHashPattern.test(preview.argsHash??'')||!args||typeof args!=='object'||Array.isArray(args)||
              !Number.isSafeInteger(preview.expiresAtMs)||preview.expiresAtMs<=Date.now())throw Error('DISCOVERED_ARGUMENT_INVALID');
            const canonical=canonicalArgs(args);if(canonical.length>4096)throw Error('ARGUMENT_LIMIT');
            const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical));
            const actual=Array.from(new Uint8Array(digest)).map(x=>x.toString(16).padStart(2,'0')).join('');
            if(actual!==preview.argsHash||!plan.context_refs?.includes('nostromo.args.sha256:'+actual))throw Error('DISCOVERED_ARGUMENT_HASH');
            if(activeConversation.current!==conversationId||activeTurn.current!==sourceTurn||activeReply.current!==sourceReply)return;
            setPresentation({phase:preview.phase,presentationRef:preview.presentationRef,argsHash:actual,expiresAtMs:preview.expiresAtMs,args});
            setPhase('ARGUMENTS');return;
          }
          const commitment=isGit(mode)?await metricsArgumentCommitment():await directoryCommitment(directoryMaxEntries);
          if(preview?.ok!==true||preview.authority!==false||!['PREVIEWED','CONFIRMED'].includes(preview.phase)||
             !/^nostromo-argument:[a-f0-9-]{36}$/.test(preview.presentationRef??'')||
             preview.toolId!==(isGit(mode)?'nostromo_git_inspeccionar':'nostromo_directorio_listar')||'nostromo.args.sha256:'+preview.argsHash!==commitment||
             !plan.context_refs?.includes(commitment)||!Number.isSafeInteger(preview.expiresAtMs)||preview.expiresAtMs<=Date.now()||
             (isGit(mode)?Object.keys(preview.args??{}).join(',')!=='cwd'||preview.args.cwd!==METRICS_CWD:
               Object.keys(preview.args??{}).sort().join(',')!=='directory,maxEntries'||preview.args.directory!==METRICS_CWD||preview.args.maxEntries!==directoryMaxEntries))throw Error('ARGUMENT_PRESENTATION_MISMATCH');
          if(activeConversation.current!==conversationId||activeTurn.current!==sourceTurn){setPhase('IDLE');return;}
          setPresentation({phase:preview.phase,presentationRef:preview.presentationRef,argsHash:preview.argsHash,expiresAtMs:preview.expiresAtMs});
          setPhase('ARGUMENTS');return;
        }
        if(!presentation||presentation.expiresAtMs<=Date.now())throw Error('ARGUMENT_PRESENTATION_EXPIRED');
        if(presentation.phase==='PREVIEWED'){
          const confirmation=(await axios.post(url+(isR2(mode)?'/r2/confirm':'/arguments/confirm'),{...body,presentation_ref:presentation.presentationRef,args_hash:presentation.argsHash})).data;
          if(confirmation?.ok!==true||confirmation.authority!==false||confirmation.phase!=='CONFIRMED'||
             confirmation.presentationRef!==presentation.presentationRef)throw Error('ARGUMENT_CONFIRMATION_MISMATCH');
        }
        if(activeConversation.current!==conversationId||activeTurn.current!==sourceTurn){setPhase('IDLE');return;}
        if(isR2(mode)&&presentation.phase==='PREVIEWED')setPresentation({...presentation,phase:'CONFIRMED'});
      }
      if(isR2(mode)){
        const response=await axios.post(url+'/r2/execute',body,{timeout:45000,validateStatus:(code:number)=>code===200||code===403});
        if(activeConversation.current!==conversationId||activeTurn.current!==sourceTurn)return;
        const r=response.data;
        if(r?.authority===false&&r.status==='VERIFIED'&&receiptPattern.test(r.receiptRef??'')){
          verifiedTurn.current=sourceTurn;setReceipt(r.receiptRef);setStoredReceipt({state:'VERIFIED',ref:r.receiptRef});setPhase('VERIFIED');return;
        }
        if(r?.authority===false&&r.reason==='LOCAL_APPROVAL_REQUIRED'){
          setPhase('ARGUMENTS');setMessage('El propietario no está enrolado o falta autorización exacta. No se ha iniciado la tarea.');return;
        }
        setPhase('UNKNOWN');setMessage('Resultado R2 incierto. Consulta el receipt guardado; no se reintenta automáticamente.');return;
      }
      if(mode==='discovered'&&activeReply.current!==sourceReply){setPhase('IDLE');return;}
      const response=isAgent(mode)
        ?await axios.post(`${url}/execute-turn`,{...body,execution_mode:'agent'},{timeout:75000})
        :await axios.post(`${url}/execute-turn`,body);
      const result=response.data;
      if(activeConversation.current!==conversationId)return;
      if(activeTurn.current!==sourceTurn){setPhase('UNKNOWN');setMessage('Cambió el mensaje activo. Consulta el receipt guardado.');return;}
      if(result.authority===false && result.status==='VERIFIED' && result.sourceUserMessageId===sourceTurn && (mode==='discovered'?(result.recovered===true||(plan.capability_refs?.[0]==='nostromo_tarea_listar'&&result.observation?.taskRead===true)||(plan.capability_refs?.[0]==='nostromo_inventario_workspace'&&result.observation?.inventoryRead===true)||(plan.capability_refs?.[0]==='nostromo_inventario_cli'&&result.observation?.cliRead===true)||(plan.capability_refs?.[0]==='nostromo_herramientas'&&result.observation?.catalogRead===true)||(plan.capability_refs?.[0]==='nostromo_git_inspeccionar'&&result.gitRead===true)||(plan.capability_refs?.[0]==='nostromo_directorio_listar'&&result.directoryRead===true)):isGit(mode)?result.gitRead===true:isDirectory(mode)?result.directoryRead===true:mode==='metrics'?result.metricsRead===true:result.mcpLive===true) && typeof result.receiptRef==='string' && receiptPattern.test(result.receiptRef)){
        if(mode==='discovered'&&result.recovered!==true){
          const value=result.observation??(result.gitRead===true?{head:result.head,branch:result.branch,dirty:result.dirty,truncated:result.truncated}:result.directoryRead===true?{entries:result.entries,truncated:result.truncated}:null);
          const json=JSON.stringify(value);if(!value||json.length>8192)throw Error('DISCOVERED_RESULT_INVALID');
          setGenericResult(json);
        }
        if(isDirectory(mode)){
          if(result.recovered!==true){
            if(!Array.isArray(result.entries)||result.entries.length>20||
              result.entries.some((n:unknown)=>typeof n!=='string'||n.length>255||n.includes('/')))throw Error('DIRECTORY_RESULT_INVALID');
            setDirectoryResult({entries:result.entries,truncated:result.truncated===true});
          }else setDirectoryResult(null);
        }
        if(isGit(mode)&&result.recovered!==true){
          if(!/^[a-f0-9]{40,64}$/.test(result.head??'')||!/^[A-Za-z0-9_./-]{0,200}$/.test(result.branch??'')||typeof result.dirty!=='boolean')throw Error('GIT_RESULT_INVALID');
          setGitResult({head:result.head,branch:result.branch,dirty:result.dirty,truncated:result.truncated===true});
        }
        verifiedTurn.current=sourceTurn;setReceipt(result.receiptRef);setStoredReceipt({state:'VERIFIED',ref:result.receiptRef});setRecovered(result.recovered===true);setPhase('VERIFIED');
        // Fresh verified read from the active proposal only; persisted projection is required by host.
        if(mounted.current&&inline&&(mode==='status'||mode==='metrics'||isGit(mode)||isDirectory(mode)||mode==='discovered')&&!sequence&&sourceReply===autoPrepareReplyId&&
           activeReply.current===sourceReply&&sourceReply&&onExplainResult&&result.recovered!==true&&
           response.headers?.['x-nostromo-dispatch-fresh']==='1'){
          try{
            if(onExplainResult(sourceTurn,sourceReply,result.receiptRef))setReturnRequested(true);
          }catch{
            setMessage('Resultado guardado. No se pudo iniciar la explicación de Luna.');
          }
        }
      }else {setMessage('Resultado no verificado. Reabre la consulta para comprobar el estado guardado.');setPhase('UNKNOWN');}
    } catch (error) {if(activeConversation.current===conversationId){const code=safeFailureCode(error);setMessage(code?`No se pudo confirmar el resultado (${code}). Comprueba el estado guardado antes de repetir.`:'No se pudo confirmar el resultado. Comprueba el estado guardado antes de repetir.');setPhase('UNKNOWN');}} finally {busyRef.current=false;}
  }
  const pending=!!plan&&(phase==='PREVIEWED'||phase==='AGREED')&&(!inline||replyMatches&&boundMessage(plan)===latestTurn);
  const verifiedCurrent=phase==='VERIFIED'&&(!inline||replyMatches&&!!plan&&boundMessage(plan)===latestTurn&&verifiedTurn.current===latestTurn);
  return <section aria-label="Consulta gobernada del MCP" className="min-w-0 space-y-3 break-words rounded-lg border border-border-medium p-3 text-text-primary sm:p-4">
    {inline?<p className="text-xs text-text-primary">Estado de esta propuesta{plan&&boundMessage(plan)===latestTurn?' · Plan '+plan.plan_version:''}</p>:null}
    <h4>Consulta gobernada del MCP</h4>
    {!inline?<p className="text-sm text-text-secondary">Consulta vinculada al mensaje del usuario. Preparar una propuesta no ejecuta el MCP; toda ejecución requiere una confirmación explícita. Las lecturas directas no cargan modelos. El receipt se guarda en esta conversación.</p>:null}
    {!valid?<p role="status">Abre una conversación guardada para continuar.</p>:null}
    {valid&&!latestTurn?<p role="status">Espera a que termine la respuesta o abre un mensaje de usuario guardado.</p>:null}
    {valid&&(!inline||phase==='UNKNOWN'||phase==='BLOCKED')?<div aria-label="Readback privado de receipt E5" data-testid="nostromo-e5-stored-receipt">
      {storedReceipt.state==='CHECKING'?<p role="status">Consultando receipt E5 guardado (solo lectura)…</p>:null}
      {storedReceipt.state==='VERIFIED'?<p role="status">
        Receipt E5 verificado en la conversación autenticada: <code>{storedReceipt.ref}</code>.
        Esta lectura no repite la ejecución MCP ni acredita otros históricos.
      </p>:null}
      {storedReceipt.state==='NONE'?<p>Sin receipt E5 verificable en esta lectura. No se ha inspeccionado todo el historial MCP.</p>:null}
      {storedReceipt.state==='PENDING'?<p>Acuerdo E5 presente, sin receipt verificable todavía. No se ejecuta ningún reintento.</p>:null}
      {storedReceipt.state==='UNKNOWN'?<p>Readback E5 UNKNOWN: no se ha acreditado ningún receipt en esta lectura.</p>:null}
    </div>:null}
    {valid&&conversationId&&!inline?<ReceiptHistory key={conversationId} conversationId={conversationId}/>:null}
    {valid && latestTurn && (!inline||phase==='UNKNOWN') && !message.startsWith('Alcance no admitido:') && ['IDLE','UNKNOWN','BLOCKED'].includes(phase)?<div className="space-y-3">
      <fieldset className="space-y-2">
        <legend className="font-medium">Preparar una lectura</legend>
        <p className="text-sm text-text-secondary">Elige el objetivo. Verás el plan y los argumentos antes de confirmar.</p>
        <div role="group" aria-label="Lecturas sin cambios" className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <button className={actionButtonClass} type="button" onClick={()=>prepare()}>Preparar objetivo del mensaje</button>
          <button className={actionButtonClass} type="button" onClick={()=>prepare('status')}>Consultar estado MCP</button>
          <button className={actionButtonClass} type="button" onClick={()=>prepare('metrics')}>Consultar métricas R0</button>
          <button className={actionButtonClass} type="button" onClick={()=>prepare('git')}>Inspeccionar Git R0</button>
          <button className={actionButtonClass} type="button" onClick={()=>prepare('directory')}>Listar directorio R0</button>
          <button className={actionButtonClass} type="button" onClick={()=>prepare('directory-agent')}>Listar con agente local</button>
        </div>
      </fieldset>
      <fieldset className="space-y-2 border-t border-border-medium pt-3">
        <legend className="font-medium">Operación con cambios · R2</legend>
        <p className="text-sm text-text-secondary">Crear un directorio modifica el sistema. La propuesta no inicia la tarea; requiere confirmar el objetivo y los argumentos.</p>
        <button className={actionButtonClass} type="button" onClick={()=>prepare('r2-directory')}>Preparar creación de directorio R2</button>
      </fieldset>
    </div>:null}
    {discovered?.source===latestTurn&&discovered.reply===latestReply&&phase==='IDLE'?<div aria-label="Capacidades descubiertas" className="space-y-2"><p>Herramientas R0 disponibles. Selecciona la que corresponde al objetivo; todavía no se ha ejecutado nada.</p><div role="group" aria-label="Capacidades disponibles" className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">{discovered.candidates.map(c=><button className={actionButtonClass} key={c.toolId} type="button" onClick={()=>prepare('discovered',c)}>{c.toolId}</button>)}</div></div>:null}
    {sequence?<div aria-label="Secuencia de lecturas">
      <p>Plan compuesto: {sequence.steps.length} pasos · {sequence.completed} verificados en el último readback.</p>
      <ol>{sequence.steps.map((step,i)=><li key={step}>{i+1}. {objectiveFor(step)}{i<sequence.completed?' — verificado':''}</li>)}</ol>
      {batchReady?<div><p>Consentimiento para todas las lecturas directas R0 en el orden mostrado. Hasta 20 segundos por paso; se detiene si un resultado no se verifica. Sin cambios ni inferencia.</p>
      <ul>{sequence.steps.map(step=><li key={step}>{objectiveFor(step)}: <code>{JSON.stringify(step==='status'?{}:step==='directory'?directoryArgsFor():{cwd:METRICS_CWD})}</code></li>)}</ul>
        <button className={confirmButtonClass} type="button" onClick={executeBatch}>{sequence.steps.length===2?'Confirmar y ejecutar ambas lecturas':'Confirmar y ejecutar todas las lecturas'}</button></div>:null}
      {phase==='VERIFIED'?<button className={actionButtonClass} type="button" onClick={()=>prepare()}>Comprobar y preparar siguiente paso</button>:null}
    </div>:null}
    {pending&&plan?<div className="space-y-1"><p className="font-medium">{plan.objective}</p><p className="text-sm">Resultado esperado: {plan.expected_result}</p>
      {mode==='metrics'?<p>Parámetros confirmados: <code>cwd={METRICS_CWD}</code>. No se ejecutan comandos ni se modifica el sistema.</p>:null}
      {isAgent(mode)?<p>Modo agente local: hasta 65 segundos, sin proveedor de pago. Sólo la lectura acordada.</p>:null}
      {inline&&(mode==='status'||mode==='metrics'||isGit(mode)||isDirectory(mode)||mode==='discovered')&&!sequence&&onExplainResult?<p className="text-xs text-text-primary">Tras una lectura nueva verificada, Luna explicará el resultado automáticamente.</p>:null}
      <details className="text-xs"><summary>Mensaje de origen</summary><code className="break-all">{boundMessage(plan)??'Sin vínculo'}</code></details>
      <button className={needsArguments(mode)&&phase!=='PREVIEWED'?actionButtonClass:confirmButtonClass} type="button" disabled={!latestTurn||boundMessage(plan)!==latestTurn} onClick={execute} >{needsArguments(mode)?(phase==='PREVIEWED'?'Confirmar objetivo y revisar argumentos':'Revisar argumentos'):(phase==='PREVIEWED'?'Confirmar y consultar':'Consultar MCP')}</button></div>:null}
    {phase==='ARGUMENTS'&&presentation&&plan?<div aria-label="Argumentos del listado">
      {isR2(mode)?<><p>Operación material. La confirmación de estos argumentos permite ejecutar al propietario enrolado.</p><pre>{JSON.stringify(presentation.args,null,2)}</pre></>:mode==='discovered'?<pre>{JSON.stringify(presentation.args,null,2)}</pre>:isGit(mode)?<p>Repositorio: <code>{METRICS_CWD}</code>. Sólo HEAD, rama y estado de cambios.</p>:<p>Directorio: <code>{METRICS_CWD}</code>. Máximo {directoryMaxEntries} nombres; no se lee contenido.</p>}
      <p>{presentation.phase==='CONFIRMED'?'Argumentos confirmados anteriormente.':'Comprueba los argumentos antes de ejecutar.'}</p>
      <button className={confirmButtonClass} type="button" disabled={!latestTurn||boundMessage(plan)!==latestTurn} onClick={execute}>{isR2(mode)?(presentation.phase==='CONFIRMED'?'Ejecutar o reconciliar tarea R2':'Confirmar argumentos y ejecutar R2'):(presentation.phase==='CONFIRMED'?'Ejecutar lectura confirmada':'Confirmar argumentos y ejecutar')}</button>
    </div>:null}
    {phase==='BUSY'?<p role="status">{isAgent(mode)?'Procesando consulta local…':'Comprobando…'}</p>:null}
    {verifiedCurrent?<div role="status" data-testid="nostromo-verified-turn" data-plan-version={plan?.plan_version} data-source-message={boundMessage(plan)??undefined}><p className="font-medium">MCP respondió; resultado verificado y guardado.</p>{inline?<><p className="text-xs">Plan {plan?.plan_version} · Esta propuesta está completada.</p><p className="text-xs">{recovered?'Receipt recuperado; no se ha repetido la ejecución.':'Ejecución confirmada y verificada.'} El texto de Luna anterior es la propuesta histórica, no el estado actual.</p></>:null}<details><summary>Receipt verificado</summary><code className="break-all">{receipt}</code></details></div>:null}
    {verifiedCurrent&&inline&&(mode==='status'||isGit(mode)||mode==='discovered'||(isDirectory(mode)&&!!directoryResult))&&!sequence&&onExplainResult&&latestTurn&&latestReply?
      <button type="button" className={actionButtonClass+' mt-1'} disabled={returnRequested||isSubmitting} onClick={()=>{
        if(returnRequested||!receiptPattern.test(receipt))return;
        if(onExplainResult(latestTurn,latestReply,receipt))setReturnRequested(true);
      }}>{returnRequested?'Explicación solicitada':'Explicar resultado con Luna'}</button>:null}
    {verifiedCurrent&&mode==='discovered'?<div aria-label="Resultado descubierto verificado">{genericResult?<pre>{genericResult}</pre>:<p>Receipt recuperado; no se repite la consulta.</p>}</div>:null}
    {verifiedCurrent&&isDirectory(mode)?(directoryResult?<div aria-label="Listado verificado">
      <p>{directoryResult.entries.length} entradas{directoryResult.truncated?' (listado limitado)':''}</p>
      <ul>{directoryResult.entries.map((name,i)=><li key={i}>{name}</li>)}</ul>
    </div>:<p>Receipt recuperado; los nombres no se almacenan en el historial de receipts.</p>):null}
    {verifiedCurrent&&isGit(mode)?(gitResult?<div aria-label="Git verificado"><p>HEAD: <code>{gitResult.head}</code></p><p>Rama: {gitResult.branch||'HEAD separado'}</p><p>{gitResult.dirty?'Cambios locales presentes':'Sin cambios locales'}{gitResult.truncated?' (salida limitada)':''}</p></div>:<p>Receipt Git recuperado; no se repite la lectura.</p>):null}
    {message?<p role="status">{message}</p>:null}
  </section>;
}
