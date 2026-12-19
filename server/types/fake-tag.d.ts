declare module 'fake-tag' {
  /** Template tag that returns the template as a plain string; it only enables GraphQL syntax highlighting. */
  export default function fakeTag(strings: TemplateStringsArray, ...values: unknown[]): string;
}
