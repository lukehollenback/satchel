import "./styles/settings.css";

import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useId } from "react";

import type { Settings } from "../../src/api/contract.ts";
import { Glyph } from "./glyph.tsx";
import { useConnection } from "./live.ts";
import { Logo } from "./logo.tsx";
import { Link } from "./navigation.tsx";
import { Notice, NoticeList } from "./notice.tsx";
import { Loaded, Page } from "./page.tsx";
import { useRead } from "./queries.ts";
import { logOut } from "./session.ts";
import { chooseTheme, type ThemeChoice, useThemeChoice } from "./theme.ts";
import { THEME_LABELS } from "./words.ts";

type Tool = Settings["tools"][number];

const THEME_GLYPHS = { light: "sun", dark: "moon" } as const;

/** How Satchel was started, and what belongs to this browser (spec §11). */
export function SettingsPage() {
  const settings = useRead<Settings>("/settings", undefined, { isOfServer: true });
  return (
    <Page title="Settings">
      <h1>Settings</h1>
      <Group title="Appearance">
        <dl className="rows">
          <Setting name="Theme">
            <ThemeChoices />
          </Setting>
        </dl>
      </Group>
      <Loaded query={settings}>{(loaded) => <ServerSettings settings={loaded} />}</Loaded>
      <Group title="About">
        <div className="about-satchel">
          <Logo />
          <strong>Satchel</strong>
          <Link to={{ page: "icons", filter: {} }} className="plain">
            Icon Key
          </Link>
        </div>
      </Group>
    </Page>
  );
}

function ServerSettings({ settings }: { readonly settings: Settings }) {
  const { libraryRoot, downloadsDir, dataDir, publicBaseUrl, hasPassword, tools } = settings;
  return (
    <>
      <Group title="Folders">
        <dl className="rows">
          <Setting name="Library" variable="LIBRARY_ROOT">
            <bdi>{libraryRoot}</bdi>
          </Setting>
          <Setting name="Downloads">
            <bdi>{downloadsDir}</bdi>
          </Setting>
          <Setting name="Data" variable="DATA_DIR">
            <bdi>{dataDir}</bdi>
          </Setting>
        </dl>
      </Group>
      <Group title="Tools">
        <dl className="rows">
          {tools.map((tool) => (
            <Setting key={tool.variable} name={tool.name} variable={tool.variable}>
              <ToolState tool={tool} />
            </Setting>
          ))}
        </dl>
      </Group>
      <Group title="Access">
        {!hasPassword && (
          <NoticeList label="Notices">
            <Notice type="no-password" fact="Anyone on the network can change the library." />
          </NoticeList>
        )}
        <dl className="rows">
          <Setting name="Password" variable="UI_PASSWORD">
            <span>{hasPassword ? "On" : "Off"}</span>
            {hasPassword && <LogOut />}
          </Setting>
          <Setting name="Address" variable="PUBLIC_BASE_URL">
            <bdi>{publicBaseUrl}</bdi>
          </Setting>
        </dl>
      </Group>
    </>
  );
}

function ThemeChoices() {
  const chosen = useThemeChoice();
  return (
    // biome-ignore lint/a11y/useSemanticElements: it is a row of buttons, and no part of a form.
    <div className="segments" role="group" aria-label="Theme">
      {(Object.keys(THEME_LABELS) as ThemeChoice[]).map((theme) => (
        <button
          key={theme}
          type="button"
          aria-pressed={theme === chosen}
          onClick={() => chooseTheme(theme)}
        >
          {theme !== "system" && <Glyph name={THEME_GLYPHS[theme]} />}
          {THEME_LABELS[theme]}
        </button>
      ))}
    </div>
  );
}

/** Only there when a password is set, because without one nobody is logged in (AC-U23). */
function LogOut() {
  const { login } = useConnection();
  const ending = useMutation({ mutationFn: logOut });
  if (login !== "none") return null;
  return (
    <>
      <button
        type="button"
        className="plain"
        aria-disabled={ending.isPending}
        onClick={() => {
          if (!ending.isPending) ending.mutate();
        }}
      >
        Log Out
      </button>
      {ending.error !== null && (
        <span role="alert" className="no">
          {ending.error.message}
        </span>
      )}
    </>
  );
}

/** A path without a program is named too (AC-U121). */
function ToolState({ tool: { path, isFound } }: { readonly tool: Tool }) {
  return (
    <>
      <span className={isFound ? "state" : "state warn"}>
        {!isFound && <Glyph name="action" />}
        {isFound ? "Found" : "Missing"}
      </span>
      {path !== null && <bdi className="quiet">{path}</bdi>}
    </>
  );
}

function Group({ title, children }: { readonly title: string; readonly children: ReactNode }) {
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

function Setting({ name, variable, children }: SettingProps) {
  return (
    <div className="kv">
      <dt>{name}</dt>
      <dd className="setting-value">{children}</dd>
      {variable !== undefined && <dd className="end">{variable}</dd>}
    </div>
  );
}
