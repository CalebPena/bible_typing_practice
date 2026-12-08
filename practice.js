const PRACTICE_STATE_KEY = 'bibleTypingPracticeState';
let practiceDB;
let passage = null;
let recording = null;
let loadSequence = 0;
let saving = false;
let recentPassages = [];
let passagesLoaded = false;
let hidePractices = false;
let parentLink = null;
let startingPractice = false;
let blindfoldEnabled = false;
let attemptModeFilter = 'all';
let raceAttempt = null;

function updateRaceCaret() {
    const caret = $('race-caret');
    caret.hidden = true;
    if (!state.statVisibility.raceCaret || state.isComplete || !recording || $('typing-page').hidden) return;
    const start = recording.events.find(event => (event.type === 'input-before' && event.value?.length)
        || (event.type === 'keydown' && event.key === ' '));
    if (!start) return;
    const elapsed = performance.now() - recording.origin - start.time;
    let wordIndex = 0;
    let letterIndex = 0;
    if (raceAttempt) {
        const events = raceAttempt.events;
        const raceStart = events.find(event => (event.type === 'input-before' && event.value?.length)
            || (event.type === 'keydown' && event.key === ' '));
        if (!raceStart) return;
        const target = raceStart.time + elapsed;
        let low = 0;
        let high = events.length - 1;
        while (low < high) {
            const middle = Math.ceil((low + high) / 2);
            if (events[middle].time <= target) low = middle;
            else high = middle - 1;
        }
        wordIndex = events[low].state.wordIndex;
        letterIndex = events[low].state.inputValue.length;
    } else {
        let chars = Math.floor(elapsed * 60 * 5 / 60000);
        while (wordIndex < state.words.length && chars > state.words[wordIndex].length) {
            chars -= state.words[wordIndex].length + 1;
            wordIndex++;
        }
        letterIndex = chars;
    }
    const finished = wordIndex >= state.words.length;
    if (finished) { wordIndex = state.words.length - 1; letterIndex = state.words[wordIndex].length; }
    const word = els.words.querySelector(`[data-index="${wordIndex}"]`);
    if (!word) return;
    const letters = word.querySelectorAll('.letter');
    // Blindfold mode never creates future text just to position the race caret.
    if (state.blindfold && letterIndex > letters.length) return;
    const letter = letters[letterIndex] || letters[letters.length - 1];
    const bounds = (letter || word).getBoundingClientRect();
    const wrapper = caret.parentElement.getBoundingClientRect();
    caret.style.left = `${(letters[letterIndex] ? bounds.left : bounds.right) - wrapper.left}px`;
    caret.style.top = `${bounds.top - wrapper.top}px`;
    caret.style.height = `${letter ? bounds.height : 28}px`;
    caret.title = raceAttempt ? `Race: ${raceAttempt.result.wpm} WPM personal best` : 'Race: 60 WPM';
    caret.hidden = false;
}

function matchesAttemptMode(attempt) {
    return attemptModeFilter === 'all' || Boolean(attempt.blindfoldMode) === (attemptModeFilter === 'blindfold');
}

function renderBlindfoldWords() {
    els.words.replaceChildren();
    for (let index = 0; index <= Math.min(state.currentWordIndex, state.words.length - 1); index++) {
        const word = document.createElement('span');
        word.className = 'word';
        word.dataset.index = index;
        const value = index === state.currentWordIndex ? state.inputValue : state.typedWords[index] || '';
        for (let letterIndex = 0; letterIndex < value.length; letterIndex++) {
            const letter = document.createElement('span');
            const error = state.errorPositions.findLast(error => error.wordIndex === index && error.letterIndex === letterIndex);
            letter.className = 'letter ' + (error ? error.errorType : value[letterIndex] === state.words[index][letterIndex] ? 'correct' : 'incorrect');
            letter.textContent = value[letterIndex];
            word.append(letter);
        }
        if (index === state.currentWordIndex) {
            const caret = document.createElement('span');
            caret.className = 'cursor';
            word.append(caret);
        }
        els.words.append(word);
    }
    scrollToCurrentLine();
}
const originalRenderWords = renderWords;
const originalRenderCurrentWord = renderCurrentWord;
renderWords = function () {
    if (state.blindfold) renderBlindfoldWords();
    else originalRenderWords();
    updateRaceCaret();
};
renderCurrentWord = function () {
    if (state.blindfold) renderBlindfoldWords();
    else originalRenderCurrentWord();
    updateRaceCaret();
};
let wordTimings = {};
let attemptErrors = [];
let wordTraces = {};
let reviewResult = null;
let completedAttempts = [];
let attemptResultsCache = null;
let attemptResultsLoading = null;
const passageResultsCache = new Map();
let selectedAttemptIds = new Set();
let selectionAnchor = null;
let historySort = { key: 'completedAt', direction: -1 };
let aggregateWordStats = null;
let replayAttempt = null;
let replayAttempts = [];
let replayFrame = null;
let replayDrag = null;
let suppressWordClick = false;

function highlightReplayRange() {
    document.querySelectorAll('.review-word').forEach((element, index) => {
        element.classList.toggle('replay-range-selected', Boolean(replayDrag)
            && index >= Math.min(replayDrag.start, replayDrag.end) && index <= Math.max(replayDrag.start, replayDrag.end));
    });
}

document.addEventListener('pointerup', () => {
    if (!replayDrag) return;
    const { start, end } = replayDrag;
    replayDrag = null;
    if (start !== end) {
        suppressWordClick = true;
        document.querySelectorAll('.review-word').forEach(word => word.classList.add('replay-tooltip-hidden'));
        replaySelectedAttempts(Math.min(start, end), Math.max(start, end));
        $('word-replay').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    highlightReplayRange();
});
document.addEventListener('pointercancel', () => { replayDrag = null; highlightReplayRange(); });

function stopWordReplay() {
    if (replayFrame !== null) cancelAnimationFrame(replayFrame);
    replayFrame = null;
    $('word-replay').hidden = true;
}

function configureReplayPractice(start, end) {
    const selectedWords = state.words.slice(start, end + 1);
    const sourceLink = location.hash;
    $('practice-replay').onclick = () => startWordPractice(selectedWords, sourceLink);
}

async function startWordPractice(selectedWords, sourceLink = location.hash) {
    if (saving || startingPractice || !selectedWords.length) return;
    startingPractice = true;
    const button = $('practice-replay');
    button.disabled = true;
    try {
        const repeats = Math.max(1, Math.ceil(5 / selectedWords.length));
        const text = Array.from({ length: repeats }, () => selectedWords.join(' ')).join(' ');
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        const key = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
        await selectPassage({
            id: `practice-${key}`, kind: 'practice',
            label: `practice · ${selectedWords.join(' ')}`,
            bookIndex: 0, chapter: 1, start: 1, end: 1,
            translation: 'practice', verses: [{ number: 1, text }]
        }, sourceLink);
    } catch (error) {
        $('save-status').textContent = 'Could not start practice. Please try again.';
        console.error(error);
    } finally {
        button.disabled = false;
        startingPractice = false;
    }
}

function practiceReviewWords(key, includeContext) {
    let indices;
    if (key === 'e') {
        indices = [...new Set(attemptErrors.map(error => error.wordIndex))].sort((a, b) => a - b);
        if (!indices.length) {
            $('save-status').textContent = 'No words with errors in this selection.';
            return;
        }
    } else {
        const candidates = state.words.map((word, index) => ({ index,
            wpm: aggregateWordStats?.[index]?.average ?? (wordTimings[index] > 0 ? word.length * 12000 / wordTimings[index] : null)
        })).filter(item => item.wpm !== null);
        candidates.sort((a, b) => a.wpm - b.wpm);
        if (!candidates.length) return;
        const slowest = candidates[0].index;
        indices = includeContext
            ? [slowest - 1, slowest, slowest + 1].filter(index => index >= 0 && index < state.words.length)
            : [slowest];
    }
    startWordPractice(indices.map(index => state.words[index]));
}

function renderPassageReplay(text, frame) {
    text.replaceChildren();
    state.words.forEach((target, index) => {
        const typed = index < frame.state.wordIndex ? frame.state.typedWords[index] || ''
            : index === frame.state.wordIndex ? frame.state.inputValue : '';
        const wordElement = document.createElement('span');
        wordElement.className = 'passage-replay-word';
        for (let letterIndex = 0; letterIndex < Math.max(target.length, typed.length); letterIndex++) {
            const letter = document.createElement('span');
            const error = frame.state.errors.findLast(error => error.wordIndex === index && error.letterIndex === letterIndex);
            letter.textContent = typed[letterIndex] || target[letterIndex];
            letter.style.color = letterIndex >= typed.length ? 'var(--text-secondary)'
                : error ? ERROR_COLORS[error.errorType]
                : typed[letterIndex] === target[letterIndex] ? 'var(--text)' : 'var(--error)';
            if (index === frame.state.wordIndex && letterIndex === typed.length) letter.className = 'replay-caret';
            wordElement.append(letter);
        }
        if (index === frame.state.wordIndex && typed.length >= target.length) {
            const caret = document.createElement('span');
            caret.className = 'replay-caret';
            caret.textContent = '\u200b';
            wordElement.append(caret);
        }
        text.append(wordElement, document.createTextNode(' '));
    });
}

function replaySelectedAttempts(wordIndex = null, endWordIndex = wordIndex) {
    if (replayAttempts.length === 1 && wordIndex === endWordIndex) { replayWord(wordIndex ?? 0, wordIndex === null); return; }
    stopWordReplay();
    configureReplayPractice(wordIndex ?? 0, endWordIndex ?? state.words.length - 1);
    $('restart-word-replay').onclick = () => replaySelectedAttempts(wordIndex, endWordIndex);
    const container = $('word-replay-text');
    container.replaceChildren();
    const lanes = replayAttempts.flatMap(attempt => {
        const first = attempt.events.findIndex(event => event.type === 'input-before' && event.value?.length);
        if (first < 0) return [];
        let events = attempt.events.slice(first);
        if (wordIndex !== null) {
            let elapsed = 0;
            let previous = null;
            const wordEvents = [];
            for (const event of events) {
                const inRange = index => index >= wordIndex && index <= endWordIndex;
                if (previous && inRange(previous.state.wordIndex)) elapsed += Math.max(0, event.time - previous.time);
                if (inRange(event.state.wordIndex) || (previous && inRange(previous.state.wordIndex))) {
                    wordEvents.push({ ...event, time: elapsed });
                }
                previous = event;
            }
            events = wordEvents;
        }
        if (!events.length) return [];
        const row = document.createElement('div');
        row.className = 'replay-lane';
        const label = document.createElement('div');
        label.className = 'replay-lane-label';
        label.textContent = new Date(attempt.completedAt).toLocaleString();
        const text = document.createElement('div');
        const status = document.createElement('div');
        status.className = 'word-replay-status';
        row.append(label, text, status);
        container.append(row);
        return [{ events, offset: events[0].time, index: 0, rendered: -1, text, status }];
    });
    if (!lanes.length) return;
    $('word-replay').hidden = false;
    $('word-replay-label').textContent = wordIndex === null
        ? `replaying ${lanes.length} attempts together · original speed`
        : `replaying “${state.words.slice(wordIndex, endWordIndex + 1).join(' ')}” · ${lanes.length} attempt${lanes.length === 1 ? '' : 's'} · original speed`;
    $('stop-word-replay').onclick = stopWordReplay;
    const startedAt = performance.now();
    function animate(now) {
        const time = now - startedAt;
        let finished = true;
        for (const lane of lanes) {
            while (lane.index + 1 < lane.events.length && lane.events[lane.index + 1].time - lane.offset <= time) lane.index++;
            if (lane.rendered !== lane.index) {
                if (wordIndex === null) renderPassageReplay(lane.text, lane.events[lane.index]);
                else {
                    lane.text.replaceChildren();
                    for (let index = wordIndex; index <= endWordIndex; index++) {
                        const word = document.createElement('span');
                        word.className = 'passage-replay-word';
                        renderWordReplay(word, lane.events[lane.index], index);
                        lane.text.append(word, document.createTextNode(' '));
                    }
                }
                lane.rendered = lane.index;
            }
            const done = lane.index === lane.events.length - 1;
            const duration = lane.events[lane.events.length - 1].time - lane.offset;
            lane.status.textContent = `${(Math.min(time, duration) / 1000).toFixed(1)}s${done ? ' · finished' : ''}`;
            if (!done) finished = false;
        }
        $('word-replay-status').textContent = finished ? 'all attempts finished' : '';
        replayFrame = finished ? null : requestAnimationFrame(animate);
    }
    replayFrame = requestAnimationFrame(animate);
}

function renderWordReplay(text, frame, wordIndex) {
    const word = state.words[wordIndex];
    const value = frame.state.wordIndex === wordIndex ? frame.state.inputValue
        : frame.state.wordIndex > wordIndex ? frame.state.typedWords[wordIndex] || '' : '';
    text.replaceChildren();
    for (let index = 0; index < Math.max(word.length, value.length); index++) {
        const letter = document.createElement('span');
        const error = frame.state.errors.findLast(error => error.wordIndex === wordIndex && error.letterIndex === index);
        letter.textContent = value[index] || word[index];
        letter.style.color = index >= value.length ? 'var(--text-secondary)'
            : error ? ERROR_COLORS[error.errorType] : value[index] === word[index] ? 'var(--text)' : 'var(--error)';
        if (frame.state.wordIndex === wordIndex && index === value.length) letter.className = 'replay-caret';
        text.append(letter);
    }
    if (frame.state.wordIndex === wordIndex && value.length >= word.length) {
        const caret = document.createElement('span');
        caret.className = 'replay-caret';
        caret.textContent = '\u200b';
        text.append(caret);
    }
}

function replayWord(wordIndex, wholePassage = false) {
    if (!replayAttempt || aggregateWordStats) return;
    stopWordReplay();
    configureReplayPractice(wholePassage ? 0 : wordIndex, wholePassage ? state.words.length - 1 : wordIndex);
    $('restart-word-replay').onclick = () => replayWord(wordIndex, wholePassage);
    const frames = [];
    let elapsed = 0;
    let previous = null;
    let started = false;
    for (const event of replayAttempt.events) {
        if (!started) {
            if (event.type !== 'input-before' || !event.value?.length) continue;
            started = true;
        }
        if (wholePassage || previous?.state.wordIndex === wordIndex) elapsed += previous ? Math.max(0, event.time - previous.time) : 0;
        if (wholePassage || event.state.wordIndex === wordIndex || previous?.state.wordIndex === wordIndex) {
            const value = event.state.wordIndex === wordIndex ? event.state.inputValue : event.state.typedWords[wordIndex] || '';
            frames.push({ time: elapsed, value, errors: event.state.errors, state: event.state,
                key: event.type === 'keydown' ? event.key : null });
        }
        previous = event;
    }
    if (!frames.length) return;
    const offset = frames[0].time;
    frames.forEach(frame => { frame.time -= offset; });
    const word = state.words[wordIndex];
    $('word-replay').hidden = false;
    $('word-replay-label').textContent = wholePassage ? 'replaying passage · original speed' : `replaying “${word}” · original speed`;
    $('stop-word-replay').onclick = stopWordReplay;
    const startedAt = performance.now();
    let index = 0;
    let lastKey = '';
    function animate(now) {
        const time = now - startedAt;
        while (index + 1 < frames.length && frames[index + 1].time <= time) {
            index++;
            if (frames[index].key) lastKey = frames[index].key;
        }
        const frame = frames[index];
        const text = $('word-replay-text');
        text.replaceChildren();
        if (wholePassage) {
            renderPassageReplay(text, frame);
        } else {
        for (let letterIndex = 0; letterIndex < Math.max(word.length, frame.value.length); letterIndex++) {
            const letter = document.createElement('span');
            const error = frame.errors.findLast(error => error.wordIndex === wordIndex && error.letterIndex === letterIndex);
            letter.textContent = frame.value[letterIndex] || word[letterIndex];
            letter.style.color = letterIndex >= frame.value.length ? 'var(--text-secondary)'
                : error ? ERROR_COLORS[error.errorType]
                : frame.value[letterIndex] === word[letterIndex] ? 'var(--text)' : 'var(--error)';
            if (letterIndex === frame.value.length) letter.className = 'replay-caret';
            text.append(letter);
        }
        if (frame.value.length >= word.length) {
            const caret = document.createElement('span');
            caret.className = 'replay-caret';
            caret.textContent = '\u200b';
            text.append(caret);
        }
        }
        const done = index === frames.length - 1;
        const keyLabel = lastKey === 'Backspace' ? '⌫' : lastKey === ' ' ? 'space' : lastKey;
        $('word-replay-status').textContent = `${(Math.min(time, frames[frames.length - 1].time) / 1000).toFixed(1)}s${keyLabel ? ' · ' + keyLabel : ''}${done ? ' · finished' : ''}`;
        replayFrame = done ? null : requestAnimationFrame(animate);
    }
    replayFrame = requestAnimationFrame(animate);
}
const originalUpdateStats = updateStats;
updateStats = function () {
    updateRaceCaret();
    const result = reviewResult || passageMetrics();
    $('timer').textContent = Math.floor(result.time / 1000);
    if (!reviewResult) return originalUpdateStats();
    els.wpm.textContent = reviewResult.wpm;
    els.cleanWpm.textContent = reviewResult.cleanWpm;
    els.accuracy.textContent = reviewResult.accuracy;
    els.statsBar.classList.add('visible');
};
const originalApplyStatsVisibility = applyStatsVisibility;
applyStatsVisibility = function () {
    originalApplyStatsVisibility();
    updateRaceCaret();
    if (reviewResult) {
        document.querySelectorAll('[data-stat-display]').forEach(element => { element.hidden = false; });
    }
    els.statsBar.hidden = !reviewResult && !['wpm', 'cleanWpm', 'accuracy', 'timer'].some(key => state.statVisibility[key]);
};
const ERROR_COLORS = {
    'wrong-shift': '#e5a00d', 'wrong-case': '#e55de5', 'too-early': '#5de5e5',
    'too-late': '#a0a0ff', duplicate: '#5de58d', adjacent: '#ffb366', other: 'var(--error)'
};
function analyzeRecording(attempt, endTime = null) {
    const words = attempt.passage.verses.flatMap(verse => verse.text.trim().split(/\s+/));
    const events = attempt.events || [];
    const timings = {};
    const traces = {};
    const addTrace = (index, entry) => {
        traces[index] ||= [];
        traces[index].push(entry);
    };
    const errors = new Map();
    const correctionDurations = new Map();
    let correctionTime = 0;
    let start = null;
    let previous = null;
    let inputBefore = null;
    let keyBefore = null;
    let total = 0;
    let correct = 0;
    for (const event of events) {
        if (start === null && ((event.type === 'input-before' && event.value?.length)
            || (event.type === 'keydown' && event.key === ' '))) start = event.time;
        if (start !== null && previous) {
            const elapsed = Math.max(0, event.time - Math.max(start, previous.time));
            const index = previous.state.wordIndex;
            if (index < words.length) timings[index] = (timings[index] || 0) + elapsed;
            const pending = previous.state.errors.filter(error => error.correctionState === 'pending');
            const active = pending[pending.length - 1];
            if (active) correctionDurations.set(active.id, (correctionDurations.get(active.id) || 0) + elapsed);
        }
        const currentErrors = event.state.errors || [];
        for (const error of currentErrors) {
            if (!errors.has(error.id)) errors.set(error.id, { ...error, time: event.time });
        }
        if (previous && event.type === 'input-after') {
            const remaining = new Set(currentErrors.map(error => error.id));
            for (const error of previous.state.errors) {
                if (!remaining.has(error.id)) correctionTime += correctionDurations.get(error.id) || 0;
            }
        }
        if (event.type === 'input-before') inputBefore = event;
        if (event.type === 'input-after' && inputBefore) {
            const before = inputBefore.state.inputValue;
            const after = event.state.inputValue;
            let prefix = 0;
            while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
            let suffix = 0;
            while (suffix < before.length - prefix && suffix < after.length - prefix && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++;
            for (let index = prefix; index < after.length - suffix; index++) {
                total++;
                const wrongShift = currentErrors.some(error => error.wordIndex === event.state.wordIndex && error.letterIndex === index && error.errorType === 'wrong-shift' && !inputBefore.state.errors.some(old => old.id === error.id));
                const error = currentErrors.findLast(error => error.wordIndex === event.state.wordIndex && error.letterIndex === index && !inputBefore.state.errors.some(old => old.id === error.id));
                addTrace(event.state.wordIndex, {
                    char: after[index], errorType: error?.errorType || (after[index] !== words[event.state.wordIndex]?.[index] ? 'other' : null)
                });
                if (after[index] === words[event.state.wordIndex]?.[index] && !wrongShift) correct++;
            }
            inputBefore = null;
        }
        if (event.type === 'keydown') {
            keyBefore = event;
            if ((attempt.schemaVersion || 1) < 3 && event.key === ' ' && event.state.inputValue.length < (words[event.state.wordIndex]?.length || 0)) {
                const id = `early-space-${event.sequence}`;
                errors.set(id, { id, wordIndex: event.state.wordIndex, letterIndex: event.state.inputValue.length,
                    expectedChar: words[event.state.wordIndex][event.state.inputValue.length], typedChar: ' ', errorType: 'too-early', time: event.time });
                addTrace(event.state.wordIndex, { char: '␣', errorType: 'too-early' });
            }
            if (event.key === 'Backspace') {
                const index = !event.state.inputValue && event.state.wordIndex > 0 ? event.state.wordIndex - 1 : event.state.wordIndex;
                addTrace(index, { char: '⌫', backspace: true, description: event.ctrlKey || event.metaKey ? 'Delete word' : 'Backspace' });
            }
        }
        if ((event.type === 'keydown-after' || event.type === 'complete') && keyBefore) {
            if (keyBefore.key === ' ') {
                const early = keyBefore.state.inputValue.length < (words[keyBefore.state.wordIndex]?.length || 0);
                if (early || event.state.wordIndex > keyBefore.state.wordIndex) {
                    total++;
                    if (!early) correct++;
                }
            }
            keyBefore = null;
        }
        if (event.type === 'early-space') addTrace(event.state.wordIndex, { char: '␣', errorType: 'too-early' });
        previous = event;
    }
    const last = events[events.length - 1];
    const end = endTime ?? last?.time ?? 0;
    if (start !== null && last && end > last.time && last.state.wordIndex < words.length) {
        const index = last.state.wordIndex;
        timings[index] = (timings[index] || 0) + end - last.time;
    }
    const time = start === null ? 0 : Math.max(0, end - start);
    const finalState = last?.state || { wordIndex: 0, inputValue: '', typedWords: [] };
    const chars = finalState.wordIndex >= words.length ? words.join(' ').length
        : words.slice(0, finalState.wordIndex).reduce((sum, word) => sum + word.length + 1, 0) + finalState.inputValue.length;
    const cleanTime = Math.max(0, time - correctionTime);
    const analysis = {
        result: {
            wpm: time > 0 ? Math.round(chars * 12000 / time) : 0,
            cleanWpm: cleanTime > 0 ? Math.round(chars * 12000 / cleanTime) : 0,
            accuracy: total ? Math.round(correct / total * 100) : 100, mistakes: errors.size, time
        }, wordTimings: timings, errors: [...errors.values()], wordTraces: traces, finalState
    };
    return analysis;
}

function summarizeAttempt(attempt, result = analyzeRecording(attempt).result) {
    const { verses, ...passageInfo } = attempt.passage;
    return { id: attempt.id, status: 'completed', completedAt: attempt.completedAt,
        blindfoldMode: Boolean(attempt.blindfoldMode), passage: passageInfo, result,
        characters: verses.flatMap(verse => verse.text.trim().split(/\s+/)).join(' ').length };
}

async function loadAttemptResults(passageId = null) {
    if (passageId && !attemptResultsCache) {
        if (!passageResultsCache.has(passageId)) {
            const attempts = await databaseRequest('attempts', 'readonly', store => store.index('passageId').getAll(passageId));
            passageResultsCache.set(passageId, attempts.filter(attempt => attempt.status === 'completed')
                .map(attempt => summarizeAttempt(attempt, attempt.result || analyzeRecording(attempt).result)));
        }
        return passageResultsCache.get(passageId);
    }
    if (attemptResultsCache) return attemptResultsCache;
    if (!attemptResultsLoading) {
        attemptResultsLoading = (async () => {
            const attempts = await databaseRequest('attempts', 'readonly', store => store.getAll());
            attemptResultsCache = attempts.filter(attempt => attempt.status === 'completed')
                .map(attempt => summarizeAttempt(attempt, attempt.result || analyzeRecording(attempt).result));
            return attemptResultsCache;
        })().finally(() => { attemptResultsLoading = null; });
    }
    return attemptResultsLoading;
}

function showPersonalBest(attempt, attempts) {
    const previous = attempts.filter(item => item.passage.id === attempt.passage.id && item.id !== attempt.id
        && Boolean(item.blindfoldMode) === Boolean(attempt.blindfoldMode)
        && item.status === 'completed' && item.completedAt <= attempt.completedAt)
        .map(item => item.result);
    const result = attempt.result;
    const records = [];
    const definitions = [
        { key: 'wpm', element: els.wpm, label: 'WPM', lower: false },
        { key: 'cleanWpm', element: els.cleanWpm, label: 'CWPM', lower: false },
        { key: 'time', element: $('timer'), label: 'fastest time', lower: true },
        { key: 'mistakes', element: null, label: 'mistakes', lower: true }
    ];
    for (const { key, element, label, lower } of definitions) {
        const best = previous.length ? (lower ? Math.min : Math.max)(...previous.map(item => item[key])) : null;
        const isBest = best === null || (lower ? result[key] < best : result[key] > best);
        element?.classList.toggle('personal-best-stat', isBest);
        if (!isBest) continue;
        const value = key === 'time' ? `${(result[key] / 1000).toFixed(2)}s` : String(result[key]);
        const improvement = best === null ? 'first attempt' : key === 'mistakes'
            ? `${best - result[key]} fewer than ${best}` : lower
            ? `${((best - result[key]) / 1000).toFixed(2)}s faster`
            : `+${result[key] - best} over ${best}`;
        records.push({ label, value, improvement });
    }
    const banner = $('personal-best');
    banner.replaceChildren();
    banner.hidden = !records.length;
    if (!records.length) return;
    const title = document.createElement('strong');
    title.className = 'personal-best-title';
    title.textContent = '★ new personal best';
    const details = document.createElement('div');
    details.className = 'personal-best-records';
    for (const record of records) {
        const item = document.createElement('div');
        const value = document.createElement('strong');
        value.textContent = `${record.value} ${record.label}`;
        const improvement = document.createElement('span');
        improvement.textContent = record.improvement;
        item.append(value, improvement);
        details.append(item);
    }
    banner.append(title, details);
}

function renderReview() {
    stopWordReplay();
    $('personal-best').hidden = true;
    for (const element of [els.wpm, els.cleanWpm, $('timer')]) element.classList.remove('personal-best-stat');
    const back = $('back-to-parent');
    back.hidden = passage.kind !== 'practice' || !parentLink;
    if (parentLink) back.href = parentLink;
    back.onclick = async event => {
        event.preventDefault();
        if (saving || !parentLink) return;
        history.pushState(null, '', parentLink);
        await restorePageFromLink();
    };
    $('replay-passage').hidden = !replayAttempts.length;
    $('replay-passage').onclick = () => {
        document.querySelectorAll('.review-word').forEach(word => word.classList.add('replay-tooltip-hidden'));
        replaySelectedAttempts();
        $('word-replay').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    };
    const speeds = state.words.map((word, index) => {
        const time = wordTimings[index] || 0;
        return aggregateWordStats?.[index]?.average ?? (time > 0 ? word.length * 12000 / time : 0);
    });
    const baselineWpm = reviewResult?.wpm || 0;
    const colorCeiling = baselineWpm > 0 ? baselineWpm * 2 : Math.max(...speeds);
    const slowest = Math.min(Math.min(...speeds), colorCeiling);
    const fastest = Math.min(Math.max(...speeds), colorCeiling);
    const verse = $('review-verse');
    verse.replaceChildren();
    state.words.forEach((word, wordIndex) => {
        const element = document.createElement('span');
        element.className = 'review-word';
        const ratio = fastest === slowest ? 1 : Math.min(1, Math.max(0, (speeds[wordIndex] - slowest) / (fastest - slowest)));
        element.style.color = `hsl(${ratio * 120} 65% 58%)`;
        const wordErrors = attemptErrors.filter(error => error.wordIndex === wordIndex);
        const difference = baselineWpm > 0 ? Math.round((speeds[wordIndex] / baselineWpm - 1) * 100) : 0;
        element.tabIndex = 0;
        if (replayAttempts.length) {
            element.onpointerdown = event => {
                if (event.button !== 0) return;
                suppressWordClick = false;
                replayDrag = { start: wordIndex, end: wordIndex };
                highlightReplayRange();
            };
            element.onpointerenter = () => {
                if (!replayDrag) return;
                replayDrag.end = wordIndex;
                highlightReplayRange();
            };
            element.ondragstart = event => event.preventDefault();
            element.classList.add('replayable-word');
            element.setAttribute('role', 'button');
            element.setAttribute('aria-label', `Replay ${word}`);
            const startReplay = () => {
                element.classList.add('replay-tooltip-hidden');
                replaySelectedAttempts(wordIndex);
                $('word-replay').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            };
            element.onclick = () => {
                if (suppressWordClick) { suppressWordClick = false; return; }
                startReplay();
            };
            element.onmouseleave = () => element.classList.remove('replay-tooltip-hidden');
            element.onblur = () => element.classList.remove('replay-tooltip-hidden');
            element.onkeydown = event => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    event.stopPropagation();
                    startReplay();
                }
            };
        }
        const tooltip = document.createElement('span');
        tooltip.className = 'word-tooltip';
        tooltip.id = `word-tooltip-${wordIndex}`;
        tooltip.setAttribute('role', 'tooltip');
        element.setAttribute('aria-describedby', tooltip.id);
        const details = [
            ['speed', `${Math.round(speeds[wordIndex])} WPM`],
            ['time', `${((wordTimings[wordIndex] || 0) / 1000).toFixed(2)}s`],
            ['length', `${word.length} characters`],
            ['vs. passage avg', difference === 0 ? 'on average' : `${Math.abs(difference)}% ${difference > 0 ? 'faster' : 'slower'}`],
            ['errors', String(wordErrors.length)]
        ];
        const byType = {};
        if (aggregateWordStats) {
            const stats = aggregateWordStats[wordIndex];
            details.push(['sample', `${selectedAttemptIds.size} attempts`]);
            details.push(['fastest / slowest', `${Math.round(stats.fastest)} / ${Math.round(stats.slowest)} WPM`]);
            details.push(['attempts with errors', `${new Set(wordErrors.map(error => error.attemptId)).size} / ${selectedAttemptIds.size}`]);
        }
        for (const error of wordErrors) byType[error.errorType] = (byType[error.errorType] || 0) + 1;
        for (const [type, count] of Object.entries(byType)) details.push([type.replaceAll('-', ' '), String(count)]);
        for (const [label, value] of details) {
            const row = document.createElement('span');
            row.className = 'word-tooltip-row';
            const name = document.createElement('span');
            name.textContent = label;
            const content = document.createElement('strong');
            content.textContent = value;
            row.append(name, content);
            tooltip.append(row);
        }
        if (wordErrors.length) {
            const trace = document.createElement('span');
            trace.className = 'word-tooltip-trace';
            const label = document.createElement('span');
            label.className = 'word-tooltip-trace-label';
            label.textContent = 'keystrokes';
            trace.append(label);
            for (const entry of wordTraces[wordIndex] || []) {
                const character = document.createElement('span');
                character.textContent = entry.char;
                if (entry.errorType) {
                    character.className = 'trace-error';
                    character.style.color = ERROR_COLORS[entry.errorType];
                    character.title = entry.errorType.replaceAll('-', ' ');
                } else if (entry.backspace) {
                    character.className = 'trace-backspace';
                    character.title = entry.description;
                }
                trace.append(character);
            }
            tooltip.append(trace);
        }
        const verseNumber = state.wordToVerse[wordIndex];
        if (state.verseStartIndices[verseNumber] === wordIndex) {
            const number = document.createElement('sup');
            number.className = 'verse-num';
            number.textContent = verseNumber;
            element.append(number);
        }
        const extras = attemptErrors.filter(error => error.wordIndex === wordIndex && error.letterIndex >= word.length);
        const length = Math.max(word.length, ...extras.map(error => error.letterIndex + 1));
        for (let letterIndex = 0; letterIndex < length; letterIndex++) {
            const letter = document.createElement('span');
            letter.className = 'review-letter';
            letter.textContent = word[letterIndex] || '·';
            const errors = attemptErrors.filter(error => error.wordIndex === wordIndex && error.letterIndex === letterIndex);
            if (errors.length) {
                letter.title = errors.map(error => `${error.errorType}: typed ${error.typedChar}, expected ${error.expectedChar || '(end of word)'}`).join('\n');
                const underlineTypes = [...new Set(errors.map(error => error.errorType))];
                underlineTypes.forEach((errorType, index) => {
                    const line = document.createElement('span');
                    line.className = 'review-error-line';
                    line.style.backgroundColor = ERROR_COLORS[errorType];
                    line.style.top = `calc(100% + ${3 + index * 4}px)`;
                    letter.append(line);
                });
                letter.style.marginBottom = `${underlineTypes.length * 4}px`;
            }
            element.append(letter);
        }
        element.append(tooltip);
        verse.append(element, document.createTextNode(' '));
    });
    els.typingArea.hidden = true;
    $('practice-results').hidden = false;
    $('practice-history').hidden = false;
    applyStatsVisibility();
    els.hiddenInput.blur();
}

function databaseRequest(storeName, mode, action) {
    return new Promise((resolve, reject) => {
        const transaction = practiceDB.transaction(storeName, mode);
        const request = action(transaction.objectStore(storeName));
        transaction.oncomplete = () => resolve(request.result);
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error || new Error('Storage transaction aborted'));
    });
}

saveState = function () {
    localStorage.setItem(PRACTICE_STATE_KEY, JSON.stringify({
        theme: state.theme, statVisibility: state.statVisibility,
        progressDisplayMode: state.progressDisplayMode, passage, hidePractices, blindfoldEnabled, attemptModeFilter
    }));
};
saveVerseProgress = function () {};
recordPractice = function () {};
updateProgress = function () {};
recordVerseComplete = function (data, verse) {
    if (recording) recording.verses.push({ verse, ...data });
};

function snapshot() {
    return {
        wordIndex: state.currentWordIndex, inputValue: state.inputValue,
        typedWords: [...state.typedWords], errors: structuredClone(state.errorPositions),
        totalKeystrokes: state.totalKeystrokes, correctKeystrokes: state.correctKeystrokes,
        shiftHeld: state.shiftHeld || null, isComplete: state.isComplete
    };
}

function capture(type, event = null) {
    if (!passage || state.words.length === 0 || state.isComplete) return;
    if (!recording) {
        recording = {
            id: crypto.randomUUID(), schemaVersion: 3, passage: structuredClone(passage),
            blindfoldMode: Boolean(state.blindfold),
            startedAt: Date.now(), origin: performance.now(), events: [], verses: [],
            environment: { userAgent: navigator.userAgent, timeOrigin: performance.timeOrigin }
        };
    }
    recording.events.push({
        sequence: recording.events.length, time: performance.now() - recording.origin, type,
        ...(event ? {
            key: event.key, code: event.code, location: event.location, repeat: event.repeat,
            shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, altKey: event.altKey,
            metaKey: event.metaKey, inputType: event.inputType, data: event.data,
            isComposing: event.isComposing, value: els.hiddenInput.value,
            selectionStart: els.hiddenInput.selectionStart, selectionEnd: els.hiddenInput.selectionEnd
        } : {}), state: snapshot()
    });
}

// A passage is one continuous attempt, including pauses and corrections.
resetIdleTimer = function () { clearIdleTimer(); };

function passageMetrics() {
    return recording ? analyzeRecording(recording, performance.now() - recording.origin).result
        : { wpm: 0, cleanWpm: 0, accuracy: 100, time: 0 };
}
calculateWPMMetrics = passageMetrics;
calculateAccuracy = function () { return passageMetrics().accuracy; };

handleKeyDown = function (event) {
    if (event.code === 'ShiftLeft') state.shiftHeld = 'left';
    else if (event.code === 'ShiftRight') state.shiftHeld = 'right';
    else if (!event.shiftKey) state.shiftHeld = null;
    if (state.isComplete) return;
    if (event.key === 'Backspace' && !state.inputValue && state.currentWordIndex > 0) {
        event.preventDefault();
        state.currentWordIndex--;
        state.inputValue = state.typedWords[state.currentWordIndex] || '';
        els.hiddenInput.value = state.inputValue;
        renderWords();
        updateProgress();
        updateStats();
    }
    if (event.key !== ' ') return;
    event.preventDefault();
    const isEarlySpace = state.inputValue.length < state.words[state.currentWordIndex].length;
    if (isEarlySpace) {
        const now = Date.now();
        startCorrectionTimer({ wordIndex: state.currentWordIndex, letterIndex: state.inputValue.length,
            expectedChar: state.words[state.currentWordIndex][state.inputValue.length], typedChar: ' ', errorType: 'too-early' }, now);
        state.errorCounts['too-early']++;
        state.totalKeystrokes++;
        state.verseKeystrokes++;
        capture('early-space', event);
        renderCurrentWord();
    }
    if (!state.inputValue) return;
    const isLastWord = state.currentWordIndex === state.words.length - 1;
    if (isLastWord) {
        const incorrectWords = state.words.flatMap((word, index) => {
            const typed = index === state.currentWordIndex ? state.inputValue : state.typedWords[index];
            const pendingError = state.errorPositions.some(error => error.wordIndex === index && error.correctionState === 'pending');
            return typed === word && !pendingError ? [] : [index];
        });
        if (incorrectWords.length) {
            capture('completion-blocked', event);
            $('typing-message').textContent = `Fix ${incorrectWords.length} incorrect word${incorrectWords.length === 1 ? '' : 's'} before finishing. Use backspace to go back.`;
            return;
        }
    }
    $('typing-message').textContent = '';
    const now = Date.now();
    if (!isEarlySpace) {
        state.totalKeystrokes++;
        state.correctKeystrokes++;
        state.verseKeystrokes++;
        state.verseCorrectKeystrokes++;
    }
    if (state.lastKeyTime) {
        const elapsed = now - state.lastKeyTime;
        state.charTiming[' '] ||= { totalTime: 0, count: 0 };
        state.charTiming[' '].totalTime += elapsed;
        state.charTiming[' '].count++;
        if (state.lastChar) {
            const transition = state.lastChar + ' ';
            state.transitions[transition] ||= { totalTime: 0, count: 0 };
            state.transitions[transition].totalTime += elapsed;
            state.transitions[transition].count++;
        }
    }
    state.lastKeyTime = now;
    state.lastChar = ' ';
    state.typedWords[state.currentWordIndex] = state.inputValue;
    state.currentWordIndex++;
    state.inputValue = '';
    els.hiddenInput.value = '';
    renderWords();
    updateProgress();
    updateStats();
    if (state.currentWordIndex >= state.words.length) completeChapter();
};

function metrics(verses) {
    const sum = key => verses.reduce((total, verse) => total + (verse[key] || 0), 0);
    const time = sum('time');
    const cleanTime = time - sum('correctionTime');
    return {
        wpm: time > 0 ? Math.round(sum('chars') * 12000 / time) : 0,
        cleanWpm: cleanTime > 0 ? Math.round(sum('chars') * 12000 / cleanTime) : 0,
        accuracy: sum('keystrokes') ? Math.round(sum('correctKeystrokes') / sum('keystrokes') * 100) : 100,
        time
    };
}

completeChapter = async function () {
    capture('complete');
    const analysis = analyzeRecording(recording);
    replayAttempt = recording;
    replayAttempts = [recording];
    const { result } = analysis;
    wordTimings = analysis.wordTimings;
    attemptErrors = analysis.errors;
    wordTraces = analysis.wordTraces;
    for (const verse of Object.keys(state.verseStartIndices)) {
        finalizeVerseCorrections(Number(verse), Date.now());
    }
    state.isComplete = true;
    state.verseStartTime = null;
    clearIdleTimer();
    reviewResult = result;
    updateStats();
    renderReview();
    updateProgress();
    saving = true;
    els.nextChapter.disabled = true;
    $('save-status').textContent = 'saving attempt…';
    const attempt = {
        ...recording, origin: undefined, completedAt: Date.now(), status: 'completed',
        duration: performance.now() - recording.origin, result,
        finalState: analysis.finalState
    };
    try {
        const previousAttempts = await loadAttemptResults(attempt.passage.id);
        await databaseRequest('attempts', 'readwrite', store => store.put(attempt));
        const summary = summarizeAttempt(attempt, result);
        if (attemptResultsCache) attemptResultsCache = [...attemptResultsCache, summary];
        passageResultsCache.set(attempt.passage.id, [...previousAttempts.filter(item => item.passage.id === attempt.passage.id), summary]);
        recording = null;
        $('save-status').textContent = '';
        selectedAttemptIds = new Set([attempt.id]);
        selectionAnchor = attempt.id;
        await renderHistory();
        setAttemptLink(attempt);
        showPersonalBest(attempt, previousAttempts);
    } catch (error) {
        $('save-status').textContent = 'Could not save this attempt.';
        console.error(error);
    } finally {
        saving = false;
        els.nextChapter.disabled = false;
    }
};

async function preserveAbandoned() {
    if (!recording) return;
    capture('abandoned');
    await databaseRequest('attempts', 'readwrite', store => store.put({
        ...recording, origin: undefined, status: 'abandoned', completedAt: Date.now(),
        duration: performance.now() - recording.origin, finalState: snapshot()
    }));
    recording = null;
}

const originalFetchChapter = fetchChapter;
fetchChapter = async function () {
    if (!passage) return;
    const sequence = ++loadSequence;
    await preserveAbandoned();
    clearIdleTimer();
    wordTimings = {};
    raceAttempt = null;
    $('race-caret').hidden = true;
    state.blindfold = blindfoldEnabled;
    reviewResult = null;
    applyStatsVisibility();
    for (const element of [els.wpm, els.cleanWpm, $('timer')]) element.classList.remove('personal-best-stat');
    aggregateWordStats = null;
    replayAttempt = null;
    replayAttempts = [];
    stopWordReplay();
    selectedAttemptIds.clear();
    selectionAnchor = null;
    attemptErrors = [];
    wordTraces = {};
    $('practice-results').hidden = true;
    $('practice-history').hidden = true;
    $('typing-message').textContent = '';
    els.typingArea.hidden = false;
    state.words = [];
    els.words.textContent = 'loading…';
    const selected = passage;
    try {
        chapterCache[getCacheKey(selected.bookIndex, selected.chapter)] = selected.verses;
        // The original loader supplies all of the typing engine's transient resets.
        state.chapterProgress = {};
        state.currentBookIndex = selected.bookIndex;
        state.currentChapter = selected.chapter;
        await originalFetchChapter();
        if (sequence !== loadSequence) return;
        state.shiftHeld = null;
        els.modalOverlay.hidden = true;
        els.statsBar.classList.remove('visible');
        updateLocation();
        updateStats();
        await renderHistory();
    } catch (error) {
        $('practice-message').textContent = 'Could not load this passage. Try again.';
        console.error(error);
    }
};
nextChapter = function () {
    if (!saving) fetchChapter();
};

updateLocation = function () {
    if (!passage) return;
    const isPractice = passage.kind === 'practice';
    const blindfold = state.isComplete && replayAttempts.length
        ? replayAttempts.every(attempt => attempt.blindfoldMode) : state.blindfold;
    els.currentLocation.textContent = isPractice && blindfold && !state.isComplete
        ? 'practice · blindfold' : passage.label + (blindfold ? ' · blindfold' : '');
    document.querySelector('.version-label').textContent = isPractice ? 'practice' : 'ESV';
    els.openBible.hidden = isPractice;
    els.copyContext.hidden = isPractice;
    els.openBible.href = `https://www.biblegateway.com/passage/?search=${encodeURIComponent(passage.label)}&version=ESV`;
};

async function renderHistory() {
    const onPassage = !$('typing-page').hidden;
    const allCompleted = await loadAttemptResults(onPassage ? passage?.id : null);
    completedAttempts = allCompleted;
    if (onPassage && !state.isComplete) {
        const targetPassageId = passage?.id;
        const best = allCompleted.filter(attempt => attempt.passage.id === targetPassageId
            && Boolean(attempt.blindfoldMode) === Boolean(state.blindfold))
            .sort((a, b) => b.result.wpm - a.result.wpm || a.result.time - b.result.time)[0] || null;
        const target = best ? await databaseRequest('attempts', 'readonly', store => store.get(best.id)) : null;
        if (passage?.id === targetPassageId && !state.isComplete) {
            raceAttempt = target ? { ...target, result: best.result } : null;
        }
    }
    if (!$('stats-page').hidden) renderDailyPractice(allCompleted);
    const completed = allCompleted.filter(matchesAttemptMode);
    const statsLink = document.querySelector('.header-controls a[href="#practice-history"]');
    statsLink.setAttribute('aria-label', 'View latest attempt');
    statsLink.title = completed.some(attempt => attempt.passage.id === passage?.id) ? 'View latest attempt' : 'No completed attempts yet';
    if (!$('home-page').hidden) await renderRecent(completed);
    els.overallProgress.textContent = onPassage
        ? await databaseRequest('attempts', 'readonly', store => store.index('status').count('completed'))
        : allCompleted.length;
    const history = completed.filter(attempt => attempt.passage.id === passage?.id).sort((a, b) => b.completedAt - a.completedAt);
    $('attempt-bests').textContent = history.length
        ? `best ${Math.max(...history.map(attempt => attempt.result.wpm))} wpm · best ${Math.max(...history.map(attempt => attempt.result.cleanWpm))} cwpm · fastest ${(Math.min(...history.map(attempt => attempt.result.time)) / 1000).toFixed(2)}s`
        : '';
    $('select-last-ten').disabled = !history.length;
    $('select-all-attempts').disabled = !history.length;
    const today = new Date().toDateString();
    const todayAttempts = history.filter(attempt => new Date(attempt.completedAt).toDateString() === today);
    $('select-today').disabled = !todayAttempts.length;
    $('select-today').onclick = () => openAttempt(todayAttempts[0], todayAttempts);
    for (const [id, group] of [['select-last-ten', history.slice(0, 10)], ['select-today', todayAttempts], ['select-all-attempts', history]]) {
        const active = group.length > 0 && selectedAttemptIds.size === group.length
            && group.every(attempt => selectedAttemptIds.has(attempt.id));
        $(id).classList.toggle('is-active', active);
        $(id).setAttribute('aria-pressed', String(active));
    }
    $('select-last-ten').onclick = () => openAttempt(history[0], history.slice(0, 10));
    $('select-all-attempts').onclick = () => openAttempt(history[0], history);
    const average = key => Math.round(history.reduce((sum, attempt) => sum + attempt.result[key], 0) / history.length);
    $('passage-summary').textContent = history.length
        ? `${history.length} attempts · best ${Math.max(...history.map(attempt => attempt.result.wpm))} wpm · average ${average('wpm')} wpm · ${average('accuracy')}% accuracy`
        : 'No completed attempts for this passage yet.';
    const container = $('attempt-history');
    container.replaceChildren();
    if (!history.length) return;
    const table = document.createElement('table');
    const columns = [
        { key: 'completedAt', label: 'attempt', direction: -1 },
        { key: 'wpm', label: 'wpm', direction: -1 },
        { key: 'cleanWpm', label: 'cwpm', direction: -1 },
        { key: 'mistakes', label: 'mistakes', direction: 1 },
        { key: 'time', label: 'time', direction: 1 }
    ];
    const getValue = (attempt, key) => key === 'completedAt' ? attempt.completedAt : attempt.result[key];
    const orderedHistory = [...history].sort((a, b) => historySort.direction * (getValue(a, historySort.key) - getValue(b, historySort.key)) || b.completedAt - a.completedAt);
    const head = document.createElement('thead');
    const header = document.createElement('tr');
    for (const column of columns) {
        const cell = document.createElement('th');
        const active = historySort.key === column.key;
        cell.setAttribute('aria-sort', active ? historySort.direction === 1 ? 'ascending' : 'descending' : 'none');
        const button = document.createElement('button');
        button.className = 'history-sort-button';
        button.textContent = column.label + (active ? historySort.direction === 1 ? ' ↑' : ' ↓' : '');
        button.onclick = () => {
            historySort = { key: column.key, direction: active ? -historySort.direction : column.direction };
            renderHistory().catch(console.error);
        };
        cell.append(button);
        header.append(cell);
    }
    head.append(header);
    table.append(head);
    const body = document.createElement('tbody');
    const records = new Map(columns.slice(1).map(column => [column.key, new Set()]));
    for (const column of columns.slice(1)) {
        const best = [...history].sort((a, b) => column.direction * (getValue(a, column.key) - getValue(b, column.key)) || a.completedAt - b.completedAt)[0];
        records.get(column.key).add(best.id);
    }
    for (const attempt of orderedHistory) {
        const row = document.createElement('tr');
        row.className = 'attempt-row';
        row.classList.toggle('is-selected', selectedAttemptIds.has(attempt.id));
        row.setAttribute('aria-selected', String(selectedAttemptIds.has(attempt.id)));
        row.tabIndex = 0;
        row.setAttribute('aria-label', `View attempt from ${new Date(attempt.completedAt).toLocaleString()}`);
        const select = event => {
            const ids = new Set(selectedAttemptIds);
            if (event.shiftKey && selectionAnchor && orderedHistory.some(item => item.id === selectionAnchor)) {
                const start = orderedHistory.findIndex(item => item.id === selectionAnchor);
                const end = orderedHistory.findIndex(item => item.id === attempt.id);
                if (!event.ctrlKey && !event.metaKey) ids.clear();
                orderedHistory.slice(Math.min(start, end), Math.max(start, end) + 1).forEach(item => ids.add(item.id));
            } else if (event.ctrlKey || event.metaKey) {
                if (ids.has(attempt.id)) ids.delete(attempt.id);
                else ids.add(attempt.id);
                selectionAnchor = attempt.id;
            } else {
                ids.clear();
                ids.add(attempt.id);
                selectionAnchor = attempt.id;
            }
            const selected = history.filter(item => ids.has(item.id));
            if (selected.length) openAttempt(selected[0], selected).catch(console.error);
        };
        row.onclick = select;
        row.onmousedown = event => { if (event.shiftKey) event.preventDefault(); };
        row.onkeydown = event => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(event); }
        };
        const values = [new Date(attempt.completedAt).toLocaleString() + (attempt.blindfoldMode ? ' · blindfold' : ''), attempt.result.wpm, attempt.result.cleanWpm, attempt.result.mistakes, `${(attempt.result.time / 1000).toFixed(2)}s`];
        for (const [index, value] of values.entries()) {
            const cell = document.createElement('td');
            cell.textContent = value;
            if (records.get(columns[index].key)?.has(attempt.id)) {
                cell.className = 'history-record';
                cell.title = 'All-time personal best';
            }
            row.append(cell);
        }
        body.append(row);
    }
    table.append(body);
    container.append(table);
}

async function renderRecent(completed) {
    if ($('home-page').hidden) return;
    if (!passagesLoaded) {
        recentPassages = (await databaseRequest('passages', 'readonly', store => store.getAll())).sort((a, b) => b.lastUsedAt - a.lastUsedAt);
        passagesLoaded = true;
    }
    if (!completed) {
        completed = await loadAttemptResults();
    }
    completed = completed.filter(matchesAttemptMode);
    const container = $('recent-passages');
    container.replaceChildren();
    const visiblePassages = recentPassages.filter(item => !hidePractices || item.kind !== 'practice');
    if (!visiblePassages.length) {
        const empty = document.createElement('p');
        empty.className = 'empty-passages';
        empty.textContent = recentPassages.length ? 'No passages to show. Uncheck hide practices to see your practice sessions.' : 'Create a passage to start practicing.';
        container.append(empty);
        return;
    }
    const sorted = visiblePassages.sort((a, b) => Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) || b.lastUsedAt - a.lastUsedAt);
    for (const recent of sorted) {
        const passageAttempts = completed.filter(attempt => attempt.passage.id === recent.id)
            .sort((a, b) => b.completedAt - a.completedAt);
        const attempts = passageAttempts.slice(0, 10);
        const bestWpm = passageAttempts.length ? Math.max(...passageAttempts.map(attempt => attempt.result.wpm)) : null;
        const average = key => attempts.length
            ? Math.round(attempts.reduce((sum, attempt) => sum + attempt.result[key], 0) / attempts.length)
            : null;
        const card = document.createElement('article');
        card.className = 'passage-card';
        const open = document.createElement('a');
        open.className = 'passage-card-open';
        open.href = `#typing/${recent.id}`;
        open.setAttribute('aria-label', `Practice ${recent.label}`);
        const heading = document.createElement('h2');
        heading.textContent = recent.label;
        if (recent.kind === 'practice') {
            heading.className = 'practice-card-title';
            heading.title = recent.label;
        }
        const preview = document.createElement('p');
        preview.className = 'passage-preview';
        preview.textContent = recent.verses.map(verse => verse.text).join(' ');
        const best = document.createElement('div');
        best.className = 'passage-best';
        const bestValue = document.createElement('strong');
        bestValue.textContent = bestWpm === null ? '—' : bestWpm;
        const bestLabel = document.createElement('span');
        bestLabel.textContent = 'best wpm';
        best.append(bestValue, bestLabel);
        const stats = document.createElement('div');
        stats.className = 'passage-card-stats';
        for (const [key, label, suffix] of [['wpm', 'avg wpm', ''], ['cleanWpm', 'avg cwpm', ''], ['accuracy', 'avg accuracy', '%']]) {
            const stat = document.createElement('div');
            const value = document.createElement('strong');
            value.textContent = attempts.length ? `${average(key)}${suffix}` : '—';
            const caption = document.createElement('span');
            caption.textContent = label;
            stat.append(value, caption);
            stats.append(stat);
        }
        open.append(heading, preview, best, stats);
        open.onclick = event => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            selectPassage(recent);
        };
        const star = document.createElement('button');
        star.className = 'favorite-button' + (recent.favorite ? ' is-favorite' : '');
        star.textContent = recent.favorite ? '★' : '☆';
        star.setAttribute('aria-label', `${recent.favorite ? 'Unfavorite' : 'Favorite'} ${recent.label}`);
        star.setAttribute('aria-pressed', String(Boolean(recent.favorite)));
        star.onclick = async () => {
            star.disabled = true;
            try {
                await togglePassageFavorite(recent);
                renderRecent(completed);
            } catch (error) {
                $('practice-message').textContent = 'Could not save this favorite. Try again.';
                star.disabled = false;
                console.error(error);
            }
        };
        card.append(open, star);
        container.append(card);
    }
}

function renderDailyPractice(attempts) {
    const days = new Map();
    for (const attempt of [...attempts].sort((a, b) => a.completedAt - b.completedAt)) {
        const date = new Date(attempt.completedAt);
        const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
        if (!days.has(key)) days.set(key, { date, time: 0, count: 0, practice: 0, characters: 0, attemptTime: 0, attemptCharacters: 0, accuracyTotal: 0 });
        const day = days.get(key);
        const time = attempt.result.time;
        day.time += time;
        if (attempt.passage.kind === 'practice') day.practice++;
        else {
            day.count++;
            day.attemptTime += time;
            day.attemptCharacters += attempt.characters;
            day.accuracyTotal += attempt.result.accuracy * time;
        }
        day.characters += attempt.characters;
    }
    const body = $('daily-practice-body');
    body.replaceChildren();
    if (!days.size) {
        const row = body.insertRow();
        const cell = row.insertCell();
        cell.colSpan = 7;
        cell.textContent = 'Complete a passage to see your daily practice.';
        return;
    }
    for (const [, day] of [...days].sort(([a], [b]) => b.localeCompare(a))) {
        const seconds = Math.floor(day.time / 1000);
        const values = [
            day.date.toLocaleDateString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' }),
            `${Math.floor(seconds / 60)}m ${seconds % 60}s`,
            day.attemptTime > 0 ? Math.round(day.attemptCharacters * 12000 / day.attemptTime) : '—',
            day.attemptTime > 0 ? `${Math.round(day.accuracyTotal / day.attemptTime)}%` : '—',
            day.characters.toLocaleString(), day.count.toLocaleString(), day.practice.toLocaleString()
        ];
        const row = body.insertRow();
        for (const value of values) row.insertCell().textContent = value;
        row.cells[1].title = 'Total typing time from completed attempts';
        row.cells[2].title = 'WPM from completed passage attempts only';
        row.cells[3].title = 'Time-weighted accuracy from completed passage attempts only';
        row.cells[5].title = 'Completed passage attempts';
        row.cells[6].title = 'Completed word-practice sessions';
    }
}

function updateFavoriteButton() {
    const favorite = Boolean(recentPassages.find(item => item.id === passage?.id)?.favorite);
    const button = $('favorite-passage');
    button.classList.toggle('active', favorite);
    button.querySelector('svg').setAttribute('fill', favorite ? 'currentColor' : 'none');
    button.setAttribute('aria-pressed', String(favorite));
    button.setAttribute('aria-label', favorite ? 'Unstar passage' : 'Star passage');
    button.title = favorite ? 'Unstar passage' : 'Star passage';
}

async function togglePassageFavorite(selected) {
    const updated = { ...selected, favorite: !selected.favorite };
    await databaseRequest('passages', 'readwrite', store => store.put(updated));
    recentPassages = recentPassages.map(item => item.id === selected.id ? updated : item);
    updateFavoriteButton();
}

async function selectPassage(selected, from = null) {
    if (saving) return;
    try {
        await preserveAbandoned();
        parentLink = selected.kind === 'practice' ? from : null;
        passage = selected;
        $('book-select').value = selected.bookIndex;
        $('chapter-select').value = selected.chapter;
        $('chapter-select').max = BIBLE_BOOKS[selected.bookIndex].chapters;
        $('verse-select').value = selected.start;
        $('end-verse-select').value = selected.end === selected.start ? '' : selected.end;
        const existing = recentPassages.find(item => item.id === selected.id);
        await databaseRequest('passages', 'readwrite', store => store.put({ ...selected, favorite: existing?.favorite || false, lastUsedAt: Date.now() }));
        const updated = { ...selected, favorite: existing?.favorite || false, lastUsedAt: Date.now() };
        recentPassages = [updated, ...recentPassages.filter(item => item.id !== selected.id)];
        saveState();
        $('create-passage-dialog').close();
        showPage(true);
        await fetchChapter();
    } catch (error) {
        $('practice-message').textContent = 'Could not save practice data. Your current attempt has not been discarded.';
        console.error(error);
    }
}

async function startPractice() {
    const request = indexedDB.open('bibleTypingPractice', 3);
    request.onupgradeneeded = () => {
        for (const name of ['attempts', 'passages']) {
            if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name, { keyPath: 'id' });
        }
        const attempts = request.transaction.objectStore('attempts');
        if (!attempts.indexNames.contains('passageId')) attempts.createIndex('passageId', 'passage.id');
        if (!attempts.indexNames.contains('status')) attempts.createIndex('status', 'status');
    };
    practiceDB = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    const saved = JSON.parse(localStorage.getItem(PRACTICE_STATE_KEY) || '{}');
    blindfoldEnabled = Boolean(saved.blindfoldEnabled);
    state.blindfold = blindfoldEnabled;
    const blindfoldButton = $('blindfold-mode');
    const updateBlindfoldButton = () => {
        blindfoldButton.classList.toggle('active', blindfoldEnabled);
        blindfoldButton.setAttribute('aria-pressed', String(blindfoldEnabled));
        blindfoldButton.title = `Blindfold mode: ${blindfoldEnabled ? 'on' : 'off'}`;
    };
    updateBlindfoldButton();
    blindfoldButton.onclick = async () => {
        if (saving || startingPractice) return;
        const next = !blindfoldEnabled;
        blindfoldButton.disabled = true;
        try {
            const restart = !$('typing-page').hidden && !state.isComplete;
            if (restart) await preserveAbandoned();
            blindfoldEnabled = next;
            state.blindfold = next;
            saveState();
            if (restart) await fetchChapter();
        } catch (error) {
            console.error(error);
        } finally {
            updateBlindfoldButton();
            blindfoldButton.disabled = false;
        }
    };
    attemptModeFilter = ['all', 'normal', 'blindfold'].includes(saved.attemptModeFilter) ? saved.attemptModeFilter : 'all';
    for (const id of ['home-mode-filter', 'history-mode-filter']) {
        $(id).value = attemptModeFilter;
        $(id).onchange = async event => {
            attemptModeFilter = event.target.value;
            $('home-mode-filter').value = attemptModeFilter;
            $('history-mode-filter').value = attemptModeFilter;
            saveState();
            await renderHistory();
        };
    }
    hidePractices = Boolean(saved.hidePractices);
    $('favorite-passage').onclick = async () => {
        const selected = recentPassages.find(item => item.id === passage?.id);
        if (!selected) return;
        const button = $('favorite-passage');
        button.disabled = true;
        try {
            await togglePassageFavorite(selected);
            renderRecent();
        } catch (error) {
            $('typing-message').textContent = 'Could not save this favorite. Try again.';
            console.error(error);
        } finally {
            button.disabled = false;
        }
    };
    $('hide-practices').checked = hidePractices;
    $('hide-practices').onchange = event => {
        hidePractices = event.target.checked;
        saveState();
        renderRecent();
    };
    state.theme = saved.theme || 'dark';
    state.statVisibility.timer = false;
    state.statVisibility.raceCaret = false;
    Object.assign(state.statVisibility, saved.statVisibility);
    state.progressDisplayMode = saved.progressDisplayMode || 'verses';
    applyTheme();
    applyStatsVisibility();
    BIBLE_BOOKS.forEach((book, index) => $('book-select').add(new Option(book.name, index)));
    $('book-select').onchange = () => {
        $('chapter-select').max = BIBLE_BOOKS[Number($('book-select').value)].chapters;
        $('chapter-select').value = 1;
        $('verse-select').value = 1;
        $('end-verse-select').value = '';
    };
    $('passage-form').onsubmit = async event => {
        event.preventDefault();
        if (saving) return;
        const bookIndex = Number($('book-select').value);
        const chapter = Number($('chapter-select').value);
        const start = Number($('verse-select').value);
        const end = Number($('end-verse-select').value || start);
        const button = event.submitter;
        button.disabled = true;
        $('practice-message').textContent = 'loading passage…';
        try {
            const verses = await fetchESV(BIBLE_BOOKS[bookIndex].name, chapter);
            const selected = verses.filter(verse => verse.number >= start && verse.number <= end);
            if (end < start || selected.length !== end - start + 1) throw new Error('Choose a valid verse or verse range in this chapter.');
            await selectPassage({
                id: `${bookIndex}-${chapter}-${start}-${end}`, bookIndex, chapter, start, end,
                label: `${BIBLE_BOOKS[bookIndex].name} ${chapter}:${start}${end === start ? '' : '-' + end}`,
                translation: 'ESV', verses: selected
            });
            $('practice-message').textContent = '';
        } catch (error) {
            $('practice-message').textContent = error.message === 'Failed to fetch' ? 'Could not reach ESV. Try again.' : error.message;
        } finally { button.disabled = false; }
    };
    $('create-passage').onclick = () => {
        $('practice-message').textContent = '';
        $('create-passage-dialog').showModal();
        $('book-select').focus();
    };
    $('restart-practice').onclick = () => {
        $('create-passage-dialog').close();
        $('practice-message').textContent = '';
    };
    $('create-passage-dialog').addEventListener('click', event => {
        if (event.target !== $('create-passage-dialog')) return;
        const bounds = event.target.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) event.target.close();
    });
    $('home-link').onclick = async event => {
        event.preventDefault();
        if (saving) return;
        try {
            await preserveAbandoned();
            state.isComplete = true;
            els.modalOverlay.hidden = true;
            showPage(false);
            await renderHistory();
        } catch (error) {
            $('save-status').textContent = 'Could not save this attempt. Please try again.';
            console.error(error);
        }
    };
    $('global-stats-link').onclick = async event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (saving) return;
        try {
            await preserveAbandoned();
            state.isComplete = true;
            els.modalOverlay.hidden = true;
            showPage('stats');
            await renderHistory();
        } catch (error) {
            console.error(error);
        }
    };
    els.nextChapter.onclick = nextChapter;
    document.querySelector('.header-controls a[href="#practice-history"]').onclick = event => {
        event.preventDefault();
        const latest = completedAttempts.filter(attempt => attempt.passage.id === passage?.id && matchesAttemptMode(attempt))
            .sort((a, b) => b.completedAt - a.completedAt)[0];
        if (latest) openAttempt(latest).catch(console.error);
    };
    els.hiddenInput.addEventListener('keydown', event => {
        if (!state.words.length) { event.preventDefault(); return; }
        capture('keydown', event);
        handleKeyDown(event);
        capture('keydown-after', event);
    });
    els.hiddenInput.addEventListener('input', event => {
        if (!state.words.length) { els.hiddenInput.value = ''; return; }
        capture('input-before', event);
        const index = state.inputValue.length;
        if (event.target.value.length === index + 1 && event.target.value.startsWith(state.inputValue)
            && event.target.value[index] === state.words[state.currentWordIndex][index]) {
            const earlySpaces = state.errorPositions.filter(error => error.wordIndex === state.currentWordIndex
                && error.letterIndex === index && error.typedChar === ' ' && error.errorType === 'too-early');
            if (earlySpaces.length) correctErrorsInRange(state.currentWordIndex, index, index + 1, Date.now());
        }
        handleInput(event);
        capture('input-after', event);
    });
    for (const type of ['keyup', 'beforeinput', 'compositionstart', 'compositionupdate', 'compositionend', 'focus', 'blur']) {
        els.hiddenInput.addEventListener(type, event => capture(type, event));
    }
    els.hiddenInput.addEventListener('paste', event => event.preventDefault());
    els.hiddenInput.addEventListener('drop', event => event.preventDefault());
    els.typingArea.onclick = focus;
    els.themeToggle.onclick = toggleTheme;
    els.statsToggle.onclick = event => {
        event.stopPropagation();
        setStatsMenuOpen(els.statsMenu.hidden);
    };
    els.statsMenu.onclick = event => event.stopPropagation();
    els.statsMenu.onchange = event => {
        state.statVisibility[event.target.dataset.statVisibility] = event.target.checked;
        applyStatsVisibility();
        saveState();
    };
    els.copyContext.onclick = copyCurrentVerse;
    document.addEventListener('click', () => setStatsMenuOpen(false));
    $('close-shortcut-help').onclick = () => $('shortcut-help').close();
    document.addEventListener('keydown', event => {
        if (document.querySelector('dialog[open]')) return;
        if (event.key === '?' && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey
            && !event.target.closest('input, select, textarea, [contenteditable="true"]')) {
            event.preventDefault();
            $('shortcut-help').showModal();
            return;
        }
        if (event.key === 'Escape') {
            stopWordReplay();
            setStatsMenuOpen(false);
            return;
        }
        const key = event.key.toLowerCase();
        const reviewShortcut = !$('practice-results').hidden && !saving && !event.repeat
            && !event.ctrlKey && !event.metaKey && !event.altKey
            && !event.target.closest('input, select, textarea, [contenteditable="true"]');
        if (reviewShortcut && (key === 'p' || (key === 'e' && !event.shiftKey))) {
            event.preventDefault();
            practiceReviewWords(key, event.shiftKey);
            return;
        }
        if (reviewShortcut && key === 'b' && !event.shiftKey && !$('back-to-parent').hidden) {
            event.preventDefault();
            $('back-to-parent').click();
            return;
        }
        if (event.key.toLowerCase() === 'r' && !event.repeat && !$('practice-results').hidden
            && !event.ctrlKey && !event.metaKey && !event.altKey
            && !event.target.closest('input, select, textarea, [contenteditable="true"]')) {
            event.preventDefault();
            if (!$('word-replay').hidden) $('restart-word-replay').click();
            else $('replay-passage').click();
            return;
        }
        if (event.key === 'Enter' && !event.repeat && !$('practice-results').hidden && !saving
            && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
            && !event.target.closest('button, a, input, select, textarea, [contenteditable="true"]')) {
            event.preventDefault();
            nextChapter();
            return;
        }
        if (event.code === 'ShiftLeft') state.shiftHeld = 'left';
        if (event.code === 'ShiftRight') state.shiftHeld = 'right';
        if (event.key === 'Escape') setStatsMenuOpen(false);
        if (!$('typing-page').hidden && !event.target.closest('button, a, input, select, label') && !event.ctrlKey && !event.metaKey && !event.altKey && els.modalOverlay.hidden) focus();
    });
    document.addEventListener('keyup', event => {
        if (event.key === 'Shift') state.shiftHeld = null;
    });
    window.addEventListener('blur', () => { capture('window-blur'); state.shiftHeld = null; });
    passage = saved.passage || null;
    if (passage) {
        $('book-select').value = passage.bookIndex;
        $('chapter-select').max = BIBLE_BOOKS[passage.bookIndex].chapters;
        $('chapter-select').value = passage.chapter;
        $('verse-select').value = passage.start;
        $('end-verse-select').value = passage.end === passage.start ? '' : passage.end;
    }
    await restorePageFromLink();
    window.addEventListener('popstate', () => {
        restorePageFromLink().catch(console.error);
    });
    setInterval(() => {
        if (state.verseStartTime && !state.isComplete) updateStats();
    }, 100);
}

function showPage(typing, updateLink = true) {
    const globalStats = typing === 'stats';
    typing = typing === true;
    stopWordReplay();
    $('favorite-passage').hidden = !typing;
    updateFavoriteButton();
    if (!typing) $('practice-results').hidden = true;
    document.querySelector('.header-controls a[href="#practice-history"]').hidden = !typing;
    document.querySelector('.stats-visibility-control').hidden = !typing;
    els.openBible.hidden = !typing;
    els.copyContext.hidden = !typing;
    if (!typing) {
        setStatsMenuOpen(false);
    }
    document.querySelector('.header-controls .separator').hidden = !typing;
    $('home-page').hidden = typing || globalStats;
    $('stats-page').hidden = !globalStats;
    $('global-stats-link').classList.toggle('active', globalStats);
    if (globalStats) $('global-stats-link').setAttribute('aria-current', 'page');
    else $('global-stats-link').removeAttribute('aria-current');
    $('typing-page').hidden = !typing;
    $('practice-history').hidden = true;
    const url = typing ? `#typing/${passage.id}${parentQuery()}` : globalStats ? '#stats' : location.pathname;
    if (updateLink && (typing || globalStats ? location.hash !== url : Boolean(location.hash))) {
        history.pushState(null, '', url);
    }
    document.title = typing ? `${passage.label} · Bible Type Practice` : globalStats ? 'Global Stats · Bible Type Practice' : 'Bible Type Practice';
    if (!typing) els.hiddenInput.blur();
}

async function restorePageFromLink() {
    const separator = location.hash.indexOf('?');
    const route = separator < 0 ? location.hash : location.hash.slice(0, separator);
    const query = new URLSearchParams(separator < 0 ? '' : location.hash.slice(separator + 1));
    const source = query.get('from');
    const from = source?.startsWith('#typing/') ? source : null;
    const parts = route.slice(1).split('/');
    if (parts[0] === 'stats') {
        await preserveAbandoned();
        state.isComplete = true;
        els.modalOverlay.hidden = true;
        showPage('stats', false);
        await renderHistory();
        return;
    }
    const id = parts[0] === 'typing' ? parts[1] : null;
    const selected = id ? await databaseRequest('passages', 'readonly', store => store.get(id)) : null;
    if (selected && !recentPassages.some(item => item.id === id)) recentPassages.push(selected);
    if (selected) {
        const attempts = parts[2] === 'review' || parts[2] === 'attempt'
            ? await loadAttemptResults(id) : [];
        const attempt = attempts.filter(attempt => attempt.passage.id === selected.id && attempt.status === 'completed' && matchesAttemptMode(attempt))
            .sort((a, b) => b.completedAt - a.completedAt)[0];
        if (attempt && attempt.passage.id === selected.id && attempt.status === 'completed') {
            await openAttempt(attempt, [attempt], from);
            return;
        }
        await selectPassage(selected, from);
    } else {
        await preserveAbandoned();
        state.isComplete = true;
        els.modalOverlay.hidden = true;
        showPage(false);
        await renderHistory();
    }
}

function setAttemptLink(attempt) {
    const hash = `#typing/${attempt.passage.id}/review${parentQuery()}`;
    if (location.hash !== hash) history.pushState(null, '', hash);
}

function parentQuery() {
    return passage?.kind === 'practice' && parentLink ? `?${new URLSearchParams({ from: parentLink })}` : '';
}

async function openAttempt(attempt, selected = [attempt], from = passage?.id === attempt.passage.id ? parentLink : null) {
    if (saving) return;
    selected = await Promise.all(selected.map(item => item.events ? item
        : databaseRequest('attempts', 'readonly', store => store.get(item.id))));
    attempt = selected.find(item => item.id === attempt.id);
    await preserveAbandoned();
    parentLink = attempt.passage.kind === 'practice' ? from : null;
    passage = attempt.passage;
    state.words = [];
    state.wordToVerse = [];
    state.verseStartIndices = {};
    for (const verse of passage.verses) {
        state.verseStartIndices[verse.number] = state.words.length;
        for (const word of verse.text.split(/\s+/)) {
            state.words.push(word);
            state.wordToVerse.push(verse.number);
        }
    }
    state.currentBookIndex = passage.bookIndex;
    state.currentChapter = passage.chapter;
    const analysis = analyzeRecording(attempt);
    replayAttempt = selected.length === 1 ? attempt : null;
    replayAttempts = selected;
    selectedAttemptIds = new Set(selected.map(item => item.id));
    aggregateWordStats = null;
    state.typedWords = analysis.finalState.typedWords;
    state.currentWordIndex = state.words.length;
    state.isComplete = true;
    state.verseStartTime = null;
    state.inputValue = '';
    wordTimings = analysis.wordTimings;
    attemptErrors = analysis.errors;
    wordTraces = analysis.wordTraces;
    reviewResult = analysis.result;
    if (selected.length > 1) {
        const analyses = selected.map(item => ({ id: item.id, ...analyzeRecording(item) }));
        aggregateWordStats = {};
        wordTimings = {};
        wordTraces = {};
        attemptErrors = analyses.flatMap(item => item.errors.map(error => ({ ...error, attemptId: item.id })));
        state.words.forEach((word, index) => {
            const times = analyses.map(item => item.wordTimings[index] || 0);
            const speeds = times.map(time => time > 0 ? word.length * 12000 / time : 0);
            wordTimings[index] = times.reduce((sum, time) => sum + time, 0) / times.length;
            aggregateWordStats[index] = {
                average: speeds.reduce((sum, speed) => sum + speed, 0) / speeds.length,
                fastest: Math.max(...speeds), slowest: Math.min(...speeds)
            };
            wordTraces[index] = analyses.filter(item => item.errors.some(error => error.wordIndex === index))
                .flatMap((item, traceIndex) => [
                    ...(traceIndex ? [{ char: ' | ' }] : []), ...(item.wordTraces[index] || [])
                ]);
        });
        reviewResult = Object.fromEntries(['wpm', 'cleanWpm', 'accuracy', 'mistakes', 'time'].map(key => [key,
            analyses.reduce((sum, item) => sum + item.result[key], 0) / analyses.length
        ]));
        for (const key of ['wpm', 'cleanWpm', 'accuracy']) reviewResult[key] = Math.round(reviewResult[key]);
    }
    showPage(true, false);
    setAttemptLink(attempt);
    updateLocation();
    updateStats();
    updateProgress();
    $('save-status').textContent = selected.length > 1 ? `averages across ${selected.length} attempts` : new Date(attempt.completedAt).toLocaleString();
    renderReview();
    await renderHistory();
    if (selected.length === 1) showPersonalBest(attempt, completedAttempts);
}

startPractice().catch(error => {
    $('practice-message').textContent = 'Practice storage is unavailable. Enable browser storage and reload.';
    console.error(error);
});
