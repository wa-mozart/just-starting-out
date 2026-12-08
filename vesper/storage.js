const databaseName = "quiet-practice";
const stores = ["state", "sessions", "promptHistory", "audio"];
const audioLimit = 25 * 1024 * 1024;
export const visualizationPromptCount = 5;
export const reminderPromptCount = 5;

export function openDatabase(settings) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => {
      const connection = request.result;
      for (const name of stores) connection.createObjectStore(name, { keyPath: "id" });
      request.transaction.objectStore("state").put({ ...settings, id: "settings", revision: 0 });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Close the other Vesper window, then reopen this one."));
  });
}

function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function finished(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error || new Error("The local write was interrupted."));
  });
}

export async function readDatabase(connection) {
  const transaction = connection.transaction(stores, "readonly");
  const done = finished(transaction);
  const [state, sessions, promptHistory, audio] = await Promise.all([
    result(transaction.objectStore("state").get("settings")),
    result(transaction.objectStore("sessions").getAll()),
    result(transaction.objectStore("promptHistory").getAll()),
    result(transaction.objectStore("audio").get("custom")),
    done,
  ]);
  return { state, sessions, promptHistory, audio };
}

function migrateShortPractice(practices, template) {
  const previous = practices.short.sections;
  if (!template.sections[3]?.linkedList) return practices;
  if (previous[3]?.linkedList) {
    if (previous[3].title !== "Visualization list") return practices;
    const sections = [...previous.slice(0, 3), { ...previous[3], title: template.sections[3].title }];
    return { ...practices, short: { ...practices.short, sections } };
  }

  const sections = structuredClone(template.sections);
  for (let index = 0; index < 3; index++) sections[index].title = previous[index].title;
  for (const [index, prompt] of previous[2].prompts.entries()) sections[2].prompts[index] = prompt;
  return { ...practices, short: { ...practices.short, sections } };
}

function migratePractices(practices, templates) {
  const migrated = migrateShortPractice(practices, templates.short);
  const oldTitles = new Map([["What went well?", "What went well"], ["Reminders", "Good reminders"]]);
  const existing = migrated.full.sections;
  const sections = existing.map((section, index) => {
    const target = templates.full.sections[index];
    const title = oldTitles.get(target.title) === section.title ? target.title : section.title;
    const needsTrim = target.numbered && section.prompts.length > target.prompts.length;
    if (title === section.title && !needsTrim) return section;
    const prompts = needsTrim ? section.prompts.slice(0, target.prompts.length) : section.prompts;
    return { ...section, title, prompts };
  });
  if (sections.every((section, index) => section === existing[index])) return migrated;
  return { ...migrated, full: { ...migrated.full, sections } };
}

export async function readUpgradedDatabase(connection, templates) {
  let data = await readDatabase(connection);
  for (let attempt = 0; attempt < 2; attempt++) {
    const practices = migratePractices(data.state.practices, templates);
    if (practices === data.state.practices) return data;
    try {
      const revision = await writeDatabase(connection, data.state.revision, { state: { practices } });
      return { ...data, state: { ...data.state, practices, revision } };
    } catch (error) {
      const newest = await readDatabase(connection);
      if (attempt === 1 || newest.state.revision === data.state.revision) throw error;
      data = newest;
    }
  }
}

export function writeDatabase(connection, revision, changes) {
  const transaction = connection.transaction(stores, "readwrite");
  const state = transaction.objectStore("state");
  const request = state.get("settings");
  let failure;
  request.onsuccess = () => {
    const current = request.result;
    if (current.revision !== revision) {
      failure = new Error("Another window saved newer changes. Reload this window before making more changes.");
      transaction.abort();
      return;
    }
    try {
      if (changes.replace) {
        for (const name of stores.slice(1)) transaction.objectStore(name).clear();
      }
      for (const record of changes.sessions || []) transaction.objectStore("sessions").put(record);
      for (const record of changes.promptHistory || []) transaction.objectStore("promptHistory").put(record);
      if (changes.audio) transaction.objectStore("audio").put(changes.audio);
      state.put({ ...current, ...changes.state, id: "settings", revision: revision + 1 });
    } catch (error) {
      failure = error;
      transaction.abort();
    }
  };
  return finished(transaction).then(() => revision + 1).catch(error => { throw failure || error; });
}

function blobData(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",")[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function makeBackup({ state, sessions, promptHistory, audio }) {
  const { practices, sound, selected } = state;
  return {
    app: "Vesper", schemaVersion: 2, exportedAt: new Date().toISOString(),
    state: { practices, sound, selected }, sessions, promptHistory,
    audio: audio ? { name: audio.name, type: audio.blob.type, data: await blobData(audio.blob) } : null,
  };
}

const text = (value, max) => typeof value === "string" && value.length <= max;
const timestamp = value => text(value, 40) && Number.isFinite(Date.parse(value));
const dateKey = value => text(value, 10) && /^\d{4}-\d{2}-\d{2}$/.test(value);
const uniqueRecords = records => new Set(records.map(item => item.id)).size === records.length;

function validSection(item, template, snapshot) {
  return item && text(item.title, 60) && item.title.trim() && Number.isInteger(item.minutes) &&
    item.minutes >= 1 && item.minutes <= 60 && item.label === template.label &&
    item.numbered === template.numbered && Array.isArray(item.prompts) &&
    Boolean(item.linkedList) === Boolean(template.linkedList) &&
    (template.linkedList && snapshot
      ? Array.isArray(item.linkedPrompts) && item.linkedPrompts.length === reminderPromptCount &&
        item.linkedPrompts.every(value => text(value, 500))
      : item.linkedPrompts === undefined) &&
    (item.fixedPrompt === undefined || text(item.fixedPrompt, 500)) &&
    item.prompts.length === template.prompts.length && item.prompts.every(value => text(value, 500));
}

function validSections(sections, template, older, snapshot = false) {
  const matches = version => Array.isArray(sections) && sections.length === version.length &&
    sections.every((item, index) => validSection(item, version[index], snapshot));
  return matches(template) || Boolean(older && matches(older));
}

function legacyShortSections(template) {
  if (!template[3]?.linkedList) return undefined;
  return [
    template[0], template[1],
    { ...template[2], prompts: Array(3).fill("") },
    { ...template[3], linkedList: false, label: "Prompt", numbered: true, prompts: Array(4).fill("") },
  ];
}

function legacyFullSections(template) {
  const reminder = template.at(-1);
  if (!reminder?.numbered || reminder.prompts.length !== reminderPromptCount) return undefined;
  return [...template.slice(0, -1), { ...reminder, prompts: Array(10).fill("") }];
}

export function readBackup(raw, templates) {
  const data = JSON.parse(raw);
  if (!["Vesper", "Quiet Practice"].includes(data?.app) || ![1, 2].includes(data.schemaVersion)) {
    throw new Error("Choose a Vesper JSON backup.");
  }
  const state = data.state;
  if (!state || !["full", "short"].includes(state.selected) ||
      !["rain", "surf", "silent", "custom"].includes(state.sound)) {
    throw new Error("This backup contains invalid settings.");
  }
  const practices = {};
  const legacy = {
    full: legacyFullSections(templates.full.sections),
    short: legacyShortSections(templates.short.sections),
  };
  for (const [key, template] of Object.entries(templates)) {
    const sections = state.practices?.[key]?.sections;
    if (!validSections(sections, template.sections, legacy[key])) {
      throw new Error("This backup contains invalid practice settings.");
    }
    practices[key] = { ...template, sections };
  }

  const { sessions, promptHistory } = data;
  const validSession = item => {
    if (!item || !text(item.id, 80) || !Object.hasOwn(templates, item.practiceId) ||
        !timestamp(item.startedAt) || !dateKey(item.day) || !["active", "completed", "partial"].includes(item.status) ||
        (item.status === "active" ? item.endedAt !== null : !timestamp(item.endedAt)) ||
        !validSections(item.snapshot, templates[item.practiceId].sections, legacy[item.practiceId], true)) return false;
    const clock = item.runningSince;
    const validClock = clock == null || (item.status === "active" && Number.isFinite(clock) && clock >= 0);
    return validClock && Number.isInteger(item.index) && item.index >= 0 && item.index < item.snapshot.length &&
      Number.isFinite(item.elapsed) && item.elapsed >= 0 && item.elapsed <= item.snapshot[item.index].minutes * 60;
  };
  const validVersion = item => item && text(item.id, 80) && text(item.promptId, 80) && text(item.label, 80) &&
    Object.hasOwn(templates, item.practiceId) && text(item.text, 500) && timestamp(item.validFrom) &&
    (item.validTo === null || timestamp(item.validTo));
  if (!Array.isArray(sessions) || !sessions.every(validSession) || !uniqueRecords(sessions) ||
      sessions.filter(item => item.status === "active").length > 1 ||
      !Array.isArray(promptHistory) || !promptHistory.every(validVersion) || !uniqueRecords(promptHistory)) {
    throw new Error("This backup contains invalid history.");
  }

  let audio;
  if (data.audio !== null && data.audio !== undefined) {
    const { name, type, data: encoded } = data.audio;
    if (!text(name, 255) || !text(type, 100) || !type.startsWith("audio/") ||
        !text(encoded, Math.ceil(audioLimit / 3) * 4)) {
      throw new Error("This backup contains an invalid audio file.");
    }
    const decoded = atob(encoded);
    if (!decoded.length || decoded.length > audioLimit) throw new Error("This backup contains an invalid audio file.");
    const bytes = Uint8Array.from(decoded, char => char.charCodeAt(0));
    audio = { id: "custom", name, blob: new Blob([bytes], { type }) };
  }
  if (state.sound === "custom" && !audio) throw new Error("This backup is missing its audio file.");
  return { state: { practices: migratePractices(practices, templates), sound: state.sound, selected: state.selected },
    sessions: sessions.map(item => Number.isFinite(item.runningSince) ? { ...item, runningSince: null } : item),
    promptHistory, audio };
}
