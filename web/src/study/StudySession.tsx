import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { liveQuery } from 'dexie';
import { ApiError, type UserSettings } from '../api/client';
import { getDecks, type DeckId, type DeckNode, type NativeLanguage, type TargetLanguage } from '../api/content';
import { checkStudyAnswer, createUUIDv7, getNextStudyQueue, getStudyChoiceOptions, getStudyQueue, studyModes, submitStudyReview, undoStudyReview, type AnswerMatch, type AnswerMatchKind, type QueueCard, type ReviewInput, type StudyMode, type StudyRating } from '../api/study';
import { t } from '../i18n/en';
import { Button } from '../ui/Button';
import { WavyProgress } from '../ui/indicators';
import { DeckGlyph } from '../content/DeckGlyph';
import { useLlmStatus } from '../content/hooks';
import { StudyLlmTools } from './StudyLlmTools';
import {
  cacheStudyQueue,
  discardRejectedOfflineReview,
  getCachedQueue,
  isOfflineCardTombstoned,
  offlineDatabase,
  rejectedOfflineReviews,
  type OfflineReview,
} from '../offline/database';
import { cacheServerCard, isNetworkFailure, saveOfflineReview, synchronizeOfflineData } from '../offline/sync';
import './StudySession.css';

const ratingLabels: Record<StudyRating, 'again' | 'hard' | 'good' | 'easy'> = {
  1: 'again',
  2: 'hard',
  3: 'good',
  4: 'easy',
};

const ratingClasses: Record<StudyRating, string> = {
  1: 'bg-rating-again-container text-on-rating-again-container',
  2: 'bg-rating-hard-container text-on-rating-hard-container',
  3: 'bg-rating-good-container text-on-rating-good-container',
  4: 'bg-rating-easy-container text-on-rating-easy-container',
};

// Calculate review rating automatically in typing and multiple choice modes:
// Correctness is the primary factor; response time is a weak secondary factor.
export function calculateAutoRating(
  match: AnswerMatchKind | undefined,
  durationMs: number,
  mode: StudyMode,
): StudyRating {
  if (match === 'wrong') return 1; // Again
  if (match === 'typo' || match === 'article') return 2; // Hard
  // Exact answer:
  // Primary rating is Good (3). Time is a weak factor:
  // very fast response gets Easy (4), unusually slow response gets Hard (2).
  const fastThreshold = mode === 'choice' ? 3000 : 5000;
  const slowThreshold = mode === 'choice' ? 12000 : 20000;
  if (durationMs <= fastThreshold) return 4;
  if (durationMs > slowThreshold) return 2;
  return 3;
}

const queuePageSize = 50;

interface ReviewedCard {
  id: string;
  card: QueueCard;
}

function messageFor(error: unknown): string {
  if (error instanceof ApiError && error.serverMessage) return error.serverMessage;
  if (error instanceof Error && error.message === t('offlineQueueUnavailable')) return error.message;
  return t('requestFailed');
}

function findLanguages(decks: DeckNode[], deckId?: DeckId): { target?: TargetLanguage; native?: NativeLanguage } {
  if (deckId === undefined) return {};
  const all: DeckNode[] = [];
  const visit = (nodes: DeckNode[]) => nodes.forEach((deck) => { all.push(deck); visit(deck.children); });
  visit(decks);
  const result: { target?: TargetLanguage; native?: NativeLanguage } = {};
  const seen = new Set<string>();
  let current = all.find((deck) => String(deck.id) === String(deckId));
  while (current && (!result.target || !result.native) && !seen.has(String(current.id))) {
    seen.add(String(current.id));
    result.target ??= current.langTarget;
    result.native ??= current.langNative;
    current = current.parentId === null ? undefined : all.find((deck) => String(deck.id) === String(current?.parentId));
  }
  return result;
}

function intervalMilliseconds(value: string): number | undefined {
  const parts = [...value.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h)/g)];
  if (parts.length === 0 || parts.map((part) => part[0]).join('') !== value) return undefined;
  const factors: Record<string, number> = {
    ns: 0.000001, us: 0.001, 'µs': 0.001, 'μs': 0.001,
    ms: 1, s: 1000, m: 60_000, h: 3_600_000,
  };
  return parts.reduce((total, part) => total + Number(part[1]) * factors[part[2]!], 0);
}

function formatInterval(value: string): string {
  const duration = intervalMilliseconds(value);
  if (duration === undefined) return value;
  if (duration <= 0) return t('intervalNow');
  if (duration < 60_000) return t('intervalUnderMinute');
  const units: Array<{ size: number; key: 'intervalMinutes' | 'intervalHours' | 'intervalDays' | 'intervalMonths' | 'intervalYears' }> = [
    { size: 365 * 24 * 60 * 60 * 1000, key: 'intervalYears' },
    { size: 30 * 24 * 60 * 60 * 1000, key: 'intervalMonths' },
    { size: 24 * 60 * 60 * 1000, key: 'intervalDays' },
    { size: 60 * 60 * 1000, key: 'intervalHours' },
    { size: 60_000, key: 'intervalMinutes' },
  ];
  const unit = units.find((candidate) => duration >= candidate.size)!;
  return t(unit.key).replace('{count}', String(Math.max(1, Math.round(duration / unit.size))));
}

function findVoice(voices: SpeechSynthesisVoice[], language?: TargetLanguage | NativeLanguage) {
  if (!language) return undefined;
  const prefix = `${language}-`;
  return voices.find((voice) => voice.lang.toLowerCase().startsWith(prefix));
}

function SpeakIcon() {
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M4 10v4h4l5 4V6l-5 4H4Z" /><path d="M16 9a5 5 0 0 1 0 6m2-9a9 9 0 0 1 0 12" /></svg>;
}

export function StudySession({
  ownerID,
  ownerScopeID,
  settings,
  deckId = null,
  initialMode = 'flip',
  ttsAuto = false,
}: {
  ownerID: number;
  ownerScopeID: number;
  settings: UserSettings;
  deckId?: DeckId | null;
  initialMode?: StudyMode;
  ttsAuto?: boolean;
}) {
  const queryClient = useQueryClient();
  const deckKey = deckId === null ? '' : String(deckId);
  const [isOnline, setIsOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine);
  const [offlineSaved, setOfflineSaved] = useState(false);
  const queueQuery = useQuery({
    queryKey: ['study-queue', ownerID, deckKey],
    queryFn: async () => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        const cached = await getCachedQueue(ownerID, ownerScopeID, deckId, queuePageSize);
        if (cached.length > 0) return cached;
        throw new Error(t('offlineQueueUnavailable'));
      }
      try {
        await synchronizeOfflineData(ownerID, ownerScopeID, settings).catch(() => undefined);
        const cards = await getStudyQueue({ deckId, limit: queuePageSize });
        try {
          return await cacheStudyQueue(ownerID, ownerScopeID, deckId, cards, settings);
        } catch {
          // Online studying remains available if browser storage is unavailable.
        }
        return cards;
      } catch (error) {
        if (!isNetworkFailure(error)) throw error;
        const cached = await getCachedQueue(ownerID, ownerScopeID, deckId, queuePageSize);
        if (cached.length > 0) return cached;
        throw new Error(t('offlineQueueUnavailable'), { cause: error });
      }
    },
    retry: false,
  });
  const decksQuery = useQuery({ queryKey: ['decks'], queryFn: getDecks, retry: false });
  const llmStatusQuery = useLlmStatus();
  const rejectedReviewsQuery = useQuery({
    queryKey: ['offline-rejected-reviews', ownerID],
    queryFn: () => rejectedOfflineReviews(ownerID, ownerScopeID),
    retry: false,
  });
  const [sessionQueue, setSessionQueue] = useState<{ deckKey: string; cards: QueueCard[]; hasMore: boolean } | null>(null);
  const [reviewed, setReviewed] = useState<ReviewedCard[]>([]);
  const [answerShown, setAnswerShown] = useState(false);
  const [studyMode, setStudyMode] = useState<StudyMode>(initialMode);
  const [typedAnswer, setTypedAnswer] = useState('');
  const [selectedChoice, setSelectedChoice] = useState<string | null>(null);
  const [answerMatch, setAnswerMatch] = useState<AnswerMatch | null>(null);
  const [isCheckingAnswer, setIsCheckingAnswer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pendingReview, setPendingReview] = useState<ReviewInput | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const shownAt = useRef(Date.now());
  const answerDurationRef = useRef(0);
  const pendingReviewRef = useRef<ReviewInput | null>(null);
  const swipeStart = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const activeSession = sessionQueue?.deckKey === deckKey ? sessionQueue : null;
  const queue = activeSession?.cards ?? [];
  const answerInput = useRef<HTMLInputElement>(null);
  const continueButton = useRef<HTMLButtonElement>(null);
  const prompt = useRef<HTMLDivElement>(null);
  const currentCardID = useRef<number | undefined>(undefined);
  const checkSequence = useRef(0);
  const currentCard = queue[reviewed.length];
  currentCardID.current = currentCard?.id;
  const choiceOptionsQuery = useQuery({
    queryKey: ['study-choice-options', ownerScopeID, currentCard?.id ?? null],
    queryFn: () => getStudyChoiceOptions(currentCard!.id),
    enabled: isOnline && studyMode === 'choice' && !!currentCard,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const choiceUnavailable = studyMode === 'choice' && choiceOptionsQuery.error instanceof ApiError && choiceOptionsQuery.error.code === 'choice_unavailable';
  const effectiveMode: StudyMode = pendingReview?.mode ?? (answerMatch || (!answerShown && isOnline && !choiceUnavailable) ? studyMode : 'flip');
  const choicesPending = choiceOptionsQuery.isFetching || choiceOptionsQuery.isPaused;
  const options = effectiveMode === 'choice' && (answerMatch || (!choicesPending && !choiceOptionsQuery.isError))
    ? choiceOptionsQuery.data : undefined;
  const articlePrompt = options?.article_prompt;
  const languages = useMemo(
    () => findLanguages(decksQuery.data ?? [], currentCard?.deck_id ?? deckId ?? undefined),
    [currentCard?.deck_id, deckId, decksQuery.data],
  );
  const frontLanguage = currentCard?.direction === 'reverse' ? languages.native : languages.target;
  const answerLanguage = currentCard?.direction === 'reverse' ? languages.target : languages.native;
  const promptLanguage = articlePrompt ? 'de' : frontLanguage;
  const promptText = effectiveMode === 'choice' && !options ? undefined : articlePrompt ?? currentCard?.front;
  const speakText = articlePrompt ? answerMatch?.correct_answer : promptText;
  const voice = useMemo(() => findVoice(voices, promptLanguage), [promptLanguage, voices]);

  useEffect(() => {
    setReviewed([]);
    setAnswerShown(false);
    pendingReviewRef.current = null;
    setPendingReview(null);
  }, [deckId]);

  useEffect(() => {
    const updateNetworkState = () => {
      setIsOnline(navigator.onLine);
      if (navigator.onLine) setOfflineSaved(false);
    };
    window.addEventListener('online', updateNetworkState);
    window.addEventListener('offline', updateNetworkState);
    return () => {
      window.removeEventListener('online', updateNetworkState);
      window.removeEventListener('offline', updateNetworkState);
    };
  }, []);

  useEffect(() => {
    if (isOnline && typeof navigator !== 'undefined' && navigator.onLine) {
      void synchronizeOfflineData(ownerID, ownerScopeID, settings).catch(() => undefined);
    }
  }, [isOnline, ownerID, ownerScopeID, settings]);

  useEffect(() => {
    if (!queueQuery.data || activeSession) return;
    setSessionQueue({
      deckKey,
      cards: queueQuery.data,
      hasMore: queueQuery.data.length === queuePageSize,
    });
  }, [activeSession, deckKey, queueQuery.data]);

  useEffect(() => {
    if (!activeSession) return undefined;
    const session = activeSession;
    const subscription = liveQuery(async () => {
      try {
        const owner = await offlineDatabase.metadata.get('owner');
        if (owner?.value !== ownerScopeID) return [] as number[];
        const unavailable: number[] = [];
        for (const card of session.cards) {
          const [cachedCard, note] = await Promise.all([
            offlineDatabase.cards.get(card.id),
            offlineDatabase.notes.get(card.note_id),
          ]);
          if (cachedCard?.deleted || note?.deleted) unavailable.push(card.id);
        }
        return unavailable;
      } catch {
        return [];
      }
    }).subscribe({
      next: (ids) => {
        if (ids.length === 0) return;
        const unavailable = new Set(ids);
        setSessionQueue((current) => {
          if (!current || current.deckKey !== session.deckKey) return current;
          const cards = current.cards.filter((card) => !unavailable.has(card.id));
          return cards.length === current.cards.length ? current : { ...current, cards };
        });
        setReviewed((current) => current.filter(({ card }) => !unavailable.has(card.id)));
      },
      error: () => undefined,
    });
    return () => subscription.unsubscribe();
  }, [activeSession, ownerScopeID]);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.speechSynthesis) return undefined;
    const synthesis = window.speechSynthesis;
    const readVoices = () => setVoices(synthesis.getVoices());
    readVoices();
    synthesis.addEventListener('voiceschanged', readVoices);
    return () => synthesis.removeEventListener('voiceschanged', readVoices);
  }, []);

  const speak = useCallback((text: string | undefined, selectedVoice: SpeechSynthesisVoice | undefined) => {
    if (!text || !selectedVoice || typeof window === 'undefined' || !window.speechSynthesis) return;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.voice = selectedVoice;
    utterance.lang = selectedVoice.lang;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
  }, []);

  const resetExercise = useCallback(() => {
    setAnswerShown(false);
    setError(null);
    setTypedAnswer('');
    setSelectedChoice(null);
    setAnswerMatch(null);
    setIsCheckingAnswer(false);
    checkSequence.current += 1;
  }, []);

  useEffect(resetExercise, [currentCard?.id, resetExercise]);

  useEffect(() => {
    if (promptText !== undefined) shownAt.current = Date.now();
  }, [currentCard?.id, effectiveMode, promptText]);

  useEffect(() => {
    if (!isOnline && !answerShown && !pendingReview) resetExercise();
  }, [isOnline, answerShown, pendingReview, resetExercise]);

  useEffect(() => {
    if (ttsAuto) speak(speakText, voice);
  }, [currentCard?.id, speakText, speak, ttsAuto, voice]);

  useEffect(() => {
    if (answerShown && answerMatch) continueButton.current?.focus();
    else if (currentCard && effectiveMode === 'typing') answerInput.current?.focus();
    else if (currentCard && (answerShown || reviewed.length > 0)) prompt.current?.focus();
  }, [currentCard?.id, effectiveMode, promptText, answerShown, answerMatch, reviewed.length]);

  const submitReview = useCallback(async (input: ReviewInput, card: QueueCard) => {
    setBusy(true);
    setError(null);
    try {
      const saveLocally = async () => {
        const offlineReview: OfflineReview = {
          ...input,
          owner_id: ownerID,
          account_scope_id: ownerScopeID,
          state_before: card.state,
        };
        await saveOfflineReview(ownerID, ownerScopeID, offlineReview, settings);
      };
      let savedOffline = false;
      if (isOnline && (typeof navigator === 'undefined' || navigator.onLine)) {
        try {
          const serverCard = await submitStudyReview(input);
          try {
            await cacheServerCard(ownerID, ownerScopeID, {
              ...serverCard,
              user_id: ownerID,
              suspended: false,
              is_leech: false,
              deleted: false,
            }, settings);
          } catch {
            // The server has accepted the answer; local cache failure must not undo that result.
          }
        } catch (caught) {
          if (!isNetworkFailure(caught)) throw caught;
          await saveLocally();
          savedOffline = true;
        }
      } else {
        await saveLocally();
        savedOffline = true;
      }
      pendingReviewRef.current = null;
      setPendingReview(null);
      let cardTombstoned = false;
      try {
        cardTombstoned = await isOfflineCardTombstoned(ownerID, ownerScopeID, card.id, card.note_id);
      } catch {
        // Online studying remains available if local storage cannot be read.
      }
      if (!cardTombstoned) setReviewed((previous) => [...previous, { id: input.id, card }]);
      setAnswerShown(false);
      setOfflineSaved(savedOffline);
      if (!savedOffline) {
        // Refresh the sequenced feed after an online mutation; cached snapshots
        // with a feed sequence reject unversioned review responses.
        void synchronizeOfflineData(ownerID, ownerScopeID, settings).catch(() => undefined);
      }
      if (savedOffline && typeof navigator !== 'undefined' && navigator.onLine) {
        void synchronizeOfflineData(ownerID, ownerScopeID, settings)
          .then(() => queryClient.invalidateQueries({ queryKey: ['offline-rejected-reviews', ownerID] }))
          .catch(() => undefined);
      }
    } catch (caught) {
      setError(caught);
      if (caught instanceof ApiError && caught.status >= 400 && caught.status < 500 && caught.status !== 408) {
        pendingReviewRef.current = null;
        setPendingReview(null);
      }
    } finally {
      setBusy(false);
    }
  }, [isOnline, ownerID, ownerScopeID, queryClient, settings]);

  const rate = useCallback(async (rating: StudyRating, durationMs?: number) => {
    if (!currentCard || busy) return;
    const existing = pendingReviewRef.current;
    const duration = durationMs ?? Math.max(0, Date.now() - shownAt.current);
    const input = existing?.card_id === currentCard.id ? existing : {
        id: createUUIDv7(),
        card_id: currentCard.id,
        rating,
        mode: effectiveMode,
        reviewed_at: new Date().toISOString(),
        duration_ms: duration,
      } satisfies ReviewInput;
    pendingReviewRef.current = input;
    setPendingReview(input);
    await submitReview(input, currentCard);
  }, [busy, currentCard, effectiveMode, submitReview]);

  const onContinue = useCallback(async () => {
    if (!currentCard || !answerMatch || busy || isCheckingAnswer) return;
    const duration = answerDurationRef.current;
    const rating = answerMatch.match === 'exact' ? calculateAutoRating('exact', duration, effectiveMode) : answerMatch.suggested_rating;
    await rate(rating, duration);
  }, [answerMatch, busy, currentCard, effectiveMode, isCheckingAnswer, rate]);

  const retryPendingReview = useCallback(async () => {
    const input = pendingReviewRef.current;
    if (!input || !currentCard || input.card_id !== currentCard.id || busy) return;
    await submitReview(input, currentCard);
  }, [busy, currentCard, submitReview]);

  const loadMore = useCallback(async () => {
    if (!activeSession?.hasMore || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const excludeCardIds = activeSession.cards.map((card) => card.id);
      let nextPage: QueueCard[];
      if (isOnline && (typeof navigator === 'undefined' || navigator.onLine)) {
        try {
          nextPage = await getNextStudyQueue({ deckId, limit: queuePageSize, excludeCardIds });
          try {
            nextPage = await cacheStudyQueue(ownerID, ownerScopeID, deckId, nextPage, settings);
          } catch {
            // The fetched online page can still be used for this session.
          }
        } catch (caught) {
          if (!isNetworkFailure(caught)) throw caught;
          nextPage = await getCachedQueue(ownerID, ownerScopeID, deckId, queuePageSize * 20);
        }
      } else {
        nextPage = await getCachedQueue(ownerID, ownerScopeID, deckId, queuePageSize * 20);
      }
      setSessionQueue((previous) => {
        if (!previous || previous.deckKey !== deckKey) return previous;
        const seen = new Set([
          ...previous.cards.map((card) => card.id),
          ...reviewed.map(({ card }) => card.id),
        ]);
        const newCards = nextPage.filter((card) => !seen.has(card.id));
        return {
          deckKey,
          cards: [...previous.cards, ...newCards],
          hasMore: nextPage.length === queuePageSize && newCards.length > 0,
        };
      });
    } catch (caught) {
      setError(caught);
    } finally {
      setLoadingMore(false);
    }
  }, [activeSession, deckId, deckKey, isOnline, loadingMore, ownerID, ownerScopeID, reviewed, settings]);

  const onSwipeStart = useCallback((event: PointerEvent<HTMLElement>) => {
    if (event.pointerType !== 'touch' || !event.isPrimary || !currentCard) return;
    if (event.target instanceof Element && event.target.closest('button, a, input, select, textarea, [contenteditable="true"]')) return;
    swipeStart.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
  }, [currentCard]);

  const onSwipeEnd = useCallback((event: PointerEvent<HTMLElement>) => {
    const start = swipeStart.current;
    swipeStart.current = null;
    if (!start || start.pointerId !== event.pointerId || !answerShown || busy) return;
    const deltaX = event.clientX - start.x;
    const deltaY = event.clientY - start.y;
    if (Math.abs(deltaX) < 80 || Math.abs(deltaX) < Math.abs(deltaY) * 1.3) return;
    if (effectiveMode === 'flip') {
      void rate(deltaX < 0 ? 1 : 3);
    } else {
      void onContinue();
    }
  }, [answerShown, busy, effectiveMode, onContinue, rate]);

  const checkAnswer = useCallback(async (answer = typedAnswer, mode: 'typing' | 'choice' = 'typing') => {
    if (!currentCard || answerShown || isCheckingAnswer || busy || !answer.trim()) return;
    const cardID = currentCard.id;
    const sequence = ++checkSequence.current;
    const duration = Math.max(0, Date.now() - shownAt.current);
    if (mode === 'choice') setSelectedChoice(answer);
    setIsCheckingAnswer(true);
    setError(null);
    try {
      const result = await checkStudyAnswer(cardID, answer, mode);
      if (checkSequence.current !== sequence || currentCardID.current !== cardID) return;
      answerDurationRef.current = duration;
      setAnswerMatch(result);
      setAnswerShown(true);
    } catch (caught) {
      if (checkSequence.current === sequence && currentCardID.current === cardID) setError(caught);
    } finally {
      if (checkSequence.current === sequence && currentCardID.current === cardID) setIsCheckingAnswer(false);
    }
  }, [answerShown, busy, currentCard, isCheckingAnswer, typedAnswer]);

  function insertCharacter(character: string) {
    const input = answerInput.current;
    if (!input) {
      setTypedAnswer((previous) => previous + character);
      return;
    }
    const start = input.selectionStart ?? typedAnswer.length;
    const end = input.selectionEnd ?? start;
    const next = `${typedAnswer.slice(0, start)}${character}${typedAnswer.slice(end)}`;
    setTypedAnswer(next);
    requestAnimationFrame(() => {
      input.focus();
      input.setSelectionRange(start + character.length, start + character.length);
    });
  }

  const undo = useCallback(async () => {
    const last = reviewed.at(-1);
    if (!last || busy || pendingReview !== null) return;
    setBusy(true);
    setError(null);
    try {
      const serverCard = await undoStudyReview(last.id);
      try {
        await cacheServerCard(ownerID, ownerScopeID, {
          ...serverCard,
          user_id: ownerID,
          suspended: false,
          is_leech: false,
          deleted: false,
        }, settings);
      } catch {
        // Keep the completed server undo even if IndexedDB cannot be updated.
      }
      setReviewed((previous) => previous.filter(({ id }) => id !== last.id));
      setAnswerShown(false);
      void synchronizeOfflineData(ownerID, ownerScopeID, settings).catch(() => undefined);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }, [busy, ownerID, ownerScopeID, pendingReview, reviewed, settings]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest('a, button, input, select, textarea, summary, [contenteditable="true"], [role="menuitem"]')
        && !(effectiveMode === 'choice' && !answerShown && event.target.closest('.study-card__choices') && /^[1-4]$/.test(event.key))) return;
      if (effectiveMode === 'flip' && (event.key === ' ' || event.key === 'Spacebar') && currentCard && !answerShown) {
        event.preventDefault();
        setAnswerShown(true);
      } else if (effectiveMode === 'flip' && /^[1-4]$/.test(event.key) && answerShown && currentCard && !busy && !isCheckingAnswer) {
        event.preventDefault();
        void rate(Number(event.key) as StudyRating);
      } else if (effectiveMode === 'choice' && !answerShown && /^[1-4]$/.test(event.key)) {
        const choice = options?.choices[Number(event.key) - 1];
        if (choice) {
          event.preventDefault();
          void checkAnswer(choice, 'choice');
        }
      } else if (effectiveMode !== 'flip' && (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') && answerShown && currentCard && !busy && !isCheckingAnswer) {
        event.preventDefault();
        void onContinue();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [answerShown, busy, checkAnswer, currentCard, effectiveMode, isCheckingAnswer, onContinue, options, rate]);

  const sessionReady = activeSession !== null;
  const progress = queue.length === 0 ? 100 : (reviewed.length / queue.length) * 100;
  const complete = sessionReady && !currentCard;
  const backToDeck = deckId === null ? '/' : `/?deck=${encodeURIComponent(deckId)}`;

  return (
    <section className="workspace-page study-session" aria-labelledby="study-session-heading">
      <header className="page-intro study-session__header">
        <h1 id="study-session-heading">{t('studySession')}</h1>
        <a href={backToDeck} className="study-session__exit"><DeckGlyph name="back" />{t('backToDecks')}</a>
      </header>

      <div className="study-session__body">
      {!isOnline && <p className="m-0 rounded-2xl bg-secondary-container p-4 text-on-secondary-container" role="status">{t('offlineStudyHint')}</p>}
      {offlineSaved && <p className="m-0 text-sm text-on-surface-variant" role="status">{t('offlineReviewSaved')}</p>}
      {(rejectedReviewsQuery.data?.length ?? 0) > 0 && (
        <aside className="grid gap-3 rounded-2xl border border-error p-4 text-on-surface" role="alert">
          <div>
            <h2 className="m-0 text-lg font-semibold">{t('offlineRejectedHeading')}</h2>
            <p className="mb-0 mt-1">{t('offlineRejectedDescription')}</p>
          </div>
          <ul className="m-0 grid list-none gap-2 p-0">
            {rejectedReviewsQuery.data?.map((review) => (
              <li key={review.id} className="flex flex-wrap items-center justify-between gap-2">
                <span>{t('offlineRejectedReview')} {review.id}</span>
                <Button
                  type="button"
                  variant="tonal"
                  onClick={() => void discardRejectedOfflineReview(ownerID, ownerScopeID, review.id)
                    .then(() => rejectedReviewsQuery.refetch())
                    .catch(setError)}
                >
                  {t('discardOfflineReview')}
                </Button>
              </li>
            ))}
          </ul>
        </aside>
      )}

      {queueQuery.isPending && <p role="status" className="rounded-3xl bg-surface-container-low p-6 text-on-surface-variant">{t('loadingStudyQueue')}</p>}
      {queueQuery.isError && (
        <div role="alert" className="grid gap-3 rounded-3xl bg-error-container p-5 text-on-error-container">
          <p className="m-0">{messageFor(queueQuery.error)}</p>
          <Button type="button" variant="tonal" onClick={() => void queueQuery.refetch()}>{t('tryAgain')}</Button>
        </div>
      )}
      {error !== null && (
        <div role="alert" className="grid gap-3 rounded-xl bg-error-container p-4 text-on-error-container">
          <p className="m-0">{messageFor(error)}</p>
          {!answerShown && ((effectiveMode === 'typing' && typedAnswer.trim()) || (effectiveMode === 'choice' && selectedChoice)) && (
            <Button
              type="button"
              variant="tonal"
              disabled={isCheckingAnswer || busy}
              onClick={() => {
                if (effectiveMode === 'choice' && selectedChoice) void checkAnswer(selectedChoice, 'choice');
                else void checkAnswer();
              }}
            >
              {t(isCheckingAnswer ? 'checkingAnswer' : 'retryAnswer')}
            </Button>
          )}
        </div>
      )}

      {currentCard && (
        <>
          <div role="group" aria-label={t('studyModeGroup')} className="study-session__modes">
            {studyModes.map(({ mode, label }) => (
              <button
                key={mode}
                type="button"
                aria-pressed={(isOnline || answerMatch ? studyMode : 'flip') === mode}
                disabled={isCheckingAnswer || busy || pendingReview !== null || (!isOnline && mode !== 'flip')}
                onClick={() => {
                  if (mode === studyMode) return;
                  setStudyMode(mode);
                  resetExercise();
                }}
              >{t(label)}</button>
            ))}
          </div>
          <div className="study-session__progress">
            <p>{t('studyProgress').replace('{current}', String(reviewed.length + 1)).replace('{total}', String(queue.length))}</p>
            <WavyProgress value={Math.round(progress)} label="studyProgressBar" />
          </div>

          <article
            data-revealed={answerShown}
            className="study-card"
            aria-label={t('studyCard')}
            onPointerDown={onSwipeStart}
            onPointerUp={onSwipeEnd}
            onPointerCancel={() => { swipeStart.current = null; }}
          >
            <div ref={prompt} tabIndex={-1} className="study-card__prompt">
              {promptText !== undefined ? (
                <>
                  <p className="study-card__label">{t(articlePrompt ? 'articlePrompt' : effectiveMode === 'choice' ? 'choiceOptionsGroup' : 'front')}</p>
                  <h2 className="study-card__term" lang={promptLanguage}>{promptText}</h2>
                </>
              ) : choiceOptionsQuery.isError && !choicesPending ? (
                <div role="alert" className="grid justify-items-start gap-3">
                  <p>{messageFor(choiceOptionsQuery.error)}</p>
                  <Button type="button" variant="tonal" onClick={() => void choiceOptionsQuery.refetch()}>{t('tryAgain')}</Button>
                </div>
              ) : <p role="status">{t('choiceLoading')}</p>}
            </div>
            {answerShown && (
              <div className="study-card__answer" role="status" data-match={answerMatch?.match}>
                <p className="study-card__label">{answerMatch
                  ? t(answerMatch.match === 'exact' ? 'answerExact' : answerMatch.match === 'typo' ? 'answerTypo' : answerMatch.match === 'article' ? 'answerArticle' : 'answerWrong')
                  : t('answer')}</p>
                <p className="study-card__translation" lang={articlePrompt ? 'de' : answerLanguage}>{answerMatch?.correct_answer ?? currentCard.back}</p>
                {selectedChoice && answerMatch?.match === 'wrong' && <p className="study-card__your-answer">{t('yourAnswer').replace('{answer}', selectedChoice)}</p>}
              </div>
            )}
            {!answerShown ? (
              effectiveMode === 'flip' ? (
                <div className="study-card__actions">
                  {choiceUnavailable && isOnline && <p role="status" className="study-card__hint">{t('choiceFlipHint')}</p>}
                  <div className="study-card__primary">
                    <Button type="button" aria-keyshortcuts="Space" onClick={() => setAnswerShown(true)}>{t('showAnswer')}</Button>
                    <p className="study-card__hint study-keyboard-hint">{t('showAnswerShortcut')}</p>
                  </div>
                </div>
              ) : effectiveMode === 'typing' ? (
                <form onSubmit={(event) => { event.preventDefault(); void checkAnswer(); }} className="study-card__actions">
                  <label htmlFor="typed-answer" className="text-sm font-medium text-on-surface">{t('typeYourAnswer')}</label>
                  <input
                    ref={answerInput}
                    id="typed-answer"
                    type="text"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={typedAnswer}
                    disabled={isCheckingAnswer || busy}
                    onChange={(event) => { setTypedAnswer(event.target.value); setError(null); }}
                    className="min-h-12 w-full rounded-xl border border-outline bg-surface-container-lowest px-4 text-base text-on-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-60"
                  />
                  {(answerLanguage === 'de' || answerLanguage === 'pl') && (
                    <div className="grid gap-2" role="group" aria-label={t(answerLanguage === 'de' ? 'germanCharacterBar' : 'polishCharacterBar')}>
                      <p className="m-0 text-sm text-on-surface-variant">{t(answerLanguage === 'de' ? 'germanCharacterBar' : 'polishCharacterBar')}</p>
                      <div className="flex flex-wrap gap-2">
                        {Array.from(answerLanguage === 'de' ? 'äöüß' : 'ąćęłńóśźż').map((character) => (
                          <button
                            key={character}
                            type="button"
                            aria-label={t('insertCharacter').replace('{character}', character)}
                            onClick={() => insertCharacter(character)}
                            className="min-h-12 min-w-12 rounded-xl bg-surface-container-high px-3 text-lg font-medium text-on-surface hover:bg-secondary-container focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                          >
                            {character}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="study-card__primary">
                    <Button type="submit" disabled={isCheckingAnswer || busy || !typedAnswer.trim()}>{t(isCheckingAnswer ? 'checkingAnswer' : 'checkAnswer')}</Button>
                    <p className="study-card__hint study-keyboard-hint">{t('typedAnswerHint')}</p>
                  </div>
                </form>
              ) : (
                options && <div className="study-card__actions">
                  <div role="group" aria-label={t('choiceOptionsGroup')} aria-busy={isCheckingAnswer} className="study-card__choices" data-article={!!articlePrompt}>
                    {options.choices.map((choice, index) => (
                      <button
                        key={choice}
                        type="button"
                        data-selected={selectedChoice === choice}
                        aria-keyshortcuts={String(index + 1)}
                        disabled={isCheckingAnswer || busy}
                        onClick={() => void checkAnswer(choice, 'choice')}
                      >
                        <span className="study-choice-index" aria-hidden="true">{index + 1}</span>
                        <span lang={articlePrompt ? 'de' : answerLanguage}>{choice}</span>
                      </button>
                    ))}
                  </div>
                  {isCheckingAnswer ? <p role="status" className="study-card__hint">{t('checkingAnswer')}</p> : (
                    <p className="study-card__hint study-keyboard-hint">{t('choiceShortcut').replace('{keys}', `1–${options.choices.length}`)}</p>
                  )}
                </div>
              )
            ) : effectiveMode !== 'flip' ? (
              <div className="study-card__actions">
                <div className="study-card__primary">
                  {pendingReview && error ? (
                    <Button ref={continueButton} type="button" disabled={busy} onClick={() => void retryPendingReview()}>{t(busy ? 'retryingReview' : 'retryReview')}</Button>
                  ) : (
                    <Button ref={continueButton} type="button" aria-keyshortcuts="Enter Space" disabled={busy} onClick={() => void onContinue()}>{t(busy ? 'savingReview' : 'continueAction')}</Button>
                  )}
                  <p className="study-card__hint study-keyboard-hint">{t('continueShortcut')}</p>
                </div>
              </div>
            ) : (
              <div className="study-card__actions">
                <div role="group" aria-label={t('ratingGroup')} className="study-card__rating-group">
                  {([1, 2, 3, 4] as const).map((rating) => (
                    <button
                      key={rating}
                      type="button"
                      disabled={busy || pendingReview !== null || isCheckingAnswer}
                      onClick={() => void rate(rating)}
                      className={`study-card__rating flex flex-col items-center justify-center py-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-50 ${ratingClasses[rating]}`}
                    >
                      <span className="font-medium">{t(ratingLabels[rating])}</span>
                      <span className="text-sm opacity-80">{formatInterval(currentCard.previews[rating].interval)}</span>
                    </button>
                  ))}
                </div>
                {pendingReview && <Button type="button" variant="tonal" disabled={busy} onClick={() => void retryPendingReview()}>{t(busy ? 'retryingReview' : 'retryReview')}</Button>}
                <p className="study-card__hint study-keyboard-hint">{t('ratingShortcut')}</p>
                <p className="study-card__hint study-touch-hint">{t('swipeRatingHint')}</p>
              </div>
            )}
          </article>
        </>
      )}

      {complete && activeSession?.hasMore && (
        <div className="rounded-3xl bg-surface-container-low p-5">
          <p className="m-0 mb-3 text-on-surface-variant">{t('moreStudyCardsAvailable')}</p>
          <Button type="button" disabled={loadingMore} onClick={() => void loadMore()}>{t(loadingMore ? 'loadingMoreStudyCards' : 'loadMoreStudyCards')}</Button>
        </div>
      )}
      {complete && !activeSession?.hasMore && <div role="status" className="rounded-3xl bg-secondary-container p-6 text-on-secondary-container"><h2 className="m-0 text-2xl font-semibold">{t('studyComplete')}</h2><p className="mb-0">{t(queue.length === 0 ? 'noCardsToStudy' : 'studyCompleteDescription')}</p></div>}

      {(voice && speakText || reviewed.length > 0) && <div className="study-session__tools" role="group" aria-label={t('sessionActions')}>
        {voice && speakText && <button type="button" onClick={() => speak(speakText, voice)}><SpeakIcon />{t('speak')}</button>}
        {reviewed.length > 0 && <button type="button" disabled={busy || pendingReview !== null || !isOnline} onClick={() => void undo()}>{t(busy ? 'undoing' : 'undo')}</button>}
      </div>}
      {currentCard && promptText !== undefined && isOnline && llmStatusQuery.data?.enabled === true && (!articlePrompt || answerShown) && (
        <details key={currentCard.id} className="study-session__assistant" open={effectiveMode === 'typing' && answerMatch?.match === 'wrong' ? true : undefined}>
          <summary>{t('askAssistant')}</summary>
          <StudyLlmTools
            card={currentCard}
            enabled
            answer={effectiveMode === 'typing' && answerMatch?.match === 'wrong' ? typedAnswer : undefined}
            onSynonymAccepted={() => setAnswerMatch({ match: 'exact', suggested_rating: 3 })}
          />
        </details>
      )}
      </div>
    </section>
  );
}
