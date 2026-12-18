export interface LicenseTerm {
  readonly key: string;
  readonly question: string;
}

/** The terms every license record answers with yes, no or unknown (spec §7). */
export const LICENSE_TERMS = [
  { key: "commercial_use", question: "Can it ship in a commercial product?" },
  { key: "modification", question: "Can it be modified?" },
  { key: "attribution_required", question: "Must the creator be credited?" },
  {
    key: "redistribute_source",
    question: "Can the raw files be redistributed, for example in a public repo?",
  },
  { key: "resale_as_asset", question: "Can it be resold inside another asset pack or template?" },
  { key: "ai_training", question: "Can it be used to train AI models?" },
  {
    key: "ai_generation_input",
    question: "Can it be used as input or reference for AI generation?",
  },
  { key: "engine_restricted", question: "Is use limited to particular engines?" },
  { key: "seat_limited", question: "Is the license per seat?" },
  { key: "project_limited", question: "Is it limited to a number of projects?" },
] as const satisfies readonly LicenseTerm[];

export type LicenseTermKey = (typeof LICENSE_TERMS)[number]["key"];
