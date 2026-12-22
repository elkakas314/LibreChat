'use strict';

const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const DIRECTORY_CAPABILITY='nostromo_directorio_listar';
const MAX_DIRECTORY_ENTRIES=20;

function readPlainText(doc,{assistant=false}={}){
 if(!doc||doc._id===undefined||doc.files?.length)return null;
 let text=doc.text;
 if(doc.content?.length){
  if(!Array.isArray(doc.content)||doc.content.length>32)return null;
  if(assistant){
   if(doc.content.some(part=>!part||!['text','think'].includes(part.type)))return null;
   const final=doc.content.filter(part=>part.type==='text');
   if(final.length!==1||typeof final[0].text!=='string'||(text&&text!==final[0].text))return null;
   text=final[0].text;
  }else{
   if(doc.content.length!==1||doc.content[0]?.type!=='text'||typeof doc.content[0].text!=='string'||
      (text&&text!==doc.content[0].text))return null;
   text=doc.content[0].text;
  }
 }
 return typeof text==='string'&&text.trim()&&text.length<=8192?text:null;
}

/** Adds a bounded read count to results reconstructed from the saved owner turn. */
function createOwnedTurnInterpreterWithDirectoryLimit(baseInterpreter,{messagesFor,interpretSavedLocalRead}){
 if(typeof baseInterpreter!=='function'||typeof messagesFor!=='function'||typeof interpretSavedLocalRead!=='function')
  throw Error('NOSTROMO_DIRECTORY_INTERPRETER_DEPENDENCIES_REQUIRED');
 return async(scope,messageId,assistantMessageId)=>{
  const result=await baseInterpreter(scope,messageId,assistantMessageId);
  if(result?.status!=='PROPOSAL_AVAILABLE'||!['directory','directory-agent'].includes(result.mode))return result;
  const unsupported={status:'UNSUPPORTED',authority:false,sourceUserMessageId:messageId};
  if(!scope||typeof scope.userId!=='string'||!scope.userId||!UUID.test(scope.conversationId??'')||!UUID.test(messageId??'')||
     assistantMessageId!==undefined&&!UUID.test(assistantMessageId))return unsupported;
  try{
   const collection=messagesFor();if(!collection)return unsupported;
   const tenant=scope.tenantId===null?{$exists:false}:scope.tenantId;
   const user=await collection.findOne({user:scope.userId,tenantId:tenant,conversationId:scope.conversationId,
    messageId,isCreatedByUser:true,$or:[{expiredAt:null},{expiredAt:{$gt:new Date()}}]},
    {projection:{_id:1,text:1,content:1,files:1}});
   const text=readPlainText(user);if(!text)return unsupported;
   let reply;
   if(assistantMessageId!==undefined){
    const assistant=await collection.findOne({user:scope.userId,tenantId:tenant,conversationId:scope.conversationId,
     messageId:assistantMessageId,parentMessageId:messageId,isCreatedByUser:false,unfinished:{$ne:true},error:{$ne:true},
     $or:[{expiredAt:null},{expiredAt:{$gt:new Date()}}]},
     {projection:{_id:1,text:1,content:1,files:1}});
    reply=readPlainText(assistant,{assistant:true});if(!reply)return unsupported;
   }
   const parsed=interpretSavedLocalRead(text,reply);
   if(!parsed||parsed.mode!==result.mode||parsed.maxEntries!==MAX_DIRECTORY_ENTRIES)
    return unsupported;
   return {...result,maxEntries:MAX_DIRECTORY_ENTRIES};
  }catch{return unsupported;}
 };
}

async function validateDirectoryProposal({scope,plan,interpretDiscoveryTurn,expectedCwd,argumentCommitment}){
 if(!plan||plan.schema!=='nostromo.objective.handoff.v1'||plan.risk!=='R0'||plan.target_id!=='NOSTROMO_LOCAL'||
    plan.execution_lane!=='NOSTROMO_LOCAL'||plan.objective!=='Listar directorio del proyecto NOSTROMO'||
    !Array.isArray(plan.capability_refs)||plan.capability_refs.length!==1||plan.capability_refs[0]!==DIRECTORY_CAPABILITY||
    !Array.isArray(plan.acceptance_criteria)||plan.acceptance_criteria.length!==1||
    plan.acceptance_criteria[0]?.criterion_id!=='directory'||plan.acceptance_criteria[0]?.predicate_ref!=='nostromo.directory.read'||
    plan.constraints?.no_paid_fallback!==true||plan.readback_required!==true||plan.authority!==false||
    !Array.isArray(plan.context_refs)||plan.context_refs.some(ref=>typeof ref!=='string')||
    typeof interpretDiscoveryTurn!=='function'||typeof argumentCommitment!=='function')return false;
 const messageRefs=plan.context_refs.filter(ref=>ref.startsWith('nostromo.message:'));
 const proposalRefs=plan.context_refs.filter(ref=>ref.startsWith('nostromo.proposal:'));
 const agentRefs=plan.context_refs.filter(ref=>ref.startsWith('nostromo.execution:'));
 if(messageRefs.length!==1||proposalRefs.length>1||agentRefs.length>1||
    !UUID.test(messageRefs[0].slice('nostromo.message:'.length))||agentRefs.some(ref=>ref!=='nostromo.execution:agent'))return false;
 const sourceUserMessageId=messageRefs[0].slice('nostromo.message:'.length);
 const mode=agentRefs.length?'directory-agent':'directory';
 let assistantMessageId;
 if(proposalRefs.length){
  assistantMessageId=proposalRefs[0].slice('nostromo.proposal:'.length);
  if(!UUID.test(assistantMessageId))return false;
 }
 let interpreted;
 try{interpreted=await interpretDiscoveryTurn(scope,sourceUserMessageId,assistantMessageId);}catch{return false;}
 if(interpreted?.status!=='PROPOSAL_AVAILABLE'||interpreted.authority!==false||
    interpreted.sourceUserMessageId!==sourceUserMessageId||
    (assistantMessageId&&interpreted.assistantMessageId!==assistantMessageId)||interpreted.mode!==mode||
    interpreted.maxEntries!==MAX_DIRECTORY_ENTRIES)return false;
 const args=Object.freeze({directory:expectedCwd,maxEntries:MAX_DIRECTORY_ENTRIES});
 const expectedRefs=[argumentCommitment(args),messageRefs[0],...agentRefs,...proposalRefs];
 return expectedRefs.length===plan.context_refs.length&&
  [...expectedRefs].sort().join('\n')===[...plan.context_refs].sort().join('\n')&&
  plan.expected_result==='Obtener hasta 20 nombres sin leer archivos'&&
  plan.constraints.max_execution_seconds===(mode==='directory-agent'?65:20);
}

/** Keep the existing agreement service as the only writer and gate its draft/consent boundary. */
function guardDirectoryObjectiveAgreement(service,{validateProposal}){
 if(!service||typeof validateProposal!=='function')throw Error('NOSTROMO_DIRECTORY_AGREEMENT_GUARD_REQUIRED');
 const allowed=async(scope,plan)=>{
  if(!plan?.capability_refs?.includes(DIRECTORY_CAPABILITY))return true;
  try{return await validateProposal(scope,plan)===true;}catch{return false;}
 };
 return new Proxy(service,{get(target,key){
  if(key==='preview')return async(scope,proposal,revision)=>{
   if(!await allowed(scope,proposal))return {ok:false,reason:'INVALID_PROPOSAL'};
   return target.preview.call(target,scope,proposal,revision);
  };
  if(key==='confirm')return async(scope,version,hash,revision)=>{
   const current=await target.current.call(target,scope);
   if(current.ok&&current.plan?.plan_hash===hash&&!await allowed(scope,current.plan))
    return {ok:false,reason:'INVALID_CONFIRMATION'};
   return target.confirm.call(target,scope,version,hash,revision);
  };
  if(key==='current')return async(scope)=>{
   const current=await target.current.call(target,scope);
   if(current.ok&&current.phase==='PREVIEWED'&&!await allowed(scope,current.plan))return {...current,scopeBlocked:true};
   return current;
  };
  const value=Reflect.get(target,key,target);
  return typeof value==='function'?value.bind(target):value;
 }});
}

module.exports={createOwnedTurnInterpreterWithDirectoryLimit,guardDirectoryObjectiveAgreement,validateDirectoryProposal};
