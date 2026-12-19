import { logoParts } from "./logo-art.ts";

const PARTS = logoParts();

/** The backpack. The name of Satchel stands beside it or is in what it is a part of. */
export function Logo() {
  return (
    <svg
      className="logo"
      viewBox="0 0 16 16"
      width="32"
      height="32"
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      {PARTS.map(({ color, path }) => (
        <path key={color} fill={color} d={path} />
      ))}
    </svg>
  );
}
