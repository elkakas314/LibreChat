import { atom } from 'jotai';
import { interpretSavedLocalRead } from '@librechat/vx';

/** Shared open state for the compact VX cockpit in the chat side panel. */
export const vxCockpitOpenAtom = atom(false);

export { summarizeVxConversation } from '@librechat/vx';
export type {
  VxConversationActivity,
  VxConversationActivityInput,
  VxConversationMessage,
  VxToolObservation,
} from '@librechat/vx';


/** Only a completed, bounded, profile-owned proposal opens the native cockpit.
 * Browser detection is a hint; the server re-reads owner/tenant/message and
 * interprets the exact final text before presenting a draft. No authority. */
export function findNostromoProposalReply(
  conversationId: string | null | undefined, spec: string | null | undefined,
  endpoint: string | null | undefined, messages: readonly unknown[] | null | undefined,
  isSubmitting: boolean,
): string | null {
  const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  if(isSubmitting||spec!=='nostromo-luna'||endpoint!=='ChatGPT'||!conversationId||!uuid.test(conversationId))return null;
  const rows=(messages??[]).slice(-16).filter((value):value is Record<string,unknown> =>
    !!value&&typeof value==='object'&&!Array.isArray(value)&&(value as Record<string,unknown>).conversationId===conversationId);
  let userIndex=rows.length-1;while(userIndex>=0&&rows[userIndex].isCreatedByUser!==true)userIndex--;
  if(userIndex<0)return null;
  const user=rows[userIndex],reply=rows.at(-1);
  if(!reply||reply===user||reply.isCreatedByUser!==false||reply.parentMessageId!==user.messageId||
     reply.unfinished===true||reply.error===true||typeof reply.messageId!=='string'||!uuid.test(reply.messageId)||
     typeof user.messageId!=='string'||!uuid.test(user.messageId))return null;
  const textOf=(message:Record<string,unknown>,assistant:boolean):string|null=>{
    if(Array.isArray(message.files)&&message.files.length)return null;
    if(message.content==null||Array.isArray(message.content)&&message.content.length===0)
      return typeof message.text==='string'?message.text:null;
    if(!Array.isArray(message.content)||message.content.length>32||
       message.content.some(part=>!part||typeof part!=='object'||!(assistant?['text','think']:['text']).includes(part.type)))return null;
    const parts=message.content.filter(part=>part.type==='text');
    return parts.length===1&&typeof parts[0].text==='string'&&(!message.text||message.text===parts[0].text)?parts[0].text:null;
  };
  const userText=textOf(user,false),replyText=textOf(reply,true);
  if(!userText||!replyText)return null;
  if(replyText.includes('nostromo-discovery-v1')){
    if(userText.length>8192||replyText.length>16384||replyText.includes('nostromo-objective-v1')||replyText.includes('nostromo-sequence-v1')||replyText.split('nostromo-discovery-v1').length!==2)return null;
    const marker=replyText.match(/(?:^|\n)```nostromo-discovery-v1\n([^\r\n]+)\n```[ \t]*$/);
    try{const draft=marker?JSON.parse(marker[1]):null;return draft&&!Array.isArray(draft)&&Object.keys(draft).join(',')==='query'&&typeof draft.query==='string'&&draft.query.trim()&&draft.query.length<=200&&!/[\x00-\x1f\x7f]/.test(draft.query)?reply.messageId:null;}catch{return null;}
  }
  if(!['nostromo-objective-v1','nostromo-sequence-v1'].some(marker=>replyText.includes(marker)))return null;
  const result=interpretSavedLocalRead(userText,replyText);
  return result?.intent.authority===false&&result.intent.intentClass==='LOCAL_EXECUTION'?reply.messageId:null;
}

/** Ephemeral cabin focus for the current chat composer; selection never grants authority. */
export type VxCabinFocus = {
  conversationId: string | null;
  nodeId: string;
  label: string;
  kind: 'NODE' | 'EDGE';
  selectedAt: number;
};

export const vxCabinFocusAtom = atom<VxCabinFocus | null>(null);
