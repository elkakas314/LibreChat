import { lazy, Suspense, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useRecoilValue } from 'recoil';
import { Constants } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import { useScreenshot, useMessageScrolling, useScrollbarGutter, useLocalize } from '~/hooks';
import { MessagesViewProvider, useChatContext, useFileMapContext } from '~/Providers';
import { RowMountProvider, useProgressiveRowMount } from '~/hooks/Messages';
import { useChatSurface } from '~/components/Chat/Subagents/surface';
import useThreadRows from '~/hooks/Messages/useThreadRows';
import { steerOverlayHeightFamily } from '~/store/steer';
import { autoScrollAtom } from '~/store/autoScroll';
import { FLAT_THREAD, ThreadList } from './Thread';
import { fontSizeAtom } from '~/store/fontSize';
import MultiMessage from './MultiMessage';
import ScrollButton from './ScrollButton';
import PendingTurn from './PendingTurn';
import MessageNav from './MessageNav';
import { cn } from '~/utils';
import store from '~/store';
import { detectResourceChatLens } from '@librechat/vx';
import { findNostromoProposalReply } from '~/components/VX/state';
/* NOSTROMO_RESOURCE_CHAT_LENS_V1 */
const NostromoChatResourceLens = lazy(() => import('~/components/VX/NostromoChatResourceLens'));
const NostromoObjectiveStatus = lazy(() => import('~/components/VX/NostromoObjectiveStatus'));

function MessagesViewContent({
  messagesTree: _messagesTree,
  messages,
}: {
  messagesTree?: TMessage[] | null;
  messages?: TMessage[] | null;
}) {
  const localize = useLocalize();
  const fontSize = useAtomValue(fontSizeAtom);
  const { screenshotTargetRef } = useScreenshot();
  const [currentEditId, setCurrentEditId] = useState<number | string | null>(-1);

  const {
    conversation,
    contentRef,
    scrollableRef,
    messagesEndRef,
    handleSmoothToRef,
    debouncedHandleScroll,
    handleNearBottomChange,
  } = useMessageScrolling(_messagesTree);

  useScrollbarGutter(scrollableRef);

  const { conversationId } = conversation ?? {};
  const fileMap = useFileMapContext();
  const threadRows = useThreadRows(FLAT_THREAD ? messages : null, conversationId, fileMap);

  const { index, latestMessageDepth, ask } = useChatContext();
  const nostromoAgentId = useRecoilValue(store.conversationAgentIdByIndex(index));
  const nostromoEndpoint = useRecoilValue(store.effectiveEndpointByIndex(index));
  const isSubmitting = useRecoilValue(store.isSubmittingFamily(index));
  const resourceChatHint=useMemo(()=>detectResourceChatLens(
    messages?.slice(-16).map(m=>({isCreatedByUser:m.isCreatedByUser,text:m.text}))??[]
  ),[messages]);
  const showResourceChatLens=Boolean(!isSubmitting && nostromoEndpoint==='agents' &&
    nostromoAgentId && resourceChatHint.state!=='HIDDEN');
  const nostromoProposalReply=useMemo(()=>findNostromoProposalReply(
    conversationId,conversation?.spec,conversation?.endpoint,messages,isSubmitting,
  ),[conversationId,conversation?.spec,conversation?.endpoint,messages,isSubmitting]);
  const { showScrollButton, maximizeChatSpace } = useChatSurface();
  const autoScroll = useAtomValue(autoScrollAtom);
  /** Re-arm from the conversation that owns the RENDERED tree: the Recoil
   *  conversation id lags the route during warm-cache navigation, and keying
   *  off it would first mount the new tree unwindowed, then narrow it after
   *  the fact — visibly unmounting rows the user is already reading. */
  const treeConversationId = _messagesTree?.[0]?.conversationId ?? conversationId;
  const mountWindow = useProgressiveRowMount({
    tailDepth: latestMessageDepth,
    anchorBottom: autoScroll || isSubmitting,
    isSubmitting,
    conversationId: treeConversationId,
    scrollableRef,
  });

  /** The in-flight steer overlay floats above the composer over the bottom of
   *  the thread (see `InFlightSteers`); reserve an equal band here so the
   *  newest message rests above it and older ones scroll behind. */
  const overlayConversationId = conversationId ?? Constants.NEW_CONVO;
  const steerOverlayHeight = useAtomValue(steerOverlayHeightFamily(overlayConversationId));

  return (
    <>
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="relative min-h-0 flex-1">
          <div
            className="scrollbar-gutter-stable"
            onScroll={debouncedHandleScroll}
            ref={scrollableRef}
            style={{
              height: '100%',
              overflowY: 'auto',
              width: '100%',
              /** The mount hook pins the anchor row itself (document-space
               *  measurement); native scroll anchoring reacting to the same
               *  insertions would double-correct. */
              overflowAnchor: mountWindow != null ? 'none' : undefined,
            }}
          >
            <div
              ref={contentRef}
              className="flex flex-col pb-9 pt-14"
              style={
                steerOverlayHeight > 0
                  ? { paddingBottom: `calc(2.25rem + ${steerOverlayHeight}px)` }
                  : undefined
              }
            >
              {(_messagesTree && _messagesTree.length == 0) || _messagesTree === null ? (
                <div
                  className={cn(
                    'flex w-full items-center justify-center p-3 text-text-secondary',
                    fontSize,
                  )}
                >
                  {localize('com_ui_nothing_found')}
                </div>
              ) : (
                <>
                  <div ref={screenshotTargetRef} data-testid="screenshot-target">
                    <RowMountProvider mountWindow={mountWindow}>
                      {FLAT_THREAD && threadRows ? (
                        <ThreadList
                          rows={threadRows}
                          setCurrentEditId={setCurrentEditId}
                          currentEditId={currentEditId ?? null}
                        />
                      ) : (
                        <MultiMessage
                          messagesTree={_messagesTree}
                          messageId={conversationId ?? null}
                          setCurrentEditId={setCurrentEditId}
                          currentEditId={currentEditId ?? null}
                        />
                      )}
                    </RowMountProvider>
                  </div>
                  <PendingTurn
                    scrollableRef={scrollableRef}
                    messages={messages}
                    maximizeChatSpace={maximizeChatSpace}
                  />
                  {showResourceChatLens ? (
                    <Suspense fallback={null}>
                      <NostromoChatResourceLens
                        conversationId={conversationId ?? null}
                        agentId={nostromoAgentId}
                        messages={messages}
                      />
                    </Suspense>
                  ) : null}
                </>
              )}
              <div
                id="messages-end"
                className="group h-0 w-full flex-shrink-0"
                ref={messagesEndRef}
              />
            </div>
          </div>

          <ScrollButton
            conversationId={overlayConversationId}
            enabled={showScrollButton}
            maximizeChatSpace={maximizeChatSpace}
            scrollableRef={scrollableRef}
            messagesEndRef={messagesEndRef}
            scrollHandler={handleSmoothToRef}
            onNearBottomChange={handleNearBottomChange}
            overlayHeight={steerOverlayHeight}
          />

          <MessageNav scrollableRef={scrollableRef} />
        </div>
      {nostromoProposalReply ? (
        <Suspense fallback={null}>
          <div data-testid="nostromo-agreement-dock" className="mx-auto max-h-[35dvh] w-full max-w-3xl shrink-0 overflow-y-auto rounded-t-xl border border-border-medium bg-surface-secondary px-3 py-2">
            <NostromoObjectiveStatus
              key={conversationId+':'+nostromoProposalReply}
              conversationId={conversationId}
              messages={messages}
              isSubmitting={isSubmitting}
              autoPrepareReplyId={nostromoProposalReply}
              onExplainResult={(sourceId,replyId,receiptRef)=>{
                if(isSubmitting||replyId!==nostromoProposalReply||!/^nostromo-receipt:[a-f0-9]{64}$/.test(receiptRef))return false;
                const source=messages?.find(m=>m.messageId===sourceId&&m.isCreatedByUser&&m.conversationId===conversationId);
                if(!source||source.files?.length||source.quotes?.length||source.manualSkills?.length)return false;
                return ask({...source,overrideUserMessageId:sourceId},{
                  isRegenerate:true,targetResponseMessageId:replyId,overrideFiles:[],overrideManualSkills:[],overrideQuotes:[],
                  overrideClientRequestId:'nostromo-result:'+receiptRef.slice('nostromo-receipt:'.length),
                })!==false;
              }}
            />
          </div>
        </Suspense>
      ) : null}

      </div>
    </>
  );
}

export default function MessagesView({
  messagesTree,
  messages,
}: {
  messagesTree?: TMessage[] | null;
  messages?: TMessage[] | null;
}) {
  return (
    <MessagesViewProvider>
      <MessagesViewContent messagesTree={messagesTree} messages={messages} />
    </MessagesViewProvider>
  );
}
