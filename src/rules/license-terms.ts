export interface LicenseTerm {
  readonly key: string;
  /** What the UI calls it. */
  readonly label: string;
  readonly question: string;
}

/** The terms every license record answers with yes, no or unknown (spec §7). */
export const LICENSE_TERMS = [
  {
    key: "commercial_use",
    label: "Allows Commercial Use",
    question: "Can it ship in a commercial product?",
  },
  { key: "modification", label: "Allows Changes", question: "Can it be modified?" },
  {
    key: "attribution_required",
    label: "Requires Attribution",
    question: "Must the creator be credited?",
  },
  {
    key: "redistribute_source",
    label: "Allows Sharing Raw Files",
    question: "Can the raw files be redistributed, for example in a public repo?",
  },
  {
    key: "resale_as_asset",
    label: "Allows Resale as Assets",
    question: "Can it be resold inside another asset pack or template?",
  },
  {
    key: "ai_training",
    label: "Allows AI Training",
    question: "Can it be used to train AI models?",
  },
  {
    key: "ai_generation_input",
    label: "Allows Use as AI Input",
    question: "Can it be used as input or reference for AI generation?",
  },
  {
    key: "engine_restricted",
    label: "Limited to Some Engines",
    question: "Is use limited to particular engines?",
  },
  { key: "seat_limited", label: "Limited per Person", question: "Is the license per seat?" },
  {
    key: "project_limited",
    label: "Limited Number of Projects",
    question: "Is it limited to a number of projects?",
  },
] as const satisfies readonly LicenseTerm[];

export type LicenseTermKey = (typeof LICENSE_TERMS)[number]["key"];

export type LicenseTermValue = "yes" | "no" | "unknown";
