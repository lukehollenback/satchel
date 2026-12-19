import "./styles/icons.css";

import { useId } from "react";

import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { Glyph } from "./glyph.tsx";
import { GLYPH_GROUPS, GLYPHS, type GlyphGroup, type GlyphName } from "./glyphs.ts";
import { Link } from "./navigation.tsx";
import { Page } from "./page.tsx";

/** What each term asks (AC-U78, AC-U173). */
const QUESTIONS: ReadonlyMap<string, string> = new Map(
  LICENSE_TERMS.map(({ key, question }) => [key, question]),
);

/** Every glyph with its one meaning. */
export function IconsPage() {
  return (
    <Page title="Icon Key">
      <Link to={{ page: "settings", filter: {} }} className="back">
        ← Settings
      </Link>
      <h1>Icon Key</h1>
      {GLYPH_GROUPS.map((group) => (
        <Group key={group} group={group} />
      ))}
    </Page>
  );
}

function Group({ group }: { readonly group: GlyphGroup }) {
  const id = useId();
  const names = (Object.keys(GLYPHS) as GlyphName[]).filter((name) => GLYPHS[name].group === group);
  return (
    <section className="glass card" aria-labelledby={id}>
      <h2 id={id}>{group}</h2>
      <ul className={group === "Terms" ? "key questions" : "key"}>
        {names.map((name) => (
          <li key={name}>
            <Glyph name={name} size={24} />
            <div>
              {GLYPHS[name].meaning}
              {QUESTIONS.has(name) && <p className="quiet">{QUESTIONS.get(name)}</p>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
