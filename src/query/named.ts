/** What a page names and can link to, such as the vendor of a pack. */
export interface Named {
  readonly id: string;
  readonly name: string;
}

/** Of a row that joins something which can be missing. */
export const toNamed = (id: string | null, name: string | null): Named | null =>
  id === null || name === null ? null : { id, name };
