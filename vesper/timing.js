export const secondsFor = section => section.minutes * 60;

export function clockText(seconds) {
  const left = Math.max(0, Math.ceil(seconds));
  return Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0");
}

export function currentPrompt(section, elapsed, useMinuteSlots) {
  const { prompts, numbered } = section;
  if (!prompts.length) return section.fixedPrompt || "";
  const slotLength = useMinuteSlots ? 60 : secondsFor(section) / prompts.length;
  const index = Math.floor(elapsed / slotLength);
  const prompt = prompts[index];
  return prompt?.trim() || (numbered && index < prompts.length ? section.label + " #" + (index + 1) : "");
}

export function moveClock(sectionList, index, elapsed) {
  let remaining = elapsed;
  let section = index;
  while (section < sectionList.length - 1 && remaining >= secondsFor(sectionList[section])) {
    remaining -= secondsFor(sectionList[section]);
    section++;
  }
  const length = secondsFor(sectionList[section]);
  return { index: section, elapsed: Math.min(remaining, length), complete: remaining >= length };
}
