'use strict';

const {validateDirectoryProposal}=require('./nostromo-objective-proposal-adapter.cjs');

const sourceUserMessageId='11111111-2222-4333-8444-666666666666';
const assistantMessageId='11111111-2222-4333-8444-777777777777';
const scope={userId:'owner',tenantId:null,conversationId:'11111111-2222-4333-8444-555555555555'};
const commitment=args=>'nostromo.args.sha256:'+JSON.stringify(args);

function plan(maxEntries=20,proposal=true){
 const args={directory:'/project',maxEntries};
 return {schema:'nostromo.objective.handoff.v1',risk:'R0',target_id:'NOSTROMO_LOCAL',execution_lane:'NOSTROMO_LOCAL',
  objective:'Listar directorio del proyecto NOSTROMO',
  expected_result:`Obtener hasta ${maxEntries} nombres sin leer archivos`,
  capability_refs:['nostromo_directorio_listar'],
  acceptance_criteria:[{criterion_id:'directory',predicate_ref:'nostromo.directory.read'}],
  constraints:{no_paid_fallback:true,max_execution_seconds:20},readback_required:true,authority:false,
  context_refs:[commitment(args),'nostromo.message:'+sourceUserMessageId,...(proposal?['nostromo.proposal:'+assistantMessageId]:[])]};
}

describe('NOSTROMO fixed directory proposal commitment',()=>{
 test('accepts only the bounded arguments reconstructed from the owner turn',async()=>{
  const interpretDiscoveryTurn=jest.fn(async(_scope,messageId,replyId)=>({status:'PROPOSAL_AVAILABLE',authority:false,
   sourceUserMessageId:messageId,assistantMessageId:replyId,mode:'directory',maxEntries:20}));
  await expect(validateDirectoryProposal({scope,plan:plan(),interpretDiscoveryTurn,expectedCwd:'/project',argumentCommitment:commitment})).resolves.toBe(true);
  expect(interpretDiscoveryTurn).toHaveBeenCalledWith(scope,sourceUserMessageId,assistantMessageId);
 });

 test('rejects a client plan that commits a different count',async()=>{
  const interpretDiscoveryTurn=async(_scope,messageId,replyId)=>({status:'PROPOSAL_AVAILABLE',authority:false,
   sourceUserMessageId:messageId,assistantMessageId:replyId,mode:'directory',maxEntries:20});
  await expect(validateDirectoryProposal({scope,plan:plan(10),interpretDiscoveryTurn,expectedCwd:'/project',argumentCommitment:commitment})).resolves.toBe(false);
 });

 test('rejects a saved request outside the protected executor capability',async()=>{
  const interpretDiscoveryTurn=async(_scope,messageId,replyId)=>({status:'PROPOSAL_AVAILABLE',authority:false,
   sourceUserMessageId:messageId,assistantMessageId:replyId,mode:'directory',maxEntries:10});
  await expect(validateDirectoryProposal({scope,plan:plan(),interpretDiscoveryTurn,expectedCwd:'/project',argumentCommitment:commitment})).resolves.toBe(false);
 });
});
