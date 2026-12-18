/** Why something that a person just did was refused. It is always there, so that it is read out. */
export function Problem({ text }: { readonly text: string | null }) {
  return (
    <p className="bad problem" role="alert">
      {text}
    </p>
  );
}
