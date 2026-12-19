import "./styles/settings.css";

import { type ReactNode, useId } from "react";

import type { Settings } from "../../src/api/contract.ts";
import { Loaded, Page } from "./page.tsx";
import { useRead } from "./queries.ts";

type Tool = Settings["tools"][number];

/** What each optional tool is for, by its variable (AC-A3). */
const PURPOSES: Readonly<Record<string, string>> = {
  SEVENZIP_PATH: "Opens 7z and rar archives. Without it, their import fails.",
  FFMPEG_PATH: "Will draw the waveforms of sounds. This version does not use it yet.",
  BLENDER_PATH: "Will draw the pictures of 3D models. This version does not use it yet.",
};

/** How Satchel was started. Nothing can be changed here so far (spec §11). */
export function SettingsPage() {
  const settings = useRead<Settings>("/settings", undefined, { isOfServer: true });
  return (
    <Page title="Settings">
      <h1>Settings</h1>
      <p className="quiet">
        Satchel reads its settings when it starts. To change one, set the variable beside it and
        start Satchel again.
      </p>
      <Loaded query={settings}>
        {({ libraryRoot, downloadsDir, dataDir, publicBaseUrl, hasPassword, tools }) => (
          <>
            <Group title="Access">
              <Setting name="Password" variable="UI_PASSWORD">
                <PasswordState hasPassword={hasPassword} />
              </Setting>
              <Setting name="Address" variable="PUBLIC_BASE_URL">
                <p>
                  <bdi>{publicBaseUrl}</bdi>
                </p>
                <p className="quiet">
                  The only name that Satchel answers to, besides localhost and IP addresses.
                </p>
              </Setting>
            </Group>
            <Group title="Folders">
              <Setting name="Library" variable="LIBRARY_ROOT">
                <p>
                  <bdi>{libraryRoot}</bdi>
                </p>
              </Setting>
              <Setting name="Downloads">
                <p>
                  <bdi>{downloadsDir}</bdi>
                </p>
                <p className="quiet">What you put here is imported. It is part of the library.</p>
              </Setting>
              <Setting name="Data" variable="DATA_DIR">
                <p>
                  <bdi>{dataDir}</bdi>
                </p>
                <p className="quiet">The catalog and the previews.</p>
              </Setting>
            </Group>
            <Group title="Optional Tools">
              {tools.map((tool) => (
                <Setting key={tool.variable} name={tool.name} variable={tool.variable}>
                  <ToolState tool={tool} />
                </Setting>
              ))}
            </Group>
          </>
        )}
      </Loaded>
    </Page>
  );
}

function PasswordState({ hasPassword }: Pick<Settings, "hasPassword">) {
  if (hasPassword) {
    return (
      <>
        <p className="good">A password is set</p>
        <p className="quiet">Each browser is asked for it.</p>
      </>
    );
  }
  return (
    <>
      <p className="warn">No password is set</p>
      <p>
        Anyone who can reach the port of Satchel can act as you, and confirm licenses too. That
        includes programs and agents on your network.
      </p>
    </>
  );
}

function ToolState({ tool: { path, isFound, variable } }: { readonly tool: Tool }) {
  return (
    <>
      <p className={isFound ? "good" : "warn"}>{isFound ? "Found" : "Missing"}</p>
      {path !== null &&
        (isFound ? (
          <p>
            <bdi>{path}</bdi>
          </p>
        ) : (
          <p>
            There is no program at <bdi>{path}</bdi>.
          </p>
        ))}
      <p className="quiet">{PURPOSES[variable]}</p>
    </>
  );
}

function Group({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      <dl className="settings">{children}</dl>
    </section>
  );
}

interface SettingProps {
  readonly name: string;
  /** What changes it. The folder of the downloads has none of its own. */
  readonly variable?: string;
  readonly children: ReactNode;
}

function Setting({ name, variable, children }: SettingProps) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{children}</dd>
      {variable !== undefined && (
        <dd className="variable">
          <code>{variable}</code>
        </dd>
      )}
    </div>
  );
}
