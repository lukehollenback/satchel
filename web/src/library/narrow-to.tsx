import type { ComponentProps } from "react";

import { type Narrowing, narrowTo, withPanel } from "../address.ts";
import { Link, useAddress } from "../navigation.tsx";
import { useSmallWindow } from "../small-window.ts";

export interface NarrowToProps extends Omit<ComponentProps<typeof Link>, "to"> {
  readonly to: Narrowing;
}

/**
 * Narrows the library to what it names, from wherever it stands (spec §11, AC-U216). What is in the
 * side panel stays open. On a small window it closes, because it would lie over what was asked for.
 */
export function NarrowTo({ to, ...props }: NarrowToProps) {
  const isSmall = useSmallWindow();
  const narrowed = narrowTo(useAddress(), to);
  return <Link {...props} to={isSmall ? withPanel(narrowed, undefined) : narrowed} />;
}
