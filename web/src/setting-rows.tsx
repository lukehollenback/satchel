import { type ReactNode, useId } from "react";

/** A part of Settings with its heading. */
export function Group({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="glass card" aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {children}
    </section>
  );
}

interface SettingProps {
  readonly name: string;
  /** What changes it. The folder of the downloads and the theme have none. */
  readonly variable?: string;
  readonly children: ReactNode;
}

/** One line of a part. It belongs into a list of the class `rows`. */
export function Setting({ name, variable, children }: SettingProps) {
  return (
    <div className="kv">
      <dt>{name}</dt>
      <dd className="setting-value">{children}</dd>
      {variable !== undefined && <dd className="end">{variable}</dd>}
    </div>
  );
}
