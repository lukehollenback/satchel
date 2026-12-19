/** The name of something that the filters offer or have. The tooltip has all of a long one. */
export function ChoiceName({ children }: { readonly children: string }) {
  return (
    <span className="two-lines" dir="auto" title={children}>
      {children}
    </span>
  );
}
