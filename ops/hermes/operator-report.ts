import { randomUUID } from 'node:crypto';
import { operatorHermesProfile } from '../../backend/config/business-agents';
import { createPrismaClient } from '../../backend/lib/prisma';
import { getBusinessAgentDiagnostics } from '../../backend/modules/business-agents/diagnostics';
import {
  hasNoEnabledHermesToolsets,
  runHermesTurn,
} from '../../backend/modules/business-agents/hermes-client';
import { businessHermesRuntimeDirectory } from '../../backend/modules/business-agents/runtime-directory';

async function main() {
  const args = process.argv.slice(2);
  const jsonOnly = args.length === 1 && args[0] === '--json';
  const gatewayFile = args[0];
  const question = args.slice(1).join(' ').trim();
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl || (!jsonOnly && (!gatewayFile || !question || question.length > 1_000)))
    throw new Error(
      'Supply a read-only database URL and --json or a private operator runtime file and question',
    );

  const db = createPrismaClient(databaseUrl);
  try {
    const snapshot = await getBusinessAgentDiagnostics(db);
    if (jsonOnly) {
      console.log(JSON.stringify(snapshot, null, 2));
      return;
    }
    const directory = businessHermesRuntimeDirectory(gatewayFile!);
    const runtime = await directory.resolve({ profileName: operatorHermesProfile.name, generation: 1 });
    if (!runtime || !(await hasNoEnabledHermesToolsets(runtime)))
      throw new Error('The operator Hermes gateway is unavailable');
    const reply = await runHermesTurn(runtime, {
      sessionId: randomUUID(),
      turnId: randomUUID(),
      text: JSON.stringify({ operatorQuestion: question, lifecycleSnapshot: snapshot }),
      instructions: [
        'You are Chintu’s internal on-call assistant. Explain only what the aggregated lifecycle snapshot supports.',
        'Call out when the sample is truncated or host capacity is unknown. Do not infer calls, customer records or provider health from this data.',
        'You have no tools for taking actions. Answer in the operator’s language and use IST with AM/PM when giving display times.',
      ].join(' '),
      timeoutMs: 15_000,
    });
    console.log(reply);
  } finally {
    await db.$disconnect();
  }
}

main().catch(() => {
  console.error('[business-agents] Operator report unavailable');
  process.exitCode = 1;
});
