/**
 * Every prompt the skill-tuning lifecycle sends a model, owned in ONE place.
 *
 * The revision prompt decides how feedback-task outcomes rewrite a candidate
 * skill, so a silent edit changes every candidate generation run while the
 * lifecycle code looks untouched. Keeping the import here makes the import the
 * registration, keys each row by its path under this `prompts/` directory
 * without `.md`, and lets `prompt-registry-coverage` pin both directions.
 */
import { definePromptRegistry, type PromptEntry } from "@veyyon/utils/prompt-registry";
import revisionPrompt from "./revision-prompt.md" with { type: "text" };

export type { PromptEntry };

export const skillLifecyclePrompts = definePromptRegistry("tests/evals/engine/skills/prompts", {
	"revision-prompt": {
		text: revisionPrompt,
		purpose: "revises a skill from feedback-task outcomes without leaking score or final tasks",
	},
});

/** Every prompt the skill-tuning lifecycle sends, by id. */
export const SKILL_LIFECYCLE_PROMPTS = skillLifecyclePrompts.prompts;
