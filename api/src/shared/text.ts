const tidy = (text: string) =>
  text
    .toLowerCase()
    .replace(/\s*>\s*/g, ' > ')
    .replace(/\s+/g, ' ')
    .trim();

/** A text without what people type differently: accents, case and spaces. */
export const plain = (text: string) =>
  tidy(text.normalize('NFD').replace(/\p{M}/gu, ''));

const hasAccent = (letter: string) => /\p{M}/u.test(letter);
const toLetters = (text: string) =>
  tidy(text.normalize('NFD')).match(/\P{M}\p{M}*/gu) ?? [];

/**
 * Whether two texts are one name, typed with all its accents or with some
 * missing: "Jose" is "José". "Avô" is not "Avó": the same letter has two accents.
 */
export function isSameName(one: string, other: string) {
  const others = toLetters(other);

  return (
    plain(one) === plain(other) &&
    toLetters(one).every(
      (letter, index) =>
        letter === others[index] ||
        !hasAccent(letter) ||
        !hasAccent(others[index]),
    )
  );
}
