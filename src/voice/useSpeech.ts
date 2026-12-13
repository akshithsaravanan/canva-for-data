/*
 * The mic button: turns speech into text with the browser's own speech recognition (where the browser has it).
 * Words already typed are kept, and the spoken words are added after them.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

interface RecognitionAlternative {
  transcript: string;
}
interface RecognitionResult {
  isFinal: boolean;
  0: RecognitionAlternative;
}
interface RecognitionEvent {
  resultIndex: number;
  results: { length: number; [i: number]: RecognitionResult };
}
interface Recognizer {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: RecognitionEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognizerCtor = new () => Recognizer;

function findCtor(): RecognizerCtor | undefined {
  if (typeof window === 'undefined') return undefined;
  const w = window as unknown as { SpeechRecognition?: RecognizerCtor; webkitSpeechRecognition?: RecognizerCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

function errorMessage(code: string): string {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'The microphone is blocked. Allow it in your browser’s site settings.';
    case 'no-speech':
      return 'We didn’t hear anything. Try again.';
    case 'audio-capture':
      return 'No microphone was found.';
    case 'network':
      return 'Voice needs an internet connection.';
    default:
      return 'Voice input stopped. Try again.';
  }
}

/** Appends spoken text after typed text with exactly one space between. */
export function joinTyped(typed: string, spoken: string): string {
  const t = typed.trim();
  const s = spoken.trim();
  if (!t) return spoken;
  if (!s) return t;
  return `${t} ${s}`;
}

export function useSpeech(onText: (finalText: string, interim: string) => void) {
  const supported = findCtor() !== undefined;
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recRef = useRef<Recognizer | null>(null);
  const cbRef = useRef(onText);
  cbRef.current = onText;

  useEffect(() => () => recRef.current?.abort(), []);

  const start = useCallback(() => {
    const Ctor = findCtor();
    if (!Ctor || recRef.current) return;
    const rec = new Ctor();
    rec.interimResults = true;
    rec.continuous = false;
    rec.lang = navigator.language;
    let finalText = '';
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalText += r[0].transcript;
        else interim += r[0].transcript;
      }
      cbRef.current(finalText, interim);
    };
    rec.onerror = (e) => setError(errorMessage(e.error));
    rec.onend = () => {
      recRef.current = null;
      setListening(false);
    };
    recRef.current = rec;
    setError(null);
    try {
      rec.start();
      setListening(true);
    } catch {
      recRef.current = null;
      setError(errorMessage(''));
    }
  }, []);

  const stop = useCallback(() => {
    recRef.current?.stop();
  }, []);

  return { supported, listening, error, start, stop };
}
