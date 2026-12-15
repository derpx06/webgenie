import { useState, useCallback, useRef, useEffect } from 'react';
import { type Message, Actors } from '@extension/storage';
import { t } from '@extension/i18n';

interface UseSpeechRecognitionProps {
  appendMessage: (message: Message) => void;
  setIsProcessingSpeech: (processing: boolean) => void;
  /** Opens the port to the background if it is not open. */
  setupConnection: () => void;
  sendMessage: (message: Record<string, unknown>) => void;
}

/** A spoken task longer than this is cut off and sent as it is. */
const MAX_RECORDING_MS = 60_000;

const blobToDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

/**
 * Voice input: records the microphone and sends the audio to the background, which transcribes it with the voice model
 * (or the agent's model when it takes audio). The text arrives as `speech_to_text_result` and fills the input box.
 * A side panel cannot show Chrome's microphone prompt, so the first use opens the extension's permission page.
 */
export const useSpeechRecognition = ({ appendMessage, setIsProcessingSpeech, setupConnection, sendMessage }: UseSpeechRecognitionProps) => {
  const [isRecording, setIsRecording] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const say = useCallback((content: string) => appendMessage({ actor: Actors.SYSTEM, content, timestamp: Date.now() }), [appendMessage]);

  const stop = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    if (recorderRef.current?.state === 'recording') recorderRef.current.stop();
  }, []);

  const handleMicClick = useCallback(async () => {
    if (isRecording) return stop();

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') return say(t('chat_stt_notSupported'));

    const permission = await navigator.permissions.query({ name: 'microphone' as PermissionName }).catch(() => null);
    if (permission?.state === 'denied') return say(t('chat_stt_microphone_permissionDenied'));
    if (permission?.state !== 'granted') {
      void chrome.tabs.create({ url: chrome.runtime.getURL('permission/index.html') });
      return say(t('chat_stt_microphone_grantPermission'));
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      const name = (error as DOMException)?.name;
      return say(name === 'NotFoundError' ? t('chat_stt_microphone_notFound') : name === 'NotAllowedError' ? t('chat_stt_microphone_permissionDenied') : t('chat_stt_microphone_accessFailed'));
    }

    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : '';
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const chunks: Blob[] = [];
    recorder.ondataavailable = event => event.data.size > 0 && chunks.push(event.data);
    recorder.onstop = async () => {
      stream.getTracks().forEach(track => track.stop());
      recorderRef.current = null;
      setIsRecording(false);
      if (chunks.length === 0) return;
      setIsProcessingSpeech(true);
      try {
        // The data URL carries the MIME type the background passes on to the model.
        const audio = await blobToDataUrl(new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
        setupConnection();
        sendMessage({ type: 'speech_to_text', audio });
      } catch {
        setIsProcessingSpeech(false);
        say(t('chat_stt_recognitionFailed'));
      }
    };

    recorderRef.current = recorder;
    recorder.start();
    setIsRecording(true);
    timerRef.current = setTimeout(stop, MAX_RECORDING_MS);
  }, [isRecording, say, stop, setIsProcessingSpeech, setupConnection, sendMessage]);

  useEffect(() => stop, [stop]);

  return { isRecording, handleMicClick };
};
