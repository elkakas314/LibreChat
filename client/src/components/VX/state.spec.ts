import { ContentTypes } from 'librechat-data-provider';
import { summarizeVxConversation, findNostromoProposalReply } from './state';

describe('summarizeVxConversation', () => {
  it('projects loaded conversation and tool results without exposing message content', () => {
    const summary = summarizeVxConversation({
      conversationId: 'conversation-1',
      endpoint: 'agents',
      agentId: 'agent-1',
      model: 'qwen2.5:3b',
      isSubmitting: false,
      messages: [
        { content: [{ type: ContentTypes.TEXT, text: 'private message text' }] },
        {
          content: [
            {
              type: ContentTypes.TOOL_CALL,
              tool_call: {
                id: 'call-1',
                type: 'function',
                function: { name: 'nostromo_estado', arguments: '{}', output: '{"ok":true}' },
              },
            },
          ],
        },
      ],
    });

    expect(summary).toEqual({
      conversationId: 'conversation-1',
      endpoint: 'agents',
      agentId: 'agent-1',
      model: 'qwen2.5:3b',
      isSubmitting: false,
      messageCount: 2,
      toolCallCount: 1,
      storedOutputCount: 1,
      historicalToolCallCount: null,
      toolCalls: [{ name: 'nostromo_estado', hasStoredOutput: true }],
    });
    expect(JSON.stringify(summary)).not.toContain('private message text');
  });

  it('keeps missing conversation state explicit and bounds the recent tool list', () => {
    const messages = Array.from({ length: 8 }, (_, index) => ({
      content: [
        {
          type: ContentTypes.TOOL_CALL as const,
          tool_call: {
            id: `call-${index}`,
            type: 'function' as const,
            function: { name: `tool_${index}`, arguments: '{}' },
          },
        },
      ],
    }));

    const summary = summarizeVxConversation({ isSubmitting: true, messages });

    expect(summary.conversationId).toBeNull();
    expect(summary.agentId).toBeNull();
    expect(summary.isSubmitting).toBe(true);
    expect(summary.toolCallCount).toBe(8);
    expect(summary.storedOutputCount).toBe(0);
    expect(summary.historicalToolCallCount).toBeNull();
    expect(summary.toolCalls).toHaveLength(6);
    expect(summary.toolCalls[0]?.name).toBe('tool_2');
    expect(summary.toolCalls[5]?.hasStoredOutput).toBe(false);
  });
});


describe('findNostromoProposalReply',()=>{
 const convo='11111111-2222-4333-8444-555555555555',userId='11111111-2222-4333-8444-666666666666',replyId='11111111-2222-4333-8444-777777777777';
 const user={conversationId:convo,messageId:userId,isCreatedByUser:true,text:'¿Puedes comprobar Git?'};
 const marker='Propuesta\n```nostromo-objective-v1\n{"capability":"git","execution":"agent"}\n```';
 const reply={conversationId:convo,messageId:replyId,parentMessageId:userId,isCreatedByUser:false,content:[{type:'think',think:'ignored'},{type:'text',text:marker}]};
 it('opens only a valid final proposal in the Luna profile',()=>{
  expect(findNostromoProposalReply(convo,'nostromo-luna','ChatGPT',[user,reply],false)).toBe(replyId);
  expect(findNostromoProposalReply(convo,'nostromo-luna','ChatGPT',[user,reply],true)).toBeNull();
  expect(findNostromoProposalReply(convo,'other','ChatGPT',[user,reply],false)).toBeNull();
  expect(findNostromoProposalReply(convo,'nostromo-luna','Ollama',[user,reply],false)).toBeNull();
  expect(findNostromoProposalReply(convo,'nostromo-luna','ChatGPT',[user,{...reply,unfinished:true}],false)).toBeNull();
  expect(findNostromoProposalReply(convo,'nostromo-luna','ChatGPT',[user,{...reply,content:[{type:'text',text:'Hola'}]}],false)).toBeNull();
  expect(findNostromoProposalReply(convo,'nostromo-luna','ChatGPT',[user,{...reply,content:[{type:'text',text:marker.replace('git','terminal')}]}],false)).toBeNull();
  expect(findNostromoProposalReply(convo,'nostromo-luna','ChatGPT',[user,{...reply,content:[{type:'tool_call'},{type:'text',text:marker}]}],false)).toBeNull();
  expect(findNostromoProposalReply(convo,'nostromo-luna','ChatGPT',[user,reply,{...user,messageId:replyId}],false)).toBeNull();
 });
});

test('generic discovery marker is a strict non-authoritative browser hint',()=>{
 const conversationId='11111111-2222-4333-8444-555555555555',uid='11111111-2222-4333-8444-666666666666',aid='11111111-2222-4333-8444-777777777777';
 const user={conversationId,messageId:uid,isCreatedByUser:true,text:'Qué trabajos tienes pendientes?'};
 const fence=String.fromCharCode(96).repeat(3);
 const reply={conversationId,messageId:aid,parentMessageId:uid,isCreatedByUser:false,text:'Propuesta\n'+fence+'nostromo-discovery-v1\n{"query":"tareas propietario"}\n'+fence};
 expect(findNostromoProposalReply(conversationId,'nostromo-luna','ChatGPT',[user,reply],false)).toBe(aid);
 expect(findNostromoProposalReply(conversationId,'nostromo-luna','ChatGPT',[user,{...reply,text:reply.text.replace('{"query":','{"authority":true,"query":')}],false)).toBeNull();
 expect(findNostromoProposalReply(conversationId,'nostromo-luna','ChatGPT',[user,{...reply,text:reply.text+' extra'}],false)).toBeNull();
});
