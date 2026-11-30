/**
 * The Chintu call agent prompt. `agent.md` is read ONCE at module load (HTML comments stripped) and the per-language
 * system prompts built from it are memoized in memory, so no call turn touches the disk or rebuilds strings.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { IVR_USAGE_RULES } from '../ivr-agent';

const languageNames = new Intl.DisplayNames('en', { type: 'language' });

export const CALL_AGENT_PROMPT = readFileSync(path.join(import.meta.dir, 'agent.md'), 'utf8')
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

const built = new Map<string, string>();

/**
 * Full system prompt for a reception call. `detectsLanguage`: the provider reports the caller's language (OpenRouter
 * transcription), so answer in their script. `keypad`: the ask_keypad tool is available on this provider.
 */
export function callAgentInstructions(
  preference: string | undefined,
  { detectsLanguage = false, keypad = false }: { detectsLanguage?: boolean; keypad?: boolean } = {},
): string {
  const key = `${preference ?? ''}|${detectsLanguage}|${keypad}`;
  const cached = built.get(key);
  if (cached) return cached;
  const prompt = [
    CALL_AGENT_PROMPT,
    '## Language',
    `Start in ${preference ? languageNames.of(preference) : 'Hindi'}. Answer in the caller's language once you understand it; a language asked for in this call overrides the start. From Karnataka or asks for Kannada: use Kannada. Unsure? Keep the current one.`,
    detectsLanguage
      ? "Use the caller's script, keep their code-switching and the spelling of names and places. Use Indian English when they clearly speak or ask for English."
      : 'Prefer Indian languages; use English only when asked.',
    'Call remember_language only when asked to remember a language for future calls, never because you detected one.',
    ...(keypad ? [IVR_USAGE_RULES] : []),
  ].join('\n');
  built.set(key, prompt);
  return prompt;
}
