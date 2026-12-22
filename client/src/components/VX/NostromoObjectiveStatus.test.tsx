import React from 'react';
import axios from 'axios';
import {fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import NostromoObjectiveStatus,{latestUserTurn} from './NostromoObjectiveStatus';

jest.mock('axios');
const get=axios.get as jest.Mock;
const post=axios.post as jest.Mock;
const conversationId='11111111-2222-4333-8444-555555555555';
const id='11111111-2222-4333-8444-666666666666';
const next='11111111-2222-4333-8444-777777777777';
const hash='a'.repeat(64);
const receipt='nostromo-receipt:'+'b'.repeat(64);
const user=(messageId=id)=>({conversationId,messageId,isCreatedByUser:true});
const plan={plan_version:1,plan_hash:hash,objective:'Consultar el estado del MCP NOSTROMO',
 expected_result:'Comprobar si el MCP NOSTROMO responde',context_refs:['nostromo.message:'+id]};
const none={data:{ok:true,authority:false,phase:'NONE',revision:0}};
beforeEach(()=>{
 get.mockReset();post.mockReset();get.mockResolvedValue(none);
 Object.defineProperty(globalThis.crypto,'randomUUID',{configurable:true,value:()=>next});
});

test('only a valid user turn in the current conversation is selected',()=>{
 expect(latestUserTurn(conversationId,[user(),{...user(next),isCreatedByUser:false}])).toBe(id);
 expect(latestUserTurn(conversationId,[user(),{...user(next),conversationId:next}])).toBe(id);
 expect(latestUserTurn(conversationId,[user(),user('temporary')])).toBeNull();
 expect(latestUserTurn(conversationId,[])).toBeNull();
});
test('separates read-only proposal actions from the change-making R2 operation',async()=>{
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]}/>);
 await screen.findByText(/Sin receipt E5 verificable en esta lectura/);
 const readGroup=screen.getByRole('group',{name:'Lecturas sin cambios'});
 const statusButton=within(readGroup).getByRole('button',{name:'Consultar estado MCP'});
 expect(statusButton).toHaveClass('min-h-11','border-border-medium','focus-visible:ring-2');
 expect(screen.getByRole('button',{name:'Consultar historial de receipts'})).toHaveClass('min-h-11','border-border-medium');
 expect(within(readGroup).queryByRole('button',{name:'Preparar creación de directorio R2'})).toBeNull();
 const r2=screen.getByRole('button',{name:'Preparar creación de directorio R2'});
 expect(r2).toHaveClass('min-h-11');
 expect(screen.getByText(/La propuesta no inicia la tarea/)).toBeTruthy();
 expect(post).not.toHaveBeenCalled();
});
test('new confirmed read dispatches exact source turn and shows only verified receipt',async()=>{
 post.mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:plan}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'AGREED',revision:2,plan}})
 .mockResolvedValueOnce({data:{authority:false,status:'VERIFIED',sourceUserMessageId:id,mcpLive:true,receiptRef:receipt}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Consultar estado MCP'}));
 const confirm=await screen.findByRole('button',{name:'Confirmar y consultar'});
 expect(confirm).toHaveClass('min-h-11','bg-green-700','focus-visible:ring-2');
 expect(post.mock.calls[0][1].proposal.context_refs).toEqual(['nostromo.message:'+id]);
 fireEvent.click(confirm);
 await screen.findByText(/MCP respondió; resultado verificado/);
 expect(post.mock.calls[2]).toEqual(['/api/nostromo/objectives/'+conversationId+'/execute-turn',{
  plan_version:1,plan_hash:hash,source_user_message_id:id}]);
});
test('direct Git R0 action prepares the canonical read plan for the fixed workspace',async()=>{
 const {createHash}=require('node:crypto');
 const {TextEncoder}=require('node:util');
 Object.defineProperty(globalThis,'TextEncoder',{configurable:true,value:TextEncoder});
 const args={cwd:'/home/elkakas314/librechat/vx'};
 const argsHash=createHash('sha256').update(JSON.stringify(args)).digest('hex');
 Object.defineProperty(globalThis.crypto,'subtle',{configurable:true,value:{digest:async(algorithm,data)=>{
  expect(algorithm).toBe('SHA-256');
  expect(Buffer.from(data).toString('utf8')).toBe(JSON.stringify(args));
  return Uint8Array.from(Buffer.from(argsHash,'hex')).buffer;
 }}});
 const gitPlan={...plan,objective:'Inspeccionar Git del proyecto NOSTROMO',
  expected_result:'Obtener HEAD, rama y estado de cambios sin modificar el repositorio',
  capability_refs:['nostromo_git_inspeccionar'],
  context_refs:['nostromo.args.sha256:'+argsHash,'nostromo.message:'+id]};
 post.mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:gitPlan}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Inspeccionar Git R0'}));
 await screen.findByRole('button',{name:'Confirmar objetivo y revisar argumentos'});
 expect(post.mock.calls[0][0]).toBe('/api/nostromo/objectives/'+conversationId+'/preview');
 expect(post.mock.calls[0][1].proposal.capability_refs).toEqual(['nostromo_git_inspeccionar']);
 expect(post.mock.calls[0][1].proposal.context_refs).toEqual(['nostromo.args.sha256:'+argsHash,'nostromo.message:'+id]);
 expect(post.mock.calls[0][1].proposal.risk).toBe('R0');
 expect(post.mock.calls[0][1].proposal.constraints.no_paid_fallback).toBe(true);
 expect(post).toHaveBeenCalledTimes(1);
});
test('no dispatch while generating or after the source turn changes',async()=>{
 post.mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:plan}});
 const view=render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]} isSubmitting/>);
 expect(screen.queryByRole('button',{name:'Consultar estado MCP'})).toBeNull();
 view.rerender(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Consultar estado MCP'}));
 await screen.findByRole('button',{name:'Confirmar y consultar'});
 view.rerender(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),user(next)]}/>);
 await waitFor(()=>expect(screen.queryByRole('button',{name:'Confirmar y consultar'})).toBeNull());
 expect(post).toHaveBeenCalledTimes(1);
});
test('mismatched confirmation does not execute',async()=>{
 post.mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:plan}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'AGREED',plan:{...plan,context_refs:['nostromo.message:'+next]}}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Consultar estado MCP'}));
 fireEvent.click(await screen.findByRole('button',{name:'Confirmar y consultar'}));
 await screen.findByText(/No se pudo confirmar el resultado/);
 expect(post).toHaveBeenCalledTimes(2);
});

test('new source turn can prepare next version only after previous agreement has verified receipt',async()=>{
 const previous={data:{ok:true,authority:false,phase:'AGREED',revision:2,plan}};
 const priorReceipt={data:{authority:false,status:'VERIFIED',receiptRef:receipt}};
 get.mockImplementation((url:string)=>Promise.resolve(url.endsWith('/execution')?priorReceipt:previous));
 const newPlan={...plan,plan_version:2,context_refs:['nostromo.message:'+next]};
 post.mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:3,preview:newPlan}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),user(next)]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Consultar estado MCP'}));
 await screen.findByRole('button',{name:'Confirmar y consultar'});
 expect(post.mock.calls[0][1].proposal.plan_version).toBe(2);
 expect(post.mock.calls[0][1].proposal.context_refs).toEqual(['nostromo.message:'+next]);
});
test('an unresolved previous agreement is not overwritten by another turn',async()=>{
 const previous={data:{ok:true,authority:false,phase:'AGREED',revision:2,plan}};
 get.mockImplementation((url:string)=>Promise.resolve(url.endsWith('/execution')?{data:{status:'UNKNOWN',authority:false}}:previous));
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),user(next)]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Consultar estado MCP'}));
 await screen.findByText(/Existe un acuerdo anterior sin resultado verificado/);
 expect(post).not.toHaveBeenCalled();
});

test.each([false,true])('directory (agent=%s) requires separate explicit argument confirmation and shows bounded result',async(agent)=>{
 const {createHash}=require('node:crypto');
 const {TextEncoder}=require('node:util');
 Object.defineProperty(globalThis,'TextEncoder',{configurable:true,value:TextEncoder});
 const args={directory:'/home/elkakas314/librechat/vx',maxEntries:20};
 const argsHash=createHash('sha256').update(JSON.stringify(args)).digest('hex');
 Object.defineProperty(globalThis.crypto,'subtle',{configurable:true,value:{digest:async()=>Uint8Array.from(Buffer.from(argsHash,'hex')).buffer}});
 const dirPlan={...plan,objective:'Listar directorio del proyecto NOSTROMO',expected_result:'Obtener hasta 20 nombres sin leer archivos',
  context_refs:['nostromo.args.sha256:'+argsHash,'nostromo.message:'+id,...(agent?['nostromo.execution:agent']:[])]};
 const presentationRef='nostromo-argument:'+next;
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,mode:agent?'directory-agent':'directory',maxEntries:20}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:dirPlan}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'AGREED',revision:2,plan:dirPlan}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',presentationRef,argsHash,toolId:'nostromo_directorio_listar',args,expiresAtMs:Date.now()+60000}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'CONFIRMED',presentationRef}})
 .mockResolvedValueOnce({data:{authority:false,status:'VERIFIED',sourceUserMessageId:id,directoryRead:true,receiptRef:receipt,entries:['README.md','src'],truncated:false}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[{...user(),text:agent?'Lista el directorio del proyecto NOSTROMO con el agente local':'Lista el directorio del proyecto NOSTROMO'}]}/>);
 fireEvent.click(screen.getByRole('button',{name:agent?'Listar con agente local':'Listar directorio R0'}));
 fireEvent.click(await screen.findByRole('button',{name:'Confirmar objetivo y revisar argumentos'}));
 const confirm=await screen.findByRole('button',{name:'Confirmar argumentos y ejecutar'});
 expect(post).toHaveBeenCalledTimes(4);
 expect(post.mock.calls[0][0]).toMatch(/interpret-turn$/);
 expect(post.mock.calls[3][0]).toMatch(/arguments\/prepare$/);
 fireEvent.click(confirm);
 await screen.findByText('README.md');
 expect(post.mock.calls[4][0]).toMatch(/arguments\/confirm$/);
 expect(post.mock.calls[5][0]).toMatch(/execute-turn$/);
 expect(post.mock.calls[1][1].proposal.constraints.max_execution_seconds).toBe(agent?65:20);
 expect(post.mock.calls[5][1].execution_mode).toBe(agent?'agent':undefined);
 expect(post.mock.calls[1][1].proposal.context_refs.includes('nostromo.execution:agent')).toBe(agent);
 if(agent)expect(post.mock.calls[5][2].timeout).toBe(75000);

 expect(post).toHaveBeenCalledTimes(6);
});

test('execution denial shows only the safe host reason and does not claim a receipt',async()=>{
 const {createHash}=require('node:crypto');
 const {TextEncoder}=require('node:util');
 Object.defineProperty(globalThis,'TextEncoder',{configurable:true,value:TextEncoder});
 const args={directory:'/home/elkakas314/librechat/vx',maxEntries:20};
 const argsHash=createHash('sha256').update(JSON.stringify(args)).digest('hex');
 Object.defineProperty(globalThis.crypto,'subtle',{configurable:true,value:{digest:async()=>Uint8Array.from(Buffer.from(argsHash,'hex')).buffer}});
 const dirPlan={...plan,objective:'Listar directorio del proyecto NOSTROMO',expected_result:'Obtener hasta 20 nombres sin leer archivos',
  context_refs:['nostromo.args.sha256:'+argsHash,'nostromo.message:'+id,'nostromo.execution:agent','nostromo.proposal:'+next]};
 const presentationRef='nostromo-argument:'+next,assistant={...user(next),isCreatedByUser:false,parentMessageId:id};
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'directory-agent',maxEntries:20}})
  .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:dirPlan}})
  .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'AGREED',revision:2,plan:dirPlan}})
  .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',presentationRef,argsHash,toolId:'nostromo_directorio_listar',args,expiresAtMs:Date.now()+60000}})
  .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'CONFIRMED',presentationRef}})
  .mockRejectedValueOnce({response:{status:403,data:{reason:'READ_TURN_AGENT_UNVERIFIED',receiptRef:receipt}}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]} autoPrepareReplyId={next}/>);
 fireEvent.click(await screen.findByRole('button',{name:'Confirmar objetivo y revisar argumentos'}));
 fireEvent.click(await screen.findByRole('button',{name:'Confirmar argumentos y ejecutar'}));
 const message=await screen.findByText(/No se pudo confirmar el resultado \(READ_TURN_AGENT_UNVERIFIED\)/);
 expect(message.textContent).not.toContain(receipt);
 expect(post.mock.calls.filter(call=>String(call[0]).endsWith('/execute-turn'))).toHaveLength(1);
 expect(screen.queryByText(/Receipt verificado/)).toBeNull();
});


test('saved message interpretation prepares a preview without executing a tool',async()=>{
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,mode:'status'}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:plan}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Preparar objetivo del mensaje'}));
 await screen.findByRole('button',{name:'Confirmar y consultar'});
 expect(post.mock.calls[0]).toEqual(['/api/nostromo/objectives/'+conversationId+'/interpret-turn',{source_user_message_id:id}]);
 expect(post.mock.calls[1][1].proposal.capability_refs).toEqual(['nostromo_estado']);
 expect(post).toHaveBeenCalledTimes(2);
});
test('saved directory proposal carries the user limit into the agreed argument commitment',async()=>{
 const {createHash}=require('node:crypto');
 const {TextEncoder}=require('node:util');
 Object.defineProperty(globalThis,'TextEncoder',{configurable:true,value:TextEncoder});
 const args={directory:'/home/elkakas314/librechat/vx',maxEntries:20};
 const argsHash=createHash('sha256').update(JSON.stringify(args)).digest('hex');
 Object.defineProperty(globalThis.crypto,'subtle',{configurable:true,value:{digest:async()=>Uint8Array.from(Buffer.from(argsHash,'hex')).buffer}});
 const reply={...user(next),isCreatedByUser:false,parentMessageId:id,text:'Propuesta.\n```nostromo-objective-v1\n{"capability":"directory","execution":"direct"}\n```'};
 const dirPlan={...plan,objective:'Listar directorio del proyecto NOSTROMO',expected_result:'Obtener hasta 20 nombres sin leer archivos',
  context_refs:['nostromo.args.sha256:'+argsHash,'nostromo.message:'+id,'nostromo.proposal:'+next]};
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'directory',maxEntries:20}})
  .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:dirPlan}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[{...user(),text:'Lista el directorio del proyecto NOSTROMO'},reply]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Preparar objetivo del mensaje'}));
 await screen.findByRole('button',{name:'Confirmar objetivo y revisar argumentos'});
 expect(post.mock.calls[1][1].proposal.expected_result).toBe('Obtener hasta 20 nombres sin leer archivos');
 expect(post.mock.calls[1][1].proposal.context_refs).toEqual(dirPlan.context_refs);
 expect(post).toHaveBeenCalledTimes(2);
});
test('manual directory read with an unsupported custom count never previews an agreement',async()=>{
 post.mockResolvedValueOnce({data:{status:'UNSUPPORTED',authority:false,sourceUserMessageId:id}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[{...user(),text:'Lista el directorio del proyecto NOSTROMO con máximo 10 nombres'}]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Listar directorio R0'}));
 await screen.findByText(/no contiene una solicitud de listado admitida/);
 expect(post.mock.calls[0]).toEqual(['/api/nostromo/objectives/'+conversationId+'/interpret-turn',{source_user_message_id:id}]);
 expect(post).toHaveBeenCalledTimes(1);
});
test('unrecognized message stays conversational without writing an agreement',async()=>{
 post.mockResolvedValueOnce({data:{status:'UNSUPPORTED',authority:false,sourceUserMessageId:id}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Preparar objetivo del mensaje'}));
 await screen.findByText(/No se ha reconocido un objetivo/);
 expect(post).toHaveBeenCalledTimes(1);
});
test('preparation exposes only a safe server error code when the API rejects the turn',async()=>{
 post.mockRejectedValueOnce({response:{data:{error:'TURN_INTERPRETATION_UNAVAILABLE',token:'must-not-render'}}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Preparar objetivo del mensaje'}));
 const message=await screen.findByText(/No se pudo recuperar o preparar el acuerdo \(TURN_INTERPRETATION_UNAVAILABLE\)\./);
 expect(message.textContent).not.toContain('must-not-render');
 expect(post).toHaveBeenCalledTimes(1);
});

test.each([false,true])('Git request from saved message (agent=%s) reuses confirmation and shows safe readback',async(agent)=>{
 const {createHash}=require('node:crypto');
 const {TextEncoder}=require('node:util');
 Object.defineProperty(globalThis,'TextEncoder',{configurable:true,value:TextEncoder});
 const args={cwd:'/home/elkakas314/librechat/vx'};
 const argsHash=createHash('sha256').update(JSON.stringify(args)).digest('hex');
 Object.defineProperty(globalThis.crypto,'subtle',{configurable:true,value:{digest:async()=>Uint8Array.from(Buffer.from(argsHash,'hex')).buffer}});
 const gitPlan={...plan,objective:'Inspeccionar Git del proyecto NOSTROMO',expected_result:'Obtener HEAD, rama y estado de cambios sin modificar el repositorio',
  context_refs:['nostromo.args.sha256:'+argsHash,'nostromo.message:'+id,...(agent?['nostromo.execution:agent']:[])]};
 const presentationRef='nostromo-argument:'+next;
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,mode:agent?'git-agent':'git'}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:gitPlan}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'AGREED',revision:2,plan:gitPlan}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',presentationRef,argsHash,toolId:'nostromo_git_inspeccionar',args,expiresAtMs:Date.now()+60000}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'CONFIRMED',presentationRef}})
 .mockResolvedValueOnce({data:{authority:false,status:'VERIFIED',sourceUserMessageId:id,gitRead:true,receiptRef:receipt,head:'a'.repeat(40),branch:'main',dirty:true,truncated:false}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Preparar objetivo del mensaje'}));
 fireEvent.click(await screen.findByRole('button',{name:'Confirmar objetivo y revisar argumentos'}));
 fireEvent.click(await screen.findByRole('button',{name:'Confirmar argumentos y ejecutar'}));
 await screen.findByText('a'.repeat(40));
 expect(screen.getByText('Cambios locales presentes')).toBeTruthy();
 expect(post.mock.calls[1][1].proposal.capability_refs).toEqual(['nostromo_git_inspeccionar']);
 expect(post.mock.calls[5][1].execution_mode).toBe(agent?'agent':undefined);
 expect(post).toHaveBeenCalledTimes(6);
});


test('history read is explicitly requested, includes older plans, never dispatches',async()=>{
 const rows=[{receiptRef:receipt,planVersion:2,capability:'nostromo_git_inspeccionar',outcome:'VERIFIED',risk:'R0',finishedAtMs:1700000000000},
 {receiptRef:'nostromo-receipt:'+'c'.repeat(64),planVersion:1,capability:'nostromo_estado',outcome:'UNKNOWN_OUTCOME',risk:'R0',finishedAtMs:1690000000000}];
 get.mockImplementation((url:string)=>Promise.resolve(url.endsWith('/receipts')?{data:{status:'READ_OK',authority:false,conversationId,total:2,items:rows}}:none));
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]}/>);
 expect(get.mock.calls.some(c=>c[0].endsWith('/receipts'))).toBe(false);
 fireEvent.click(screen.getByRole('button',{name:'Consultar historial de receipts'}));
 await screen.findByText(/2 receipts E5 guardados/);
 expect(screen.getByText('Resultado incierto · R0')).toBeTruthy();
 expect(screen.getByText('nostromo_estado · Plan 1')).toBeTruthy();
 expect(post).not.toHaveBeenCalled();
});
test('history denies wrong conversation and does not display stale rows',async()=>{
 get.mockImplementation((url:string)=>Promise.resolve(url.endsWith('/receipts')?{data:{status:'READ_OK',authority:false,conversationId:next,total:0,items:[]}}:none));
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Consultar historial de receipts'}));
 await screen.findByText(/Historial no verificado/);
 expect(post).not.toHaveBeenCalled();
});


test('prepares a structured proposal from the active persisted assistant reply when metadata auto is disabled',async()=>{
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false};
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'status',metadataAuto:false}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:plan}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]}/>);
 expect(post).not.toHaveBeenCalled();
 fireEvent.click(screen.getByRole('button',{name:'Preparar objetivo del mensaje'}));
 await screen.findByRole('button',{name:'Confirmar y consultar'});
 expect(post.mock.calls[0][1]).toEqual({source_user_message_id:id,assistant_message_id:next});
 expect(post).toHaveBeenCalledTimes(2);
});


test('compound objective shows its ordered plan and asks before each step',async()=>{
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false};
 const ref='nostromo-seq:'+next+':'+hash+':';
 const sequence={ref,steps:['status','metrics'],completed:0,objectiveRef:ref+'0',existing:false};
 const first={...plan,objective_ref:ref+'0'};
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'status',sequence}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:first}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'AGREED',revision:2,plan:first}})
 .mockResolvedValueOnce({data:{authority:false,status:'VERIFIED',sourceUserMessageId:id,mcpLive:true,receiptRef:receipt}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Preparar objetivo del mensaje'}));
 await screen.findByText(/Plan compuesto: 2 pasos/);
 expect(post.mock.calls[1][1].proposal.objective_ref).toBe(ref+'0');
 expect(post).toHaveBeenCalledTimes(2);
 fireEvent.click(await screen.findByRole('button',{name:'Confirmar y consultar'}));
 const advance=await screen.findByRole('button',{name:'Comprobar y preparar siguiente paso'});
 expect(post).toHaveBeenCalledTimes(4);
 const {createHash}=require('node:crypto'),{TextEncoder}=require('node:util');
 Object.defineProperty(globalThis,'TextEncoder',{configurable:true,value:TextEncoder});
 const argHash=createHash('sha256').update(JSON.stringify({cwd:'/home/elkakas314/librechat/vx'})).digest('hex');
 Object.defineProperty(globalThis.crypto,'subtle',{configurable:true,value:{digest:async()=>Uint8Array.from(Buffer.from(argHash,'hex')).buffer}});
 const second={...plan,plan_version:2,objective_ref:ref+'1',objective:'Consultar métricas de NOSTROMO en /home/elkakas314/librechat/vx',expected_result:'Obtener lectura R0 de carga, memoria y disco',context_refs:['nostromo.args.sha256:'+argHash,'nostromo.message:'+id]};
 get.mockImplementation((url:string)=>Promise.resolve(url.endsWith('/execution')?{data:{authority:false,status:'VERIFIED',receiptRef:receipt}}:{data:{ok:true,authority:false,phase:'AGREED',revision:2,plan:first}}));
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'metrics',sequence:{...sequence,completed:1,objectiveRef:ref+'1'}}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:3,preview:second}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'AGREED',revision:4,plan:second}})
 .mockResolvedValueOnce({data:{authority:false,status:'VERIFIED',sourceUserMessageId:id,metricsRead:true,receiptRef:'nostromo-receipt:'+'d'.repeat(64)}});
 fireEvent.click(advance);
 await screen.findByText(/1 verificados en el último readback/);
 expect(post.mock.calls[5][1].proposal.objective_ref).toBe(ref+'1');
 fireEvent.click(await screen.findByRole('button',{name:'Confirmar y consultar'}));
 const done=await screen.findByRole('button',{name:'Comprobar y preparar siguiente paso'});
 expect(post).toHaveBeenCalledTimes(8);
 post.mockResolvedValueOnce({data:{status:'SEQUENCE_COMPLETE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'metrics',sequence:{ref,steps:['status','metrics'],completed:2}}});
 fireEvent.click(done);
 await screen.findByText('Todos los pasos tienen receipts verificados.');
 expect(post).toHaveBeenCalledTimes(9);
 expect(screen.queryByRole('button',{name:'Confirmar y consultar'})).toBeNull();
});


test('single consent submits the exact two-read sequence once and shows both receipts',async()=>{
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false};
 const ref='nostromo-seq:'+next+':'+hash+':',sequence={ref,steps:['status','metrics'],completed:0,objectiveRef:ref+'0',existing:false};
 const first={...plan,objective_ref:ref+'0'};
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'status',sequence}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:first}})
 .mockResolvedValueOnce({data:{status:'SEQUENCE_VERIFIED',authority:false,sequenceRef:ref,completed:[{mode:'status',receiptRef:receipt},{mode:'metrics',receiptRef:'nostromo-receipt:'+'e'.repeat(64)}]}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Preparar objetivo del mensaje'}));
 const confirm=await screen.findByRole('button',{name:'Confirmar y ejecutar ambas lecturas'});
 expect(post).toHaveBeenCalledTimes(2);
 fireEvent.click(confirm);
 await screen.findByText(/Secuencia completa verificada/);
 expect(post).toHaveBeenCalledTimes(3);
 expect(post.mock.calls[2][0]).toMatch(/execute-sequence$/);
 expect(post.mock.calls[2][1]).toEqual({source_user_message_id:id,assistant_message_id:next,sequence_ref:ref,plan_version:1,plan_hash:hash,revision:1});
 expect(screen.queryByRole('button',{name:'Confirmar y ejecutar ambas lecturas'})).toBeNull();
});

test('full R0 sequence displays exact arguments before a single consent',async()=>{
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false};
 const ref='nostromo-seq:'+next+':'+hash+':';
 const steps=['status','metrics','directory','git'];
 const sequence={ref,steps,completed:0,objectiveRef:ref+'0',existing:false};
 const first={...plan,objective_ref:ref+'0'};
 const refs=steps.map((mode,i)=>({mode,receiptRef:'nostromo-receipt:'+String(i+1).repeat(64)}));
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'status',sequence}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:first}})
 .mockResolvedValueOnce({data:{status:'SEQUENCE_VERIFIED',authority:false,sequenceRef:ref,completed:refs}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Preparar objetivo del mensaje'}));
 const confirm=await screen.findByRole('button',{name:'Confirmar y ejecutar todas las lecturas'});
 expect(screen.getByText('{"directory":"/home/elkakas314/librechat/vx","maxEntries":20}')).toBeTruthy();
 expect(screen.getAllByText('{"cwd":"/home/elkakas314/librechat/vx"}')).toHaveLength(2);
 expect(screen.getByText('{}')).toBeTruthy();
 expect(post).toHaveBeenCalledTimes(2);
 fireEvent.click(confirm);
 await screen.findByText(/Secuencia completa verificada/);
 expect(post).toHaveBeenCalledTimes(3);
 expect(post.mock.calls[2][0]).toMatch(/execute-sequence$/);
 expect(screen.getByText(/4 verificados en el último readback/)).toBeTruthy();
});

test('R2 final exact argument consent dispatches directly; fallback permission denial does not claim success',async()=>{
 const {createHash}=require('node:crypto'),{TextEncoder}=require('node:util');
 Object.defineProperty(globalThis,'TextEncoder',{configurable:true,value:TextEncoder});
 const args={argv:['mkdir','demo'],cwd:'/private/effects',max_output:256,timeout_s:10};
 const argsHash=createHash('sha256').update(JSON.stringify(args)).digest('hex');
 Object.defineProperty(globalThis.crypto,'subtle',{configurable:true,value:{digest:async()=>Uint8Array.from(Buffer.from(argsHash,'hex')).buffer}});
 const r2Plan={...plan,risk:'R2',capability_refs:['nostromo_tarea_iniciar'],objective_ref:'nostromo-r2:'+'c'.repeat(64),
 objective:'Crear directorio NOSTROMO demo',context_refs:['nostromo.args.sha256:'+argsHash,'nostromo.message:'+id]};
 const presentationRef='nostromo-argument:'+next;
 post.mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:r2Plan}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'AGREED',revision:2,plan:r2Plan}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',presentationRef,argsHash,toolId:'nostromo_tarea_iniciar',args,expiresAtMs:Date.now()+60000}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'CONFIRMED',presentationRef}})
 .mockResolvedValueOnce({data:{authority:false,status:'DENIED',reason:'LOCAL_APPROVAL_REQUIRED'}})
 .mockResolvedValueOnce({data:{authority:false,status:'VERIFIED',receiptRef:receipt}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Preparar creación de directorio R2'}));
 fireEvent.click(await screen.findByRole('button',{name:'Confirmar objetivo y revisar argumentos'}));
 fireEvent.click(await screen.findByRole('button',{name:'Confirmar argumentos y ejecutar R2'}));
 await screen.findByText(/falta autorización exacta/);
 expect(post.mock.calls[0][1]).toEqual({source_user_message_id:id,revision:0});
 expect(post).toHaveBeenCalledTimes(5);
 fireEvent.click(screen.getByRole('button',{name:'Ejecutar o reconciliar tarea R2'}));
 await screen.findByText(/MCP respondió; resultado verificado/);
 expect(post.mock.calls[5][0]).toMatch(/r2\/execute$/);
 expect(post.mock.calls[5][1]).toEqual({plan_version:1,plan_hash:hash,source_user_message_id:id});
});

test('R2 mismatched presentation cannot be confirmed or executed',async()=>{
 const r2Plan={...plan,risk:'R2',capability_refs:['nostromo_tarea_iniciar'],objective_ref:'nostromo-r2:'+'c'.repeat(64),
 context_refs:['nostromo.args.sha256:'+hash,'nostromo.message:'+id]};
 post.mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:r2Plan}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'AGREED',revision:2,plan:r2Plan}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',presentationRef:'nostromo-argument:'+next,argsHash:hash,
 toolId:'nostromo_tarea_iniciar',args:{argv:['sh','demo'],cwd:'/private/effects',timeout_s:10,max_output:256},expiresAtMs:Date.now()+60000}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Preparar creación de directorio R2'}));
 fireEvent.click(await screen.findByRole('button',{name:'Confirmar objetivo y revisar argumentos'}));
 await screen.findByText(/No se pudo confirmar el resultado/);
 expect(post).toHaveBeenCalledTimes(3);
 expect(screen.queryByRole('button',{name:'Confirmar argumentos y ejecutar R2'})).toBeNull();
});


test('Luna proposal opens exactly one draft when metadata auto is disabled; no execution without click',async()=>{
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false};
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'status',metadataAuto:false}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:plan}});
 const view=render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]} autoPrepareReplyId={next}/>);
 await screen.findByRole('button',{name:'Confirmar y consultar'});
 expect(post.mock.calls.map(call=>call[0])).toEqual(['/api/nostromo/objectives/'+conversationId+'/interpret-turn','/api/nostromo/objectives/'+conversationId+'/preview']);
 view.rerender(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]} autoPrepareReplyId={next}/>);
 expect(post).toHaveBeenCalledTimes(2);
});


test('inline completed proposal recovers receipt without preparing or dispatching again',async()=>{
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false};
 get.mockImplementation(async(url:string)=>url.endsWith('/execution')?{data:{authority:false,status:'VERIFIED',receiptRef:receipt}}:{data:{ok:true,authority:false,phase:'AGREED',revision:2,plan}});
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'status',metadataAuto:false}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]} autoPrepareReplyId={next}/>);
 await screen.findByText('Plan 1 · Esta propuesta está completada.');
 expect(screen.queryByRole('button',{name:'Confirmar y consultar'})).toBeNull();
 expect(post.mock.calls.map(call=>call[0])).toEqual(['/api/nostromo/objectives/'+conversationId+'/interpret-turn']);
});


test('two consecutive Luna status proposals recover only the current plan and receipt',async()=>{
 const user2='11111111-2222-4333-8444-888888888888',reply2='11111111-2222-4333-8444-999999999999';
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false};
 const assistant2={conversationId,messageId:reply2,parentMessageId:user2,isCreatedByUser:false};
 const receipt2='nostromo-receipt:'+'e'.repeat(64),plan2={...plan,plan_version:2,plan_hash:'d'.repeat(64),context_refs:['nostromo.message:'+user2]};
 let current=plan;
 get.mockImplementation(async(url:string,opts:any)=>url.endsWith('/execution')?{data:{authority:false,status:'VERIFIED',receiptRef:opts.params.plan_version===2?receipt2:receipt}}:{data:{ok:true,authority:false,phase:'AGREED',revision:current.plan_version*2,plan:current}});
 post.mockImplementation(async(_url:string,body:any)=>({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:body.source_user_message_id,assistantMessageId:body.assistant_message_id,mode:'status',metadataAuto:false}}));
 const view=render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]} autoPrepareReplyId={next}/>);
 await screen.findByText('Plan 1 · Esta propuesta está completada.');
 current=plan2;
 view.rerender(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant,user(user2),assistant2]} autoPrepareReplyId={reply2}/>);
 await screen.findByText('Plan 2 · Esta propuesta está completada.');
 const result=screen.getByTestId('nostromo-verified-turn');
 expect(result.getAttribute('data-source-message')).toBe(user2);
 expect(result.textContent).toContain(receipt2);
 expect(result.textContent).not.toContain(receipt);
 expect(screen.queryByRole('button',{name:'Confirmar y consultar'})).toBeNull();
 expect(post.mock.calls.every(call=>call[0].endsWith('/interpret-turn'))).toBe(true);
});


test('verified status return is explicit and bound to the exact current receipt, never dispatched on mount',async()=>{
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false};
 get.mockImplementation(async(url:string)=>url.endsWith('/execution')?{data:{authority:false,status:'VERIFIED',receiptRef:receipt}}:{data:{ok:true,authority:false,phase:'AGREED',revision:2,plan}});
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'status',metadataAuto:false}});
 const explain=jest.fn(()=>true);
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]} autoPrepareReplyId={next} onExplainResult={explain}/>);
 const button=await screen.findByRole('button',{name:'Explicar resultado con Luna'});
 expect(explain).not.toHaveBeenCalled();
 fireEvent.click(button);expect(explain).toHaveBeenCalledWith(id,next,receipt);
 fireEvent.click(screen.getByRole('button',{name:'Explicación solicitada'}));expect(explain).toHaveBeenCalledTimes(1);
 expect(post.mock.calls.every(call=>call[0].endsWith('/interpret-turn'))).toBe(true);
});


test.each(['1','0',undefined])('fresh status HTTP indicator %s gates automatic return in auto-R0; recovery never infers',async(fresh)=>{
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false};
 const explain=jest.fn(()=>true);
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'status',metadataAuto:true}})
 .mockResolvedValueOnce({data:{authority:false,status:'VERIFIED',sourceUserMessageId:id,mcpLive:true,receiptRef:receipt},headers:{'x-nostromo-dispatch-fresh':fresh}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]} autoPrepareReplyId={next} onExplainResult={explain}/>);
 await waitFor(()=>expect(post).toHaveBeenCalledTimes(2));
 expect(post.mock.calls.map(c=>c[0])).toEqual([
  '/api/nostromo/objectives/'+conversationId+'/interpret-turn',
  '/api/nostromo/objectives/'+conversationId+'/execute-metadata-turn',
 ]);
 expect(explain).toHaveBeenCalledTimes(fresh==='1'?1:0);
 if(fresh==='1')expect(explain).toHaveBeenCalledWith(id,next,receipt);
 expect(post.mock.calls.filter(c=>c[0].endsWith('/execute-turn'))).toHaveLength(0);
});
test('leaving the original proposal before its receipt arrives does not auto-return',async()=>{
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false};
 const explain=jest.fn(()=>true);let resolveExecution:(v:unknown)=>void=()=>{};
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'status',metadataAuto:true}})
 .mockImplementationOnce(()=>new Promise(r=>{resolveExecution=r;}));
 const view=render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]} autoPrepareReplyId={next} onExplainResult={explain}/>);
 await waitFor(()=>expect(post).toHaveBeenCalledTimes(2));view.unmount();
 resolveExecution({data:{authority:false,status:'VERIFIED',sourceUserMessageId:id,mcpLive:true,receiptRef:receipt},headers:{'x-nostromo-dispatch-fresh':'1'}});
 await Promise.resolve();await Promise.resolve();expect(explain).not.toHaveBeenCalled();
});


test('recovered current Git receipt can explicitly request Luna explanation without reexecuting',async()=>{
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false};
 const gitPlan={...plan,objective:'Inspeccionar Git del proyecto NOSTROMO',expected_result:'Obtener HEAD, rama y estado de cambios sin modificar el repositorio',
  capability_refs:['nostromo_git_inspeccionar'],context_refs:['nostromo.message:'+id,'nostromo.execution:agent']};
 get.mockImplementation(async(url:string)=>url.endsWith('/execution')?{data:{authority:false,status:'VERIFIED',receiptRef:receipt}}:{data:{ok:true,authority:false,phase:'AGREED',revision:2,plan:gitPlan}});
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'git-agent'}});
 const explain=jest.fn(()=>true);
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]} autoPrepareReplyId={next} onExplainResult={explain}/>);
 const button=await screen.findByRole('button',{name:'Explicar resultado con Luna'});
 expect(explain).not.toHaveBeenCalled();fireEvent.click(button);
 expect(explain).toHaveBeenCalledWith(id,next,receipt);
 expect(post.mock.calls.map(call=>call[0])).toEqual(['/api/nostromo/objectives/'+conversationId+'/interpret-turn']);
 expect(screen.getByRole('button',{name:'Explicación solicitada'})).toBeDisabled();
});


test.each(['1',undefined])('fresh project read marker %s gates automatic Git return',async(fresh)=>{
 const {createHash}=require('node:crypto'),{TextEncoder}=require('node:util');
 Object.defineProperty(globalThis,'TextEncoder',{configurable:true,value:TextEncoder});
 const args={cwd:'/home/elkakas314/librechat/vx'},argsHash=createHash('sha256').update(JSON.stringify(args)).digest('hex');
 Object.defineProperty(globalThis.crypto,'subtle',{configurable:true,value:{digest:async()=>Uint8Array.from(Buffer.from(argsHash,'hex')).buffer}});
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false};
 const gitPlan={...plan,objective:'Inspeccionar Git del proyecto NOSTROMO',expected_result:'Obtener HEAD, rama y estado de cambios sin modificar el repositorio',
  context_refs:['nostromo.args.sha256:'+argsHash,'nostromo.message:'+id,'nostromo.execution:agent']};
 const presentationRef='nostromo-argument:'+next,explain=jest.fn(()=>true);
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',authority:false,sourceUserMessageId:id,assistantMessageId:next,mode:'git-agent'}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:gitPlan}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'AGREED',revision:2,plan:gitPlan}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',presentationRef,argsHash,toolId:'nostromo_git_inspeccionar',args,expiresAtMs:Date.now()+60000}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'CONFIRMED',presentationRef}})
 .mockResolvedValueOnce({data:{authority:false,status:'VERIFIED',sourceUserMessageId:id,gitRead:true,receiptRef:receipt,head:'a'.repeat(40),branch:'main',dirty:true,truncated:false},headers:{'x-nostromo-dispatch-fresh':fresh}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]} autoPrepareReplyId={next} onExplainResult={explain}/>);
 fireEvent.click(await screen.findByRole('button',{name:'Confirmar objetivo y revisar argumentos'}));
 fireEvent.click(await screen.findByRole('button',{name:'Confirmar argumentos y ejecutar'}));
 await screen.findByText('a'.repeat(40));
 expect(explain).toHaveBeenCalledTimes(fresh==='1'?1:0);
 if(fresh==='1')expect(explain).toHaveBeenCalledWith(id,next,receipt);
 expect(post.mock.calls.filter(c=>c[0].endsWith('/execute-turn'))).toHaveLength(1);
});

test('discovered R0 capability is selected and explicitly confirmed through one generic UI',async()=>{
 const {createHash}=require('node:crypto'),{TextEncoder}=require('node:util');
 Object.defineProperty(globalThis,'TextEncoder',{configurable:true,value:TextEncoder});
 const args={limit:20},argsHash=createHash('sha256').update(JSON.stringify(args)).digest('hex');
 Object.defineProperty(globalThis.crypto,'subtle',{configurable:true,value:{digest:async()=>Uint8Array.from(Buffer.from(argsHash,'hex')).buffer}});
 const tool='nostromo_tarea_listar',candidate={toolId:tool,capabilityRef:tool,risk:'R0',sourceRevision:hash,predicate:'nostromo.tasks.read',argumentRef:'nostromo.args.sha256:'+argsHash,abiRef:'nostromo.abi.sha256:'+hash};
 const selected={...plan,risk:'R0',capability_refs:[tool],context_refs:[candidate.argumentRef,candidate.abiRef,'nostromo.message:'+id,'nostromo.proposal:'+next]};
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false},presentationRef='nostromo-argument:'+next,explain=jest.fn(()=>true);
 post.mockResolvedValueOnce({data:{status:'CANDIDATES',authority:false,sourceUserMessageId:id,assistantMessageId:next,candidates:[candidate]}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',revision:1,preview:selected}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'AGREED',revision:2,plan:selected}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'PREVIEWED',presentationRef,argsHash,toolId:tool,args,expiresAtMs:Date.now()+60000}})
 .mockResolvedValueOnce({data:{ok:true,authority:false,phase:'CONFIRMED',presentationRef}})
 .mockResolvedValueOnce({data:{authority:false,status:'VERIFIED',sourceUserMessageId:id,receiptRef:receipt,observation:{taskRead:true,total:0,truncated:false,items:[]}},headers:{'x-nostromo-dispatch-fresh':'1'}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]} autoPrepareReplyId={next} onExplainResult={explain}/>);
 const button=await screen.findByRole('button',{name:tool});expect(post).toHaveBeenCalledTimes(1);
 fireEvent.click(button);
 const confirm=await screen.findByRole('button',{name:'Confirmar objetivo y revisar argumentos'});
 expect(post.mock.calls[1][1].proposal.context_refs).toEqual(selected.context_refs);
 expect(post.mock.calls[1][1].proposal.capability_refs).toEqual([tool]);fireEvent.click(confirm);
 fireEvent.click(await screen.findByRole('button',{name:'Confirmar argumentos y ejecutar'}));
 await screen.findByLabelText('Resultado descubierto verificado');expect(explain).toHaveBeenCalledTimes(1);expect(explain).toHaveBeenCalledWith(id,next,receipt);
 expect(post.mock.calls.filter(c=>c[0].endsWith('/execute-turn'))).toHaveLength(1);
});

test('unsupported maintenance scope has no execution CTA',async()=>{
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false};
 post.mockResolvedValueOnce({data:{authority:false,status:'SCOPE_UNSUPPORTED',sourceUserMessageId:id}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]} autoPrepareReplyId={next}/>);
 await screen.findByText(/Alcance no admitido/);
 expect(screen.queryByRole('button',{name:/Confirmar|Consultar estado|Listar directorio|Preparar objetivo/})).toBeNull();
 expect(post.mock.calls).toHaveLength(1);
});

test('historical CLI payload is recovered from exact receipt using GET only',async()=>{
 const item={receiptRef:receipt,planVersion:15,capability:'nostromo_inventario_cli',outcome:'VERIFIED',risk:'R0',finishedAtMs:1700000000000};
 get.mockImplementation((url:string)=>Promise.resolve(url.endsWith('/receipts')?{data:{status:'READ_OK',authority:false,conversationId,total:1,items:[item]}}:url.includes('/receipts/')?{data:{status:'READ_OK',authority:false,conversationId,receiptRef:receipt,planVersion:15,capability:item.capability,observedAtMs:item.finishedAtMs,currentState:'NOT_RECHECKED',projection:{cliRead:true,names:['git','gh'],truncated:false}}}:none));
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user()]}/>);
 fireEvent.click(screen.getByRole('button',{name:'Consultar historial de receipts'}));
 fireEvent.click(await screen.findByRole('button',{name:'Recuperar resultado del Plan 15'}));
 const result=await screen.findByLabelText('Resultado histórico verificado');expect(result.textContent).toContain('"gh"');expect(post).not.toHaveBeenCalled();
});

test('metadata Auto-R0 executes status once with receipt and no manual confirmation',async()=>{
 const assistant={conversationId,messageId:next,parentMessageId:id,isCreatedByUser:false};
 const explain=jest.fn(()=>true);
 post.mockResolvedValueOnce({data:{status:'PROPOSAL_AVAILABLE',mode:'status',authority:false,sourceUserMessageId:id,assistantMessageId:next,metadataAuto:true}})
 .mockResolvedValueOnce({data:{status:'VERIFIED',authority:false,sourceUserMessageId:id,mcpLive:true,receiptRef:receipt},headers:{'x-nostromo-dispatch-fresh':'1'}});
 render(<NostromoObjectiveStatus conversationId={conversationId} messages={[user(),assistant]} autoPrepareReplyId={next} onExplainResult={explain}/>);
 await waitFor(()=>expect(post).toHaveBeenCalledTimes(2));
 expect(post.mock.calls.map(x=>x[0])).toEqual([
  '/api/nostromo/objectives/'+conversationId+'/interpret-turn',
  '/api/nostromo/objectives/'+conversationId+'/execute-metadata-turn',
 ]);
 expect(post.mock.calls.filter(x=>x[0].endsWith('/execute-turn'))).toHaveLength(0);
 expect(post.mock.calls.filter(x=>x[0].endsWith('/preview')||x[0].endsWith('/confirm'))).toHaveLength(0);
 await waitFor(()=>expect(explain).toHaveBeenCalledWith(id,next,receipt));
});
