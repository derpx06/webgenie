import { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import type { Tab } from './TabMentionsDropdown';

interface Mention {
  id: number;
  title: string;
  url: string;
}

/** A file the agent can upload: its bytes as base64 stay in the background's memory, never in a prompt. */
export interface UploadFile {
  name: string;
  type: string;
  data: string;
}

interface AttachedFile extends UploadFile {
  /** What the model reads: the text, or a note for a binary file. */
  content: string;
}

/** Puts text in the box from outside: a suggestion, a transcript, a draft from a page. `append` keeps what is typed already. */
export type SetInputText = (text: string, append?: boolean) => void;

const MAX_FILE_BYTES = 10 * 1024 * 1024;

// The composer mounts again when the first message moves it, or the history opens and closes; what was typed stays.
let kept: { text: string; files: AttachedFile[]; mentions: Mention[] } = { text: '', files: [], mentions: [] };

/** An open tab's text. A frozen or crashed tab may never answer, and the message must still go out. */
const readTab = async (tabId: number): Promise<string> => {
  const reply = await Promise.race([
    chrome.runtime.sendMessage({ type: 'get_tab_content', tabId }).catch(() => null),
    new Promise<null>(resolve => setTimeout(resolve, 5000, null)),
  ]);
  return (reply as { content?: string } | null)?.content || '[Could not retrieve tab content]';
};

export const useChatInput = (
  onSendMessage: (text: string, displayText?: string, secrets?: string[], files?: UploadFile[]) => void,
  setContent?: (setter: SetInputText | null) => void,
  /** Nothing can be sent right now. */
  disabled?: boolean,
) => {
  const [text, setText] = useState(kept.text);
  const [attachedFiles, setAttachedFiles] = useState<AttachedFile[]>(kept.files);
  const [mentions, setMentions] = useState<Mention[]>(kept.mentions);
  const [tooBig, setTooBig] = useState<string[]>([]);
  useEffect(() => {
    kept = { text, files: attachedFiles, mentions };
  }, [text, attachedFiles, mentions]);
  const [showMentions, setShowMentions] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [cursorPos, setCursorPos] = useState(0);

  const isEmpty = text.trim() === '' && attachedFiles.length === 0;
  const isSendButtonDisabled = disabled || isEmpty;

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // The box grows with its text, however the text got there.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const maxHeight = 120;
    textarea.style.height = 'auto';
    const { scrollHeight } = textarea;
    textarea.style.height = `${Math.min(scrollHeight, maxHeight)}px`;
    textarea.style.overflowY = scrollHeight > maxHeight ? 'auto' : 'hidden';
  }, [text]);

  // Ready to type when it appears, unless something else (a question, a button) already has the keyboard.
  useEffect(() => {
    if (document.activeElement === document.body) textareaRef.current?.focus({ preventScroll: true });
  }, []);

  const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    const position = e.target.selectionStart;
    setText(value);
    setCursorPos(position);

    // Detect @ mention trigger
    const lastAtPos = value.lastIndexOf('@', position - 1);
    if (lastAtPos !== -1 && (lastAtPos === 0 || /\s/.test(value[lastAtPos - 1]))) {
      const query = value.slice(lastAtPos + 1, position);
      if (!/\s/.test(query)) {
        setMentionQuery(query);
        setShowMentions(true);
      } else {
        setShowMentions(false);
      }
    } else {
      setShowMentions(false);
    }
  };

  const handleMentionSelect = useCallback((tab: Tab) => {
    if (tab.id === undefined || !tab.title || !tab.url) {
      setShowMentions(false);
      return;
    }
    const tabId = tab.id;
    const tabTitle = tab.title;
    const tabUrl = tab.url;
    const lastAtPos = text.lastIndexOf('@', cursorPos - 1);
    const before = text.slice(0, lastAtPos);
    const after = text.slice(cursorPos);
    const mentionText = `@${tabTitle}`;

    setText(`${before}${mentionText} ${after}`);
    setMentions(prev => {
      if (prev.some(m => m.id === tabId)) return prev;
      return [...prev, { id: tabId, title: tabTitle, url: tabUrl }];
    });

    setShowMentions(false);

    setTimeout(() => {
      if (textareaRef.current) {
        const newPos = lastAtPos + mentionText.length + 1;
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(newPos, newPos);
      }
    }, 0);
  }, [text, cursorPos]);

  /** Starts a tab mention from the + menu, as if "@" had been typed at the end. */
  const startMention = useCallback(() => {
    const next = text === '' || /\s$/.test(text) ? `${text}@` : `${text} @`;
    setText(next);
    setCursorPos(next.length);
    setMentionQuery('');
    setShowMentions(true);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(next.length, next.length);
    });
  }, [text]);

  useEffect(() => {
    setContent?.((next, append) => {
      setText(prev => (append && prev.trim() ? `${prev.trimEnd()} ${next}` : next));
      requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        textarea?.focus();
        textarea?.setSelectionRange(textarea.value.length, textarea.value.length);
      });
    });
    return () => setContent?.(null);
  }, [setContent]);

  const handleSubmit = useCallback(
    async (e?: React.FormEvent) => {
      if (e) e.preventDefault();
      const trimmedText = text.trim();

      if (!isSendButtonDisabled) {
        // Cleared before the tabs are read, so a second Enter meanwhile does not send it all again.
        setText('');
        setAttachedFiles([]);
        setMentions([]);
        setTooBig([]);
        setShowMentions(false);

        let messageContent = trimmedText;
        let displayContent = trimmedText;

        // Tab and file contents are untrusted data. They go in one <nano_attached_files> block, which the
        // background splits out of the user's request and wraps as untrusted content.
        const escapeAttribute = (value: unknown) =>
          String(value ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
        const attachments: string[] = [];

        const activeMentions = mentions.filter(m => text.includes(`@${m.title}`));
        if (activeMentions.length > 0) {
          const enrichedMentions = await Promise.all(activeMentions.map(async m => ({ ...m, content: await readTab(m.id) })));
          attachments.push(
            ...enrichedMentions.map(
              m =>
                `<nano_tab_reference type="tab" id="${escapeAttribute(m.id)}" title="${escapeAttribute(m.title)}" url="${escapeAttribute(m.url)}">\n${m.content}\n</nano_tab_reference>`,
            ),
          );
        }

        if (attachedFiles.length > 0) {
          attachments.push(
            ...attachedFiles.map(
              file => `<nano_file_content type="file" name="${escapeAttribute(file.name)}">\n${file.content}\n</nano_file_content>`,
            ),
          );
          const fileList = attachedFiles.map(file => `📎 ${file.name}`).join('\n');
          displayContent = trimmedText ? `${trimmedText}\n\n${fileList}` : fileList;
        }

        if (attachments.length > 0) {
          messageContent = `${trimmedText}\n\n<nano_attached_files>\n${attachments.join('\n\n')}\n</nano_attached_files>`.trimStart();
        }

        onSendMessage(messageContent, displayContent, undefined, attachedFiles.map(({ name, type, data }) => ({ name, type, data })));
      }
    },
    [text, attachedFiles, mentions, onSendMessage, isSendButtonDisabled],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        handleSubmit();
      }
    },
    [handleSubmit],
  );

  const handleFileChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;

    setTooBig(Array.from(files).filter(file => file.size > MAX_FILE_BYTES).map(file => file.name));
    const newFiles: AttachedFile[] = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (file.size > MAX_FILE_BYTES) continue;
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = '';
        for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
        // The model reads a text file; any other file is only named, and upload_file sends its bytes.
        let content = '';
        try {
          content = file.size <= 1024 * 1024 ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : '';
        } catch {
          content = '';
        }
        if (!content || content.includes('\u0000')) {
          content = `[${file.type || 'binary'} file, ${Math.ceil(file.size / 1024)} KB; its contents are not shown, upload_file can upload it]`;
        }
        newFiles.push({ name: file.name, content, type: file.type || 'text/plain', data: btoa(binary) });
      } catch (err) { console.error(err); }
    }
    setAttachedFiles(prev => [...prev, ...newFiles]);
    if (fileInputRef.current) fileInputRef.current.value = '';
    textareaRef.current?.focus();
  }, []);

  const handleRemoveFile = (index: number) => setAttachedFiles(prev => prev.filter((_, i) => i !== index));

  return {
    text,
    attachedFiles,
    tooBig,
    isEmpty,
    showMentions,
    setShowMentions,
    mentionQuery,
    textareaRef,
    fileInputRef,
    isSendButtonDisabled,
    handleTextChange,
    handleMentionSelect,
    handleSubmit,
    handleKeyDown,
    startMention,
    handleFileChange,
    handleRemoveFile,
  };
};
