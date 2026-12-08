import { makeBackup, openDatabase, readBackup, readDatabase, readUpgradedDatabase,
  reminderPromptCount, visualizationPromptCount, writeDatabase } from "./storage.js";
import { clockText, currentPrompt, moveClock, secondsFor } from "./timing.js";

const app = document.querySelector("#app");
const fullVisualizationIndex = 4;
const fullRemindersIndex = 5;
const shortVisualizationIndex = 2;
const section = (title, minutes, label, count = 0, numbered = false) => ({
  title, minutes, label, numbered, prompts: Array(count).fill(""),
});
const defaults = {
  full: {
    name: "Full practice",
    sections: [
      section("Settle in", 10), section("Gratitude", 5),
      section("What went well?", 5),
      section("Weekly focus", 5, "Weekly focus prompt", 5),
      section("Visualization", 5, "Visualization prompt", visualizationPromptCount),
      section("Reminders", 5, "Prompt", reminderPromptCount, true),
    ],
  },
  short: {
    name: "Short practice",
    sections: [
      section("Settle in", 5), section("Gratitude and wins", 5),
      section("Visualization", 5, "Visualization prompt", visualizationPromptCount),
      { ...section("Reminders", 1), linkedList: true },
    ],
  },
};
const audio = new Audio();
audio.loop = true;
const appleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
let chime;
let ambienceGain;
let soundStopTimer;
let soundRequest = 0;
let sound = "rain";
let selected = "full";
let readyToPlay = false;
let editing = "full";
let playing;
let ticker;
let practices;
let database;
let revision;
let writeQueue = Promise.resolve();
let writeFailed = false;
let wakeLock;
let wakeRequest = 0;
let customURL;
let offlineReady = false;
let archiveStatus = "";
let draftPractices;
let savingEditor = false;
let editorStatus = "";
const today = new Date();
let calendarMonth = new Date(today.getFullYear(), today.getMonth(), 1);
let selectedDay = "";
let sessions = [];
let promptHistory = [];

function dateKey(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, "0")).join("-");
}

const html = value => String(value).replace(/[&<>"']/g, char =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const total = practice => practice.sections.reduce((sum, item) => sum + item.minutes, 0);
const displayDate = date => date.toLocaleDateString(undefined, { month: "long", day: "numeric" });
const promptLabel = (item, index) => item.label + " #" + (index + 1);
const formats = { rain: "Forest rain", surf: "Low surf", silent: "Silence" };
const page = () => ["practice", "edit", "archive"].includes(location.hash.slice(1)) ? location.hash.slice(1) : "practice";
const pageHeader = title => '<header class="page-head"><h1>' + title + '</h1></header>';
const safeNumber = value => Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 60;
const activeSession = () => sessions.find(item => item.status === "active");
const statusText = () => offlineReady ? "Ready for offline use." : "Open online to prepare offline use.";
const gratitudeQuestion = "What do I want that I already have?";
const winsQuestion = "What am I proud of? What went well?";
const fixedPrompts = {
  full: ["Empty your mind", gratitudeQuestion, winsQuestion],
  short: ["Empty your mind", gratitudeQuestion + "\n" + winsQuestion],
};

function hasDraftChanges() {
  return Boolean(draftPractices && JSON.stringify(draftPractices) !== JSON.stringify(practices));
}

function refreshSavePanel() {
  const button = document.querySelector('[data-action="save-editor"]');
  if (!button) return;
  button.disabled = savingEditor || !hasDraftChanges();
  document.querySelector("#save-status").textContent = savingEditor ? "Saving…" :
    (editorStatus || (hasDraftChanges() ? "Unsaved changes" : ""));
}

function loadState(data) {
  draftPractices = undefined;
  editorStatus = "";
  ({ practices, sound, selected, revision } = data.state);
  ({ sessions, promptHistory } = data);
  if (customURL) URL.revokeObjectURL(customURL);
  customURL = data.audio ? URL.createObjectURL(data.audio.blob) : undefined;
}

function reportStorage(message) {
  const banner = document.querySelector("#storage-status");
  banner.textContent = message;
  banner.hidden = !message;
}

function persist(changes) {
  const update = structuredClone(changes);
  const task = writeQueue.then(async () => {
    if (writeFailed) throw new Error("Reload Vesper before saving again.");
    revision = await writeDatabase(database, revision, update);
  });
  writeQueue = task.catch(error => {
    if (!writeFailed) reportStorage(error.name === "QuotaExceededError" ? "This device is out of storage. The last change wasn’t saved." : error.message);
    writeFailed = true;
  });
  return task;
}

function render() {
  const view = page();
  document.body.classList.remove("player-mode");
  document.body.classList.remove("ready-mode");
  document.body.classList.toggle("practice-mode", view === "practice");
  app.classList.toggle("editing", view === "edit");
  for (const link of document.querySelectorAll("[data-page]")) {
    if (link.dataset.page === view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (view === "edit") showEditor();
  else if (view === "archive") showArchive();
  else showPractice();
}

function showPractice() {
  const unfinished = activeSession();
  document.body.classList.toggle("ready-mode", readyToPlay && !unfinished);
  if (readyToPlay || unfinished) {
    const practice = unfinished ? defaults[unfinished.practiceId] : practices[selected];
    app.innerHTML = `
      <section class="hero play-screen" aria-labelledby="practice-title">
        <h1 id="practice-title">${practice.name}</h1>
        <button class="primary play-start" data-action="start" aria-label="${unfinished ? "Resume " + practice.name.toLowerCase() : "Play"}">
          <span class="play-icon" aria-hidden="true"></span>
        </button>
        ${unfinished
          ? '<button class="text-button" data-action="finish-partial">End unfinished practice</button>'
          : '<button class="text-button play-back" data-action="back-to-choices">Back</button>'}
      </section>`;
    return;
  }
  app.innerHTML = `
    <section class="hero practice-chooser" aria-labelledby="practice-title">
      <h1 id="practice-title">Choose a practice</h1>
      <div class="practice-picker">
        ${Object.entries(practices).map(([key, practice]) =>
          `<button class="secondary preset" data-action="preset" data-key="${key}">${key === "full" ? "Full" : "Short"}<span>${total(practice)} min</span></button>`).join("")}
      </div>
      ${hasDraftChanges() ? '<p class="hint"><a class="text-button" href="#edit">Save your pending edits in Edit.</a></p>' : ""}
    </section>`;
}

function showEditor(openSection = 0) {
  draftPractices ??= structuredClone(practices);
  const practice = draftPractices[editing];
  app.innerHTML = pageHeader("Edit practice") + `
      <section aria-label="Practice sections">
        <div class="segments tabs" role="group" aria-label="Choose which practice to edit">${Object.keys(practices).map(key =>
          `<button class="secondary" data-action="edit-preset" data-key="${key}" aria-pressed="${key === editing}">${key === "full" ? "Full practice" : "Short practice"}</button>`).join("")}</div>
        <div class="edit-sections">${practice.sections.map((item, index) => `
          <details class="edit-section" ${index === openSection ? "open" : ""}>
            <summary>${html(item.title)} <span>${item.minutes} min</span></summary>
            <div class="fields" data-section="${index}">
              <div class="field-row">
                <label>Section title<input data-field="title" maxlength="60" value="${html(item.title)}"></label>
                <label>Minutes<input data-field="minutes" type="number" min="1" max="60" step="1" value="${item.minutes}"></label>
              </div>
              ${fixedPrompts[editing][index] ? `<p class="hint fixed-prompt-copy">On screen · ${html(fixedPrompts[editing][index])}</p>` : ""}
              ${item.linkedList || usesFullVisualization(editing, index)
                ? `<button class="text-button" data-action="edit-linked-section" data-key="${item.linkedList ? fullRemindersIndex : fullVisualizationIndex}">Edit ${item.linkedList ? "reminders" : "visualization"} in Full practice</button>`
                : item.prompts.map((text, slot) => {
                const name = item.numbered ? "Reminder" : item.label.replace(/ prompt$/, "");
                const label = html(name + " #" + (slot + 1));
                return `<label>${label}<input data-field="prompt" data-slot="${slot}" maxlength="500" value="${html(text)}" placeholder="${label}"></label>`;
              }).join("")}
            </div>
          </details>`).join("")}</div>
      </section>
    <div class="save-panel">
      <p class="hint" id="save-status" role="status"></p>
      <button class="primary" data-action="save-editor">Save changes</button>
    </div>`;
  refreshSavePanel();
}

function showArchive() {
  const records = [...sessions].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const year = calendarMonth.getFullYear(), month = calendarMonth.getMonth();
  const weekdayOffset = new Date(year, month, 1).getDay();
  const dayCount = new Date(year, month + 1, 0).getDate();
  const shown = selectedDay ? records.filter(record => record.day === selectedDay) : records;
  const versions = [...promptHistory].sort((a, b) => b.validFrom.localeCompare(a.validFrom));
  app.innerHTML = pageHeader("Practice archive") + `
    <div class="archive-layout">
      <section aria-label="Practice calendar">
        <div class="calendar-head"><h2>${calendarMonth.toLocaleDateString(undefined, { month: "long", year: "numeric" })}</h2>
          <div class="calendar-controls"><button class="secondary" data-action="month" data-offset="-1" aria-label="Previous month">‹</button><button class="secondary" data-action="month" data-offset="1" aria-label="Next month">›</button></div>
        </div>
        <div class="calendar">
          ${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map(day => `<span class="weekday">${day}</span>`).join("")}
          ${'<span aria-hidden="true"></span>'.repeat(weekdayOffset)}
          ${Array.from({ length: dayCount }, (_, index) => {
            const day = index + 1, date = new Date(year, month, day), key = dateKey(date);
            const matches = records.filter(record => record.day === key);
            const finished = matches.some(record => record.status === "completed");
            const activity = finished ? "Completed practice" : (matches.length ? "Started practice" : "");
            return `<button class="day ${activity ? "hit" : ""} ${activity && !finished ? "partial" : ""}" data-action="day" data-key="${key}" aria-label="${displayDate(date)}${activity ? ", " + activity : ""}" aria-pressed="${key === selectedDay}">${day}</button>`;
          }).join("")}
        </div>
      </section>
      <div>
        <section aria-labelledby="session-history"><h2 id="session-history">${selectedDay ? "Sessions on this day" : "Recent sessions"}</h2>
          ${selectedDay ? '<button class="text-button" data-action="clear-day">Show all sessions</button>' : ""}
          <div class="history">${shown.length ? shown.map(record => {
            const status = { completed: "Completed", partial: "Partial", active: "In progress" }[record.status];
            const date = new Date(record.day + "T12:00:00");
            const prompts = record.snapshot.slice(0, record.index + 1).flatMap((item, index) => {
              if (item.linkedList) return item.linkedPrompts.filter(value => value.trim());
              if (item.fixedPrompt) return [item.fixedPrompt];
              return item.prompts.filter((value, slot) => {
                const length = secondsFor(item);
                const starts = slot * (minuteSlots(record.practiceId, index, item) ? 60 : length / item.prompts.length);
                const reached = index < record.index || record.status === "completed" || starts <= record.elapsed;
                return value.trim() && starts < length && reached;
              });
            });
            const label = date.toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
            return `<details class="history-row"><summary>${defaults[record.practiceId].name}<span>${label} · ${status}</span></summary><p>${record.status === "completed" ? total({ sections: record.snapshot }) + "-minute practice." : "Reached " + html(record.snapshot[record.index].title) + "."}</p>
              ${prompts.map(value => `<p>${html(value)}</p>`).join("")}</details>`;
          }).join("") : `<p class="meta">${selectedDay ? "No sessions on this day." : "Your practices will appear here."}</p>`}</div>
        </section>
        <section class="archive-prompts" aria-labelledby="prompt-history"><h2 id="prompt-history">Prompt history</h2>
          <div class="history">${versions.length ? versions.map(item => `<details class="history-row"><summary>${html(item.label)}<span>${html(new Date(item.validFrom).toLocaleString())} · ${defaults[item.practiceId].name}</span></summary><p>${html(item.text || "Cleared")}</p></details>`).join("") : '<p class="meta">Your saved prompt versions will appear here.</p>'}</div>
        </section>
      </div>
    </div>
    <section class="backup" aria-labelledby="backup-title">
      <h2 id="backup-title">Backup &amp; restore</h2>
      <p class="hint">${statusText()} A backup includes your settings, prompts, practice history, and imported audio.</p>
      <div class="backup-actions">
        <button class="secondary" data-action="backup">Download backup</button>
        <button class="secondary" data-action="readable">Readable export</button>
        <button class="text-button" data-action="pick-backup">Restore backup</button>
      </div>
      <input type="file" id="backup-file" accept=".json,application/json" hidden>
      <p class="hint" id="archive-status" role="status">${html(archiveStatus)}</p>
    </section>
    <footer class="hint archive-credit">
      <p>Created <time datetime="2026-12">December 2026</time></p>
      <p><a class="audio-credit" href="https://freesound.org/people/tim.kahn/sounds/792697/" target="_blank" rel="noopener">Forest rain</a>
        by Tim Kahn · Edited · <a class="audio-credit" href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener">CC BY 4.0</a></p>
    </footer>`;
}

function fadeSoundTo(value, seconds) {
  if (!ambienceGain) return;
  const gain = ambienceGain.gain;
  const now = chime.currentTime;
  if (gain.cancelAndHoldAtTime) gain.cancelAndHoldAtTime(now);
  else {
    const current = gain.value;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(current, now);
  }
  if (seconds) gain.linearRampToValueAtTime(value, now + seconds);
  else gain.setValueAtTime(value, now);
}

function startSound({ fromStart = false } = {}) {
  if (sound === "silent") return;
  setAudioSession("playback");
  const request = ++soundRequest;
  clearTimeout(soundStopTimer);
  soundStopTimer = undefined;
  // Keep ambience on the native media path on iOS so Web Audio suspension
  // doesn't interrupt an otherwise playable background track.
  if (!appleMobile && !ambienceGain && chime?.createMediaElementSource) {
    const gain = chime.createGain();
    gain.gain.value = 0;
    chime.createMediaElementSource(audio).connect(gain).connect(chime.destination);
    ambienceGain = gain;
  }
  const source = sound === "custom" ? customURL : sound === "rain" ? "./forest-rain.m4a" : "./surf.wav";
  const bakedOpening = fromStart && sound === "rain";
  if (audio.dataset.source !== source) {
    audio.src = source;
    audio.dataset.source = source;
  } else if (bakedOpening && audio.currentTime > 0) {
    audio.currentTime = 0;
  }
  audio.play().then(() => {
    if (request === soundRequest) fadeSoundTo(1, bakedOpening ? 0 : 2.5);
  }).catch(() => {
    if (request !== soundRequest) return;
    const status = document.querySelector("#player-state");
    if (status) status.textContent = "Sound couldn’t start. You can continue in silence.";
  });
}

function setAudioSession(type) {
  try {
    if (navigator.audioSession) navigator.audioSession.type = type;
  } catch {
    // Some browsers expose only part of the Audio Session API.
  }
}

function pauseSoundNow() {
  audio.pause();
  setAudioSession("auto");
}

function stopSound(immediate = false) {
  if (soundStopTimer !== undefined && !immediate) return;
  soundRequest++;
  clearTimeout(soundStopTimer);
  soundStopTimer = undefined;
  if (audio.paused || immediate || !ambienceGain || chime.state !== "running") {
    fadeSoundTo(0, 0);
    pauseSoundNow();
    return;
  }
  const seconds = 1.5;
  fadeSoundTo(0, seconds);
  soundStopTimer = setTimeout(() => {
    soundStopTimer = undefined;
    pauseSoundNow();
  }, seconds * 1000);
}

function ding() {
  if (!chime || chime.state !== "running") return;
  const now = chime.currentTime;
  const tone = chime.createOscillator(), volume = chime.createGain();
  tone.type = "sine";
  tone.frequency.value = 658;
  volume.gain.setValueAtTime(0.0001, now);
  volume.gain.exponentialRampToValueAtTime(0.12, now + 0.045);
  volume.gain.exponentialRampToValueAtTime(0.0001, now + 1.65);
  tone.connect(volume).connect(chime.destination);
  tone.start(now);
  tone.stop(now + 1.7);
}

function minuteSlots(practiceId, index, item) {
  return practiceId === "full" ? index === 3 || index === fullVisualizationIndex :
    index === shortVisualizationIndex && item.prompts.length === visualizationPromptCount;
}

function usesFullVisualization(practiceId, index) {
  return practiceId === "short" && index === shortVisualizationIndex;
}

async function keepScreenAwake() {
  if (!playing || playing.paused || playing.complete || document.hidden || wakeLock) return;
  const request = ++wakeRequest;
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (request !== wakeRequest || !playing || playing.paused || playing.complete || document.hidden) {
      if (lock !== wakeLock) await lock.release();
      return;
    }
    wakeLock = lock;
    lock.addEventListener("release", () => {
      if (wakeLock === lock) wakeLock = undefined;
    }, { once: true });
  } catch {
    if (request === wakeRequest && playing && !document.hidden) {
      const status = document.querySelector("#wake-status");
      if (status) status.textContent = "Screen may dim.";
    }
  }
}

function releaseScreen() {
  wakeRequest++;
  const lock = wakeLock;
  wakeLock = undefined;
  lock?.release().catch(() => {});
}

function unlockChime() {
  const Context = window.AudioContext || window.webkitAudioContext;
  if (Context) {
    chime ??= new Context();
    chime.resume().catch(() => {});
  }
}

function startPractice() {
  if (playing || writeFailed) return;
  const now = Date.now();
  let record = activeSession();
  const isNewPractice = !record;
  let complete = false;
  if (!record) {
    const started = new Date(now);
    record = { id: crypto.randomUUID(), practiceId: selected, startedAt: started.toISOString(),
      day: dateKey(started), endedAt: null, status: "active", snapshot: practices[selected].sections.map((item, index) => {
        const snapshot = structuredClone(item);
        const fixedPrompt = fixedPrompts[selected][index];
        if (fixedPrompt) snapshot.fixedPrompt = fixedPrompt;
        if (usesFullVisualization(selected, index)) snapshot.prompts = [...practices.full.sections[fullVisualizationIndex].prompts];
        if (item.linkedList) snapshot.linkedPrompts = [...practices.full.sections[fullRemindersIndex].prompts];
        return snapshot;
      }),
      index: 0, elapsed: 0 };
    sessions.push(record);
  } else if (Number.isFinite(record.runningSince)) {
    complete = advanceRecord(record, now).complete;
  }
  if (complete) finishSession(record, "completed");
  else {
    record.runningSince = now;
    persist({ sessions: [record] });
    unlockChime();
  }
  window.scrollTo(0, 0);
  playing = { record, savedAt: now, paused: false, complete };
  document.body.classList.add("player-mode");
  showPlayer();
  if (complete) {
    app.querySelector('[data-action="leave"]').focus({ preventScroll: true });
    return;
  }
  app.querySelector('[data-action="pause"]').focus({ preventScroll: true });
  startSound({ fromStart: isNewPractice });
  keepScreenAwake();
  ticker = setInterval(tick, 200);
}

function currentSection() {
  return playing.record.snapshot[playing.record.index];
}

function showPlayer() {
  const complete = playing.complete;
  app.innerHTML = `
    <section class="player ${complete ? "closing" : ""}" aria-label="Practice player">
      <div class="player-top"><span class="brand"><span class="brand-mark" aria-hidden="true">✦</span> Vesper</span><span class="hint" role="status" id="wake-status"></span></div>
      <div class="player-center" aria-live="polite">
        ${complete ? '<span class="player-symbol" aria-hidden="true">✦</span>' : ""}
        <h1 id="player-prompt"></h1>
        <ul id="player-list" hidden></ul>
        <p class="meta" id="player-state"></p>
      </div>
      <div>
        <progress class="player-meter" max="1" value="0" id="player-meter" aria-label="Section progress"></progress>
        <div class="player-footer">
          <span class="player-time" id="player-time" role="timer" aria-label="Time left in this section"></span>
          <div>${complete
            ? '<button class="primary" data-action="leave">Home</button>'
            : '<button class="secondary" data-action="pause">Pause</button><button class="text-button" data-action="leave">End practice</button>'}</div>
        </div>
      </div>
    </section>`;
  updatePlayer();
}

function updatePlayer() {
  const item = currentSection();
  const { index, elapsed, practiceId } = playing.record;
  const length = secondsFor(item);
  const progress = playing.complete ? 1 : Math.min(1, elapsed / length);
  const prompt = currentPrompt(item, elapsed, minuteSlots(practiceId, index, item));
  const heading = document.querySelector("#player-prompt");
  const showList = Boolean(item.linkedList && !playing.complete);
  const rows = showList ? item.linkedPrompts.filter(value => value.trim()) : [];
  heading.hidden = showList;
  const list = document.querySelector("#player-list");
  list.hidden = !rows.length;
  if (showList && list.getAttribute("aria-label") !== item.title) list.setAttribute("aria-label", item.title);
  const rendered = JSON.stringify(rows);
  if (list.dataset.rendered !== rendered) {
    list.innerHTML = rows.map(value => `<li>${html(value)}</li>`).join("");
    list.dataset.rendered = rendered;
  }
  const content = playing.complete ? "Practice complete" : (prompt || item.title);
  if (heading.textContent !== content) heading.textContent = content;
  const caption = playing.complete ? (practiceId === "short" || audio.paused ? "" : "Sound keeps playing.") :
    (playing.paused ? "Paused" : "");
  const state = document.querySelector("#player-state");
  if (state.textContent !== caption) state.textContent = caption;
  document.querySelector("#player-meter").value = progress;
  const timer = document.querySelector("#player-time");
  const time = playing.complete ? "" : clockText(length - elapsed);
  if (timer.textContent !== time) timer.textContent = time;
}

function advanceRecord(record, now) {
  const previousIndex = record.index;
  const seconds = Math.max(0, (now - record.runningSince) / 1000);
  const next = moveClock(record.snapshot, previousIndex, record.elapsed + seconds);
  record.runningSince = now;
  record.index = next.index;
  record.elapsed = next.elapsed;
  return { advanced: next.index !== previousIndex, complete: next.complete };
}

function shortVisualizationText(record) {
  if (!usesFullVisualization(record.practiceId, record.index)) return null;
  const item = record.snapshot[record.index];
  return currentPrompt(item, record.elapsed, minuteSlots(record.practiceId, record.index, item)) || item.title;
}

function tick({ checkpoint = false, ring = true } = {}) {
  if (!playing || playing.paused || playing.complete) return;
  const now = Date.now();
  const { record } = playing;
  const previousVisualization = ring ? shortVisualizationText(record) : null;
  const { advanced, complete } = advanceRecord(record, now);
  const visualizationChanged = previousVisualization !== null && previousVisualization !== shortVisualizationText(record);
  if (ring && (advanced || complete || visualizationChanged)) ding();
  if (complete) {
    playing.complete = true;
    finishSession(record, "completed");
    clearInterval(ticker);
    releaseScreen();
    showPlayer();
    if (!document.hidden) app.querySelector('[data-action="leave"]').focus({ preventScroll: true });
    return;
  }
  if (checkpoint || advanced || now - playing.savedAt >= 10000) {
    playing.savedAt = now;
    persist({ sessions: [record] });
  }
  updatePlayer();
}

function finishSession(record, status) {
  record.status = status;
  record.runningSince = null;
  record.endedAt = new Date(Date.now()).toISOString();
  persist({ sessions: [record] });
}

function pausePractice() {
  if (!playing || playing.complete || playing.paused) return;
  tick();
  if (playing.complete) return;
  playing.paused = true;
  playing.record.runningSince = null;
  stopSound();
  releaseScreen();
  persist({ sessions: [playing.record] });
  app.querySelector('[data-action="pause"]').textContent = "Resume";
  updatePlayer();
}

function resumePractice() {
  unlockChime();
  playing.paused = false;
  playing.record.runningSince = Date.now();
  playing.savedAt = playing.record.runningSince;
  persist({ sessions: [playing.record] });
  startSound();
  keepScreenAwake();
  app.querySelector('[data-action="pause"]').textContent = "Pause";
  updatePlayer();
}

function leavePlayer(end = true) {
  if (!playing) return;
  pausePractice();
  if (end && !playing.complete) finishSession(playing.record, "partial");
  clearInterval(ticker);
  releaseScreen();
  playing = undefined;
  readyToPlay = false;
  stopSound();
  render();
  app.querySelector('[data-action="start"], [data-action="preset"]')?.focus({ preventScroll: true });
}

function commitField(target, typing = false) {
  const field = target.dataset.field;
  editorStatus = "";
  const details = target.closest("details");
  const item = draftPractices[editing].sections[Number(target.closest("[data-section]").dataset.section)];
  if (field === "minutes") {
    if (safeNumber(target.value)) item.minutes = Number(target.value);
    if (!typing) target.value = item.minutes;
  } else if (field === "title") {
    item.title = target.value.trim() || item.title;
    if (!typing) target.value = item.title;
  } else {
    item.prompts[Number(target.dataset.slot)] = target.value.trim();
  }
  details.querySelector("summary").innerHTML = html(item.title) + " <span>" + item.minutes + " min</span>";
  refreshSavePanel();
}

function promptChanges(edited) {
  const now = new Date().toISOString();
  const changes = [];
  for (const [practiceId, practice] of Object.entries(edited)) {
    practice.sections.forEach((section, index) => {
      section.prompts.forEach((value, slot) => {
        if (value === practices[practiceId].sections[index].prompts[slot]) return;
        const promptId = [practiceId, index, slot].join("-");
        const prior = promptHistory.find(entry => entry.promptId === promptId && entry.validTo === null);
        if (prior) changes.push({ ...prior, validTo: now });
        changes.push({ id: crypto.randomUUID(), promptId, label: promptLabel(section, slot),
          text: value, practiceId, validFrom: now, validTo: null });
      });
    });
  }
  return changes;
}

async function saveEditor() {
  document.activeElement?.blur();
  if (savingEditor || !hasDraftChanges()) return;
  savingEditor = true;
  app.inert = true;
  refreshSavePanel();
  const savedPractices = draftPractices;
  const versions = promptChanges(savedPractices);
  try {
    await persist({ state: { practices: savedPractices }, promptHistory: versions });
    practices = savedPractices;
    const changed = new Set(versions.map(entry => entry.id));
    promptHistory = [...promptHistory.filter(entry => !changed.has(entry.id)), ...versions];
    draftPractices = structuredClone(practices);
    editorStatus = "Saved for your next practice.";
  } catch {
    editorStatus = "Couldn’t save changes.";
  } finally {
    savingEditor = false;
    app.inert = false;
    refreshSavePanel();
  }
}

function setArchiveStatus(message) {
  archiveStatus = message;
  const status = document.querySelector("#archive-status");
  if (status) status.textContent = message;
}

function saveFile(text, type, filename) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function plainTextExport(data) {
  const lines = ["Vesper", "Exported " + new Date().toLocaleString(), "", "Settings", ""];
  lines.push("Sound: " + (data.state.sound === "custom" ? data.audio?.name : formats[data.state.sound]));
  for (const [id, practice] of Object.entries(data.state.practices)) {
    lines.push("", practice.name + " · " + total(practice) + " min");
    for (const [index, item] of practice.sections.entries()) {
      lines.push(item.title + " · " + item.minutes + " min");
      if (fixedPrompts[id][index]) lines.push("  " + fixedPrompts[id][index]);
      if (item.linkedList) lines.push("  Uses Full practice reminders.");
      if (usesFullVisualization(id, index)) {
        lines.push("  Uses Full practice visualization.");
        continue;
      }
      item.prompts.forEach((value, index) => {
        if (value) lines.push("  " + promptLabel(item, index) + ": " + value);
      });
    }
  }
  lines.push("", "Sessions", "");
  for (const record of [...data.sessions].sort((a, b) => b.startedAt.localeCompare(a.startedAt))) {
    lines.push(record.day + " · " + defaults[record.practiceId].name + " · " + record.status,
      "Started: " + record.startedAt, "Ended: " + (record.endedAt || "In progress"),
      "Reached: " + record.snapshot[record.index].title + " (" + clockText(record.elapsed) + " elapsed in section)");
    for (const item of record.snapshot) {
      lines.push("  " + item.title + " · " + item.minutes + " min");
      if (item.fixedPrompt) lines.push("    " + item.fixedPrompt);
      if (item.linkedList) {
        for (const value of item.linkedPrompts) if (value) lines.push("    • " + value);
      }
      item.prompts.forEach((value, index) => {
        if (value) lines.push("    " + promptLabel(item, index) + ": " + value);
      });
    }
    lines.push("");
  }
  lines.push("", "Prompt versions", "");
  for (const entry of [...data.promptHistory].sort((a, b) => b.validFrom.localeCompare(a.validFrom))) {
    lines.push(entry.validFrom + " · " + defaults[entry.practiceId].name + " · " + entry.label,
      entry.text || "(Cleared)", entry.validTo ? "Until " + entry.validTo : "Current", "");
  }
  return lines.join("\n");
}

async function exportData(readable) {
  setArchiveStatus("Preparing your export…");
  try {
    await writeQueue;
    const data = await readDatabase(database);
    const day = dateKey(new Date());
    if (readable) saveFile(plainTextExport(data), "text/plain", "vesper-" + day + ".txt");
    else saveFile(JSON.stringify(await makeBackup(data), null, 2), "application/json", "vesper-" + day + ".json");
    setArchiveStatus("Export ready.");
  } catch {
    setArchiveStatus("Couldn’t export your data. Try again.");
  }
}

async function restoreData(file) {
  if (!file) return;
  setArchiveStatus("Reading backup…");
  try {
    const data = readBackup(await file.text(), defaults);
    if (!window.confirm("Replace the settings, prompts, audio, and history on this device with this backup?")) {
      setArchiveStatus("Restore canceled.");
      return;
    }
    app.inert = true;
    await persist({ ...data, replace: true });
    stopSound(true);
    delete audio.dataset.source;
    loadState(await readDatabase(database));
    selectedDay = "";
    archiveStatus = "Backup restored.";
    render();
  } catch (error) {
    setArchiveStatus(error instanceof SyntaxError ? "This file isn’t a valid Vesper backup." : error.message);
  } finally {
    app.inert = false;
  }
}

app.addEventListener("input", event => {
  if (event.target.matches("input[data-field]")) commitField(event.target, true);
});

app.addEventListener("change", event => {
  const field = event.target;
  if (field.matches("[data-field]")) commitField(field);
  if (field.id === "backup-file") restoreData(field.files[0]);
  if (field.type === "file") field.value = "";
});

app.addEventListener("click", event => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const { action, key } = button.dataset;
  switch (action) {
    case "preset":
      selected = key;
      persist({ state: { selected } });
      readyToPlay = true;
      showPractice();
      app.querySelector('[data-action="start"]').focus({ preventScroll: true });
      break;
    case "back-to-choices":
      readyToPlay = false;
      showPractice();
      app.querySelector('[data-key="' + selected + '"]').focus({ preventScroll: true });
      break;
    case "edit-preset":
      editing = key;
      showEditor();
      app.querySelector('[data-action="edit-preset"][aria-pressed="true"]').focus();
      break;
    case "edit-linked-section":
      editing = "full";
      showEditor(Number(key));
      app.querySelector('[data-section="' + key + '"]').closest("details").querySelector("summary").focus();
      break;
    case "save-editor": saveEditor(); break;
    case "start": startPractice(); break;
    case "pause":
      if (playing.paused) resumePractice();
      else pausePractice();
      break;
    case "finish-partial":
      finishSession(activeSession(), "partial");
      showPractice();
      break;
    case "leave": leavePlayer(); break;
    case "month":
      calendarMonth = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() + Number(button.dataset.offset), 1);
      selectedDay = "";
      showArchive();
      app.querySelector('[data-offset="' + button.dataset.offset + '"]').focus();
      break;
    case "day":
      selectedDay = selectedDay === key ? "" : key;
      showArchive();
      app.querySelector('[data-action="day"][data-key="' + key + '"]').focus();
      break;
    case "backup": exportData(false); break;
    case "readable": exportData(true); break;
    case "pick-backup": document.querySelector("#backup-file").click(); break;
    case "clear-day": selectedDay = ""; showArchive(); break;
  }
});

window.addEventListener("hashchange", () => {
  if (!practices) return;
  if (playing) leavePlayer(false);
  readyToPlay = false;
  window.scrollTo(0, 0);
  render();
});

function onPageHidden() {
  if (soundStopTimer !== undefined) stopSound(true);
  tick({ checkpoint: true, ring: false });
  releaseScreen();
}

function onPageVisible() {
  if (document.hidden || !playing || playing.paused || playing.complete) return;
  tick({ checkpoint: true, ring: false });
  if (playing.complete) return;
  unlockChime();
  if (audio.paused) startSound();
  keepScreenAwake();
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) onPageHidden();
  else onPageVisible();
});
window.addEventListener("pagehide", onPageHidden);
window.addEventListener("pageshow", onPageVisible);

async function prepareOffline() {
  if (!navigator.serviceWorker) return;
  try {
    await navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" });
    await navigator.serviceWorker.ready;
    offlineReady = true;
    if (!playing && page() === "archive") showArchive();
  } catch {
    // Online use and device storage remain available.
  }
}

async function initialize() {
  try {
    database = await openDatabase({ practices: defaults, sound, selected });
    loadState(await readUpgradedDatabase(database, defaults));
    render();
    prepareOffline();
    navigator.storage?.persist?.().catch(() => {});
  } catch {
    app.textContent = "Vesper couldn’t open device storage. Close the app and reopen it to try again.";
  }
}

initialize();
