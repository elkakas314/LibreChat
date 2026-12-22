'use strict';

const {createOwnedTurnInterpreterWithDirectoryLimit,guardDirectoryObjectiveAgreement}=require('./nostromo-objective-proposal-adapter.cjs');
const {interpretSavedLocalRead}=require('@librechat/vx/dist/src/intent/intentInterpreter.js');

const conversationId='11111111-2222-4333-8444-555555555555';
const sourceUserMessageId='11111111-2222-4333-8444-666666666666';
const assistantMessageId='11111111-2222-4333-8444-777777777777';
const scope={userId:'owner',tenantId:null,conversationId};
const plan={capability_refs:['nostromo_directorio_listar'],plan_hash:'b'.repeat(64)};

function reader(rows){
 const queries=[];
 return {queries,messagesFor:()=>({findOne:async(query)=>{
  queries.push(query);
  return rows.find(row=>row.user===query.user&&row.conversationId===query.conversationId&&
   row.messageId===query.messageId&&row.isCreatedByUser===query.isCreatedByUser&&
   (query.parentMessageId===undefined||row.parentMessageId===query.parentMessageId))??null;
 }})};
}

describe('NOSTROMO directory proposal adapter',()=>{
 test('returns only the fixed count supported by the protected executor',async()=>{
  const rows=[{_id:'user',user:'owner',conversationId,messageId:sourceUserMessageId,isCreatedByUser:true,
   text:'Lista el directorio del proyecto NOSTROMO'}];
  const db=reader(rows);
  const base=jest.fn(async()=>({status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId,mode:'directory'}));
  const interpret=createOwnedTurnInterpreterWithDirectoryLimit(base,{messagesFor:db.messagesFor,interpretSavedLocalRead});
  await expect(interpret(scope,sourceUserMessageId)).resolves.toMatchObject({status:'PROPOSAL_AVAILABLE',maxEntries:20});
  expect(db.queries[0]).toMatchObject({user:'owner',tenantId:{$exists:false},conversationId,messageId:sourceUserMessageId,isCreatedByUser:true});
 });

 test('rejects explicit count changes before presenting an agreement',async()=>{
  const rows=[{_id:'user',user:'owner',conversationId,messageId:sourceUserMessageId,isCreatedByUser:true,
   text:'Lista el directorio del proyecto NOSTROMO con máximo 10 nombres'}];
  const db=reader(rows);
  const base=jest.fn(async()=>({status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId,mode:'directory'}));
  const interpret=createOwnedTurnInterpreterWithDirectoryLimit(base,{messagesFor:db.messagesFor,interpretSavedLocalRead});
  await expect(interpret(scope,sourceUserMessageId)).resolves.toMatchObject({status:'UNSUPPORTED',authority:false});
 });

 test('rejects attachments and assistant proposals not parented by the saved turn',async()=>{
  const base=jest.fn(async(_scope,_userId,replyId)=>({status:'PROPOSAL_AVAILABLE',authority:false,
   sourceUserMessageId,assistantMessageId:replyId,mode:'directory'}));
  const attached=reader([{_id:'user',user:'owner',conversationId,messageId:sourceUserMessageId,isCreatedByUser:true,
   text:'Lista el directorio del proyecto NOSTROMO',files:[{file_id:'x'}]}]);
  const attachedReader=createOwnedTurnInterpreterWithDirectoryLimit(base,{messagesFor:attached.messagesFor,interpretSavedLocalRead});
  await expect(attachedReader(scope,sourceUserMessageId,assistantMessageId)).resolves.toMatchObject({status:'UNSUPPORTED',authority:false});
  const wrongParent=reader([
   {_id:'user',user:'owner',conversationId,messageId:sourceUserMessageId,isCreatedByUser:true,
    text:'Lista el directorio del proyecto NOSTROMO'},
   {_id:'assistant',user:'owner',conversationId,messageId:assistantMessageId,isCreatedByUser:false,
    parentMessageId:'11111111-2222-4333-8444-000000000000',text:'Propuesta.\n```nostromo-objective-v1\n{"capability":"directory","execution":"direct"}\n```'},
  ]);
  const parentReader=createOwnedTurnInterpreterWithDirectoryLimit(base,{messagesFor:wrongParent.messagesFor,interpretSavedLocalRead});
  await expect(parentReader(scope,sourceUserMessageId,assistantMessageId)).resolves.toMatchObject({status:'UNSUPPORTED',authority:false});
 });

 test('gates preview, consent and pending readback through the existing agreement service',async()=>{
  const current=jest.fn(async()=>({ok:true,phase:'PREVIEWED',plan}));
  const preview=jest.fn(async()=>({ok:true}));
  const confirm=jest.fn(async()=>({ok:true}));
  const guarded=guardDirectoryObjectiveAgreement({current,preview,confirm},{validateProposal:async()=>false});
  await expect(guarded.preview(scope,plan,0)).resolves.toMatchObject({ok:false,reason:'INVALID_PROPOSAL'});
  await expect(guarded.confirm(scope,1,plan.plan_hash,0)).resolves.toMatchObject({ok:false,reason:'INVALID_CONFIRMATION'});
  await expect(guarded.current(scope)).resolves.toMatchObject({scopeBlocked:true});
  expect(preview).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
 });
});
