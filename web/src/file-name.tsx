export interface FileNameProps {
  readonly children: string;
}

/** As long as "ber_21.zip", with which names of one series differ. */
const END = 10;

/**
 * The name of a file from outside, on one line. Without room it is cut in the middle, because such
 * names often differ only at the end (AC-U161). What is seen is drawn by the style sheet, so a screen
 * reader says the name once and as a whole. Give the whole name to the `title` around it.
 */
export function FileName({ children: name }: FileNameProps) {
  const letters = Array.from(new Intl.Segmenter().segment(name), ({ segment }) => segment);
  const cutAt = letters.length > 2 * END ? letters.length - END : letters.length;
  return (
    <bdi className="file-name">
      <span className="unseen">{name}</span>
      <span className="cut" data-text={letters.slice(0, cutAt).join("")} aria-hidden="true" />
      {cutAt < letters.length && (
        <span data-text={letters.slice(cutAt).join("")} aria-hidden="true" />
      )}
    </bdi>
  );
}
