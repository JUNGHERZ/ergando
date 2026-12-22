// GlassKit Elements brings no types: what the UI calls of it by name. Its elements are used in templates.

declare module "@jungherz-de/glasskit-elements" {
  /** The words of a language: alone ("close"), or in the group of their element ("pager": { "next": … }) */
  export type ElementWords = Record<string, string | Record<string, string>>;
  /** Sets the words the elements write themselves, once for all of them (since 1.45.0) */
  export function setWords(lang: string, words: ElementWords): void;
}
