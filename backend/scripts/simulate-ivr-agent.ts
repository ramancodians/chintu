/**
 * Offline IVR Agent simulation: no phone, no network, no database, silent audio.
 *   cd backend && bun scripts/simulate-ivr-agent.ts
 *
 * 1. The real reception conversation (fake LLM) calls ask_keypad on a "call" → DTMF 1 → the agent continues.
 * 2. choice with a wrong key 7 → retry prompt → 2.   3. pincode 560001#.   4. 9 → opt_out.   5. 0 → repeat.
 * 6. ask_keypad through the shared ai tool registry (ToolContext.callId).   7. The XML path (<GetDigits>).
 */
import { createReceptionConversation } from '../modules/calling/reception-conversation';
import type { createOpenRouterClient } from '../modules/ai/openrouter-client';
import {
  ASK_KEYPAD_DESCRIPTION,
  ASK_KEYPAD_PARAMETERS,
  askKeypadTool,
  bindCallKeypad,
  buildPrompt,
  createSilentAudio,
  createStreamKeypad,
  createXmlKeypad,
  isKeypadActive,
  onKeypadActivity,
  parseKeypadForm,
  promptText,
  toFormSpec,
  toToolResult,
  type StreamKeypad,
} from '../modules/ivr-agent';

const audio = createSilentAudio();
const TIME_SCALE = 0.01; // shrink real timeouts 100x

/** A simulated caller: each time a (non-thanks) prompt plays, press the next scripted keys. */
function simulatedCall(callId: string, presses: string[]) {
  const queue = [...presses];
  const keypad: StreamKeypad = createStreamKeypad({
    callId,
    path: 'simulation',
    timeScale: TIME_SCALE,
    io: {
      async play(segments, signal) {
        const pcm = await Promise.all(segments.map((s) => audio.pcm(s, signal)));
        const ms = pcm.reduce((sum, p) => sum + p.length / 8, 0);
        const text = promptText(segments);
        console.log(`   PROMPT  "${text}"`);
        if (text !== 'Dhanyavaad.' && queue.length) {
          const keys = queue.shift()!;
          setTimeout(() => {
            console.log(`   CALLER  presses ${[...keys].join(' ')}`);
            for (const key of keys) keypad.pushDigit(key);
          }, 5);
        }
        return ms;
      },
      stop() {},
    },
  });
  return keypad;
}

async function scenario(title: string, spec: Record<string, unknown>, presses: string[]) {
  console.log(`\n=== ${title}`);
  console.log(`   SPOKEN  "${promptText(buildPrompt(parseKeypadForm(spec)))}"`);
  const keypad = simulatedCall(`sim-${title.replace(/\W+/g, '-').toLowerCase()}`, presses);
  const result = toToolResult(await keypad.ask(spec));
  console.log('   RESULT ', JSON.stringify(result));
  return result;
}

/** Fake OpenRouter: 1st reply = ask_keypad tool call, 2nd = the agent continuing with the keypad answer. */
function fakeLlm(): ReturnType<typeof createOpenRouterClient> {
  let turn = 0;
  const reply = (message: unknown) =>
    new Response(JSON.stringify({ choices: [{ message }] }), { headers: { 'content-type': 'application/json' } });
  return {
    async post(_path: string, body: any) {
      turn++;
      if (turn === 1) {
        const offered = (body.tools ?? []).map((t: any) => t.function.name);
        console.log(`   LLM     tools offered: ${offered.join(', ')}; system has IVR rules: ${String(body.messages[0].content).includes('ALWAYS call ask_keypad')}`);
        return reply({
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: {
                name: 'ask_keypad',
                arguments: JSON.stringify({ type: 'confirm', question: 'Kya main kal 11 baje ki booking pakki kar doon?' }),
              },
            },
          ],
        });
      }
      const tool = body.messages.at(-1);
      console.log(`   LLM     got tool result: ${tool.content}`);
      const answer = JSON.parse(tool.content);
      return reply({
        content: answer.value === true ? 'Theek hai, kal 11 baje ki booking pakki ho gayi.' : 'Koi baat nahi, booking nahi ki.',
      });
    },
  } as unknown as ReturnType<typeof createOpenRouterClient>;
}

async function agentOnCall() {
  console.log('\n=== 1. Voice agent on a call uses ask_keypad (confirm) → DTMF 1');
  const callId = 'sim-agent-call';
  const keypad = simulatedCall(callId, ['1']);
  const stopWatching = onKeypadActivity((e) => console.log(`   HOOK    keypad ${e.phase} (isKeypadActive=${isKeypadActive(callId)})`));
  let done!: (text: string) => void;
  const finished = new Promise<string>((resolve) => (done = resolve));
  const conversation = createReceptionConversation({
    openRouter: fakeLlm(),
    system: 'You are Chintu. IVR rules: ALWAYS call ask_keypad for confirmations.',
    languages: ['hi', 'en'],
    language: 'hi',
    askKeypad: (args, signal) => keypad.ask(toFormSpec(args), signal).then(toToolResult),
    keypadTool: { description: ASK_KEYPAD_DESCRIPTION, parameters: ASK_KEYPAD_PARAMETERS },
    speak: async (text) => {
      console.log(`   AGENT   says "${text}"`);
      if (text.includes('booking')) done(text);
      return new Int16Array(800);
    },
    play: () => {},
    clearAudio: () => {},
    fail: () => done('FAILED'),
  });
  conversation.greet('Namaste, main Chintu hoon.');
  await new Promise((r) => setTimeout(r, 20));
  console.log('   CALLER  says "kal 11 baje book kar do"');
  conversation.onTranscript('kal 11 baje book kar do');
  const text = await finished;
  conversation.close();
  stopWatching();
  console.log(`   OK      agent continued: ${text !== 'FAILED'}`);
}

async function viaToolRegistry() {
  console.log('\n=== 6. ask_keypad through the shared ai tool registry (ctx.callId bound to the live call)');
  const callId = 'sim-registry-call';
  const unbind = bindCallKeypad(callId, simulatedCall(callId, ['3']));
  const result = await askKeypadTool.handler(
    { userId: 'sim', businessId: null, callId },
    { type: 'rating', question: 'Aaj ki service ko 1 se 5 mein kitne number denge?', options: ['ignored'] },
  );
  console.log('   RESULT ', JSON.stringify(result));
  unbind();
  await Promise.resolve(askKeypadTool.handler({ userId: 'sim', businessId: null }, { type: 'confirm', question: 'Test?' })).catch(
    (e: Error) => console.log(`   OFF-CALL refused: ${e.message}`),
  );
}

async function xmlPath() {
  console.log('\n=== 7. XML/IVR path (Plivo <GetDigits>), choice with wrong key 7 then 2');
  const xml = createXmlKeypad({ audio, publicBaseUrl: 'https://chintu.example' });
  const form = await xml.open({
    callId: 'sim-xml-call',
    form: { type: 'choice', question: 'Kaunsi service chahiye?', options: ['Haircut', 'Facial', 'Massage'] },
    continueUrl: 'https://chintu.example/api/calls/plivo/continue/sim-xml-call',
  });
  console.log(`   SPOKEN  "${form.promptText}"`);
  console.log(`   XML (answer)\n${form.xml}`);
  const wrong = await xml.digits(form.token, '7');
  console.log(`   XML (after 7)\n${wrong.xml}`);
  const right = await xml.digits(form.token, '2');
  console.log(`   XML (after 2)\n${right.xml}`);
  console.log('   RESULT ', JSON.stringify(right.result && toToolResult(right.result)));
  const pin = await xml.open({ callId: 'sim-xml-call', form: { type: 'number', purpose: 'pincode', question: 'Apna pincode dabayen.' } });
  console.log(`   XML (pincode form)\n${pin.xml}`);
  const pinDone = await xml.digits(pin.token, '560001#');
  console.log('   RESULT ', JSON.stringify(pinDone.result && toToolResult(pinDone.result)));
}

await agentOnCall();
await scenario('2. choice, wrong key 7 then 2', { type: 'choice', question: 'Kaunsi service chahiye?', options: ['Haircut', 'Facial', 'Massage'] }, ['7', '2']);
await scenario('3. number: pincode 560001#', { type: 'number', purpose: 'pincode', question: 'Apna pincode dabayen.' }, ['560001#']);
await scenario('4. press 9 = opt out', { type: 'confirm', question: 'Kya aap aur jaankari chahte hain?' }, ['9']);
await scenario('5. press 0 = repeat, then 1', { type: 'confirm', question: 'Kya aapka naam Rahul hai?' }, ['0', '1']);
await scenario('5b. date quick pick 4 → DDMM 2512#', { type: 'date', question: 'Kis din aana chahenge?' }, ['4', '2512#']);
await scenario('5c. silence twice then no_input', { type: 'confirm', question: 'Kya main WhatsApp bhej doon?', retries: 1 }, []);
await viaToolRegistry();
await xmlPath();
