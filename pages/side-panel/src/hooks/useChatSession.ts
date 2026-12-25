import { useState, useCallback, useRef } from 'react';
import { Actors, type Message, type ChatSessionMetadata, chatHistoryStore } from '@extension/storage';

/**
 * useChatSession manages the state and persistence of a single chat conversation.
 * It handles message history, session switching, and automatic synchronization with local storage.
 */
export const useChatSession = () => {
    const [messages, setMessages] = useState<Message[]>([]);
    const [chatSessions, setChatSessions] = useState<ChatSessionMetadata[]>([]);
    // A ref, not state: events for a task started or resumed a moment ago already belong to this chat.
    const sessionIdRef = useRef<string | null>(null);
    // Saves run in order, and opening or deleting a chat waits for them: neither may meet a half-written conversation.
    const saveQueueRef = useRef<Promise<unknown>>(Promise.resolve());

    // Following the newest message is useStickyScroll's job now: it only follows while the
    // view is already at the bottom, so scrolling back to read is never undone.

    /** The newest message on screen. */
    const lastMessageRef = useRef<Message | null>(null);

    /** Adds a message to a chat's history only: one that is not on screen, whose task goes on without being watched. */
    const saveMessage = useCallback((message: Message, sessionId: string) => {
        saveQueueRef.current = saveQueueRef.current
            .then(() => chatHistoryStore.addMessage(sessionId, message))
            .catch(err => console.error('Failed to save message to history:', err));
    }, []);

    /**
     * Adds a new message to the local state and asynchronously persists it to storage.
     * 
     * @param newMessage The message object to append.
     * @param sessionId Optional explicit session ID, defaults to the current active session.
     */
    const appendMessage = useCallback((newMessage: Message, sessionId?: string | null) => {
        const progressMessage = 'Showing progress...';
        // A question still open is asked again when its chat is opened again; it is already there.
        const last = lastMessageRef.current;
        if (newMessage.actor === Actors.HITL && last?.actor === Actors.HITL && last.content === newMessage.content) return;
        if (newMessage.content !== progressMessage) lastMessageRef.current = newMessage;
        setMessages(prev => {
            // Filter out transient 'progress' markers to keep the UI clean
            const filteredMessages = prev.filter((msg, idx) => !(msg.content === progressMessage && idx === prev.length - 1));
            return [...filteredMessages, newMessage];
        });

        const effectiveSessionId = sessionId !== undefined ? sessionId : sessionIdRef.current;
        if (effectiveSessionId && newMessage.content !== progressMessage) {
            saveMessage(newMessage, effectiveSessionId);
        }
    }, [saveMessage]);

    const loadChatSessions = useCallback(async () => {
        try {
            const sessions = await chatHistoryStore.getSessionsMetadata();
            setChatSessions(sessions.sort((a, b) => b.createdAt - a.createdAt));
        } catch (error) {
            console.error('Failed to load chat sessions:', error);
        }
    }, []);

    const handleSessionSelect = useCallback(async (sessionId: string) => {
        try {
            // Read again when something was saved meanwhile: a running task writes to its chat while it is being opened.
            let saved: Promise<unknown>;
            let fullSession: Awaited<ReturnType<typeof chatHistoryStore.getSession>>;
            do {
                saved = saveQueueRef.current;
                await saved;
                fullSession = await chatHistoryStore.getSession(sessionId);
            } while (saved !== saveQueueRef.current);
            if (!fullSession) return false;
            sessionIdRef.current = fullSession.id;
            lastMessageRef.current = fullSession.messages.at(-1) ?? null;
            setMessages(fullSession.messages);
            return true;
        } catch (error) {
            console.error('Failed to load session:', error);
            return false;
        }
    }, []);

    const handleSessionDelete = useCallback(async (sessionId: string) => {
        try {
            await saveQueueRef.current;
            await chatHistoryStore.deleteSession(sessionId);
            await loadChatSessions();
            if (sessionId === sessionIdRef.current) {
                setMessages([]);
                sessionIdRef.current = null;
            }
        } catch (error) {
            console.error('Failed to delete session:', error);
        }
    }, [loadChatSessions]);

    const createNewSession = useCallback(async (title: string) => {
        const newSession = await chatHistoryStore.createSession(title);
        sessionIdRef.current = newSession.id;
        return newSession.id;
    }, []);

    const resetSession = useCallback(() => {
        lastMessageRef.current = null;
        setMessages([]);
        sessionIdRef.current = null;
    }, []);

    return {
        messages,
        sessionIdRef,
        chatSessions,
        appendMessage,
        saveMessage,
        loadChatSessions,
        handleSessionSelect,
        handleSessionDelete,
        createNewSession,
        resetSession,
    };
};
