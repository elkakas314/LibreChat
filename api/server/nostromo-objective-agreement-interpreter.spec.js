'use strict';

const path=require('node:path');
const {createOwnedTurnInterpreter}=require(path.resolve(__dirname,'../../../nostromo/runtime/e5-metrics-20261121-r1/objective-agreement-api.cjs'));
const {createOwnedTurnInterpreterWithDirectoryLimit}=require('./nostromo-objective-proposal-adapter.cjs');
const {interpretSavedLocalRead}=require('@librechat/vx/dist/src/intent/intentInterpreter.js');

const conversationId='11111111-2222-4333-8444-555555555555';
const userMessageId='11111111-2222-4333-8444-666666666666';
const assistantMessageId='11111111-2222-4333-8444-777777777777';
const proposal='Propuesta.\n```nostromo-objective-v1\n{"capability":"directory","execution":"direct"}\n```';

function interpreter(text){
 const messages=[
  {_id:'user',user:'owner',conversationId,messageId:userMessageId,isCreatedByUser:true,text},
  {_id:'assistant',user:'owner',conversationId,messageId:assistantMessageId,parentMessageId:userMessageId,isCreatedByUser:false,text:proposal},
 ];
 const messagesFor=()=>({findOne:async query=>messages.find(row=>row.messageId===query.messageId&&
   row.user===query.user&&row.conversationId===query.conversationId&&
   (query.isCreatedByUser===undefined||row.isCreatedByUser===query.isCreatedByUser)&&
   (query.parentMessageId===undefined||row.parentMessageId===query.parentMessageId))??null});
 const base=createOwnedTurnInterpreter({messagesFor,interpretSavedLocalRead});
 return createOwnedTurnInterpreterWithDirectoryLimit(base,{messagesFor,interpretSavedLocalRead});
}

describe('NOSTROMO persisted turn interpretation',()=>{
 test('returns the executor-supported count from the saved user message',async()=>{
  const result=await interpreter('Lista el directorio del proyecto NOSTROMO')(
   {userId:'owner',tenantId:null,conversationId},userMessageId,assistantMessageId);
  expect(result).toMatchObject({status:'PROPOSAL_AVAILABLE',mode:'directory',maxEntries:20,authority:false,
   sourceUserMessageId:userMessageId,assistantMessageId});
 });

 test('rejects a saved custom count that the protected executor cannot honor',async()=>{
  const result=await interpreter('Lista el directorio del proyecto NOSTROMO con máximo 10 nombres')(
   {userId:'owner',tenantId:null,conversationId},userMessageId,assistantMessageId);
  expect(result).toMatchObject({status:'UNSUPPORTED',authority:false});
 });
});
